//! Desktop session manager hosting live `flint-kernel` sessions + `HarnessRegistry`.
//!
//! Runs side-by-side with the legacy `ConversationCoordinator` during the Phase 1–3 strangler-fig
//! migration: canary sessions target `DesktopKernelManager` directly via `flint-kernel` with full
//! local/SSH workspace transparency, native `agentic://*` streaming, Git turn checkpoints,
//! mid-turn Steering/Follow-up queues, Preset hot-swapping, and SessionTree branching.

use std::path::PathBuf;
use std::sync::Arc;

use dashmap::DashMap;
use flint_harness::{HarnessPresetInfo, HarnessRegistry};
use flint_kernel::{
    BashPermissionPolicy, DualInputQueue, HostPorts, KernelConfig, KernelSession, ModelCatalogPort,
    NoopCheckpointPort, TreeNodeSummary,
};
use openbitfun_core::flint_checkpoint::TurnCheckpointService;
use openbitfun_core::service::config::ConfigService;
use openbitfun_core::service::remote_ssh::{RemoteFileService, SSHConnectionManager};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use tokio::sync::Mutex;

use crate::kernel_host::event_bridge::{DesktopEventBridge, RawEventPublisher, TurnStartMetadata};
use crate::kernel_host::mcp_invoker::DesktopMcpInvoker;
use crate::kernel_host::model_catalog::DesktopModelCatalog;
use crate::kernel_host::permission_port::{
    DesktopCheckpointPort, DesktopPermissionPort, KernelPermissionBroker,
};
use crate::kernel_host::workspace_port::resolve_workspace_port;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenKernelSessionRequest {
    pub session_id: String,
    pub workspace_path: String,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub preset_id: Option<String>,
    #[serde(default)]
    pub model_id: Option<String>,
    #[serde(default)]
    pub permission_policy: Option<String>,
    #[serde(default)]
    pub assistant_id: Option<String>,
    #[serde(default)]
    pub is_assistant_workspace: Option<bool>,
    #[serde(default)]
    pub inject_chief_context: Option<bool>,
    /// Optional path to a legacy `openbitfun` session directory (`<sessions_root>/<session_id>`)
    /// for one-shot non-destructive lazy import on first continuation turn (Decision C1).
    #[serde(default)]
    pub legacy_session_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KernelSessionSummary {
    pub session_id: String,
    pub preset_id: String,
    pub model: String,
    pub provider: String,
    pub active_leaf_id: Option<String>,
    pub entry_count: usize,
}

pub struct DesktopKernelManager {
    sessions_root: PathBuf,
    config_service: Arc<ConfigService>,
    catalog: Arc<DesktopModelCatalog>,
    registry: Arc<HarnessRegistry>,
    checkpoints: Option<Arc<TurnCheckpointService>>,
    sessions: DashMap<String, Arc<Mutex<KernelSession>>>,
    queues: DashMap<String, DualInputQueue>,
    bridges: DashMap<String, Arc<DesktopEventBridge>>,
    permission_broker: KernelPermissionBroker,
}

impl DesktopKernelManager {
    pub fn new(
        sessions_root: PathBuf,
        config_service: Arc<ConfigService>,
        checkpoints: Option<Arc<TurnCheckpointService>>,
    ) -> Self {
        let catalog = Arc::new(DesktopModelCatalog::new(Arc::clone(&config_service)));
        let registry = Arc::new(HarnessRegistry::with_standard_options(
            flint_harness::StandardPresetOptions {
                model_catalog: Some(catalog.clone()),
                spark_manager: None, // resolves global SparkManager initialized by AppState
                mcp_invoker: Some(Arc::new(DesktopMcpInvoker::new())),
                inject_chief_context: false,
                max_subagent_concurrency: 4,
            },
        ));
        Self {
            sessions_root,
            config_service,
            catalog,
            registry,
            checkpoints,
            sessions: DashMap::new(),
            queues: DashMap::new(),
            bridges: DashMap::new(),
            permission_broker: KernelPermissionBroker::new(),
        }
    }

    pub fn has_session(&self, session_id: &str) -> bool {
        self.sessions.contains_key(session_id)
    }

    /// Reads `ai.use_flint_kernel` from `ConfigService` (defaults to `true` in Phase 4).
    pub async fn is_config_enabled(&self) -> bool {
        self.config_service
            .get_config::<bool>(Some("ai.use_flint_kernel"))
            .await
            .unwrap_or(true)
    }

    pub fn prepare_turn_context(&self, session_id: &str, meta: TurnStartMetadata) {
        if let Some(bridge) = self.bridges.get(session_id) {
            bridge.set_next_turn_metadata(meta);
        }
    }

    pub fn list_presets(&self) -> Vec<HarnessPresetInfo> {
        self.registry.list()
    }

    pub fn list_presets_for_workspace(&self, workspace_path: Option<&str>) -> Vec<HarnessPresetInfo> {
        let ws = workspace_path
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(std::path::Path::new);
        self.registry.list_for_workspace(ws)
    }

    pub fn resolve_permission(
        &self,
        call_id: &str,
        allow: bool,
        reason: Option<String>,
    ) -> bool {
        self.permission_broker.resolve(call_id, allow, reason)
    }

    pub async fn open_session(
        &self,
        req: OpenKernelSessionRequest,
        app_handle: AppHandle,
        ssh_manager: Option<SSHConnectionManager>,
        remote_file_service: Option<RemoteFileService>,
    ) -> Result<KernelSessionSummary, String> {
        let preset_id = req
            .preset_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("standard")
            .to_string();

        // Idempotent open: if this session is already live in memory, optionally hot-swap its
        // preset and return the current summary without resetting state.
        if let Some(existing) = self.sessions.get(&req.session_id).map(|e| Arc::clone(e.value())) {
            let mut guard = existing.lock().await;
            if guard.preset_id() != preset_id {
                self.registry.apply_to_session(&mut guard, &preset_id).await?;
            }
            return Ok(summarize(&req.session_id, &guard));
        }

        let requested_model = match req
            .model_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(id) => id.to_string(),
            None => self
                .catalog
                .default_model_id()
                .await
                .unwrap_or_else(|| "primary".to_string()),
        };

        let resolved_model = self
            .catalog
            .resolve_model(&requested_model)
            .await
            .ok_or_else(|| format!("unable to resolve configured model `{requested_model}`"))?;

        let workspace = resolve_workspace_port(
            &req.workspace_path,
            req.remote_connection_id.as_deref(),
            ssh_manager,
            remote_file_service,
        )?;
        let is_remote = workspace.is_remote();

        let mut cfg = KernelConfig::default();
        cfg.model = resolved_model.model_name;
        cfg.provider = resolved_model.provider;
        cfg.api_base = resolved_model.api_base;
        cfg.request_url = resolved_model.request_url;
        cfg.api_key = resolved_model.api_key;
        cfg.custom_headers = resolved_model.custom_headers;
        cfg.skip_ssl_verify = resolved_model.skip_ssl_verify;
        cfg.proxy_url = resolved_model.proxy_url;
        cfg.proxy_username = resolved_model.proxy_username;
        cfg.proxy_password = resolved_model.proxy_password;
        cfg.context_window = resolved_model.context_window;
        cfg.max_output_tokens = resolved_model.max_output_tokens;
        cfg.reasoning_effort = resolved_model.default_reasoning_effort;
        cfg.workdir = PathBuf::from(&req.workspace_path);
        cfg.compaction.enabled = preset_id != "freehand";
        if let Some(policy_str) = req.permission_policy.as_deref() {
            if let Some(parsed) = BashPermissionPolicy::parse(policy_str) {
                cfg.permission_policy = parsed;
            }
        }
        if let Some(aid) = req
            .assistant_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            cfg.metadata.insert("assistant_id".into(), aid.to_string());
        }
        if req.is_assistant_workspace.unwrap_or(false) {
            cfg.metadata
                .insert("is_assistant_workspace".into(), "true".into());
        }
        if req.inject_chief_context.unwrap_or(false) {
            cfg.metadata
                .insert("inject_chief_context".into(), "true".into());
        }

        let publisher: RawEventPublisher = Arc::new(move |name, payload| {
            let _ = app_handle.emit(name, payload);
        });
        let events_bridge = Arc::new(DesktopEventBridge::with_publisher(
            &req.session_id,
            Arc::clone(&publisher),
        ));
        let events: Arc<dyn flint_kernel::EventSinkPort> = events_bridge.clone();
        let permissions = Arc::new(DesktopPermissionPort::new(
            &req.session_id,
            self.permission_broker.clone(),
            publisher,
        ));
        let checkpoints: Arc<dyn flint_kernel::CheckpointPort> = match (
            self.checkpoints.as_ref(),
            req.workspace_id.as_deref(),
        ) {
            (Some(svc), Some(ws_id)) if !is_remote => Arc::new(DesktopCheckpointPort::new(
                Arc::clone(svc),
                ws_id,
                &req.workspace_path,
                false,
            )),
            _ => Arc::new(NoopCheckpointPort),
        };

        let ports = HostPorts {
            workspace,
            permissions,
            user_input: None,
            checkpoints,
            events,
        };

        let session_dir = self.sessions_root.join(&req.session_id);
        // Decision C1: one-shot non-destructive lazy import if continuing a legacy openbitfun session.
        if let Some(legacy_dir) = req
            .legacy_session_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let target_jsonl = session_dir.join("session.jsonl");
            if !target_jsonl.exists() {
                let legacy_path = std::path::Path::new(legacy_dir);
                if legacy_path.join("turns").is_dir() {
                    let _ = flint_kernel::lazy_import_legacy_session_into_tree(
                        legacy_path,
                        &target_jsonl,
                        &req.workspace_path,
                        &preset_id,
                        cfg.provider,
                    );
                }
            }
        }

        let mut session = KernelSession::open(&session_dir, &preset_id, "", cfg, ports)
            .map_err(|e| format!("failed to open kernel session: {e}"))?;

        self.registry
            .apply_to_session(&mut session, &preset_id)
            .await?;

        let summary = summarize(&req.session_id, &session);
        let queue = session.queue();
        self.queues.insert(req.session_id.clone(), queue);
        self.bridges.insert(req.session_id.clone(), events_bridge);
        self.sessions
            .insert(req.session_id, Arc::new(Mutex::new(session)));
        Ok(summary)
    }

    pub fn submit_turn(
        &self,
        session_id: &str,
        user_text: String,
        images: Vec<serde_json::Value>,
    ) -> Result<(), String> {
        let sess = self
            .sessions
            .get(session_id)
            .map(|e| Arc::clone(e.value()))
            .ok_or_else(|| format!("kernel session `{session_id}` is not open"))?;

        tokio::spawn(async move {
            let mut guard = sess.lock().await;
            let _ = guard.submit_turn(user_text, images).await;
        });
        Ok(())
    }

    pub fn steer_turn(
        &self,
        session_id: &str,
        text: String,
        images: Vec<serde_json::Value>,
    ) -> Result<String, String> {
        let q = self
            .queues
            .get(session_id)
            .ok_or_else(|| format!("kernel session `{session_id}` is not open"))?;
        Ok(q.push_steering(text, images))
    }

    pub fn queue_follow_up(
        &self,
        session_id: &str,
        text: String,
        images: Vec<serde_json::Value>,
    ) -> Result<String, String> {
        let q = self
            .queues
            .get(session_id)
            .ok_or_else(|| format!("kernel session `{session_id}` is not open"))?;
        Ok(q.push_follow_up(text, images))
    }

    pub fn cancel_turn(&self, session_id: &str) -> Result<(), String> {
        let q = self
            .queues
            .get(session_id)
            .ok_or_else(|| format!("kernel session `{session_id}` is not open"))?;
        q.cancel();
        Ok(())
    }

    pub async fn switch_preset(
        &self,
        session_id: &str,
        preset_id: &str,
    ) -> Result<KernelSessionSummary, String> {
        let sess = self
            .sessions
            .get(session_id)
            .map(|e| Arc::clone(e.value()))
            .ok_or_else(|| format!("kernel session `{session_id}` is not open"))?;
        let mut guard = sess.lock().await;
        self.registry.apply_to_session(&mut guard, preset_id).await?;
        Ok(summarize(session_id, &guard))
    }

    pub async fn switch_model(
        &self,
        session_id: &str,
        model_id: &str,
    ) -> Result<KernelSessionSummary, String> {
        let resolved = self
            .catalog
            .resolve_model(model_id)
            .await
            .ok_or_else(|| format!("unable to resolve configured model `{model_id}`"))?;
        let sess = self
            .sessions
            .get(session_id)
            .map(|e| Arc::clone(e.value()))
            .ok_or_else(|| format!("kernel session `{session_id}` is not open"))?;
        let mut guard = sess.lock().await;
        {
            let cfg = guard.config_mut();
            cfg.api_base = resolved.api_base;
            cfg.request_url = resolved.request_url;
            cfg.api_key = resolved.api_key;
            cfg.custom_headers = resolved.custom_headers;
            cfg.skip_ssl_verify = resolved.skip_ssl_verify;
            cfg.proxy_url = resolved.proxy_url;
            cfg.proxy_username = resolved.proxy_username;
            cfg.proxy_password = resolved.proxy_password;
            cfg.context_window = resolved.context_window;
            cfg.max_output_tokens = resolved.max_output_tokens;
            cfg.reasoning_effort = resolved.default_reasoning_effort;
        }
        guard.switch_model(resolved.provider, resolved.model_name);
        Ok(summarize(session_id, &guard))
    }

    pub async fn get_tree(&self, session_id: &str) -> Result<Vec<TreeNodeSummary>, String> {
        let sess = self
            .sessions
            .get(session_id)
            .map(|e| Arc::clone(e.value()))
            .ok_or_else(|| format!("kernel session `{session_id}` is not open"))?;
        let guard = sess.lock().await;
        Ok(guard.tree().tree_summary())
    }

    pub async fn switch_branch(
        &self,
        session_id: &str,
        target_entry_id: &str,
        branch_summary: Option<String>,
    ) -> Result<KernelSessionSummary, String> {
        let sess = self
            .sessions
            .get(session_id)
            .map(|e| Arc::clone(e.value()))
            .ok_or_else(|| format!("kernel session `{session_id}` is not open"))?;
        let mut guard = sess.lock().await;
        guard
            .switch_branch(target_entry_id, branch_summary)
            .await
            .map_err(|e| e.to_string())?;
        Ok(summarize(session_id, &guard))
    }
}

fn summarize(session_id: &str, session: &KernelSession) -> KernelSessionSummary {
    KernelSessionSummary {
        session_id: session_id.to_string(),
        preset_id: session.preset_id().to_string(),
        model: session.config().model.clone(),
        provider: session.config().provider.as_str().to_string(),
        active_leaf_id: session.tree().active_leaf_id().map(ToString::to_string),
        entry_count: session.tree().len(),
    }
}
