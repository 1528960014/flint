//! Error types for the Flint Memory 2.0 core.
//!
//! Every failure carries the owning path or command so a caller can surface an
//! actionable message instead of a generic "memory unavailable" state. Memory
//! 2.0 treats Markdown as the source of truth, so index and snapshot failures
//! must never be reported as data loss.

use std::path::PathBuf;

use thiserror::Error;

pub type MemoryResult<T> = Result<T, MemoryError>;

#[derive(Debug, Error)]
pub enum MemoryError {
    #[error("Failed to {action} {path:?}: {source}")]
    Io {
        action: &'static str,
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },

    #[error("Memory index error: {0}")]
    Index(#[from] rusqlite::Error),

    #[error("Memory serialization error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("Invalid memory entry: {0}")]
    InvalidEntry(String),

    #[error("Memory entry not found: {0}")]
    NotFound(String),

    #[error("Memory entry {id} is read-only because it comes from {origin}")]
    ReadOnlySource { id: String, origin: String },

    #[error("Memory entry {id} was superseded by {superseded_by}; edit the current entry instead")]
    Superseded { id: String, superseded_by: String },

    #[error("Memory embedding is unavailable: {reason}")]
    EmbeddingUnavailable { reason: String },

    #[error("Memory embedding provider rejected the request (HTTP {status}): {body}")]
    EmbeddingRejected { status: u16, body: String },

    #[error("Memory embedding request failed: {reason}")]
    EmbeddingTransport { reason: String },

    #[error("Memory embedding response was invalid: {reason}")]
    EmbeddingResponse { reason: String },

    #[error("Memory snapshot repository is unavailable at {path:?}: {reason}")]
    SnapshotUnavailable { path: PathBuf, reason: String },

    #[error("Memory snapshot command `{command}` failed (exit {code}): {stderr}")]
    SnapshotCommand {
        command: String,
        code: i32,
        stderr: String,
    },

    #[error("Memory snapshot commit {commit_id} was not found in any memory scope")]
    SnapshotCommitNotFound { commit_id: String },

    #[error("Memory rollback of {commit_id} conflicted with later snapshots; nothing was changed: {stderr}")]
    SnapshotRollbackConflict { commit_id: String, stderr: String },

    #[error("Memory storage is unavailable: {0}")]
    Unavailable(String),

    #[error("Memory access denied by policy: {0}")]
    PolicyDenied(String),

    #[error("Memory operation failed: {0}")]
    Other(String),
}

impl MemoryError {
    pub fn io(
        action: &'static str,
        path: impl AsRef<std::path::Path>,
        source: std::io::Error,
    ) -> Self {
        Self::Io {
            action,
            path: path.as_ref().to_path_buf(),
            source,
        }
    }

    /// True when the failure is environmental and the caller may fall back to
    /// lexical retrieval without hiding a memory write failure.
    pub fn is_retrieval_degradation(&self) -> bool {
        matches!(
            self,
            Self::EmbeddingUnavailable { .. }
                | Self::EmbeddingRejected { .. }
                | Self::EmbeddingTransport { .. }
                | Self::EmbeddingResponse { .. }
        )
    }
}
