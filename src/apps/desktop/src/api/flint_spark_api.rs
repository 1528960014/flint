//! Unified Flint Spark Desktop API (`flint_spark_*`).
//!
//! Consolidates the legacy 43 scattered `miniapp_*` commands into 10 strongly-typed
//! `flint_spark_*` commands backed by the zero-dependency `flint-spark-runtime` kernel.

use crate::api::app_state::AppState;
use crate::startup_trace::DesktopStartupTrace;
use futures::StreamExt;
use openbitfun_core::infrastructure::events::{emit_global_event, BackendEvent};
use openbitfun_core::service::config::types::{GlobalConfig, ModelCapability};
use openbitfun_core::spark::ai_bridge::{
    ai_stream_chunk_payload, ai_stream_done_payload, ai_stream_error_payload,
    available_models_for_permissions, plan_ai_chat_request, plan_ai_complete_request,
    require_enabled_ai_permissions, require_non_empty_ai_messages, require_non_empty_stream_id,
    MiniAppAiMessagePlan, MiniAppAiMessageRole, MiniAppAiModelDescriptor, MiniAppAiUsage,
};
use openbitfun_core::spark::lifecycle::{
    draft_worker_key, miniapp_worker_stopped_payload, should_emit_worker_restarted,
    should_stop_worker_for_runtime_update, spark_runtime_event_payload, worker_restart_reason,
    workspace_root_from_input, SparkCreateInput, SparkUpdatePatch,
};
use openbitfun_core::spark::rate_limit::{MiniAppRateLimitState, MiniAppRateLimitSubject};
use openbitfun_core::spark::{
    dispatch_host, is_host_primitive, EsmDep, NpmDep, RuntimeKind, Spark, SparkAiContext,
    SparkChrome, SparkManager, SparkMeta, SparkPermissions, SparkRuntimeProfile, SparkSource,
    SparkSurfaceManifest,
};
use openbitfun_core::util::types::Message;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, State};

// ============== Shared DTOs ==============

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkSourceDto {
    pub html: String,
    pub css: String,
    #[serde(default, alias = "ui_js")]
    pub ui_js: String,
    #[serde(default, alias = "esm_dependencies")]
    pub esm_dependencies: Vec<EsmDep>,
    #[serde(default, alias = "worker_js")]
    pub worker_js: String,
    #[serde(default, alias = "npm_dependencies")]
    pub npm_dependencies: Vec<NpmDep>,
}

impl From<SparkSourceDto> for SparkSource {
    fn from(d: SparkSourceDto) -> Self {
        SparkSource {
            html: d.html,
            css: d.css,
            ui_js: d.ui_js,
            esm_dependencies: d.esm_dependencies,
            worker_js: d.worker_js,
            npm_dependencies: d.npm_dependencies,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkGetRequest {
    pub spark_id: String,
    #[serde(default)]
    pub appearance_mode: Option<String>,
    #[serde(default)]
    pub workspace_path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkCreateRequest {
    pub name: String,
    pub description: String,
    #[serde(default = "default_spark_icon")]
    pub icon: String,
    #[serde(default = "default_spark_category")]
    pub category: String,
    #[serde(default)]
    pub tags: Vec<String>,
    pub source: SparkSourceDto,
    #[serde(default)]
    pub permissions: SparkPermissions,
    #[serde(default, alias = "ai_context")]
    pub ai_context: Option<SparkAiContext>,
    #[serde(default)]
    pub chrome: Option<SparkChrome>,
    #[serde(default, alias = "spark_surfaces")]
    pub spark_surfaces: Option<SparkSurfaceManifest>,
    #[serde(default)]
    pub workspace_path: Option<String>,
}

fn default_spark_icon() -> String {
    "sparkles".to_string()
}

fn default_spark_category() -> String {
    "utility".to_string()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkUpdateRequest {
    pub spark_id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
    #[serde(default)]
    pub source: Option<SparkSourceDto>,
    #[serde(default)]
    pub permissions: Option<SparkPermissions>,
    #[serde(default, alias = "ai_context")]
    pub ai_context: Option<SparkAiContext>,
    #[serde(default)]
    pub chrome: Option<SparkChrome>,
    #[serde(default, alias = "spark_surfaces")]
    pub spark_surfaces: Option<SparkSurfaceManifest>,
    #[serde(default)]
    pub workspace_path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkDeleteRequest {
    pub spark_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum SparkManageRequest {
    #[serde(rename_all = "camelCase")]
    Rename {
        spark_id: String,
        #[serde(default)]
        display_name: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    SetIcon {
        spark_id: String,
        icon: String,
    },
    #[serde(rename_all = "camelCase")]
    Versions {
        spark_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Rollback {
        spark_id: String,
        version: u32,
    },
    #[serde(rename_all = "camelCase")]
    GrantWorkspace {
        spark_id: String,
    },
    #[serde(rename_all = "camelCase")]
    GrantPath {
        spark_id: String,
        path: String,
    },
    RuntimeStatus,
    #[serde(rename_all = "camelCase")]
    InstallDeps {
        spark_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Recompile {
        spark_id: String,
        #[serde(default)]
        appearance_mode: Option<String>,
        #[serde(default)]
        workspace_path: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    DialogMessage {
        spark_id: String,
        options: Value,
    },
    #[serde(rename_all = "camelCase")]
    ImportFromPath {
        path: String,
        #[serde(default)]
        workspace_path: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    SyncFromFs {
        spark_id: String,
        #[serde(default)]
        appearance_mode: Option<String>,
        #[serde(default)]
        workspace_path: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    CustomizationMetadata {
        spark_id: String,
    },
    #[serde(rename_all = "camelCase")]
    DeclineBuiltinUpdate {
        spark_id: String,
        builtin_version: u32,
        source_hash: String,
    },
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum SparkStorageRequest {
    #[serde(rename_all = "camelCase")]
    Get { spark_id: String, key: String },
    #[serde(rename_all = "camelCase")]
    Set {
        spark_id: String,
        key: String,
        value: Value,
    },
    #[serde(rename_all = "camelCase")]
    DraftGet {
        spark_id: String,
        draft_id: String,
        key: String,
    },
    #[serde(rename_all = "camelCase")]
    DraftSet {
        spark_id: String,
        draft_id: String,
        key: String,
        value: Value,
    },
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum SparkWorkerRequest {
    #[serde(rename_all = "camelCase")]
    Call {
        spark_id: String,
        method: String,
        #[serde(default)]
        params: Value,
        #[serde(default)]
        workspace_path: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    HostCall {
        spark_id: String,
        method: String,
        #[serde(default)]
        params: Value,
        #[serde(default)]
        workspace_path: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Stop {
        spark_id: String,
    },
    ListRunning,
    #[serde(rename_all = "camelCase")]
    DraftCall {
        spark_id: String,
        draft_id: String,
        method: String,
        #[serde(default)]
        params: Value,
        #[serde(default)]
        workspace_path: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    DraftHostCall {
        spark_id: String,
        draft_id: String,
        method: String,
        #[serde(default)]
        params: Value,
        #[serde(default)]
        workspace_path: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    DraftStop {
        spark_id: String,
        draft_id: String,
    },
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum SparkDraftRequest {
    #[serde(rename_all = "camelCase")]
    Create {
        spark_id: String,
        #[serde(default)]
        appearance_mode: Option<String>,
        #[serde(default)]
        workspace_path: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Get { spark_id: String, draft_id: String },
    #[serde(rename_all = "camelCase")]
    SyncFromFs {
        spark_id: String,
        draft_id: String,
        #[serde(default)]
        appearance_mode: Option<String>,
        #[serde(default)]
        workspace_path: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    SetPermissions {
        spark_id: String,
        draft_id: String,
        permissions: SparkPermissions,
        #[serde(default)]
        appearance_mode: Option<String>,
        #[serde(default)]
        workspace_path: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    PermissionDiff { spark_id: String, draft_id: String },
    #[serde(rename_all = "camelCase")]
    Apply {
        spark_id: String,
        draft_id: String,
        #[serde(default)]
        appearance_mode: Option<String>,
        #[serde(default)]
        workspace_path: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Discard { spark_id: String, draft_id: String },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkAiChatMessage {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum SparkAiRequest {
    #[serde(rename_all = "camelCase")]
    Complete {
        spark_id: String,
        prompt: String,
        #[serde(default)]
        system_prompt: Option<String>,
        #[serde(default)]
        model: Option<String>,
        #[serde(default)]
        max_tokens: Option<u32>,
        #[serde(default)]
        temperature: Option<f64>,
    },
    #[serde(rename_all = "camelCase")]
    Chat {
        spark_id: String,
        messages: Vec<SparkAiChatMessage>,
        stream_id: String,
        #[serde(default)]
        system_prompt: Option<String>,
        #[serde(default)]
        model: Option<String>,
        #[serde(default)]
        max_tokens: Option<u32>,
        #[serde(default)]
        temperature: Option<f64>,
    },
    #[serde(rename_all = "camelCase")]
    Cancel { spark_id: String, stream_id: String },
    #[serde(rename_all = "camelCase")]
    ListModels { spark_id: String },
}

#[derive(Debug, Serialize)]
pub struct RuntimeStatus {
    pub available: bool,
    pub kind: Option<String>,
    pub version: Option<String>,
    pub path: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct RecompileResult {
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warnings: Option<Vec<String>>,
}

// ============== Internal helpers ==============

static AI_STREAM_REGISTRY: OnceLock<Mutex<HashMap<(String, String), Arc<AtomicBool>>>> =
    OnceLock::new();
static AI_RATE_LIMITER: OnceLock<Mutex<MiniAppRateLimitState>> = OnceLock::new();

fn ai_stream_registry() -> &'static Mutex<HashMap<(String, String), Arc<AtomicBool>>> {
    AI_STREAM_REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

fn ai_rate_limiter() -> &'static Mutex<MiniAppRateLimitState> {
    AI_RATE_LIMITER.get_or_init(|| Mutex::new(MiniAppRateLimitState::default()))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

async fn emit_spark_event(event_name: &str, payload: Value) {
    let _ = emit_global_event(BackendEvent::Custom {
        event_name: event_name.to_string(),
        payload,
    })
    .await;
}

async fn maybe_stop_worker(state: &State<'_, AppState>, app: &Spark) {
    if should_stop_worker_for_runtime_update(app) {
        if let Some(ref pool) = state.spark_worker_pool {
            pool.stop(&app.id).await;
        }
        emit_spark_event(
            "spark-worker-stopped",
            miniapp_worker_stopped_payload(&app.id, "pending-restart"),
        )
        .await;
    }
}

async fn ensure_worker_dependencies(
    state: &State<'_, AppState>,
    spark_id: &str,
    app: &mut Spark,
) -> Result<bool, String> {
    let pool = state
        .spark_worker_pool
        .as_ref()
        .ok_or_else(|| "JS Worker pool not initialized".to_string())?;
    let app_dir = state.spark_manager.spark_dir(spark_id);
    let needs_install = !app.source.npm_dependencies.is_empty()
        && (app.runtime.deps_dirty || !app_dir.join("node_modules").exists());
    if !needs_install {
        return Ok(false);
    }

    let install = pool
        .install_deps_in_dir(&app_dir, &app.source.npm_dependencies)
        .await
        .map_err(|e| e.to_string())?;
    if !install.success {
        let details = if !install.stderr.trim().is_empty() {
            install.stderr
        } else {
            install.stdout
        };
        return Err(format!(
            "Spark dependencies install failed for {spark_id}: {}",
            details.trim()
        ));
    }

    pool.stop(spark_id).await;
    *app = state
        .spark_manager
        .mark_deps_installed(spark_id)
        .await
        .map_err(|e| e.to_string())?;
    emit_spark_event(
        "spark-updated",
        spark_runtime_event_payload(app, "deps-installed"),
    )
    .await;
    Ok(true)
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

fn build_messages_for_ai_plan(messages: Vec<MiniAppAiMessagePlan>) -> Vec<Message> {
    messages
        .into_iter()
        .map(|message| match message.role {
            MiniAppAiMessageRole::System => Message::system(message.content),
            MiniAppAiMessageRole::Assistant => Message::assistant(message.content),
            MiniAppAiMessageRole::User => Message::user(message.content),
        })
        .collect()
}

pub(crate) fn cancel_spark_streams(spark_id: &str) {
    ai_stream_registry()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .retain(|(owner, _), flag| {
            if owner == spark_id {
                flag.store(true, Ordering::SeqCst);
                false
            } else {
                true
            }
        });
}

// ============== Core CRUD Commands ==============

#[tauri::command]
pub async fn flint_spark_list(
    state: State<'_, AppState>,
    startup_trace: State<'_, DesktopStartupTrace>,
) -> Result<Vec<SparkMeta>, String> {
    let trace_started = Instant::now();
    let result = state.spark_manager.list().await.map_err(|e| e.to_string());
    startup_trace.record_tauri_command_elapsed("flint_spark_list", None, trace_started);
    result
}

#[tauri::command]
pub async fn flint_spark_get(
    state: State<'_, AppState>,
    request: SparkGetRequest,
) -> Result<Spark, String> {
    let mut app = state
        .spark_manager
        .get(&request.spark_id)
        .await
        .map_err(|e| e.to_string())?;
    let appearance_mode = request.appearance_mode.as_deref().unwrap_or("dark");
    let workspace_root = workspace_root_from_input(request.workspace_path.as_deref());
    let compile = if app.runtime_profile == SparkRuntimeProfile::MarketStrict {
        SparkManager::compile_market_source
    } else {
        SparkManager::compile_source
    };
    match compile(
        &state.spark_manager,
        &request.spark_id,
        &app.source,
        &app.permissions,
        appearance_mode,
        workspace_root.as_deref(),
    ) {
        Ok(html) => app.compiled_html = html,
        Err(e) => log::warn!("flint_spark_get: recompile failed, using cached: {}", e),
    }
    Ok(app)
}

#[tauri::command]
pub async fn flint_spark_create(
    state: State<'_, AppState>,
    request: SparkCreateRequest,
) -> Result<Spark, String> {
    let workspace_root = workspace_root_from_input(request.workspace_path.as_deref());
    let app = state
        .spark_manager
        .create_with_input(
            SparkCreateInput {
                name: request.name,
                description: request.description,
                icon: request.icon,
                category: request.category,
                tags: request.tags,
                source: request.source.into(),
                permissions: request.permissions,
                ai_context: request.ai_context,
                chrome: request.chrome,
                spark_surfaces: request.spark_surfaces,
            },
            workspace_root.as_deref(),
        )
        .await
        .map_err(|e| e.to_string())?;
    emit_spark_event("spark-created", spark_runtime_event_payload(&app, "create")).await;
    Ok(app)
}

#[tauri::command]
pub async fn flint_spark_update(
    state: State<'_, AppState>,
    request: SparkUpdateRequest,
) -> Result<Spark, String> {
    let workspace_root = workspace_root_from_input(request.workspace_path.as_deref());
    let app = state
        .spark_manager
        .update_with_patch(
            &request.spark_id,
            SparkUpdatePatch {
                name: request.name,
                description: request.description,
                icon: request.icon,
                category: request.category,
                tags: request.tags,
                source: request.source.map(Into::into),
                permissions: request.permissions,
                ai_context: request.ai_context,
                chrome: request.chrome,
                spark_surfaces: request.spark_surfaces,
            },
            workspace_root.as_deref(),
        )
        .await
        .map_err(|e| e.to_string())?;
    maybe_stop_worker(&state, &app).await;
    emit_spark_event("spark-updated", spark_runtime_event_payload(&app, "update")).await;
    Ok(app)
}

#[tauri::command]
pub async fn flint_spark_delete(
    state: State<'_, AppState>,
    request: SparkDeleteRequest,
) -> Result<(), String> {
    cancel_spark_streams(&request.spark_id);
    if let Some(ref pool) = state.spark_worker_pool {
        pool.stop(&request.spark_id).await;
    }
    state
        .spark_manager
        .delete(&request.spark_id)
        .await
        .map_err(|e| e.to_string())?;
    emit_spark_event(
        "spark-deleted",
        json!({ "id": request.spark_id, "sparkId": request.spark_id }),
    )
    .await;
    Ok(())
}

// ============== Management Command ==============

#[tauri::command]
pub async fn flint_spark_manage(
    state: State<'_, AppState>,
    request: SparkManageRequest,
) -> Result<Value, String> {
    match request {
        SparkManageRequest::Rename {
            spark_id,
            display_name,
        } => {
            let app = state
                .spark_manager
                .set_display_name(&spark_id, display_name)
                .await
                .map_err(|e| e.to_string())?;
            emit_spark_event("spark-updated", spark_runtime_event_payload(&app, "rename")).await;
            serde_json::to_value(SparkMeta::from(&app)).map_err(|e| e.to_string())
        }
        SparkManageRequest::SetIcon { spark_id, icon } => {
            let app = state
                .spark_manager
                .set_icon(&spark_id, icon)
                .await
                .map_err(|e| e.to_string())?;
            emit_spark_event(
                "spark-updated",
                spark_runtime_event_payload(&app, "set-icon"),
            )
            .await;
            serde_json::to_value(SparkMeta::from(&app)).map_err(|e| e.to_string())
        }
        SparkManageRequest::Versions { spark_id } => {
            let versions = state
                .spark_manager
                .list_versions(&spark_id)
                .await
                .map_err(|e| e.to_string())?;
            serde_json::to_value(versions).map_err(|e| e.to_string())
        }
        SparkManageRequest::Rollback { spark_id, version } => {
            let app = state
                .spark_manager
                .rollback(&spark_id, version)
                .await
                .map_err(|e| e.to_string())?;
            maybe_stop_worker(&state, &app).await;
            emit_spark_event(
                "spark-updated",
                spark_runtime_event_payload(&app, "rollback"),
            )
            .await;
            serde_json::to_value(app).map_err(|e| e.to_string())
        }
        SparkManageRequest::GrantWorkspace { spark_id } => {
            state.spark_manager.grant_workspace(&spark_id).await;
            Ok(Value::Null)
        }
        SparkManageRequest::GrantPath { spark_id, path } => {
            state
                .spark_manager
                .grant_path(&spark_id, PathBuf::from(path))
                .await;
            Ok(Value::Null)
        }
        SparkManageRequest::RuntimeStatus => {
            let status = match state.spark_worker_pool.as_ref() {
                None => RuntimeStatus {
                    available: false,
                    kind: None,
                    version: None,
                    path: None,
                },
                Some(pool) => {
                    let info = pool.runtime_info();
                    RuntimeStatus {
                        available: true,
                        kind: Some(match info.kind {
                            RuntimeKind::Bun => "bun".to_string(),
                            RuntimeKind::Node => "node".to_string(),
                        }),
                        version: Some(info.version.clone()),
                        path: Some(info.path.to_string_lossy().to_string()),
                    }
                }
            };
            serde_json::to_value(status).map_err(|e| e.to_string())
        }
        SparkManageRequest::InstallDeps { spark_id } => {
            let pool = state
                .spark_worker_pool
                .as_ref()
                .ok_or_else(|| "JS Worker pool not initialized".to_string())?;
            let app = state
                .spark_manager
                .get(&spark_id)
                .await
                .map_err(|e| e.to_string())?;
            let app_dir = state.spark_manager.spark_dir(&spark_id);
            let install = pool
                .install_deps_in_dir(&app_dir, &app.source.npm_dependencies)
                .await
                .map_err(|e| e.to_string())?;
            if install.success {
                pool.stop(&spark_id).await;
                let app = state
                    .spark_manager
                    .mark_deps_installed(&spark_id)
                    .await
                    .map_err(|e| e.to_string())?;
                emit_spark_event(
                    "spark-updated",
                    spark_runtime_event_payload(&app, "deps-installed"),
                )
                .await;
            }
            serde_json::to_value(install).map_err(|e| e.to_string())
        }
        SparkManageRequest::Recompile {
            spark_id,
            appearance_mode,
            workspace_path,
        } => {
            let mode = appearance_mode.as_deref().unwrap_or("dark");
            let workspace_root = workspace_root_from_input(workspace_path.as_deref());
            let app = state
                .spark_manager
                .recompile(&spark_id, mode, workspace_root.as_deref())
                .await
                .map_err(|e| e.to_string())?;
            emit_spark_event(
                "spark-recompiled",
                spark_runtime_event_payload(&app, "recompile"),
            )
            .await;
            emit_spark_event(
                "spark-updated",
                spark_runtime_event_payload(&app, "recompile"),
            )
            .await;
            serde_json::to_value(RecompileResult {
                success: true,
                warnings: None,
            })
            .map_err(|e| e.to_string())
        }
        SparkManageRequest::DialogMessage { .. } => {
            Err("Use dialog from frontend bridge".to_string())
        }
        SparkManageRequest::ImportFromPath {
            path,
            workspace_path,
        } => {
            let workspace_root = workspace_root_from_input(workspace_path.as_deref());
            let app = state
                .spark_manager
                .import_from_path(PathBuf::from(path), workspace_root.as_deref())
                .await
                .map_err(|e| e.to_string())?;
            maybe_stop_worker(&state, &app).await;
            emit_spark_event("spark-created", spark_runtime_event_payload(&app, "import")).await;
            serde_json::to_value(app).map_err(|e| e.to_string())
        }
        SparkManageRequest::SyncFromFs {
            spark_id,
            appearance_mode,
            workspace_path,
        } => {
            let mode = appearance_mode.as_deref().unwrap_or("dark");
            let workspace_root = workspace_root_from_input(workspace_path.as_deref());
            let app = state
                .spark_manager
                .sync_from_fs(&spark_id, mode, workspace_root.as_deref())
                .await
                .map_err(|e| e.to_string())?;
            maybe_stop_worker(&state, &app).await;
            emit_spark_event(
                "spark-updated",
                spark_runtime_event_payload(&app, "sync-from-fs"),
            )
            .await;
            serde_json::to_value(app).map_err(|e| e.to_string())
        }
        SparkManageRequest::CustomizationMetadata { spark_id } => {
            let meta = state
                .spark_manager
                .load_customization_metadata(&spark_id)
                .await
                .map_err(|e| e.to_string())?;
            serde_json::to_value(meta).map_err(|e| e.to_string())
        }
        SparkManageRequest::DeclineBuiltinUpdate {
            spark_id,
            builtin_version,
            source_hash,
        } => {
            let meta = state
                .spark_manager
                .decline_builtin_update(&spark_id, builtin_version, &source_hash, now_ms() as i64)
                .await
                .map_err(|e| e.to_string())?;
            serde_json::to_value(meta).map_err(|e| e.to_string())
        }
    }
}

// ============== Storage Command ==============

#[tauri::command]
pub async fn flint_spark_storage(
    state: State<'_, AppState>,
    request: SparkStorageRequest,
) -> Result<Value, String> {
    match request {
        SparkStorageRequest::Get { spark_id, key } => state
            .spark_manager
            .get_storage(&spark_id, &key)
            .await
            .map_err(|e| e.to_string()),
        SparkStorageRequest::Set {
            spark_id,
            key,
            value,
        } => {
            state
                .spark_manager
                .set_storage(&spark_id, &key, value)
                .await
                .map_err(|e| e.to_string())?;
            Ok(Value::Null)
        }
        SparkStorageRequest::DraftGet {
            spark_id,
            draft_id,
            key,
        } => state
            .spark_manager
            .get_draft_storage(&spark_id, &draft_id, &key)
            .await
            .map_err(|e| e.to_string()),
        SparkStorageRequest::DraftSet {
            spark_id,
            draft_id,
            key,
            value,
        } => {
            state
                .spark_manager
                .set_draft_storage(&spark_id, &draft_id, &key, value)
                .await
                .map_err(|e| e.to_string())?;
            Ok(Value::Null)
        }
    }
}

// ============== Worker & Host Primitive Command ==============

#[tauri::command]
pub async fn flint_spark_worker(
    state: State<'_, AppState>,
    startup_trace: State<'_, DesktopStartupTrace>,
    request: SparkWorkerRequest,
) -> Result<Value, String> {
    match request {
        SparkWorkerRequest::Call {
            spark_id,
            method,
            params,
            workspace_path,
        } => {
            if state
                .spark_manager
                .uses_market_strict_runtime(&spark_id)
                .await
            {
                return Err("Isolated Sparks cannot start a Node/Bun worker.".to_string());
            }
            let pool = state
                .spark_worker_pool
                .as_ref()
                .ok_or_else(|| "JS Worker pool not initialized".to_string())?;
            let was_running = pool.is_running(&spark_id).await;
            let mut app = state
                .spark_manager
                .get(&spark_id)
                .await
                .map_err(|e| e.to_string())?;
            let deps_installed = ensure_worker_dependencies(&state, &spark_id, &mut app).await?;
            let workspace_root = workspace_root_from_input(workspace_path.as_deref());
            let policy = state
                .spark_manager
                .resolve_policy_for_app(&spark_id, &app.permissions, workspace_root.as_deref())
                .await;
            let policy_json = serde_json::to_string(&policy).map_err(|e| e.to_string())?;
            let worker_revision = state
                .spark_manager
                .build_worker_revision(&app, &policy_json);
            let should_emit_restart = should_emit_worker_restarted(
                was_running,
                deps_installed,
                app.runtime.worker_restart_required,
            );
            let app_dir = state.spark_manager.spark_dir(&spark_id);
            let result = pool
                .call_with_app_dir(
                    &spark_id,
                    &spark_id,
                    &app_dir,
                    &worker_revision,
                    &policy_json,
                    app.permissions.node.as_ref(),
                    &method,
                    params,
                )
                .await
                .map_err(|e| e.to_string())?;
            if should_emit_restart {
                let app = state
                    .spark_manager
                    .clear_worker_restart_required(&spark_id)
                    .await
                    .map_err(|e| e.to_string())?;
                emit_spark_event(
                    "spark-worker-restarted",
                    spark_runtime_event_payload(&app, worker_restart_reason(deps_installed)),
                )
                .await;
            }
            Ok(result)
        }
        SparkWorkerRequest::HostCall {
            spark_id,
            method,
            params,
            workspace_path,
        } => {
            if !is_host_primitive(&method) {
                return Err(format!(
                    "method '{}' is not a host primitive (only fs.*/shell.*/os.*/net.* are supported)",
                    method
                ));
            }
            let app = state
                .spark_manager
                .get(&spark_id)
                .await
                .map_err(|e| e.to_string())?;
            if state
                .spark_manager
                .uses_market_strict_runtime(&spark_id)
                .await
            {
                validate_market_host_call(&method, &params)?;
            }
            let workspace_root = workspace_root_from_input(workspace_path.as_deref());
            let app_data_dir = state.spark_manager.spark_dir(&spark_id);
            let granted = state.spark_manager.granted_paths_for_app(&spark_id).await;
            dispatch_host(
                &app.permissions,
                &spark_id,
                &app_data_dir,
                workspace_root.as_deref(),
                &granted,
                &method,
                params,
            )
            .await
            .map_err(|e| e.to_string())
        }
        SparkWorkerRequest::Stop { spark_id } => {
            if let Some(ref pool) = state.spark_worker_pool {
                pool.stop(&spark_id).await;
            }
            emit_spark_event(
                "spark-worker-stopped",
                miniapp_worker_stopped_payload(&spark_id, "manual-stop"),
            )
            .await;
            Ok(Value::Null)
        }
        SparkWorkerRequest::ListRunning => {
            let trace_started = Instant::now();
            let running = if let Some(ref pool) = state.spark_worker_pool {
                pool.list_running().await
            } else {
                vec![]
            };
            startup_trace.record_tauri_command_elapsed(
                "flint_spark_worker.listRunning",
                None,
                trace_started,
            );
            serde_json::to_value(running).map_err(|e| e.to_string())
        }
        SparkWorkerRequest::DraftCall {
            spark_id,
            draft_id,
            method,
            params,
            workspace_path,
        } => {
            let pool = state
                .spark_worker_pool
                .as_ref()
                .ok_or_else(|| "JS Worker pool not initialized".to_string())?;
            let draft = state
                .spark_manager
                .get_draft(&spark_id, &draft_id)
                .await
                .map_err(|e| e.to_string())?;
            let workspace_root = workspace_root_from_input(workspace_path.as_deref());
            let policy = state
                .spark_manager
                .resolve_policy_for_draft(
                    &spark_id,
                    &draft_id,
                    &draft.app.permissions,
                    workspace_root.as_deref(),
                )
                .await;
            let policy_json = serde_json::to_string(&policy).map_err(|e| e.to_string())?;
            let worker_revision = state
                .spark_manager
                .build_worker_revision(&draft.app, &policy_json);
            let draft_dir = state.spark_manager.draft_dir(&spark_id, &draft_id);
            let worker_key = draft_worker_key(&spark_id, &draft_id);
            pool.call_with_app_dir(
                &worker_key,
                &spark_id,
                &draft_dir,
                &worker_revision,
                &policy_json,
                draft.app.permissions.node.as_ref(),
                &method,
                params,
            )
            .await
            .map_err(|e| e.to_string())
        }
        SparkWorkerRequest::DraftHostCall {
            spark_id,
            draft_id,
            method,
            params,
            workspace_path,
        } => {
            if !is_host_primitive(&method) {
                return Err(format!(
                    "method '{}' is not a host primitive (only fs.*/shell.*/os.*/net.* are supported)",
                    method
                ));
            }
            let draft = state
                .spark_manager
                .get_draft(&spark_id, &draft_id)
                .await
                .map_err(|e| e.to_string())?;
            let workspace_root = workspace_root_from_input(workspace_path.as_deref());
            let draft_dir = state.spark_manager.draft_dir(&spark_id, &draft_id);
            let granted = state.spark_manager.granted_paths_for_app(&spark_id).await;
            dispatch_host(
                &draft.app.permissions,
                &spark_id,
                &draft_dir,
                workspace_root.as_deref(),
                &granted,
                &method,
                params,
            )
            .await
            .map_err(|e| e.to_string())
        }
        SparkWorkerRequest::DraftStop { spark_id, draft_id } => {
            if let Some(ref pool) = state.spark_worker_pool {
                pool.stop(&draft_worker_key(&spark_id, &draft_id)).await;
            }
            Ok(Value::Null)
        }
    }
}

// ============== Draft Command ==============

#[tauri::command]
pub async fn flint_spark_draft(
    state: State<'_, AppState>,
    request: SparkDraftRequest,
) -> Result<Value, String> {
    match request {
        SparkDraftRequest::Create {
            spark_id,
            appearance_mode,
            workspace_path,
        } => {
            let mode = appearance_mode.as_deref().unwrap_or("dark");
            let workspace_root = workspace_root_from_input(workspace_path.as_deref());
            let draft = state
                .spark_manager
                .create_draft(&spark_id, mode, workspace_root.as_deref())
                .await
                .map_err(|e| e.to_string())?;
            serde_json::to_value(draft).map_err(|e| e.to_string())
        }
        SparkDraftRequest::Get { spark_id, draft_id } => {
            let draft = state
                .spark_manager
                .get_draft(&spark_id, &draft_id)
                .await
                .map_err(|e| e.to_string())?;
            serde_json::to_value(draft).map_err(|e| e.to_string())
        }
        SparkDraftRequest::SyncFromFs {
            spark_id,
            draft_id,
            appearance_mode,
            workspace_path,
        } => {
            let mode = appearance_mode.as_deref().unwrap_or("dark");
            let workspace_root = workspace_root_from_input(workspace_path.as_deref());
            let draft = state
                .spark_manager
                .sync_draft_from_fs(&spark_id, &draft_id, mode, workspace_root.as_deref())
                .await
                .map_err(|e| e.to_string())?;
            serde_json::to_value(draft).map_err(|e| e.to_string())
        }
        SparkDraftRequest::SetPermissions {
            spark_id,
            draft_id,
            permissions,
            appearance_mode,
            workspace_path,
        } => {
            let mode = appearance_mode.as_deref().unwrap_or("dark");
            let workspace_root = workspace_root_from_input(workspace_path.as_deref());
            let draft = state
                .spark_manager
                .set_draft_permissions(
                    &spark_id,
                    &draft_id,
                    permissions,
                    mode,
                    workspace_root.as_deref(),
                )
                .await
                .map_err(|e| e.to_string())?;
            serde_json::to_value(draft).map_err(|e| e.to_string())
        }
        SparkDraftRequest::PermissionDiff { spark_id, draft_id } => {
            let diff = state
                .spark_manager
                .permission_diff_for_draft(&spark_id, &draft_id)
                .await
                .map_err(|e| e.to_string())?;
            serde_json::to_value(diff).map_err(|e| e.to_string())
        }
        SparkDraftRequest::Apply {
            spark_id,
            draft_id,
            appearance_mode,
            workspace_path,
        } => {
            let mode = appearance_mode.as_deref().unwrap_or("dark");
            let workspace_root = workspace_root_from_input(workspace_path.as_deref());
            if let Some(ref pool) = state.spark_worker_pool {
                pool.stop(&draft_worker_key(&spark_id, &draft_id)).await;
            }
            let app = state
                .spark_manager
                .apply_draft(&spark_id, &draft_id, mode, workspace_root.as_deref())
                .await
                .map_err(|e| e.to_string())?;
            maybe_stop_worker(&state, &app).await;
            emit_spark_event(
                "spark-recompiled",
                spark_runtime_event_payload(&app, "apply-draft"),
            )
            .await;
            emit_spark_event(
                "spark-updated",
                spark_runtime_event_payload(&app, "apply-draft"),
            )
            .await;
            serde_json::to_value(app).map_err(|e| e.to_string())
        }
        SparkDraftRequest::Discard { spark_id, draft_id } => {
            if let Some(ref pool) = state.spark_worker_pool {
                pool.stop(&draft_worker_key(&spark_id, &draft_id)).await;
            }
            state
                .spark_manager
                .discard_draft(&spark_id, &draft_id)
                .await
                .map_err(|e| e.to_string())?;
            Ok(Value::Null)
        }
    }
}

// ============== AI Command ==============

#[tauri::command]
pub async fn flint_spark_ai(
    app: AppHandle,
    state: State<'_, AppState>,
    request: SparkAiRequest,
) -> Result<Value, String> {
    match request {
        SparkAiRequest::Complete {
            spark_id,
            prompt,
            system_prompt,
            model,
            ..
        } => {
            let spark = state
                .spark_manager
                .get(&spark_id)
                .await
                .map_err(|e| e.to_string())?;
            let ai_perms = require_enabled_ai_permissions(spark.permissions.ai.as_ref())?;
            let rate_limit = ai_perms.rate_limit_per_minute.unwrap_or(0);
            ai_rate_limiter()
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .check(&spark_id, rate_limit, now_ms(), MiniAppRateLimitSubject::Ai)?;
            let ai_plan = plan_ai_complete_request(
                ai_perms,
                model.as_deref(),
                system_prompt.as_deref(),
                &prompt,
            )?;
            let ai_client = state
                .ai_client_factory
                .get_client_resolved(&ai_plan.model_ref)
                .await
                .map_err(|e| format!("Failed to get AI client: {}", e))?;
            let stream_response = ai_client
                .send_message_stream(build_messages_for_ai_plan(ai_plan.messages), None, None)
                .await
                .map_err(|e| format!("AI request failed: {}", e))?;
            let mut stream = stream_response.stream;
            let mut full_text = String::new();
            let mut usage: Option<MiniAppAiUsage> = None;
            while let Some(chunk_result) = stream.next().await {
                match chunk_result {
                    Ok(chunk) => {
                        if let Some(text) = chunk.text {
                            full_text.push_str(&text);
                        }
                        if let Some(u) = chunk.usage {
                            usage = Some(MiniAppAiUsage {
                                prompt_tokens: u.prompt_token_count,
                                completion_tokens: u.candidates_token_count,
                                total_tokens: u.total_token_count,
                            });
                        }
                    }
                    Err(e) => return Err(format!("AI stream error: {}", e)),
                }
            }
            Ok(json!({ "text": full_text, "usage": usage }))
        }
        SparkAiRequest::Chat {
            spark_id,
            messages,
            stream_id,
            system_prompt,
            model,
            ..
        } => {
            let stream_id = require_non_empty_stream_id(&stream_id)?;
            require_non_empty_ai_messages(messages.len())?;
            let spark = state
                .spark_manager
                .get(&spark_id)
                .await
                .map_err(|e| e.to_string())?;
            let ai_perms = require_enabled_ai_permissions(spark.permissions.ai.as_ref())?;
            let rate_limit = ai_perms.rate_limit_per_minute.unwrap_or(0);
            ai_rate_limiter()
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .check(&spark_id, rate_limit, now_ms(), MiniAppRateLimitSubject::Ai)?;
            let ai_plan = plan_ai_chat_request(
                ai_perms,
                model.as_deref(),
                system_prompt.as_deref(),
                messages
                    .iter()
                    .map(|m| (m.role.as_str(), m.content.as_str())),
            )?;
            let ai_client = state
                .ai_client_factory
                .get_client_resolved(&ai_plan.model_ref)
                .await
                .map_err(|e| format!("Failed to get AI client: {}", e))?;
            let stream_response = ai_client
                .send_message_stream(build_messages_for_ai_plan(ai_plan.messages), None, None)
                .await
                .map_err(|e| format!("AI request failed: {}", e))?;

            let cancel_flag = Arc::new(AtomicBool::new(false));
            {
                let mut registry = ai_stream_registry()
                    .lock()
                    .unwrap_or_else(|p| p.into_inner());
                registry.insert((spark_id.clone(), stream_id.clone()), cancel_flag.clone());
            }

            let response_stream_id = stream_id.clone();
            let app_handle = app.clone();
            tokio::spawn(async move {
                let mut stream = stream_response.stream;
                let mut full_text = String::new();
                let mut last_usage: Option<MiniAppAiUsage> = None;
                while let Some(chunk_result) = stream.next().await {
                    if cancel_flag.load(Ordering::SeqCst) {
                        break;
                    }
                    match chunk_result {
                        Ok(chunk) => {
                            let has_text = chunk.text.as_ref().is_some_and(|t| !t.is_empty());
                            let has_reasoning = chunk
                                .reasoning_content
                                .as_ref()
                                .is_some_and(|t| !t.is_empty());
                            if has_text || has_reasoning {
                                if let Some(ref t) = chunk.text {
                                    full_text.push_str(t);
                                }
                                let payload = ai_stream_chunk_payload(
                                    &spark_id,
                                    &stream_id,
                                    chunk.text,
                                    chunk.reasoning_content,
                                );
                                let _ = crate::host_events::emit_host_event_or_tauri(
                                    &app_handle,
                                    "spark://ai-stream",
                                    &payload,
                                );
                            }
                            if let Some(u) = chunk.usage {
                                last_usage = Some(MiniAppAiUsage {
                                    prompt_tokens: u.prompt_token_count,
                                    completion_tokens: u.candidates_token_count,
                                    total_tokens: u.total_token_count,
                                });
                            }
                            if let Some(ref reason) = chunk.finish_reason {
                                if !reason.is_empty() && reason != "null" {
                                    break;
                                }
                            }
                        }
                        Err(e) => {
                            let payload =
                                ai_stream_error_payload(&spark_id, &stream_id, e.to_string());
                            let _ = crate::host_events::emit_host_event_or_tauri(
                                &app_handle,
                                "spark://ai-stream",
                                &payload,
                            );
                            ai_stream_registry()
                                .lock()
                                .unwrap_or_else(|p| p.into_inner())
                                .remove(&(spark_id.clone(), stream_id.clone()));
                            return;
                        }
                    }
                }
                let done_payload =
                    ai_stream_done_payload(&spark_id, &stream_id, full_text, last_usage);
                let _ = crate::host_events::emit_host_event_or_tauri(
                    &app_handle,
                    "spark://ai-stream",
                    &done_payload,
                );
                ai_stream_registry()
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .remove(&(spark_id.clone(), stream_id.clone()));
            });

            Ok(json!({ "streamId": response_stream_id }))
        }
        SparkAiRequest::Cancel {
            spark_id,
            stream_id,
        } => {
            let mut registry = ai_stream_registry()
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            if let Some(flag) = registry.get(&(spark_id.clone(), stream_id.clone())) {
                flag.store(true, Ordering::SeqCst);
            }
            registry.remove(&(spark_id, stream_id));
            Ok(Value::Null)
        }
        SparkAiRequest::ListModels { spark_id } => {
            let spark = state
                .spark_manager
                .get(&spark_id)
                .await
                .map_err(|e| e.to_string())?;
            let ai_perms = require_enabled_ai_permissions(spark.permissions.ai.as_ref())?;
            let global_config = state
                .config_service
                .get_config::<GlobalConfig>(None)
                .await
                .map_err(|e| e.to_string())?;
            let primary_id = global_config
                .ai
                .resolve_model_selection("primary")
                .unwrap_or_default();
            let fast_id = global_config
                .ai
                .resolve_model_selection("fast")
                .unwrap_or_default();
            let models = available_models_for_permissions(
                global_config
                    .ai
                    .models
                    .iter()
                    .map(|model| MiniAppAiModelDescriptor {
                        id: model.id.clone(),
                        name: model.name.clone(),
                        model_name: model.model_name.clone(),
                        provider: model.provider.clone(),
                        enabled: model.enabled,
                        supports_text_chat: model
                            .capabilities
                            .iter()
                            .any(|cap| matches!(cap, ModelCapability::TextChat)),
                    }),
                ai_perms.allowed_models.as_deref().unwrap_or(&[]),
                &primary_id,
                &fast_id,
            );
            serde_json::to_value(models).map_err(|e| e.to_string())
        }
    }
}
