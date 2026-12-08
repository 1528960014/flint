//! Zero-Tauri Spark Runtime Bridge for `flint-daemon`.
//!
//! Provides two real host capabilities backing `flint_spark_*` JSON-RPC commands:
//! 1. **Spark AI Streaming (`flint_spark_ai`)**: resolves provider credentials from
//!    [`ConfigStore`] via [`crate::kernel::DaemonModelCatalog`], executes real
//!    streaming HTTP/SSE inference across OpenAI Chat (`/chat/completions`),
//!    OpenAI Responses (`/responses`), Anthropic (`/v1/messages`), and Gemini
//!    Native (`:streamGenerateContent?alt=sse`), and emits `spark://ai-stream`
//!    events matching `flint_spark_runtime::ai_bridge` and `useMiniAppBridge.ts`.
//! 2. **Spark JS Worker Pool (`flint_spark_worker`)**: wraps
//!    [`flint_spark_runtime::SparkWorkerPool`] (Bun/Node child processes with
//!    `CREATE_NO_WINDOW` on Windows, JSON-RPC over stdin/stderr, host storage
//!    callbacks, and push events on `spark://worker-event:<sparkId>`), with crash
//!    recovery, restart tracking, and `spark-worker-restarted` /
//!    `spark-worker-stopped` lifecycle events on [`DaemonEventBus`].

use crate::config::ConfigStore;
use crate::kernel::DaemonModelCatalog;
use crate::remote_spark_voice::{
    SPARK_AI_STREAM_EVENT, SPARK_WORKER_RESTARTED_EVENT, SPARK_WORKER_STOPPED_EVENT,
};
use crate::DaemonEventBus;
use flint_kernel::{ModelCatalogPort, ProviderKind, ResolvedModelConfig};
use flint_spark_runtime::ai_bridge::{
    ai_stream_chunk_payload, ai_stream_done_payload, ai_stream_error_payload,
    available_models_for_permissions, plan_ai_chat_request, plan_ai_complete_request,
    require_enabled_ai_permissions, require_non_empty_ai_messages, require_non_empty_stream_id,
    MiniAppAiMessagePlan, MiniAppAiMessageRole, MiniAppAiModelDescriptor, MiniAppAiModelInfo,
    MiniAppAiUsage,
};
use flint_spark_runtime::lifecycle::{
    draft_worker_key, miniapp_worker_stopped_payload, should_emit_worker_restarted,
    worker_restart_reason, workspace_root_from_input,
};
use flint_spark_runtime::model::{NpmDep, SparkPermissions};
use flint_spark_runtime::permission_policy::resolve_policy;
use flint_spark_runtime::rate_limit::{MiniAppRateLimitState, MiniAppRateLimitSubject};
use flint_spark_runtime::runtime::{detect_runtime, DetectedRuntime, RuntimeKind};
use flint_spark_runtime::worker::{
    SharedSparkWorkerEventSink, SparkWorkerEvent, SparkWorkerEventFuture, SparkWorkerEventSink,
};
use flint_spark_runtime::{dispatch_host, is_host_primitive, InstallResult, SparkWorkerPool};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex, RwLock as StdRwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::{watch, Mutex};

/// Embedded canonical copy of `worker_host.js` so standalone `flint-daemon`
/// binaries and hermetic test suites always have a valid worker host script
/// even when external desktop resource directories are not adjacent.
const EMBEDDED_WORKER_HOST_JS: &str = include_str!("../../../../apps/desktop/resources/worker_host.js");

const DEFAULT_AI_STREAM_TIMEOUT_SECS: u64 = 180;
const DEFAULT_ANTHROPIC_MAX_TOKENS: u32 = 4096;
const ANTHROPIC_API_VERSION: &str = "2023-06-01";

// ============================================================================
// Public DTOs
// ============================================================================

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkAiChatMessageInput {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone)]
pub struct SparkAiCompleteParams {
    pub spark_id: String,
    pub prompt: String,
    pub system_prompt: Option<String>,
    pub model: Option<String>,
    pub max_tokens: Option<u32>,
    pub temperature: Option<f64>,
    pub stream_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct SparkAiChatParams {
    pub spark_id: String,
    pub messages: Vec<SparkAiChatMessageInput>,
    pub stream_id: String,
    pub system_prompt: Option<String>,
    pub model: Option<String>,
    pub max_tokens: Option<u32>,
    pub temperature: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkAiCompleteOutput {
    pub text: String,
    pub usage: Option<MiniAppAiUsage>,
}

#[derive(Debug, Clone)]
pub struct SparkWorkerCallContext {
    pub spark_id: String,
    pub name: String,
    pub version: u32,
    pub updated_at: i64,
    pub spark_dir: PathBuf,
    pub permissions: SparkPermissions,
    pub npm_dependencies: Vec<NpmDep>,
    pub source_revision: String,
    pub content_hash: String,
    pub deps_revision: String,
    pub deps_dirty: bool,
    pub worker_restart_required: bool,
    pub ui_recompile_required: bool,
    pub market_strict: bool,
    pub workspace_path: Option<String>,
    pub granted_paths: Vec<PathBuf>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkRuntimeStatusSnapshot {
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkWorkerPoolStatus {
    pub runtime: SparkRuntimeStatusSnapshot,
    pub running: Vec<String>,
    pub restart_counts: HashMap<String, u32>,
}

// ============================================================================
// Cancellation Handle & Event Sink
// ============================================================================

struct StreamCancelHandle {
    tx: watch::Sender<bool>,
}

impl StreamCancelHandle {
    fn new() -> Self {
        let (tx, _) = watch::channel(false);
        Self { tx }
    }

    fn cancel(&self) {
        let _ = self.tx.send(true);
    }

    fn is_cancelled(&self) -> bool {
        *self.tx.borrow()
    }

    fn subscribe(&self) -> watch::Receiver<bool> {
        self.tx.subscribe()
    }
}

struct DaemonSparkWorkerEventSink {
    events: Arc<StdRwLock<Option<DaemonEventBus>>>,
}

impl SparkWorkerEventSink for DaemonSparkWorkerEventSink {
    fn emit_worker_event<'a>(&'a self, event: SparkWorkerEvent) -> SparkWorkerEventFuture<'a> {
        let bus = self
            .events
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        Box::pin(async move {
            if let Some(bus) = bus {
                let event_name = format!("spark://worker-event:{}", event.app_id);
                bus.emit(
                    event_name,
                    json!({
                        "appId": event.app_id,
                        "event": event.event,
                        "data": event.data,
                    }),
                );
            }
        })
    }
}

// ============================================================================
// DaemonSparkRuntimeBridge
// ============================================================================

/// Owns real Spark AI streaming transport, rate limiting, cancellation, and the
/// Bun/Node [`SparkWorkerPool`] for `flint-daemon`.
pub struct DaemonSparkRuntimeBridge {
    sparks_dir: PathBuf,
    config_store: Arc<ConfigStore>,
    events: Arc<StdRwLock<Option<DaemonEventBus>>>,
    ai_streams: Arc<StdMutex<HashMap<(String, String), Arc<StreamCancelHandle>>>>,
    ai_rate_limiter: StdMutex<MiniAppRateLimitState>,
    worker_pool: Mutex<Option<Arc<SparkWorkerPool>>>,
    runtime_override: StdMutex<Option<DetectedRuntime>>,
    worker_host_override: StdMutex<Option<PathBuf>>,
    restart_counts: StdMutex<HashMap<String, u32>>,
}

impl DaemonSparkRuntimeBridge {
    pub fn new(sparks_dir: PathBuf, config_store: Arc<ConfigStore>) -> Self {
        Self {
            sparks_dir,
            config_store,
            events: Arc::new(StdRwLock::new(None)),
            ai_streams: Arc::new(StdMutex::new(HashMap::new())),
            ai_rate_limiter: StdMutex::new(MiniAppRateLimitState::default()),
            worker_pool: Mutex::new(None),
            runtime_override: StdMutex::new(None),
            worker_host_override: StdMutex::new(None),
            restart_counts: StdMutex::new(HashMap::new()),
        }
    }

    pub fn attach_event_bus(&self, events: DaemonEventBus) {
        let mut guard = self.events.write().unwrap_or_else(|p| p.into_inner());
        *guard = Some(events);
    }

    fn record_event_bus(&self, events: &DaemonEventBus) {
        let mut guard = self.events.write().unwrap_or_else(|p| p.into_inner());
        if guard.is_none() {
            *guard = Some(events.clone());
        }
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub(crate) fn set_runtime_override_for_test(
        &self,
        runtime: DetectedRuntime,
        worker_host: PathBuf,
    ) {
        *self
            .runtime_override
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = Some(runtime);
        *self
            .worker_host_override
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = Some(worker_host);
    }

    // ------------------------------------------------------------------------
    // AI Streaming & Model Resolution
    // ------------------------------------------------------------------------

    pub async fn ai_list_models(
        &self,
        permissions: Option<&SparkPermissions>,
    ) -> Result<Vec<MiniAppAiModelInfo>, String> {
        let ai_perms = permissions.and_then(|p| p.ai.as_ref());
        let allowed_models: Vec<String> = ai_perms
            .and_then(|a| a.allowed_models.clone())
            .unwrap_or_default();

        let root = self.config_store.get_all().await;
        let ai = root.get("ai").unwrap_or(&Value::Null);
        let defaults = ai
            .get("default_models")
            .or_else(|| ai.get("defaultModels"));
        let primary_id = defaults
            .and_then(|d| d.get("primary"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let fast_id = defaults
            .and_then(|d| d.get("fast"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();

        let mut descriptors = Vec::new();
        if let Some(arr) = ai.get("models").and_then(Value::as_array) {
            for m in arr {
                let id = m
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if id.is_empty() {
                    continue;
                }
                let name = m
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or(&id)
                    .to_string();
                let model_name = m
                    .get("model_name")
                    .or_else(|| m.get("modelName"))
                    .or_else(|| m.get("model"))
                    .and_then(Value::as_str)
                    .unwrap_or(&name)
                    .to_string();
                let provider = m
                    .get("provider")
                    .and_then(Value::as_str)
                    .unwrap_or("custom")
                    .to_string();
                let enabled = m.get("enabled").and_then(Value::as_bool).unwrap_or(true);
                let supports_text_chat = match m.get("capabilities").and_then(Value::as_array) {
                    Some(caps) if !caps.is_empty() => caps.iter().any(|c| {
                        c.as_str().is_some_and(|s| {
                            s.eq_ignore_ascii_case("text_chat")
                                || s.eq_ignore_ascii_case("textchat")
                                || s.eq_ignore_ascii_case("chat")
                        })
                    }),
                    _ => true,
                };
                descriptors.push(MiniAppAiModelDescriptor {
                    id,
                    name,
                    model_name,
                    provider,
                    enabled,
                    supports_text_chat,
                });
            }
        }

        Ok(available_models_for_permissions(
            descriptors,
            &allowed_models,
            &primary_id,
            &fast_id,
        ))
    }

    pub async fn ai_complete(
        &self,
        permissions: &SparkPermissions,
        params: SparkAiCompleteParams,
        events: &DaemonEventBus,
    ) -> Result<SparkAiCompleteOutput, String> {
        self.record_event_bus(events);
        let ai_perms = require_enabled_ai_permissions(permissions.ai.as_ref())?;
        let rate_limit = ai_perms.rate_limit_per_minute.unwrap_or(0);
        self.ai_rate_limiter
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .check(
                &params.spark_id,
                rate_limit,
                now_unix_ms(),
                MiniAppRateLimitSubject::Ai,
            )?;

        let plan = plan_ai_complete_request(
            ai_perms,
            params.model.as_deref(),
            params.system_prompt.as_deref(),
            &params.prompt,
        )?;
        let resolved = self.resolve_model_config(&plan.model_ref).await?;
        let effective_max_tokens = clamp_max_tokens(
            params.max_tokens.or(resolved.max_output_tokens),
            ai_perms.max_tokens_per_request,
        );

        let cancel = Arc::new(StreamCancelHandle::new());
        let maybe_stream_id = params
            .stream_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        if let Some(ref sid) = maybe_stream_id {
            self.ai_streams
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .insert((params.spark_id.clone(), sid.clone()), Arc::clone(&cancel));
        }

        let stream_events = maybe_stream_id
            .as_ref()
            .map(|sid| (events.clone(), params.spark_id.clone(), sid.clone()));

        let outcome = execute_streaming_completion(
            &resolved,
            &plan.messages,
            effective_max_tokens,
            params.temperature,
            Arc::clone(&cancel),
            stream_events.as_ref(),
        )
        .await;

        if let Some(ref sid) = maybe_stream_id {
            self.ai_streams
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .remove(&(params.spark_id.clone(), sid.clone()));
            match &outcome {
                Ok(out) => {
                    let done = ai_stream_done_payload(
                        &params.spark_id,
                        sid,
                        out.text.clone(),
                        out.usage.clone(),
                    );
                    if let Ok(val) = serde_json::to_value(done) {
                        events.emit(SPARK_AI_STREAM_EVENT, val);
                    }
                }
                Err(err) => {
                    let payload = ai_stream_error_payload(&params.spark_id, sid, err.clone());
                    if let Ok(val) = serde_json::to_value(payload) {
                        events.emit(SPARK_AI_STREAM_EVENT, val);
                    }
                }
            }
        }

        outcome
    }

    pub async fn ai_chat_start(
        &self,
        permissions: &SparkPermissions,
        params: SparkAiChatParams,
        events: DaemonEventBus,
    ) -> Result<String, String> {
        self.record_event_bus(&events);
        let stream_id = require_non_empty_stream_id(&params.stream_id)?;
        require_non_empty_ai_messages(params.messages.len())?;

        let ai_perms = require_enabled_ai_permissions(permissions.ai.as_ref())?;
        let rate_limit = ai_perms.rate_limit_per_minute.unwrap_or(0);
        self.ai_rate_limiter
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .check(
                &params.spark_id,
                rate_limit,
                now_unix_ms(),
                MiniAppRateLimitSubject::Ai,
            )?;

        let plan = plan_ai_chat_request(
            ai_perms,
            params.model.as_deref(),
            params.system_prompt.as_deref(),
            params
                .messages
                .iter()
                .map(|m| (m.role.as_str(), m.content.as_str())),
        )?;

        let resolved = self.resolve_model_config(&plan.model_ref).await?;
        let effective_max_tokens = clamp_max_tokens(
            params.max_tokens.or(resolved.max_output_tokens),
            ai_perms.max_tokens_per_request,
        );
        let temperature = params.temperature;

        let cancel = Arc::new(StreamCancelHandle::new());
        {
            let mut reg = self.ai_streams.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(prev) = reg.insert(
                (params.spark_id.clone(), stream_id.clone()),
                Arc::clone(&cancel),
            ) {
                prev.cancel();
            }
        }

        let response_stream_id = stream_id.clone();
        let spark_id = params.spark_id;
        let registry = Arc::clone(&self.ai_streams);
        let messages = plan.messages;

        tokio::spawn(async move {
            let sink = (events.clone(), spark_id.clone(), stream_id.clone());
            let result = execute_streaming_completion(
                &resolved,
                &messages,
                effective_max_tokens,
                temperature,
                Arc::clone(&cancel),
                Some(&sink),
            )
            .await;

            match result {
                Ok(out) => {
                    let done =
                        ai_stream_done_payload(&spark_id, &stream_id, out.text, out.usage);
                    if let Ok(val) = serde_json::to_value(done) {
                        events.emit(SPARK_AI_STREAM_EVENT, val);
                    }
                }
                Err(err) => {
                    if cancel.is_cancelled() {
                        let done = ai_stream_done_payload(&spark_id, &stream_id, "", None);
                        if let Ok(mut val) = serde_json::to_value(done) {
                            if let Some(data) = val.get_mut("data").and_then(Value::as_object_mut) {
                                data.insert("cancelled".to_string(), Value::Bool(true));
                            }
                            events.emit(SPARK_AI_STREAM_EVENT, val);
                        }
                    } else {
                        let payload = ai_stream_error_payload(&spark_id, &stream_id, err);
                        if let Ok(val) = serde_json::to_value(payload) {
                            events.emit(SPARK_AI_STREAM_EVENT, val);
                        }
                    }
                }
            }

            registry
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .remove(&(spark_id, stream_id));
        });

        Ok(response_stream_id)
    }

    pub fn ai_cancel(&self, spark_id: &str, stream_id: &str, events: &DaemonEventBus) -> bool {
        let removed = self
            .ai_streams
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&(spark_id.to_string(), stream_id.to_string()));
        if let Some(handle) = removed {
            handle.cancel();
            true
        } else {
            // Emit terminal cancelled frame if caller cancelled an already-idle stream id.
            events.emit(
                SPARK_AI_STREAM_EVENT,
                json!({
                    "appId": spark_id,
                    "streamId": stream_id,
                    "type": "done",
                    "data": { "fullText": "", "cancelled": true }
                }),
            );
            false
        }
    }

    pub fn cancel_spark_streams(&self, spark_id: &str) {
        let mut reg = self.ai_streams.lock().unwrap_or_else(|p| p.into_inner());
        reg.retain(|(owner, _), handle| {
            if owner == spark_id {
                handle.cancel();
                false
            } else {
                true
            }
        });
    }

    async fn resolve_model_config(&self, model_ref: &str) -> Result<ResolvedModelConfig, String> {
        let catalog = DaemonModelCatalog::new(Arc::clone(&self.config_store));
        if let Some(resolved) = catalog.resolve_model(model_ref).await {
            return Ok(resolved);
        }
        if let Some(default_id) = catalog.default_model_id().await {
            if let Some(resolved) = catalog.resolve_model(&default_id).await {
                return Ok(resolved);
            }
        }
        Err(format!(
            "No configured AI model could be resolved for '{model_ref}'. Configure an enabled model under ai.models."
        ))
    }

    // ------------------------------------------------------------------------
    // JS Worker Pool Lifecycle & Execution
    // ------------------------------------------------------------------------

    fn resolve_worker_host_path(&self) -> Result<PathBuf, String> {
        if let Some(custom) = self
            .worker_host_override
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
        {
            return Ok(custom);
        }

        if let Ok(env_path) = std::env::var("FLINT_SPARK_WORKER_HOST") {
            let trimmed = env_path.trim();
            if !trimmed.is_empty() {
                let candidate = PathBuf::from(trimmed);
                if candidate.is_file() {
                    return Ok(candidate);
                }
            }
        }

        let mut candidates = Vec::new();
        if let Ok(exe) = std::env::current_exe() {
            if let Some(exe_dir) = exe.parent() {
                candidates.push(exe_dir.join("resources").join("worker_host.js"));
                candidates.push(exe_dir.join("worker_host.js"));
                if let Some(parent) = exe_dir.parent() {
                    candidates.push(parent.join("Resources").join("resources").join("worker_host.js"));
                    candidates.push(parent.join("Resources").join("worker_host.js"));
                    candidates.push(parent.join("resources").join("worker_host.js"));
                }
            }
        }
        let manifest_candidate = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("..")
            .join("apps")
            .join("desktop")
            .join("resources")
            .join("worker_host.js");
        candidates.push(manifest_candidate);

        for candidate in candidates {
            if candidate.is_file() {
                return Ok(candidate);
            }
        }

        // Materialize the embedded copy under `<sparks_dir>/.runtime/worker_host.js`.
        let runtime_dir = self.sparks_dir.join(".runtime");
        fs::create_dir_all(&runtime_dir).map_err(|err| {
            format!(
                "Failed to create Spark worker runtime dir '{}': {err}",
                runtime_dir.display()
            )
        })?;
        let materialized = runtime_dir.join("worker_host.js");
        let needs_write = match fs::read_to_string(&materialized) {
            Ok(existing) => existing != EMBEDDED_WORKER_HOST_JS,
            Err(_) => true,
        };
        if needs_write {
            fs::write(&materialized, EMBEDDED_WORKER_HOST_JS).map_err(|err| {
                format!(
                    "Failed to materialize worker_host.js at '{}': {err}",
                    materialized.display()
                )
            })?;
        }
        Ok(materialized)
    }

    async fn ensure_worker_pool(&self) -> Result<Arc<SparkWorkerPool>, String> {
        let mut guard = self.worker_pool.lock().await;
        if let Some(pool) = guard.as_ref() {
            return Ok(Arc::clone(pool));
        }

        let worker_host_path = self.resolve_worker_host_path()?;
        let event_sink: SharedSparkWorkerEventSink = Arc::new(DaemonSparkWorkerEventSink {
            events: Arc::clone(&self.events),
        });

        let override_runtime = self
            .runtime_override
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();

        let pool = match override_runtime {
            Some(rt) => SparkWorkerPool::from_runtime(
                self.sparks_dir.clone(),
                worker_host_path,
                rt,
                Some(event_sink),
            ),
            None => SparkWorkerPool::new(
                self.sparks_dir.clone(),
                worker_host_path,
                Some(event_sink),
            )
            .map_err(|err| err.to_string())?,
        };

        let pool = Arc::new(pool);
        *guard = Some(Arc::clone(&pool));
        Ok(pool)
    }

    pub async fn runtime_status(&self) -> SparkRuntimeStatusSnapshot {
        if let Some(pool) = self.worker_pool.lock().await.as_ref() {
            return runtime_status_from_detected(pool.runtime_info());
        }
        if let Some(rt) = self
            .runtime_override
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
        {
            return runtime_status_from_detected(&rt);
        }
        match tokio::task::spawn_blocking(detect_runtime).await.ok().flatten() {
            Some(rt) => runtime_status_from_detected(&rt),
            None => SparkRuntimeStatusSnapshot {
                available: false,
                kind: None,
                version: None,
                path: None,
            },
        }
    }

    pub async fn worker_pool_status(&self) -> SparkWorkerPoolStatus {
        let runtime = self.runtime_status().await;
        let running = self.worker_list_running().await;
        let restart_counts = self
            .restart_counts
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        SparkWorkerPoolStatus {
            runtime,
            running,
            restart_counts,
        }
    }

    pub async fn worker_list_running(&self) -> Vec<String> {
        let pool = { self.worker_pool.lock().await.clone() };
        match pool {
            Some(pool) => pool.list_running().await,
            None => Vec::new(),
        }
    }

    pub async fn worker_install_deps(
        &self,
        spark_id: &str,
        spark_dir: &Path,
        deps: &[NpmDep],
    ) -> Result<InstallResult, String> {
        let pool = self.ensure_worker_pool().await?;
        let result = pool
            .install_deps_in_dir(spark_dir, deps)
            .await
            .map_err(|err| err.to_string())?;
        if result.success {
            pool.stop(spark_id).await;
        }
        Ok(result)
    }

    pub async fn worker_call(
        &self,
        ctx: SparkWorkerCallContext,
        method: &str,
        params: Value,
        events: &DaemonEventBus,
    ) -> Result<(Value, bool), String> {
        self.record_event_bus(events);
        if ctx.market_strict {
            return Err("Isolated Sparks cannot start a Node/Bun worker.".to_string());
        }

        let pool = self.ensure_worker_pool().await?;
        let was_running = pool.is_running(&ctx.spark_id).await;

        let mut deps_installed = false;
        let needs_install = !ctx.npm_dependencies.is_empty()
            && (ctx.deps_dirty || !ctx.spark_dir.join("node_modules").exists());
        if needs_install {
            let install = pool
                .install_deps_in_dir(&ctx.spark_dir, &ctx.npm_dependencies)
                .await
                .map_err(|err| err.to_string())?;
            if !install.success {
                let details = if !install.stderr.trim().is_empty() {
                    install.stderr
                } else {
                    install.stdout
                };
                return Err(format!(
                    "Spark dependencies install failed for {}: {}",
                    ctx.spark_id,
                    details.trim()
                ));
            }
            pool.stop(&ctx.spark_id).await;
            deps_installed = true;
        }

        let workspace_root = workspace_root_from_input(ctx.workspace_path.as_deref());
        let policy = resolve_policy(
            &ctx.permissions,
            &ctx.spark_id,
            &ctx.spark_dir,
            workspace_root.as_deref(),
            &ctx.granted_paths,
        );
        let policy_json = serde_json::to_string(&policy).map_err(|err| err.to_string())?;
        let worker_revision = format!(
            "{}::{}::{}",
            ctx.source_revision, ctx.deps_revision, policy_json
        );

        let mut recovered_from_crash = false;
        let call_result = match pool
            .call_with_app_dir(
                &ctx.spark_id,
                &ctx.spark_id,
                &ctx.spark_dir,
                &worker_revision,
                &policy_json,
                ctx.permissions.node.as_ref(),
                method,
                params.clone(),
            )
            .await
        {
            Ok(val) => Ok(val),
            Err(first_err) if was_running && is_worker_crash_error(first_err.message()) => {
                // Worker exited unexpectedly: stop dead entry, emit stopped, respawn once.
                pool.stop(&ctx.spark_id).await;
                events.emit(
                    SPARK_WORKER_STOPPED_EVENT,
                    worker_stopped_event_payload(&ctx.spark_id, "crash-detected"),
                );
                recovered_from_crash = true;
                pool.call_with_app_dir(
                    &ctx.spark_id,
                    &ctx.spark_id,
                    &ctx.spark_dir,
                    &worker_revision,
                    &policy_json,
                    ctx.permissions.node.as_ref(),
                    method,
                    params,
                )
                .await
                .map_err(|err| err.to_string())
            }
            Err(err) => Err(err.to_string()),
        }?;

        let should_emit_restart = recovered_from_crash
            || should_emit_worker_restarted(
                was_running,
                deps_installed,
                ctx.worker_restart_required,
            );
        if should_emit_restart {
            let count = {
                let mut counts = self
                    .restart_counts
                    .lock()
                    .unwrap_or_else(|p| p.into_inner());
                let entry = counts.entry(ctx.spark_id.clone()).or_insert(0);
                *entry = entry.saturating_add(1);
                *entry
            };
            let reason = if recovered_from_crash {
                "crash-recovery"
            } else {
                worker_restart_reason(deps_installed)
            };
            events.emit(
                SPARK_WORKER_RESTARTED_EVENT,
                build_worker_restarted_payload(&ctx, reason, count),
            );
        }

        Ok((call_result, deps_installed || should_emit_restart))
    }

    pub async fn worker_host_call(
        &self,
        spark_id: &str,
        spark_dir: &Path,
        permissions: &SparkPermissions,
        market_strict: bool,
        workspace_path: Option<&str>,
        granted_paths: &[PathBuf],
        method: &str,
        params: Value,
    ) -> Result<Value, String> {
        if !is_host_primitive(method) {
            return Err(format!(
                "method '{method}' is not a host primitive (only fs.*/shell.*/os.*/net.* are supported)"
            ));
        }
        if market_strict {
            validate_market_host_call(method, &params)?;
        }
        let workspace_root = workspace_root_from_input(workspace_path);
        dispatch_host(
            permissions,
            spark_id,
            spark_dir,
            workspace_root.as_deref(),
            granted_paths,
            method,
            params,
        )
        .await
        .map_err(|err| err.to_string())
    }

    pub async fn worker_stop(
        &self,
        spark_id: &str,
        reason: &str,
        events: &DaemonEventBus,
    ) -> bool {
        self.record_event_bus(events);
        let pool = { self.worker_pool.lock().await.clone() };
        let was_running = match pool {
            Some(pool) => {
                let running = pool.is_running(spark_id).await;
                pool.stop(spark_id).await;
                running
            }
            None => false,
        };
        events.emit(
            SPARK_WORKER_STOPPED_EVENT,
            worker_stopped_event_payload(spark_id, reason),
        );
        was_running
    }

    pub async fn worker_restart(
        &self,
        ctx: SparkWorkerCallContext,
        events: &DaemonEventBus,
    ) -> Result<Value, String> {
        self.record_event_bus(events);
        let _ = self
            .worker_stop(&ctx.spark_id, "manual-restart", events)
            .await;
        let count = {
            let mut counts = self
                .restart_counts
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            let entry = counts.entry(ctx.spark_id.clone()).or_insert(0);
            *entry = entry.saturating_add(1);
            *entry
        };
        // If runtime is available, eagerly warm a fresh worker instance for this Spark.
        if let Ok(pool) = self.ensure_worker_pool().await {
            let workspace_root = workspace_root_from_input(ctx.workspace_path.as_deref());
            let policy = resolve_policy(
                &ctx.permissions,
                &ctx.spark_id,
                &ctx.spark_dir,
                workspace_root.as_deref(),
                &ctx.granted_paths,
            );
            let policy_json = serde_json::to_string(&policy).map_err(|err| err.to_string())?;
            let worker_revision = format!(
                "{}::{}::{}",
                ctx.source_revision, ctx.deps_revision, policy_json
            );
            if ctx.spark_dir.is_dir() {
                let _ = pool
                    .get_or_spawn_with_app_dir(
                        &ctx.spark_id,
                        &ctx.spark_id,
                        &ctx.spark_dir,
                        &worker_revision,
                        &policy_json,
                        ctx.permissions.node.as_ref(),
                    )
                    .await;
            }
        }
        let payload = build_worker_restarted_payload(&ctx, "manual-restart", count);
        events.emit(SPARK_WORKER_RESTARTED_EVENT, payload.clone());
        Ok(payload)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn draft_worker_call(
        &self,
        spark_id: &str,
        draft_id: &str,
        draft_dir: &Path,
        permissions: &SparkPermissions,
        source_revision: &str,
        deps_revision: &str,
        workspace_path: Option<&str>,
        granted_paths: &[PathBuf],
        method: &str,
        params: Value,
        events: &DaemonEventBus,
    ) -> Result<Value, String> {
        self.record_event_bus(events);
        let pool = self.ensure_worker_pool().await?;
        let workspace_root = workspace_root_from_input(workspace_path);
        let policy = resolve_policy(
            permissions,
            spark_id,
            draft_dir,
            workspace_root.as_deref(),
            granted_paths,
        );
        let policy_json = serde_json::to_string(&policy).map_err(|err| err.to_string())?;
        let worker_revision = format!("{source_revision}::{deps_revision}::{policy_json}");
        let worker_key = draft_worker_key(spark_id, draft_id);
        pool.call_with_app_dir(
            &worker_key,
            spark_id,
            draft_dir,
            &worker_revision,
            &policy_json,
            permissions.node.as_ref(),
            method,
            params,
        )
        .await
        .map_err(|err| err.to_string())
    }

    pub async fn draft_worker_stop(&self, spark_id: &str, draft_id: &str) {
        let pool = { self.worker_pool.lock().await.clone() };
        if let Some(pool) = pool {
            pool.stop(&draft_worker_key(spark_id, draft_id)).await;
        }
    }

    /// Cleanly cancels all in-flight Spark AI streams and terminates every
    /// running Spark Node/Bun worker child process, emitting
    /// `spark-worker-stopped` for each stopped worker.
    pub async fn shutdown_all(&self, events: &DaemonEventBus) {
        {
            let mut reg = self.ai_streams.lock().unwrap_or_else(|p| p.into_inner());
            for (_, handle) in reg.drain() {
                handle.cancel();
            }
        }
        let pool = { self.worker_pool.lock().await.clone() };
        if let Some(pool) = pool {
            let running = pool.list_running().await;
            pool.stop_all().await;
            for worker_key in running {
                events.emit(
                    SPARK_WORKER_STOPPED_EVENT,
                    worker_stopped_event_payload(&worker_key, "daemon-shutdown"),
                );
            }
        }
    }
}

// ============================================================================
// Internal Helpers
// ============================================================================

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn runtime_status_from_detected(info: &DetectedRuntime) -> SparkRuntimeStatusSnapshot {
    SparkRuntimeStatusSnapshot {
        available: true,
        kind: Some(match info.kind {
            RuntimeKind::Bun => "bun".to_string(),
            RuntimeKind::Node => "node".to_string(),
        }),
        version: Some(info.version.clone()),
        path: Some(info.path.to_string_lossy().to_string()),
    }
}

fn worker_stopped_event_payload(spark_id: &str, reason: &str) -> Value {
    let mut payload = miniapp_worker_stopped_payload(spark_id, reason);
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("sparkId".to_string(), Value::String(spark_id.to_string()));
    }
    payload
}

fn build_worker_restarted_payload(
    ctx: &SparkWorkerCallContext,
    reason: &str,
    restart_count: u32,
) -> Value {
    json!({
        "id": ctx.spark_id,
        "sparkId": ctx.spark_id,
        "name": ctx.name,
        "version": ctx.version,
        "updatedAt": ctx.updated_at,
        "reason": reason,
        "restartCount": restart_count,
        "runtime": {
            "sourceRevision": ctx.source_revision,
            "contentHash": ctx.content_hash,
            "depsRevision": ctx.deps_revision,
            "depsDirty": ctx.deps_dirty,
            "workerRestartRequired": false,
            "uiRecompileRequired": ctx.ui_recompile_required,
        }
    })
}

fn is_worker_crash_error(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("worker dropped response")
        || lower.contains("worker stdin closed")
        || lower.contains("broken pipe")
        || lower.contains("pipe is being closed")
        || lower.contains("os error 232")
        || lower.contains("os error 32")
}

fn clamp_max_tokens(requested: Option<u32>, limit: Option<u32>) -> Option<u32> {
    match (requested, limit) {
        (Some(req), Some(cap)) if cap > 0 => Some(req.min(cap)),
        (None, Some(cap)) if cap > 0 => Some(cap),
        (req, _) => req,
    }
}

fn validate_market_host_call(method: &str, params: &Value) -> Result<(), String> {
    if method != "shell.exec" {
        return Ok(());
    }
    if params
        .get("command")
        .and_then(Value::as_str)
        .is_some_and(|command| !command.trim().is_empty())
    {
        return Err(
            "Isolated Sparks must use shell.exec args and cannot execute command strings."
                .to_string(),
        );
    }
    let args = params
        .get("args")
        .and_then(Value::as_array)
        .filter(|args| !args.is_empty())
        .ok_or_else(|| {
            "Isolated Sparks must use a non-empty shell.exec args array.".to_string()
        })?;
    if args.iter().any(|value| value.as_str().is_none()) {
        return Err("Isolated shell.exec args must all be strings.".to_string());
    }
    let program = args[0]
        .as_str()
        .unwrap_or_default()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .trim_end_matches(".exe")
        .to_ascii_lowercase();
    if matches!(
        program.as_str(),
        "sh" | "bash"
            | "zsh"
            | "fish"
            | "cmd"
            | "powershell"
            | "pwsh"
            | "python"
            | "python3"
            | "node"
            | "bun"
            | "deno"
            | "ruby"
            | "perl"
    ) {
        return Err(
            "Shells and general-purpose interpreters are forbidden for isolated Sparks."
                .to_string(),
        );
    }
    Ok(())
}

fn is_loopback_url(raw: &str) -> bool {
    url::Url::parse(raw).ok().is_some_and(|u| {
        matches!(
            u.host_str(),
            Some("127.0.0.1" | "localhost" | "::1" | "[::1]")
        )
    })
}

fn build_http_client(
    resolved: &ResolvedModelConfig,
    endpoint_url: &str,
) -> Result<reqwest::Client, String> {
    flint_host_paths::ensure_ring_crypto_provider();
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(DEFAULT_AI_STREAM_TIMEOUT_SECS))
        .user_agent(format!("flint-daemon/{}", env!("CARGO_PKG_VERSION")));

    if resolved.skip_ssl_verify {
        builder = builder.danger_accept_invalid_certs(true);
    }

    if is_loopback_url(endpoint_url) {
        builder = builder.no_proxy();
    } else if let Some(ref proxy_url) = resolved.proxy_url {
        let mut proxy = reqwest::Proxy::all(proxy_url)
            .map_err(|err| format!("Invalid AI proxy URL '{proxy_url}': {err}"))?;
        if let (Some(user), Some(pass)) = (
            resolved.proxy_username.as_deref(),
            resolved.proxy_password.as_deref(),
        ) {
            proxy = proxy.basic_auth(user, pass);
        }
        builder = builder.proxy(proxy);
    }

    builder
        .build()
        .map_err(|err| format!("Failed to construct HTTP client: {err}"))
}

fn build_endpoint_url(resolved: &ResolvedModelConfig) -> String {
    if let Some(ref explicit) = resolved.request_url {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    let base = resolved.api_base.trim().trim_end_matches('/');
    match resolved.provider {
        ProviderKind::OpenAiChat => {
            if base.ends_with("/chat/completions") {
                base.to_string()
            } else {
                format!("{base}/chat/completions")
            }
        }
        ProviderKind::OpenAiResponses => {
            if base.ends_with("/responses") {
                base.to_string()
            } else {
                format!("{base}/responses")
            }
        }
        ProviderKind::Anthropic => {
            if base.ends_with("/messages") {
                base.to_string()
            } else if base.ends_with("/v1") {
                format!("{base}/messages")
            } else {
                format!("{base}/v1/messages")
            }
        }
        ProviderKind::GeminiNative => {
            if base.contains(":streamGenerateContent") {
                base.to_string()
            } else {
                format!(
                    "{base}/models/{}:streamGenerateContent?alt=sse",
                    resolved.model_name
                )
            }
        }
    }
}

fn build_request_body(
    resolved: &ResolvedModelConfig,
    messages: &[MiniAppAiMessagePlan],
    max_tokens: Option<u32>,
    temperature: Option<f64>,
) -> Value {
    match resolved.provider {
        ProviderKind::OpenAiChat => {
            let wire_messages: Vec<Value> = messages
                .iter()
                .map(|m| {
                    let role = match m.role {
                        MiniAppAiMessageRole::System => "system",
                        MiniAppAiMessageRole::User => "user",
                        MiniAppAiMessageRole::Assistant => "assistant",
                    };
                    json!({ "role": role, "content": m.content })
                })
                .collect();
            let mut body = json!({
                "model": resolved.model_name,
                "messages": wire_messages,
                "stream": true,
                "stream_options": { "include_usage": true },
            });
            if let Some(max_toks) = max_tokens {
                body["max_tokens"] = json!(max_toks);
            }
            if let Some(temp) = temperature {
                body["temperature"] = json!(temp);
            }
            body
        }
        ProviderKind::OpenAiResponses => {
            let mut instructions = Vec::new();
            let mut input = Vec::new();
            for m in messages {
                match m.role {
                    MiniAppAiMessageRole::System => instructions.push(m.content.as_str()),
                    MiniAppAiMessageRole::User => {
                        input.push(json!({ "role": "user", "content": m.content }));
                    }
                    MiniAppAiMessageRole::Assistant => {
                        input.push(json!({ "role": "assistant", "content": m.content }));
                    }
                }
            }
            let mut body = json!({
                "model": resolved.model_name,
                "input": input,
                "stream": true,
            });
            if !instructions.is_empty() {
                body["instructions"] = json!(instructions.join("\n\n"));
            }
            if let Some(max_toks) = max_tokens {
                body["max_output_tokens"] = json!(max_toks);
            }
            if let Some(temp) = temperature {
                body["temperature"] = json!(temp);
            }
            body
        }
        ProviderKind::Anthropic => {
            let mut system_parts = Vec::new();
            let mut wire_messages = Vec::new();
            for m in messages {
                match m.role {
                    MiniAppAiMessageRole::System => system_parts.push(m.content.as_str()),
                    MiniAppAiMessageRole::User => {
                        wire_messages.push(json!({ "role": "user", "content": m.content }));
                    }
                    MiniAppAiMessageRole::Assistant => {
                        wire_messages.push(json!({ "role": "assistant", "content": m.content }));
                    }
                }
            }
            let mut body = json!({
                "model": resolved.model_name,
                "messages": wire_messages,
                "max_tokens": max_tokens.unwrap_or(DEFAULT_ANTHROPIC_MAX_TOKENS),
                "stream": true,
            });
            if !system_parts.is_empty() {
                body["system"] = json!(system_parts.join("\n\n"));
            }
            if let Some(temp) = temperature {
                body["temperature"] = json!(temp);
            }
            body
        }
        ProviderKind::GeminiNative => {
            let mut system_parts = Vec::new();
            let mut contents = Vec::new();
            for m in messages {
                match m.role {
                    MiniAppAiMessageRole::System => system_parts.push(m.content.as_str()),
                    MiniAppAiMessageRole::User => {
                        contents.push(json!({
                            "role": "user",
                            "parts": [{ "text": m.content }]
                        }));
                    }
                    MiniAppAiMessageRole::Assistant => {
                        contents.push(json!({
                            "role": "model",
                            "parts": [{ "text": m.content }]
                        }));
                    }
                }
            }
            let mut body = json!({ "contents": contents });
            if !system_parts.is_empty() {
                body["systemInstruction"] = json!({
                    "parts": [{ "text": system_parts.join("\n\n") }]
                });
            }
            let mut gen_cfg = serde_json::Map::new();
            if let Some(max_toks) = max_tokens {
                gen_cfg.insert("maxOutputTokens".to_string(), json!(max_toks));
            }
            if let Some(temp) = temperature {
                gen_cfg.insert("temperature".to_string(), json!(temp));
            }
            if !gen_cfg.is_empty() {
                body["generationConfig"] = Value::Object(gen_cfg);
            }
            body
        }
    }
}

#[derive(Default)]
struct SseAccum {
    full_text: String,
    usage: Option<MiniAppAiUsage>,
    anthropic_input_tokens: u32,
    anthropic_output_tokens: u32,
    finished: bool,
}

fn emit_chunk_if_needed(
    sink: Option<&(DaemonEventBus, String, String)>,
    text: Option<String>,
    reasoning: Option<String>,
) {
    let Some((bus, spark_id, stream_id)) = sink else {
        return;
    };
    let has_text = text.as_ref().is_some_and(|t| !t.is_empty());
    let has_reasoning = reasoning.as_ref().is_some_and(|r| !r.is_empty());
    if !has_text && !has_reasoning {
        return;
    }
    let payload = ai_stream_chunk_payload(spark_id, stream_id, text, reasoning);
    if let Ok(val) = serde_json::to_value(payload) {
        bus.emit(SPARK_AI_STREAM_EVENT, val);
    }
}

fn process_sse_data(
    provider: ProviderKind,
    event_name: Option<&str>,
    data: &str,
    acc: &mut SseAccum,
    sink: Option<&(DaemonEventBus, String, String)>,
) -> Result<(), String> {
    let trimmed = data.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    if trimmed == "[DONE]" {
        acc.finished = true;
        return Ok(());
    }

    let parsed: Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(_) => return Ok(()),
    };

    if let Some(err_obj) = parsed.get("error") {
        let msg = err_obj
            .get("message")
            .and_then(Value::as_str)
            .or_else(|| err_obj.as_str())
            .unwrap_or("Upstream AI provider stream error");
        return Err(msg.to_string());
    }

    match provider {
        ProviderKind::OpenAiChat => {
            if let Some(usage) = parsed.get("usage").filter(|u| u.is_object()) {
                let prompt = usage
                    .get("prompt_tokens")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as u32;
                let completion = usage
                    .get("completion_tokens")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as u32;
                let total = usage
                    .get("total_tokens")
                    .and_then(Value::as_u64)
                    .unwrap_or((prompt + completion) as u64) as u32;
                acc.usage = Some(MiniAppAiUsage {
                    prompt_tokens: prompt,
                    completion_tokens: completion,
                    total_tokens: total,
                });
            }
            if let Some(choice) = parsed
                .get("choices")
                .and_then(Value::as_array)
                .and_then(|c| c.first())
            {
                let delta = choice.get("delta").or_else(|| choice.get("message"));
                let text = delta
                    .and_then(|d| d.get("content"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let reasoning = delta
                    .and_then(|d| {
                        d.get("reasoning_content")
                            .or_else(|| d.get("reasoning"))
                    })
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);

                if let Some(ref t) = text {
                    acc.full_text.push_str(t);
                }
                emit_chunk_if_needed(sink, text, reasoning);
            }
        }
        ProviderKind::OpenAiResponses => {
            let kind = parsed
                .get("type")
                .and_then(Value::as_str)
                .or(event_name)
                .unwrap_or("");
            match kind {
                "response.output_text.delta" => {
                    if let Some(delta) = parsed.get("delta").and_then(Value::as_str) {
                        if !delta.is_empty() {
                            acc.full_text.push_str(delta);
                            emit_chunk_if_needed(sink, Some(delta.to_string()), None);
                        }
                    }
                }
                "response.reasoning_summary_text.delta" | "response.reasoning.delta" => {
                    if let Some(delta) = parsed.get("delta").and_then(Value::as_str) {
                        if !delta.is_empty() {
                            emit_chunk_if_needed(sink, None, Some(delta.to_string()));
                        }
                    }
                }
                "response.completed" => {
                    if let Some(usage) = parsed
                        .get("response")
                        .and_then(|r| r.get("usage"))
                        .or_else(|| parsed.get("usage"))
                    {
                        let prompt = usage
                            .get("input_tokens")
                            .and_then(Value::as_u64)
                            .unwrap_or(0) as u32;
                        let completion = usage
                            .get("output_tokens")
                            .and_then(Value::as_u64)
                            .unwrap_or(0) as u32;
                        let total = usage
                            .get("total_tokens")
                            .and_then(Value::as_u64)
                            .unwrap_or((prompt + completion) as u64)
                            as u32;
                        acc.usage = Some(MiniAppAiUsage {
                            prompt_tokens: prompt,
                            completion_tokens: completion,
                            total_tokens: total,
                        });
                    }
                    acc.finished = true;
                }
                "response.failed" => {
                    let msg = parsed
                        .pointer("/response/error/message")
                        .and_then(Value::as_str)
                        .unwrap_or("OpenAI Responses stream failed");
                    return Err(msg.to_string());
                }
                _ => {}
            }
        }
        ProviderKind::Anthropic => {
            let kind = parsed
                .get("type")
                .and_then(Value::as_str)
                .or(event_name)
                .unwrap_or("");
            match kind {
                "message_start" => {
                    if let Some(input) = parsed
                        .pointer("/message/usage/input_tokens")
                        .and_then(Value::as_u64)
                    {
                        acc.anthropic_input_tokens = input as u32;
                    }
                }
                "content_block_delta" => {
                    if let Some(delta) = parsed.get("delta") {
                        match delta.get("type").and_then(Value::as_str) {
                            Some("text_delta") => {
                                if let Some(text) = delta.get("text").and_then(Value::as_str) {
                                    if !text.is_empty() {
                                        acc.full_text.push_str(text);
                                        emit_chunk_if_needed(sink, Some(text.to_string()), None);
                                    }
                                }
                            }
                            Some("thinking_delta") => {
                                if let Some(thinking) =
                                    delta.get("thinking").and_then(Value::as_str)
                                {
                                    if !thinking.is_empty() {
                                        emit_chunk_if_needed(
                                            sink,
                                            None,
                                            Some(thinking.to_string()),
                                        );
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                }
                "message_delta" => {
                    if let Some(out) = parsed
                        .pointer("/usage/output_tokens")
                        .and_then(Value::as_u64)
                    {
                        acc.anthropic_output_tokens = out as u32;
                    }
                    let total = acc
                        .anthropic_input_tokens
                        .saturating_add(acc.anthropic_output_tokens);
                    acc.usage = Some(MiniAppAiUsage {
                        prompt_tokens: acc.anthropic_input_tokens,
                        completion_tokens: acc.anthropic_output_tokens,
                        total_tokens: total,
                    });
                }
                "message_stop" => {
                    if acc.usage.is_none()
                        && (acc.anthropic_input_tokens > 0 || acc.anthropic_output_tokens > 0)
                    {
                        let total = acc
                            .anthropic_input_tokens
                            .saturating_add(acc.anthropic_output_tokens);
                        acc.usage = Some(MiniAppAiUsage {
                            prompt_tokens: acc.anthropic_input_tokens,
                            completion_tokens: acc.anthropic_output_tokens,
                            total_tokens: total,
                        });
                    }
                    acc.finished = true;
                }
                _ => {}
            }
        }
        ProviderKind::GeminiNative => {
            if let Some(parts) = parsed
                .pointer("/candidates/0/content/parts")
                .and_then(Value::as_array)
            {
                for part in parts {
                    if let Some(text) = part.get("text").and_then(Value::as_str) {
                        if !text.is_empty() {
                            let is_thought =
                                part.get("thought").and_then(Value::as_bool).unwrap_or(false);
                            if is_thought {
                                emit_chunk_if_needed(sink, None, Some(text.to_string()));
                            } else {
                                acc.full_text.push_str(text);
                                emit_chunk_if_needed(sink, Some(text.to_string()), None);
                            }
                        }
                    }
                }
            }
            if let Some(usage) = parsed.get("usageMetadata") {
                let prompt = usage
                    .get("promptTokenCount")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as u32;
                let completion = usage
                    .get("candidatesTokenCount")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as u32;
                let total = usage
                    .get("totalTokenCount")
                    .and_then(Value::as_u64)
                    .unwrap_or((prompt + completion) as u64) as u32;
                acc.usage = Some(MiniAppAiUsage {
                    prompt_tokens: prompt,
                    completion_tokens: completion,
                    total_tokens: total,
                });
            }
        }
    }

    Ok(())
}

fn parse_non_streaming_json_response(
    provider: ProviderKind,
    body: &Value,
    sink: Option<&(DaemonEventBus, String, String)>,
) -> Result<SparkAiCompleteOutput, String> {
    if let Some(err) = body.get("error") {
        let msg = err
            .get("message")
            .and_then(Value::as_str)
            .or_else(|| err.as_str())
            .unwrap_or("Upstream AI provider error");
        return Err(msg.to_string());
    }

    let mut acc = SseAccum::default();
    match provider {
        ProviderKind::OpenAiChat => {
            process_sse_data(provider, None, &body.to_string(), &mut acc, sink)?;
        }
        ProviderKind::OpenAiResponses => {
            if let Some(text) = body.get("output_text").and_then(Value::as_str) {
                acc.full_text.push_str(text);
                emit_chunk_if_needed(sink, Some(text.to_string()), None);
            } else if let Some(outputs) = body.get("output").and_then(Value::as_array) {
                for item in outputs {
                    if let Some(contents) = item.get("content").and_then(Value::as_array) {
                        for block in contents {
                            if let Some(text) = block.get("text").and_then(Value::as_str) {
                                acc.full_text.push_str(text);
                                emit_chunk_if_needed(sink, Some(text.to_string()), None);
                            }
                        }
                    }
                }
            }
            if let Some(usage) = body.get("usage") {
                let prompt = usage
                    .get("input_tokens")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as u32;
                let completion = usage
                    .get("output_tokens")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as u32;
                let total = usage
                    .get("total_tokens")
                    .and_then(Value::as_u64)
                    .unwrap_or((prompt + completion) as u64) as u32;
                acc.usage = Some(MiniAppAiUsage {
                    prompt_tokens: prompt,
                    completion_tokens: completion,
                    total_tokens: total,
                });
            }
        }
        ProviderKind::Anthropic => {
            if let Some(blocks) = body.get("content").and_then(Value::as_array) {
                for block in blocks {
                    if block.get("type").and_then(Value::as_str) == Some("text") {
                        if let Some(text) = block.get("text").and_then(Value::as_str) {
                            acc.full_text.push_str(text);
                            emit_chunk_if_needed(sink, Some(text.to_string()), None);
                        }
                    }
                }
            }
            if let Some(usage) = body.get("usage") {
                let prompt = usage
                    .get("input_tokens")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as u32;
                let completion = usage
                    .get("output_tokens")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as u32;
                acc.usage = Some(MiniAppAiUsage {
                    prompt_tokens: prompt,
                    completion_tokens: completion,
                    total_tokens: prompt.saturating_add(completion),
                });
            }
        }
        ProviderKind::GeminiNative => {
            process_sse_data(provider, None, &body.to_string(), &mut acc, sink)?;
        }
    }

    Ok(SparkAiCompleteOutput {
        text: acc.full_text,
        usage: acc.usage,
    })
}

async fn execute_streaming_completion(
    resolved: &ResolvedModelConfig,
    messages: &[MiniAppAiMessagePlan],
    max_tokens: Option<u32>,
    temperature: Option<f64>,
    cancel: Arc<StreamCancelHandle>,
    sink: Option<&(DaemonEventBus, String, String)>,
) -> Result<SparkAiCompleteOutput, String> {
    let endpoint = build_endpoint_url(resolved);
    let client = build_http_client(resolved, &endpoint)?;
    let body = build_request_body(resolved, messages, max_tokens, temperature);

    let mut req = client
        .post(&endpoint)
        .header("Accept", "text/event-stream, application/json")
        .header("Content-Type", "application/json");

    if let Some(ref api_key) = resolved.api_key {
        match resolved.provider {
            ProviderKind::Anthropic => {
                req = req
                    .header("x-api-key", api_key)
                    .header("anthropic-version", ANTHROPIC_API_VERSION);
            }
            ProviderKind::GeminiNative => {
                req = req.header("x-goog-api-key", api_key);
            }
            ProviderKind::OpenAiChat | ProviderKind::OpenAiResponses => {
                req = req.bearer_auth(api_key);
            }
        }
    } else if resolved.provider == ProviderKind::Anthropic {
        req = req.header("anthropic-version", ANTHROPIC_API_VERSION);
    }

    for (k, v) in &resolved.custom_headers {
        req = req.header(k, v);
    }

    let mut cancel_rx = cancel.subscribe();
    let response = tokio::select! {
        biased;
        _ = cancel_rx.wait_for(|&v| v) => {
            return Err("AI stream cancelled".to_string());
        }
        res = req.json(&body).send() => {
            res.map_err(|err| format!("AI request failed: {err}"))?
        }
    };

    if cancel.is_cancelled() {
        return Err("AI stream cancelled".to_string());
    }

    let status = response.status();
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    if !status.is_success() {
        let err_body = response.text().await.unwrap_or_default();
        let detail = err_body.trim();
        let truncated: String = detail.chars().take(400).collect();
        return Err(if truncated.is_empty() {
            format!("AI provider returned HTTP {}", status.as_u16())
        } else {
            format!("AI provider returned HTTP {}: {truncated}", status.as_u16())
        });
    }

    if content_type.contains("application/json") {
        let text = response
            .text()
            .await
            .map_err(|err| format!("Failed to read AI response body: {err}"))?;
        let parsed: Value = serde_json::from_str(&text)
            .map_err(|err| format!("Invalid JSON response from AI provider: {err}"))?;
        return parse_non_streaming_json_response(resolved.provider, &parsed, sink);
    }

    let mut byte_stream = response.bytes_stream();
    let mut line_buf = String::new();
    let mut current_event: Option<String> = None;
    let mut current_data = Vec::<String>::new();
    let mut acc = SseAccum::default();

    while !acc.finished {
        if cancel.is_cancelled() {
            break;
        }
        let next_chunk = tokio::select! {
            biased;
            _ = cancel_rx.wait_for(|&v| v) => {
                break;
            }
            chunk = byte_stream.next() => chunk,
        };
        let Some(chunk_res) = next_chunk else {
            break;
        };
        let chunk = chunk_res.map_err(|err| format!("AI stream read error: {err}"))?;
        let text = String::from_utf8_lossy(&chunk);
        line_buf.push_str(&text);

        while let Some(pos) = line_buf.find('\n') {
            let mut line = line_buf.drain(..=pos).collect::<String>();
            if line.ends_with('\n') {
                line.pop();
            }
            if line.ends_with('\r') {
                line.pop();
            }

            if line.is_empty() {
                if !current_data.is_empty() {
                    let joined = current_data.join("\n");
                    current_data.clear();
                    let ev = current_event.take();
                    process_sse_data(
                        resolved.provider,
                        ev.as_deref(),
                        &joined,
                        &mut acc,
                        sink,
                    )?;
                    if acc.finished {
                        break;
                    }
                } else {
                    current_event = None;
                }
                continue;
            }

            if line.starts_with(':') {
                continue;
            }
            if let Some(ev) = line.strip_prefix("event:") {
                current_event = Some(ev.trim().to_string());
            } else if let Some(data) = line.strip_prefix("data:") {
                let cleaned = data.strip_prefix(' ').unwrap_or(data);
                current_data.push(cleaned.to_string());
            }
        }
    }

    // Flush trailing buffered line/event if the server closed without a final blank line.
    if !cancel.is_cancelled() && !acc.finished {
        let trailing = line_buf.trim().to_string();
        if let Some(data) = trailing.strip_prefix("data:") {
            let cleaned = data.strip_prefix(' ').unwrap_or(data);
            current_data.push(cleaned.to_string());
        }
        if !current_data.is_empty() {
            let joined = current_data.join("\n");
            process_sse_data(
                resolved.provider,
                current_event.as_deref(),
                &joined,
                &mut acc,
                sink,
            )?;
        }
    }

    Ok(SparkAiCompleteOutput {
        text: acc.full_text,
        usage: acc.usage,
    })
}
