//! Wire and persistence types for the M12 turn-checkpoint / scoped-rewind
//! contract.
//!
//! The IPC-facing structs mirror `src/web-ui/src/features/turn-checkpoint/types.ts`
//! one-to-one. Persistence records carry the additional Git and blob facts the
//! restore engine needs; `TurnCheckpointRecord::summary` projects them back to
//! the wire shape.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// Schema version for `session-workspace-checkpoints.json`.
pub const CHECKPOINT_SCHEMA_VERSION: u32 = 1;

/// `before_turn` describes the workspace at the start of a top-level turn;
/// `after_turn` describes it once the turn settled.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TurnCheckpointBoundary {
    BeforeTurn,
    AfterTurn,
}

impl TurnCheckpointBoundary {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::BeforeTurn => "before",
            Self::AfterTurn => "after",
        }
    }

    pub fn is_before(self) -> bool {
        matches!(self, Self::BeforeTurn)
    }
}

/// `exact` restores every session-touched path, `trackedOnly` restores tracked
/// paths plus recorded untracked files, and `unavailable` is a conversation-only
/// marker that must not promise file restoration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TurnWorkspaceCheckpointQuality {
    Exact,
    TrackedOnly,
    Unavailable,
}

impl TurnWorkspaceCheckpointQuality {
    pub fn allows_file_restore(self) -> bool {
        !matches!(self, Self::Unavailable)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointOmission {
    pub path: String,
    pub reason: String,
}

/// One workspace file captured by a checkpoint.
///
/// `deleted` records a tracked file that was missing from the worktree at
/// capture time; `sha256` is absent only for deletions and unavailable
/// snapshots.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointFileRecord {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    /// Git object id of the captured blob. This is the primary restore handle;
    /// `sha256` protects the content read back from the object database.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blob_oid: Option<String>,
    #[serde(default)]
    pub bytes: u64,
    #[serde(default)]
    pub mode: u32,
    #[serde(default)]
    pub untracked: bool,
    #[serde(default)]
    pub deleted: bool,
}

impl CheckpointFileRecord {
    pub fn content(
        path: impl Into<String>,
        sha256: String,
        blob_oid: String,
        bytes: u64,
        mode: u32,
    ) -> Self {
        Self {
            path: path.into(),
            sha256: Some(sha256),
            blob_oid: Some(blob_oid),
            bytes,
            mode,
            untracked: false,
            deleted: false,
        }
    }

    pub fn deleted(path: impl Into<String>) -> Self {
        Self {
            path: path.into(),
            sha256: None,
            blob_oid: None,
            bytes: 0,
            mode: 0o100644,
            untracked: false,
            deleted: true,
        }
    }
}

/// Persisted workspace state for one turn boundary.
///
/// The Git objects live in the workspace repository under
/// `refs/flint/checkpoints/...`; this struct only records identities and the
/// safe untracked-file blobs copied into session storage.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointSnapshot {
    pub schema_version: u32,
    pub workspace_path: String,
    pub quality: TurnWorkspaceCheckpointQuality,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_head: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkpoint_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkpoint_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index_digest: Option<String>,
    #[serde(default)]
    pub files: Vec<CheckpointFileRecord>,
    #[serde(default)]
    pub omissions: Vec<CheckpointOmission>,
    /// Why file restoration is unavailable. Persisted only; the summary uses
    /// `quality` and never projects this reason as an omitted path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable_reason: Option<String>,
    pub captured_at_ms: u64,
}

impl Default for CheckpointSnapshot {
    fn default() -> Self {
        Self {
            schema_version: CHECKPOINT_SCHEMA_VERSION,
            workspace_path: String::new(),
            quality: TurnWorkspaceCheckpointQuality::Unavailable,
            git_head: None,
            git_branch: None,
            checkpoint_commit: None,
            checkpoint_ref: None,
            index_digest: None,
            files: Vec::new(),
            omissions: Vec::new(),
            unavailable_reason: None,
            captured_at_ms: now_ms(),
        }
    }
}

impl CheckpointSnapshot {
    pub fn unavailable(workspace_path: impl Into<String>, reason: &str) -> Self {
        let path = workspace_path.into();
        Self {
            schema_version: CHECKPOINT_SCHEMA_VERSION,
            workspace_path: path,
            quality: TurnWorkspaceCheckpointQuality::Unavailable,
            git_head: None,
            git_branch: None,
            checkpoint_commit: None,
            checkpoint_ref: None,
            index_digest: None,
            files: Vec::new(),
            omissions: Vec::new(),
            unavailable_reason: Some(reason.to_string()),
            captured_at_ms: now_ms(),
        }
    }
}

/// Full persisted checkpoint record. The IPC surface consumes
/// [`TurnCheckpointSummary`], not this struct.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnCheckpointRecord {
    pub schema_version: u32,
    /// `"<turn_index>-before"` or `"<turn_index>-after"`; also the upsert key.
    pub checkpoint_id: String,
    pub session_id: String,
    pub turn_id: String,
    pub turn_index: u32,
    pub boundary: TurnCheckpointBoundary,
    pub captured_at_ms: u64,
    pub workspace_id: String,
    pub workspace_path: String,
    pub quality: TurnWorkspaceCheckpointQuality,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_head: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkpoint_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkpoint_ref: Option<String>,
    #[serde(default)]
    pub snapshot: CheckpointSnapshot,
}

impl TurnCheckpointRecord {
    pub fn summary(&self) -> TurnCheckpointSummary {
        let omitted_paths: Vec<String> = {
            let mut paths: Vec<String> = self
                .snapshot
                .omissions
                .iter()
                .map(|omission| omission.path.clone())
                .collect();
            paths.sort();
            paths.dedup();
            paths
        };
        TurnCheckpointSummary {
            checkpoint_id: self.checkpoint_id.clone(),
            session_id: self.session_id.clone(),
            turn_id: self.turn_id.clone(),
            turn_index: self.turn_index,
            boundary: self.boundary,
            captured_at_ms: self.captured_at_ms,
            quality: self.quality,
            git_head: self
                .snapshot
                .git_head
                .clone()
                .or_else(|| self.git_head.clone()),
            checkpoint_commit: self
                .snapshot
                .checkpoint_commit
                .clone()
                .or_else(|| self.checkpoint_commit.clone()),
            omitted_paths: if omitted_paths.is_empty() {
                None
            } else {
                Some(omitted_paths)
            },
        }
    }

    pub fn restored_paths(&self) -> Vec<String> {
        self.snapshot
            .files
            .iter()
            .map(|file| file.path.clone())
            .collect()
    }
}

/// Exactly `TurnCheckpointSummary` in the Web UI contract.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnCheckpointSummary {
    pub checkpoint_id: String,
    pub session_id: String,
    pub turn_id: String,
    pub turn_index: u32,
    pub boundary: TurnCheckpointBoundary,
    pub captured_at_ms: u64,
    pub quality: TurnWorkspaceCheckpointQuality,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_head: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkpoint_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub omitted_paths: Option<Vec<String>>,
}

/// Host capabilities consumed by `checkpointApi.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnCheckpointCapabilities {
    /// Whether `rewind_session_to_turn` accepts `workspaceScope: 'conversation'`.
    #[serde(default)]
    pub conversation_only_rewind: bool,
}

impl TurnCheckpointCapabilities {
    /// This backend implements conversation-only truncation itself.
    pub const fn supported() -> Self {
        Self {
            conversation_only_rewind: true,
        }
    }
}

/// Deliverable alias kept for callers that use the short M12 name.
pub type CheckpointCapabilities = TurnCheckpointCapabilities;

/// Exactly `ListTurnCheckpointsRequest` in the Web UI contract.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListTurnCheckpointsRequest {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_path: Option<String>,
}

/// Exactly `ListTurnCheckpointsResult` in the Web UI contract.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListTurnCheckpointsResult {
    pub checkpoints: Vec<TurnCheckpointSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<TurnCheckpointCapabilities>,
}

/// Backend rewind scopes. The Web UI sends a two-value `workspaceScope`; the
/// backend keeps a code-only mode for internal recovery callers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RewindMode {
    CodeOnly,
    ConversationOnly,
    CodeAndConversation,
}

impl RewindMode {
    pub fn restores_workspace(self) -> bool {
        matches!(self, Self::CodeOnly | Self::CodeAndConversation)
    }

    pub fn rewinds_conversation(self) -> bool {
        matches!(self, Self::ConversationOnly | Self::CodeAndConversation)
    }
}

/// Exactly `RewindWorkspaceScope` in the Web UI contract.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RewindWorkspaceScope {
    Conversation,
    ConversationAndWorkspace,
}

impl From<RewindWorkspaceScope> for RewindMode {
    fn from(scope: RewindWorkspaceScope) -> Self {
        match scope {
            RewindWorkspaceScope::Conversation => Self::ConversationOnly,
            RewindWorkspaceScope::ConversationAndWorkspace => Self::CodeAndConversation,
        }
    }
}

/// Backend rewind request. `RewindRequest::from_session_request` adapts the
/// exact Web UI shape.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RewindRequest {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_path: Option<String>,
    pub target_turn_id: String,
    pub mode: RewindMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_storage_turn_index: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_catalog_revision: Option<String>,
}

impl RewindRequest {
    pub fn from_session_request(request: &RewindSessionToTurnRequest) -> Self {
        Self {
            session_id: request.session_id.clone(),
            workspace_id: request.workspace_id.clone(),
            workspace_path: request.workspace_path.clone(),
            target_turn_id: request.target_turn_id.clone(),
            mode: request.workspace_scope.into(),
            expected_storage_turn_index: request.expected_storage_turn_index,
            expected_catalog_revision: request.expected_catalog_revision.clone(),
        }
    }
}

/// Exactly `RewindSessionToTurnRequest` in the Web UI contract.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RewindSessionToTurnRequest {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_path: Option<String>,
    pub target_turn_id: String,
    pub workspace_scope: RewindWorkspaceScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_storage_turn_index: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_catalog_revision: Option<String>,
}

/// Exactly `AgentSessionComposerUpdate` in the Web UI contract.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AgentSessionComposerUpdate {
    Preserve,
    Clear,
    Replace { text: String },
}

impl Default for AgentSessionComposerUpdate {
    fn default() -> Self {
        Self::Preserve
    }
}

/// Exactly `RewindSessionToTurnResult` in the Web UI contract.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "status",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum RewindSessionToTurnResult {
    Completed {
        session_id: String,
        retired_turn_ids: Vec<String>,
        restored_files: Vec<String>,
        composer: AgentSessionComposerUpdate,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        boundary_storage_turn_index: Option<u32>,
        #[serde(default)]
        workspace_checkpoint_truncated: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        undo_snapshot_id: Option<String>,
    },
    RecoveryRequired {
        mutation_id: String,
        affected_files: Vec<String>,
        reason: String,
    },
}

/// Deliverable alias: the backend result is the same tagged union.
pub type RewindResult = RewindSessionToTurnResult;

impl RewindSessionToTurnResult {
    pub fn is_completed(&self) -> bool {
        matches!(self, Self::Completed { .. })
    }

    pub fn undo_snapshot_id(&self) -> Option<&str> {
        match self {
            Self::Completed {
                undo_snapshot_id, ..
            } => undo_snapshot_id.as_deref(),
            Self::RecoveryRequired { .. } => None,
        }
    }
}

/// Capture request used by the turn executor at each boundary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateCheckpointRequest {
    pub session_id: String,
    pub workspace_id: String,
    pub workspace_path: PathBuf,
    pub turn_id: String,
    pub turn_index: u32,
    pub boundary: TurnCheckpointBoundary,
}

/// Pre-rewind safety backup. It is deliberately stored outside the checkpoint
/// index so truncation cannot delete the only undo copy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RewindSafetySnapshot {
    pub snapshot_id: String,
    pub session_id: String,
    pub created_at_ms: u64,
    pub checkpoint: TurnCheckpointRecord,
}

/// Journal written when a file restore fails after mutation started.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RewindRecoveryJournal {
    pub mutation_id: String,
    pub session_id: String,
    pub target_turn_id: String,
    pub target_turn_index: u32,
    pub affected_files: Vec<String>,
    pub reason: String,
    pub created_at_ms: u64,
}

pub fn now_ms() -> u64 {
    let millis = chrono::Utc::now().timestamp_millis();
    millis.max(0) as u64
}
