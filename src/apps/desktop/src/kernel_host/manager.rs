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
use tauri::AppHandle;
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
                ..Default::default()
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

    pub fn has_session_on_disk(&self, session_id: &str) -> bool {
        self.sessions_root.join(session_id).join("session.jsonl").is_file()
    }

    pub fn is_session_busy(&self, session_id: &str) -> bool {
        let locked = self
            .sessions
            .get(session_id)
            .is_some_and(|entry| entry.value().try_lock().is_err());
        let queued = self.queues.get(session_id).is_some_and(|q| {
            q.pending_steering_count() > 0 || q.pending_follow_up_count() > 0
        });
        locked || queued
    }

    /// Returns the currently active `flint-kernel` turn ID while the session is busy.
    pub fn active_turn_id(&self, session_id: &str) -> Option<String> {
        if !self.is_session_busy(session_id) {
            return None;
        }
        self.bridges
            .get(session_id)
            .and_then(|bridge| bridge.active_turn_id())
    }

    pub fn catalog(&self) -> &DesktopModelCatalog {
        self.catalog.as_ref()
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

    pub fn set_session_permission_mode(
        &self,
        session_id: &str,
        mode: Option<openbitfun_product_domains::tool_permissions::PermissionMode>,
    ) {
        self.permission_broker.set_session_mode(session_id, mode);
    }

    pub fn session_permission_mode(
        &self,
        session_id: &str,
    ) -> Option<openbitfun_product_domains::tool_permissions::PermissionMode> {
        self.permission_broker.session_mode(session_id)
    }

    pub fn set_active_turn_permission_mode(
        &self,
        session_id: &str,
        turn_id: &str,
        mode: Option<openbitfun_product_domains::tool_permissions::PermissionMode>,
    ) {
        self.permission_broker
            .set_active_turn_mode(session_id, turn_id, mode);
    }

    pub fn clear_active_turn_permission_mode(&self, session_id: &str, turn_id: Option<&str>) {
        self.permission_broker
            .clear_active_turn_mode(session_id, turn_id);
    }

    pub fn active_turn_permission_mode(
        &self,
        session_id: &str,
        turn_id: &str,
    ) -> Option<openbitfun_product_domains::tool_permissions::PermissionMode> {
        self.permission_broker
            .active_turn_mode(session_id, turn_id)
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
            let _ = crate::host_events::emit_host_event_or_tauri(&app_handle, name, &payload);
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

        let mut session = KernelSession::open_with_session_id(&session_dir, Some(&req.session_id), &preset_id, "", cfg, ports)
            .map_err(|e| format!("failed to open kernel session: {e}"))?;

        self.registry
            .apply_to_session(&mut session, &preset_id)
            .await?;

        let mut session_allowed = true;
        if let Some(legacy_dir) = req.legacy_session_dir.as_deref() {
            if let Ok(bytes) = tokio::fs::read(std::path::Path::new(legacy_dir).join("state.json")).await {
                let state: serde_json::Value = serde_json::from_slice(&bytes).map_err(|e| format!("Invalid session state: {e}"))?;
                session_allowed = flint_kernel::compaction::session_allows_automatic(&state["config"]);
            }
        }
        let prefs = self.config_service.get_config::<serde_json::Value>(Some("ai.compaction")).await.ok();
        session.apply_desktop_compaction(prefs.as_ref(), Some(session_allowed))?;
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

        let broker = self.permission_broker.clone();
        let sid = session_id.to_string();
        let configs = Arc::clone(&self.config_service);
        tokio::spawn(async move {
            let mut guard = sess.lock().await;
            let prefs = configs.get_config::<serde_json::Value>(Some("ai.compaction")).await.ok();
            if let Err(e) = guard.apply_desktop_compaction(prefs.as_ref(), None) {
                guard.config_mut().compaction.enabled = false;
                log::warn!("{e}; automatic compaction disabled");
            }
            let _ = guard.submit_turn(user_text, images).await;
            broker.clear_active_turn_mode(&sid, None);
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
        self.permission_broker
            .clear_active_turn_mode(session_id, None);
        Ok(())
    }

    /// Trigger detached manual rolling compaction (`/compact`) on an open `flint-kernel` session.
    pub fn compact_session(
        &self,
        session_id: &str,
        turn_id: Option<String>,
    ) -> Result<(String, bool), String> {
        let sess = self
            .sessions
            .get(session_id)
            .map(|e| Arc::clone(e.value()))
            .ok_or_else(|| format!("kernel session `{session_id}` is not open"))?;
        let accepted_turn_id = turn_id
            .filter(|id| !id.trim().is_empty())
            .unwrap_or_else(|| format!("compact_{}", uuid::Uuid::new_v4().simple()));
        if self.active_turn_id(session_id).as_deref() == Some(accepted_turn_id.as_str()) {
            return Ok((accepted_turn_id, false));
        }
        if self.is_session_busy(session_id) {
            return Err("Session is busy; cannot compact during another operation".into());
        }
        let mut guard = sess.try_lock_owned().map_err(|_| "Session is busy; cannot compact during another operation")?;
        if guard.tree().active_branch().iter().any(|e| e.turn_id.as_deref() == Some(&accepted_turn_id)
            && matches!(e.kind, flint_kernel::SessionEntryKind::Compaction { .. })) {
            return Ok((accepted_turn_id, true));
        }
        let epoch = guard.queue().cancel_epoch();
        let task_turn_id = accepted_turn_id.clone();
        let configs = Arc::clone(&self.config_service);
        tokio::spawn(async move {
            let prefs = configs.get_config::<serde_json::Value>(Some("ai.compaction")).await.ok();
            if let Err(e) = guard.apply_desktop_compaction(prefs.as_ref(), None) { log::warn!("{e}"); }
            // The kernel always publishes terminal events (including a no-op or rejection).
            let _ = guard.compact_with_epoch(task_turn_id, "manual", epoch).await;
        });
        Ok((accepted_turn_id, false))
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

    /// Run an ephemeral `/btw` side question on `flint-kernel` inheriting a read-only snapshot of
    /// the parent session's active branch (without mutating or blocking the parent session).
    /// Streams standard `agentic://*` events on `child_session_id` via `DesktopEventBridge`.
    pub async fn run_btw_turn(
        &self,
        parent_session_id: &str,
        child_session_id: String,
        question: String,
        model_id: Option<String>,
        app_handle: AppHandle,
    ) -> Result<String, String> {
        // Snapshot the parent session's active branch (in-memory first, fallback to disk JSONL).
        let (seed_entries, parent_workdir, parent_model_name) =
            if let Some(sess_entry) = self.sessions.get(parent_session_id) {
                let sess = Arc::clone(sess_entry.value());
                let guard = sess.lock().await;
                let entries = guard
                    .tree()
                    .active_branch()
                    .into_iter()
                    .map(|e| e.kind.clone())
                    .collect::<Vec<_>>();
                (
                    entries,
                    guard.config().workdir.clone(),
                    Some(guard.config().model.clone()),
                )
            } else {
                let tree_path = self.sessions_root.join(parent_session_id).join("session.jsonl");
                if tree_path.is_file() {
                    let tree = flint_kernel::SessionTree::load(&tree_path)
                        .map_err(|e| format!("failed to load parent session tree: {e}"))?;
                    let entries = tree
                        .active_branch()
                        .into_iter()
                        .map(|e| e.kind.clone())
                        .collect::<Vec<_>>();
                    (entries, self.sessions_root.clone(), None)
                } else {
                    (Vec::new(), self.sessions_root.clone(), None)
                }
            };

        let target_model_ref = model_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or(parent_model_name.as_deref())
            .unwrap_or("primary");
        let resolved = self
            .catalog
            .resolve_model(target_model_ref)
            .await
            .or(self.catalog.resolve_model("primary").await)
            .ok_or_else(|| "no configured AI model available for /btw".to_string())?;

        let mut cfg = KernelConfig::default();
        cfg.provider = resolved.provider;
        cfg.model = resolved.model_name;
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
        cfg.workdir = parent_workdir.clone();
        cfg.compaction.enabled = false;

        let publisher: RawEventPublisher = Arc::new(move |name, payload| {
            let _ = crate::host_events::emit_host_event_or_tauri(&app_handle, name, &payload);
        });
        let events_bridge = Arc::new(DesktopEventBridge::with_publisher(
            &child_session_id,
            Arc::clone(&publisher),
        ));
        events_bridge.set_next_turn_metadata(TurnStartMetadata {
            user_input: question.clone(),
            workspace_path: Some(parent_workdir.to_string_lossy().into_owned()),
            ..Default::default()
        });
        let events: Arc<dyn flint_kernel::EventSinkPort> = events_bridge.clone();
        let ports = HostPorts {
            workspace: Arc::new(flint_kernel::LocalWorkspacePort::new(&parent_workdir)),
            permissions: Arc::new(flint_kernel::AutoApprovePermissionPort),
            user_input: None,
            checkpoints: Arc::new(NoopCheckpointPort),
            events,
        };

        let btw_prompt = "You are answering a quick, read-only /btw side question based on the inherited conversation context. Answer directly and concisely without running tools or modifying files.";
        let mut session = KernelSession::open_ephemeral(
            child_session_id.clone(),
            "btw",
            btw_prompt,
            cfg,
            ports,
            seed_entries,
        )
        .map_err(|e| format!("failed to open ephemeral /btw kernel session: {e}"))?;

        let queue = session.queue();
        let turn_id = format!("btw-{}", uuid::Uuid::new_v4());
        self.queues.insert(child_session_id.clone(), queue);
        self.bridges.insert(child_session_id.clone(), events_bridge);

        let queues = self.queues.clone();
        let bridges = self.bridges.clone();
        let cid = child_session_id.clone();
        tokio::spawn(async move {
            let _ = session.submit_turn(question, Vec::new()).await;
            queues.remove(&cid);
            bridges.remove(&cid);
        });

        Ok(turn_id)
    }

    /// Return the latest assistant text recorded in a `flint-kernel` session's active branch
    /// (used by Spark MiniApp fallback `flint_spark_agent_turn_text` after webview reloads).
    pub async fn last_assistant_text(&self, session_id: &str) -> Option<String> {
        let extract_from_entries = |entries: Vec<flint_kernel::SessionEntryKind>| -> Option<String> {
            for kind in entries.into_iter().rev() {
                if let flint_kernel::SessionEntryKind::WireItem { wire: item, .. } = kind {
                    let role = item.get("role").and_then(|v| v.as_str());
                    if role == Some("assistant") {
                        if let Some(s) = item.get("content").and_then(|v| v.as_str()) {
                            let t = s.trim();
                            if !t.is_empty() {
                                return Some(t.to_string());
                            }
                        }
                        if let Some(arr) = item.get("content").and_then(|v| v.as_array()) {
                            let mut buf = String::new();
                            for part in arr {
                                if let Some(txt) = part.get("text").and_then(|v| v.as_str()) {
                                    buf.push_str(txt);
                                }
                            }
                            if !buf.trim().is_empty() {
                                return Some(buf.trim().to_string());
                            }
                        }
                    }
                }
            }
            None
        };

        if let Some(sess_entry) = self.sessions.get(session_id) {
            let sess = Arc::clone(sess_entry.value());
            let guard = sess.lock().await;
            let kinds = guard
                .tree()
                .active_branch()
                .into_iter()
                .map(|e| e.kind.clone())
                .collect();
            return extract_from_entries(kinds);
        }
        let tree_path = self.sessions_root.join(session_id).join("session.jsonl");
        if tree_path.is_file() {
            if let Ok(tree) = flint_kernel::SessionTree::load(&tree_path) {
                let kinds = tree
                    .active_branch()
                    .into_iter()
                    .map(|e| e.kind.clone())
                    .collect();
                return extract_from_entries(kinds);
            }
        }
        None
    }

    /// Close an in-memory `flint-kernel` session (cancelling any active turn) and remove its
    /// persisted `kernel-sessions/<session_id>` directory if present.
    pub async fn close_and_delete_session(&self, session_id: &str) {
        if let Some((_, q)) = self.queues.remove(session_id) {
            q.cancel();
        }
        self.bridges.remove(session_id);
        self.sessions.remove(session_id);
        let session_dir = self.sessions_root.join(session_id);
        if session_dir.exists() {
            let _ = tokio::fs::remove_dir_all(&session_dir).await;
        }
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
