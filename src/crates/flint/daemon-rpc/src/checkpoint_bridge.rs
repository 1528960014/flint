//! Real M12 Turn Checkpoint & Scoped Rewind bridge for `flint-daemon`.
//!
//! Replaces the legacy metadata-only checkpoint stubs in `chat_ai.rs` with the
//! real Git-backed [`openbitfun_core::flint_checkpoint::TurnCheckpointService`]:
//! - [`DaemonKernelRewindHost`]: implements [`SessionRewindHost`], blocking rewind
//!   when the target `flint-kernel` session is busy, evicting/reloading cached
//!   in-memory `KernelSession` state after truncation, and emitting
//!   `agentic://session-history-changed` on [`DaemonEventBus`].
//! - [`DaemonCheckpointPort`]: implements [`flint_kernel::CheckpointPort`] backed
//!   by `TurnCheckpointService` + `WorkspaceStore`, degrading gracefully on
//!   non-Git, missing, or remote workspaces so turns never fail.
//! - [`DaemonCheckpointService`] & [`register_checkpoint_commands`]: registers
//!   `get_turn_checkpoints`, `create_turn_checkpoint`, `rewind_session_to_turn`,
//!   and `truncate_turn_checkpoints` on [`DaemonRouter`].

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use async_trait::async_trait;
use flint_kernel::{CheckpointBoundary, CheckpointPort, SessionTree};
use openbitfun_core::flint_checkpoint::store::validate_session_id as validate_checkpoint_session_id;
use openbitfun_core::flint_checkpoint::{
    now_ms, AgentSessionComposerUpdate, CheckpointError, CreateCheckpointRequest,
    GitSnapshotEngine, ListTurnCheckpointsRequest, ListTurnCheckpointsResult,
    RewindMaintenancePermit, RewindMode, RewindRecoveryJournal, RewindSafetySnapshot,
    RewindSessionToTurnRequest, RewindSessionToTurnResult, SessionRewindHost,
    TurnCheckpointBoundary, TurnCheckpointRecord, TurnCheckpointService, TurnCheckpointSummary,
    CHECKPOINT_SCHEMA_VERSION,
};
use openbitfun_core::service::session::{
    collect_hidden_subagent_cascade, refresh_session_metadata_from_turns, DialogTurnData,
    SessionMetadataStore, SessionStorageLayout, SessionWriteLock, StoredDialogTurnFile,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex;

use crate::config::{
    canonical_workspace_root_norm, local_workspace_stable_storage_id, unwrap_request,
};
use crate::kernel::DaemonKernelManager;
use crate::sessions::SessionStore;
use crate::workspace::WorkspaceStore;
use crate::{DaemonEventBus, DaemonRouter};

/// Exact error string matching `src/apps/desktop/src/api/flint_checkpoint_api.rs`.
pub const REMOTE_WORKSPACE_CHECKPOINT_ERROR: &str =
    "Turn checkpoints and workspace rewind are unsupported for remote workspaces";

/// Exact error string matching `src/apps/desktop/src/api/flint_checkpoint_api.rs`.
pub const BUSY_SESSION_REWIND_ERROR: &str =
    "Session rollback requires an idle session with an empty queue";

fn to_json_value(value: impl Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|err| format!("Failed to serialize response: {err}"))
}

fn parse_request<T: for<'de> Deserialize<'de>>(params: &Value) -> Result<T, String> {
    let req = unwrap_request(params);
    serde_json::from_value(req.clone()).map_err(|err| format!("Invalid request parameters: {err}"))
}

fn same_workspace_path(requested: &str, recorded: &str) -> bool {
    if requested == recorded {
        return true;
    }
    match (
        std::fs::canonicalize(requested),
        std::fs::canonicalize(recorded),
    ) {
        (Ok(req), Ok(rec)) => req == rec,
        _ => false,
    }
}

fn short_uuid() -> String {
    uuid::Uuid::new_v4()
        .simple()
        .to_string()
        .chars()
        .take(12)
        .collect()
}

fn compute_turn_catalog_revision(turns: &[&DialogTurnData]) -> String {
    let mut indices: Vec<usize> = turns.iter().map(|turn| turn.turn_index).collect();
    indices.sort_unstable();
    let mut hasher = Sha256::new();
    hasher.update((indices.len() as u64).to_le_bytes());
    for (ordinal, storage_turn_index) in indices.into_iter().enumerate() {
        hasher.update((ordinal as u64).to_le_bytes());
        hasher.update((storage_turn_index as u64).to_le_bytes());
    }
    let digest = hasher.finalize();
    format!("v2-{}", hex::encode(&digest[..8]))
}

async fn load_turns_from_layout(
    layout: &SessionStorageLayout,
    session_id: &str,
) -> Result<Vec<DialogTurnData>, CheckpointError> {
    let paths = layout
        .list_indexed_turn_paths(session_id)
        .await
        .map_err(|source| CheckpointError::Io {
            path: layout.turns_dir(session_id).display().to_string(),
            source,
        })?;
    let mut turns = Vec::with_capacity(paths.len());
    for (_, path) in paths {
        let raw = match tokio::fs::read_to_string(&path).await {
            Ok(raw) => raw,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(source) => {
                return Err(CheckpointError::Io {
                    path: path.display().to_string(),
                    source,
                });
            }
        };
        let stored: StoredDialogTurnFile = serde_json::from_str(&raw)?;
        turns.push(stored.turn);
    }
    turns.sort_by_key(|turn| turn.turn_index);
    Ok(turns)
}

async fn prune_snapshots_from(
    layout: &SessionStorageLayout,
    session_id: &str,
    boundary_turn: usize,
) {
    let snapshots_dir = layout.snapshots_dir(session_id);
    if let Ok(mut entries) = tokio::fs::read_dir(&snapshots_dir).await {
        while let Ok(Some(entry)) = entries.next_entry().await {
            let file_name = entry.file_name();
            let name = file_name.to_string_lossy();
            let parsed_index = name
                .strip_prefix("context-")
                .or_else(|| name.strip_prefix("skill-agent-"))
                .and_then(|rest| rest.strip_suffix(".json"))
                .and_then(|digits| digits.parse::<usize>().ok());
            if parsed_index.is_some_and(|idx| idx >= boundary_turn) {
                let _ = tokio::fs::remove_file(entry.path()).await;
            }
        }
    }
    let _ = tokio::fs::remove_file(layout.turn_catalog_path(session_id)).await;
}

/// Aligns a persisted `flint-kernel` `SessionTree` (`session.jsonl`) with a
/// rewound target turn so subsequent turns do not replay retired history.
fn rewind_kernel_session_tree_if_present(
    sessions_root: &Path,
    session_id: &str,
    target_turn_id: &str,
) {
    let tree_path = sessions_root.join(session_id).join("session.jsonl");
    if !tree_path.is_file() {
        return;
    }
    let Ok(mut tree) = SessionTree::load(&tree_path) else {
        return;
    };
    let parent_before_target = tree
        .active_branch()
        .into_iter()
        .find(|entry| entry.turn_id.as_deref() == Some(target_turn_id))
        .and_then(|entry| entry.parent_id.clone());
    if let Some(parent_id) = parent_before_target {
        if let Err(err) = tree.switch_branch(&parent_id, None) {
            log::warn!(
                "Failed to rewind kernel SessionTree leaf for session={session_id}: {err}"
            );
        }
    }
}

// ============================================================================
// 1. DaemonKernelRewindHost (SessionRewindHost)
// ============================================================================

/// Host hook implementing [`SessionRewindHost`] for `flint-daemon`.
///
/// - `begin_idle_rewind`: rejects busy sessions with the exact desktop error.
/// - `on_history_truncated`: evicts cached in-memory `KernelSession` state in
///   [`DaemonKernelManager`] and emits `agentic://session-history-changed` on
///   [`DaemonEventBus`].
pub struct DaemonKernelRewindHost {
    kernel_manager: Arc<DaemonKernelManager>,
    events: DaemonEventBus,
}

impl DaemonKernelRewindHost {
    pub fn new(kernel_manager: Arc<DaemonKernelManager>, events: DaemonEventBus) -> Self {
        Self {
            kernel_manager,
            events,
        }
    }
}

#[async_trait]
impl SessionRewindHost for DaemonKernelRewindHost {
    async fn begin_idle_rewind(
        &self,
        session_id: &str,
        _storage_path: &Path,
    ) -> Result<RewindMaintenancePermit, CheckpointError> {
        if self.kernel_manager.is_session_busy(session_id) {
            return Err(CheckpointError::InvalidRequest(
                BUSY_SESSION_REWIND_ERROR.to_string(),
            ));
        }
        Ok(RewindMaintenancePermit::default())
    }

    async fn on_history_truncated(
        &self,
        session_id: &str,
        _storage_path: &Path,
        _boundary_turn: usize,
        _retired_turn_ids: &[String],
    ) -> Result<(), CheckpointError> {
        self.kernel_manager.evict_cached_session(session_id).await;
        self.events.emit(
            "agentic://session-history-changed",
            json!({
                "sessionId": session_id,
                "settledTurnId": Value::Null,
            }),
        );
        Ok(())
    }
}

// ============================================================================
// 2. DaemonCheckpointPort (flint_kernel::CheckpointPort)
// ============================================================================

/// Real [`flint_kernel::CheckpointPort`] backed by [`TurnCheckpointService`]
/// and [`WorkspaceStore`], replacing `NoopCheckpointPort` inside `DaemonKernelManager`.
///
/// Degrades gracefully (logs + returns `None`) for remote workspaces, missing
/// workspace directories, or non-Git / failing captures so a user's turn is
/// never aborted by checkpoint capture issues.
pub struct DaemonCheckpointPort {
    service: Arc<TurnCheckpointService>,
    workspace_store: Option<Arc<WorkspaceStore>>,
    workspace_id: Option<String>,
    workspace_path: PathBuf,
    is_remote: bool,
}

impl DaemonCheckpointPort {
    pub fn new(
        service: Arc<TurnCheckpointService>,
        workspace_id: impl Into<String>,
        workspace_path: impl Into<PathBuf>,
        is_remote: bool,
    ) -> Self {
        let ws_id = workspace_id.into();
        Self {
            service,
            workspace_store: None,
            workspace_id: (!ws_id.trim().is_empty()).then_some(ws_id),
            workspace_path: workspace_path.into(),
            is_remote,
        }
    }

    pub fn with_workspace_store(
        service: Arc<TurnCheckpointService>,
        workspace_store: Arc<WorkspaceStore>,
        workspace_id: Option<String>,
        workspace_path: impl Into<PathBuf>,
        is_remote: bool,
    ) -> Self {
        let ws_id = workspace_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        Self {
            service,
            workspace_store: Some(workspace_store),
            workspace_id: ws_id,
            workspace_path: workspace_path.into(),
            is_remote,
        }
    }

    async fn resolve_workspace_id(&self) -> Option<String> {
        if let Some(ws_store) = self.workspace_store.as_ref() {
            if let Some(ws_id) = self.workspace_id.as_deref() {
                if let Some(ws) = ws_store.find_workspace_any(ws_id).await {
                    if ws.workspace_kind == "remote" {
                        return None;
                    }
                    return Some(ws.id);
                }
            }
            let path_str = self.workspace_path.to_string_lossy();
            if let Some(ws) = ws_store.find_workspace_by_path(&path_str).await {
                if ws.workspace_kind == "remote" {
                    return None;
                }
                return Some(ws.id);
            }
        }
        if let Some(ws_id) = self.workspace_id.clone() {
            return Some(ws_id);
        }
        Some(local_workspace_stable_storage_id(
            &canonical_workspace_root_norm(&self.workspace_path),
        ))
    }
}

#[async_trait]
impl CheckpointPort for DaemonCheckpointPort {
    async fn capture_boundary(
        &self,
        session_id: &str,
        turn_id: &str,
        turn_index: u64,
        boundary: CheckpointBoundary,
    ) -> Option<String> {
        if self.is_remote {
            return None;
        }
        let sid = session_id.trim();
        let tid = turn_id.trim();
        if sid.is_empty() || tid.is_empty() {
            return None;
        }
        if !self.workspace_path.is_dir() {
            log::debug!(
                "flint-daemon checkpoint skipped: workspace path does not exist ({})",
                self.workspace_path.display()
            );
            return None;
        }
        let workspace_id = self.resolve_workspace_id().await?;
        // Align 1-based kernel turn counters with FlowChat's 0-based storage turnIndex.
        let zero_based_index = u32::try_from(turn_index.saturating_sub(1)).unwrap_or(u32::MAX);
        let req = CreateCheckpointRequest {
            session_id: sid.to_string(),
            workspace_id,
            workspace_path: self.workspace_path.clone(),
            turn_id: tid.to_string(),
            turn_index: zero_based_index,
            boundary: match boundary {
                CheckpointBoundary::BeforeTurn => TurnCheckpointBoundary::BeforeTurn,
                CheckpointBoundary::AfterTurn => TurnCheckpointBoundary::AfterTurn,
            },
        };
        let service = Arc::clone(&self.service);
        match tokio::task::spawn_blocking(move || service.create_checkpoint(&req)).await {
            Ok(Ok(record)) => Some(record.checkpoint_id),
            Ok(Err(err)) => {
                log::warn!(
                    "flint-daemon checkpoint capture degraded gracefully: session={sid}, turn={tid}, error={err}"
                );
                None
            }
            Err(err) => {
                log::warn!(
                    "flint-daemon checkpoint capture task join error: session={sid}, turn={tid}, error={err}"
                );
                None
            }
        }
    }
}

// ============================================================================
// 3. Command Wire DTOs & DaemonCheckpointService
// ============================================================================

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTurnCheckpointCommandRequest {
    #[serde(alias = "session_id")]
    pub session_id: String,
    #[serde(alias = "turn_id")]
    pub turn_id: String,
    #[serde(alias = "turn_index")]
    pub turn_index: u32,
    pub boundary: TurnCheckpointBoundary,
    #[serde(default, alias = "workspace_id")]
    pub workspace_id: Option<String>,
    #[serde(default, alias = "workspace_path")]
    pub workspace_path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TruncateTurnCheckpointsRequest {
    #[serde(alias = "session_id")]
    pub session_id: String,
    #[serde(alias = "turn_index")]
    pub turn_index: u32,
    #[serde(default, alias = "workspace_id")]
    pub workspace_id: Option<String>,
    #[serde(default, alias = "workspace_path")]
    pub workspace_path: Option<String>,
}

/// Daemon checkpoint & scoped-rewind coordinator wrapping [`TurnCheckpointService`],
/// [`WorkspaceStore`], [`SessionStore`], and [`DaemonKernelManager`].
pub struct DaemonCheckpointService {
    service: Arc<TurnCheckpointService>,
    workspace_store: Arc<WorkspaceStore>,
    session_store: Arc<SessionStore>,
    kernel_manager: Arc<DaemonKernelManager>,
    engine: GitSnapshotEngine,
    rewind_lock: Mutex<()>,
}

impl DaemonCheckpointService {
    pub fn new(
        storage_root: PathBuf,
        workspace_store: Arc<WorkspaceStore>,
        session_store: Arc<SessionStore>,
        kernel_manager: Arc<DaemonKernelManager>,
    ) -> Self {
        Self::from_turn_checkpoint_service(
            Arc::new(TurnCheckpointService::new(storage_root)),
            workspace_store,
            session_store,
            kernel_manager,
        )
    }

    pub fn from_turn_checkpoint_service(
        service: Arc<TurnCheckpointService>,
        workspace_store: Arc<WorkspaceStore>,
        session_store: Arc<SessionStore>,
        kernel_manager: Arc<DaemonKernelManager>,
    ) -> Self {
        Self {
            service,
            workspace_store,
            session_store,
            kernel_manager,
            engine: GitSnapshotEngine::default(),
            rewind_lock: Mutex::new(()),
        }
    }

    pub fn inner(&self) -> &Arc<TurnCheckpointService> {
        &self.service
    }

    pub fn make_checkpoint_port(
        &self,
        workspace_id: Option<String>,
        workspace_path: PathBuf,
        is_remote: bool,
    ) -> Arc<DaemonCheckpointPort> {
        Arc::new(DaemonCheckpointPort::with_workspace_store(
            Arc::clone(&self.service),
            Arc::clone(&self.workspace_store),
            workspace_id,
            workspace_path,
            is_remote,
        ))
    }

    async fn reject_remote_workspace(
        &self,
        workspace_id: Option<&str>,
        workspace_path: Option<&str>,
    ) -> Result<(), String> {
        if let Some(ws_id) = workspace_id.map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(ws) = self.workspace_store.find_workspace_any(ws_id).await {
                if ws.workspace_kind == "remote" {
                    return Err(REMOTE_WORKSPACE_CHECKPOINT_ERROR.to_string());
                }
                return Ok(());
            }
        }
        if let Some(ws_path) = workspace_path.map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(ws) = self.workspace_store.find_workspace_by_path(ws_path).await {
                if ws.workspace_kind == "remote" {
                    return Err(REMOTE_WORKSPACE_CHECKPOINT_ERROR.to_string());
                }
                return Ok(());
            }
            if Path::new(ws_path).is_dir() {
                return Ok(());
            }
        }
        if let Some(active) = self.workspace_store.get_active().await {
            if active.workspace_kind == "remote" {
                return Err(REMOTE_WORKSPACE_CHECKPOINT_ERROR.to_string());
            }
        }
        Ok(())
    }

    async fn resolve_local_workspace(
        &self,
        workspace_id: Option<&str>,
        workspace_path: Option<&str>,
    ) -> Result<(String, PathBuf), String> {
        self.reject_remote_workspace(workspace_id, workspace_path)
            .await?;

        if let Some(ws_id) = workspace_id.map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(ws) = self.workspace_store.find_workspace_any(ws_id).await {
                if ws.workspace_kind == "remote" {
                    return Err(REMOTE_WORKSPACE_CHECKPOINT_ERROR.to_string());
                }
                let root = PathBuf::from(&ws.root_path);
                if let Some(req_path) = workspace_path.map(str::trim).filter(|s| !s.is_empty()) {
                    if !same_workspace_path(req_path, &ws.root_path) {
                        return Err(
                            "Requested workspace does not match the session workspace".to_string()
                        );
                    }
                }
                return Ok((ws.id, root));
            }
            if let Some(req_path) = workspace_path.map(str::trim).filter(|s| !s.is_empty()) {
                let p = PathBuf::from(req_path);
                if p.is_dir() {
                    return Ok((ws_id.to_string(), p));
                }
            }
            return Err(format!("Workspace not found: {ws_id}"));
        }

        if let Some(ws_path) = workspace_path.map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(ws) = self.workspace_store.find_workspace_by_path(ws_path).await {
                if ws.workspace_kind == "remote" {
                    return Err(REMOTE_WORKSPACE_CHECKPOINT_ERROR.to_string());
                }
                return Ok((ws.id, PathBuf::from(ws.root_path)));
            }
            let p = PathBuf::from(ws_path);
            if p.is_dir() {
                let derived_id =
                    local_workspace_stable_storage_id(&canonical_workspace_root_norm(&p));
                return Ok((derived_id, p));
            }
            return Err(format!("Unable to resolve local workspace for '{ws_path}'"));
        }

        let active = self.workspace_store.get_active().await.ok_or_else(|| {
            "A registered local workspace is required for turn checkpoints".to_string()
        })?;
        if active.workspace_kind == "remote" {
            return Err(REMOTE_WORKSPACE_CHECKPOINT_ERROR.to_string());
        }
        Ok((active.id, PathBuf::from(active.root_path)))
    }

    pub async fn list_checkpoints(
        &self,
        request: ListTurnCheckpointsRequest,
    ) -> Result<ListTurnCheckpointsResult, String> {
        self.reject_remote_workspace(
            request.workspace_id.as_deref(),
            request.workspace_path.as_deref(),
        )
        .await?;
        let service = Arc::clone(&self.service);
        tokio::task::spawn_blocking(move || service.list_checkpoints(&request))
            .await
            .map_err(|err| err.to_string())?
            .map_err(|err| err.to_string())
    }

    pub async fn create_checkpoint(
        &self,
        request: CreateTurnCheckpointCommandRequest,
    ) -> Result<TurnCheckpointRecord, String> {
        let (workspace_id, workspace_path) = self
            .resolve_local_workspace(
                request.workspace_id.as_deref(),
                request.workspace_path.as_deref(),
            )
            .await?;
        let core_request = CreateCheckpointRequest {
            session_id: request.session_id,
            turn_id: request.turn_id,
            turn_index: request.turn_index,
            boundary: request.boundary,
            workspace_id,
            workspace_path,
        };
        let service = Arc::clone(&self.service);
        tokio::task::spawn_blocking(move || service.create_checkpoint(&core_request))
            .await
            .map_err(|err| err.to_string())?
            .map_err(|err| err.to_string())
    }

    pub async fn truncate_turn_checkpoints(
        &self,
        request: TruncateTurnCheckpointsRequest,
    ) -> Result<Vec<TurnCheckpointSummary>, String> {
        self.reject_remote_workspace(
            request.workspace_id.as_deref(),
            request.workspace_path.as_deref(),
        )
        .await?;
        let service = Arc::clone(&self.service);
        tokio::task::spawn_blocking(move || {
            service.truncate_after_turn(&request.session_id, request.turn_index)
        })
        .await
        .map_err(|err| err.to_string())?
        .map_err(|err| err.to_string())
    }

    /// Executes an authoritative M12 scoped rewind transaction using
    /// [`DaemonKernelRewindHost`], real Git snapshot restore, safety backup
    /// preservation, disk history truncation, cached kernel session eviction,
    /// and `agentic://session-history-changed` emission.
    pub async fn rewind_session_to_turn(
        &self,
        request: RewindSessionToTurnRequest,
        events: DaemonEventBus,
    ) -> Result<RewindSessionToTurnResult, String> {
        self.reject_remote_workspace(
            request.workspace_id.as_deref(),
            request.workspace_path.as_deref(),
        )
        .await?;
        validate_checkpoint_session_id(&request.session_id).map_err(|e| e.to_string())?;
        if request.target_turn_id.trim().is_empty() {
            return Err("invalid checkpoint request: target_turn_id is empty".to_string());
        }

        let _rewind_guard = self.rewind_lock.lock().await;

        let host = DaemonKernelRewindHost::new(Arc::clone(&self.kernel_manager), events);

        // 1. Load existing checkpoints for this session to validate target and infer workspace fallback.
        let service_for_list = Arc::clone(&self.service);
        let sid_for_list = request.session_id.clone();
        let records = tokio::task::spawn_blocking(move || {
            service_for_list.store().list_checkpoints(&sid_for_list)
        })
        .await
        .map_err(|err| err.to_string())?
        .map_err(|err| err.to_string())?;

        let target_record = records
            .iter()
            .find(|record| {
                record.turn_id == request.target_turn_id
                    && record.boundary == TurnCheckpointBoundary::BeforeTurn
                    && request
                        .workspace_id
                        .as_deref()
                        .is_none_or(|id| record.workspace_id == id)
                    && request
                        .workspace_path
                        .as_deref()
                        .is_none_or(|path| same_workspace_path(path, &record.workspace_path))
            })
            .cloned()
            .ok_or_else(|| {
                CheckpointError::TargetTurnNotFound {
                    turn_id: request.target_turn_id.clone(),
                }
                .to_string()
            })?;

        // 2. Resolve local workspace (using request overrides or checkpoint metadata, still rejecting remote).
        let (workspace_id, workspace_path) = match self
            .resolve_local_workspace(
                request.workspace_id.as_deref(),
                request.workspace_path.as_deref(),
            )
            .await
        {
            Ok(resolved) => resolved,
            Err(_)
                if request.workspace_id.is_none()
                    && request.workspace_path.is_none()
                    && Path::new(&target_record.workspace_path).is_dir() =>
            {
                self.reject_remote_workspace(
                    Some(&target_record.workspace_id),
                    Some(&target_record.workspace_path),
                )
                .await?;
                (
                    target_record.workspace_id.clone(),
                    PathBuf::from(&target_record.workspace_path),
                )
            }
            Err(err) => return Err(err),
        };
        if !workspace_path.is_dir() {
            return Err(CheckpointError::InvalidPath(workspace_path.display().to_string()).to_string());
        }
        let workspace_path_str = workspace_path.to_string_lossy().into_owned();

        // 3. Resolve persisted SessionStore storage root (if legacy/FlowChat turns exist on disk).
        let session_dir_opt = self
            .session_store
            .resolve_storage_directory(
                Some(&workspace_id),
                Some(&workspace_path_str),
                Some(&request.session_id),
            )
            .await
            .ok();
        let storage_path = session_dir_opt
            .as_ref()
            .and_then(|dir| dir.parent().map(Path::to_path_buf))
            .unwrap_or_else(|| self.session_store.root_dir().to_path_buf());

        // 4. Acquire maintenance write lock if session directory exists, then verify idle via SessionRewindHost.
        let _write_lock = if session_dir_opt.as_ref().is_some_and(|dir| dir.is_dir()) {
            Some(
                SessionWriteLock::try_acquire_for_maintenance(&storage_path, &request.session_id)
                    .map_err(|err| err.to_string())?,
            )
        } else {
            None
        };
        let permit = host
            .begin_idle_rewind(&request.session_id, &storage_path)
            .await
            .map_err(|err| err.to_string())?;

        // 5. Inspect disk SessionStore turns if present (validating catalog revision and extracting composer prompt).
        let layout = SessionStorageLayout::new(&storage_path);
        let metadata_store = SessionMetadataStore::new(&storage_path);
        let disk_metadata = if session_dir_opt.is_some() {
            metadata_store
                .load_metadata(&request.session_id)
                .await
                .map_err(|err| err.to_string())?
        } else {
            None
        };

        let mut replacement_prompt: Option<String> = None;
        let mut surviving_turns: Vec<DialogTurnData> = Vec::new();
        let mut discarded_turn_ids: HashSet<String> = HashSet::new();
        let mut retired_turn_ids = permit.retired_turn_ids.clone();
        let boundary: u32;

        if let Some(ref metadata) = disk_metadata {
            if let Some(meta_ws_id) = metadata.workspace_id.as_deref() {
                if !meta_ws_id.is_empty() && meta_ws_id != workspace_id {
                    return Err(
                        "Requested workspace does not match the session workspace".to_string()
                    );
                }
            }
            let turns = load_turns_from_layout(&layout, &request.session_id)
                .await
                .map_err(|err| err.to_string())?;
            if let Some(expected_rev) = request.expected_catalog_revision.as_deref() {
                let refs: Vec<&DialogTurnData> = turns.iter().collect();
                let actual_rev = compute_turn_catalog_revision(&refs);
                if expected_rev != actual_rev {
                    return Err("Session rewind target is stale".to_string());
                }
            }
            if let Some(target_turn) = turns
                .iter()
                .find(|turn| turn.turn_id == request.target_turn_id)
            {
                let target_turn_index = target_turn.turn_index;
                boundary = u32::try_from(target_turn_index).map_err(|_| {
                    "Rewind target index exceeds the checkpoint index range".to_string()
                })?;
                if !target_turn.user_message.content.trim().is_empty() {
                    replacement_prompt = Some(target_turn.user_message.content.clone());
                }
                for turn in turns {
                    if turn.turn_index >= target_turn_index {
                        discarded_turn_ids.insert(turn.turn_id.clone());
                        if !retired_turn_ids.contains(&turn.turn_id) {
                            retired_turn_ids.push(turn.turn_id);
                        }
                    } else {
                        surviving_turns.push(turn);
                    }
                }
            } else {
                boundary = target_record.turn_index;
                for rec in records.iter().filter(|r| r.turn_index >= boundary) {
                    discarded_turn_ids.insert(rec.turn_id.clone());
                    if !retired_turn_ids.contains(&rec.turn_id) {
                        retired_turn_ids.push(rec.turn_id.clone());
                    }
                }
            }
        } else {
            boundary = target_record.turn_index;
            for rec in records.iter().filter(|r| r.turn_index >= boundary) {
                discarded_turn_ids.insert(rec.turn_id.clone());
                if !retired_turn_ids.contains(&rec.turn_id) {
                    retired_turn_ids.push(rec.turn_id.clone());
                }
            }
        }

        if !retired_turn_ids.contains(&request.target_turn_id) {
            retired_turn_ids.push(request.target_turn_id.clone());
        }

        if let Some(expected) = request.expected_storage_turn_index {
            if expected != boundary {
                return Err(CheckpointError::StaleTarget {
                    expected,
                    actual: boundary,
                }
                .to_string());
            }
        }

        // 6. Workspace restore (skipped entirely for Conversation-only scope!).
        let mode: RewindMode = request.workspace_scope.into();
        let (restored_files, undo_snapshot_id) = if mode.restores_workspace() {
            if target_record.boundary != TurnCheckpointBoundary::BeforeTurn
                || !target_record.quality.allows_file_restore()
                || target_record.snapshot.checkpoint_commit.is_none()
            {
                return Err(CheckpointError::CheckpointUnavailable {
                    checkpoint_id: target_record.checkpoint_id.clone(),
                }
                .to_string());
            }

            let engine = self.engine.clone();
            let service_for_restore = Arc::clone(&self.service);
            let ws_path_clone = workspace_path.clone();
            let sid = request.session_id.clone();
            let target_turn_id = request.target_turn_id.clone();
            let target_rec = target_record.clone();

            let restore_outcome = tokio::task::spawn_blocking(move || {
                let safety_id = format!("rewind-{}-{}", now_ms(), short_uuid());
                let safety_snapshot = engine.capture(&ws_path_clone, &sid, &safety_id)?;
                if !safety_snapshot.quality.allows_file_restore() {
                    return Err(CheckpointError::CheckpointUnavailable {
                        checkpoint_id: target_rec.checkpoint_id.clone(),
                    });
                }
                let safety_record = TurnCheckpointRecord {
                    schema_version: CHECKPOINT_SCHEMA_VERSION,
                    checkpoint_id: safety_id.clone(),
                    session_id: sid.clone(),
                    turn_id: target_rec.turn_id.clone(),
                    turn_index: target_rec.turn_index,
                    boundary: TurnCheckpointBoundary::BeforeTurn,
                    captured_at_ms: safety_snapshot.captured_at_ms,
                    workspace_id: target_rec.workspace_id.clone(),
                    workspace_path: safety_snapshot.workspace_path.clone(),
                    quality: safety_snapshot.quality,
                    git_head: safety_snapshot.git_head.clone(),
                    checkpoint_commit: safety_snapshot.checkpoint_commit.clone(),
                    checkpoint_ref: safety_snapshot.checkpoint_ref.clone(),
                    snapshot: safety_snapshot,
                };
                service_for_restore
                    .store()
                    .save_safety_snapshot(&RewindSafetySnapshot {
                        snapshot_id: safety_id.clone(),
                        session_id: sid.clone(),
                        created_at_ms: now_ms(),
                        checkpoint: safety_record,
                    })?;

                match engine.restore(&ws_path_clone, &target_rec.snapshot) {
                    Ok(outcome) => Ok(Ok((outcome.restored_files, Some(safety_id)))),
                    Err(error) => {
                        let mutation_id = uuid::Uuid::new_v4().to_string();
                        let affected_files = target_rec.restored_paths();
                        let mut reason = error.to_string();
                        if let Err(jerr) = service_for_restore.store().save_recovery_journal(
                            &RewindRecoveryJournal {
                                mutation_id: mutation_id.clone(),
                                session_id: sid.clone(),
                                target_turn_id: target_turn_id.clone(),
                                target_turn_index: target_rec.turn_index,
                                affected_files: affected_files.clone(),
                                reason: reason.clone(),
                                created_at_ms: now_ms(),
                            },
                        ) {
                            reason.push_str(&format!(
                                "; recovery journal could not be written: {jerr}"
                            ));
                        }
                        Ok(Err(RewindSessionToTurnResult::RecoveryRequired {
                            mutation_id,
                            affected_files,
                            reason,
                        }))
                    }
                }
            })
            .await
            .map_err(|err| err.to_string())?
            .map_err(|err| err.to_string())?;

            match restore_outcome {
                Ok(pair) => pair,
                Err(recovery) => return Ok(recovery),
            }
        } else {
            (Vec::new(), None)
        };

        // 7. Commit disk session history truncation + kernel SessionTree leaf alignment.
        let boundary_usize = boundary as usize;
        let commit_result: Result<(), String> = async {
            if let Some(mut metadata) = disk_metadata {
                if let Ok(all_metadata) = metadata_store.list_metadata_including_internal().await {
                    let cascade_ids = collect_hidden_subagent_cascade(
                        all_metadata,
                        &request.session_id,
                        &discarded_turn_ids,
                    );
                    for child_id in cascade_ids {
                        let _ = metadata_store.delete_session_dir_and_index(&child_id).await;
                    }
                }
                layout
                    .delete_indexed_turn_paths_from(&request.session_id, boundary_usize)
                    .await
                    .map_err(|err| err.to_string())?;
                prune_snapshots_from(&layout, &request.session_id, boundary_usize).await;

                refresh_session_metadata_from_turns(
                    &mut metadata,
                    &workspace_path_str,
                    &surviving_turns,
                    now_ms(),
                );
                metadata_store
                    .save_metadata(&metadata)
                    .await
                    .map_err(|err| err.to_string())?;
                let _ = tokio::fs::remove_file(
                    layout
                        .session_dir(&request.session_id)
                        .join("session-revert.json"),
                )
                .await;
            }

            let sessions_root = self.kernel_manager.sessions_root().to_path_buf();
            let sid = request.session_id.clone();
            let target_tid = request.target_turn_id.clone();
            let _ = tokio::task::spawn_blocking(move || {
                rewind_kernel_session_tree_if_present(&sessions_root, &sid, &target_tid);
            })
            .await;

            Ok(())
        }
        .await;

        // 8. Truncate checkpoints at/after boundary and notify SessionRewindHost.
        let service_for_trunc = Arc::clone(&self.service);
        let sid_for_trunc = request.session_id.clone();
        let target_tid_for_rec = request.target_turn_id.clone();
        let trunc_err = match commit_result {
            Ok(()) => tokio::task::spawn_blocking(move || {
                service_for_trunc
                    .truncate_after_turn(&sid_for_trunc, boundary)
                    .err()
                    .map(|e| e.to_string())
            })
            .await
            .map_err(|err| err.to_string())?,
            Err(err) => Some(err),
        };

        if let Some(error) = trunc_err {
            let mutation_id = uuid::Uuid::new_v4().to_string();
            let mut reason = match &undo_snapshot_id {
                Some(id) => format!("Rewind could not finish (safety snapshot {id}): {error}"),
                None => format!("Rewind could not finish: {error}"),
            };
            let service_for_journal = Arc::clone(&self.service);
            let sid_j = request.session_id.clone();
            let affected = restored_files.clone();
            let mid = mutation_id.clone();
            let reason_j = reason.clone();
            let journal_res = tokio::task::spawn_blocking(move || {
                service_for_journal
                    .store()
                    .save_recovery_journal(&RewindRecoveryJournal {
                        mutation_id: mid,
                        session_id: sid_j,
                        target_turn_id: target_tid_for_rec,
                        target_turn_index: boundary,
                        affected_files: affected,
                        reason: reason_j,
                        created_at_ms: now_ms(),
                    })
            })
            .await;
            if let Ok(Err(jerr)) = journal_res {
                reason.push_str(&format!("; recovery journal could not be written: {jerr}"));
            }
            return Ok(RewindSessionToTurnResult::RecoveryRequired {
                mutation_id,
                affected_files: restored_files,
                reason,
            });
        }

        // Notify host: evicts cached KernelSession + emits `agentic://session-history-changed`.
        let _ = host
            .on_history_truncated(
                &request.session_id,
                &storage_path,
                boundary_usize,
                &retired_turn_ids,
            )
            .await;

        Ok(RewindSessionToTurnResult::Completed {
            session_id: request.session_id,
            retired_turn_ids,
            restored_files,
            composer: replacement_prompt.map_or(AgentSessionComposerUpdate::Preserve, |text| {
                AgentSessionComposerUpdate::Replace { text }
            }),
            boundary_storage_turn_index: Some(boundary),
            workspace_checkpoint_truncated: true,
            undo_snapshot_id,
        })
    }
}

// ============================================================================
// 4. Router Registration (`register_checkpoint_commands`)
// ============================================================================

/// Registers real Git-backed M12 checkpoint/rewind JSON-RPC commands onto
/// [`DaemonRouter`], superseding the metadata-only stubs in `chat_ai.rs`:
/// - `get_turn_checkpoints`
/// - `create_turn_checkpoint`
/// - `rewind_session_to_turn`
/// - `truncate_turn_checkpoints`
pub fn register_checkpoint_commands(
    router: &mut DaemonRouter,
    service: Arc<DaemonCheckpointService>,
) {
    {
        let svc = Arc::clone(&service);
        router.register("get_turn_checkpoints", move |params, _events| {
            let svc = Arc::clone(&svc);
            async move {
                let req: ListTurnCheckpointsRequest = parse_request(&params)?;
                let res = svc.list_checkpoints(req).await?;
                to_json_value(res)
            }
        });
    }

    {
        let svc = Arc::clone(&service);
        router.register("create_turn_checkpoint", move |params, _events| {
            let svc = Arc::clone(&svc);
            async move {
                let req: CreateTurnCheckpointCommandRequest = parse_request(&params)?;
                let record = svc.create_checkpoint(req).await?;
                to_json_value(record)
            }
        });
    }

    {
        let svc = Arc::clone(&service);
        router.register("rewind_session_to_turn", move |params, events| {
            let svc = Arc::clone(&svc);
            async move {
                let req: RewindSessionToTurnRequest = parse_request(&params)?;
                let res = svc.rewind_session_to_turn(req, events).await?;
                to_json_value(res)
            }
        });
    }

    {
        let svc = Arc::clone(&service);
        router.register("truncate_turn_checkpoints", move |params, _events| {
            let svc = Arc::clone(&svc);
            async move {
                let req: TruncateTurnCheckpointsRequest = parse_request(&params)?;
                let removed = svc.truncate_turn_checkpoints(req).await?;
                to_json_value(removed)
            }
        });
    }
}

// ============================================================================
// 5. Unit Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::ConfigStore;
    use crate::kernel::OpenKernelSessionRequest;
    use openbitfun_core::flint_checkpoint::{RewindWorkspaceScope, TurnWorkspaceCheckpointQuality};
    use std::fs;
    use std::process::Command;

    fn make_temp_base(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "flint-daemon-checkpoint-{label}-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn run_git(dir: &Path, args: &[&str]) {
        let mut cmd = Command::new("git");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        let output = cmd
            .current_dir(dir)
            .args(args)
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .expect("git binary must be available for checkpoint_bridge tests");
        assert!(
            output.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
    }

    fn init_temp_git_repo(dir: &Path) {
        fs::create_dir_all(dir).unwrap();
        run_git(dir, &["init"]);
        run_git(dir, &["config", "user.email", "flint-test@example.com"]);
        run_git(dir, &["config", "user.name", "Flint Test"]);
        fs::write(dir.join("app.txt"), "initial-content\n").unwrap();
        run_git(dir, &["add", "."]);
        run_git(dir, &["commit", "-m", "initial commit"]);
    }

    async fn build_fixture(
        label: &str,
    ) -> (
        PathBuf,
        PathBuf,
        Arc<WorkspaceStore>,
        Arc<SessionStore>,
        Arc<DaemonKernelManager>,
        Arc<DaemonCheckpointService>,
        DaemonRouter,
        DaemonEventBus,
    ) {
        let base = make_temp_base(label);
        let repo_dir = base.join("repo");
        init_temp_git_repo(&repo_dir);

        let config_store = Arc::new(ConfigStore::new(base.join("config").join("app.json")));
        let workspace_store = Arc::new(WorkspaceStore::new(base.join("workspaces.json")));
        let session_store = Arc::new(SessionStore::new(base.join("sessions")));
        session_store.attach_workspace_store(Arc::clone(&workspace_store));

        let ws = workspace_store
            .open_path(&repo_dir.to_string_lossy())
            .await
            .unwrap();
        workspace_store.set_active(&ws.id).await.unwrap();

        let kernel_manager = Arc::new(DaemonKernelManager::new(
            base.clone(),
            Arc::clone(&config_store),
            Arc::clone(&workspace_store),
            Arc::clone(&session_store),
        ));
        let checkpoint_service = Arc::new(DaemonCheckpointService::from_turn_checkpoint_service(
            kernel_manager.checkpoint_service(),
            Arc::clone(&workspace_store),
            Arc::clone(&session_store),
            Arc::clone(&kernel_manager),
        ));

        let mut router = DaemonRouter::new();
        register_checkpoint_commands(&mut router, Arc::clone(&checkpoint_service));
        let events = DaemonEventBus::new(64);
        (
            base,
            repo_dir,
            workspace_store,
            session_store,
            kernel_manager,
            checkpoint_service,
            router,
            events,
        )
    }

    #[tokio::test]
    async fn real_git_checkpoint_create_modify_rewind_restores_file_and_emits_history_changed() {
        let (base, repo_dir, _ws, _ss, kernel_manager, _svc, router, events) =
            build_fixture("git-rewind").await;

        // Open a cached kernel session so we verify rewind evicts it from hot RAM cache.
        kernel_manager
            .open_session(
                OpenKernelSessionRequest {
                    session_id: "sess-rewind-1".to_string(),
                    workspace_path: Some(repo_dir.to_string_lossy().into_owned()),
                    workspace_id: None,
                    remote_connection_id: None,
                    preset_id: None,
                    model_id: None,
                    permission_policy: None,
                    assistant_id: None,
                    is_assistant_workspace: None,
                    inject_chief_context: None,
                    legacy_session_dir: None,
                },
                events.clone(),
            )
            .await
            .unwrap();
        assert!(kernel_manager.has_session("sess-rewind-1"));

        // 1. Create a real Git checkpoint before turn-0.
        let create_resp = router
            .dispatch(
                "create_turn_checkpoint",
                json!({
                    "request": {
                        "sessionId": "sess-rewind-1",
                        "turnId": "turn-0",
                        "turnIndex": 0,
                        "boundary": "before_turn"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(create_resp.error.is_none(), "{:?}", create_resp.error);
        let record: TurnCheckpointRecord =
            serde_json::from_value(create_resp.result.unwrap()).unwrap();
        assert_eq!(record.quality, TurnWorkspaceCheckpointQuality::Exact);
        assert!(record.checkpoint_commit.is_some());

        // 2. Verify get_turn_checkpoints advertises conversationOnlyRewind: true.
        let list_resp = router
            .dispatch(
                "get_turn_checkpoints",
                json!({ "request": { "sessionId": "sess-rewind-1" } }),
                events.clone(),
            )
            .await;
        assert!(list_resp.error.is_none(), "{:?}", list_resp.error);
        let listed: ListTurnCheckpointsResult =
            serde_json::from_value(list_resp.result.unwrap()).unwrap();
        assert_eq!(listed.checkpoints.len(), 1);
        assert_eq!(listed.capabilities.unwrap().conversation_only_rewind, true);

        // 3. Mutate tracked file and add an untracked file.
        fs::write(repo_dir.join("app.txt"), "mutated-content\n").unwrap();
        fs::write(repo_dir.join("extra.txt"), "untracked-scratch\n").unwrap();

        // 4. Rewind to turn-0 with ConversationAndWorkspace scope.
        let mut rx = events.subscribe();
        let rewind_resp = router
            .dispatch(
                "rewind_session_to_turn",
                json!({
                    "request": {
                        "sessionId": "sess-rewind-1",
                        "targetTurnId": "turn-0",
                        "workspaceScope": "conversationAndWorkspace"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(rewind_resp.error.is_none(), "{:?}", rewind_resp.error);
        let rewind_result: RewindSessionToTurnResult =
            serde_json::from_value(rewind_resp.result.unwrap()).unwrap();
        assert!(rewind_result.is_completed());
        assert!(rewind_result.undo_snapshot_id().is_some());

        // 5. Verify tracked file was restored, untracked file was removed, cache was evicted,
        //    and `agentic://session-history-changed` was emitted!
        assert_eq!(
            fs::read_to_string(repo_dir.join("app.txt")).unwrap(),
            "initial-content\n"
        );
        assert!(!repo_dir.join("extra.txt").exists());
        assert!(
            !kernel_manager.has_session("sess-rewind-1"),
            "rewound session must be evicted from hot RAM cache"
        );

        let mut saw_history_changed = false;
        while let Ok(env) = rx.try_recv() {
            if env.event == "agentic://session-history-changed"
                && env.payload["sessionId"] == "sess-rewind-1"
                && env.payload["settledTurnId"].is_null()
            {
                saw_history_changed = true;
            }
        }
        assert!(
            saw_history_changed,
            "expected agentic://session-history-changed with settledTurnId: null"
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn busy_session_rewind_is_rejected_without_mutating_files() {
        let (base, repo_dir, _ws, _ss, kernel_manager, _svc, router, events) =
            build_fixture("busy-reject").await;

        kernel_manager
            .open_session(
                OpenKernelSessionRequest {
                    session_id: "sess-busy-1".to_string(),
                    workspace_path: Some(repo_dir.to_string_lossy().into_owned()),
                    workspace_id: None,
                    remote_connection_id: None,
                    preset_id: None,
                    model_id: None,
                    permission_policy: None,
                    assistant_id: None,
                    is_assistant_workspace: None,
                    inject_chief_context: None,
                    legacy_session_dir: None,
                },
                events.clone(),
            )
            .await
            .unwrap();

        let create_resp = router
            .dispatch(
                "create_turn_checkpoint",
                json!({
                    "request": {
                        "sessionId": "sess-busy-1",
                        "turnId": "turn-0",
                        "turnIndex": 0,
                        "boundary": "before_turn"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(create_resp.error.is_none());

        fs::write(repo_dir.join("app.txt"), "during-busy-turn\n").unwrap();

        // Mark session busy by enqueueing a pending steering item.
        kernel_manager
            .steer_turn("sess-busy-1", "keep busy".to_string(), Vec::new())
            .unwrap();
        assert!(kernel_manager.is_session_busy("sess-busy-1"));

        let rewind_resp = router
            .dispatch(
                "rewind_session_to_turn",
                json!({
                    "request": {
                        "sessionId": "sess-busy-1",
                        "targetTurnId": "turn-0",
                        "workspaceScope": "conversationAndWorkspace"
                    }
                }),
                events.clone(),
            )
            .await;
        let err_msg = rewind_resp
            .error
            .expect("busy session rewind must fail")
            .message;
        assert!(
            err_msg.contains(BUSY_SESSION_REWIND_ERROR),
            "unexpected error: {err_msg}"
        );
        // Workspace file must NOT have been touched.
        assert_eq!(
            fs::read_to_string(repo_dir.join("app.txt")).unwrap(),
            "during-busy-turn\n"
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn conversation_only_rewind_preserves_workspace_files_and_remote_is_rejected() {
        let (base, repo_dir, ws_store, _ss, _km, svc, router, events) =
            build_fixture("conv-only-and-remote").await;

        let create_resp = router
            .dispatch(
                "create_turn_checkpoint",
                json!({
                    "request": {
                        "sessionId": "sess-conv-1",
                        "turnId": "turn-0",
                        "turnIndex": 0,
                        "boundary": "before_turn"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(create_resp.error.is_none());

        fs::write(repo_dir.join("app.txt"), "keep-my-edits\n").unwrap();

        let res = svc
            .rewind_session_to_turn(
                RewindSessionToTurnRequest {
                    session_id: "sess-conv-1".to_string(),
                    workspace_id: None,
                    workspace_path: None,
                    target_turn_id: "turn-0".to_string(),
                    workspace_scope: RewindWorkspaceScope::Conversation,
                    expected_storage_turn_index: Some(0),
                    expected_catalog_revision: None,
                },
                events.clone(),
            )
            .await
            .unwrap();
        assert!(res.is_completed());
        assert_eq!(res.undo_snapshot_id(), None);
        assert_eq!(
            fs::read_to_string(repo_dir.join("app.txt")).unwrap(),
            "keep-my-edits\n",
            "conversation-only rewind must never modify workspace files"
        );

        // Remote workspace rejection: seed a remote workspace entry in workspaces.json.
        let remote_ws_path = base.join("remote-workspaces.json");
        fs::write(
            &remote_ws_path,
            serde_json::to_string_pretty(&json!({
                "format_version": 1,
                "product_id": "flint",
                "current_workspace_id": "ws-remote-1",
                "workspaces": {
                    "ws-remote-1": {
                        "id": "ws-remote-1",
                        "name": "Remote Box",
                        "rootPath": "/srv/remote-repo",
                        "workspaceType": "Other",
                        "workspaceKind": "remote",
                        "isAvailable": true,
                        "openedAt": "2026-01-01T00:00:00Z",
                        "lastAccessed": "2026-01-01T00:00:00Z"
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();
        let remote_ws_store = Arc::new(WorkspaceStore::new(remote_ws_path));
        let remote_cfg = Arc::new(ConfigStore::new(base.join("remote-app.json")));
        let remote_ss = Arc::new(SessionStore::new(base.join("remote-sessions")));
        let remote_km = Arc::new(DaemonKernelManager::new(
            base.join("remote-kernel"),
            remote_cfg,
            Arc::clone(&remote_ws_store),
            Arc::clone(&remote_ss),
        ));
        let remote_svc = Arc::new(DaemonCheckpointService::new(
            base.join("remote-checkpoints"),
            remote_ws_store,
            remote_ss,
            remote_km,
        ));
        let mut remote_router = DaemonRouter::new();
        register_checkpoint_commands(&mut remote_router, remote_svc);

        let err = remote_router
            .dispatch(
                "get_turn_checkpoints",
                json!({ "request": { "sessionId": "sess-r", "workspaceId": "ws-remote-1" } }),
                events.clone(),
            )
            .await
            .error
            .expect("remote workspace must be rejected");
        assert_eq!(err.message, REMOTE_WORKSPACE_CHECKPOINT_ERROR);

        let _ = ws_store;
        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn checkpoint_port_degrades_gracefully_for_non_git_and_missing_dirs() {
        let base = make_temp_base("non-git-degrade");
        let plain_dir = base.join("plain-dir");
        fs::create_dir_all(&plain_dir).unwrap();
        fs::write(plain_dir.join("notes.txt"), "hello").unwrap();

        let svc = Arc::new(TurnCheckpointService::new(base.join("checkpoints")));
        let port = DaemonCheckpointPort::new(Arc::clone(&svc), "ws-plain", &plain_dir, false);
        // Non-Git directory still records an `unavailable` marker (never panics or errors).
        let cp_id = port
            .capture_boundary("sess-plain", "turn-0", 1, CheckpointBoundary::BeforeTurn)
            .await;
        assert_eq!(cp_id.as_deref(), Some("0-before"));

        // Missing directory degrades gracefully to None.
        let missing_port = DaemonCheckpointPort::new(
            Arc::clone(&svc),
            "ws-missing",
            base.join("does-not-exist"),
            false,
        );
        assert_eq!(
            missing_port
                .capture_boundary("sess-missing", "turn-0", 1, CheckpointBoundary::BeforeTurn)
                .await,
            None
        );

        // Remote workspace degrades gracefully to None.
        let remote_port = DaemonCheckpointPort::new(Arc::clone(&svc), "ws-remote", &plain_dir, true);
        assert_eq!(
            remote_port
                .capture_boundary("sess-remote", "turn-0", 1, CheckpointBoundary::BeforeTurn)
                .await,
            None
        );

        let _ = fs::remove_dir_all(&base);
    }
}
