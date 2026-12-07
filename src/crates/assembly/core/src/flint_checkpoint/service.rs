//! Blocking checkpoint index and Git operations. The session rewind transaction
//! in `rewind.rs` commits dialog history only after the workspace step succeeds.

use super::git_snapshot::{GitSnapshotEngine, RestoreOutcome};
use super::store::{validate_session_id, CheckpointStore};
use super::types::{
    now_ms, AgentSessionComposerUpdate, CheckpointCapabilities, CreateCheckpointRequest,
    ListTurnCheckpointsRequest, ListTurnCheckpointsResult, RewindMode, RewindRecoveryJournal,
    RewindRequest, RewindResult, RewindSafetySnapshot, RewindSessionToTurnResult,
    RewindWorkspaceScope, TurnCheckpointBoundary, TurnCheckpointRecord, TurnCheckpointSummary,
};
use super::CheckpointError;
#[cfg(feature = "agent-runtime")]
use crate::service::workspace_binding::WorkspaceBinding;
use std::path::PathBuf;
#[cfg(feature = "agent-runtime")]
use std::sync::Arc;
use std::sync::Mutex;

#[derive(Debug)]
pub struct TurnCheckpointService {
    store: CheckpointStore,
    engine: GitSnapshotEngine,
    lock: Mutex<()>,
}

#[cfg(feature = "agent-runtime")]
pub(crate) struct TurnCapture {
    service: Arc<TurnCheckpointService>,
    request: CreateCheckpointRequest,
}

#[cfg(feature = "agent-runtime")]
impl TurnCapture {
    pub(crate) async fn capture(&self, boundary: TurnCheckpointBoundary) {
        let service = Arc::clone(&self.service);
        let mut request = self.request.clone();
        request.boundary = boundary;
        let task = tokio::task::spawn_blocking(move || service.create_checkpoint(&request));
        let error = match task.await {
            Ok(Ok(_)) => return,
            Ok(Err(error)) => error.to_string(),
            Err(error) => error.to_string(),
        };
        log::warn!(
            "Failed to capture turn checkpoint: session_id={}, turn_id={}, boundary={}, error={error}",
            self.request.session_id, self.request.turn_id, boundary.as_str(),
        );
    }
}

impl TurnCheckpointService {
    pub fn new(storage_root: PathBuf) -> Self {
        Self {
            store: CheckpointStore::new(storage_root),
            engine: GitSnapshotEngine::default(),
            lock: Mutex::new(()),
        }
    }

    pub fn with_engine(storage_root: PathBuf, engine: GitSnapshotEngine) -> Self {
        Self {
            store: CheckpointStore::new(storage_root),
            engine,
            lock: Mutex::new(()),
        }
    }

    pub fn store(&self) -> &CheckpointStore {
        &self.store
    }

    pub fn capabilities(&self) -> CheckpointCapabilities {
        CheckpointCapabilities::supported()
    }

    pub fn list_checkpoints(
        &self,
        request: &ListTurnCheckpointsRequest,
    ) -> Result<ListTurnCheckpointsResult, CheckpointError> {
        validate_session_id(&request.session_id)?;
        let records = self.store.list_checkpoints(&request.session_id)?;
        let mut records: Vec<TurnCheckpointRecord> = records
            .into_iter()
            .filter(|record| {
                request
                    .workspace_id
                    .as_deref()
                    .map_or(true, |workspace_id| workspace_id == record.workspace_id)
                    && request.workspace_path.as_deref().map_or(true, |path| {
                        same_workspace_path(path, &record.workspace_path)
                    })
            })
            .collect();
        records.sort_by_key(|record| {
            (
                record.turn_index,
                matches!(record.boundary, TurnCheckpointBoundary::AfterTurn),
            )
        });
        let checkpoints = records.into_iter().map(|record| record.summary()).collect();
        Ok(ListTurnCheckpointsResult {
            checkpoints,
            capabilities: Some(self.capabilities()),
        })
    }

    #[cfg(feature = "agent-runtime")]
    pub(crate) fn capture_for_turn(
        self: &Arc<Self>,
        workspace: &WorkspaceBinding,
        session_id: &str,
        turn_id: &str,
        turn_index: usize,
    ) -> Option<TurnCapture> {
        if workspace.is_remote() {
            return None;
        }
        Some(TurnCapture {
            service: Arc::clone(self),
            request: CreateCheckpointRequest {
                session_id: session_id.to_owned(),
                workspace_id: workspace.workspace_id.clone()?,
                workspace_path: workspace.root_path.clone(),
                turn_id: turn_id.to_owned(),
                turn_index: u32::try_from(turn_index).ok()?,
                boundary: TurnCheckpointBoundary::BeforeTurn,
            },
        })
    }

    pub fn create_checkpoint(
        &self,
        request: &CreateCheckpointRequest,
    ) -> Result<TurnCheckpointRecord, CheckpointError> {
        validate_session_id(&request.session_id)?;
        if request.turn_id.is_empty() {
            return Err(CheckpointError::InvalidRequest(
                "turn_id is empty".to_string(),
            ));
        }
        if request.workspace_id.is_empty() {
            return Err(CheckpointError::InvalidRequest(
                "workspace_id is empty".to_string(),
            ));
        }
        let _guard = self
            .lock
            .lock()
            .map_err(|_| CheckpointError::LockPoisoned)?;
        let checkpoint_id = format!("{}-{}", request.turn_index, request.boundary.as_str());
        let snapshot =
            self.engine
                .capture(&request.workspace_path, &request.session_id, &checkpoint_id)?;
        let record = TurnCheckpointRecord {
            schema_version: super::types::CHECKPOINT_SCHEMA_VERSION,
            checkpoint_id,
            session_id: request.session_id.clone(),
            turn_id: request.turn_id.clone(),
            turn_index: request.turn_index,
            boundary: request.boundary,
            captured_at_ms: snapshot.captured_at_ms,
            workspace_id: request.workspace_id.clone(),
            workspace_path: snapshot.workspace_path.clone(),
            quality: snapshot.quality,
            git_head: snapshot.git_head.clone(),
            checkpoint_commit: snapshot.checkpoint_commit.clone(),
            checkpoint_ref: snapshot.checkpoint_ref.clone(),
            snapshot,
        };
        self.store.upsert_checkpoint(record.clone())?;
        Ok(record)
    }

    /// Validate the checkpoint and restore the requested workspace scope. History
    /// and its index are committed by the caller under the session mutation lock.
    pub(super) fn restore_rewind_workspace(
        &self,
        request: &RewindRequest,
    ) -> Result<RewindResult, CheckpointError> {
        validate_session_id(&request.session_id)?;
        if request.target_turn_id.is_empty() {
            return Err(CheckpointError::InvalidRequest(
                "target_turn_id is empty".to_string(),
            ));
        }
        let _guard = self
            .lock
            .lock()
            .map_err(|_| CheckpointError::LockPoisoned)?;
        let records = self.store.list_checkpoints(&request.session_id)?;
        let target = select_target(
            &records,
            &request.target_turn_id,
            request.workspace_id.as_deref(),
            request.workspace_path.as_deref(),
        )?;
        if let Some(expected) = request.expected_storage_turn_index {
            if expected != target.turn_index {
                return Err(CheckpointError::StaleTarget {
                    expected,
                    actual: target.turn_index,
                });
            }
        }
        if !request.mode.restores_workspace() {
            return Ok(RewindSessionToTurnResult::Completed {
                session_id: request.session_id.clone(),
                retired_turn_ids: Vec::new(),
                restored_files: Vec::new(),
                composer: AgentSessionComposerUpdate::Preserve,
                boundary_storage_turn_index: Some(target.turn_index),
                workspace_checkpoint_truncated: false,
                undo_snapshot_id: None,
            });
        }

        if target.boundary != TurnCheckpointBoundary::BeforeTurn
            || !target.quality.allows_file_restore()
            || target.snapshot.checkpoint_commit.is_none()
        {
            return Err(CheckpointError::CheckpointUnavailable {
                checkpoint_id: target.checkpoint_id.clone(),
            });
        }
        let workspace_path = request
            .workspace_path
            .as_deref()
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(&target.workspace_path));
        let safety_id = format!("rewind-{}-{}", now_ms(), short_uuid());
        let safety_snapshot =
            self.engine
                .capture(&workspace_path, &request.session_id, &safety_id)?;
        if !safety_snapshot.quality.allows_file_restore() {
            return Err(CheckpointError::CheckpointUnavailable {
                checkpoint_id: target.checkpoint_id.clone(),
            });
        }
        let safety_record = TurnCheckpointRecord {
            schema_version: super::types::CHECKPOINT_SCHEMA_VERSION,
            checkpoint_id: safety_id.clone(),
            session_id: request.session_id.clone(),
            turn_id: target.turn_id.clone(),
            turn_index: target.turn_index,
            boundary: TurnCheckpointBoundary::BeforeTurn,
            captured_at_ms: safety_snapshot.captured_at_ms,
            workspace_id: target.workspace_id.clone(),
            workspace_path: safety_snapshot.workspace_path.clone(),
            quality: safety_snapshot.quality,
            git_head: safety_snapshot.git_head.clone(),
            checkpoint_commit: safety_snapshot.checkpoint_commit.clone(),
            checkpoint_ref: safety_snapshot.checkpoint_ref.clone(),
            snapshot: safety_snapshot,
        };
        self.store.save_safety_snapshot(&RewindSafetySnapshot {
            snapshot_id: safety_id.clone(),
            session_id: request.session_id.clone(),
            created_at_ms: now_ms(),
            checkpoint: safety_record,
        })?;

        let outcome = match self.engine.restore(&workspace_path, &target.snapshot) {
            Ok(outcome) => outcome,
            Err(error) => {
                return Ok(self.rewind_recovery(
                    request,
                    target.turn_index,
                    target.restored_paths(),
                    error.to_string(),
                ))
            }
        };

        Ok(RewindSessionToTurnResult::Completed {
            session_id: request.session_id.clone(),
            retired_turn_ids: Vec::new(),
            restored_files: outcome.restored_files,
            composer: AgentSessionComposerUpdate::Preserve,
            boundary_storage_turn_index: Some(target.turn_index),
            workspace_checkpoint_truncated: false,
            undo_snapshot_id: Some(safety_id),
        })
    }

    pub(super) fn rewind_recovery(
        &self,
        request: &RewindRequest,
        turn_index: u32,
        affected_files: Vec<String>,
        mut reason: String,
    ) -> RewindResult {
        let mutation_id = uuid::Uuid::new_v4().to_string();
        if let Err(error) = self.store.save_recovery_journal(&RewindRecoveryJournal {
            mutation_id: mutation_id.clone(),
            session_id: request.session_id.clone(),
            target_turn_id: request.target_turn_id.clone(),
            target_turn_index: turn_index,
            affected_files: affected_files.clone(),
            reason: reason.clone(),
            created_at_ms: now_ms(),
        }) {
            reason.push_str(&format!("; recovery journal could not be written: {error}"));
        }
        RewindSessionToTurnResult::RecoveryRequired {
            mutation_id,
            affected_files,
            reason,
        }
    }

    pub fn truncate_after_turn(
        &self,
        session_id: &str,
        turn_index: u32,
    ) -> Result<Vec<TurnCheckpointSummary>, CheckpointError> {
        validate_session_id(session_id)?;
        let _guard = self
            .lock
            .lock()
            .map_err(|_| CheckpointError::LockPoisoned)?;
        let removed = self.store.truncate_at_or_after(session_id, turn_index)?;
        Ok(removed.into_iter().map(|record| record.summary()).collect())
    }

    pub fn restore_safety_snapshot(
        &self,
        session_id: &str,
        snapshot_id: &str,
    ) -> Result<RestoreOutcome, CheckpointError> {
        validate_session_id(session_id)?;
        let _guard = self
            .lock
            .lock()
            .map_err(|_| CheckpointError::LockPoisoned)?;
        let safety = self.store.load_safety_snapshot(session_id, snapshot_id)?;
        let workspace = PathBuf::from(&safety.checkpoint.workspace_path);
        self.engine.restore(&workspace, &safety.checkpoint.snapshot)
    }

    pub fn recovery_journals(
        &self,
        session_id: &str,
    ) -> Result<Vec<RewindRecoveryJournal>, CheckpointError> {
        validate_session_id(session_id)?;
        self.store.load_recovery_journals(session_id)
    }
}

fn select_target<'a>(
    records: &'a [TurnCheckpointRecord],
    turn_id: &str,
    workspace_id: Option<&str>,
    workspace_path: Option<&str>,
) -> Result<&'a TurnCheckpointRecord, CheckpointError> {
    records
        .iter()
        .find(|record| {
            record.turn_id == turn_id
                && record.boundary == TurnCheckpointBoundary::BeforeTurn
                && workspace_id.is_none_or(|value| record.workspace_id == value)
                && workspace_path
                    .is_none_or(|value| same_workspace_path(value, &record.workspace_path))
        })
        .ok_or_else(|| CheckpointError::TargetTurnNotFound {
            turn_id: turn_id.to_string(),
        })
}

fn short_uuid() -> String {
    uuid::Uuid::new_v4()
        .simple()
        .to_string()
        .chars()
        .take(12)
        .collect()
}

pub(super) fn same_workspace_path(requested: &str, recorded: &str) -> bool {
    if requested == recorded {
        return true;
    }
    match (
        std::fs::canonicalize(requested),
        std::fs::canonicalize(recorded),
    ) {
        (Ok(requested), Ok(recorded)) => requested == recorded,
        _ => false,
    }
}

/// Explicitly documented mapping used by the Tauri command layer: the UI only
/// sends two scopes, so `conversation` never silently restores files.
pub fn mode_from_scope(scope: RewindWorkspaceScope) -> RewindMode {
    scope.into()
}
