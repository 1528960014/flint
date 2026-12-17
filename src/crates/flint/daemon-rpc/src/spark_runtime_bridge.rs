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

#[path = "spark_surface_bridge.rs"]
pub mod spark_surface_bridge;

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
const EMBEDDED_WORKER_HOST_JS: &str =
    include_str!("../../../../apps/desktop/resources/worker_host.js");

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

type StreamRegistry = StdMutex<HashMap<(String, String), Arc<StreamCancelHandle>>>;

struct StreamCancelHandle {
    tx: watch::Sender<bool>,
}

impl StreamCancelHandle {
    fn new() -> Self {
        let (tx, _) = watch::channel(false);
        Self { tx }
    }

    fn cancel(&self) {
        self.tx.send_replace(true);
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
    ai_streams: Arc<StreamRegistry>,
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
        *guard = Some(events.clone());
        drop(guard);
        spark_surface_bridge::install_global_host(self.sparks_dir.clone(), events);
    }

    fn record_event_bus(&self, events: &DaemonEventBus) {
        let installed = {
            let mut guard = self.events.write().unwrap_or_else(|p| p.into_inner());
            if guard.is_none() {
                *guard = Some(events.clone());
                true
            } else {
                false
            }
        };
        if installed {
            spark_surface_bridge::install_global_host(self.sparks_dir.clone(), events.clone());
        }
    }

    // ------------------------------------------------------------------------
    // Spark WebView Agent Surface Request/Response Bridge
    // ------------------------------------------------------------------------

    pub fn surface_mark_ready(&self, ready: bool) -> usize {
        spark_surface_bridge::mark_ready(ready)
    }

    pub fn surface_is_ready(&self) -> bool {
        spark_surface_bridge::is_ready()
    }

    pub fn surface_report_result(
        &self,
        request_id: &str,
        success: bool,
        result: Option<Value>,
        error: Option<String>,
    ) -> bool {
        spark_surface_bridge::report_result(request_id, success, result, error)
    }

    pub async fn surface_list_apps(
        &self,
    ) -> Result<Vec<flint_spark_runtime::web_surface::SparkWebAppSummary>, String> {
        spark_surface_bridge::global().list_apps().await
    }

    pub async fn surface_open(
        &self,
        app_id: &str,
    ) -> Result<flint_spark_runtime::web_surface::SparkWebSurfaceInfo, String> {
        spark_surface_bridge::global()
            .open_app(
                openbitfun_core::service::host_bridges::miniapp_surface::MiniAppWebOpenRequest {
                    app_id: app_id.to_string(),
                },
            )
            .await
    }

    pub async fn surface_execute(
        &self,
        command: openbitfun_core::service::host_bridges::miniapp_surface::MiniAppWebCommand,
    ) -> Result<Value, String> {
        spark_surface_bridge::global()
            .execute_command(command)
            .await
    }

    pub async fn surface_list_agent_tools(&self, app_id: Option<&str>) -> Result<Value, String> {
        spark_surface_bridge::global()
            .list_agent_tools(app_id)
            .await
    }

    pub async fn surface_invoke_agent_tool(
        &self,
        app_id: &str,
        tool_name: &str,
        params: Value,
        auto_wake: bool,
        timeout_ms: Option<u64>,
    ) -> Result<Value, String> {
        spark_surface_bridge::global()
            .invoke_agent_tool(app_id, tool_name, params, auto_wake, timeout_ms)
            .await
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
        let defaults = ai.get("default_models").or_else(|| ai.get("defaultModels"));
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
            if let Some(prev) = self
                .ai_streams
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .insert((params.spark_id.clone(), sid.clone()), Arc::clone(&cancel))
            {
                prev.cancel();
            }
        }

        let stream_events = maybe_stream_id
            .as_ref()
            .map(|sid| (events.clone(), params.spark_id.clone(), sid.clone()));

        let mut outcome = execute_streaming_completion(
            &resolved,
            &plan.messages,
            effective_max_tokens,
            params.temperature,
            Arc::clone(&cancel),
            stream_events.as_ref(),
        )
        .await;

        if let Some(ref sid) = maybe_stream_id {
            finish_registered_stream(
                &self.ai_streams,
                &cancel,
                events,
                &params.spark_id,
                sid,
                &mut outcome,
            );
        }

        outcome.map_err(StreamFailure::message)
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
            let mut result = execute_streaming_completion(
                &resolved,
                &messages,
                effective_max_tokens,
                temperature,
                Arc::clone(&cancel),
                Some(&sink),
            )
            .await;

            finish_registered_stream(
                &registry,
                &cancel,
                &events,
                &spark_id,
                &stream_id,
                &mut result,
            );
        });

        Ok(response_stream_id)
    }

    pub fn ai_cancel(&self, spark_id: &str, stream_id: &str, _events: &DaemonEventBus) -> bool {
        let reg = self.ai_streams.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(handle) = reg.get(&(spark_id.to_string(), stream_id.to_string())) {
            handle.cancel();
            true
        } else {
            // No live request, so there is no cancellation terminal to publish.
            false
        }
    }

    pub fn cancel_spark_streams(&self, spark_id: &str) {
        let reg = self.ai_streams.lock().unwrap_or_else(|p| p.into_inner());
        for ((owner, _), handle) in reg.iter() {
            if owner == spark_id {
                handle.cancel();
            }
        }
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

    fn allow_env_worker_host_override() -> bool {
        cfg!(debug_assertions) || cfg!(test)
    }

    fn resolve_worker_host_path_sync(sparks_dir: &Path) -> Result<PathBuf, String> {
        if Self::allow_env_worker_host_override() {
            if let Ok(env_path) = std::env::var("FLINT_SPARK_WORKER_HOST") {
                let trimmed = env_path.trim();
                if !trimmed.is_empty() {
                    let candidate = PathBuf::from(trimmed);
                    if candidate.is_file() {
                        return Ok(candidate);
                    }
                }
            }
        }

        let mut candidates = Vec::new();
        if let Ok(exe) = std::env::current_exe() {
            if let Some(exe_dir) = exe.parent() {
                candidates.push(exe_dir.join("resources").join("worker_host.js"));
                candidates.push(exe_dir.join("worker_host.js"));
                if let Some(parent) = exe_dir.parent() {
                    candidates.push(
                        parent
                            .join("Resources")
                            .join("resources")
                            .join("worker_host.js"),
                    );
                    candidates.push(parent.join("Resources").join("worker_host.js"));
                    candidates.push(parent.join("resources").join("worker_host.js"));
                }
            }
        }
        for candidate in candidates {
            if candidate.is_file() {
                return Ok(candidate);
            }
        }

        Self::materialize_embedded_worker_host_in(sparks_dir)
    }

    fn materialize_embedded_worker_host_in(sparks_dir: &Path) -> Result<PathBuf, String> {
        // The host is CommonJS. A development checkout or app-data ancestor
        // may use "type":"module"; never run the source .js in that scope.
        let runtime_dir = sparks_dir.join(".runtime");
        fs::create_dir_all(&runtime_dir).map_err(|err| {
            log::warn!(
                "Failed to create Spark worker runtime dir '{}': {err}",
                runtime_dir.display()
            );
            format!("Failed to initialize Spark worker runtime directory: {err}")
        })?;
        let materialized = runtime_dir.join("worker_host.cjs");
        let needs_write = match fs::read_to_string(&materialized) {
            Ok(existing) => existing != EMBEDDED_WORKER_HOST_JS,
            Err(_) => true,
        };
        if needs_write {
            fs::write(&materialized, EMBEDDED_WORKER_HOST_JS).map_err(|err| {
                log::warn!(
                    "Failed to materialize worker_host.cjs at '{}': {err}",
                    materialized.display()
                );
                format!("Failed to materialize Spark worker host script: {err}")
            })?;
        }
        Ok(materialized)
    }

    #[cfg(test)]
    fn materialize_embedded_worker_host(&self) -> Result<PathBuf, String> {
        Self::materialize_embedded_worker_host_in(&self.sparks_dir)
    }

    async fn ensure_worker_pool(&self) -> Result<Arc<SparkWorkerPool>, String> {
        let mut guard = self.worker_pool.lock().await;
        if let Some(pool) = guard.as_ref() {
            return Ok(Arc::clone(pool));
        }

        let event_sink: SharedSparkWorkerEventSink = Arc::new(DaemonSparkWorkerEventSink {
            events: Arc::clone(&self.events),
        });
        let override_runtime = self
            .runtime_override
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        let worker_host_override = self
            .worker_host_override
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        let sparks_dir = self.sparks_dir.clone();

        // Resolve/materialize worker_host.cjs and probe Bun/Node off the async executor
        // so first-time worker startup never stalls concurrent RPC handlers.
        let (worker_host_path, runtime) = tokio::task::spawn_blocking(move || {
            let host_path = match worker_host_override {
                Some(custom) => custom,
                None => Self::resolve_worker_host_path_sync(&sparks_dir)?,
            };
            let detected = match override_runtime {
                Some(rt) => rt,
                None => detect_runtime().ok_or_else(|| {
                    "No JS runtime found (install Bun or Node.js)".to_string()
                })?,
            };
            Ok::<_, String>((host_path, detected))
        })
        .await
        .map_err(|err| format!("Spark worker runtime probe task failed: {err}"))??;

        let pool = SparkWorkerPool::from_runtime(
            self.sparks_dir.clone(),
            worker_host_path,
            runtime,
            Some(event_sink),
        );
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
        match tokio::task::spawn_blocking(detect_runtime)
            .await
            .ok()
            .flatten()
        {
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

        // Old callers use worker.call even for framework methods. A choice
        // of transport must not select the JS implementation of a permission check.
        if is_host_primitive(method) {
            let result = self
                .worker_host_call(
                    &ctx.spark_id,
                    &ctx.spark_dir,
                    &ctx.permissions,
                    false,
                    ctx.workspace_path.as_deref(),
                    &ctx.granted_paths,
                    method,
                    params,
                )
                .await?;
            return Ok((result, false));
        }
        if ctx.permissions.node.as_ref().is_some_and(|n| !n.enabled) {
            return Err("Node worker permission is disabled".into());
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
            if method == "os.info" && !permissions.host.as_ref().is_some_and(|h| h.system_info) {
                return Err("This reviewed Spark does not have system-info permission.".into());
            }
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

    pub async fn worker_stop(&self, spark_id: &str, reason: &str, events: &DaemonEventBus) -> bool {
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
        if ctx.market_strict || ctx.permissions.node.as_ref().is_some_and(|n| !n.enabled) {
            return Err("Node worker permission is disabled".into());
        }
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
        if is_host_primitive(method) {
            return self
                .worker_host_call(
                    spark_id,
                    draft_dir,
                    permissions,
                    false,
                    workspace_path,
                    granted_paths,
                    method,
                    params,
                )
                .await;
        }
        if permissions.node.as_ref().is_some_and(|n| !n.enabled) {
            return Err("Node worker permission is disabled".into());
        }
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
        let _ = spark_surface_bridge::mark_ready(false);
        {
            let reg = self.ai_streams.lock().unwrap_or_else(|p| p.into_inner());
            for handle in reg.values() {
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
        .ok_or_else(|| "Isolated Sparks must use a non-empty shell.exec args array.".to_string())?;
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

#[derive(Debug)]
enum StreamFailure {
    Cancelled,
    Failed(String),
}

impl From<String> for StreamFailure {
    fn from(err: String) -> Self {
        Self::Failed(err)
    }
}

impl StreamFailure {
    fn message(self) -> String {
        match self {
            Self::Cancelled => "AI stream cancelled".into(),
            Self::Failed(err) => err,
        }
    }
}

fn finish_registered_stream(
    registry: &StreamRegistry,
    handle: &Arc<StreamCancelHandle>,
    events: &DaemonEventBus,
    spark_id: &str,
    stream_id: &str,
    result: &mut Result<SparkAiCompleteOutput, StreamFailure>,
) {
    let mut reg = registry.lock().unwrap_or_else(|p| p.into_inner());
    let key = (spark_id.to_string(), stream_id.to_string());
    if handle.is_cancelled() {
        *result = Err(StreamFailure::Cancelled);
    }
    if !reg
        .get(&key)
        .is_some_and(|active| Arc::ptr_eq(active, handle))
    {
        return; // A replacement owns this ID and must publish its own terminal.
    }
    reg.remove(&key);
    let payload = match &*result {
        Ok(out) => ai_stream_done_payload(spark_id, stream_id, out.text.clone(), out.usage.clone()),
        Err(StreamFailure::Cancelled) => {
            let mut done = ai_stream_done_payload(spark_id, stream_id, "", None);
            done.data["cancelled"] = Value::Bool(true);
            done
        }
        Err(StreamFailure::Failed(err)) => ai_stream_error_payload(spark_id, stream_id, err),
    };
    if let Ok(value) = serde_json::to_value(payload) {
        events.emit(SPARK_AI_STREAM_EVENT, value);
    }
}

#[derive(Default)]
struct SseAccum {
    full_text: String,
    usage: Option<MiniAppAiUsage>,
    anthropic_input_tokens: u32,
    anthropic_output_tokens: u32,
    // Chat providers may send a usage-only event after their final choice.
    finish_reason_seen: bool,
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
    if trimmed == "[DONE]"
        && matches!(
            provider,
            ProviderKind::OpenAiChat | ProviderKind::OpenAiResponses
        )
    {
        acc.finished = true;
        return Ok(());
    }

    let parsed: Value = serde_json::from_str(trimmed)
        .map_err(|err| format!("Invalid JSON in AI SSE event: {err}"))?;

    if !parsed.is_object() {
        return Err("Invalid AI SSE event: expected a JSON object".into());
    }
    if let Some(err_obj) = parsed.get("error").filter(|e| !e.is_null()) {
        let msg = err_obj
            .get("message")
            .and_then(Value::as_str)
            .or_else(|| err_obj.as_str())
            .unwrap_or("Upstream AI provider stream error");
        return Err(msg.to_string());
    }
    if parsed.get("type").and_then(Value::as_str).or(event_name) == Some("error") {
        return Err(parsed
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("Upstream AI provider stream error")
            .into());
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
                acc.finish_reason_seen |= matches!(
                    choice.get("finish_reason").and_then(Value::as_str),
                    Some("stop" | "length" | "tool_calls" | "function_call" | "content_filter")
                );
                let delta = choice.get("delta").or_else(|| choice.get("message"));
                let text = delta
                    .and_then(|d| d.get("content"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let reasoning = delta
                    .and_then(|d| d.get("reasoning_content").or_else(|| d.get("reasoning")))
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
                "response.incomplete" => return Err("OpenAI Responses stream incomplete".into()),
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
            acc.finish_reason_seen |= matches!(
                parsed
                    .pointer("/candidates/0/finishReason")
                    .and_then(Value::as_str),
                Some(
                    "STOP"
                        | "MAX_TOKENS"
                        | "SAFETY"
                        | "RECITATION"
                        | "LANGUAGE"
                        | "OTHER"
                        | "BLOCKLIST"
                        | "PROHIBITED_CONTENT"
                        | "SPII"
                        | "MALFORMED_FUNCTION_CALL"
                        | "IMAGE_SAFETY"
                        | "IMAGE_PROHIBITED_CONTENT"
                        | "IMAGE_OTHER"
                        | "NO_IMAGE"
                        | "IMAGE_RECITATION"
                        | "UNEXPECTED_TOOL_CALL"
                        | "TOO_MANY_TOOL_CALLS"
                )
            );
            if let Some(parts) = parsed
                .pointer("/candidates/0/content/parts")
                .and_then(Value::as_array)
            {
                for part in parts {
                    if let Some(text) = part.get("text").and_then(Value::as_str) {
                        if !text.is_empty() {
                            let is_thought = part
                                .get("thought")
                                .and_then(Value::as_bool)
                                .unwrap_or(false);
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

#[derive(Default)]
struct SseDecoder {
    line: Vec<u8>,
    event: Vec<u8>,
    data: Vec<u8>,
    after_cr: bool,
    started: bool,
    acc: SseAccum,
}

impl SseDecoder {
    fn push(
        &mut self,
        provider: ProviderKind,
        chunk: &[u8],
        sink: Option<&(DaemonEventBus, String, String)>,
    ) -> Result<(), String> {
        for &byte in chunk {
            if self.acc.finished {
                break;
            }
            if self.after_cr && byte == b'\n' {
                self.after_cr = false;
                continue;
            }
            self.after_cr = byte == b'\r';
            if self.after_cr || byte == b'\n' {
                self.end_line(provider, sink)?;
                self.line.clear();
            } else {
                self.line.push(byte);
            }
        }
        Ok(())
    }

    fn end_line(
        &mut self,
        provider: ProviderKind,
        sink: Option<&(DaemonEventBus, String, String)>,
    ) -> Result<(), String> {
        let mut line = self.line.as_slice();
        if !self.started {
            self.started = true;
            line = line.strip_prefix(b"\xef\xbb\xbf").unwrap_or(line);
        }
        if line.is_empty() {
            if !self.data.is_empty() {
                self.data.pop(); // Last SSE data newline is not part of the payload.
                let utf8_error = |e| format!("Invalid UTF-8 in AI SSE event: {e}");
                let data = std::str::from_utf8(&self.data).map_err(utf8_error)?;
                let name = std::str::from_utf8(&self.event).map_err(utf8_error)?;
                process_sse_data(provider, Some(name), data, &mut self.acc, sink)?;
                self.data.clear();
            }
            self.event.clear();
        } else {
            let (field, rest) = line
                .iter()
                .position(|&b| b == b':')
                .map_or((line, &[][..]), |i| (&line[..i], &line[i + 1..]));
            let value = rest.strip_prefix(b" ").unwrap_or(rest);
            match field {
                b"event" => {
                    self.event.clear();
                    self.event.extend_from_slice(value);
                }
                b"data" => {
                    self.data.extend_from_slice(value);
                    self.data.push(b'\n');
                }
                _ => {} // comment, id, retry, or an extension field
            }
        }
        Ok(())
    }

    fn finish(self) -> Result<SparkAiCompleteOutput, String> {
        if !self.acc.finished
            && !(self.acc.finish_reason_seen
                && self.line.is_empty()
                && self.event.is_empty()
                && self.data.is_empty())
        {
            return Err(
                "Unexpected EOF in AI SSE stream (missing terminal or truncated event)".into(),
            );
        }
        Ok(SparkAiCompleteOutput {
            text: self.acc.full_text,
            usage: self.acc.usage,
        })
    }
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
) -> Result<SparkAiCompleteOutput, StreamFailure> {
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
            return Err(StreamFailure::Cancelled);
        }
        res = req.json(&body).send() => {
            res.map_err(|err| format!("AI request failed: {err}"))?
        }
    };

    if cancel.is_cancelled() {
        return Err(StreamFailure::Cancelled);
    }

    let status = response.status();
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    if !status.is_success() {
        let err_body = tokio::select! {
            biased;
            _ = cancel_rx.wait_for(|&v| v) => return Err(StreamFailure::Cancelled),
            body = response.text() => body.unwrap_or_default(),
        };
        let detail = err_body.trim();
        let truncated: String = detail.chars().take(400).collect();
        return Err(if truncated.is_empty() {
            format!("AI provider returned HTTP {}", status.as_u16())
        } else {
            format!("AI provider returned HTTP {}: {truncated}", status.as_u16())
        }
        .into());
    }

    if content_type.contains("application/json") {
        let bytes = tokio::select! {
            biased;
            _ = cancel_rx.wait_for(|&v| v) => return Err(StreamFailure::Cancelled),
            body = response.bytes() => body.map_err(|err| format!("Failed to read AI response body: {err}"))?,
        };
        let parsed: Value = serde_json::from_slice(&bytes)
            .map_err(|err| format!("Invalid JSON response from AI provider: {err}"))?;
        return parse_non_streaming_json_response(resolved.provider, &parsed, sink)
            .map_err(Into::into);
    }

    read_sse(resolved.provider, response.bytes_stream(), &cancel, sink).await
}

async fn read_sse<B: AsRef<[u8]>, E: std::fmt::Display>(
    provider: ProviderKind,
    mut byte_stream: impl futures_util::Stream<Item = Result<B, E>> + Unpin,
    cancel: &StreamCancelHandle,
    sink: Option<&(DaemonEventBus, String, String)>,
) -> Result<SparkAiCompleteOutput, StreamFailure> {
    let mut cancel_rx = cancel.subscribe();
    let mut decoder = SseDecoder::default();
    while !decoder.acc.finished {
        let next = tokio::select! {
            biased;
            _ = cancel_rx.wait_for(|&v| v) => return Err(StreamFailure::Cancelled),
            next = byte_stream.next() => next,
        };
        let Some(chunk) = next else { break };
        let bytes = chunk.map_err(|err| format!("AI stream read error: {err}"))?;
        decoder.push(provider, bytes.as_ref(), sink)?;
    }
    if cancel.is_cancelled() {
        return Err(StreamFailure::Cancelled);
    }
    decoder.finish().map_err(Into::into)
}

#[cfg(test)]
mod sse_tests {
    use super::*;

    fn decode(provider: ProviderKind, bytes: &[u8]) -> Result<SparkAiCompleteOutput, String> {
        let mut decoder = SseDecoder::default();
        // Include splits inside CRLF, a JSON token, the delimiter and each UTF-8 scalar.
        for byte in bytes.chunks(1) {
            decoder.push(provider, byte, None)?;
        }
        decoder.finish()
    }

    #[test]
    fn chinese_delta_split_at_every_byte_in_multiline_event() {
        let wire = concat!(
            ": heartbeat\r\n\r\n",
            "data: {\"choices\":\r\n",
            "data: [{\"delta\":{\"content\":\"你好，世界\"}}]}\r\n\r\n",
            "data: [DONE]\r\n\r\n",
        );
        assert_eq!(
            decode(ProviderKind::OpenAiChat, wire.as_bytes())
                .unwrap()
                .text,
            "你好，世界"
        );
    }

    #[test]
    fn invalid_json_and_utf8_are_errors_even_before_done() {
        for (wire, error) in [
            (&b"data: {oops}\n\ndata: [DONE]\n\n"[..], "Invalid JSON"),
            (b"data: \xff\n\ndata: [DONE]\n\n", "Invalid UTF-8"),
        ] {
            assert!(decode(ProviderKind::OpenAiChat, wire)
                .unwrap_err()
                .contains(error));
        }
    }

    #[test]
    fn incomplete_event_or_missing_terminal_is_not_success() {
        for wire in [
            "",
            "data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n",
            "data: [DONE]",
            "data: [DONE]\n",
            "data: {\"choices\":[{\"finish_reason\":null}]}\n\n",
            "data: {\"choices\":[{\"finish_reason\":\"unknown\"}]}\n\n",
            "data: {\"choices\":[{\"finish_reason\":\"stop\"}]}\n\ndata: {",
        ] {
            assert!(decode(ProviderKind::OpenAiChat, wire.as_bytes())
                .unwrap_err()
                .contains("Unexpected EOF"));
        }
    }

    #[test]
    fn provider_terminals_are_accepted_without_dropping_chat_usage() {
        let chat = concat!(
            "data: {\"choices\":[{\"finish_reason\":\"length\"}]}\n\n",
            "data: {\"usage\":{\"total_tokens\":9},\"choices\":[]}\n\n"
        );
        assert_eq!(
            decode(ProviderKind::OpenAiChat, chat.as_bytes())
                .unwrap()
                .usage
                .unwrap()
                .total_tokens,
            9
        );
        for (provider, wire) in [
            (ProviderKind::Anthropic, "event: message_stop\rdata: {}\r\r"),
            (
                ProviderKind::OpenAiResponses,
                "data: {\"type\":\"response.completed\"}\n\n",
            ),
            (
                ProviderKind::GeminiNative,
                "data: {\"candidates\":[{\"finishReason\":\"STOP\"}]}\n\n",
            ),
        ] {
            assert!(decode(provider, wire.as_bytes()).is_ok());
        }
    }

    #[test]
    fn terminal_frames_distinguish_interruption_cancellation_and_replaced_streams() {
        let bus = DaemonEventBus::new(8);
        let mut rx = bus.subscribe();
        let reg = StreamRegistry::default();
        let key = ("spark".to_string(), "stream".to_string());
        let old = Arc::new(StreamCancelHandle::new());
        let active = Arc::new(StreamCancelHandle::new());
        reg.lock().unwrap().insert(key.clone(), Arc::clone(&active));
        old.cancel();
        let mut result = Err(StreamFailure::Cancelled);
        finish_registered_stream(&reg, &old, &bus, &key.0, &key.1, &mut result);
        assert!(rx.try_recv().is_err() && reg.lock().unwrap().contains_key(&key));
        let mut result = Err(StreamFailure::Failed("Unexpected EOF".into()));
        finish_registered_stream(&reg, &active, &bus, &key.0, &key.1, &mut result);
        let failure = rx.try_recv().unwrap().payload;
        assert_eq!(failure["type"], "error");
        assert_eq!(failure["data"]["message"], "Unexpected EOF");

        reg.lock().unwrap().insert(key.clone(), Arc::clone(&active));
        active.cancel();
        let mut result = Ok(SparkAiCompleteOutput {
            text: "partial".into(),
            usage: None,
        });
        finish_registered_stream(&reg, &active, &bus, &key.0, &key.1, &mut result);
        assert!(matches!(result, Err(StreamFailure::Cancelled)));
        let cancelled = rx.try_recv().unwrap().payload;
        assert_eq!(cancelled["type"], "done");
        assert_eq!(cancelled["data"]["cancelled"], true);
    }

    #[tokio::test]
    async fn cancellation_after_partial_text_is_not_success_or_unexpected_eof() {
        let cancel = StreamCancelHandle::new();
        let bytes = b"data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n";
        let chunks = futures_util::stream::iter([Ok::<_, String>(&bytes[..])])
            .chain(futures_util::stream::pending());
        let read = read_sse(ProviderKind::OpenAiChat, chunks, &cancel, None);
        tokio::pin!(read);
        assert!(futures_util::poll!(&mut read).is_pending());
        cancel.cancel();
        assert!(matches!(read.await, Err(StreamFailure::Cancelled)));

        // Cancel-before-subscribe must persist, even if EOF is already available.
        let empty = futures_util::stream::empty::<Result<&[u8], String>>();
        assert!(matches!(
            read_sse(ProviderKind::OpenAiChat, empty, &cancel, None).await,
            Err(StreamFailure::Cancelled)
        ));
    }

    #[test]
    fn security_worker_host_env_override_gated_and_errors_omit_host_paths() {
        // In test/debug builds env override gate is enabled; release builds compile it out.
        assert_eq!(
            DaemonSparkRuntimeBridge::allow_env_worker_host_override(),
            cfg!(debug_assertions) || cfg!(test)
        );

        let tmp_base = std::env::temp_dir().join(format!(
            "flint-spark-rt-sec-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&tmp_base).unwrap();

        // Case 1: sparks_dir is a regular file so `.runtime` creation must deterministically fail
        // and return a redacted error without disclosing the local filesystem path.
        let blocker_file = tmp_base.join("not-a-dir");
        fs::write(&blocker_file, b"x").unwrap();
        let bridge_dir_fail = DaemonSparkRuntimeBridge::new(
            blocker_file.clone(),
            Arc::new(ConfigStore::new(tmp_base.join("app.json"))),
        );
        let dir_err = bridge_dir_fail
            .materialize_embedded_worker_host()
            .expect_err("materialization must fail when sparks_dir is a regular file");
        let blocker_str = blocker_file.to_string_lossy();
        assert!(
            dir_err.starts_with("Failed to initialize Spark worker runtime directory:"),
            "unexpected runtime dir error: {dir_err}"
        );
        assert!(
            !dir_err.contains(blocker_str.as_ref()),
            "error must not leak absolute host path: {dir_err}"
        );

        // Case 2: `.runtime/worker_host.cjs` is a directory so writing the script must fail
        // and also omit the local filesystem path from the returned error string.
        let write_fail_root = tmp_base.join("sparks-write-fail");
        let blocker_script_dir = write_fail_root.join(".runtime").join("worker_host.cjs");
        fs::create_dir_all(&blocker_script_dir).unwrap();
        let bridge_write_fail = DaemonSparkRuntimeBridge::new(
            write_fail_root.clone(),
            Arc::new(ConfigStore::new(tmp_base.join("app2.json"))),
        );
        let write_err = bridge_write_fail
            .materialize_embedded_worker_host()
            .expect_err("materialization must fail when worker_host.cjs is a directory");
        let write_root_str = write_fail_root.to_string_lossy();
        assert!(
            write_err.starts_with("Failed to materialize Spark worker host script:"),
            "unexpected script write error: {write_err}"
        );
        assert!(
            !write_err.contains(write_root_str.as_ref()),
            "error must not leak absolute host path: {write_err}"
        );

        // Case 3: clean sparks_dir succeeds and materializes EMBEDDED_WORKER_HOST_JS.
        let clean_root = tmp_base.join("sparks-clean");
        fs::create_dir_all(&clean_root).unwrap();
        let bridge_ok = DaemonSparkRuntimeBridge::new(
            clean_root.clone(),
            Arc::new(ConfigStore::new(tmp_base.join("app3.json"))),
        );
        let materialized = bridge_ok
            .materialize_embedded_worker_host()
            .expect("materialization must succeed in a clean sparks_dir");
        assert_eq!(materialized, clean_root.join(".runtime").join("worker_host.cjs"));
        assert!(materialized.is_file());

        let _ = fs::remove_dir_all(&tmp_base);
    }
}
