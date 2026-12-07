//! M12 turn checkpoint and scoped rewind backend.
//!
//! This module is deliberately self-contained: it owns the snapshot engine,
//! per-session index, wire DTOs, and errors. Product assembly registers it with
//! `get_turn_checkpoints` / `rewind_session_to_turn`; see `WIRING.md`.
//!
//! Boundaries:
//! - Git is the snapshot substrate; branch, index, worktree `HEAD`, and reflog
//!   are never mutated. Checkpoint commits live under a hidden ref.
//! - Conversation-only rewind never touches files.
//! - Workspace rewind always captures a safety snapshot before restoring.
//! - A partial restore returns `recovery_required` and leaves truncation to a
//!   later explicit retry.

pub mod git_snapshot;
#[cfg(feature = "workspace-runtime")]
pub mod rewind;
pub mod service;
pub mod store;
pub mod types;

#[cfg(test)]
mod tests;

pub use git_snapshot::{GitSnapshotEngine, GitSnapshotLimits, RestoreOutcome};
#[cfg(feature = "workspace-runtime")]
pub use rewind::{RewindMaintenancePermit, SessionRewindHost};
pub use service::{mode_from_scope, TurnCheckpointService};
pub use store::{CheckpointIndex, CheckpointStore};
pub use types::{
    now_ms, AgentSessionComposerUpdate, CheckpointCapabilities, CheckpointFileRecord,
    CheckpointOmission, CheckpointSnapshot, CreateCheckpointRequest, ListTurnCheckpointsRequest,
    ListTurnCheckpointsResult, RewindMode, RewindRecoveryJournal, RewindRequest, RewindResult,
    RewindSafetySnapshot, RewindSessionToTurnRequest, RewindSessionToTurnResult,
    RewindWorkspaceScope, TurnCheckpointBoundary, TurnCheckpointCapabilities, TurnCheckpointRecord,
    TurnCheckpointSummary, TurnWorkspaceCheckpointQuality, CHECKPOINT_SCHEMA_VERSION,
};

#[derive(Debug, thiserror::Error)]
pub enum CheckpointError {
    #[error("checkpoint io failed for {path}: {source}")]
    Io {
        path: String,
        #[source]
        source: std::io::Error,
    },

    #[error("git operation failed: {0}")]
    Git(#[from] git2::Error),

    #[error("checkpoint json failed: {0}")]
    Json(#[from] serde_json::Error),

    #[error("invalid workspace path: {0}")]
    InvalidPath(String),

    #[error("invalid session id: {0}")]
    InvalidSessionId(String),

    #[error("invalid checkpoint request: {0}")]
    InvalidRequest(String),

    #[error(transparent)]
    Session(#[from] crate::OpenBitFunError),

    #[error("checkpoint blocking task failed: {0}")]
    Worker(String),

    #[error("turn {turn_id} has no checkpoint")]
    TargetTurnNotFound { turn_id: String },

    #[error("workspace checkpoint {checkpoint_id} is unavailable")]
    CheckpointUnavailable { checkpoint_id: String },

    #[error("checkpoint snapshot is incomplete: {reason}")]
    IncompleteSnapshot { reason: String },

    #[error("checkpoint blob is corrupt: {path}")]
    BlobCorrupt { path: String },

    #[error("checkpoint schema {found} is newer than supported schema {supported}")]
    UnsupportedSchema { found: u32, supported: u32 },

    #[error("checkpoint store is corrupt at {path}: {source}")]
    CorruptStore {
        path: String,
        #[source]
        source: serde_json::Error,
    },

    #[error("checkpoint store is corrupt at {path}: {reason}")]
    CorruptIndex { path: String, reason: String },

    #[error("checkpoint store lock is poisoned")]
    LockPoisoned,

    #[error("safety snapshot {snapshot_id} was not found")]
    SafetySnapshotNotFound { snapshot_id: String },

    #[error("expected turn index {expected} but target is {actual}")]
    StaleTarget { expected: u32, actual: u32 },
}
