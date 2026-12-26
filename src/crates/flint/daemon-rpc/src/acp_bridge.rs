//! Real `openbitfun-acp` + Antigravity Runtime Bridge for `flint-daemon`.
//!
//! Runs the authentic, zero-Tauri `openbitfun_acp::AcpClientService` and
//! `AntigravityAuth` inside `flint-daemon`, giving the Electron desktop shell
//! byte-for-byte parity with Tauri desktop across Antigravity, Freehand, OMP,
//! Claude Code, Codex, OpenCode, Cursor, and custom ACP clients.

use crate::ai_tools::{AiToolsStore, StoredTokenUsageRecord};
use crate::config::{
    canonical_workspace_root_norm, local_workspace_stable_storage_id, unwrap_request,
    FlintStorageRoots,
};
use crate::workspace::{WorkspaceInfoDto, WorkspaceStore};
use crate::{DaemonEventBus, DaemonRouter};
use base64::Engine as _;
use dashmap::DashMap;
use openbitfun_acp::client::{
    antigravity_auth::{SignInRequest, Snapshot},
    AcpAvailableCommand, AcpClientPermissionMode, AcpClientPermissionResponse,
    AcpClientRequirementProbe, AcpClientStreamEvent, AcpClientUpdateStatus, AcpEventCursor,
    AcpEventProjectionSnapshot,
    AcpExtraHttpMcpServer, AcpExtraStdioMcpServer, AcpFlowSessionBinding, AcpProjectionJournal,
    AcpSessionConfigValue, confirmed_thought, current_fast_mode,
    AcpSessionLaunchOverrides, AcpSessionOptions, ContentBlock, CreateAcpFlowSessionRecordResponse,
    ImageContent, SetAcpSessionConfigOptionRequest, SetAcpSessionModelRequest,
    SubmitAcpPermissionResponseRequest,
};
use openbitfun_acp::AcpClientService;
use openbitfun_agent_runtime::session_event_journal::{SessionEventBackfill, SessionEventJournal};
use openbitfun_core::infrastructure::app_paths::PathManager;
use openbitfun_core::infrastructure::events::{get_global_event_system, EventEmitter};
use openbitfun_core::service::config::{
    get_global_config_service, initialize_global_config, GlobalConfigManager,
};
use openbitfun_core::service::host_bridges::{get_image_context, ImageContextData};
use openbitfun_core::util::errors::OpenBitFunError;
use openbitfun_events::AgenticEvent;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock as StdRwLock};
use tokio::sync::OnceCell;

/// Bridges `openbitfun_core::infrastructure::events::emit_global_event`
/// (including `backend-event-acppermissionrequest` and Antigravity elicitation
/// events) onto the active `DaemonEventBus`.
struct DaemonBackendEventEmitter {
    event_bus: Arc<StdRwLock<Option<DaemonEventBus>>>,
}

#[async_trait::async_trait]
impl EventEmitter for DaemonBackendEventEmitter {
    async fn emit(&self, event_name: &str, payload: Value) -> anyhow::Result<()> {
        let bus = self.event_bus.read().ok().and_then(|guard| guard.clone());
        if let Some(bus) = bus {
            bus.emit(event_name.to_string(), payload);
        }
        Ok(())
    }
}

/// Ordered event emitter for an admitted ACP dialog turn, mirroring
/// `desktop::api::acp_client_api::AcpEventEmitter` by recording each event into
/// `AcpClientService`'s execution journal before publishing to `DaemonEventBus`.
#[derive(Clone)]
struct AcpDaemonEventEmitter {
    service: Arc<AcpClientService>,
    events: DaemonEventBus,
}

impl AcpDaemonEventEmitter {
    fn new(events: DaemonEventBus, service: Arc<AcpClientService>) -> Self {
        Self { service, events }
    }

    fn emit(&self, name: &str, mut payload: Value) -> Result<(), OpenBitFunError> {
        self.service
            .record_dialog_event(name, &mut payload)
            .map_err(OpenBitFunError::service)?;
        self.publish(name, payload);
        Ok(())
    }

    fn publish(&self, name: &str, payload: Value) {
        self.events.emit(name.to_string(), payload);
    }
}

/// Request payload for executing a delegated Super-Agent / worker turn on an
/// ACP-backed assistant via [`DaemonAcpBridge::run_delegated_acp_turn`].
#[derive(Debug, Clone)]
pub struct DelegatedAcpTurnRequest {
    pub client_id: String,
    pub session_id: String,
    pub turn_id: String,
    pub prompt: String,
    pub original_prompt: Option<String>,
    /// Host-resolved persona; distinct from the execution and storage workspace.
    pub assistant_workspace: Option<WorkspaceInfoDto>,
    pub workspace_id: Option<String>,
    pub workspace_path: Option<String>,
    pub model_id: Option<String>,
    pub profile_dir: Option<String>,
    pub reasoning_preset: Option<String>,
    pub fast_mode: Option<bool>,
    pub session_name: Option<String>,
    pub timeout_seconds: Option<u64>,
    pub is_worker_session: bool,
    /// A bound on this admission only; never written to the session record.
    pub permission_ceiling: Option<AcpClientPermissionMode>,
}

/// Adapts [`SessionEventJournal`] to `openbitfun_acp`'s [`AcpProjectionJournal`]
/// port, matching Tauri's `session_host_effects::AcpJournalAdapter` 1:1.
struct DaemonAcpJournalAdapter(Arc<SessionEventJournal>);

impl AcpProjectionJournal for DaemonAcpJournalAdapter {
    fn record(&self, event: &AgenticEvent) -> Option<AcpEventCursor> {
        self.0
            .record_until_checkpoint(event)
            .map(|cursor| AcpEventCursor {
                stream_id: cursor.stream_id,
                cursor: cursor.cursor,
            })
    }

    fn pending_checkpoint(&self, session: &str) -> Vec<AgenticEvent> {
        self.0
            .pending_checkpoint(session)
            .map(|log| log.events)
            .unwrap_or_default()
    }

    fn checkpoint_saved(&self, session: &str) {
        self.0.checkpoint_saved(session);
    }

    fn snapshot(&self, session: &str) -> AcpEventProjectionSnapshot {
        let snapshot = self.0.snapshot(session);
        AcpEventProjectionSnapshot {
            session_id: snapshot.session_id,
            stream_id: snapshot.stream_id,
            cursor: snapshot.cursor,
            active_turn_id: snapshot.active_turn_id,
            events: snapshot.events,
        }
    }
}

pub fn map_daemon_permission_mode_to_acp(
    mode: Option<crate::kernel::DaemonPermissionMode>,
) -> Option<AcpClientPermissionMode> {
    mode.map(|value| match value {
        crate::kernel::DaemonPermissionMode::Ask => AcpClientPermissionMode::Ask,
        crate::kernel::DaemonPermissionMode::ReadOnly => AcpClientPermissionMode::ReadOnly,
        crate::kernel::DaemonPermissionMode::AutoApprove
        | crate::kernel::DaemonPermissionMode::FullAccess => AcpClientPermissionMode::AllowOnce,
    })
}

async fn read_persisted_acp_permission_mode(
    roots: &FlintStorageRoots,
    scope: &AcpWorkspaceScope,
    session_id: &str,
) -> Result<Option<AcpClientPermissionMode>, String> {
    let sessions_dir = if scope.is_remote {
        scope.session_storage_path.clone()
    } else {
        roots.local_workspace_sessions_dir(&scope.owning_workspace_path)
    };
    let state_path = sessions_dir.join(session_id).join("state.json");
    let raw = match tokio::fs::read(&state_path).await {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("Cannot load ACP session permission: {e}")),
    };
    let value: Value =
        serde_json::from_slice(&raw).map_err(|e| format!("Invalid ACP session state: {e}"))?;
    if !value.is_object() || value.get("config").is_some_and(|v| !v.is_null() && !v.is_object()) {
        return Err("Invalid ACP session permission configuration".into());
    }
    let Some(mode) = value
        .pointer("/config/permission_mode")
        .filter(|m| !m.is_null())
    else {
        return Ok(None);
    };
    let mode = mode
        .as_str()
        .and_then(crate::kernel::DaemonPermissionMode::parse)
        .ok_or_else(|| "Unknown persisted ACP session permission".to_owned())?;
    Ok(map_daemon_permission_mode_to_acp(Some(mode)))
}

type Mode = AcpClientPermissionMode;

#[derive(Clone)]
struct AcpTurnRoute {
    id: String,
    client: String,
    workspace: Option<String>,
    ceiling: Option<Mode>,
    fallback: Mode,
}

#[derive(Default)]
struct AcpPolicyState {
    session: Option<Mode>,
    turn: Option<AcpTurnRoute>,
    user_turn_mode: Option<Mode>,
}

impl AcpPolicyState {
    fn effective(&self) -> Option<Mode> {
        let Some(turn) = &self.turn else {
            return self.session;
        };
        let Some(cap) = turn.ceiling else {
            return self.user_turn_mode.or(self.session);
        };
        let bound = Self::meet(self.session.unwrap_or(turn.fallback), cap);
        Some(self.user_turn_mode.map_or(bound, |m| Self::meet(bound, m)))
    }

    fn meet(base: Mode, cap: Mode) -> Mode {
        match (base, cap) {
            (Mode::RejectOnce, _) | (_, Mode::RejectOnce) => Mode::RejectOnce,
            // Ask requires consent even for a requested read. ACP has no
            // "ask only for reads" mode: never auto-grant a previously gated action.
            (Mode::Ask, Mode::ReadOnly) | (Mode::ReadOnly, Mode::Ask) => Mode::RejectOnce,
            (Mode::ReadOnly, _) | (_, Mode::ReadOnly) => Mode::ReadOnly,
            (Mode::Ask, _) | (_, Mode::Ask) => Mode::Ask,
            _ => Mode::AllowOnce,
        }
    }
}

#[derive(Default)]
struct AcpSessionPolicy {
    // Serializes admission with client config RPCs that can replace the live mode.
    config_gate: tokio::sync::Mutex<()>,
    state: std::sync::Mutex<AcpPolicyState>,
}

type PublishMode = Arc<dyn Fn(Option<Mode>) + Send + Sync>;

struct AcpTurnLease {
    policy: Arc<AcpSessionPolicy>,
    turn_id: String,
    publish: PublishMode,
}

impl AcpSessionPolicy {
    fn admit(self: &Arc<Self>, mut route: AcpTurnRoute, publish: PublishMode) -> AcpTurnLease {
        let turn_id = route.id.clone();
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let previous = st.effective();
        route.ceiling = route
            .ceiling
            .map(|cap| AcpPolicyState::meet(st.session.unwrap_or(route.fallback), cap));
        st.turn = Some(route);
        st.user_turn_mode = None;
        let effective = st.effective();
        if effective.is_some() || previous != effective {
            publish(effective);
        }
        AcpTurnLease {
            policy: self.clone(),
            turn_id,
            publish,
        }
    }
}

// Dropping the caller waiting for a delegated turn must not drop its policy
// while the remote agent is still running. The stream task owns the lease;
// the waiter can only request cancellation of this exact admission.
struct DelegatedTurnWaiter {
    service: Arc<AcpClientService>,
    session: String,
    route: AcpTurnRoute,
    armed: bool,
}

impl Drop for DelegatedTurnWaiter {
    fn drop(&mut self) {
        if self.armed {
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                let (service, sid, route) = (
                    self.service.clone(),
                    self.session.clone(),
                    self.route.clone(),
                );
                runtime.spawn(async move {
                    let _ = service
                        .cancel_agent_session(&route.client, route.workspace, sid, Some(&route.id))
                        .await;
                });
            }
        }
    }
}

impl Drop for AcpTurnLease {
    fn drop(&mut self) {
        let mut st = self.policy.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.turn.as_ref().is_some_and(|t| t.id == self.turn_id) {
            let previous = st.effective();
            st.turn = None;
            st.user_turn_mode = None;
            if previous != st.effective() {
                (self.publish)(st.effective());
            }
        }
    }
}

/// Lazy bridge holding the real `openbitfun_acp::AcpClientService`.
///
/// Initialization is deferred until the first ACP or Antigravity RPC call so
/// unrelated `flint-daemon` unit tests and startup paths pay zero cost.
pub struct DaemonAcpBridge {
    service: OnceCell<Arc<AcpClientService>>,
    token_usage_store: StdRwLock<Option<Arc<AiToolsStore>>>,
    event_journal: Arc<SessionEventJournal>,
    event_bus: Arc<StdRwLock<Option<DaemonEventBus>>>,
    emitter_installed: OnceCell<()>,
    session_permission_modes: Arc<DashMap<String, Arc<AcpSessionPolicy>>>,
    extra_stdio_mcp_servers: Arc<StdRwLock<Vec<AcpExtraStdioMcpServer>>>,
    roots: FlintStorageRoots,
}

impl Default for DaemonAcpBridge {
    fn default() -> Self {
        Self::new()
    }
}

impl DaemonAcpBridge {
    pub fn new() -> Self {
        Self::with_roots(FlintStorageRoots::from_env())
    }

    pub fn with_roots(roots: FlintStorageRoots) -> Self {
        Self {
            service: OnceCell::new(),
            token_usage_store: StdRwLock::new(None),
            event_journal: Arc::new(SessionEventJournal::new()),
            event_bus: Arc::new(StdRwLock::new(None)),
            emitter_installed: OnceCell::new(),
            session_permission_modes: Arc::new(DashMap::new()),
            extra_stdio_mcp_servers: Arc::new(StdRwLock::new(Vec::new())),
            roots,
        }
    }

    /// Updates runtime-only extra stdio MCP servers (such as bundled Slipwing)
    /// shared with ACP sessions, caching them for replay upon lazy service init.
    pub async fn set_extra_stdio_mcp_servers(&self, servers: Vec<AcpExtraStdioMcpServer>) {
        if let Ok(mut guard) = self.extra_stdio_mcp_servers.write() {
            *guard = servers.clone();
        }
        if let Some(service) = self.service.get() {
            service.set_extra_stdio_mcp_servers(servers).await;
        }
    }

    /// Returns the currently cached extra stdio MCP servers (useful for tests/diagnostics).
    pub fn cached_extra_stdio_mcp_servers(&self) -> Vec<AcpExtraStdioMcpServer> {
        self.extra_stdio_mcp_servers
            .read()
            .ok()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }

    /// Synchronizes an OpenBitFun session's ACP permission mode immediately if
    /// `AcpClientService` is running, and caches it for replay upon lazy init.
    pub fn set_session_permission_mode(
        &self,
        session_id: &str,
        mode: Option<AcpClientPermissionMode>,
    ) {
        let sid = session_id.trim();
        if sid.is_empty() {
            return;
        }
        let policy = self.session_policy(sid);
        let mut st = policy.state.lock().unwrap_or_else(|e| e.into_inner());
        st.session = mode;
        if let Some(service) = self.service.get() {
            service.set_session_permission_mode(sid, st.effective());
        }
    }

    pub(crate) fn set_user_turn_mode(&self, sid: &str, tid: &str, mode: Option<Mode>) {
        let Some(policy) = self.session_permission_modes.get(sid) else {
            return;
        };
        let mut st = policy.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.turn.as_ref().is_some_and(|t| t.id == tid) {
            st.user_turn_mode = mode;
            if let Some(service) = self.service.get() {
                service.set_session_permission_mode(sid, st.effective());
            }
        }
    }

    const MAX_IDLE_SESSION_POLICIES: usize = 256;

    fn session_policy(&self, sid: &str) -> Arc<AcpSessionPolicy> {
        if let Some(existing) = self.session_permission_modes.get(sid) {
            return existing.clone();
        }
        if self.session_permission_modes.len() >= Self::MAX_IDLE_SESSION_POLICIES {
            self.prune_idle_session_policies();
        }
        self.session_permission_modes
            .entry(sid.to_owned())
            .or_default()
            .clone()
    }

    fn prune_idle_session_policies(&self) {
        let mut removable = Vec::new();
        for entry in self.session_permission_modes.iter() {
            let policy = entry.value();
            if Arc::strong_count(policy) == 1 {
                let idle = policy
                    .state
                    .lock()
                    .map(|st| st.turn.is_none())
                    .unwrap_or(false);
                if idle {
                    removable.push(entry.key().clone());
                }
            }
        }
        for sid in removable {
            self.session_permission_modes.remove_if(&sid, |_, policy| {
                Arc::strong_count(policy) == 1
                    && policy
                        .state
                        .lock()
                        .map(|st| st.turn.is_none())
                        .unwrap_or(false)
            });
        }
    }

    /// Returns the user setting, not the temporary mandate bound.
    pub fn cached_session_permission_mode(&self, session_id: &str) -> Option<Mode> {
        self.session_permission_modes
            .get(session_id.trim())
            .and_then(|p| p.state.lock().ok()?.session)
    }

    async fn hydrate_permission(
        &self,
        sid: &str,
        scope: &AcpWorkspaceScope,
        service: &AcpClientService,
    ) -> Result<(), String> {
        if self.cached_session_permission_mode(sid).is_none() {
            if let Some(mode) = read_persisted_acp_permission_mode(&self.roots, scope, sid).await? {
                let policy = self.session_policy(sid);
                let mut st = policy.state.lock().unwrap_or_else(|e| e.into_inner());
                st.session.get_or_insert(mode);
                service.set_session_permission_mode(sid, st.effective());
            }
        }
        Ok(())
    }

    fn lease(
        policy: &Arc<AcpSessionPolicy>,
        service: &Arc<AcpClientService>,
        sid: &str,
        route: AcpTurnRoute,
    ) -> AcpTurnLease {
        let sid = sid.to_owned();
        let service = Arc::clone(service);
        policy.admit(
            route,
            Arc::new(move |mode| service.set_session_permission_mode(&sid, mode)),
        )
    }

    /// Attaches the live `DaemonEventBus` so global backend events (e.g.
    /// `backend-event-acppermissionrequest`) reach the Electron shell.
    pub fn attach_event_bus(&self, events: DaemonEventBus) {
        if let Ok(mut guard) = self.event_bus.write() {
            *guard = Some(events);
        }
    }

    /// Composition-root injection; the bridge never creates a competing ledger.
    pub fn attach_token_usage_store(&self, store: Arc<AiToolsStore>) {
        *self
            .token_usage_store
            .write()
            .unwrap_or_else(|e| e.into_inner()) = Some(store);
    }

    fn usage_target(
        &self,
        scope: Option<&AcpWorkspaceScope>,
        worker: bool,
        sid: &str,
    ) -> Option<AcpUsageTarget> {
        let store = self.token_usage_store.read().ok()?.clone()?;
        let metadata = scope
            .filter(|_| openbitfun_core_types::session::validate_session_id(sid).is_ok())
            .map(|s| {
                let parent = if s.is_remote {
                    s.session_storage_path.clone()
                } else {
                    self.roots
                        .local_workspace_sessions_dir(&s.owning_workspace_path)
                };
                parent.join(sid).join("metadata.json")
            });
        Some(AcpUsageTarget {
            store,
            metadata,
            worker,
            assistant_id: scope.and_then(|s| s.assistant_id.clone()),
        })
    }

    /// Returns the lazily-initialized `AcpClientService`, installing the global
    /// backend event emitter and workspace HTTP MCP resolver on first use.
    pub async fn service(&self) -> Result<Arc<AcpClientService>, String> {
        let emitter_bus = Arc::clone(&self.event_bus);
        let _ = self
            .emitter_installed
            .get_or_init(|| async move {
                get_global_event_system()
                    .set_emitter(Arc::new(DaemonBackendEventEmitter {
                        event_bus: emitter_bus,
                    }))
                    .await;
            })
            .await;

        self.service
            .get_or_try_init(|| async {
                if !GlobalConfigManager::is_initialized() {
                    initialize_global_config()
                        .await
                        .map_err(|e| format!("Failed to initialize global config service: {e}"))?;
                }
                let config_service = get_global_config_service()
                    .await
                    .map_err(|e| format!("Failed to get global config service: {e}"))?;
                let path_manager = Arc::new(
                    PathManager::new()
                        .map_err(|e| format!("Failed to initialize PathManager: {e}"))?,
                );
                let service = AcpClientService::new(config_service, path_manager)
                    .map_err(|e| format!("Failed to initialize ACP client service: {e}"))?;
                for entry in self.session_permission_modes.iter() {
                    let state = entry.state.lock().unwrap_or_else(|e| e.into_inner());
                    service.set_session_permission_mode(entry.key(), state.effective());
                }
                service
                    .configure_execution_journal(Arc::new(DaemonAcpJournalAdapter(Arc::clone(
                        &self.event_journal,
                    ))))
                    .map_err(|e| format!("Failed to configure ACP execution journal: {e}"))?;
                let extra_stdio = self.cached_extra_stdio_mcp_servers();
                if !extra_stdio.is_empty() {
                    service.set_extra_stdio_mcp_servers(extra_stdio).await;
                }
                service
                    .set_workspace_http_mcp_resolver(Arc::new(|cwd: &Path| {
                        let Some(endpoint) =
                            openbitfun_core::flint_mcp_orchestration::loopback_server_for_workspace(
                                cwd.to_string_lossy().as_ref(),
                            )
                        else {
                            return Vec::new();
                        };
                        vec![AcpExtraHttpMcpServer {
                            name: "flint-orchestration".to_string(),
                            url: endpoint.url,
                            headers: vec![(
                                "Authorization".to_string(),
                                format!("Bearer {}", endpoint.token),
                            )],
                        }]
                    }))
                    .await;
                Ok(service)
            })
            .await
            .map(Arc::clone)
    }

    /// Gracefully stops any running ACP client connections if the service was
    /// initialized during this daemon lifetime.
    pub async fn shutdown(&self) {
        let Some(service) = self.service.get() else {
            return;
        };
        if let Ok(clients) = service.list_clients().await {
            for client in clients {
                let _ = service.stop_client(&client.id).await;
            }
        }
    }

    /// Returns the external ACP client ID for an assistant workspace if its
    /// `harness_type` selects a non-builtin ACP harness (`antigravity`,
    /// `freehand`, `omp`, `claude-code`, `codex`, etc.).
    pub fn external_acp_harness_id(workspace: &WorkspaceInfoDto) -> Option<&str> {
        if workspace.workspace_kind != "assistant" {
            return None;
        }
        workspace
            .harness_type
            .as_deref()
            .map(str::trim)
            .filter(|value| {
                !value.is_empty()
                    && !value.eq_ignore_ascii_case("builtin")
                    && !value.eq_ignore_ascii_case("flint")
            })
    }

    /// Cancels an active ACP turn for `session_id` if the ACP service is live.
    pub async fn cancel_session(&self, session_id: &str) -> Result<bool, String> {
        let Some(service) = self.service.get() else {
            return Ok(false);
        };
        service
            .cancel_openbitfun_session(session_id)
            .await
            .map_err(|e| e.to_string())
    }

    pub(crate) async fn cancel_dialog_turn(
        &self,
        sid: &str,
        expected: &str,
    ) -> Result<crate::kernel::DialogCancelStatus, String> {
        use crate::kernel::DialogCancelStatus::*;
        let Some(service) = self.service.get() else {
            return Ok(AlreadySettled);
        };
        let Some(policy) = self
            .session_permission_modes
            .get(sid)
            .map(|p| p.value().clone())
        else {
            return Ok(AlreadySettled);
        };
        let _gate = policy.config_gate.lock().await;
        let route = policy
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .turn
            .clone();
        let Some(route) = route else {
            return Ok(AlreadySettled);
        };
        if route.id != expected {
            return Ok(StaleTurn);
        }
        // AcpClientService compares expected again under the execution lock,
        // both during pending startup and before notifying the live agent.
        match service
            .cancel_agent_session(
                &route.client,
                route.workspace,
                sid.to_owned(),
                Some(expected),
            )
            .await
        {
            Ok(()) => Ok(Cancelled),
            Err(_) if !self.is_session_running(sid) => Ok(AlreadySettled),
            Err(e) => Err(e.to_string()),
        }
    }

    /// Returns the live ACP execution snapshot if `AcpClientService` has been
    /// initialized and currently tracks an active execution for `session_id`.
    /// Returns `None` for idle historical sessions (matching Tauri's
    /// `ProductionDesktopSessionHostEffects::acp_execution_snapshot`).
    pub fn acp_execution_snapshot(
        &self,
        session_id: &str,
    ) -> Option<openbitfun_acp::client::AcpExecutionSnapshot> {
        self.service.get()?.execution_snapshot(session_id)
    }

    /// Returns true if `AcpClientService` currently has an active running turn
    /// for `session_id`.
    pub fn is_session_running(&self, session_id: &str) -> bool {
        self.acp_execution_snapshot(session_id)
            .is_some_and(|snap| snap.running)
    }

    /// Do not initialize ACP or clone its event log during a history read.
    pub(crate) fn while_history_turn_inactive<T>(
        &self,
        sid: &str,
        tid: &str,
        action: impl FnOnce() -> T,
    ) -> Option<T> {
        match self.service.get() {
            Some(service) => service.while_history_turn_inactive(sid, tid, action),
            None => Some(action()),
        }
    }

    /// Attempts to inject steering input (text and/or inline image attachments) into an active ACP turn.
    #[allow(clippy::too_many_arguments)]
    pub async fn steer_session(
        &self,
        workspace_store: &WorkspaceStore,
        client_id: &str,
        session_id: &str,
        workspace_id: Option<&str>,
        workspace_path: Option<&str>,
        text: &str,
        raw_image_contexts: &[Value],
    ) -> Result<bool, String> {
        let parsed_images: Vec<ImageContextData> = raw_image_contexts
            .iter()
            .filter_map(|v| serde_json::from_value::<ImageContextData>(v.clone()).ok())
            .collect();
        let mut image_contexts = resolve_missing_image_payloads(parsed_images)?;
        let service = self.service().await?;
        let scope = resolve_optional_acp_session_scope(
            &self.roots,
            workspace_store,
            &service,
            session_id,
            workspace_id,
            workspace_path,
            None,
            None,
        )
        .await?;
        inline_acp_images(
            &mut image_contexts,
            scope.as_ref().map(|s| s.owning_workspace_path.as_path()),
        )
        .await?;
        let prompt = build_acp_dialog_prompt(text, Vec::new(), &image_contexts)?;
        let workspace_dir = scope
            .map(|s| PathBuf::from(s.workspace_path))
            .or_else(|| workspace_path.map(PathBuf::from))
            .or_else(|| std::env::current_dir().ok())
            .ok_or_else(|| "Workspace path is required to steer ACP session".to_string())?;
        service
            .steer_agent_session_prompt(client_id, session_id, &workspace_dir, prompt)
            .await
            .map_err(|e| e.to_string())
    }

    /// Starts a queued ACP turn in the background on `events`, preserving image
    /// attachments and first-turn / history-seed context.
    #[allow(clippy::too_many_arguments)]
    pub async fn dispatch_queued_acp_turn(
        &self,
        workspace_store: &WorkspaceStore,
        client_id: &str,
        session_id: &str,
        turn_id: &str,
        content: &str,
        display: &str,
        origin: Option<&str>,
        raw_image_contexts: Vec<Value>,
        workspace_id: Option<&str>,
        workspace_path: Option<&str>,
        events: &DaemonEventBus,
    ) -> Result<(), String> {
        self.attach_event_bus(events.clone());
        let parsed_images: Vec<ImageContextData> = raw_image_contexts
            .into_iter()
            .filter_map(|v| serde_json::from_value::<ImageContextData>(v).ok())
            .collect();
        let mut image_contexts = resolve_missing_image_payloads(parsed_images)?;
        let service = self.service().await?;
        let scope = resolve_optional_acp_session_scope(
            &self.roots,
            workspace_store,
            &service,
            session_id,
            workspace_id,
            workspace_path,
            None,
            None,
        )
        .await?;
        if origin == Some(crate::chief_delivery::ORIGIN)
            && !scope.as_ref().is_some_and(|s| Some(s.workspace_id.as_str()) == workspace_id)
        {
            return Err("Chief delivery no longer has its original ACP workspace".into());
        }
        inline_acp_images(
            &mut image_contexts,
            scope.as_ref().map(|s| s.owning_workspace_path.as_path()),
        )
        .await?;

        if let Some(scope) = scope.as_ref() {
            if let Some(overrides) = scope.launch_overrides() {
                service.register_session_launch_overrides_default(session_id, overrides);
            }
        }
        let _ = service
            .prepare_antigravity_account_switch_if_needed(
                client_id,
                session_id,
                scope.as_ref().and_then(|s| s.remote_connection_id.as_deref()),
                scope.as_ref().map(|s| s.session_storage_path.as_path()),
            )
            .await
            .map_err(|e| e.to_string())?;

        let is_first_turn = match scope.as_ref() {
            Some(scope) => !service
                .session_has_prior_turns(&scope.session_storage_path, session_id)
                .await,
            None => false,
        };
        let pending_history_seed = match scope.as_ref() {
            Some(scope) => service
                .build_pending_history_seed_context(&scope.session_storage_path, session_id)
                .await
                .unwrap_or(None),
            None => None,
        };
        let had_pending_history_seed = pending_history_seed.is_some();
        let mut prompt = build_acp_dialog_prompt(content, Vec::new(), &image_contexts)?;
        let (ws_id, ws_path, remote_conn, storage_path) = match scope.as_ref() {
            Some(scope) => (
                Some(scope.workspace_id.clone()),
                Some(scope.workspace_path.clone()),
                scope.remote_connection_id.clone(),
                Some(scope.session_storage_path.clone()),
            ),
            None => (None, None, None, None),
        };
        let user_metadata = attach_acp_prompt_image_metadata(
            origin.map(|value| json!({ "origin": value })),
            &prompt,
            &image_contexts,
            turn_id,
            display,
        );
        let policy = self.session_policy(session_id);
        let gate = policy.config_gate.lock().await;
        let Some(start_payload) = service
            .admit_dialog_turn(
                session_id,
                turn_id,
                client_id,
                // The model receives `prompt` built from content above. The journal,
                // transcript and UI must only see the compact delivery notice.
                display,
                display,
                user_metadata,
                storage_path.as_deref(),
            )
            .await?
        else {
            // Admission returned a duplicate receipt, not a new execution.
            if origin == Some(crate::chief_delivery::ORIGIN) {
                return Err("Chief delivery ACP turn already admitted".into());
            }
            return Ok(());
        };
        let lease = DaemonAcpBridge::lease(
            &policy,
            &service,
            session_id,
            AcpTurnRoute {
                id: turn_id.to_owned(),
                client: client_id.to_owned(),
                workspace: ws_path.clone(),
                ceiling: None,
                fallback: Mode::Ask,
            },
        );
        drop(gate);
        if pending_history_seed.is_some() {
            if let Some(sp) = storage_path.as_deref() {
                let _ = service.clear_seed_history_context_pending(sp, session_id).await;
            }
        }
        let emitter = AcpDaemonEventEmitter::new(events.clone(), Arc::clone(&service));
        emitter.publish("agentic://dialog-turn-started", start_payload);

        let usage_target = self.usage_target(scope.as_ref(), false, session_id);
        let sid = session_id.to_string();
        let tid = turn_id.to_string();
        let cid = client_id.to_string();
        let user_text = content.to_string();
        // The UI/journal only ever see `display` for this turn, so that is what a
        // retry must resend.
        let failure_user_input = display.to_string();
        tokio::spawn(async move {
            if is_first_turn || pending_history_seed.is_some() {
                let mut prefix_blocks = Vec::new();
                if let Some(scope) = scope.as_ref() {
                    if let Some(ctx) = build_acp_first_turn_context(scope, &sid, &user_text, false).await {
                        prefix_blocks.push(ctx);
                    }
                }
                if let Some(seed) = pending_history_seed.as_ref() {
                    prefix_blocks.push(seed.clone());
                }
                if !prefix_blocks.is_empty() {
                    prompt.insert(0, ContentBlock::from(prefix_blocks.join("\n\n")));
                }
            }
            let _ = execute_acp_stream_turn(
                service,
                emitter,
                AcpStreamTurnParams {
                    usage_target,
                    lease,
                    session_id: sid,
                    turn_id: tid,
                    client_id: cid,
                    prompt,
                    workspace_id: ws_id,
                    workspace_path: ws_path,
                    remote_connection_id: remote_conn,
                    session_storage_path: storage_path,
                    timeout_seconds: None,
                    had_pending_history_seed,
                    user_input: Some(failure_user_input),
                },
            )
            .await;
        });
        Ok(())
    }

    /// Returns true if `AcpClientService` currently owns an execution record
    /// for `session_id`.
    pub fn has_acp_execution(&self, session_id: &str) -> bool {
        self.acp_execution_snapshot(session_id).is_some()
    }

    /// Returns the shared [`SessionEventJournal`] used by ACP execution
    /// projections and incremental event backfill.
    pub fn event_journal(&self) -> &Arc<SessionEventJournal> {
        &self.event_journal
    }

    /// Releases any live ACP runtime session handle, clears cached recovery
    /// metadata, and clears the in-memory replay projection for `session_id`
    /// (matching Tauri's `delete_session_with_host_effects`).
    pub async fn release_session(&self, session_id: &str) {
        let sid = session_id.trim();
        if let Some(service) = self.service.get() {
            service.release_openbitfun_session(sid).await;
            service.forget_session_recovery(sid);
        }
        self.session_permission_modes.remove(sid);
        self.event_journal.record(&AgenticEvent::SessionDeleted {
            session_id: sid.to_string(),
        });
    }

    /// Serves incremental catch-up events after `cursor` for `session_id` on
    /// `stream_id`, matching Tauri's `DesktopSessionApplication::session_events_since`.
    pub fn session_events_since(
        &self,
        session_id: &str,
        stream_id: &str,
        cursor: u64,
    ) -> SessionEventBackfill {
        let mut backfill = self.event_journal.events_since(session_id, stream_id, cursor);
        if let SessionEventBackfill::Delta {
            cursor: end,
            events,
            ..
        } = &mut backfill
        {
            if matches!(
                events.last(),
                Some(
                    AgenticEvent::DialogTurnCompleted { .. }
                        | AgenticEvent::DialogTurnCancelled { .. }
                        | AgenticEvent::DialogTurnFailed { .. }
                )
            ) {
                if let Some(acp) = self.acp_execution_snapshot(session_id) {
                    if acp.running
                        && acp.projection.stream_id == stream_id
                        && acp.projection.cursor < *end
                    {
                        events.pop();
                        *end = end.saturating_sub(1);
                    }
                }
            }
        }
        backfill
    }

    /// Creates a real persisted ACP flow session and starts its client if
    /// EITHER `requested_agent_type` begins with `"acp:"` OR the target
    /// workspace is an assistant workspace backed by an external ACP harness
    /// (excluding subagent sessions, matching Tauri's
    /// `resolve_assistant_acp_harness_route`).
    ///
    /// Preserves `requested_session_id` (draft session identity) as well as
    /// explicit `requested_model_id` and `requested_reasoning_preset` overrides.
    ///
    /// Returns `Ok(None)` without initializing `AcpClientService` when the
    /// session should use Flint's built-in runtime.
    #[allow(clippy::too_many_arguments)]
    pub async fn create_session_if_acp(
        &self,
        workspace_store: &WorkspaceStore,
        workspace_id: Option<&str>,
        workspace_path: Option<&str>,
        requested_session_id: Option<&str>,
        requested_agent_type: Option<&str>,
        requested_model_id: Option<&str>,
        requested_reasoning_preset: Option<&str>,
        requested_execution_target: Option<&Value>,
        is_subagent: bool,
        session_name: Option<&str>,
        events: &DaemonEventBus,
    ) -> Result<Option<Value>, String> {
        let explicit_client_id = requested_agent_type
            .map(str::trim)
            .and_then(|value| value.strip_prefix("acp:"))
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned);

        let workspace = find_workspace_record(workspace_store, workspace_id, workspace_path).await;
        let harness_client_id = if is_subagent {
            None
        } else {
            workspace
                .as_ref()
                .and_then(Self::external_acp_harness_id)
                .map(ToOwned::to_owned)
        };

        let Some(client_id) = explicit_client_id.or(harness_client_id) else {
            return Ok(None);
        };

        let reserved_session_id = requested_session_id
            .map(str::trim)
            .filter(|value| !value.is_empty());
        if let Some(sid) = reserved_session_id {
            crate::sessions::validate_session_id(sid)?;
        }

        let parsed_execution_target: Option<openbitfun_core_types::SessionExecutionTarget> =
            match requested_execution_target.filter(|v| !v.is_null()) {
                Some(raw) => {
                    let target: openbitfun_core_types::SessionExecutionTarget =
                        serde_json::from_value(raw.clone()).map_err(|e| {
                            format!("Invalid executionTarget for ACP session: {e}")
                        })?;
                    let root = target.root_path.trim();
                    if root.is_empty() || !Path::new(root).is_dir() {
                        return Err(format!(
                            "Execution target directory does not exist: '{}'",
                            target.root_path
                        ));
                    }
                    Some(target)
                }
                None => None,
            };

        self.attach_event_bus(events.clone());
        let service = self.service().await?;
        let mut scope = resolve_acp_workspace_scope(
            &self.roots,
            workspace_store,
            workspace_id,
            workspace_path,
            None,
            None,
        )
        .await?;
        let project_workspace_id = Some(scope.project_workspace_id.clone());
        let project_workspace_path = Some(scope.project_workspace_path.clone());
        if let Some(ref target) = parsed_execution_target {
            scope.workspace_path = target.root_path.clone();
        }
        let requested_model = requested_model_id
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned);
        let requested_reasoning = requested_reasoning_preset
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned);
        let base_overrides = scope.launch_overrides().unwrap_or_default();
        let merged_overrides = AcpSessionLaunchOverrides {
            profile_dir: base_overrides.profile_dir,
            model_id: requested_model.or(base_overrides.model_id),
            reasoning_preset: requested_reasoning.or(base_overrides.reasoning_preset),
            fast_mode: base_overrides.fast_mode,
        }
        .normalized();
        let launch_overrides = (!merged_overrides.is_empty()).then_some(merged_overrides);
        let model_id = launch_overrides
            .as_ref()
            .and_then(|overrides| overrides.model_id.clone());
        let normalized_name = session_name
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(ToOwned::to_owned);

        let binding = AcpFlowSessionBinding {
            project_workspace_id: project_workspace_id.clone(),
            project_workspace_path: project_workspace_path.clone(),
            execution_target: parsed_execution_target.clone(),
        };
        let response = service
            .create_bound_flow_session_record(
                &scope.session_storage_path,
                &scope.workspace_id,
                &scope.workspace_path,
                &client_id,
                reserved_session_id,
                normalized_name,
                launch_overrides.clone(),
                binding,
            )
            .await
            .map_err(|e| e.to_string())?;

        if let Err(error) = service
            .start_client_for_session_with_overrides(
                &client_id,
                &response.session_id,
                Some(&scope.workspace_path),
                scope.remote_connection_id.as_deref(),
                launch_overrides,
            )
            .await
        {
            if let Err(cleanup_error) = service
                .delete_flow_session_record(&scope.session_storage_path, &response.session_id)
                .await
            {
                log::warn!(
                    "Failed to delete ACP session record after assistant harness start failure: session_id={}, error={}",
                    response.session_id,
                    cleanup_error
                );
            }
            return Err(error.to_string());
        }

        let exec_target_json = parsed_execution_target
            .as_ref()
            .and_then(|t| serde_json::to_value(t).ok())
            .unwrap_or(Value::Null);

        events.emit(
            "agentic://session-created",
            json!({
                "sessionId": response.session_id,
                "sessionName": response.session_name,
                "agentType": response.agent_type,
                "workspaceId": scope.workspace_id,
                "workspacePath": scope.workspace_path,
                "projectWorkspaceId": project_workspace_id,
                "projectWorkspacePath": project_workspace_path,
                "executionTarget": exec_target_json,
                "remoteConnectionId": scope.remote_connection_id,
                "remoteSshHost": scope.remote_ssh_host,
            }),
        );

        let mut payload = Map::new();
        payload.insert("sessionId".to_string(), Value::String(response.session_id));
        payload.insert(
            "sessionName".to_string(),
            Value::String(response.session_name),
        );
        payload.insert("agentType".to_string(), Value::String(response.agent_type));
        if let Some(model_id) = model_id {
            payload.insert("modelId".to_string(), Value::String(model_id));
        }
        payload.insert(
            "workspacePath".to_string(),
            Value::String(scope.workspace_path.clone()),
        );
        payload.insert(
            "workspaceId".to_string(),
            Value::String(scope.workspace_id),
        );
        payload.insert(
            "projectWorkspaceId".to_string(),
            Value::String(scope.project_workspace_id),
        );
        payload.insert(
            "projectWorkspacePath".to_string(),
            Value::String(scope.project_workspace_path),
        );
        if !exec_target_json.is_null() {
            payload.insert("executionTarget".to_string(), exec_target_json);
        }

        Ok(Some(Value::Object(payload)))
    }

    /// Runs a full delegated ACP turn synchronously (awaiting completion) for
    /// Super-Agent delegations targeting an Antigravity / ACP assistant,
    /// streaming every `agentic://*` event onto `events` and returning the
    /// final assistant output text.
    pub async fn run_delegated_acp_turn(
        &self,
        request: DelegatedAcpTurnRequest,
        workspace_store: &WorkspaceStore,
        events: &DaemonEventBus,
    ) -> Result<String, String> {
        self.attach_event_bus(events.clone());
        let service = self.service().await?;

        let scope = resolve_acp_turn_scope(
            &self.roots,
            workspace_store,
            &service,
            &request.session_id,
            request.workspace_id.as_deref(),
            request.workspace_path.as_deref(),
            None,
            None,
            request
                .assistant_workspace
                .as_ref()
                .map(|workspace| TurnPersona {
                    workspace,
                    delegated_cwd: request.workspace_path.as_deref(),
                }),
        )
        .await?;

        let merged_overrides = {
            let base = scope
                .as_ref()
                .and_then(AcpWorkspaceScope::launch_overrides)
                .unwrap_or_default();
            let combined = AcpSessionLaunchOverrides {
                profile_dir: request.profile_dir.clone().or(base.profile_dir),
                model_id: request.model_id.clone().or(base.model_id),
                reasoning_preset: request.reasoning_preset.clone().or(base.reasoning_preset),
                fast_mode: request.fast_mode.or(base.fast_mode),
            }
            .normalized();
            (!combined.is_empty()).then_some(combined)
        };

        // Only what this delegation explicitly asked for. Merging in the
        // workspace/assistant defaults here would overwrite a reused
        // session's own model with the assistant default, so the merged
        // value is only for brand-new records below.
        let explicit_overrides = AcpSessionLaunchOverrides {
            profile_dir: None,
            model_id: request.model_id.clone(),
            reasoning_preset: request.reasoning_preset.clone(),
            fast_mode: request.fast_mode,
        }
        .normalized();
        let has_explicit_selection = !explicit_overrides.is_empty();
        let has_prior_turns = match scope.as_ref() {
            Some(scope) => {
                service
                    .session_has_prior_turns(&scope.session_storage_path, &request.session_id)
                    .await
            }
            None => false,
        };
        // A bound record with zero turns is still a reused session: creating
        // it again would fail create-if-absent and drop the explicit
        // overrides, so branch on record existence, not on turn count.
        let record_exists = match scope.as_ref() {
            Some(scope) => {
                service
                    .session_record_exists(&scope.session_storage_path, &request.session_id)
                    .await
            }
            None => false,
        };

        // Hold the config gate from the override application through turn
        // admission, so a second delegation cannot switch the model between
        // this apply and this admit.
        let policy = self.session_policy(&request.session_id);
        let gate = policy.config_gate.lock().await;
        let mut applied_selection: Option<AcpSessionOptions> = None;
        if let Some(scope) = scope.as_ref() {
            if !record_exists {
                let _ = service
                    .create_flow_session_record_with_overrides(
                        &scope.session_storage_path,
                        &scope.workspace_id,
                        &scope.workspace_path,
                        &request.client_id,
                        Some(&request.session_id),
                        request.session_name.clone(),
                        merged_overrides.clone(),
                    )
                    .await;
            } else if has_explicit_selection {
                // Hot-switch a live session, or apply after a cold
                // session/load|resume. This also refreshes the persisted
                // modelName; registering launch overrides alone only
                // affected the next session/new.
                applied_selection = Some(
                    service
                        .apply_reused_session_overrides(
                            &request.client_id,
                            Some(scope.workspace_path.clone()),
                            scope.remote_connection_id.as_deref(),
                            &request.session_id,
                            Some(scope.session_storage_path.clone()),
                            explicit_overrides,
                        )
                        .await
                        .map_err(|error| {
                            format!(
                                "Failed to apply delegated ACP model overrides for reused session '{}': {error}",
                                request.session_id
                            )
                        })?,
                );
            } else if request.profile_dir.is_some() {
                // No model selection was asked for: keep the session's own
                // model, only seed a missing profile for a future launch.
                service.register_session_launch_overrides_default(
                    &request.session_id,
                    AcpSessionLaunchOverrides {
                        profile_dir: request.profile_dir.clone(),
                        ..Default::default()
                    },
                );
            }
        } else if has_explicit_selection {
            // No scope: a live session still needs the hot switch, not just
            // a launch entry for the next session/new.
            applied_selection = Some(
                service
                    .apply_reused_session_overrides(
                        &request.client_id,
                        None,
                        None,
                        &request.session_id,
                        None,
                        explicit_overrides,
                    )
                    .await
                    .map_err(|error| {
                        format!(
                            "Failed to apply delegated ACP model overrides for reused session '{}': {error}",
                            request.session_id
                        )
                    })?,
            );
        } else if let Some(overrides) = merged_overrides {
            service.register_session_launch_overrides(&request.session_id, overrides);
        }
        if let Some(applied) = &applied_selection {
            // Report what the agent confirmed, not what was requested: an
            // unadvertised preset/fast value keeps the live value.
            events.emit(
                "agentic://session-history-changed",
                json!({
                    "sessionId": request.session_id,
                    "agentType": format!("acp:{}", request.client_id),
                    "modelName": applied.current_model_id,
                    "reasoningPreset": request.reasoning_preset.as_ref().and_then(|_| confirmed_thought(applied)),
                    "fastMode": request.fast_mode.and_then(|_| current_fast_mode(applied)),
                }),
            );
        }

        if let Some(scope) = &scope {
            self.hydrate_permission(&request.session_id, scope, &service)
                .await?;
        }
        // A session without an explicit override inherits its client policy.
        let fallback = if request.permission_ceiling.is_some() {
            let base = service
                .list_clients()
                .await
                .map_err(|e| e.to_string())?
                .into_iter()
                .find(|client| client.id == request.client_id)
                .ok_or_else(|| format!("Unknown ACP client: {}", request.client_id))?
                .permission_mode;
            if request.is_worker_session && base == Mode::Ask {
                // A new dedicated headless worker has no interactive approval mailbox.
                request.permission_ceiling.unwrap_or(base)
            } else {
                base
            }
        } else {
            Mode::Ask
        };

        let _ = service
            .prepare_antigravity_account_switch_if_needed(
                &request.client_id,
                &request.session_id,
                scope
                    .as_ref()
                    .and_then(|s| s.remote_connection_id.as_deref()),
                scope.as_ref().map(|s| s.session_storage_path.as_path()),
            )
            .await
            .map_err(|e| e.to_string())?;

        let is_first_turn = scope.is_some() && !has_prior_turns;
        let pending_history_seed = match scope.as_ref() {
            Some(scope) => service
                .build_pending_history_seed_context(
                    &scope.session_storage_path,
                    &request.session_id,
                )
                .await
                .unwrap_or_else(|error| {
                    log::warn!(
                        "Failed to build pending ACP history seed context for delegation: session_id={} error={}",
                        request.session_id,
                        error
                    );
                    None
                }),
            None => None,
        };
        let had_pending_history_seed = pending_history_seed.is_some();

        let original_user_input = request
            .original_prompt
            .clone()
            .unwrap_or_else(|| request.prompt.clone());
        let (workspace_id, workspace_path, remote_connection_id, session_storage_path) =
            match scope.as_ref() {
                Some(scope) => (
                    Some(scope.workspace_id.clone()),
                    Some(scope.workspace_path.clone()),
                    scope.remote_connection_id.clone(),
                    Some(scope.session_storage_path.clone()),
                ),
                None => (None, None, None, None),
            };

        let Some(start_payload) = service
            .admit_dialog_turn(
                &request.session_id,
                &request.turn_id,
                &request.client_id,
                &request.prompt,
                &original_user_input,
                None,
                session_storage_path.as_deref(),
            )
            .await?
        else {
            return Err(format!(
                "ACP session '{}' did not admit delegated turn '{}' (session busy or duplicate turn)",
                request.session_id, request.turn_id
            ));
        };
        let route = AcpTurnRoute {
            id: request.turn_id.clone(),
            client: request.client_id.clone(),
            workspace: workspace_path.clone(),
            ceiling: request.permission_ceiling,
            fallback,
        };
        let lease = DaemonAcpBridge::lease(&policy, &service, &request.session_id, route.clone());
        drop(gate);
        let mut waiter = DelegatedTurnWaiter {
            service: service.clone(),
            session: request.session_id.clone(),
            route,
            armed: true,
        };
        let events = events.clone();
        let usage_target = self.usage_target(scope.as_ref(), request.is_worker_session, &request.session_id);
        let completed = tokio::spawn(async move {
            if pending_history_seed.is_some() {
                if let Some(storage_path) = session_storage_path.as_deref() {
                    let _ = service
                        .clear_seed_history_context_pending(storage_path, &request.session_id)
                        .await;
                }
            }

            let emitter = AcpDaemonEventEmitter::new(events.clone(), Arc::clone(&service));
            emitter.publish("agentic://dialog-turn-started", start_payload);

            let mut prompt_blocks = vec![ContentBlock::from(request.prompt.clone())];
            if is_first_turn || pending_history_seed.is_some() {
                let mut prefix_blocks = Vec::new();
                if let Some(scope) = scope.as_ref() {
                    if let Some(context_block) = build_acp_first_turn_context(
                        scope,
                        &request.session_id,
                        &request.prompt,
                        request.is_worker_session,
                    )
                    .await
                    {
                        prefix_blocks.push(context_block);
                    }
                }
                if let Some(history_seed) = pending_history_seed.as_ref() {
                    prefix_blocks.push(history_seed.clone());
                }
                if !prefix_blocks.is_empty() {
                    prompt_blocks.insert(0, ContentBlock::from(prefix_blocks.join("\n\n")));
                }
            }

            let outcome = execute_acp_stream_turn(
                Arc::clone(&service),
                emitter,
                AcpStreamTurnParams {
                    usage_target,
                    lease,
                    session_id: request.session_id,
                    turn_id: request.turn_id,
                    client_id: request.client_id,
                    prompt: prompt_blocks,
                    workspace_id,
                    workspace_path,
                    remote_connection_id,
                    session_storage_path,
                    timeout_seconds: request.timeout_seconds,
                    had_pending_history_seed,
                    user_input: Some(request.prompt.clone()),
                },
            )
            .await;

            match outcome {
                AcpTurnOutcome::Completed(text) => Ok(text),
                AcpTurnOutcome::Cancelled => Err("cancelled".to_string()),
                AcpTurnOutcome::Failed(error) => Err(error),
            }
        })
        .await
        .map_err(|e| format!("Delegated ACP task failed: {e}"))?;
        waiter.armed = false;
        completed
    }
}

/// Workspace facts an ACP session command executes against, derived from the
/// authoritative `WorkspaceStore` catalog.
struct AcpWorkspaceScope {
    workspace_id: String,
    workspace_path: String,
    project_workspace_id: String,
    project_workspace_path: String,
    owning_workspace_path: PathBuf,
    storage_roots: FlintStorageRoots,
    assistant_root: Option<PathBuf>,
    is_assistant: bool,
    is_remote: bool,
    assistant_id: Option<String>,
    tags: Vec<String>,
    remote_connection_id: Option<String>,
    remote_ssh_host: Option<String>,
    session_storage_path: PathBuf,
    harness_profile_dir: Option<String>,
    harness_model_id: Option<String>,
}

impl AcpWorkspaceScope {
    fn from_workspace(
        roots: &FlintStorageRoots,
        workspace: WorkspaceInfoDto,
        project_storage: Option<(String, String)>,
        fallback_remote_connection_id: Option<&str>,
        fallback_remote_ssh_host: Option<&str>,
    ) -> Self {
        let is_remote = workspace.has_remote_identity();
        let is_assistant = !is_remote && workspace.workspace_kind == "assistant";
        let metadata_str = |keys: &[&str]| -> Option<String> {
            let obj = workspace.metadata.as_ref()?.as_object()?;
            for key in keys {
                if let Some(val) = obj
                    .get(*key)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    return Some(val.to_string());
                }
            }
            None
        };

        let remote_connection_id = metadata_str(&[
            "remoteConnectionId",
            "remote_connection_id",
            "connectionId",
            "connection_id",
        ])
        .or_else(|| {
            fallback_remote_connection_id
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned)
        });
        let remote_ssh_host = metadata_str(&["sshHost", "ssh_host", "remoteSshHost"]).or_else(
            || {
                fallback_remote_ssh_host
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
            },
        );

        let (project_workspace_id, project_workspace_path) = match project_storage {
            Some((pid, ppath)) if !pid.trim().is_empty() && !ppath.trim().is_empty() => {
                (pid, ppath)
            }
            _ => (workspace.id.clone(), workspace.root_path.clone()),
        };

        let owning_workspace_path = PathBuf::from(&project_workspace_path);
        let session_storage_path = if is_remote {
            if let Some(host) = remote_ssh_host.as_deref() {
                roots.remote_workspace_sessions_dir(host, &workspace.root_path)
            } else {
                PathBuf::from(&workspace.root_path)
            }
        } else {
            // Non-main worktrees share the owning main repository's 24-hex
            // sessions bucket (matching `SessionStore` and Tauri's `CoreSessionStorePort`).
            owning_workspace_path.clone()
        };

        Self {
            workspace_id: workspace.id,
            storage_roots: roots.clone(),
            assistant_root: is_assistant.then(|| PathBuf::from(&workspace.root_path)),
            workspace_path: workspace.root_path,
            project_workspace_id,
            project_workspace_path,
            owning_workspace_path,
            is_assistant,
            is_remote,
            assistant_id: workspace.assistant_id,
            tags: workspace.tags,
            remote_connection_id: if is_remote { remote_connection_id } else { None },
            remote_ssh_host: if is_remote { remote_ssh_host } else { None },
            session_storage_path,
            harness_profile_dir: workspace.harness_profile_dir,
            harness_model_id: workspace.harness_model_id,
        }
    }

    fn memory_roots(
        &self,
        session: &str,
    ) -> flint_memory2::MemoryResult<flint_memory2::MemoryRoots> {
        let cwd = if self.is_assistant {
            Path::new(&self.workspace_path)
        } else {
            &self.owning_workspace_path
        };
        flint_memory2::MemoryEngine::resolve_workspace_roots(
            &self.storage_roots,
            Some(cwd),
            Some(cwd) == self.assistant_root.as_deref(),
            None,
            self.assistant_root.as_deref(),
            Some(session),
        )
    }

    fn launch_overrides(&self) -> Option<AcpSessionLaunchOverrides> {
        let overrides = AcpSessionLaunchOverrides {
            profile_dir: self.harness_profile_dir.clone(),
            model_id: self.harness_model_id.clone(),
            reasoning_preset: None,
            fast_mode: None,
        }
        .normalized();
        (!overrides.is_empty()).then_some(overrides)
    }
}

fn path_match_key(raw: &str) -> String {
    let mut trimmed = raw.trim();
    if let Some(rest) = trimmed
        .strip_prefix(r"\\?\UNC\")
        .or_else(|| trimmed.strip_prefix("//?/UNC/"))
    {
        let normalized = format!(r"\\{}", rest.trim_end_matches(['/', '\\']));
        #[cfg(target_os = "windows")]
        return normalized.replace('/', "\\").to_ascii_lowercase();
        #[cfg(not(target_os = "windows"))]
        return normalized;
    }
    if let Some(rest) = trimmed
        .strip_prefix(r"\\?\")
        .or_else(|| trimmed.strip_prefix("//?/"))
    {
        trimmed = rest;
    }
    let trimmed = trimmed.trim_end_matches(['/', '\\']);
    #[cfg(target_os = "windows")]
    {
        trimmed.replace('/', "\\").to_ascii_lowercase()
    }
    #[cfg(not(target_os = "windows"))]
    {
        if trimmed.is_empty() && raw.trim().starts_with('/') {
            "/".to_string()
        } else {
            trimmed.to_string()
        }
    }
}

async fn find_workspace_record(
    workspace_store: &WorkspaceStore,
    workspace_id: Option<&str>,
    workspace_path: Option<&str>,
) -> Option<WorkspaceInfoDto> {
    let target_id = workspace_id.map(str::trim).filter(|s| !s.is_empty());
    let target_path_key = workspace_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(path_match_key);

    if target_id.is_none() && target_path_key.is_none() {
        return None;
    }

    // Match Tauri's `acp_client_api.rs`: when an explicit `workspace_id` is
    // provided, it is authoritative — never let an unrelated active workspace
    // steal the lookup by matching a stale path.
    let matches_ws = |ws: &WorkspaceInfoDto| -> bool {
        if let Some(id) = target_id {
            return ws.id == id;
        }
        if let Some(key) = target_path_key.as_deref() {
            return path_match_key(&ws.root_path) == key;
        }
        false
    };

    if let Some(active) = workspace_store.get_active().await {
        if matches_ws(&active) {
            return Some(active);
        }
    }
    for ws in workspace_store.get_opened().await {
        if matches_ws(&ws) {
            return Some(ws);
        }
    }
    for ws in workspace_store.get_assistant_workspaces().await {
        if matches_ws(&ws) {
            return Some(ws);
        }
    }
    for ws in workspace_store.get_recent().await {
        if matches_ws(&ws) {
            return Some(ws);
        }
    }

    // Fallback: inspect persisted `workspace_data.json` for inactive/unopened entries.
    let catalog_path = workspace_store.catalog_path().to_path_buf();
    let target_id_owned = target_id.map(ToOwned::to_owned);
    tokio::task::spawn_blocking(move || {
        let content = std::fs::read_to_string(&catalog_path).ok()?;
        let root: Value = serde_json::from_str(&content).ok()?;
        let map = root.get("workspaces")?.as_object()?;
        if let Some(id) = target_id_owned.as_deref() {
            if let Some(entry) = map.get(id) {
                if let Ok(ws) = serde_json::from_value::<WorkspaceInfoDto>(entry.clone()) {
                    return Some(ws);
                }
            }
            return None;
        }
        if let Some(key) = target_path_key.as_deref() {
            for entry in map.values() {
                if let Ok(ws) = serde_json::from_value::<WorkspaceInfoDto>(entry.clone()) {
                    if path_match_key(&ws.root_path) == key {
                        return Some(ws);
                    }
                }
            }
        }
        None
    })
    .await
    .ok()
    .flatten()
}

async fn resolve_acp_workspace_scope(
    roots: &FlintStorageRoots,
    workspace_store: &WorkspaceStore,
    workspace_id: Option<&str>,
    workspace_path: Option<&str>,
    remote_connection_id: Option<&str>,
    remote_ssh_host: Option<&str>,
) -> Result<AcpWorkspaceScope, String> {
    let trimmed_id = workspace_id.map(str::trim).filter(|id| !id.is_empty());
    let trimmed_path = workspace_path.map(str::trim).filter(|p| !p.is_empty());

    if let Some(workspace) =
        find_workspace_record(workspace_store, trimmed_id, trimmed_path).await
    {
        let project_storage = if workspace.workspace_kind != "remote" {
            workspace_store
                .resolve_project_storage_info(&workspace.id)
                .await
                .map(|p| (p.id, p.root_path))
        } else {
            None
        };
        return Ok(AcpWorkspaceScope::from_workspace(
            roots,
            workspace,
            project_storage,
            remote_connection_id,
            remote_ssh_host,
        ));
    }

    if let Some(id) = trimmed_id {
        if trimmed_path.is_none() {
            return Err(format!("Workspace not found: '{id}'"));
        }
    }

    if let Some(path) = trimmed_path {
        let remote_conn = remote_connection_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let ssh_host = remote_ssh_host
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let is_remote = remote_conn.is_some() || ssh_host.is_some();
        let owning_path = PathBuf::from(path);
        let stable_id = trimmed_id.map(ToOwned::to_owned).unwrap_or_else(|| {
            if is_remote {
                format!("remote_{}", uuid::Uuid::new_v4().simple())
            } else {
                local_workspace_stable_storage_id(&canonical_workspace_root_norm(&owning_path))
            }
        });
        let session_storage_path = if is_remote {
            if let Some(host) = ssh_host.as_deref() {
                roots.remote_workspace_sessions_dir(host, path)
            } else {
                owning_path.clone()
            }
        } else {
            owning_path.clone()
        };
        let is_assistant = !is_remote
            && owning_path.is_absolute()
            && owning_path.starts_with(roots.personal_assistant_dir());

        return Ok(AcpWorkspaceScope {
            workspace_id: stable_id.clone(),
            workspace_path: path.to_string(),
            project_workspace_id: stable_id,
            project_workspace_path: path.to_string(),
            storage_roots: roots.clone(),
            assistant_root: is_assistant.then(|| owning_path.clone()),
            owning_workspace_path: owning_path,
            is_assistant,
            is_remote,
            assistant_id: None,
            tags: Vec::new(),
            remote_connection_id: remote_conn,
            remote_ssh_host: ssh_host,
            session_storage_path,
            harness_profile_dir: None,
            harness_model_id: None,
        });
    }

    Err("workspace_id is required for ACP session commands".to_string())
}

#[allow(clippy::too_many_arguments)]
async fn resolve_optional_acp_session_scope(
    roots: &FlintStorageRoots,
    workspace_store: &WorkspaceStore,
    service: &AcpClientService,
    session_id: &str,
    workspace_id: Option<&str>,
    workspace_path: Option<&str>,
    remote_connection_id: Option<&str>,
    remote_ssh_host: Option<&str>,
) -> Result<Option<AcpWorkspaceScope>, String> {
    resolve_acp_turn_scope(
        roots,
        workspace_store,
        service,
        session_id,
        workspace_id,
        workspace_path,
        remote_connection_id,
        remote_ssh_host,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn resolve_acp_turn_scope(
    roots: &FlintStorageRoots,
    workspace_store: &WorkspaceStore,
    service: &AcpClientService,
    session_id: &str,
    workspace_id: Option<&str>,
    workspace_path: Option<&str>,
    remote_connection_id: Option<&str>,
    remote_ssh_host: Option<&str>,
    persona: Option<TurnPersona<'_>>,
) -> Result<Option<AcpWorkspaceScope>, String> {
    let Some(mut scope) = resolve_turn_workspace(
        roots,
        workspace_store,
        workspace_id,
        workspace_path,
        remote_connection_id,
        remote_ssh_host,
        persona,
    )
    .await?
    else {
        return Ok(None);
    };
    if let Some(target) = service
        .load_flow_session_execution_target(&scope.session_storage_path, session_id)
        .await
        .map_err(|error| error.to_string())?
    {
        scope.workspace_path = target.root_path;
    } else if scope.is_assistant && persona.is_none() {
        // Cross-project delegated sessions stored under an assistant workspace persist
        // their delegated project directory in `metadata.workspace_path` even without a
        // separate `execution_target`. Preserve that cwd when the UI inspects options or
        // continues the session so UI calls and delegated turns stay on the same cwd.
        if let Some(persisted_cwd) = service
            .load_flow_session_workspace_path(&scope.session_storage_path, session_id)
            .await
            .map_err(|error| error.to_string())?
        {
            if Path::new(&persisted_cwd).is_absolute()
                && !workspace_store
                    .find_workspace_by_path(&persisted_cwd)
                    .await
                    .is_some_and(|ws| ws.has_remote_identity())
            {
                scope.workspace_path = persisted_cwd;
            }
        }
    }
    Ok(Some(scope))
}

#[derive(Clone, Copy)]
struct TurnPersona<'a> {
    workspace: &'a WorkspaceInfoDto,
    /// Only an internal delegation may override the execution path hint.
    /// Ordinary ACP RPCs retain the catalog workspace id / persisted target precedence.
    delegated_cwd: Option<&'a str>,
}

async fn resolve_turn_workspace(
    roots: &FlintStorageRoots,
    workspace_store: &WorkspaceStore,
    workspace_id: Option<&str>,
    workspace_path: Option<&str>,
    remote_connection_id: Option<&str>,
    remote_ssh_host: Option<&str>,
    persona: Option<TurnPersona<'_>>,
) -> Result<Option<AcpWorkspaceScope>, String> {
    let remote_hint = [remote_connection_id, remote_ssh_host]
        .into_iter()
        .flatten()
        .any(|s| !s.trim().is_empty());
    if persona.is_some() && remote_hint {
        return Err("A remote ACP session cannot use a local assistant memory view".into());
    }
    let workspace_id = match (workspace_id, workspace_path, persona) {
        (None, None, Some(p)) => Some(p.workspace.id.as_str()),
        _ => workspace_id,
    };
    let has_id = workspace_id.map(str::trim).is_some_and(|id| !id.is_empty());
    let has_path = workspace_path
        .map(str::trim)
        .is_some_and(|path| !path.is_empty());
    if !has_id && !has_path {
        return Ok(None);
    }
    let mut scope = resolve_acp_workspace_scope(
        roots,
        workspace_store,
        workspace_id,
        workspace_path,
        remote_connection_id,
        remote_ssh_host,
    )
    .await?;
    if (remote_hint && !scope.is_remote) || (scope.is_remote && persona.is_some()) {
        return Err("Remote ACP workspace conflicts with local workspace binding".into());
    }
    if !scope.is_remote {
        // Storage still belongs to the owner. On a cross-project delegated
        // first turn the cwd can differ even without a persisted execution target.
        if let Some(persona) = persona {
            if scope.is_assistant {
                if let Some(path) = persona.delegated_cwd.filter(|p| Path::new(p).is_absolute()) {
                    if workspace_store
                        .find_workspace_by_path(path)
                        .await
                        .is_some_and(|ws| ws.has_remote_identity())
                    {
                        return Err("Cannot bind a remote project as a local assistant cwd".into());
                    }
                    scope.workspace_path = path.to_owned();
                }
            }
            let persona = persona.workspace;
            if !persona.is_available {
                return Err("Assistant workspace is unavailable".into());
            }
            scope.assistant_root = Some(PathBuf::from(&persona.root_path));
            scope.assistant_id = Some(persona.assistant_id.as_ref().unwrap_or(&persona.id).clone());
        } else if scope.assistant_root.is_none() {
            if let Some(id) = &scope.assistant_id {
                scope.assistant_root = workspace_store
                    .find_assistant_workspace(id)
                    .await
                    .map(|ws| PathBuf::from(ws.root_path));
            }
        }
        if scope
            .assistant_root
            .as_ref()
            .is_some_and(|p| !p.is_absolute())
        {
            return Err("Assistant root must be an absolute path".into());
        }
    }
    Ok(Some(scope))
}

// ---------------------------------------------------------------------------
// Request DTOs (accepting both camelCase and snake_case, wrapped or flat)
// ---------------------------------------------------------------------------

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgyStatusRequest {
    #[serde(default, rename = "refresh")]
    _refresh: Option<bool>,
    #[serde(default, alias = "gemini_dir")]
    gemini_dir: Option<String>,
}

#[derive(Default, Deserialize)]
struct AgyListRequest {
    #[serde(default, rename = "refresh")]
    _refresh: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgyAccountRequest {
    #[serde(alias = "account_id")]
    account_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgyApiKeyRequest {
    #[serde(alias = "api_key")]
    api_key: String,
    #[serde(default, alias = "gemini_dir")]
    gemini_dir: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgyUsageRequest {
    #[serde(default)]
    force: bool,
    #[serde(default, alias = "account_id")]
    account_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AcpClientIdRequest {
    #[serde(alias = "client_id")]
    client_id: String,
    #[serde(default, alias = "remote_connection_id")]
    remote_connection_id: Option<String>,
}

fn validate_local_only_update_request(req: &AcpClientIdRequest) -> Result<&str, String> {
    if req
        .remote_connection_id
        .as_deref()
        .map(str::trim)
        .is_some_and(|value| !value.is_empty())
    {
        return Err(
            "update_acp_client only supports local ACP clients; remoteConnectionId is not supported"
                .to_string(),
        );
    }
    let client_id = req.client_id.trim();
    if client_id.is_empty() {
        return Err("clientId must not be empty".to_string());
    }
    Ok(client_id)
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProbeAcpClientRequirementsRequest {
    #[serde(default, alias = "remote_connection_id")]
    remote_connection_id: Option<String>,
    #[serde(default, alias = "force_refresh", alias = "force")]
    force_refresh: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckAcpClientUpdatesRequest {
    #[serde(default)]
    force: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RefreshRemoteRequirementsRequest {
    #[serde(alias = "remote_connection_id")]
    remote_connection_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartAcpClientRequest {
    #[serde(alias = "client_id")]
    client_id: String,
    #[serde(default, alias = "session_id")]
    session_id: Option<String>,
    #[serde(default, alias = "workspace_id")]
    workspace_id: Option<String>,
    #[serde(default, alias = "workspace_path")]
    workspace_path: Option<String>,
    #[serde(default, alias = "remote_connection_id")]
    remote_connection_id: Option<String>,
    #[serde(default, alias = "remote_ssh_host")]
    remote_ssh_host: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetAcpClientSubagentConfigRequest {
    #[serde(alias = "client_id")]
    client_id: String,
    enabled: bool,
    #[serde(default)]
    description: Option<String>,
    #[serde(default, alias = "best_for")]
    best_for: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateAcpFlowSessionRequest {
    #[serde(alias = "client_id")]
    client_id: String,
    #[serde(default, alias = "session_id")]
    session_id: Option<String>,
    #[serde(default, alias = "session_name")]
    session_name: Option<String>,
    #[serde(default, alias = "workspace_id")]
    workspace_id: Option<String>,
    #[serde(default, alias = "workspace_path")]
    workspace_path: String,
    #[serde(default, alias = "remote_connection_id")]
    remote_connection_id: Option<String>,
    #[serde(default, alias = "remote_ssh_host")]
    remote_ssh_host: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeleteAcpFlowSessionRequest {
    #[serde(alias = "session_id")]
    session_id: String,
    #[serde(default, alias = "workspace_id")]
    workspace_id: Option<String>,
    #[serde(default, alias = "workspace_path")]
    workspace_path: Option<String>,
    #[serde(default, alias = "remote_connection_id")]
    remote_connection_id: Option<String>,
    #[serde(default, alias = "remote_ssh_host")]
    remote_ssh_host: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartAcpDialogTurnRequest {
    #[serde(default, alias = "assistant_id")]
    assistant_id: Option<String>,
    #[serde(alias = "session_id")]
    session_id: String,
    #[serde(alias = "client_id")]
    client_id: String,
    #[serde(alias = "user_input")]
    user_input: String,
    #[serde(default, alias = "original_user_input")]
    original_user_input: Option<String>,
    #[serde(default, alias = "image_contexts")]
    image_contexts: Option<Vec<ImageContextData>>,
    #[serde(default)]
    attachments: Vec<ContentBlock>,
    #[serde(default, alias = "user_message_metadata")]
    user_message_metadata: Option<Value>,
    #[serde(alias = "turn_id")]
    turn_id: String,
    #[serde(default, alias = "workspace_id")]
    workspace_id: Option<String>,
    #[serde(default, alias = "workspace_path")]
    workspace_path: Option<String>,
    #[serde(default, alias = "remote_connection_id")]
    remote_connection_id: Option<String>,
    #[serde(default, alias = "remote_ssh_host")]
    remote_ssh_host: Option<String>,
    #[serde(default, alias = "timeout_seconds")]
    timeout_seconds: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CancelAcpDialogTurnRequest {
    #[serde(alias = "session_id")]
    session_id: String,
    #[serde(alias = "client_id")]
    client_id: String,
    #[serde(default, alias = "turn_id")]
    turn_id: Option<String>,
    #[serde(default, alias = "workspace_id")]
    workspace_id: Option<String>,
    #[serde(default, alias = "workspace_path")]
    workspace_path: Option<String>,
    #[serde(default, alias = "remote_connection_id")]
    remote_connection_id: Option<String>,
    #[serde(default, alias = "remote_ssh_host")]
    remote_ssh_host: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SteerAcpDialogTurnRequest {
    #[serde(alias = "session_id")]
    session_id: String,
    #[serde(alias = "client_id")]
    client_id: String,
    #[serde(default, alias = "user_input", alias = "message")]
    text: String,
    #[serde(default, alias = "image_contexts")]
    image_contexts: Option<Vec<ImageContextData>>,
    #[serde(default, alias = "workspace_id")]
    workspace_id: Option<String>,
    #[serde(default, alias = "workspace_path")]
    workspace_path: Option<String>,
    #[serde(default, alias = "remote_connection_id")]
    remote_connection_id: Option<String>,
    #[serde(default, alias = "remote_ssh_host")]
    remote_ssh_host: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GetAcpSessionOptionsRequest {
    #[serde(default, alias = "observe_only")]
    observe_only: bool,
    #[serde(alias = "session_id")]
    session_id: String,
    #[serde(alias = "client_id")]
    client_id: String,
    #[serde(default, alias = "workspace_id")]
    workspace_id: Option<String>,
    #[serde(default, alias = "workspace_path")]
    workspace_path: Option<String>,
    #[serde(default, alias = "remote_connection_id")]
    remote_connection_id: Option<String>,
    #[serde(default, alias = "remote_ssh_host")]
    remote_ssh_host: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DaemonSetAcpSessionModelRequest {
    #[serde(alias = "client_id")]
    client_id: String,
    #[serde(alias = "session_id")]
    session_id: String,
    #[serde(default, alias = "workspace_id")]
    workspace_id: Option<String>,
    #[serde(default, alias = "workspace_path")]
    workspace_path: Option<String>,
    #[serde(default, alias = "remote_connection_id")]
    remote_connection_id: Option<String>,
    #[serde(default, alias = "remote_ssh_host")]
    remote_ssh_host: Option<String>,
    #[serde(default, alias = "expected_model_id")]
    expected_model_id: Option<String>,
    #[serde(alias = "model_id")]
    model_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DaemonSetAcpSessionConfigOptionRequest {
    #[serde(alias = "client_id")]
    client_id: String,
    #[serde(alias = "session_id")]
    session_id: String,
    #[serde(default, alias = "workspace_id")]
    workspace_id: Option<String>,
    #[serde(default, alias = "workspace_path")]
    workspace_path: Option<String>,
    #[serde(default, alias = "remote_connection_id")]
    remote_connection_id: Option<String>,
    #[serde(default, alias = "remote_ssh_host")]
    remote_ssh_host: Option<String>,
    #[serde(default, alias = "expected_model_id")]
    expected_model_id: Option<String>,
    #[serde(alias = "config_id")]
    config_id: String,
    value: AcpSessionConfigValue,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DaemonSubmitAcpPermissionResponseRequest {
    #[serde(alias = "permission_id")]
    permission_id: String,
    approve: bool,
    #[serde(default, alias = "option_id")]
    option_id: Option<String>,
}

fn parse_req<T: for<'de> Deserialize<'de>>(params: &Value) -> Result<T, String> {
    let raw = unwrap_request(params);
    serde_json::from_value(raw.clone()).map_err(|e| format!("Invalid request parameters: {e}"))
}

fn parse_optional_req<T: for<'de> Deserialize<'de> + Default>(params: &Value) -> Result<T, String> {
    let raw = unwrap_request(params);
    if raw.is_null() || raw.as_object().is_some_and(Map::is_empty) {
        return Ok(T::default());
    }
    serde_json::from_value(raw.clone()).map_err(|e| format!("Invalid request parameters: {e}"))
}

fn parse_sign_in_request(params: &Value) -> Result<SignInRequest, String> {
    let mut raw = unwrap_request(params).clone();
    if let Some(obj) = raw.as_object_mut() {
        if let Some(val) = obj.remove("flow_id") {
            obj.entry("flowId".to_string()).or_insert(val);
        }
        if let Some(val) = obj.remove("gemini_dir") {
            obj.entry("geminiDir".to_string()).or_insert(val);
        }
    }
    serde_json::from_value(raw).map_err(|e| format!("Invalid sign-in request: {e}"))
}

fn to_json<T: Serialize>(value: &T) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| format!("Failed to serialize ACP response: {e}"))
}

// ---------------------------------------------------------------------------
// Image & Metadata Helpers (1:1 parity with desktop `acp_client_api.rs`)
// ---------------------------------------------------------------------------

fn is_blank_text(value: Option<&String>) -> bool {
    value.is_none_or(|s| s.trim().is_empty())
}

fn desktop_user_message_metadata(metadata: Option<Value>) -> Map<String, Value> {
    match metadata {
        Some(Value::Object(map)) => map,
        Some(other) => Map::from_iter([("raw_metadata".to_string(), other)]),
        None => Map::new(),
    }
}

fn attach_acp_prompt_image_metadata(
    user_metadata: Option<Value>,
    prompt: &[ContentBlock],
    image_contexts: &[ImageContextData],
    turn_id: &str,
    original_user_input: &str,
) -> Option<Value> {
    if !prompt
        .iter()
        .any(|block| matches!(block, ContentBlock::Image(_)))
    {
        return user_metadata;
    }

    let mut fields = desktop_user_message_metadata(user_metadata);
    let has_existing_images = fields
        .get("images")
        .and_then(Value::as_array)
        .is_some_and(|images| !images.is_empty());
    if !has_existing_images {
        let context_start = prompt.len().saturating_sub(image_contexts.len());
        let images = prompt.iter().enumerate().filter_map(|(index, block)| {
            let ContentBlock::Image(image) = block else {
                return None;
            };
            let context = index
                .checked_sub(context_start)
                .and_then(|i| image_contexts.get(i));
            let id = context
                .map(|c| c.id.clone())
                .unwrap_or_else(|| format!("{turn_id}-image-{index}"));
            let name = context
                .and_then(|c| c.metadata.as_ref())
                .and_then(|m| m.get("name"))
                .and_then(Value::as_str);
            let image_path = context.and_then(|c| c.image_path.as_deref());
            let data_url = (!image.data.is_empty())
                .then(|| format!("data:{};base64,{}", image.mime_type, image.data));
            Some(json!({
                "id": id,
                "name": name,
                "mime_type": &image.mime_type,
                "image_path": image_path,
                "data_url": data_url,
            }))
        });
        fields.insert("images".to_string(), Value::Array(images.collect()));
    }
    fields
        .entry("original_text")
        .or_insert_with(|| original_user_input.to_owned().into());
    Some(fields.into())
}

fn resolve_missing_image_payloads(
    image_contexts: Vec<ImageContextData>,
) -> Result<Vec<ImageContextData>, String> {
    let mut resolved = Vec::with_capacity(image_contexts.len());

    for mut image in image_contexts {
        let missing_payload =
            is_blank_text(image.image_path.as_ref()) && is_blank_text(image.data_url.as_ref());
        if !missing_payload {
            resolved.push(image);
            continue;
        }

        let stored = get_image_context(&image.id).ok_or_else(|| {
            format!(
                "Image context not found for image_id={}. It may have expired. Please re-attach the image and retry.",
                image.id
            )
        })?;

        if is_blank_text(image.image_path.as_ref()) {
            image.image_path = stored
                .image_path
                .clone()
                .filter(|s| !s.trim().is_empty());
        }
        if is_blank_text(image.data_url.as_ref()) {
            image.data_url = stored
                .data_url
                .clone()
                .filter(|s| !s.trim().is_empty());
        }
        if image.mime_type.trim().is_empty() {
            image.mime_type = stored.mime_type.clone();
        }
        if image.metadata.is_none() {
            image.metadata = Some(json!({
                "name": stored.image_name,
                "fileSize": stored.file_size,
                "width": stored.width,
                "height": stored.height,
                "source": stored.source,
            }));
        }

        resolved.push(image);
    }

    Ok(resolved)
}

async fn inline_acp_images(
    images: &mut [ImageContextData],
    workspace_root: Option<&Path>,
) -> Result<(), String> {
    for image in images {
        if image
            .data_url
            .as_deref()
            .is_none_or(|data| data.trim().is_empty())
        {
            let raw_path = image
                .image_path
                .as_deref()
                .map(str::trim)
                .filter(|p| !p.is_empty())
                .ok_or_else(|| "ACP image has no path or inline data".to_string())?;
            let path = PathBuf::from(raw_path);
            let resolved_path = if path.is_absolute() {
                path
            } else if let Some(root) = workspace_root {
                root.join(path)
            } else {
                return Err(
                    "Path-only ACP images require a workspace; reattach the image as inline data"
                        .to_string(),
                );
            };
            let bytes = tokio::fs::read(&resolved_path).await.map_err(|error| {
                format!(
                    "Failed to read ACP image '{}': {error}",
                    resolved_path.display()
                )
            })?;
            let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
            image.data_url = Some(format!("data:{};base64,{encoded}", image.mime_type));
        }
        acp_inline_image_data(image)?;
    }
    Ok(())
}

fn acp_inline_image_data(image: &ImageContextData) -> Result<(&str, &str), String> {
    let data_url = image.data_url.as_deref().ok_or_else(|| {
        "ACP image attachments require inline image data; re-attach the image and try again"
            .to_string()
    })?;
    let (header, data) = data_url
        .split_once(";base64,")
        .filter(|(header, data)| header.starts_with("data:image/") && !data.is_empty())
        .ok_or_else(|| "ACP image attachment is not a base64 image data URL".to_string())?;
    Ok((header.trim_start_matches("data:"), data))
}

fn build_acp_dialog_prompt(
    text: &str,
    attachments: Vec<ContentBlock>,
    images: &[ImageContextData],
) -> Result<Vec<ContentBlock>, String> {
    let has_text = !text.trim().is_empty();
    let mut prompt = Vec::with_capacity(usize::from(has_text) + attachments.len() + images.len());
    if has_text {
        prompt.push(text.to_owned().into());
    }
    prompt.extend(
        attachments.into_iter().filter(
            |block| !matches!(block, ContentBlock::Text(text) if text.text.trim().is_empty()),
        ),
    );
    for image in images {
        let (mime, data) = acp_inline_image_data(image)?;
        prompt.push(ContentBlock::Image(ImageContent::new(data, mime)));
    }
    if prompt.is_empty() {
        return Err("An ACP dialog turn requires text or an attachment".into());
    }
    Ok(prompt)
}

async fn build_acp_first_turn_context(
    scope: &AcpWorkspaceScope,
    session_id: &str,
    user_input: &str,
    is_worker_session: bool,
) -> Option<String> {
    if scope.remote_connection_id.is_some() || scope.is_remote {
        return None;
    }

    let is_assistant = scope.is_assistant;
    let is_chief = scope
        .tags
        .iter()
        .any(|tag| tag == openbitfun_core::flint_super_agent::DEFAULT_CHIEF_ID);
    let mut sections = Vec::new();

    if is_assistant {
        match openbitfun_core::service::build_workspace_persona_prompt(&scope.owning_workspace_path)
            .await
        {
            Ok(Some(persona)) => {
                sections.push(format!(
                    "{persona}\n\n\
                     IMPORTANT: You are operating as this Flint assistant inside `{}`.\n\
                     Adopt the name, persona, tone, boundaries, and user preferences defined in \
                     `IDENTITY.md`, `SOUL.md`, and `USER.md` above (instead of your generic \
                     underlying engine identity) when interacting with the user.",
                    scope.owning_workspace_path.display()
                ));
            }
            Ok(None) => {}
            Err(error) => {
                log::warn!(
                    "Failed to build ACP assistant persona prompt: path={} error={}",
                    scope.owning_workspace_path.display(),
                    error
                );
            }
        }

        if is_chief && !is_worker_session {
            if let Some(chief_prompt) =
                openbitfun_core::flint_super_agent::build_live_chief_context_prompt()
            {
                sections.push(chief_prompt);
            }
        } else if !is_chief && !is_worker_session {
            let lead_assistant_id = scope
                .assistant_id
                .as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .unwrap_or(scope.workspace_id.as_str());
            sections.push(
                openbitfun_core::flint_super_agent::build_l1_subagent_delegation_prompt(Some(
                    lead_assistant_id,
                )),
            );
        }
    }

    if !session_id.trim().is_empty() {
        sections.push(format!(
            "## Non-Blocking Background Jobs (Flint Host Managed)\n\n\
             Current Flint Session ID: `{session_id}`\n\n\
             When you need to run a long command (builds, remote syncs, test suites, packaging — \
             anything likely to take >15–20 seconds), do NOT block this conversation turn waiting \
             for it. Instead:\n\
             - Call the `job_start` MCP tool with `sessionId=\"{session_id}\"`, a concise `title`, \
             the shell `command`, optional `cwd`, and an optional `onCompletePrompt` describing \
             what to do once it finishes.\n\
             - Immediately finish your turn with a brief confirmation so the user can keep chatting \
             freely without interrupting the job.\n\
             - If the user asks about progress (e.g. \"还没好吗？\"), call `job_status` / `job_list` \
             and answer immediately without cancelling anything.\n\
             - When the job finishes, Flint automatically wakes this session with the exit status \
             and tail output so you can wrap up or report.\n\
             - Only call `job_cancel` when the user explicitly asks to stop that job."
        ));
    }

    match async {
        flint_memory2::engine::build_memory2_prompt_context_for_roots(
            scope.memory_roots(session_id)?,
            Some(user_input),
            3_200,
            true,
        )
        .await
    }
    .await
    {
        Ok(Some(memory_section)) => sections.push(memory_section),
        Ok(None) => {}
        Err(error) => {
            log::warn!(
                "Failed to build ACP Memory 2.0 prompt context: session_id={} error={}",
                session_id,
                error
            );
        }
    }

    if sections.is_empty() {
        return None;
    }

    Some(format!(
        "<flint_session_context>\n{}\n</flint_session_context>\n\n\
         Respond directly to the user's message below using the persona and memory context above. \
         Do not quote or mention the `<flint_session_context>` wrapper itself.",
        sections.join("\n\n")
    ))
}

// ---------------------------------------------------------------------------
// Stream Turn Execution Engine (shared by interactive RPC and delegations)
// ---------------------------------------------------------------------------

struct AcpUsageTarget {
    store: Arc<AiToolsStore>,
    assistant_id: Option<String>,
    metadata: Option<PathBuf>,
    worker: bool,
}

impl AcpUsageTarget {
    fn enqueue(
        self,
        mut record: StoredTokenUsageRecord,
        service: Arc<AcpClientService>,
        cwd: Option<String>,
        storage: Option<PathBuf>,
        events: DaemonEventBus,
    ) {
        use futures_util::FutureExt;
        let client = record.engine_kind.clone().unwrap_or_default();
        let is_freehand = client == "freehand";
        let sid = record.session_id.clone();
        let mut observation = Box::pin(async move {
            service
                .observe_session_options(&client, &sid, cwd.as_deref(), storage.as_deref())
                .await
        });
        // Prime the passive watch read before the lease is released. Any auth
        // checks or I/O finish off-turn; never use a later or stale saved model.
        let first_poll = observation.as_mut().now_or_never();
        tokio::spawn(async move {
            let observation = match first_poll {
                Some(value) => value,
                None => observation.await,
            };
            if let Ok(options) = observation {
                if let Some(id) = options
                    .current_model_id
                    .filter(|_| !options.agent_disconnected)
                {
                    if is_freehand {
                        record.model_config_id.clone_from(&id);
                    }
                    if record.effective_model_name.is_empty() {
                        record.effective_model_name = id.clone();
                    }
                    record.provider_name = options
                        .available_models
                        .iter()
                        .find(|m| m.id == id)
                        .and_then(|m| m.provider_name.clone());
                }
            }
            self.persist(record, events).await;
        });
    }

    async fn persist(self, mut record: StoredTokenUsageRecord, events: DaemonEventBus) {
        record.assistant_id = self.assistant_id;
        record.is_subagent = self.worker;
        if let Some(path) = self.metadata {
            if let Some(meta) = tokio::fs::read(path)
                .await
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            {
                record.is_subagent |=
                    meta["sessionKind"] == "subagent" || meta["session_kind"] == "subagent";
            }
        }
        if let Err(error) = self
            .store
            .record_token_usage_entry(record, Some(&events))
            .await
        {
            log::warn!("ACP usage receipt could not be persisted: {error}");
        }
    }
}

fn acp_usage_record(
    report: openbitfun_acp::client::AcpPromptUsage,
    client: &str,
    sid: &str,
    tid: &str,
    workspace: Option<String>,
    failed: bool,
) -> Option<StoredTokenUsageRecord> {
    let u = report.usage;
    if u.input_tokens == 0
        && u.output_tokens == 0
        && u.total_tokens == 0
        && u.cached_read_tokens.unwrap_or(0) == 0
    {
        return None;
    }
    let channel = match client {
        "antigravity" => "Antigravity",
        "omp" => "OMP",
        "freehand" => "Freehand",
        "claude-code" => "Claude Code",
        "codex" => "Codex",
        other => other,
    };
    let cached_tokens = u.cached_read_tokens.unwrap_or(0);
    let cache_write_tokens = u.cached_write_tokens.unwrap_or(0);
    let cache_input_semantics = if u.cached_read_tokens.is_some() {
        if (cached_tokens > 0 || cache_write_tokens > 0)
            && u.total_tokens > 0
            && u.input_tokens
                .saturating_add(cached_tokens)
                .saturating_add(cache_write_tokens)
                .saturating_add(u.output_tokens)
                == u.total_tokens
        {
            Some(crate::ai_tools::CacheInputSemantics::Exclusive)
        } else if u.total_tokens > 0
            && u.input_tokens.saturating_add(u.output_tokens) == u.total_tokens
            && cached_tokens <= u.input_tokens
        {
            Some(crate::ai_tools::CacheInputSemantics::Inclusive)
        } else {
            None
        }
    } else {
        None
    };
    let key = format!("acp:{}", json!([client, sid, tid]));
    Some(StoredTokenUsageRecord {
        id: key.clone(),
        request_id: Some(key),
        session_id: sid.into(),
        turn_id: tid.into(),
        timestamp: chrono::Utc::now(),
        workspace_id: workspace,
        effective_model_name: report.model.unwrap_or_default(),
        channel_name: Some(channel.to_string()),
        protocol: Some("acp".into()),
        engine_kind: Some(client.into()),
        input_tokens: u.input_tokens,
        output_tokens: u.output_tokens,
        total_tokens: u.total_tokens,
        cached_tokens,
        cached_tokens_available: u.cached_read_tokens.is_some(),
        cache_input_semantics,
        cache_write_tokens,
        failed,
        ..Default::default()
    })
}

struct AcpStreamTurnParams {
    usage_target: Option<AcpUsageTarget>,
    lease: AcpTurnLease,
    session_id: String,
    turn_id: String,
    client_id: String,
    prompt: Vec<ContentBlock>,
    workspace_id: Option<String>,
    workspace_path: Option<String>,
    remote_connection_id: Option<String>,
    session_storage_path: Option<PathBuf>,
    timeout_seconds: Option<u64>,
    had_pending_history_seed: bool,
    /// Original user-facing input for `dialog-turn-failed` attribution. The turn
    /// is already materialized by `dialog-turn-started`, so this only enriches
    /// the failed event payload; omitted when unknown.
    user_input: Option<String>,
}

enum AcpTurnOutcome {
    Completed(String),
    Cancelled,
    Failed(String),
}

fn emit_acp_model_round_completed(
    emitter: &AcpDaemonEventEmitter,
    session_id: &str,
    turn_id: &str,
    round_id: String,
    has_tool_calls: bool,
) -> Result<(), OpenBitFunError> {
    emitter.emit(
        "agentic://model-round-completed",
        json!({
            "sessionId": session_id,
            "turnId": turn_id,
            "roundId": round_id,
            "hasToolCalls": has_tool_calls,
        }),
    )
}

async fn execute_acp_stream_turn(
    service: Arc<AcpClientService>,
    emitter: AcpDaemonEventEmitter,
    params: AcpStreamTurnParams,
) -> AcpTurnOutcome {
    let AcpStreamTurnParams {
        usage_target,
        lease: _turn_lease,
        session_id,
        turn_id,
        client_id,
        prompt,
        workspace_id,
        workspace_path,
        remote_connection_id,
        session_storage_path,
        timeout_seconds,
        had_pending_history_seed,
        user_input,
    } = params;

    let mut current_round_id: Option<String> = None;
    let mut current_round_has_tool_calls = false;
    let mut last_round_text = String::new();
    let mut terminal: Option<(&'static str, Value)> = None;
    let mut cancelled = false;

    let prompt_future = service
        .prompt_agent_stream(
            &client_id,
            prompt,
            workspace_id.clone(),
            workspace_path.clone(),
            remote_connection_id,
            session_id.clone(),
            Some(&turn_id),
            session_storage_path.clone(),
            timeout_seconds,
            |event| {
                match event {
                    AcpClientStreamEvent::ModelRoundStarted {
                        round_id,
                        round_index,
                        disable_explore_grouping,
                    } => {
                        if let Some(previous_round_id) = current_round_id.take() {
                            emit_acp_model_round_completed(
                                &emitter,
                                &session_id,
                                &turn_id,
                                previous_round_id,
                                current_round_has_tool_calls,
                            )?;
                        }
                        current_round_id = Some(round_id.clone());
                        current_round_has_tool_calls = false;
                        last_round_text.clear();
                        emitter.emit(
                            "agentic://model-round-started",
                            json!({
                                "sessionId": session_id,
                                "turnId": turn_id,
                                "roundId": round_id,
                                "roundIndex": round_index,
                                "renderHints": {
                                    "disableExploreGrouping": disable_explore_grouping,
                                },
                                "subagentParentInfo": Value::Null,
                            }),
                        )?;
                    }
                    AcpClientStreamEvent::AgentText(text) => {
                        let round_id = current_round_id.clone().ok_or_else(|| {
                            OpenBitFunError::service(
                                "ACP text arrived before model round start".to_string(),
                            )
                        })?;
                        if last_round_text.len() < 4096 {
                            let remaining = 4096 - last_round_text.len();
                            if text.len() <= remaining {
                                last_round_text.push_str(&text);
                            } else {
                                let mut end = remaining;
                                while end > 0 && !text.is_char_boundary(end) {
                                    end -= 1;
                                }
                                last_round_text.push_str(&text[..end]);
                            }
                        }
                        emitter.emit(
                            "agentic://text-chunk",
                            json!({
                                "sessionId": session_id,
                                "turnId": turn_id,
                                "roundId": round_id,
                                "text": text,
                                "subagentParentInfo": Value::Null,
                            }),
                        )?;
                    }
                    AcpClientStreamEvent::AgentThought(text) => {
                        let round_id = current_round_id.clone().ok_or_else(|| {
                            OpenBitFunError::service(
                                "ACP thought arrived before model round start".to_string(),
                            )
                        })?;
                        emitter.emit(
                            "agentic://text-chunk",
                            json!({
                                "sessionId": session_id,
                                "turnId": turn_id,
                                "roundId": round_id,
                                "text": text,
                                "contentType": "thinking",
                                "isThinkingEnd": false,
                                "subagentParentInfo": Value::Null,
                            }),
                        )?;
                    }
                    AcpClientStreamEvent::ToolEvent(tool_event) => {
                        let round_id = current_round_id.clone().ok_or_else(|| {
                            OpenBitFunError::service(
                                "ACP tool event arrived before model round start".to_string(),
                            )
                        })?;
                        current_round_has_tool_calls = true;
                        emitter.emit(
                            "agentic://tool-event",
                            json!({
                                "sessionId": session_id,
                                "turnId": turn_id,
                                "roundId": round_id,
                                "toolEvent": tool_event,
                                "subagentParentInfo": Value::Null,
                            }),
                        )?;
                    }
                    AcpClientStreamEvent::ContextUsageUpdated(usage) => {
                        emitter.emit(
                            "agentic://acp-context-usage-updated",
                            json!({
                                "sessionId": session_id,
                                "turnId": turn_id,
                                "clientId": client_id,
                                "used": usage.used,
                                "size": usage.size,
                                "cost": usage.cost,
                                "subagentParentInfo": Value::Null,
                            }),
                        )?;
                    }
                    AcpClientStreamEvent::AvailableCommandsUpdated(commands) => {
                        emitter.emit(
                            "agentic://acp-available-commands-updated",
                            json!({
                                "sessionId": session_id,
                                "clientId": client_id,
                                "commands": commands,
                            }),
                        )?;
                    }
                    AcpClientStreamEvent::PlanUpdated(entries) => {
                        emitter.emit(
                            "agentic://acp-plan-updated",
                            json!({
                                "sessionId": session_id,
                                "turnId": turn_id,
                                "clientId": client_id,
                                "entries": entries,
                            }),
                        )?;
                    }
                    AcpClientStreamEvent::ConfigOptionsUpdated(_) => {
                        emitter.emit(
                            "agentic://acp-session-options-changed",
                            json!({
                                "sessionId": session_id,
                                "clientId": client_id,
                            }),
                        )?;
                    }
                    AcpClientStreamEvent::Completed | AcpClientStreamEvent::Cancelled => {
                        if let Some(round_id) = current_round_id.take() {
                            emit_acp_model_round_completed(
                                &emitter,
                                &session_id,
                                &turn_id,
                                round_id,
                                current_round_has_tool_calls,
                            )?;
                        }
                        cancelled = matches!(event, AcpClientStreamEvent::Cancelled);
                        let name = if cancelled {
                            "agentic://dialog-turn-cancelled"
                        } else {
                            "agentic://dialog-turn-completed"
                        };
                        let final_text = (!cancelled && !last_round_text.trim().is_empty())
                            .then(|| last_round_text.trim().to_string());
                        terminal = Some((
                            name,
                            json!({
                                "sessionId": session_id,
                                "turnId": turn_id,
                                "subagentParentInfo": Value::Null,
                                "partialRecoveryReason": Value::Null,
                                "finalText": final_text,
                            }),
                        ));
                    }
                }
                Ok(())
            },
        );
    let (result, report) = openbitfun_acp::client::capture_prompt_usage(prompt_future).await;

    if let (Some(target), Some(report)) = (usage_target, report) {
        if let Some(record) = acp_usage_record(
            report, &client_id, &session_id, &turn_id, workspace_id, result.is_err(),
        ) {
            target.enqueue(
                record, service.clone(), workspace_path, session_storage_path.clone(), emitter.events.clone(),
            );
        }
    }

    if had_pending_history_seed && !service.was_prompt_submitted(&session_id) {
        if let Some(storage_path) = session_storage_path.as_deref() {
            if let Err(error) = service
                .mark_seed_history_context_pending(storage_path, &session_id)
                .await
            {
                log::warn!(
                    "Failed to restore pending ACP history seed flag after unsent turn: session_id={} error={}",
                    session_id,
                    error
                );
            }
        }
    }

    let outcome = match result {
        Ok(()) if cancelled => AcpTurnOutcome::Cancelled,
        Ok(()) => AcpTurnOutcome::Completed(last_round_text.trim().to_string()),
        Err(error) => {
            let error_string = error.to_string();
            let mut detail = error.error_detail();
            let detail = match &error {
                OpenBitFunError::OutcomeUnknown(_) => {
                    detail.recovery_constraint = Some("acp_stop_unconfirmed".into());
                    detail.retryable = Some(false);
                    detail.action_hints = vec!["copy_diagnostics".into()];
                    Some(detail)
                }
                OpenBitFunError::Session(reason) => {
                    detail.provider = Some(format!("acp:{client_id}"));
                    detail.provider_message = Some(reason.clone());
                    Some(detail)
                }
                OpenBitFunError::AIProvider(_) => Some(detail),
                _ => None,
            };
            terminal = Some((
                "agentic://dialog-turn-failed",
                {
                    let mut payload = json!({
                        "sessionId": session_id,
                        "turnId": turn_id,
                        "error": error_string,
                        "errorCategory": detail.as_ref().map(|d| &d.category),
                        "errorDetail": detail,
                        "subagentParentInfo": Value::Null,
                    });
                    if let Some(text) =
                        user_input.as_deref().map(str::trim).filter(|s| !s.is_empty())
                    {
                        payload["userInput"] = json!(text);
                    }
                    payload
                },
            ));
            AcpTurnOutcome::Failed(error_string)
        }
    };

    if let Some((name, mut payload)) = terminal {
        match service
            .finish_dialog_turn(
                &session_id,
                session_storage_path.as_deref(),
                name,
                &mut payload,
            )
            .await
        {
            Ok(()) => {
                emitter.publish(name, payload);
            }
            Err(error) => {
                log::error!("Failed to commit ACP turn {turn_id}: {error}");
                if service.execution_snapshot(&session_id).is_none() {
                    emitter.publish(name, payload);
                }
            }
        }
    }

    outcome
}

// ---------------------------------------------------------------------------
// Antigravity Auth Helper
// ---------------------------------------------------------------------------

async fn ensure_local_workspace_for_antigravity(
    workspace_store: &WorkspaceStore,
) -> Result<(), String> {
    if workspace_store
        .get_active()
        .await
        .is_some_and(|workspace| workspace.workspace_kind == "remote")
    {
        return Err(
            "antigravity.desktop_only: account management requires a local workspace".into(),
        );
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Command Registration
// ---------------------------------------------------------------------------

/// Registers all real `openbitfun-acp` + `AntigravityAuth` JSON-RPC commands on
/// `router`, overriding any earlier stub/reimplemented handlers in `chat_ai` or
/// `infra_ext`.
pub fn register_acp_bridge_commands(
    router: &mut DaemonRouter,
    bridge: Arc<DaemonAcpBridge>,
    workspace_store: Arc<WorkspaceStore>,
) {
    register_antigravity_auth_commands(router, &bridge, &workspace_store);
    register_acp_lifecycle_and_config_commands(router, &bridge, &workspace_store);
    register_acp_session_and_turn_commands(router, &bridge, &workspace_store);
}

fn register_antigravity_auth_commands(
    router: &mut DaemonRouter,
    bridge: &Arc<DaemonAcpBridge>,
    workspace_store: &Arc<WorkspaceStore>,
) {
    // 1. flint_agy_auth_status
    {
        let bridge = Arc::clone(bridge);
        let ws_store = Arc::clone(workspace_store);
        router.register("flint_agy_auth_status", move |params, events| {
            let bridge = Arc::clone(&bridge);
            let ws_store = Arc::clone(&ws_store);
            async move {
                bridge.attach_event_bus(events);
                let req: AgyStatusRequest = parse_optional_req(&params)?;
                ensure_local_workspace_for_antigravity(&ws_store).await?;
                let service = bridge.service().await?;
                let (auth, config) = service.antigravity_auth().await?;
                let snapshot: Snapshot = auth
                    .snapshot(&config, req.gemini_dir.as_deref())
                    .await
                    .map_err(str::to_owned)?;
                to_json(&snapshot)
            }
        });
    }

    // 2. flint_agy_auth_list_accounts
    {
        let bridge = Arc::clone(bridge);
        let ws_store = Arc::clone(workspace_store);
        router.register("flint_agy_auth_list_accounts", move |params, events| {
            let bridge = Arc::clone(&bridge);
            let ws_store = Arc::clone(&ws_store);
            async move {
                bridge.attach_event_bus(events);
                let _req: AgyListRequest = parse_optional_req(&params)?;
                ensure_local_workspace_for_antigravity(&ws_store).await?;
                let service = bridge.service().await?;
                let (auth, config) = service.antigravity_auth().await?;
                let list = auth.list(&config).await.map_err(str::to_owned)?;
                to_json(&list)
            }
        });
    }

    // 3. flint_agy_auth_sign_in
    {
        let bridge = Arc::clone(bridge);
        let ws_store = Arc::clone(workspace_store);
        router.register("flint_agy_auth_sign_in", move |params, events| {
            let bridge = Arc::clone(&bridge);
            let ws_store = Arc::clone(&ws_store);
            async move {
                bridge.attach_event_bus(events);
                let req = parse_sign_in_request(&params)?;
                ensure_local_workspace_for_antigravity(&ws_store).await?;
                let service = bridge.service().await?;
                let (auth, config) = service.antigravity_auth().await?;
                let flow = auth.sign_in(&config, req).await.map_err(str::to_owned)?;
                if flow.is_signed_in() {
                    if let Ok(active_id) = auth.active_account_id(&config).await {
                        auth.invalidate_account_usage_cache(&active_id).await;
                        service.handle_antigravity_account_switched(&active_id).await;
                    }
                }
                to_json(&flow)
            }
        });
    }

    // 4. flint_agy_auth_switch_account
    {
        let bridge = Arc::clone(bridge);
        let ws_store = Arc::clone(workspace_store);
        router.register("flint_agy_auth_switch_account", move |params, events| {
            let bridge = Arc::clone(&bridge);
            let ws_store = Arc::clone(&ws_store);
            async move {
                bridge.attach_event_bus(events);
                let req: AgyAccountRequest = parse_req(&params)?;
                ensure_local_workspace_for_antigravity(&ws_store).await?;
                let service = bridge.service().await?;
                let (auth, config) = service.antigravity_auth().await?;
                let list = auth
                    .switch(&config, &req.account_id)
                    .await
                    .map_err(str::to_owned)?;
                let target_id = list.active_account_id().unwrap_or(req.account_id.as_str());
                service.handle_antigravity_account_switched(target_id).await;
                to_json(&list)
            }
        });
    }

    // 5. flint_agy_auth_remove_account
    {
        let bridge = Arc::clone(bridge);
        let ws_store = Arc::clone(workspace_store);
        router.register("flint_agy_auth_remove_account", move |params, events| {
            let bridge = Arc::clone(&bridge);
            let ws_store = Arc::clone(&ws_store);
            async move {
                bridge.attach_event_bus(events);
                let req: AgyAccountRequest = parse_req(&params)?;
                ensure_local_workspace_for_antigravity(&ws_store).await?;
                let service = bridge.service().await?;
                let (auth, config) = service.antigravity_auth().await?;
                let list = auth
                    .remove(&config, &req.account_id)
                    .await
                    .map_err(str::to_owned)?;
                to_json(&list)
            }
        });
    }

    // 6. flint_agy_auth_set_api_key
    {
        let bridge = Arc::clone(bridge);
        let ws_store = Arc::clone(workspace_store);
        router.register("flint_agy_auth_set_api_key", move |params, events| {
            let bridge = Arc::clone(&bridge);
            let ws_store = Arc::clone(&ws_store);
            async move {
                bridge.attach_event_bus(events);
                let req: AgyApiKeyRequest = parse_req(&params)?;
                ensure_local_workspace_for_antigravity(&ws_store).await?;
                let service = bridge.service().await?;
                let (auth, config) = service.antigravity_auth().await?;
                let list = auth
                    .set_api_key(&config, &req.api_key, req.gemini_dir.as_deref())
                    .await
                    .map_err(str::to_owned)?;
                if let Some(active_id) = list.active_account_id() {
                    auth.invalidate_account_usage_cache(active_id).await;
                    service.handle_antigravity_account_switched(active_id).await;
                }
                to_json(&list)
            }
        });
    }

    // 7. flint_agy_auth_usage
    {
        let bridge = Arc::clone(bridge);
        let ws_store = Arc::clone(workspace_store);
        router.register("flint_agy_auth_usage", move |params, events| {
            let bridge = Arc::clone(&bridge);
            let ws_store = Arc::clone(&ws_store);
            async move {
                bridge.attach_event_bus(events);
                let req: AgyUsageRequest = parse_optional_req(&params)?;
                ensure_local_workspace_for_antigravity(&ws_store).await?;
                let service = bridge.service().await?;
                let (auth, config) = service.antigravity_auth().await?;
                let snapshot = auth
                    .usage(&config, req.account_id.as_deref(), req.force)
                    .await;
                to_json(&snapshot)
            }
        });
    }
}

fn register_acp_lifecycle_and_config_commands(
    router: &mut DaemonRouter,
    bridge: &Arc<DaemonAcpBridge>,
    workspace_store: &Arc<WorkspaceStore>,
) {
    // 8. initialize_acp_clients
    {
        let bridge = Arc::clone(bridge);
        router.register("initialize_acp_clients", move |_params, events| {
            let bridge = Arc::clone(&bridge);
            async move {
                bridge.attach_event_bus(events);
                let service = bridge.service().await?;
                service.initialize_all().await.map_err(|e| e.to_string())?;
                Ok(Value::Null)
            }
        });
    }

    // 9 & 10. get_acp_clients / list_acp_clients
    for cmd_name in ["get_acp_clients", "list_acp_clients"] {
        let bridge = Arc::clone(bridge);
        router.register(cmd_name, move |_params, events| {
            let bridge = Arc::clone(&bridge);
            async move {
                bridge.attach_event_bus(events);
                let service = bridge.service().await?;
                let clients = service.list_clients().await.map_err(|e| e.to_string())?;
                to_json(&clients)
            }
        });
    }

    // 11. get_acp_client_models
    {
        let bridge = Arc::clone(bridge);
        router.register("get_acp_client_models", move |params, events| {
            let bridge = Arc::clone(&bridge);
            async move {
                bridge.attach_event_bus(events);
                let req: AcpClientIdRequest = parse_req(&params)?;
                if req.remote_connection_id.is_some() {
                    return Err(
                        "ACP model discovery is not available for SSH workspaces".to_string()
                    );
                }
                let service = bridge.service().await?;
                let models = service
                    .list_client_models(&req.client_id)
                    .await
                    .map_err(|e| e.to_string())?;
                to_json(&models)
            }
        });
    }

    // 12. probe_acp_client_requirements
    {
        let bridge = Arc::clone(bridge);
        router.register("probe_acp_client_requirements", move |params, events| {
            let bridge = Arc::clone(&bridge);
            async move {
                bridge.attach_event_bus(events);
                let req: ProbeAcpClientRequirementsRequest = parse_optional_req(&params)?;
                let service = bridge.service().await?;
                let probes: Vec<AcpClientRequirementProbe> = service
                    .probe_client_requirements(
                        req.remote_connection_id.as_deref(),
                        req.force_refresh,
                    )
                    .await
                    .map_err(|e| e.to_string())?;
                to_json(&probes)
            }
        });
    }

    // 13. refresh_remote_acp_client_requirements
    {
        let bridge = Arc::clone(bridge);
        router.register(
            "refresh_remote_acp_client_requirements",
            move |params, events| {
                let bridge = Arc::clone(&bridge);
                async move {
                    bridge.attach_event_bus(events);
                    let req: RefreshRemoteRequirementsRequest = parse_req(&params)?;
                    let service = bridge.service().await?;
                    let probes = service
                        .refresh_remote_client_requirements(&req.remote_connection_id)
                        .await
                        .map_err(|e| e.to_string())?;
                    to_json(&probes)
                }
            },
        );
    }

    // 14. predownload_acp_client_adapter
    {
        let bridge = Arc::clone(bridge);
        router.register("predownload_acp_client_adapter", move |params, events| {
            let bridge = Arc::clone(&bridge);
            async move {
                bridge.attach_event_bus(events);
                let req: AcpClientIdRequest = parse_req(&params)?;
                let service = bridge.service().await?;
                service
                    .predownload_client_adapter(&req.client_id)
                    .await
                    .map_err(|e| e.to_string())?;
                Ok(Value::Null)
            }
        });
    }

    // 15. install_acp_client_cli
    {
        let bridge = Arc::clone(bridge);
        router.register("install_acp_client_cli", move |params, events| {
            let bridge = Arc::clone(&bridge);
            async move {
                bridge.attach_event_bus(events);
                let req: AcpClientIdRequest = parse_req(&params)?;
                let service = bridge.service().await?;
                service
                    .install_client_cli(&req.client_id, req.remote_connection_id.as_deref())
                    .await
                    .map_err(|e| e.to_string())?;
                Ok(Value::Null)
            }
        });
    }

    // 15b. check_acp_client_updates
    {
        let bridge = Arc::clone(bridge);
        router.register("check_acp_client_updates", move |params, events| {
            let bridge = Arc::clone(&bridge);
            async move {
                bridge.attach_event_bus(events);
                let req: CheckAcpClientUpdatesRequest = parse_optional_req(&params)?;
                let service = bridge.service().await?;
                let statuses: Vec<AcpClientUpdateStatus> = service
                    .check_client_updates(req.force)
                    .await
                    .map_err(|e| e.to_string())?;
                to_json(&statuses)
            }
        });
    }

    // 15c. update_acp_client
    {
        let bridge = Arc::clone(bridge);
        router.register("update_acp_client", move |params, events| {
            let bridge = Arc::clone(&bridge);
            async move {
                bridge.attach_event_bus(events);
                let req: AcpClientIdRequest = parse_req(&params)?;
                let client_id = validate_local_only_update_request(&req)?;
                let service = bridge.service().await?;
                let status: AcpClientUpdateStatus = service
                    .update_client_cli(client_id)
                    .await
                    .map_err(|e| e.to_string())?;
                to_json(&status)
            }
        });
    }

    // 16 & 17. load_acp_json_config / get_acp_json_config
    for cmd_name in ["load_acp_json_config", "get_acp_json_config"] {
        let bridge = Arc::clone(bridge);
        router.register(cmd_name, move |_params, events| {
            let bridge = Arc::clone(&bridge);
            async move {
                bridge.attach_event_bus(events);
                let service = bridge.service().await?;
                let config_json = service.load_json_config().await.map_err(|e| e.to_string())?;
                Ok(Value::String(config_json))
            }
        });
    }

    // 18. save_acp_json_config
    {
        let bridge = Arc::clone(bridge);
        router.register("save_acp_json_config", move |params, events| {
            let bridge = Arc::clone(&bridge);
            async move {
                bridge.attach_event_bus(events);
                let req = unwrap_request(&params);
                let json_config = req
                    .get("jsonConfig")
                    .or_else(|| req.get("json_config"))
                    .or_else(|| params.get("jsonConfig"))
                    .or_else(|| params.get("json_config"))
                    .and_then(Value::as_str)
                    .or_else(|| params.as_str())
                    .ok_or_else(|| "Missing 'jsonConfig' string parameter".to_string())?;
                let service = bridge.service().await?;
                service
                    .save_json_config(json_config)
                    .await
                    .map_err(|e| e.to_string())?;
                Ok(Value::Null)
            }
        });
    }

    // 19. start_acp_client
    {
        let bridge = Arc::clone(bridge);
        let ws_store = Arc::clone(workspace_store);
        router.register("start_acp_client", move |params, events| {
            let bridge = Arc::clone(&bridge);
            let ws_store = Arc::clone(&ws_store);
            async move {
                bridge.attach_event_bus(events);
                let req: StartAcpClientRequest = parse_req(&params)?;
                let service = bridge.service().await?;
                let session_id = req
                    .session_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
                    .unwrap_or_else(|| format!("acp-manual-{}", uuid::Uuid::new_v4().simple()));
                let scope = resolve_optional_acp_session_scope(
                    &bridge.roots,
                    &ws_store,
                    &service,
                    &session_id,
                    req.workspace_id.as_deref(),
                    req.workspace_path.as_deref(),
                    req.remote_connection_id.as_deref(),
                    req.remote_ssh_host.as_deref(),
                )
                .await?;
                let (workspace_path, remote_connection_id, overrides) = match scope {
                    Some(scope) => {
                        let overrides = scope.launch_overrides();
                        (Some(scope.workspace_path), scope.remote_connection_id, overrides)
                    }
                    None => (req.workspace_path, req.remote_connection_id, None),
                };
                service
                    .start_client_for_session_with_overrides(
                        &req.client_id,
                        &session_id,
                        workspace_path.as_deref(),
                        remote_connection_id.as_deref(),
                        overrides,
                    )
                    .await
                    .map_err(|e| e.to_string())?;
                Ok(Value::Null)
            }
        });
    }

    // 20. stop_acp_client
    {
        let bridge = Arc::clone(bridge);
        router.register("stop_acp_client", move |params, events| {
            let bridge = Arc::clone(&bridge);
            async move {
                bridge.attach_event_bus(events);
                let req: AcpClientIdRequest = parse_req(&params)?;
                let service = bridge.service().await?;
                service
                    .stop_client(&req.client_id)
                    .await
                    .map_err(|e| e.to_string())?;
                Ok(Value::Null)
            }
        });
    }

    // 21. set_acp_client_subagent_config
    {
        let bridge = Arc::clone(bridge);
        router.register("set_acp_client_subagent_config", move |params, events| {
            let bridge = Arc::clone(&bridge);
            async move {
                bridge.attach_event_bus(events);
                let req: SetAcpClientSubagentConfigRequest = parse_req(&params)?;
                let service = bridge.service().await?;
                let raw_json = service.load_json_config().await.map_err(|e| e.to_string())?;
                let mut config: Value = serde_json::from_str(&raw_json)
                    .map_err(|e| format!("Invalid ACP client configuration JSON: {e}"))?;
                let clients = config
                    .get_mut("acpClients")
                    .and_then(Value::as_object_mut)
                    .ok_or_else(|| "ACP client configuration has no client registry".to_string())?;
                let client_entry = clients
                    .get_mut(&req.client_id)
                    .and_then(Value::as_object_mut)
                    .ok_or_else(|| format!("ACP client '{}' is not configured", req.client_id))?;

                let mut subagent = Map::new();
                subagent.insert("enabled".to_string(), Value::Bool(req.enabled));
                if let Some(description) = req
                    .description
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    subagent.insert(
                        "description".to_string(),
                        Value::String(description.to_string()),
                    );
                }
                if let Some(best_for) = req
                    .best_for
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    subagent.insert("bestFor".to_string(), Value::String(best_for.to_string()));
                }
                client_entry.insert("subagent".to_string(), Value::Object(subagent));

                let updated_json = serde_json::to_string_pretty(&config)
                    .map_err(|e| format!("Failed to serialize ACP config: {e}"))?;
                service
                    .save_json_config(&updated_json)
                    .await
                    .map_err(|e| e.to_string())?;
                Ok(Value::Null)
            }
        });
    }
}

fn register_acp_session_and_turn_commands(
    router: &mut DaemonRouter,
    bridge: &Arc<DaemonAcpBridge>,
    workspace_store: &Arc<WorkspaceStore>,
) {
    // 22. create_acp_flow_session
    {
        let bridge = Arc::clone(bridge);
        let ws_store = Arc::clone(workspace_store);
        router.register("create_acp_flow_session", move |params, events| {
            let bridge = Arc::clone(&bridge);
            let ws_store = Arc::clone(&ws_store);
            async move {
                bridge.attach_event_bus(events.clone());
                let req: CreateAcpFlowSessionRequest = parse_req(&params)?;
                let service = bridge.service().await?;
                let scope = resolve_acp_workspace_scope(
                    &bridge.roots,
                    &ws_store,
                    req.workspace_id.as_deref(),
                    Some(&req.workspace_path),
                    req.remote_connection_id.as_deref(),
                    req.remote_ssh_host.as_deref(),
                )
                .await?;
                let launch_overrides = scope.launch_overrides();
                let reserved_session_id = req
                    .session_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|id| !id.is_empty());
                if let Some(sid) = reserved_session_id {
                    crate::sessions::validate_session_id(sid)?;
                }
                let response: CreateAcpFlowSessionRecordResponse = service
                    .create_bound_flow_session_record(
                        &scope.session_storage_path,
                        &scope.workspace_id,
                        &scope.workspace_path,
                        &req.client_id,
                        reserved_session_id,
                        req.session_name,
                        launch_overrides.clone(),
                        AcpFlowSessionBinding::default(),
                    )
                    .await
                    .map_err(|e| e.to_string())?;

                if let Err(error) = service
                    .start_client_for_session_with_overrides(
                        &req.client_id,
                        &response.session_id,
                        Some(&scope.workspace_path),
                        scope.remote_connection_id.as_deref(),
                        launch_overrides,
                    )
                    .await
                {
                    if let Err(cleanup_error) = service
                        .delete_flow_session_record(
                            &scope.session_storage_path,
                            &response.session_id,
                        )
                        .await
                    {
                        log::warn!(
                            "Failed to delete ACP session record after client start failure: session_id={}, error={}",
                            response.session_id,
                            cleanup_error
                        );
                    }
                    return Err(error.to_string());
                }

                events.emit(
                    "agentic://session-created",
                    json!({
                        "sessionId": response.session_id,
                        "sessionName": response.session_name,
                        "agentType": response.agent_type,
                        "workspaceId": scope.workspace_id,
                        "workspacePath": scope.workspace_path,
                        "projectWorkspaceId": Value::Null,
                        "projectWorkspacePath": Value::Null,
                        "executionTarget": Value::Null,
                        "remoteConnectionId": scope.remote_connection_id,
                        "remoteSshHost": scope.remote_ssh_host,
                    }),
                );

                to_json(&response)
            }
        });
    }

    // 23. start_acp_dialog_turn
    {
        let bridge = Arc::clone(bridge);
        let ws_store = Arc::clone(workspace_store);
        router.register("start_acp_dialog_turn", move |params, events| {
            let bridge = Arc::clone(&bridge);
            let ws_store = Arc::clone(&ws_store);
            async move {
                bridge.attach_event_bus(events.clone());
                let req: StartAcpDialogTurnRequest = parse_req(&params)?;
                let mut image_contexts =
                    resolve_missing_image_payloads(req.image_contexts.unwrap_or_default())?;
                let service = bridge.service().await?;

                let session_id = req.session_id.clone();
                let turn_id = req.turn_id.clone();
                let user_input = req.user_input.clone();
                let original_user_input = req.original_user_input.clone().unwrap_or_else(|| req.user_input.clone());
                let persona = match req.assistant_id.as_deref() {
                    Some(id) => Some(ws_store.find_assistant_workspace(id).await
                        .ok_or_else(|| format!("Unknown assistant workspace: {id}"))?),
                    None => None,
                };
                let scope = resolve_acp_turn_scope(
                    &bridge.roots, &ws_store, &service, &session_id,
                    req.workspace_id.as_deref(), req.workspace_path.as_deref(),
                    req.remote_connection_id.as_deref(), req.remote_ssh_host.as_deref(),
                    persona.as_ref().map(|workspace| TurnPersona { workspace, delegated_cwd: None }),
                ).await?;

                inline_acp_images(
                    &mut image_contexts,
                    scope
                        .as_ref()
                        .map(|s| s.owning_workspace_path.as_path()),
                )
                .await?;

                if let Some(scope) = scope.as_ref() {
                    if let Some(overrides) = scope.launch_overrides() {
                        service.register_session_launch_overrides_default(&session_id, overrides);
                    }
                    bridge.hydrate_permission(&session_id, scope, &service).await?;
                }

                let _ = service
                    .prepare_antigravity_account_switch_if_needed(
                        &req.client_id,
                        &session_id,
                        scope
                            .as_ref()
                            .and_then(|s| s.remote_connection_id.as_deref()),
                        scope.as_ref().map(|s| s.session_storage_path.as_path()),
                    )
                    .await
                    .map_err(|error| error.to_string())?;

                let is_first_turn = match scope.as_ref() {
                    Some(scope) => {
                        !service
                            .session_has_prior_turns(&scope.session_storage_path, &session_id)
                            .await
                    }
                    None => false,
                };
                let pending_history_seed = match scope.as_ref() {
                    Some(scope) => service
                        .build_pending_history_seed_context(
                            &scope.session_storage_path,
                            &session_id,
                        )
                        .await
                        .unwrap_or_else(|error| {
                            log::warn!(
                                "Failed to build pending ACP history seed context: session_id={} error={}",
                                session_id,
                                error
                            );
                            None
                        }),
                    None => None,
                };
                let had_pending_history_seed = pending_history_seed.is_some();

                let mut prompt =
                    build_acp_dialog_prompt(&req.user_input, req.attachments, &image_contexts)?;
                let (workspace_id, workspace_path, remote_connection_id, session_storage_path) =
                    match scope.as_ref() {
                        Some(scope) => (
                            Some(scope.workspace_id.clone()),
                            Some(scope.workspace_path.clone()),
                            scope.remote_connection_id.clone(),
                            Some(scope.session_storage_path.clone()),
                        ),
                        None => (None, None, None, None),
                    };

                let user_metadata = attach_acp_prompt_image_metadata(
                    req.user_message_metadata,
                    &prompt,
                    &image_contexts,
                    &turn_id,
                    &original_user_input,
                );

                let policy = bridge.session_policy(&session_id);
                let gate = policy.config_gate.lock().await;
                let Some(start_payload) = service
                    .admit_dialog_turn(
                        &session_id,
                        &turn_id,
                        &req.client_id,
                        &user_input,
                        &original_user_input,
                        user_metadata,
                        session_storage_path.as_deref(),
                    )
                    .await?
                else {
                    return Ok(Value::Null);
                };
                let lease = DaemonAcpBridge::lease(&policy, &service, &session_id, AcpTurnRoute {
                    id: turn_id.to_owned(), client: req.client_id.to_owned(), workspace: workspace_path.clone(),
                    ceiling: None, fallback: Mode::Ask,
                });
                drop(gate);

                if pending_history_seed.is_some() {
                    if let Some(storage_path) = session_storage_path.as_deref() {
                        if let Err(error) = service
                            .clear_seed_history_context_pending(storage_path, &session_id)
                            .await
                        {
                            log::warn!(
                                "Failed to clear pending ACP history seed flag: session_id={} error={}",
                                session_id,
                                error
                            );
                        }
                    }
                }

                let emitter = AcpDaemonEventEmitter::new(events, Arc::clone(&service));
                emitter.publish("agentic://dialog-turn-started", start_payload);

                let usage_target = bridge.usage_target(scope.as_ref(), false, &session_id);
                let client_id = req.client_id;
                let timeout_seconds = req.timeout_seconds;
                tokio::spawn(async move {
                    if is_first_turn || pending_history_seed.is_some() {
                        let mut prefix_blocks = Vec::new();
                        if let Some(scope) = scope.as_ref() {
                            if let Some(context_block) = build_acp_first_turn_context(
                                scope,
                                &session_id,
                                &user_input,
                                false,
                            )
                            .await
                            {
                                prefix_blocks.push(context_block);
                            }
                        }
                        if let Some(history_seed) = pending_history_seed.as_ref() {
                            prefix_blocks.push(history_seed.clone());
                        }
                        if !prefix_blocks.is_empty() {
                            prompt.insert(0, ContentBlock::from(prefix_blocks.join("\n\n")));
                        }
                    }

                    let _ = execute_acp_stream_turn(
                        service,
                        emitter,
                        AcpStreamTurnParams {
                            usage_target,
                            lease,
                            session_id,
                            turn_id,
                            client_id,
                            prompt,
                            workspace_id,
                            workspace_path,
                            remote_connection_id,
                            session_storage_path,
                            timeout_seconds,
                            had_pending_history_seed,
                            user_input: Some(user_input.clone()),
                        },
                    )
                    .await;
                });

                Ok(Value::Null)
            }
        });
    }

    // 24. cancel_acp_dialog_turn
    {
        let bridge = Arc::clone(bridge);
        let ws_store = Arc::clone(workspace_store);
        router.register("cancel_acp_dialog_turn", move |params, events| {
            let bridge = Arc::clone(&bridge);
            let ws_store = Arc::clone(&ws_store);
            async move {
                bridge.attach_event_bus(events);
                let req: CancelAcpDialogTurnRequest = parse_req(&params)?;
                let service = bridge.service().await?;
                let scope = resolve_optional_acp_session_scope(
                    &bridge.roots,
                    &ws_store,
                    &service,
                    &req.session_id,
                    req.workspace_id.as_deref(),
                    req.workspace_path.as_deref(),
                    req.remote_connection_id.as_deref(),
                    req.remote_ssh_host.as_deref(),
                )
                .await?;
                service
                    .cancel_agent_session(
                        &req.client_id,
                        scope.map(|s| s.workspace_path),
                        req.session_id,
                        req.turn_id.as_deref(),
                    )
                    .await
                    .map_err(|e| e.to_string())?;
                Ok(Value::Null)
            }
        });
    }

    // 25. steer_acp_dialog_turn
    {
        let bridge = Arc::clone(bridge);
        let ws_store = Arc::clone(workspace_store);
        router.register("steer_acp_dialog_turn", move |params, events| {
            let bridge = Arc::clone(&bridge);
            let ws_store = Arc::clone(&ws_store);
            async move {
                bridge.attach_event_bus(events);
                let req: SteerAcpDialogTurnRequest = parse_req(&params)?;
                let mut image_contexts =
                    resolve_missing_image_payloads(req.image_contexts.unwrap_or_default())?;
                let service = bridge.service().await?;
                let scope = resolve_optional_acp_session_scope(
                    &bridge.roots,
                    &ws_store,
                    &service,
                    &req.session_id,
                    req.workspace_id.as_deref(),
                    req.workspace_path.as_deref(),
                    req.remote_connection_id.as_deref(),
                    req.remote_ssh_host.as_deref(),
                )
                .await?;
                inline_acp_images(
                    &mut image_contexts,
                    scope.as_ref().map(|s| s.owning_workspace_path.as_path()),
                )
                .await?;
                let prompt = build_acp_dialog_prompt(&req.text, Vec::new(), &image_contexts)?;
                let workspace_dir = scope
                    .map(|s| PathBuf::from(s.workspace_path))
                    .or_else(|| req.workspace_path.map(PathBuf::from))
                    .or_else(|| std::env::current_dir().ok())
                    .ok_or_else(|| "Workspace path is required to steer ACP session".to_string())?;
                let steered = service
                    .steer_agent_session_prompt(
                        &req.client_id,
                        &req.session_id,
                        &workspace_dir,
                        prompt,
                    )
                    .await
                    .map_err(|e| e.to_string())?;
                Ok(Value::Bool(steered))
            }
        });
    }

    // 26. get_acp_session_options
    {
        let bridge = Arc::clone(bridge);
        let ws_store = Arc::clone(workspace_store);
        router.register("get_acp_session_options", move |params, events| {
            let bridge = Arc::clone(&bridge);
            let ws_store = Arc::clone(&ws_store);
            async move {
                bridge.attach_event_bus(events);
                let req: GetAcpSessionOptionsRequest = parse_req(&params)?;
                let service = bridge.service().await?;
                let scope = resolve_optional_acp_session_scope(
                    &bridge.roots,
                    &ws_store,
                    &service,
                    &req.session_id,
                    req.workspace_id.as_deref(),
                    req.workspace_path.as_deref(),
                    req.remote_connection_id.as_deref(),
                    req.remote_ssh_host.as_deref(),
                )
                .await?;
                let (workspace_path, remote_connection_id, session_storage_path) = match scope {
                    Some(scope) => {
                        if let Some(overrides) = scope.launch_overrides() {
                            service
                                .register_session_launch_overrides_default(&req.session_id, overrides);
                        }
                        (
                            Some(scope.workspace_path),
                            scope.remote_connection_id,
                            Some(scope.session_storage_path),
                        )
                    }
                    None => (None, None, None),
                };
                let options: AcpSessionOptions = if req.observe_only {
                    service
                        .observe_session_options(
                            &req.client_id,
                            &req.session_id,
                            workspace_path.as_deref(),
                            session_storage_path.as_deref(),
                        )
                        .await
                        .map_err(|e| e.to_string())?
                } else {
                    service
                        .get_session_options(
                            &req.client_id,
                            workspace_path,
                            remote_connection_id,
                            session_storage_path,
                            req.session_id,
                        )
                        .await
                        .map_err(|e| e.to_string())?
                };
                to_json(&options)
            }
        });
    }

    // 27 & 28. get_acp_session_commands / get_acp_available_commands
    for cmd_name in ["get_acp_session_commands", "get_acp_available_commands"] {
        let bridge = Arc::clone(bridge);
        let ws_store = Arc::clone(workspace_store);
        router.register(cmd_name, move |params, events| {
            let bridge = Arc::clone(&bridge);
            let ws_store = Arc::clone(&ws_store);
            async move {
                bridge.attach_event_bus(events);
                let req: GetAcpSessionOptionsRequest = parse_req(&params)?;
                let service = bridge.service().await?;
                let scope = resolve_optional_acp_session_scope(
                    &bridge.roots,
                    &ws_store,
                    &service,
                    &req.session_id,
                    req.workspace_id.as_deref(),
                    req.workspace_path.as_deref(),
                    req.remote_connection_id.as_deref(),
                    req.remote_ssh_host.as_deref(),
                )
                .await?;
                let (workspace_path, remote_connection_id, session_storage_path) = match scope {
                    Some(scope) => {
                        if let Some(overrides) = scope.launch_overrides() {
                            service.register_session_launch_overrides_default(
                                &req.session_id,
                                overrides,
                            );
                        }
                        (
                            Some(scope.workspace_path),
                            scope.remote_connection_id,
                            Some(scope.session_storage_path),
                        )
                    }
                    None => (None, None, None),
                };
                let commands: Vec<AcpAvailableCommand> = if req.observe_only {
                    service
                        .observe_session_options(
                            &req.client_id,
                            &req.session_id,
                            workspace_path.as_deref(),
                            session_storage_path.as_deref(),
                        )
                        .await
                        .map(|options| options.available_commands.unwrap_or_default())
                        .map_err(|e| e.to_string())?
                } else {
                    service
                        .get_session_commands(
                            &req.client_id,
                            workspace_path,
                            remote_connection_id,
                            session_storage_path,
                            req.session_id,
                        )
                        .await
                        .map_err(|e| e.to_string())?
                };
                to_json(&commands)
            }
        });
    }

    // 29. set_acp_session_model
    {
        let bridge = Arc::clone(bridge);
        let ws_store = Arc::clone(workspace_store);
        router.register("set_acp_session_model", move |params, events| {
            let bridge = Arc::clone(&bridge);
            let ws_store = Arc::clone(&ws_store);
            async move {
                bridge.attach_event_bus(events);
                let req: DaemonSetAcpSessionModelRequest = parse_req(&params)?;
                let service = bridge.service().await?;
                let scope = resolve_optional_acp_session_scope(
                    &bridge.roots,
                    &ws_store,
                    &service,
                    &req.session_id,
                    req.workspace_id.as_deref(),
                    req.workspace_path.as_deref(),
                    req.remote_connection_id.as_deref(),
                    req.remote_ssh_host.as_deref(),
                )
                .await?;
                let mut acp_req = SetAcpSessionModelRequest {
                    client_id: req.client_id,
                    session_id: req.session_id,
                    workspace_id: req.workspace_id,
                    workspace_path: req.workspace_path,
                    remote_connection_id: req.remote_connection_id,
                    remote_ssh_host: req.remote_ssh_host,
                    model_id: req.model_id,
                    expected_model_id: req.expected_model_id,
                };
                let session_storage_path = scope.map(|scope| {
                    acp_req.workspace_path = Some(scope.workspace_path);
                    acp_req.remote_connection_id = scope.remote_connection_id;
                    scope.session_storage_path
                });
                let options = service
                    .set_session_model(acp_req, session_storage_path)
                    .await
                    .map_err(|e| e.to_string())?;
                to_json(&options)
            }
        });
    }

    // 30. set_acp_session_config_option
    {
        let bridge = Arc::clone(bridge);
        let ws_store = Arc::clone(workspace_store);
        router.register("set_acp_session_config_option", move |params, events| {
            let bridge = Arc::clone(&bridge);
            let ws_store = Arc::clone(&ws_store);
            async move {
                bridge.attach_event_bus(events);
                let req: DaemonSetAcpSessionConfigOptionRequest = parse_req(&params)?;
                let policy = bridge.session_policy(&req.session_id);
                let _gate = policy.config_gate.lock().await;
                if policy
                    .state
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .turn
                    .as_ref()
                    .is_some_and(|t| t.ceiling.is_some())
                {
                    return Err(
                        "Cannot change ACP configuration during a mandate-bound turn".into(),
                    );
                }
                let service = bridge.service().await?;
                let scope = resolve_optional_acp_session_scope(
                    &bridge.roots,
                    &ws_store,
                    &service,
                    &req.session_id,
                    req.workspace_id.as_deref(),
                    req.workspace_path.as_deref(),
                    req.remote_connection_id.as_deref(),
                    req.remote_ssh_host.as_deref(),
                )
                .await?;
                let mut acp_req = SetAcpSessionConfigOptionRequest {
                    client_id: req.client_id,
                    session_id: req.session_id,
                    workspace_id: req.workspace_id,
                    workspace_path: req.workspace_path,
                    remote_connection_id: req.remote_connection_id,
                    remote_ssh_host: req.remote_ssh_host,
                    expected_model_id: req.expected_model_id,
                    config_id: req.config_id,
                    value: req.value,
                };
                let session_storage_path = scope.map(|scope| {
                    acp_req.workspace_path = Some(scope.workspace_path);
                    acp_req.remote_connection_id = scope.remote_connection_id;
                    scope.session_storage_path
                });
                let options = service
                    .set_session_config_option(acp_req, session_storage_path)
                    .await
                    .map_err(|e| e.to_string())?;
                to_json(&options)
            }
        });
    }

    // 31. submit_acp_permission_response
    {
        let bridge = Arc::clone(bridge);
        router.register("submit_acp_permission_response", move |params, events| {
            let bridge = Arc::clone(&bridge);
            async move {
                bridge.attach_event_bus(events);
                let req: DaemonSubmitAcpPermissionResponseRequest = parse_req(&params)?;
                let service = bridge.service().await?;
                let resp: AcpClientPermissionResponse = service
                    .submit_permission_response(SubmitAcpPermissionResponseRequest {
                        permission_id: req.permission_id,
                        approve: req.approve,
                        option_id: req.option_id,
                    })
                    .await
                    .map_err(|e| e.to_string())?;
                to_json(&resp)
            }
        });
    }

    // 32. delete_acp_flow_session
    {
        let bridge = Arc::clone(bridge);
        let ws_store = Arc::clone(workspace_store);
        router.register("delete_acp_flow_session", move |params, events| {
            let bridge = Arc::clone(&bridge);
            let ws_store = Arc::clone(&ws_store);
            async move {
                bridge.attach_event_bus(events);
                let req: DeleteAcpFlowSessionRequest = parse_req(&params)?;
                let service = bridge.service().await?;
                bridge.release_session(&req.session_id).await;
                if let Some(scope) = resolve_optional_acp_session_scope(
                    &bridge.roots,
                    &ws_store,
                    &service,
                    &req.session_id,
                    req.workspace_id.as_deref(),
                    req.workspace_path.as_deref(),
                    req.remote_connection_id.as_deref(),
                    req.remote_ssh_host.as_deref(),
                )
                .await?
                {
                    service
                        .delete_flow_session_record(&scope.session_storage_path, &req.session_id)
                        .await
                        .map_err(|e| e.to_string())?;
                }
                Ok(Value::Null)
            }
        });
    }
}

#[cfg(test)]
mod turn_permissions_tests {
    use super::*;

    fn route(id: &str, ceiling: Option<Mode>) -> AcpTurnRoute {
        AcpTurnRoute {
            id: id.into(),
            client: "test".into(),
            workspace: None,
            ceiling,
            fallback: Mode::Ask,
        }
    }

    #[tokio::test]
    async fn memory2_acp_first_turn_reads_the_catalog_persona_across_project_and_worker_cwds() {
        use flint_memory2::{MarkdownStore, MemoryRememberRequest, MemoryScope};
        let base = std::env::temp_dir().join(format!("flint-memory-acp-{}", uuid::Uuid::new_v4()));
        let roots = FlintStorageRoots::from_test_root(base.clone());
        let store = WorkspaceStore::with_roots(roots.clone());
        let ws = store
            .create_assistant_workspace(Some("Fixture persona"), None, None)
            .await
            .unwrap();
        let project = base.join("project");
        std::fs::create_dir_all(&project).unwrap();
        let project = store.open_path(project.to_str().unwrap()).await.unwrap();
        const FACT: &str =
            "The fixture assistant uses labeled examples when documenting a decision.";
        MarkdownStore::new(roots.global_memory_roots().with_assistant(&ws.root_path))
            .remember(&MemoryRememberRequest {
                scope: Some(MemoryScope::Assistant),
                text: FACT.into(),
                ..Default::default()
            })
            .unwrap();

        let selected = store.find_assistant_workspace(&ws.id).await.unwrap();
        // A connection hint cannot turn a local catalog row into a remote view,
        // even without an explicit persona selector.
        assert!(resolve_turn_workspace(
            &roots,
            &store,
            Some(&ws.id),
            None,
            None,
            Some("ssh-fixture"),
            None,
        )
        .await
        .is_err());
        assert!(resolve_turn_workspace(
            &roots,
            &store,
            None,
            None,
            Some("ssh-fixture"),
            None,
            Some(TurnPersona {
                workspace: &selected,
                delegated_cwd: None
            })
        )
        .await
        .is_err());
        for (owner, hint, delegated_cwd, worker) in [
            (None, None, None, false),
            (
                Some(ws.id.as_str()),
                Some(project.root_path.as_str()),
                Some(project.root_path.as_str()),
                false,
            ),
            (
                Some(project.id.as_str()),
                Some(project.root_path.as_str()),
                Some(project.root_path.as_str()),
                true,
            ),
        ] {
            let scope = resolve_turn_workspace(
                &roots,
                &store,
                owner,
                hint,
                None,
                None,
                Some(TurnPersona {
                    workspace: &selected,
                    delegated_cwd,
                }),
            )
            .await
            .unwrap()
            .unwrap();
            let view = scope.memory_roots("fixture-turn").unwrap();
            assert_eq!(
                view.assistant_root.as_deref(),
                Some(Path::new(&ws.root_path))
            );
            assert_eq!(view.project_workspace.as_deref(), hint.map(Path::new));
            let context =
                build_acp_first_turn_context(&scope, "fixture-turn", "documentation", worker)
                    .await
                    .unwrap();
            assert!(context.contains(FACT));
        }
        assert!(!roots
            .personal_assistant_dir()
            .join(format!("workspace-{}", ws.id))
            .exists());
        let _ = std::fs::remove_dir_all(base);
    }

    #[tokio::test]
    async fn reused_policy_survives_a_failed_delegation_without_a_disk_write() {
        let root = std::env::temp_dir().join(format!("acp-policy-{}", uuid::Uuid::new_v4()));
        let roots = FlintStorageRoots::from_test_root(root.clone());
        let ws: WorkspaceInfoDto = serde_json::from_value(json!({
            "id":"owner", "name":"owner", "rootPath":root.join("workspace"), "workspaceType":"assistant",
            "workspaceKind":"assistant", "openedAt":"2026-01-01T00:00:00Z","lastAccessed":"2026-01-01T00:00:00Z"
        })).unwrap();
        let scope = AcpWorkspaceScope::from_workspace(&roots, ws, None, None, None);
        let path = roots.local_workspace_sessions_dir(&scope.owning_workspace_path).join("sid").join("state.json");
        assert_eq!(read_persisted_acp_permission_mode(&roots, &scope, "sid").await.unwrap(), None);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let bytes = br#"{"config":{"permission_mode":"full_access"},"other":"untouched"}"#;
        std::fs::write(&path, bytes).unwrap();
        let bridge = DaemonAcpBridge::with_roots(roots.clone());
        bridge.set_session_permission_mode("sid", read_persisted_acp_permission_mode(&roots, &scope, "sid").await.unwrap());
        let policy = bridge.session_policy("sid");
        let failed = || -> Result<(), &'static str> {
            let _lease = policy.admit(route("reused", Some(Mode::ReadOnly)), Arc::new(|_| {}));
            bridge.set_user_turn_mode("sid", "reused", Some(Mode::AllowOnce));
            assert_eq!(policy.state.lock().unwrap().effective(), Some(Mode::ReadOnly));
            assert_eq!(bridge.cached_session_permission_mode("sid"), Some(Mode::AllowOnce));
            Err("provider disconnected")
        };
        assert!(failed().is_err());
        assert_eq!(policy.state.lock().unwrap().effective(), Some(Mode::AllowOnce));
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        std::fs::write(&path, "{broken").unwrap();
        assert!(read_persisted_acp_permission_mode(&roots, &scope, "sid").await.is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn mandate_ceiling_is_admission_scoped_and_cleanup_is_generation_safe() {
        let policy = Arc::new(AcpSessionPolicy::default());
        let current = Arc::new(std::sync::Mutex::new(None));
        let mode = current.clone();
        let publish: PublishMode = Arc::new(move |value| *mode.lock().unwrap() = value);
        // Cold/new, and a stricter pre-existing ask/reject policy, never become AllowOnce.
        let cold = policy.admit(route("new", Some(Mode::ReadOnly)), publish.clone());
        assert_eq!(*current.lock().unwrap(), Some(Mode::RejectOnce));
        drop(cold);
        assert_eq!(*current.lock().unwrap(), None);
        policy.state.lock().unwrap().session = Some(Mode::RejectOnce);
        publish(Some(Mode::RejectOnce));
        let a = policy.admit(route("a", Some(Mode::ReadOnly)), publish.clone());
        assert_eq!(*current.lock().unwrap(), Some(Mode::RejectOnce));
        policy.state.lock().unwrap().session = Some(Mode::AllowOnce);
        let b = policy.admit(route("b", Some(Mode::ReadOnly)), publish.clone());
        assert_eq!(*current.lock().unwrap(), Some(Mode::ReadOnly));
        drop(a);
        assert_eq!(*current.lock().unwrap(), Some(Mode::ReadOnly));
        // Dropping the task (timeout/abort) releases only its own overlay.
        let task = tokio::spawn(async move {
            let _lease = b;
            std::future::pending::<()>().await;
        });
        task.abort();
        let _ = task.await;
        assert_eq!(*current.lock().unwrap(), Some(Mode::AllowOnce));
        policy.state.lock().unwrap().session = Some(Mode::ReadOnly);
        publish(Some(Mode::ReadOnly));
        let _c = policy.admit(route("c", Some(Mode::AllowOnce)), publish);
        assert_eq!(*current.lock().unwrap(), Some(Mode::ReadOnly));
    }

    #[tokio::test]
    async fn release_session_and_idle_pruning_bound_acp_permission_policies() {
        let root = std::env::temp_dir().join(format!(
            "flint-acp-policy-cap-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let bridge = DaemonAcpBridge::with_roots(FlintStorageRoots::from_test_root(root.clone()));

        bridge.set_session_permission_mode("sess-a", Some(Mode::ReadOnly));
        assert_eq!(
            bridge.cached_session_permission_mode("sess-a"),
            Some(Mode::ReadOnly)
        );
        bridge.release_session("sess-a").await;
        assert_eq!(bridge.cached_session_permission_mode("sess-a"), None);

        // Keep one session actively leased while populating past MAX_IDLE_SESSION_POLICIES.
        bridge.set_session_permission_mode("active-session", Some(Mode::AllowOnce));
        let active_policy = bridge.session_policy("active-session");
        let _lease = active_policy.admit(route("turn-1", Some(Mode::ReadOnly)), Arc::new(|_| {}));

        for idx in 0..(DaemonAcpBridge::MAX_IDLE_SESSION_POLICIES + 24) {
            bridge.set_session_permission_mode(&format!("idle-{idx}"), Some(Mode::Ask));
        }

        assert!(
            bridge.session_permission_modes.len() <= DaemonAcpBridge::MAX_IDLE_SESSION_POLICIES,
            "idle policy cache should stay bounded (len={})",
            bridge.session_permission_modes.len()
        );
        assert_eq!(
            bridge.session_permission_modes.contains_key("active-session"),
            true,
            "actively leased session policy must never be pruned"
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn attach_acp_prompt_image_metadata_populates_queued_and_direct_turns() {
        let prompt = vec![
            ContentBlock::from("describe"),
            ContentBlock::Image(ImageContent::new("AAAA", "image/png")),
        ];
        let contexts = vec![ImageContextData {
            id: "acp-img-1".to_string(),
            image_path: Some("C:/tmp/shot.png".to_string()),
            data_url: Some("data:image/png;base64,AAAA".to_string()),
            mime_type: "image/png".to_string(),
            metadata: Some(json!({ "name": "shot.png" })),
        }];
        let meta = attach_acp_prompt_image_metadata(
            Some(json!({ "origin": "user" })),
            &prompt,
            &contexts,
            "turn-q1",
            "describe",
        )
        .expect("metadata object");
        assert_eq!(meta["origin"], "user");
        assert_eq!(meta["original_text"], "describe");
        let images = meta["images"].as_array().expect("images array");
        assert_eq!(images.len(), 1);
        assert_eq!(images[0]["id"], "acp-img-1");
        assert_eq!(images[0]["name"], "shot.png");
        assert_eq!(images[0]["mime_type"], "image/png");
        assert_eq!(images[0]["image_path"], "C:/tmp/shot.png");
        assert_eq!(images[0]["data_url"], "data:image/png;base64,AAAA");
    }
}

#[cfg(test)]
mod assembled_usage_tests;
#[cfg(test)]
mod chief_delivery_tests;

#[cfg(test)]
mod token_usage_tests {
    use super::*;

    #[tokio::test]
    async fn token_usage_bridge_replayed_terminal_is_durable_once() {
        let root = std::env::temp_dir().join(format!("flint-acp-usage-{}", uuid::Uuid::new_v4()));
        let store = Arc::new(AiToolsStore::new(
            root.clone(),
            Arc::new(crate::config::ConfigStore::new(root.join("config.json"))),
        ));
        let bridge = DaemonAcpBridge::with_roots(FlintStorageRoots::from_test_root(root.clone()));
        bridge.attach_token_usage_store(store.clone());
        let bus = DaemonEventBus::new(32);
        for _ in 0..2 {
            let receipt = openbitfun_acp::client::AcpPromptUsage {
                model:Some("gpt-5".into()), usage:serde_json::from_value(json!({"inputTokens":20,"outputTokens":5,"totalTokens":25,"cachedReadTokens":0})).unwrap(),
            };
            let row =
                acp_usage_record(receipt, "codex", "s", "t", Some("ws".into()), false).unwrap();
            bridge
                .usage_target(None, true, "s")
                .unwrap()
                .persist(row, bus.clone())
                .await;
        }
        let stats = store
            .get_token_usage_statistics(&json!({"timeRange":"all","includeSubagent":true}))
            .await
            .unwrap();
        assert_eq!(
            (
                stats.total_requests,
                stats.total_tokens,
                stats.main_tokens,
                stats.total_cache_reported_input_tokens
            ),
            (1, 25, 0, 20)
        );
        assert_eq!(stats.by_channel[0].entry.name, "Codex");
        assert_eq!(stats.by_assistant_channel[0].assistant_key, "ws");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn steer_acp_dialog_turn_request_accepts_image_only_multimodal_steering() {
        let req: SteerAcpDialogTurnRequest = serde_json::from_value(json!({
            "sessionId": "acp_antigravity_1",
            "clientId": "antigravity",
            "imageContexts": [{
                "id": "img-1",
                "image_path": null,
                "data_url": "data:image/png;base64,AAAA",
                "mime_type": "image/png",
                "metadata": { "name": "shot.png" }
            }]
        }))
        .expect("image-only steer request must deserialize");
        assert!(req.text.is_empty());
        let images = req.image_contexts.expect("imageContexts preserved");
        assert_eq!(images.len(), 1);
        let prompt = build_acp_dialog_prompt(&req.text, Vec::new(), &images)
            .expect("image-only steering prompt must produce ContentBlock::Image");
        assert_eq!(prompt.len(), 1);
        assert!(matches!(prompt[0], ContentBlock::Image(_)));
    }

    #[test]
    fn check_acp_client_updates_request_and_status_wire_shape() {
        let default_req: CheckAcpClientUpdatesRequest =
            serde_json::from_value(json!({})).expect("default updates request");
        assert!(!default_req.force);

        let forced_req: CheckAcpClientUpdatesRequest =
            serde_json::from_value(json!({ "force": true })).expect("forced updates request");
        assert!(forced_req.force);

        let status = AcpClientUpdateStatus {
            id: "codex".to_string(),
            tool_command: "codex".to_string(),
            installed_version: Some("1.0.0".to_string()),
            latest_version: Some("1.2.0".to_string()),
            update_available: true,
            can_auto_update: true,
            update_command: Some("npm install -g @openai/codex@latest".to_string()),
            checked_at: 12345,
            error: None,
            verification: Some(openbitfun_acp::client::AcpUpdateVerification::ConfirmedLatest),
        };
        let encoded = serde_json::to_value(&status).expect("serialize update status");
        assert_eq!(encoded["id"], "codex");
        assert_eq!(encoded["toolCommand"], "codex");
        assert_eq!(encoded["installedVersion"], "1.0.0");
        assert_eq!(encoded["latestVersion"], "1.2.0");
        assert_eq!(encoded["updateAvailable"], true);
        assert_eq!(encoded["canAutoUpdate"], true);
        assert_eq!(encoded["checkedAt"], 12345);
        assert_eq!(encoded["verification"], "confirmed_latest");

        let unverified = AcpClientUpdateStatus {
            verification: Some(
                openbitfun_acp::client::AcpUpdateVerification::AdvancedUnverifiedRegistry,
            ),
            error: Some("Registry request failed: timed out".to_string()),
            ..status
        };
        let unverified_json = serde_json::to_value(&unverified).expect("serialize unverified");
        assert_eq!(unverified_json["verification"], "advanced_unverified_registry");
    }

    #[test]
    fn update_acp_client_rejects_non_empty_remote_connection_id() {
        let remote_req: AcpClientIdRequest = serde_json::from_value(json!({
            "clientId": "codex",
            "remoteConnectionId": "ssh-prod-1"
        }))
        .expect("deserialize remote update request");
        let err = validate_local_only_update_request(&remote_req)
            .expect_err("non-empty remoteConnectionId must be rejected");
        assert!(err.contains("remoteConnectionId"));

        let local_req: AcpClientIdRequest = serde_json::from_value(json!({
            "clientId": "codex",
            "remoteConnectionId": "   "
        }))
        .expect("deserialize local update request with blank remote id");
        assert_eq!(
            validate_local_only_update_request(&local_req).expect("local update accepted"),
            "codex"
        );
    }
}
