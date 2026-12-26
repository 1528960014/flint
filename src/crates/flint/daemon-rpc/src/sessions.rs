//! Local-disk Session Persistence store and JSON-RPC command pack for `flint-daemon`.
//!
//! Mirrors the wire contracts of:
//! - `src/web-ui/src/infrastructure/api/service-api/SessionAPI.ts`
//! - `src/apps/desktop/src/api/session_api.rs`
//! - `src/apps/desktop/src/api/session_storage_directory.rs`
//! - `src/apps/desktop/src/api/agentic_api.rs` (session lifecycle CRUD & title updates)
//!
//! Storage layout under `<root_dir>` (default `<FLINT_DATA_DIR>/sessions`):
//! ```text
//! <root_dir>/
//!   scopes.json
//!   workspaces/
//!     <bucket_key>/
//!       index.json
//!       <session_id>/
//!         metadata.json
//!         turns/
//!           turn-0000.json
//!           turn-0001.json
//! ```

mod compaction;
mod tool_results;
mod turn_recovery;
pub(crate) use compaction::compression_counts;
use compaction::project_kernel_compactions;
use turn_recovery::HistoryRepair;

use crate::chat_ai::BoundedLruMap;
use crate::config::{
    atomic_write_json, legacy_local_workspace_sessions_dir, legacy_remote_workspace_sessions_dir,
    local_workspace_runtime_key_for_path, normalize_remote_workspace_path,
    remote_workspace_runtime_key, resolve_flint_data_dir, ssh_workspace_identity_host,
    unwrap_request, FlintStorageRoots,
};
use crate::{DaemonEventBus, DaemonRouter};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex as StdMutex, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::Mutex;

const SESSION_STORAGE_SCHEMA_VERSION: u32 = 2;
const DEFAULT_SEARCH_LIMIT: usize = 40;
const MAX_SEARCH_LIMIT: usize = 100;
const DEFAULT_REFERENCEABLE_LIMIT: usize = 30;
const MAX_REFERENCEABLE_LIMIT: usize = 30;
const MAX_ACTIVITY_BATCH_IDS: usize = 128;
const DEFAULT_PAGE_LIMIT: usize = 20;
pub(crate) const SESSION_VIEW_TOOL_RESULT_TOTAL_CHAR_BUDGET: usize = 512 * 1024;
pub(crate) const SESSION_VIEW_TOOL_RESULT_STRING_CHAR_LIMIT: usize = 16 * 1024;
const SESSION_VIEW_TRUNCATED_MARKER: &str = "\n... Output truncated for session preview";
const SESSION_VIEW_OMITTED_MARKER: &str = "Output omitted from session preview";
const BRANCH_EXCLUDED_TAGS: &[&str] = &["btw", "review", "deep_review", "miniapp", "subagent"];
const LINEAGE_CUSTOM_METADATA_KEYS: &[&str] = &[
    "kind",
    "parentSessionId",
    "parentRequestId",
    "parentDialogTurnId",
    "parentTurnIndex",
    "parentToolCallId",
    "subagentType",
];

static SESSION_ID_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Clone)]
struct CachedMetadataEntry {
    modified: Option<SystemTime>,
    len: u64,
    metadata: Arc<SessionMetadata>,
}

#[derive(Clone)]
struct CachedBucketEntry {
    cached_at: Instant,
    dir_modified: Option<SystemTime>,
    index_modified: Option<SystemTime>,
    index_len: u64,
    sessions: Vec<Weak<SessionMetadata>>,
}

const SESSION_BUCKET_CACHE_TTL: Duration = Duration::from_secs(2);
const SESSION_METADATA_CACHE_MAX_ENTRIES: usize = 2048;
// Admission uses the already available file length, not a second JSON encode.
// Large custom metadata is returned normally but never pinned by either cache.
const MAX_CACHEABLE_METADATA_BYTES: u64 = 32 * 1024;
const MAX_CACHED_BUCKETS: usize = 16;

type MetadataCache = BoundedLruMap<PathBuf, CachedMetadataEntry>;
static SESSION_METADATA_CACHE: LazyLock<StdMutex<MetadataCache>> =
    LazyLock::new(|| StdMutex::new(MetadataCache::new(SESSION_METADATA_CACHE_MAX_ENTRIES)));

type BucketCache = BoundedLruMap<PathBuf, CachedBucketEntry>;
static SESSION_BUCKET_CACHE: LazyLock<StdMutex<BucketCache>> =
    LazyLock::new(|| StdMutex::new(BucketCache::new(MAX_CACHED_BUCKETS)));

fn cache_metadata(cache: &mut MetadataCache, path: PathBuf, entry: CachedMetadataEntry) {
    if entry.len > MAX_CACHEABLE_METADATA_BYTES {
        cache.remove(&path);
    } else if let Some(slot) = cache.get_mut(&path) {
        // Updating an index of existing rows must not scan/reorder the FIFO per row.
        *slot = entry;
    } else {
        cache.insert(path, entry);
    }
}

fn cached_bucket_rows(
    cache: &mut BucketCache,
    path: &Path,
    dir_modified: Option<SystemTime>,
    index_modified: Option<SystemTime>,
    index_len: u64,
) -> Option<Vec<Arc<SessionMetadata>>> {
    cache.retain(|_, bucket| bucket.cached_at.elapsed() < SESSION_BUCKET_CACHE_TTL);
    let hit = cache.get(path)?;
    if hit.dir_modified != dir_modified || hit.index_modified != index_modified || hit.index_len != index_len {
        return None;
    }
    hit.sessions.iter().map(Weak::upgrade).collect()
}

fn invalidate_bucket_cache(bucket_dir: &Path) {
    if let Ok(mut guard) = SESSION_BUCKET_CACHE.lock() {
        guard.remove(bucket_dir);
    }
    if let Ok(mut counts) = NAVIGATION_COUNTS.lock() {
        counts.remove(bucket_dir);
    }
}

fn file_stamp(path: &Path) -> Option<(Option<SystemTime>, u64)> {
    fs::metadata(path)
        .ok()
        .map(|meta| (meta.modified().ok(), meta.len()))
}

/// Resolves the default sessions root directory (`<FLINT_DATA_DIR>/sessions`).
pub fn resolve_sessions_root_dir() -> PathBuf {
    resolve_flint_data_dir().join("sessions")
}

fn default_schema_version() -> u32 {
    SESSION_STORAGE_SCHEMA_VERSION
}

fn default_agent_type() -> String {
    "Standard".to_string()
}

fn default_is_markdown() -> bool {
    true
}

fn is_false(value: &bool) -> bool {
    !*value
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn generate_session_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = SESSION_ID_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("session-{nanos:x}-{}-{seq}", std::process::id())
}

fn fnv1a_64_hex(input: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in input.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

/// Legacy room transcripts may still be present in ordinary storage after an upgrade.
/// Reserve their namespace even on a cold start, including on case-insensitive filesystems.
pub(crate) fn is_collab_session_id(id: &str) -> bool {
    id.trim()
        .get(.."collab_".len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("collab_"))
}

/// Only ordinary sessions may enter the persistence and RPC paths.
pub fn validate_session_id(session_id: &str) -> Result<(), String> {
    openbitfun_core_types::validate_session_id(session_id)?;
    if is_collab_session_id(session_id) {
        return Err("Reserved collab session ID".into());
    }
    Ok(())
}

fn normalize_path_key(
    workspace_path: &str,
    remote_connection_id: Option<&str>,
    remote_ssh_host: Option<&str>,
) -> String {
    let trimmed = workspace_path.trim().trim_end_matches(['/', '\\']);
    let normalized_path = if remote_connection_id.is_some() || remote_ssh_host.is_some() {
        let slashed = trimmed.replace('\\', "/");
        if slashed.is_empty() && workspace_path.trim().starts_with('/') {
            "/".to_string()
        } else {
            slashed
        }
    } else {
        #[cfg(target_os = "windows")]
        {
            trimmed.replace('/', "\\").to_ascii_lowercase()
        }
        #[cfg(not(target_os = "windows"))]
        {
            if trimmed.is_empty() && workspace_path.trim().starts_with('/') {
                "/".to_string()
            } else {
                trimmed.to_string()
            }
        }
    };

    match (remote_connection_id, remote_ssh_host) {
        (None, None) => format!("local:{normalized_path}"),
        (conn, host) => format!(
            "remote:{}:{}:{normalized_path}",
            conn.unwrap_or_default(),
            host.unwrap_or_default()
        ),
    }
}

fn safe_bucket_name_for_workspace_id(workspace_id: &str) -> String {
    let trimmed = workspace_id.trim();
    let is_safe_literal = !trimmed.is_empty()
        && trimmed.len() <= 64
        && trimmed != "."
        && trimmed != ".."
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'));
    if is_safe_literal {
        format!("id-{trimmed}")
    } else {
        format!("id-{}", fnv1a_64_hex(trimmed))
    }
}

fn bucket_name_for_path_key(path_key: &str) -> String {
    format!("path-{}", fnv1a_64_hex(path_key))
}

fn workspace_label_from_path(workspace_path: &str, workspace_id: &str) -> String {
    let trimmed = workspace_path.trim().trim_end_matches(['/', '\\']);
    if !trimmed.is_empty() {
        if let Some(name) = Path::new(trimmed)
            .file_name()
            .and_then(|value| value.to_str())
            .filter(|value| !value.is_empty())
        {
            return name.to_string();
        }
        return trimmed.to_string();
    }
    workspace_id.to_string()
}

// ============================================================================
// Wire DTOs (matching SessionAPI.ts, session-history.ts, session_api.rs, agentic_api.rs)
// ============================================================================

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum SessionKind {
    #[default]
    Standard,
    Subagent,
    EphemeralChild,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ArchiveTransition {
    Updated,
    AlreadyInTargetState,
    SkippedActive,
    Missing,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeleteSessionSubtreeResult {
    pub deleted_ids: Vec<String>,
    pub missing: bool,
}

/// Extracts parent session ID from both modern `relationship.parentSessionId`
/// and legacy `customMetadata.parentSessionId` / `customMetadata.parent_session_id`.
fn extract_parent_session_id(meta: &SessionMetadata) -> Option<&str> {
    meta.relationship
        .as_ref()
        .and_then(|rel| rel.parent_session_id.as_deref())
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .or_else(|| {
            meta.custom_metadata
                .as_ref()
                .and_then(|cm| {
                    cm.get("parentSessionId")
                        .or_else(|| cm.get("parent_session_id"))
                })
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|p| !p.is_empty())
        })
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum SessionStatus {
    #[default]
    Active,
    Archived,
    Completed,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SessionRelationshipKind {
    Btw,
    Review,
    DeepReview,
    Miniapp,
    Subagent,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct SessionRelationship {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<SessionRelationshipKind>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "parent_session_id"
    )]
    pub parent_session_id: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "parent_request_id"
    )]
    pub parent_request_id: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "parent_dialog_turn_id"
    )]
    pub parent_dialog_turn_id: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "parent_turn_index"
    )]
    pub parent_turn_index: Option<usize>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "parent_tool_call_id"
    )]
    pub parent_tool_call_id: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "subagent_type"
    )]
    pub subagent_type: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "continuation_policy"
    )]
    pub continuation_policy: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum TurnStatus {
    #[serde(alias = "in_progress", alias = "inProgress")]
    InProgress,
    #[default]
    Completed,
    Error,
    #[serde(alias = "canceled")]
    Cancelled,
}

/// Terminal semantics shared by live kernel events and durable receipt recovery.
#[derive(Debug, Clone, Copy)]
pub(crate) enum NativeTurnOutcome {
    Complete,
    MaxRounds,
    MaxCost,
    TimedOut,
    Cancelled,
    Failed,
}

impl NativeTurnOutcome {
    pub(crate) fn from_kernel_status(status: &str) -> Option<Self> {
        Some(match status {
            "completed" => Self::Complete,
            "stopped_max_turns" => Self::MaxRounds,
            "stopped_max_cost" => Self::MaxCost,
            "timed_out" => Self::TimedOut,
            "cancelled" => Self::Cancelled,
            "error" | "failed" | "aborted" | "context_full" => Self::Failed,
            _ => return None,
        })
    }

    pub(crate) fn status(self) -> TurnStatus {
        match self {
            Self::Cancelled => TurnStatus::Cancelled,
            Self::Failed => TurnStatus::Error,
            _ => TurnStatus::Completed,
        }
    }

    pub(crate) fn finish_reason(self) -> &'static str {
        match self {
            Self::Complete => "complete",
            Self::MaxRounds => "max_rounds",
            Self::MaxCost => "stopped_max_cost",
            Self::TimedOut => "timed_out",
            Self::Cancelled => "cancelled",
            Self::Failed => "error",
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct NativeTurnSettlement {
    outcome: NativeTurnOutcome,
    end_time: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum DialogTurnKind {
    #[default]
    UserDialog,
    ManualCompaction,
    LocalCommand,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionLastTurn {
    #[serde(default, alias = "turn_id")]
    pub turn_id: String,
    #[serde(default, alias = "turn_index")]
    pub turn_index: usize,
    #[serde(default)]
    pub status: TurnStatus,
    #[serde(default, skip_serializing_if = "Option::is_none", alias = "end_time")]
    pub end_time: Option<u64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "execution_generation"
    )]
    pub execution_generation: Option<u32>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "recovery_pending"
    )]
    pub recovery_pending: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMetadata {
    #[serde(alias = "session_id")]
    pub session_id: String,
    #[serde(default, alias = "session_name")]
    pub session_name: String,
    #[serde(default = "default_agent_type", alias = "agent_type")]
    pub agent_type: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "last_user_dialog_agent_type"
    )]
    pub last_user_dialog_agent_type: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "last_submitted_agent_type"
    )]
    pub last_submitted_agent_type: Option<String>,
    #[serde(default, alias = "session_kind")]
    pub session_kind: SessionKind,
    #[serde(default, alias = "model_name")]
    pub model_name: String,
    #[serde(default, alias = "created_at")]
    pub created_at: u64,
    #[serde(default, alias = "last_active_at")]
    pub last_active_at: u64,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "last_finished_at"
    )]
    pub last_finished_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none", alias = "last_turn")]
    pub last_turn: Option<SessionLastTurn>,
    #[serde(default, alias = "turn_count")]
    pub turn_count: usize,
    #[serde(default, alias = "message_count")]
    pub message_count: usize,
    #[serde(default, alias = "tool_call_count")]
    pub tool_call_count: usize,
    #[serde(default)]
    pub status: SessionStatus,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "custom_metadata"
    )]
    pub custom_metadata: Option<Value>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "current_context_usage"
    )]
    pub current_context_usage: Option<Value>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "session_relationship",
        alias = "sessionRelationship"
    )]
    pub relationship: Option<SessionRelationship>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub todos: Option<Value>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "review_action_state"
    )]
    pub review_action_state: Option<Value>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "workspace_id"
    )]
    pub workspace_id: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "project_workspace_id"
    )]
    pub project_workspace_id: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "workspace_path"
    )]
    pub workspace_path: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "project_workspace_path"
    )]
    pub project_workspace_path: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "remote_connection_id"
    )]
    pub remote_connection_id: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "remote_ssh_host"
    )]
    pub remote_ssh_host: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "workspace_hostname"
    )]
    pub workspace_hostname: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "unread_completion"
    )]
    pub unread_completion: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "needs_user_attention"
    )]
    pub needs_user_attention: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// Kernel tool children and automatically allocated L0 workers have their own
/// namespaces. L1 delegations (including reused user sessions) do not.
pub(crate) fn is_internal_runtime_session_id(id: &str) -> bool {
    is_collab_session_id(id)
        || id == "_collab_isolated"
        || flint_harness::extensions::SubagentLinkInfo::is_kernel_child_id(id)
        || id.strip_prefix("flint-worker-wrk_").is_some_and(|s|
            s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        // WorkerStart may accept a caller-assigned worker id. Only its
        // automatically allocated *session* uses this reserved namespace.
        || id.strip_prefix("flint-bg-worker-").is_some_and(|s| !s.is_empty())
}

/// Resolve the on-disk kernel session directory for `sid`.
/// Top-level sessions live directly under `<kernel_root>/<sid>`, while in-process subagent
/// child sessions (`flint-subagent-*`) live under `<kernel_root>/<parent_sid>/subagents/<sid>`.
pub(crate) fn resolve_kernel_session_dir(
    kernel_root: Option<&Path>,
    sid: &str,
    parent_sid_hint: Option<&str>,
) -> Option<PathBuf> {
    let root = kernel_root?;
    let direct = root.join(sid);
    if direct.is_dir() || !flint_harness::extensions::SubagentLinkInfo::is_kernel_child_id(sid) {
        return Some(direct);
    }
    if let Some(parent) = parent_sid_hint
        .map(str::trim)
        .filter(|p| !p.is_empty() && validate_session_id(p).is_ok())
    {
        let nested = root.join(parent).join("subagents").join(sid);
        if nested.is_dir() {
            return Some(nested);
        }
    }
    if let Ok(entries) = std::fs::read_dir(root) {
        for entry in entries.flatten() {
            let candidate = entry.path().join("subagents").join(sid);
            if candidate.is_dir() {
                return Some(candidate);
            }
        }
    }
    Some(direct)
}

impl SessionMetadata {
    fn visible_in_navigation(&self) -> bool {
        self.status != SessionStatus::Archived && self.published_in_history()
    }

    fn published_in_history(&self) -> bool {
        !self.is_hidden_from_user_lists() && !self.is_unpublished_draft()
    }

    fn has_legacy_generated_image_title(&self) -> bool {
        self.session_name == "[Image]"
            && self.custom_metadata.as_ref().is_some_and(|c| {
                c.get("titleSource").and_then(Value::as_str) == Some("generated")
                    && matches!(c.get("titleUserEdited"), None | Some(Value::Bool(false)))
            })
    }

    fn has_default_title(&self) -> bool {
        let custom = self.custom_metadata.as_ref();
        custom
            .and_then(|v| v.get("titleUserEdited"))
            .and_then(Value::as_bool)
            != Some(true)
            && (matches!(
                self.session_name.trim(),
                "" | "New Session" | "New session" | "新会话" | "新會話"
            ) || custom
                .and_then(|v| v.get("titleKey"))
                .and_then(Value::as_str)
                == Some("flow-chat:session.new")
                && custom
                    .and_then(|v| v.pointer("/titleParams/defaultTitleText"))
                    .and_then(Value::as_str)
                    == Some(self.session_name.as_str()))
    }

    /// A create ACK reserves a durable ID for retries, defaults and routing;
    /// it does not publish an untouched draft into user history. Don't mistake
    /// a named delegation, a branch/import, or a rolled-back conversation for a draft.
    fn is_unpublished_draft(&self) -> bool {
        self.status == SessionStatus::Active
            && self.session_kind == SessionKind::Standard
            && self.turn_count == 0
            && self.message_count == 0
            && self.tool_call_count == 0
            && self.tags.is_empty()
            && self.todos.as_ref().is_none_or(|v| {
                v.is_null() || v.as_array().is_some_and(Vec::is_empty)
            })
            && self.review_action_state.as_ref().is_none_or(Value::is_null)
            && self.extra.get("executionTarget").is_none_or(|v| {
                v.is_null() || v.get("kind").and_then(Value::as_str) == Some("local")
            })
            && self.last_turn.is_none()
            && self.last_finished_at.is_none()
            && self.last_submitted_agent_type.is_none()
            && self.last_user_dialog_agent_type.is_none()
            && self.unread_completion.is_none()
            && self.needs_user_attention.is_none()
            && self.relationship.is_none()
            && self.parent_session_id().is_none()
            && self.source_id() == "openbitfun"
            && !self.custom_metadata.as_ref().is_some_and(|c| {
                c.get("forkOrigin").is_some_and(|v| !v.is_null())
                    || c.get("externalBranchOf").is_some_and(|v| !v.is_null())
                    || c.get("lastFinishedAt").and_then(Value::as_u64).is_some()
            })
            && self.has_default_title()
    }

    pub(crate) fn is_subagent(&self) -> bool {
        self.session_kind == SessionKind::Subagent
            || self.relationship.as_ref().and_then(|rel| rel.kind.as_ref())
                == Some(&SessionRelationshipKind::Subagent)
            || is_internal_runtime_session_id(&self.session_id)
            || self.extra.get("isSubagent").and_then(Value::as_bool) == Some(true)
            || self.custom_metadata.as_ref().is_some_and(|custom| {
                custom.get("kind").and_then(Value::as_str) == Some("subagent")
                    || custom.get("isSubagent").and_then(Value::as_bool) == Some(true)
            })
    }

    fn is_hidden_from_user_lists(&self) -> bool {
        is_collab_session_id(&self.session_id)
            || self.is_subagent() || self.session_kind == SessionKind::EphemeralChild
            || self.extra.get("hidden").and_then(Value::as_bool) == Some(true)
            || self.custom_metadata.as_ref().and_then(|c| c.get("hidden"))
                .and_then(Value::as_bool) == Some(true)
    }

    /// Returns `true` when this persisted session is a regular, non-archived user
    /// conversation eligible for binding to WeChat (`weixin_bind_session`) or
    /// reusing for inbound WeChat turns.
    pub(crate) fn is_weixin_bindable(&self) -> bool {
        if self.status == SessionStatus::Archived {
            return false;
        }
        if self.session_kind != SessionKind::Standard {
            return false;
        }
        if self.is_hidden_from_user_lists() || self.relationship.is_some() {
            return false;
        }
        if is_weixin_excluded_session_id(&self.session_id) {
            return false;
        }
        let meta_sources = [
            self.custom_metadata
                .as_ref()
                .and_then(|c| c.get("source"))
                .and_then(Value::as_str),
            self.custom_metadata
                .as_ref()
                .and_then(|c| c.get("kind"))
                .and_then(Value::as_str),
            self.custom_metadata
                .as_ref()
                .and_then(|c| c.get("origin"))
                .and_then(Value::as_str),
            self.extra.get("source").and_then(Value::as_str),
            self.extra.get("kind").and_then(Value::as_str),
            self.extra.get("origin").and_then(Value::as_str),
        ];
        for src in meta_sources.into_iter().flatten() {
            if is_weixin_background_source(src) {
                return false;
            }
        }
        true
    }

    fn normalize_kernel_child_kind(&mut self) {
        if is_internal_runtime_session_id(&self.session_id) {
            self.session_kind = SessionKind::Subagent;
        }
    }

    fn parent_session_id(&self) -> Option<String> {
        if let Some(parent) = self
            .relationship
            .as_ref()
            .and_then(|rel| rel.parent_session_id.as_deref())
            .map(str::trim)
            .filter(|v| !v.is_empty())
        {
            return Some(parent.to_string());
        }
        self.custom_metadata
            .as_ref()
            .and_then(|custom| custom.get("parentSessionId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string)
    }

    fn catalog_parent_id(&self) -> Option<String> {
        if let Some(kind) = self.relationship.as_ref().and_then(|rel| rel.kind.as_ref()) {
            if !matches!(
                kind,
                SessionRelationshipKind::Btw
                    | SessionRelationshipKind::Review
                    | SessionRelationshipKind::DeepReview
            ) {
                return None;
            }
            return self
                .relationship
                .as_ref()
                .and_then(|rel| rel.parent_session_id.as_deref())
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string);
        }
        let kind = self
            .custom_metadata
            .as_ref()
            .and_then(|custom| custom.get("kind"))
            .and_then(Value::as_str);
        if matches!(kind, Some("review" | "deep_review")) {
            return self
                .custom_metadata
                .as_ref()
                .and_then(|custom| custom.get("parentSessionId"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string);
        }
        None
    }

    fn source_id(&self) -> &str {
        self.custom_metadata
            .as_ref()
            .and_then(|custom| custom.get("importedFrom"))
            .and_then(Value::as_str)
            .filter(|v| !v.is_empty())
            .unwrap_or("openbitfun")
    }

    /// Mirrors `openbitfun_services_core::session::SessionMetadata::normalize_legacy_imported_agent_type`.
    pub(crate) fn normalize_legacy_imported_agent_type(&mut self) {
        if self.agent_type != "primary" || self.session_kind != SessionKind::Standard {
            return;
        }
        let Some(custom) = self.custom_metadata.as_ref() else {
            return;
        };
        if custom
            .get("provider")
            .and_then(Value::as_str)
            .is_some_and(|provider| !provider.is_empty())
        {
            return;
        }
        let has_import_identity = |value: &Value, ecosystem_key: &str| {
            matches!(
                value.get(ecosystem_key).and_then(Value::as_str),
                Some("codex" | "zcode")
            ) && value
                .get("sourceSessionId")
                .and_then(Value::as_str)
                .is_some_and(|id| !id.is_empty())
        };
        if has_import_identity(custom, "importedFrom")
            || custom
                .get("externalBranchOf")
                .is_some_and(|source| has_import_identity(source, "ecosystemId"))
        {
            self.agent_type = "Standard".to_string();
        }
    }

    /// Mirrors `openbitfun_services_core::session::SessionMetadata::normalize_acp_agent_binding`.
    pub(crate) fn normalize_acp_agent_binding(&mut self) {
        let trimmed = self.agent_type.trim();
        let resolved = if trimmed.starts_with("acp:") {
            Some(trimmed.to_string())
        } else {
            acp_agent_type_from_custom_metadata(self.custom_metadata.as_ref(), trimmed)
        };
        let Some(resolved) = resolved else {
            return;
        };
        if self.agent_type != resolved {
            self.agent_type = resolved;
        }
        if self.model_name.trim().is_empty() || self.model_name == "primary" {
            if let Some(model_id) =
                acp_model_id_from_custom_metadata(self.custom_metadata.as_ref())
            {
                self.model_name = model_id;
            }
        }
    }

    /// Mirrors `openbitfun_services_core::session::SessionMetadata::normalize_legacy_model_selector`.
    pub(crate) fn normalize_legacy_model_selector(&mut self) {
        let external_provider = self
            .custom_metadata
            .as_ref()
            .and_then(|custom| custom.get("provider"))
            .and_then(Value::as_str)
            .is_some_and(|provider| !provider.is_empty());
        if self.model_name == "auto" && !self.agent_type.starts_with("acp:") && !external_provider {
            self.model_name = "primary".to_string();
        }
    }

    /// Applies read-only metadata compatibility normalizations in memory, matching
    /// `SessionMetadataStore`'s `compatible_metadata` / `compatible_metadata_list`.
    pub(crate) fn normalize_read_compatibility(&mut self) {
        if self.session_name.trim().is_empty() {
            if let Some(title) = self.extra.get("title").and_then(Value::as_str) {
                self.session_name = title.to_owned();
            }
        }
        self.normalize_kernel_child_kind();
        self.normalize_legacy_imported_agent_type();
        self.normalize_acp_agent_binding();
        self.normalize_legacy_model_selector();
    }
}

fn acp_agent_type_from_custom_metadata(
    custom: Option<&Value>,
    current_agent_type: &str,
) -> Option<String> {
    let custom = custom?;
    let client_id = custom
        .get("acpClientId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())?;
    let is_acp_provider = custom.get("provider").and_then(Value::as_str) == Some("acp");
    let is_downgraded_or_empty =
        current_agent_type.is_empty() || current_agent_type.eq_ignore_ascii_case("Standard");
    if is_acp_provider || is_downgraded_or_empty {
        Some(format!("acp:{client_id}"))
    } else {
        None
    }
}

fn acp_model_id_from_custom_metadata(custom: Option<&Value>) -> Option<String> {
    let custom = custom?;
    custom
        .get("acpSessionOptions")
        .and_then(|opts| opts.get("currentModelId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .or_else(|| {
            custom
                .get("acpDefaultModelId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|v| !v.is_empty())
        })
        .map(ToOwned::to_owned)
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserMessageData<C = String> {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub content: C,
    #[serde(default)]
    pub timestamp: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextItemData {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub content: String,
    #[serde(default, alias = "is_streaming")]
    pub is_streaming: bool,
    #[serde(default)]
    pub timestamp: u64,
    #[serde(default = "default_is_markdown", alias = "is_markdown")]
    pub is_markdown: bool,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "order_index"
    )]
    pub order_index: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThinkingItemData {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub content: String,
    #[serde(default, alias = "is_streaming")]
    pub is_streaming: bool,
    #[serde(default, alias = "is_collapsed")]
    pub is_collapsed: bool,
    #[serde(default)]
    pub timestamp: u64,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "order_index"
    )]
    pub order_index: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallData {
    #[serde(default)]
    pub input: Value,
    #[serde(default)]
    pub id: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolResultData {
    #[serde(default)]
    pub result: Value,
    #[serde(default)]
    pub success: bool,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "result_for_assistant"
    )]
    pub result_for_assistant: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "duration_ms"
    )]
    pub duration_ms: Option<u64>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolItemData {
    #[serde(default)]
    pub id: String,
    #[serde(default, alias = "tool_name")]
    pub tool_name: String,
    #[serde(default, alias = "tool_call")]
    pub tool_call: ToolCallData,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "tool_result"
    )]
    pub tool_result: Option<ToolResultData>,
    #[serde(default, skip_serializing_if = "Option::is_none", alias = "ai_intent")]
    pub ai_intent: Option<String>,
    #[serde(default, alias = "start_time")]
    pub start_time: u64,
    #[serde(default, skip_serializing_if = "Option::is_none", alias = "end_time")]
    pub end_time: Option<u64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "duration_ms"
    )]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelRoundData {
    #[serde(default)]
    pub id: String,
    #[serde(default, alias = "turn_id")]
    pub turn_id: String,
    #[serde(default, alias = "round_index")]
    pub round_index: usize,
    #[serde(default)]
    pub timestamp: u64,
    #[serde(default, alias = "text_items")]
    pub text_items: Vec<TextItemData>,
    #[serde(default, alias = "tool_items")]
    pub tool_items: Vec<ToolItemData>,
    #[serde(default, alias = "thinking_items")]
    pub thinking_items: Vec<ThinkingItemData>,
    #[serde(default, alias = "start_time")]
    pub start_time: u64,
    #[serde(default, skip_serializing_if = "Option::is_none", alias = "end_time")]
    pub end_time: Option<u64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "duration_ms"
    )]
    pub duration_ms: Option<u64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "effective_model_name"
    )]
    pub effective_model_name: Option<String>,
    #[serde(default)]
    pub status: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DialogTurnTokenUsageData {
    #[serde(default, alias = "input_tokens")]
    pub input_tokens: u64,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "output_tokens"
    )]
    pub output_tokens: Option<u64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "cached_tokens"
    )]
    pub cached_tokens: Option<u64>,
    #[serde(default, alias = "total_tokens")]
    pub total_tokens: u64,
    #[serde(default)]
    pub timestamp: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DialogTurnData {
    #[serde(default, alias = "turn_id")]
    pub turn_id: String,
    #[serde(default, alias = "turn_index")]
    pub turn_index: usize,
    #[serde(default, alias = "session_id")]
    pub session_id: String,
    #[serde(default)]
    pub timestamp: u64,
    #[serde(default, alias = "turn_kind")]
    pub kind: DialogTurnKind,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "agent_type"
    )]
    pub agent_type: Option<String>,
    #[serde(default, alias = "user_message", deserialize_with = "deserialize_user_message")]
    pub user_message: UserMessageData,
    #[serde(default, alias = "model_rounds")]
    pub model_rounds: Vec<ModelRoundData>,
    #[serde(default, alias = "start_time")]
    pub start_time: u64,
    #[serde(default, skip_serializing_if = "Option::is_none", alias = "end_time")]
    pub end_time: Option<u64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "duration_ms"
    )]
    pub duration_ms: Option<u64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "token_usage"
    )]
    pub token_usage: Option<DialogTurnTokenUsageData>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "finish_reason"
    )]
    pub finish_reason: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "has_final_response"
    )]
    pub has_final_response: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default)]
    pub status: TurnStatus,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl DialogTurnData {
    fn estimate_message_count(&self) -> usize {
        let assistant_text_count: usize = self
            .model_rounds
            .iter()
            .map(|round| round.text_items.len())
            .sum();
        1 + assistant_text_count
    }

    fn count_tool_calls(&self) -> usize {
        self.model_rounds
            .iter()
            .map(|round| round.tool_items.len())
            .sum()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum UiSessionMetadataField {
    SessionName,
    Tags,
    Todos,
    ReviewActionState,
    UnreadCompletion,
    NeedsUserAttention,
    TitleMetadata,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionCatalogOrdering {
    Created,
    Updated,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionCatalogQuery {
    #[serde(alias = "workspace_id")]
    pub workspace_id: String,
    pub ordering: SessionCatalogOrdering,
    pub source: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sources: Vec<String>,
    #[serde(
        default,
        skip_serializing_if = "HashMap::is_empty",
        alias = "sort_timestamps"
    )]
    pub sort_timestamps: HashMap<String, u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionActivitySummary {
    pub session_id: String,
    pub execution: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_turn_id: Option<String>,
    pub pending_approvals: usize,
    pub pending_questions: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_turn: Option<SessionLastTurn>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unread_completion: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unread_turn: Option<SessionLastTurn>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDiscoveryDiagnostic {
    pub ecosystem_id: String,
    pub code: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMetadataPage {
    pub sessions: Vec<SessionMetadata>,
    pub total_top_level_count: usize,
    pub loaded_top_level_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
    pub has_more: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub activities: Option<Vec<SessionActivitySummary>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub discovery_warnings: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub discovery_diagnostics: Vec<SessionDiscoveryDiagnostic>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub discovery_pending: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub discovery_refreshed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalog_query: Option<SessionCatalogQuery>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalog_revision: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub catalog_reset: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionBranchResult {
    pub session_id: String,
    pub session_name: String,
    pub agent_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLineageEntry {
    pub session_id: String,
    pub session_name: String,
    pub agent_type: String,
    pub created_at_ms: u64,
    pub status: SessionStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_turn_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_tool_call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subagent_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_connection_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_ssh_host: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unread_completion: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub needs_user_attention: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionLineageSnapshot {
    pub root_session_id: String,
    pub sessions: Vec<SessionLineageEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionReferenceCandidate {
    pub session_id: String,
    pub session_name: String,
    pub workspace_id: String,
    pub workspace_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_connection_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_ssh_host: Option<String>,
    pub workspace_label: String,
    pub last_activity_at: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionSearchHitKind {
    Session,
    Message,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionSearchMatchField {
    Title,
    Tags,
    UserMessage,
    AssistantMessage,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSearchHit {
    pub kind: SessionSearchHitKind,
    pub matched_field: SessionSearchMatchField,
    pub session_id: String,
    pub session_title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_index: Option<usize>,
    pub snippet: String,
    pub archived: bool,
    pub updated_at_ms: i64,
    pub score: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionContentSearchResponse {
    pub hits: Vec<SessionSearchHit>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionResponse {
    pub session_id: String,
    pub session_name: String,
    pub agent_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_workspace_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionResponse {
    pub session_id: String,
    pub session_name: String,
    pub agent_type: String,
    pub model_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<u64>,
    pub reasoning_preset: Option<String>,
    pub last_user_dialog_agent_type: Option<String>,
    pub last_submitted_agent_type: Option<String>,
    pub state: String,
    pub turn_count: usize,
    pub created_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreSessionWithTurnsResponse {
    pub session: SessionResponse,
    pub turns: Vec<DialogTurnData>,
}

// ============================================================================
// On-disk persistence envelopes & scope registry
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredSessionMetadataFile {
    #[serde(default = "default_schema_version", alias = "schemaVersion")]
    schema_version: u32,
    #[serde(flatten)]
    metadata: SessionMetadata,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredDialogTurnFile<T = DialogTurnData> {
    #[serde(default = "default_schema_version", alias = "schemaVersion")]
    schema_version: u32,
    #[serde(
        default,
        rename = "persistenceWriter",
        skip_serializing_if = "Option::is_none"
    )]
    persistence_writer: Option<String>,
    #[serde(flatten)]
    turn: T,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredSessionIndexFile {
    #[serde(default = "default_schema_version", alias = "schemaVersion")]
    schema_version: u32,
    #[serde(default, alias = "updatedAt")]
    updated_at: u64,
    #[serde(default, alias = "metadataFileCount")]
    metadata_file_count: usize,
    #[serde(default)]
    sessions: Vec<SessionMetadata>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScopeRegistry {
    #[serde(default)]
    by_id: HashMap<String, String>,
    #[serde(default)]
    by_path: HashMap<String, String>,
    #[serde(default)]
    bucket_ids: HashMap<String, String>,
    #[serde(default)]
    bucket_paths: HashMap<String, String>,
    #[serde(default)]
    bucket_remote_connections: HashMap<String, String>,
    #[serde(default)]
    bucket_remote_hosts: HashMap<String, String>,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct SessionScope {
    pub(crate) workspace_id: Option<String>,
    pub(crate) workspace_path: Option<String>,
    pub(crate) project_workspace_id: Option<String>,
    pub(crate) project_workspace_path: Option<String>,
    pub(crate) remote_connection_id: Option<String>,
    pub(crate) remote_ssh_host: Option<String>,
}

impl SessionScope {
    pub(crate) fn from_value(req: &Value) -> Self {
        let workspace_id = str_field(req, &["workspace_id", "workspaceId"]);
        let workspace_path = str_field(req, &["workspace_path", "workspacePath"]);
        let project_workspace_id =
            str_field(req, &["project_workspace_id", "projectWorkspaceId"]);
        let project_workspace_path =
            str_field(req, &["project_workspace_path", "projectWorkspacePath"]);
        let remote_connection_id = str_field(req, &["remote_connection_id", "remoteConnectionId"]);
        let remote_ssh_host = str_field(req, &["remote_ssh_host", "remoteSshHost"]);
        Self {
            workspace_id,
            workspace_path,
            project_workspace_id,
            project_workspace_path,
            remote_connection_id,
            remote_ssh_host,
        }
    }

    fn is_empty(&self) -> bool {
        self.workspace_id.is_none()
            && self.workspace_path.is_none()
            && self.project_workspace_id.is_none()
            && self.project_workspace_path.is_none()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PageCursor {
    last_active_at: u64,
    session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    catalog_revision: Option<String>,
}

#[derive(Debug, Clone)]
struct PageOptions {
    limit: usize,
    cursor: Option<String>,
    session_ids: Option<Vec<String>>,
    query: Option<SessionCatalogQuery>,
    refresh_external_discovery: bool,
}

#[derive(Debug, Clone)]
struct CreateSessionInput {
    session_id: Option<String>,
    session_name: String,
    agent_type: String,
    model_name: String,
    reasoning_preset: Option<String>,
    session_kind: SessionKind,
    reasoning_model_id: Option<String>,
    project_workspace_path: Option<String>,
    relationship: Option<SessionRelationship>,
    extra: Map<String, Value>,
}

struct SessionStoreInner {
    registry: ScopeRegistry,
}

#[derive(Debug, Clone)]
struct ResolvedSessionsDir {
    key: String,
    dir: PathBuf,
}

fn record_bucket_mapping_in_memory(
    registry: &mut ScopeRegistry,
    bucket: &str,
    scope: &SessionScope,
    path_key: Option<&str>,
) -> bool {
    let mut changed = false;
    if let Some(id) = &scope.workspace_id {
        if registry.by_id.get(id).map(String::as_str) != Some(bucket) {
            registry.by_id.insert(id.clone(), bucket.to_string());
            changed = true;
        }
        if registry.bucket_ids.get(bucket) != Some(id) {
            registry.bucket_ids.insert(bucket.to_string(), id.clone());
            changed = true;
        }
    }
    if let (Some(pk), Some(raw_path)) = (path_key, &scope.workspace_path) {
        if registry.by_path.get(pk).map(String::as_str) != Some(bucket) {
            registry.by_path.insert(pk.to_string(), bucket.to_string());
            changed = true;
        }
        if registry.bucket_paths.get(bucket) != Some(raw_path) {
            registry
                .bucket_paths
                .insert(bucket.to_string(), raw_path.clone());
            changed = true;
        }
    }
    if let Some(conn) = &scope.remote_connection_id {
        if registry.bucket_remote_connections.get(bucket) != Some(conn) {
            registry
                .bucket_remote_connections
                .insert(bucket.to_string(), conn.clone());
            changed = true;
        }
    }
    if let Some(host) = &scope.remote_ssh_host {
        if registry.bucket_remote_hosts.get(bucket) != Some(host) {
            registry
                .bucket_remote_hosts
                .insert(bucket.to_string(), host.clone());
            changed = true;
        }
    }
    changed
}

pub(crate) fn is_weixin_excluded_session_id(id: &str) -> bool {
    let trimmed = id.trim();
    if trimmed.is_empty() || is_internal_runtime_session_id(trimmed) {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    lower.starts_with("flint-delegation-")
        || lower.starts_with("flint-super-agent-")
        || lower.starts_with("super_agent")
        || lower.starts_with("super-agent-")
        || lower.starts_with("cron-")
        || lower.starts_with("cron:")
        || lower.starts_with("heartbeat-")
        || lower.starts_with("heartbeat:")
        || lower.starts_with("dispatch-")
        || lower.starts_with("dispatch:")
        || lower.starts_with("btw-")
        || lower.starts_with("btw:")
}

pub(crate) fn is_weixin_background_source(raw: &str) -> bool {
    let lower = raw.trim().to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "subagent"
            | "btw"
            | "review"
            | "deep_review"
            | "miniapp"
            | "delegation"
            | "super_agent"
            | "super-agent"
            | "cron"
            | "scheduled_job"
            | "heartbeat"
            | "worker"
            | "background"
            | "collab"
            | "dispatch"
    )
}

/// Thread-safe, atomically persisted local-disk session store.
pub struct SessionStore {
    token_usage_store: std::sync::OnceLock<Arc<crate::ai_tools::AiToolsStore>>,
    pub(crate) kernel_sessions_root: std::sync::OnceLock<PathBuf>,
    root_dir: PathBuf,
    projects_root: Option<PathBuf>,
    product_home_dir: Option<PathBuf>,
    workspace_store: std::sync::Mutex<Option<Arc<crate::workspace::WorkspaceStore>>>,
    acp_bridge: std::sync::Mutex<Option<Arc<crate::acp_bridge::DaemonAcpBridge>>>,
    weixin_bridge: std::sync::Mutex<Option<Weak<crate::weixin_bridge::DaemonWeixinBridge>>>,
    view_cache: Arc<StdMutex<ViewCache>>,
    inner: Mutex<SessionStoreInner>,
    io_lock: Arc<Mutex<()>>,
    history_kernel: std::sync::OnceLock<Weak<crate::kernel::DaemonKernelManager>>,
    active_session_guard:
        std::sync::OnceLock<Arc<dyn Fn(&str) -> Result<bool, String> + Send + Sync>>,
    history_writer: Arc<turn_recovery::WriterInstance>,
    // A fast native turn may finish before the renderer's first checkpoint.
    native_completions: Arc<StdMutex<BoundedLruMap<(PathBuf, String, String, usize), NativeTurnSettlement>>>,
    started_at: SystemTime,
}

impl SessionStore {
    /// Creates a store rooted at `root_dir` (ideal for hermetic tests).
    pub fn new(root_dir: PathBuf) -> Self {
        let registry = load_scope_registry(&root_dir.join("scopes.json"));
        Self {
            root_dir,
            projects_root: None,
            product_home_dir: None,
            workspace_store: std::sync::Mutex::new(None),
            acp_bridge: std::sync::Mutex::new(None),
            weixin_bridge: std::sync::Mutex::new(None),
            kernel_sessions_root: Default::default(),
            token_usage_store: Default::default(),
            view_cache: Arc::new(StdMutex::new(ViewCache::new(MAX_CACHED_VIEWS))),
            inner: Mutex::new(SessionStoreInner { registry }),
            io_lock: Default::default(),
            history_kernel: Default::default(),
            active_session_guard: Default::default(),
            history_writer: Default::default(),
            native_completions: Arc::new(StdMutex::new(BoundedLruMap::new(1024))),
            started_at: SystemTime::now(),
        }
    }

    /// Creates a store aligned with Tauri Flint's shared storage roots (`~/.flint/projects/<24-hex>/sessions/`).
    pub fn with_roots(
        roots: FlintStorageRoots,
        workspace_store: Option<Arc<crate::workspace::WorkspaceStore>>,
    ) -> Self {
        let root_dir = roots.user_root.join("sessions");
        let projects_root = Some(roots.projects_root_dir());
        let product_home_dir = Some(roots.product_home_dir);
        let registry = load_scope_registry(&root_dir.join("scopes.json"));
        Self {
            root_dir,
            projects_root,
            product_home_dir,
            workspace_store: std::sync::Mutex::new(workspace_store),
            acp_bridge: std::sync::Mutex::new(None),
            weixin_bridge: std::sync::Mutex::new(None),
            kernel_sessions_root: Default::default(),
            token_usage_store: Default::default(),
            view_cache: Arc::new(StdMutex::new(ViewCache::new(MAX_CACHED_VIEWS))),
            inner: Mutex::new(SessionStoreInner { registry }),
            io_lock: Default::default(),
            history_kernel: Default::default(),
            active_session_guard: Default::default(),
            history_writer: Default::default(),
            native_completions: Arc::new(StdMutex::new(BoundedLruMap::new(1024))),
            started_at: SystemTime::now(),
        }
    }

    /// Creates a store resolved from `FlintStorageRoots::from_env()` (Tauri-compatible layout).
    pub fn from_env() -> Self {
        Self::with_roots(FlintStorageRoots::from_env(), None)
    }

    pub(crate) fn attach_token_usage_store(&self, store: Arc<crate::ai_tools::AiToolsStore>) {
        self.token_usage_store.get_or_init(|| store);
    }

    /// Attaches a `WorkspaceStore` so `workspace_id`-only requests can resolve workspace paths
    /// and remote SSH hosts before computing `<projects_root>/<24-hex>/sessions/`.
    pub fn attach_workspace_store(&self, workspace_store: Arc<crate::workspace::WorkspaceStore>) {
        let mut slot = self
            .workspace_store
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *slot = Some(workspace_store);
    }

    /// Attaches `DaemonAcpBridge` so `create_session` routes external ACP
    /// assistant workspaces (e.g. Antigravity, Freehand, OMP) and `acp:*`
    /// agent types directly to the real `openbitfun_acp::AcpClientService`.
    pub(crate) fn attach_acp_bridge(&self, bridge: Arc<crate::acp_bridge::DaemonAcpBridge>) {
        let mut slot = self
            .acp_bridge
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *slot = Some(bridge);
    }

    pub(crate) fn attach_active_session_guard(
        &self,
        guard: Arc<dyn Fn(&str) -> Result<bool, String> + Send + Sync>,
    ) {
        let _ = self.active_session_guard.set(guard);
    }

    /// Returns `Ok(true)` if `session_id` has an active Kernel turn, a live ACP
    /// execution, or an active Super-Agent delegation (including pre-registered
    /// and `waiting` delegations). Propagates `Err` if live state cannot be read
    /// so destructive/archiving callers fail closed.
    pub(crate) fn is_session_live_running(&self, session_id: &str) -> Result<bool, String> {
        if self
            .history_kernel
            .get()
            .and_then(Weak::upgrade)
            .is_some_and(|km| km.active_turn_id(session_id).is_some())
        {
            return Ok(true);
        }
        if self
            .get_acp_bridge()
            .is_some_and(|acp| acp.is_session_running(session_id))
        {
            return Ok(true);
        }
        if let Some(guard) = self.active_session_guard.get() {
            return guard(session_id);
        }
        Ok(false)
    }

    pub(crate) fn get_acp_bridge(&self) -> Option<Arc<crate::acp_bridge::DaemonAcpBridge>> {
        self.acp_bridge
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    pub(crate) fn get_workspace_store(&self) -> Option<Arc<crate::workspace::WorkspaceStore>> {
        self.workspace_store
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Attaches a weak handle to `DaemonWeixinBridge` (avoiding Arc cycles) so
    /// session create / archive / delete / rename events stay synchronized with
    /// WeChat binding and optional auto-follow.
    pub(crate) fn attach_weixin_bridge(&self, bridge: Weak<crate::weixin_bridge::DaemonWeixinBridge>) {
        let mut slot = self
            .weixin_bridge
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *slot = Some(bridge);
    }

    pub(crate) fn get_weixin_bridge(&self) -> Option<Arc<crate::weixin_bridge::DaemonWeixinBridge>> {
        self.weixin_bridge
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .as_ref()
            .and_then(Weak::upgrade)
    }

    /// Looks up persisted `SessionMetadata` by `session_id` across all known local
    /// project and assistant session buckets without creating any directories.
    pub(crate) async fn find_session_metadata_by_id(
        &self,
        session_id: &str,
    ) -> Result<Option<SessionMetadata>, String> {
        let trimmed = session_id.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        validate_session_id(trimmed)?;
        let Some(located) = self
            .locate_session_dir_async(&SessionScope::default(), trimmed)
            .await?
        else {
            return Ok(None);
        };
        let bucket_dir = located.dir;
        let sid = trimmed.to_string();
        tokio::task::spawn_blocking(move || read_session_metadata(&bucket_dir, &sid))
            .await
            .map_err(|err| format!("Failed to read session metadata: {err}"))?
    }

    pub(crate) async fn list_sessions_for_scope(
        &self,
        scope: SessionScope,
    ) -> Result<Vec<SessionMetadata>, String> {
        self.list_persisted_sessions(scope).await
    }

    pub fn root_dir(&self) -> &Path {
        &self.root_dir
    }

    pub fn projects_root(&self) -> Option<&Path> {
        self.projects_root.as_deref()
    }

    fn workspace_store(&self) -> Option<Arc<crate::workspace::WorkspaceStore>> {
        self.workspace_store
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    fn scopes_path(&self) -> PathBuf {
        self.root_dir.join("scopes.json")
    }

    fn workspaces_dir(&self) -> PathBuf {
        self.root_dir.join("workspaces")
    }

    fn bucket_dir(&self, bucket: &str) -> PathBuf {
        self.workspaces_dir().join(bucket)
    }

    async fn enrich_scope(&self, mut scope: SessionScope) -> SessionScope {
        if let Some(ws_store) = self.workspace_store() {
            let ws_record = if let Some(ws_id) = scope.workspace_id.as_deref() {
                ws_store.find_workspace_any(ws_id).await
            } else if let Some(ws_path) = scope.workspace_path.as_deref() {
                ws_store.find_workspace_by_path(ws_path).await
            } else {
                None
            };

            if let Some(ws) = ws_record {
                if scope.workspace_id.is_none() && !ws.id.trim().is_empty() {
                    scope.workspace_id = Some(ws.id.trim().to_string());
                }
                if scope.workspace_path.is_none() && !ws.root_path.trim().is_empty() {
                    scope.workspace_path = Some(ws.root_path.trim().to_string());
                }
                if ws.workspace_kind.eq_ignore_ascii_case("remote") {
                    for source in [ws.metadata.as_ref(), ws.identity.as_ref()]
                        .into_iter()
                        .flatten()
                    {
                        if scope.remote_ssh_host.is_none() {
                            scope.remote_ssh_host = str_field(
                                source,
                                &[
                                    "sshHost",
                                    "ssh_host",
                                    "remoteSshHost",
                                    "remote_ssh_host",
                                    "host",
                                ],
                            )
                            .filter(|h| !h.eq_ignore_ascii_case("localhost"));
                        }
                        if scope.remote_connection_id.is_none() {
                            scope.remote_connection_id = str_field(
                                source,
                                &[
                                    "connectionId",
                                    "connection_id",
                                    "remoteConnectionId",
                                    "remote_connection_id",
                                ],
                            );
                        }
                    }
                } else if let Some(project) = ws_store.resolve_project_storage_info(&ws.id).await {
                    if !project.id.trim().is_empty() {
                        scope.project_workspace_id = Some(project.id.trim().to_string());
                    }
                    if !project.root_path.trim().is_empty() {
                        scope.project_workspace_path = Some(project.root_path.trim().to_string());
                    }
                }
            }
        }

        if let Some(ws_id) = scope.workspace_id.as_deref() {
            if scope.workspace_path.is_none() {
                let guard = self.inner.lock().await;
                if let Some(bucket) = guard.registry.by_id.get(ws_id) {
                    if let Some(path) = guard.registry.bucket_paths.get(bucket) {
                        if !path.trim().is_empty() {
                            scope.workspace_path = Some(path.clone());
                        }
                    }
                    if scope.remote_connection_id.is_none() {
                        scope.remote_connection_id =
                            guard.registry.bucket_remote_connections.get(bucket).cloned();
                    }
                    if scope.remote_ssh_host.is_none() {
                        scope.remote_ssh_host =
                            guard.registry.bucket_remote_hosts.get(bucket).cloned();
                    }
                }
            }
        }
        scope
    }

    async fn project_runtime_sessions_dir_async(
        &self,
        scope: &SessionScope,
    ) -> Result<Option<ResolvedSessionsDir>, String> {
        let Some(projects_root) = self.projects_root.clone() else {
            return Ok(None);
        };
        let is_remote = scope.remote_connection_id.is_some()
            || scope
                .remote_ssh_host
                .as_deref()
                .is_some_and(|h| !h.is_empty() && !h.eq_ignore_ascii_case("localhost"));
        let effective_path = if is_remote {
            scope.workspace_path.as_deref()
        } else {
            scope
                .project_workspace_path
                .as_deref()
                .or(scope.workspace_path.as_deref())
        };
        let Some(ws_path) = effective_path
            .map(str::trim)
            .filter(|p| !p.is_empty())
            .map(str::to_string)
        else {
            return Ok(None);
        };

        let product_home_dir = self
            .product_home_dir
            .clone()
            .or_else(|| projects_root.parent().map(Path::to_path_buf));
        let remote_ssh_host = scope.remote_ssh_host.clone();
        let remote_connection_id = scope.remote_connection_id.clone();

        tokio::task::spawn_blocking(move || {
            if is_remote {
                let raw_host = remote_ssh_host
                    .as_deref()
                    .filter(|h| !h.is_empty() && !h.eq_ignore_ascii_case("localhost"))
                    .or(remote_connection_id.as_deref())
                    .unwrap_or("remote");
                let norm_root = normalize_remote_workspace_path(&ws_path);
                let identity_host =
                    ssh_workspace_identity_host(raw_host, remote_connection_id.as_deref(), &norm_root);
                let runtime_key = remote_workspace_runtime_key(&identity_host, &norm_root);
                let primary_dir = projects_root.join(&runtime_key).join("sessions");
                if primary_dir.is_dir() {
                    return ResolvedSessionsDir {
                        dir: primary_dir,
                        key: runtime_key,
                    };
                }
                // Check port-unscoped 24-hex fallback if port-scoped host missed.
                if identity_host != raw_host {
                    let legacy_key = remote_workspace_runtime_key(raw_host, &norm_root);
                    let legacy_hashed = projects_root.join(&legacy_key).join("sessions");
                    if legacy_hashed.is_dir() {
                        return ResolvedSessionsDir {
                            dir: legacy_hashed,
                            key: legacy_key,
                        };
                    }
                }
                // Check legacy `~/.flint/remote_ssh/<sanitized_host>/<path>/sessions` mirror.
                if let Some(home) = product_home_dir.as_deref() {
                    let legacy_scoped =
                        legacy_remote_workspace_sessions_dir(home, &identity_host, &norm_root);
                    if legacy_scoped.is_dir() {
                        return ResolvedSessionsDir {
                            dir: legacy_scoped,
                            key: runtime_key,
                        };
                    }
                    if identity_host != raw_host {
                        let legacy_plain =
                            legacy_remote_workspace_sessions_dir(home, raw_host, &norm_root);
                        if legacy_plain.is_dir() {
                            return ResolvedSessionsDir {
                                dir: legacy_plain,
                                key: runtime_key,
                            };
                        }
                    }
                }
                ResolvedSessionsDir {
                    dir: primary_dir,
                    key: runtime_key,
                }
            } else {
                let ws = Path::new(&ws_path);
                let runtime_key = local_workspace_runtime_key_for_path(ws);
                let primary_dir = projects_root.join(&runtime_key).join("sessions");
                if primary_dir.is_dir() {
                    return ResolvedSessionsDir {
                        dir: primary_dir,
                        key: runtime_key,
                    };
                }
                // Fall back to legacy `~/.flint/projects/<slug>/sessions` if present.
                let legacy_dir = legacy_local_workspace_sessions_dir(&projects_root, ws);
                if legacy_dir != primary_dir && legacy_dir.is_dir() {
                    return ResolvedSessionsDir {
                        dir: legacy_dir,
                        key: runtime_key,
                    };
                }
                ResolvedSessionsDir {
                    dir: primary_dir,
                    key: runtime_key,
                }
            }
        })
        .await
        .map(Some)
        .map_err(|err| format!("Failed to compute workspace runtime key: {err}"))
    }

    fn resolve_bucket_in_memory(
        &self,
        registry: &mut ScopeRegistry,
        scope: &SessionScope,
    ) -> (String, bool) {
        let path_key = scope.workspace_path.as_deref().map(|path| {
            normalize_path_key(
                path,
                scope.remote_connection_id.as_deref(),
                scope.remote_ssh_host.as_deref(),
            )
        });

        let bucket = match (&scope.workspace_id, &path_key) {
            (Some(id), Some(pk)) => registry
                .by_id
                .get(id)
                .or_else(|| registry.by_path.get(pk))
                .cloned()
                .unwrap_or_else(|| safe_bucket_name_for_workspace_id(id)),
            (Some(id), None) => registry
                .by_id
                .get(id)
                .cloned()
                .unwrap_or_else(|| safe_bucket_name_for_workspace_id(id)),
            (None, Some(pk)) => registry
                .by_path
                .get(pk)
                .cloned()
                .unwrap_or_else(|| bucket_name_for_path_key(pk)),
            (None, None) => "default".to_string(),
        };

        let changed = record_bucket_mapping_in_memory(registry, &bucket, scope, path_key.as_deref());
        (bucket, changed)
    }

    async fn resolve_bucket_async(
        &self,
        scope: &SessionScope,
        persist_new: bool,
    ) -> Result<String, String> {
        let (bucket, to_persist) = {
            let mut guard = self.inner.lock().await;
            let (bucket, changed) = self.resolve_bucket_in_memory(&mut guard.registry, scope);
            let snapshot = (changed && persist_new).then(|| guard.registry.clone());
            (bucket, snapshot)
        };
        if let Some(registry) = to_persist {
            let scopes_path = self.scopes_path();
            tokio::task::spawn_blocking(move || save_scope_registry(&scopes_path, &registry))
                .await
                .map_err(|err| format!("Failed to persist session scopes: {err}"))??;
        }
        Ok(bucket)
    }

    async fn resolve_sessions_dir_async(
        &self,
        scope: &SessionScope,
        persist_new: bool,
    ) -> Result<ResolvedSessionsDir, String> {
        if let Some(resolved) = self.project_runtime_sessions_dir_async(scope).await? {
            let path_key = scope.workspace_path.as_deref().map(|path| {
                normalize_path_key(
                    path,
                    scope.remote_connection_id.as_deref(),
                    scope.remote_ssh_host.as_deref(),
                )
            });
            let to_persist = {
                let mut guard = self.inner.lock().await;
                let changed = record_bucket_mapping_in_memory(
                    &mut guard.registry,
                    &resolved.key,
                    scope,
                    path_key.as_deref(),
                );
                (changed && persist_new).then(|| guard.registry.clone())
            };
            if let Some(registry) = to_persist {
                let scopes_path = self.scopes_path();
                tokio::task::spawn_blocking(move || save_scope_registry(&scopes_path, &registry))
                    .await
                    .map_err(|err| format!("Failed to persist session scopes: {err}"))??;
            }
            return Ok(resolved);
        }

        let bucket = self.resolve_bucket_async(scope, persist_new).await?;
        Ok(ResolvedSessionsDir {
            dir: self.bucket_dir(&bucket),
            key: bucket,
        })
    }

    /// Strict bucket locator for mutating write operations (delete/archive/unarchive):
    /// when `scope` specifies a workspace, lookup is strictly confined to that bucket
    /// and NEVER falls back to scanning `projects_root` across other workspaces.
    async fn locate_session_dir_for_write(
        &self,
        scope: &SessionScope,
        session_id: &str,
    ) -> Result<Option<ResolvedSessionsDir>, String> {
        if !scope.is_empty() {
            let resolved = self.resolve_sessions_dir_async(scope, false).await?;
            let dir_check = resolved.dir.clone();
            let sid = session_id.to_string();
            let exists =
                tokio::task::spawn_blocking(move || session_exists_in_dir(&dir_check, &sid))
                    .await
                    .map_err(|err| format!("Session lookup task failed: {err}"))?;
            return Ok(exists.then_some(resolved));
        }
        self.locate_session_dir_async(scope, session_id).await
    }

    async fn locate_session_dir_async(
        &self,
        scope: &SessionScope,
        session_id: &str,
    ) -> Result<Option<ResolvedSessionsDir>, String> {
        if !scope.is_empty() {
            let resolved = self.resolve_sessions_dir_async(scope, false).await?;
            let dir_check = resolved.dir.clone();
            let sid = session_id.to_string();
            let exists =
                tokio::task::spawn_blocking(move || session_exists_in_dir(&dir_check, &sid))
                    .await
                    .map_err(|err| format!("Session lookup task failed: {err}"))?;
            if exists {
                return Ok(Some(resolved));
            }
            if self.projects_root.is_none() {
                return Ok(None);
            }
        }

        let projects_root = self.projects_root.clone();
        let workspaces_dir = self.workspaces_dir();
        let sid = session_id.to_string();
        tokio::task::spawn_blocking(move || {
            for candidate in list_all_session_dirs(projects_root.as_deref(), &workspaces_dir) {
                if session_exists_in_dir(&candidate.dir, &sid) {
                    return Some(candidate);
                }
            }
            None
        })
        .await
        .map_err(|err| format!("Session bucket scan failed: {err}"))
    }

    /// Resolves and prepares the local storage directory for a workspace or session,
    /// mirroring `session_storage_directory.rs` (never creates a missing session directory).
    pub async fn resolve_storage_directory(
        &self,
        workspace_id: Option<&str>,
        workspace_path: Option<&str>,
        session_id: Option<&str>,
    ) -> Result<PathBuf, String> {
        let scope = SessionScope {
            workspace_id: workspace_id
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string),
            workspace_path: workspace_path
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string),
            project_workspace_id: None,
            project_workspace_path: None,
            remote_connection_id: None,
            remote_ssh_host: None,
        };
        if scope.is_empty() {
            return Err("Workspace ID is required".to_string());
        }

        let scope = self.enrich_scope(scope).await;
        let resolved = self.resolve_sessions_dir_async(&scope, false).await?;
        let sessions_root = resolved.dir;

        if let Some(session_id) = session_id {
            validate_session_id(session_id)?;
            let dir = sessions_root.join(session_id);
            let dir_check = dir.clone();
            let is_dir = tokio::task::spawn_blocking(move || dir_check.is_dir())
                .await
                .map_err(|err| format!("Session directory check failed: {err}"))?;
            if is_dir {
                return Ok(dir);
            }
            if self.projects_root.is_some() {
                if let Some(located) = self.locate_session_dir_async(&scope, session_id).await? {
                    let fallback_dir = located.dir.join(session_id);
                    let check = fallback_dir.clone();
                    if tokio::task::spawn_blocking(move || check.is_dir())
                        .await
                        .map_err(|err| format!("Session directory check failed: {err}"))?
                    {
                        return Ok(fallback_dir);
                    }
                }
            }
            return Err("The session has no stored directory in this workspace".to_string());
        }

        let create_root = sessions_root.clone();
        tokio::task::spawn_blocking(move || fs::create_dir_all(&create_root))
            .await
            .map_err(|err| format!("Session storage directory creation task failed: {err}"))?
            .map_err(|err| format!("Failed to create session storage directory: {err}"))?;
        Ok(sessions_root)
    }

    /// Resolves `<sessions_dir>/<session_id>/state.json` matching Tauri Desktop's
    /// `SessionStorageLayout::state_path(session_id)` without requiring the
    /// directory to pre-exist.
    pub(crate) async fn resolve_session_state_json_path(
        &self,
        session_id: &str,
        workspace_id: Option<&str>,
        workspace_path: Option<&str>,
        remote_connection_id: Option<&str>,
        remote_ssh_host: Option<&str>,
    ) -> Option<PathBuf> {
        let sid = session_id.trim();
        if sid.is_empty() || validate_session_id(sid).is_err() {
            return None;
        }
        let scope = SessionScope {
            workspace_id: workspace_id
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string),
            workspace_path: workspace_path
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string),
            project_workspace_id: None,
            project_workspace_path: None,
            remote_connection_id: remote_connection_id
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string),
            remote_ssh_host: remote_ssh_host
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string),
        };
        if scope.is_empty() {
            return None;
        }
        let scope = self.enrich_scope(scope).await;
        let resolved = self.resolve_sessions_dir_async(&scope, false).await.ok()?;
        Some(resolved.dir.join(sid).join("state.json"))
    }

    /// Loads authoritative session metadata and all visible turns (with staged revert
    /// boundary filtering and corrupt-turn resilience) for `chat_ai.rs` view/window/trajectory
    /// commands. Returns `Ok(None)` when `metadata.json` does not exist on disk.
    pub(crate) async fn load_session_for_view(
        &self,
        scope: SessionScope,
        session_id: &str,
    ) -> Result<Option<(SessionMetadata, Vec<DialogTurnData>)>, String> {
        validate_session_id(session_id)?;
        let scope = self.enrich_scope(scope).await;
        let Some(resolved) = self.locate_session_dir_async(&scope, session_id).await? else {
            return Ok(None);
        };
        let bucket_dir = resolved.dir;
        let sid = session_id.to_string();
        let kernel_root = self.kernel_sessions_root.get().cloned();
        let ws_id_fallback = scope.workspace_id.clone();
        let repair = self.history_repair(&bucket_dir, true);
        tokio::task::spawn_blocking(move || {
            let Some(mut meta) = read_display_metadata(&bucket_dir, &sid)? else {
                return Ok(None);
            };
            if meta.workspace_id.is_none() {
                meta.workspace_id = ws_id_fallback;
            }
            let parent_hint = meta
                .relationship
                .as_ref()
                .and_then(|r| r.parent_session_id.as_deref());
            let kernel_dir =
                resolve_kernel_session_dir(kernel_root.as_deref(), &sid, parent_hint);
            let (rows, _, _) = project_view(
                &bucket_dir,
                &sid,
                kernel_dir.as_deref(),
                &mut meta,
                false,
                Some(&repair),
            )?;
            Ok(Some((meta, rows.into_iter().map(|r| r.body).collect())))
        })
        .await
        .map_err(|err| format!("Failed to load session view data: {err}"))?
    }

    pub(crate) async fn load_indexed_window(
        &self,
        scope: SessionScope,
        session_id: &str,
        range: ViewRange,
    ) -> Result<Option<SessionViewWindow>, String> {
        validate_session_id(session_id)?;
        let scope = self.enrich_scope(scope).await;
        let Some(resolved) = self.locate_session_dir_async(&scope, session_id).await? else {
            return Ok(None);
        };
        let sid = session_id.to_owned();
        let kernel_root = self.kernel_sessions_root.get().cloned();
        let cache = Arc::clone(&self.view_cache);
        let repair = self.history_repair(&resolved.dir, true);
        tokio::task::spawn_blocking(move || {
            let parent_hint = read_display_metadata(&resolved.dir, &sid)
                .ok()
                .flatten()
                .and_then(|m| m.relationship.and_then(|r| r.parent_session_id));
            let kernel = resolve_kernel_session_dir(
                kernel_root.as_deref(),
                &sid,
                parent_hint.as_deref(),
            );
            let mut view = load_view_window(
                &cache,
                &resolved.dir,
                &sid,
                kernel.as_deref(),
                &range,
                Some(&repair),
            )?;
            if let Some(v) = &mut view {
                project_legacy_catalog_title(&resolved.dir, &mut v.metadata);
                v.metadata.workspace_id = v.metadata.workspace_id.take().or(scope.workspace_id);
            }
            Ok(view)
        })
        .await
        .map_err(|e| format!("Failed to load session window: {e}"))?
    }

    async fn create_session(
        &self,
        scope: SessionScope,
        input: CreateSessionInput,
        events: &DaemonEventBus,
    ) -> Result<CreateSessionResponse, String> {
        let (resp, _) = self.create_session_with_status(scope, input, events).await?;
        Ok(resp)
    }

    async fn create_session_with_status(
        &self,
        scope: SessionScope,
        input: CreateSessionInput,
        events: &DaemonEventBus,
    ) -> Result<(CreateSessionResponse, bool), String> {
        let session_id = match input.session_id.as_deref().map(str::trim) {
            Some(id) if !id.is_empty() => {
                validate_session_id(id)?;
                id.to_string()
            }
            _ => generate_session_id(),
        };

        let scope = self.enrich_scope(scope).await;
        let _io_guard = self.io_lock.lock().await;
        let resolved = self.resolve_sessions_dir_async(&scope, true).await?;
        let bucket_dir = resolved.dir;
        let count_path = self.navigation_count_path(&bucket_dir);
        let sid_check = session_id.clone();
        let existing = tokio::task::spawn_blocking({
            let bd = bucket_dir.clone();
            move || read_display_metadata(&bd, &sid_check)
        })
        .await
        .map_err(|err| format!("Failed to check existing session: {err}"))??;

        if let Some(existing) = existing {
            return Ok((
                CreateSessionResponse {
                    session_id: existing.session_id,
                    session_name: existing.session_name,
                    agent_type: existing.agent_type,
                    model_id: (!existing.model_name.trim().is_empty())
                        .then_some(existing.model_name),
                    workspace_path: existing.workspace_path,
                    workspace_id: existing.workspace_id.or(scope.workspace_id),
                    project_workspace_path: existing.project_workspace_path,
                },
                false,
            ));
        }

        let now = now_unix_ms();
        let session_name = if input.session_name.trim().is_empty() {
            "New Session".to_string()
        } else {
            input.session_name.trim().to_string()
        };
        let agent_type = if input.agent_type.trim().is_empty() {
            default_agent_type()
        } else {
            input.agent_type.trim().to_string()
        };

        let mut extra = input.extra;
        extra.remove("schema_version");

        let metadata = SessionMetadata {
            session_id,
            session_name,
            agent_type,
            last_user_dialog_agent_type: None,
            last_submitted_agent_type: None,
            session_kind: input.session_kind,
            model_name: input.model_name,
            created_at: now,
            last_active_at: now,
            last_finished_at: None,
            last_turn: None,
            turn_count: 0,
            message_count: 0,
            tool_call_count: 0,
            status: SessionStatus::Active,
            tags: Vec::new(),
            custom_metadata: input.reasoning_preset.map(|id| {
                serde_json::json!({
                    "reasoningPreset": id,
                    "reasoningModelId": input.reasoning_model_id,
                })
            }),
            current_context_usage: None,
            relationship: input.relationship,
            todos: None,
            review_action_state: None,
            workspace_id: scope.workspace_id.clone(),
            project_workspace_id: scope.project_workspace_id.or(scope.workspace_id),
            workspace_path: scope.workspace_path.clone(),
            project_workspace_path: input
                .project_workspace_path
                .or(scope.project_workspace_path)
                .or(scope.workspace_path),
            remote_connection_id: scope.remote_connection_id,
            remote_ssh_host: scope.remote_ssh_host.clone(),
            workspace_hostname: Some(
                scope
                    .remote_ssh_host
                    .unwrap_or_else(|| "localhost".to_string()),
            ),
            unread_completion: None,
            needs_user_attention: None,
            extra,
        };

        let meta_for_disk = metadata.clone();
        tokio::task::spawn_blocking(move || {
            write_session_metadata(&bucket_dir, &meta_for_disk)?;
            upsert_session_index_entry(&bucket_dir, &count_path, &meta_for_disk, true, now)
        })
        .await
        .map_err(|err| format!("Failed to persist new session: {err}"))??;
        drop(_io_guard);

        emit_session_created(events, &metadata);

        Ok((
            CreateSessionResponse {
                session_id: metadata.session_id,
                session_name: metadata.session_name,
                agent_type: metadata.agent_type,
                model_id: (!metadata.model_name.trim().is_empty()).then_some(metadata.model_name),
                workspace_path: metadata.workspace_path,
                workspace_id: metadata.workspace_id,
                project_workspace_path: metadata.project_workspace_path,
            },
            true,
        ))
    }

    async fn list_persisted_sessions(
        &self,
        scope: SessionScope,
    ) -> Result<Vec<SessionMetadata>, String> {
        let scope = self.enrich_scope(scope).await;
        let resolved = self.resolve_sessions_dir_async(&scope, false).await?;
        let bucket_dir = resolved.dir;
        let mut sessions =
            tokio::task::spawn_blocking(move || read_display_catalog(&bucket_dir))
                .await
                .map_err(|err| format!("Failed to scan sessions directory: {err}"))??;
        sessions.retain(SessionMetadata::published_in_history);
        if let Some(ws_id) = scope.workspace_id.as_deref() {
            for meta in &mut sessions {
                if meta.workspace_id.is_none() {
                    meta.workspace_id = Some(ws_id.to_string());
                }
            }
        }
        sessions.sort_by(|a, b| {
            b.last_active_at
                .cmp(&a.last_active_at)
                .then_with(|| a.session_id.cmp(&b.session_id))
        });
        Ok(sessions)
    }

    // Outside the bucket: publishing a derived count must not change the
    // directory generation used to detect added/removed session directories.
    fn navigation_count_path(&self, bucket_dir: &Path) -> PathBuf {
        let key = fnv1a_64_hex(&bucket_dir.to_string_lossy());
        self.root_dir.join("navigation-counts").join(format!("v2-{key}.json"))
    }

    async fn list_persisted_sessions_page(
        &self,
        scope: SessionScope,
        options: PageOptions,
        running_turn: impl Fn(&str) -> Option<RunningSessionTurn>,
    ) -> Result<SessionMetadataPage, String> {
        let scope = self.enrich_scope(scope).await;
        let resolved = self.resolve_sessions_dir_async(&scope, false).await?;
        let bucket = resolved.key;
        let bucket_dir = resolved.dir;
        // Sample the runtime only for the returned IDs, never for the whole bucket.
        let activity =
            |meta: &SessionMetadata| build_activity_summary(meta, running_turn(&meta.session_id));

        // Compact activity batch mode (`sessionIds` supplied).
        if let Some(requested_ids) = options.session_ids {
            let count_path = self.navigation_count_path(&bucket_dir);
            // Mutations publish metadata, index and count under the same store lock.
            // Sample live runtime state only after releasing it.
            let (rows, total_top_level) = {
                let _guard = self.io_lock.lock().await;
                tokio::task::spawn_blocking(move || {
                    let rows = read_compact_metadata(&bucket_dir, &requested_ids);
                    Ok::<_, String>((rows, read_navigation_count(&bucket_dir, &count_path)?))
                })
                .await
                .map_err(|err| format!("Failed to read session activity batch: {err}"))??
            };
            let activities = rows.iter().map(|row| activity(row)).collect();
            return Ok(SessionMetadataPage {
                sessions: Vec::new(),
                total_top_level_count: total_top_level,
                loaded_top_level_count: 0,
                next_cursor: None,
                has_more: false,
                activities: Some(activities),
                discovery_warnings: Vec::new(),
                discovery_diagnostics: Vec::new(),
                discovery_pending: false,
                discovery_refreshed: options.refresh_external_discovery,
                catalog_query: None,
                catalog_revision: None,
                catalog_reset: false,
            });
        }

        let count_path = self.navigation_count_path(&bucket_dir);
        let (bucket_dir, mut all_sessions) = tokio::task::spawn_blocking(move || {
            let revision = NavigationRevision::read(&bucket_dir);
            let rows = read_all_session_metadata(&bucket_dir)?;
            // A normal catalog open already paid for the scan. Seed a legacy
            // bucket here rather than repeating that work on its first compact read.
            if let Some(revision) = revision {
                if current_navigation_count(&bucket_dir, &count_path, &revision).is_none()
                    && NavigationRevision::read(&bucket_dir).as_ref() == Some(&revision)
                {
                    save_navigation_count(
                        &bucket_dir,
                        &count_path,
                        revision,
                        navigation_top_level_count(&rows),
                    );
                }
            }
            Ok::<_, String>((bucket_dir, rows))
        })
        .await
        .map_err(|err| format!("Failed to scan sessions directory: {err}"))??;
        if let Some(ws_id) = scope.workspace_id.as_deref() {
            for meta in &mut all_sessions {
                if meta.workspace_id.is_none() {
                    meta.workspace_id = Some(ws_id.to_string());
                }
            }
        }

        let effective_query = options.query.filter(|q| {
            !q.workspace_id.is_empty()
                && match scope.workspace_id.as_deref() {
                    Some(ws_id) => q.workspace_id == ws_id,
                    None => true,
                }
        });

        let visible: Vec<SessionMetadata> = all_sessions
            .into_iter()
            .filter(SessionMetadata::visible_in_navigation)
            .collect();
        let visible_ids: HashSet<String> = visible.iter().map(|m| m.session_id.clone()).collect();

        let mut top_level = Vec::new();
        let mut children_by_parent: HashMap<String, Vec<SessionMetadata>> = HashMap::new();
        for meta in visible {
            let parent_id = if effective_query.is_some() {
                meta.catalog_parent_id()
            } else {
                meta.parent_session_id()
            };
            if let Some(parent_id) = parent_id {
                if visible_ids.contains(&parent_id) {
                    children_by_parent.entry(parent_id).or_default().push(meta);
                    continue;
                }
            }
            top_level.push(meta);
        }

        if let Some(query) = effective_query.as_ref() {
            top_level.retain(|meta| catalog_source_matches(meta, query));
            top_level.sort_by(|a, b| compare_catalog_order(a, b, query));
        } else {
            top_level.sort_by(|a, b| {
                b.last_active_at
                    .cmp(&a.last_active_at)
                    .then_with(|| a.session_id.cmp(&b.session_id))
            });
        }

        for children in children_by_parent.values_mut() {
            if let Some(query) = effective_query.as_ref() {
                children.retain(|meta| catalog_source_matches(meta, query));
                children.sort_by(|a, b| compare_catalog_order(a, b, query));
            } else {
                children.sort_by(|a, b| {
                    b.last_active_at
                        .cmp(&a.last_active_at)
                        .then_with(|| a.session_id.cmp(&b.session_id))
                });
            }
        }

        let catalog_revision = effective_query
            .as_ref()
            .map(|q| compute_catalog_revision(&bucket, &top_level, q));

        let catalog_reset = catalog_revision.as_ref().is_some_and(|rev| {
            options.cursor.as_deref().is_some_and(|raw| {
                serde_json::from_str::<PageCursor>(raw)
                    .ok()
                    .and_then(|c| c.catalog_revision)
                    .as_ref()
                    != Some(rev)
            })
        });
        let effective_cursor = if catalog_reset {
            None
        } else {
            options.cursor.as_deref()
        };

        let offsets: HashMap<&str, usize> = top_level
            .iter()
            .enumerate()
            .map(|(idx, meta)| (meta.session_id.as_str(), idx))
            .collect();
        let total_top_level_count = top_level.len();
        let limit = options.limit.max(1);
        let offset = resolve_cursor_offset(effective_cursor, &offsets).min(total_top_level_count);
        let mut next_offset = offset.saturating_add(limit).min(total_top_level_count);
        if let Some(query) = effective_query.as_ref() {
            // Keep equal-timestamp boundary ties together so client locale ID sorting
            // matches Tauri's `PreparedSessionCatalog::page`.
            while next_offset > offset
                && next_offset < total_top_level_count
                && catalog_sort_key(&top_level[next_offset - 1], query)
                    == catalog_sort_key(&top_level[next_offset], query)
            {
                next_offset += 1;
            }
        }

        let selected: Vec<SessionMetadata> = top_level[offset..next_offset].to_vec();
        let loaded_top_level_count = selected.len();
        let has_more = next_offset < total_top_level_count;
        let next_cursor = if has_more {
            selected.last().and_then(|last| {
                serde_json::to_string(&PageCursor {
                    last_active_at: last.last_active_at,
                    session_id: last.session_id.clone(),
                    catalog_revision: catalog_revision.clone(),
                })
                .ok()
            })
        } else {
            None
        };

        let mut sessions = Vec::new();
        for parent in selected {
            let parent_id = parent.session_id.clone();
            sessions.push(parent);
            if let Some(children) = children_by_parent.get(&parent_id) {
                sessions.extend(children.iter().cloned());
            }
        }
        // An activity batch has no titles. For ordinary pages inspect only returned candidates.
        if sessions.iter().any(SessionMetadata::has_legacy_generated_image_title) {
            sessions = tokio::task::spawn_blocking(move || {
                for row in &mut sessions {
                    project_legacy_catalog_title(&bucket_dir, row);
                }
                sessions
            })
            .await
            .map_err(|err| format!("Failed to read legacy session titles: {err}"))?;
        }
        let activities = sessions.iter().map(activity).collect();

        Ok(SessionMetadataPage {
            sessions,
            total_top_level_count,
            loaded_top_level_count,
            next_cursor,
            has_more,
            activities: Some(activities),
            discovery_warnings: Vec::new(),
            discovery_diagnostics: Vec::new(),
            discovery_pending: false,
            discovery_refreshed: options.refresh_external_discovery,
            catalog_query: effective_query,
            catalog_revision,
            catalog_reset,
        })
    }

    /// Delivery must never use locate_session_dir_async's cross-bucket
    /// fallback or synthesize a missing owner from caller-supplied scope.
    pub(crate) async fn owned_session_metadata(
        &self,
        scope: SessionScope,
        session_id: &str,
    ) -> Option<SessionMetadata> {
        validate_session_id(session_id).ok()?;
        let owner = scope.workspace_id.clone()?;
        let dir = self.resolve_sessions_dir_async(&scope, false).await.ok()?.dir;
        let sid = session_id.to_owned();
        tokio::task::spawn_blocking(move || {
            read_session_metadata(&dir, &sid).ok().flatten().filter(|meta| {
                meta.session_id == sid && meta.workspace_id.as_ref() == Some(&owner)
                    && !meta.is_hidden_from_user_lists() && meta.parent_session_id().is_none()
            })
        }).await.ok().flatten()
    }

    pub(crate) async fn load_session_metadata(
        &self,
        scope: SessionScope,
        session_id: &str,
    ) -> Result<Option<SessionMetadata>, String> {
        validate_session_id(session_id)?;
        let scope = self.enrich_scope(scope).await;
        let Some(resolved) = self.locate_session_dir_async(&scope, session_id).await? else {
            return Ok(None);
        };
        let bucket_dir = resolved.dir;
        let sid = session_id.to_string();
        let mut meta =
            tokio::task::spawn_blocking(move || read_display_metadata(&bucket_dir, &sid))
                .await
                .map_err(|err| format!("Failed to load session metadata: {err}"))??;
        if let (Some(ref mut m), Some(ws_id)) = (&mut meta, scope.workspace_id.as_deref()) {
            if m.workspace_id.is_none() {
                m.workspace_id = Some(ws_id.to_string());
            }
        }
        Ok(meta)
    }

    async fn save_session_metadata(
        &self,
        mut scope: SessionScope,
        mut incoming: SessionMetadata,
        fields: Option<Vec<UiSessionMetadataField>>,
        events: &DaemonEventBus,
    ) -> Result<(), String> {
        validate_session_id(&incoming.session_id)?;
        if let Some(ref field_list) = fields {
            if field_list.is_empty() {
                return Err("At least one session metadata field is required".to_string());
            }
        }

        if scope.workspace_id.is_none() {
            scope.workspace_id = incoming
                .workspace_id
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string);
        }
        if scope.workspace_path.is_none() {
            scope.workspace_path = incoming
                .workspace_path
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string);
        }
        if scope.remote_connection_id.is_none() {
            scope.remote_connection_id = incoming.remote_connection_id.clone();
        }
        if scope.remote_ssh_host.is_none() {
            scope.remote_ssh_host = incoming.remote_ssh_host.clone();
        }
        let scope = self.enrich_scope(scope).await;

        let _io_guard = self.io_lock.lock().await;
        let resolved = if scope.is_empty() {
            match self
                .locate_session_dir_async(&scope, &incoming.session_id)
                .await?
            {
                Some(dir) => dir,
                None => ResolvedSessionsDir {
                    key: "default".to_string(),
                    dir: self.bucket_dir("default"),
                },
            }
        } else {
            self.resolve_sessions_dir_async(&scope, true).await?
        };
        let bucket_dir = resolved.dir;
        let count_path = self.navigation_count_path(&bucket_dir);
        let now = now_unix_ms();

        let (final_meta, created_new) = tokio::task::spawn_blocking(move || {
            let (final_meta, created_new) =
                match read_session_metadata(&bucket_dir, &incoming.session_id)? {
                    Some(mut current) => {
                        match fields.as_deref() {
                            Some(field_list) => {
                                merge_ui_owned_session_metadata(&mut current, &incoming, field_list);
                            }
                            None => {
                                if incoming.created_at == 0 {
                                    incoming.created_at = current.created_at;
                                }
                                if incoming.last_active_at == 0 {
                                    incoming.last_active_at = now;
                                }
                                fill_scope_fields(&mut incoming, &scope);
                                // A stale full checkpoint from an older UI must not
                                // promote a host-owned child into a normal session.
                                if current.session_kind == SessionKind::Subagent {
                                    incoming.session_kind = current.session_kind;
                                    if current.relationship.is_some() {
                                        incoming.relationship = current.relationship;
                                    }
                                }
                                current = incoming;
                            }
                        }
                        (current, false)
                    }
                    None => {
                        if incoming.created_at == 0 {
                            incoming.created_at = now;
                        }
                        if incoming.last_active_at == 0 {
                            incoming.last_active_at = now;
                        }
                        if incoming.agent_type.trim().is_empty() {
                            incoming.agent_type = default_agent_type();
                        }
                        fill_scope_fields(&mut incoming, &scope);
                        (incoming, true)
                    }
                };

            write_session_metadata(&bucket_dir, &final_meta)?;
            upsert_session_index_entry(&bucket_dir, &count_path, &final_meta, created_new, now)?;
            Ok::<(SessionMetadata, bool), String>((final_meta, created_new))
        })
        .await
        .map_err(|err| format!("Failed to save session metadata: {err}"))??;
        drop(_io_guard);

        if created_new {
            emit_session_created(events, &final_meta);
        }
        Ok(())
    }

    pub(crate) async fn load_session_turns(
        &self,
        scope: SessionScope,
        session_id: &str,
        limit: Option<usize>,
    ) -> Result<Vec<DialogTurnData>, String> {
        validate_session_id(session_id)?;
        let scope = self.enrich_scope(scope).await;
        let Some(resolved) = self.locate_session_dir_async(&scope, session_id).await? else {
            return Ok(Vec::new());
        };
        let bucket_dir = resolved.dir;
        let sid = session_id.to_string();
        let cache = self.view_cache.clone();
        let repair = self.history_repair(&bucket_dir, true);
        let mut turns = tokio::task::spawn_blocking(move || {
            // This endpoint deliberately does not project kernel receipts.
            // Legacy turn-only/corrupt-metadata folders remain readable.
            if let Some(n) = limit.filter(|n| *n > 0) {
                if let Ok(Some(view)) =
                    load_view_window(&cache, &bucket_dir, &sid, None, &ViewRange::Tail(n), Some(&repair))
                {
                    return Ok(view.turns);
                }
            }
            let mut turns = read_all_session_turns(&bucket_dir, &sid, Some(&repair))?;
            if let Some(limit) = limit.filter(|n| *n < turns.len()) {
                turns = turns.split_off(turns.len() - limit);
            }
            Ok::<_, String>(turns)
        })
        .await
        .map_err(|err| format!("Failed to load session turns: {err}"))??;
        compact_tool_results_for_session_view(&mut turns);
        Ok(turns)
    }

    pub(crate) async fn settle_native_turn(
        &self,
        scope: SessionScope,
        sid: String,
        tid: String,
        index: usize,
        outcome: NativeTurnOutcome,
        ended: u64,
    ) -> Result<u64, String> {
        validate_session_id(&sid)?;
        let scope = self.enrich_scope(scope).await;
        let guard = self.io_lock.clone().lock_owned().await;
        // Use the same bucket selection and serialization boundary as save_session_turn.
        let bucket = if scope.is_empty() {
            self.locate_session_dir_async(&scope, &sid).await?
                .map_or_else(|| self.bucket_dir("default"), |r| r.dir)
        } else {
            self.resolve_sessions_dir_async(&scope, false).await?.dir
        };
        let count_path = self.navigation_count_path(&bucket);
        let completions = self.native_completions.clone();
        let repair = self.history_repair(&bucket, false);
        tokio::task::spawn_blocking(move || {
            let _guard = guard;
            let key = (bucket.clone(), sid.clone(), tid.clone(), index);
            let remember = |end_time| {
                completions.lock().unwrap_or_else(|e| e.into_inner()).insert(
                    key, NativeTurnSettlement { outcome, end_time },
                );
            };
            let path = session_turn_path(&bucket, &sid, index);
            if !path.try_exists().map_err(|e| e.to_string())? {
                // Never create an empty turn (or resurrect a deleted session).
                remember(ended);
                return Ok(ended);
            }
            let _writer = openbitfun_core::service::session::SessionWriteLock::try_acquire_for_operation(
                &bucket, &sid,
            ).map_err(|e| format!("Cannot lock native turn: {e}"))?;
            let raw = fs::read(&path).map_err(|e| e.to_string())?;
            let stored: StoredDialogTurnFile = serde_json::from_slice(&raw).map_err(|e| e.to_string())?;
            let turn = stored.turn;
            let status = outcome.status();
            if turn.session_id != sid || turn.turn_id != tid || turn.turn_index != index
                || stored.schema_version > u32::from(SESSION_STORAGE_SCHEMA_VERSION)
                || !matches!(turn.status, TurnStatus::InProgress) && turn.status != status
                || turn.extra.get("recovery").is_some_and(|v| !v.is_null())
                || bucket.join(&sid).join("session-revert.json").exists()
            {
                return Ok(ended);
            }
            if let Some(owner) = stored.persistence_writer {
                if owner != repair.writer_id()? {
                    return Ok(ended);
                }
            }
            let ended = turn.end_time.filter(|t| *t > 0).unwrap_or(ended.max(turn.start_time));
            // Keep unknown fields, tool receipts and attachments. All three terminal
            // fields become visible in one atomic rename.
            let mut doc: Value = serde_json::from_slice(&raw).map_err(|e| e.to_string())?;
            if let Some(obj) = doc.as_object_mut() {
                obj.remove("persistenceWriter");
                obj.remove("end_time");
                obj.remove("finish_reason");
            }
            doc["status"] = json!(status);
            doc["endTime"] = json!(ended);
            doc["finishReason"] = json!(outcome.finish_reason());
            atomic_write_json(&path, &doc)?;
            remember(ended);
            if let Some(mut meta) = read_session_metadata(&bucket, &sid)? {
                if let Some(head) = meta.last_turn.as_mut().filter(|h| {
                    h.turn_index == index && h.turn_id == tid
                        && (h.status == TurnStatus::InProgress || h.status == status)
                        && h.recovery_pending != Some(true)
                }) {
                    head.status = status;
                    head.end_time = Some(ended);
                    if turn.kind == DialogTurnKind::UserDialog {
                        meta.last_finished_at = Some(meta.last_finished_at.unwrap_or_default().max(ended));
                    }
                    write_session_metadata(&bucket, &meta)?;
                    upsert_session_index_entry(&bucket, &count_path, &meta, false, ended)?;
                }
            }
            Ok::<_, String>(ended)
        }).await.map_err(|e| format!("Native turn settlement task failed: {e}"))?
    }

    pub(crate) async fn persist_child_terminal(
        &self,
        mut scope: SessionScope,
        parent: &str,
        turn: DialogTurnData,
        outcome: NativeTurnOutcome,
    ) -> Result<u64, String> {
        if scope.is_empty() {
            if let Some(meta) = self.load_session_metadata(SessionScope::default(), parent).await? {
                scope = SessionScope {
                    workspace_id: meta.workspace_id,
                    workspace_path: meta.workspace_path,
                    project_workspace_id: meta.project_workspace_id,
                    project_workspace_path: meta.project_workspace_path,
                    remote_connection_id: meta.remote_connection_id,
                    remote_ssh_host: meta.remote_ssh_host,
                };
            }
        }
        let (sid, tid, index, ended) = (
            turn.session_id.clone(), turn.turn_id.clone(), turn.turn_index,
            turn.end_time.unwrap_or(turn.start_time),
        );
        // The fallback can only create a missing turn. A renderer checkpoint
        // can race it, but may never lose its richer tool and attachment data.
        self.save_session_turn_inner(scope.clone(), turn, &DaemonEventBus::new(1), true).await?;
        self.settle_native_turn(scope, sid, tid, index, outcome, ended).await
    }

    pub(crate) async fn save_session_turn(
        &self, scope: SessionScope, turn: DialogTurnData, events: &DaemonEventBus,
    ) -> Result<(), String> {
        self.save_session_turn_inner(scope, turn, events, false).await
    }

    async fn save_session_turn_inner(
        &self,
        scope: SessionScope,
        mut turn: DialogTurnData,
        events: &DaemonEventBus,
        only_if_missing: bool,
    ) -> Result<(), String> {
        validate_session_id(&turn.session_id)?;
        if turn.turn_id.trim().is_empty() {
            return Err("turn_id cannot be empty".to_string());
        }
        let now = now_unix_ms();
        if turn.timestamp == 0 {
            turn.timestamp = now;
        }
        if turn.start_time == 0 {
            turn.start_time = turn.timestamp;
        }
        turn.extra.remove("schema_version");
        turn.extra.remove("schemaVersion");

        let scope = self.enrich_scope(scope).await;
        let io_guard = self.io_lock.clone().lock_owned().await;
        let resolved = if scope.is_empty() {
            match self
                .locate_session_dir_async(&scope, &turn.session_id)
                .await?
            {
                Some(dir) => dir,
                None => ResolvedSessionsDir {
                    key: "default".to_string(),
                    dir: self.bucket_dir("default"),
                },
            }
        } else {
            self.resolve_sessions_dir_async(&scope, true).await?
        };
        let bucket_dir = resolved.dir;
        let count_path = self.navigation_count_path(&bucket_dir);
        let subagent_relationship = turn.user_message.metadata.as_ref()
            .and_then(|m| m.get("sessionRelationship"))
            .filter(|r| r.get("kind").and_then(Value::as_str) == Some("subagent"))
            .map(|r| serde_json::from_value::<SessionRelationship>(r.clone())).transpose()
            .map_err(|e| format!("Invalid child session relationship: {e}"))?;

        let repair = self.history_repair(&bucket_dir, false);
        let completions = self.native_completions.clone();
        let publication = tokio::task::spawn_blocking(move || {
            let _io_guard = io_guard;
            use openbitfun_core::service::session::{SessionWriteLock, SessionWriteLockError};
            // An ordinary save may borrow its process's session writer. Such
            // a loan is not authority to maintain *other* turns in the session.
            let (_writer, can_repair) = match SessionWriteLock::try_acquire_for_maintenance(
                &bucket_dir,
                &turn.session_id,
            ) {
                Ok(writer) => (writer, true),
                Err(SessionWriteLockError::InUse) => (
                    SessionWriteLock::try_acquire_for_operation(&bucket_dir, &turn.session_id)
                        .map_err(|e| format!("Cannot lock turn for persistence: {e}"))?,
                    false,
                ),
                Err(e) => return Err(format!("Cannot lock turn for persistence: {e}")),
            };
            if only_if_missing && (session_turn_path(&bucket_dir, &turn.session_id, turn.turn_index)
                .try_exists().map_err(|err| err.to_string())?
                || bucket_dir.join(&turn.session_id).join("session-revert.json").exists())
            {
                return Ok(None);
            }
            let existing = read_session_metadata(&bucket_dir, &turn.session_id)?;
            let completion = completions.lock().unwrap_or_else(|e| e.into_inner())
                .get(&(bucket_dir.clone(), turn.session_id.clone(), turn.turn_id.clone(), turn.turn_index))
                .copied();
            if turn.status == TurnStatus::InProgress
                && (completion.is_some() || !repair.protected(&turn.session_id, &turn.turn_id))
            {
                if turn_recovery::history_snapshot(
                    &bucket_dir,
                    &turn.session_id,
                    &turn.turn_id,
                    turn.turn_index,
                )
                .is_some_and(|previous| previous.status != TurnStatus::InProgress)
                {
                    // A delayed renderer checkpoint must not resurrect a settled
                    // turn (or overwrite its completed tool receipts).
                    return Ok(None);
                }
            }
            let had_turns_dir = session_turns_dir(&bucket_dir, &turn.session_id).is_dir();
            let previous_turn_state = if had_turns_dir {
                let turn_path = session_turn_path(&bucket_dir, &turn.session_id, turn.turn_index);
                match read_turn_file(&turn_path) {
                    Ok(prev) => Some(Some(prev)),
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => Some(None),
                    Err(_) => None,
                }
            } else {
                Some(None)
            };
            let previous = previous_turn_state.as_ref().and_then(Option::as_ref);
            if completion.is_some() && previous.is_some_and(|prev| {
                prev.session_id != turn.session_id || prev.turn_id != turn.turn_id
                    || prev.turn_index != turn.turn_index
            }) {
                // A rewind has reused this ordinal since the kernel finished.
                return Ok(None);
            }
            let same_previous = previous.filter(|prev| {
                prev.session_id == turn.session_id && prev.turn_id == turn.turn_id
                    && prev.turn_index == turn.turn_index && prev.status != TurnStatus::InProgress
            });
            if let Some(settlement) = completion {
                turn.status = settlement.outcome.status();
                turn.end_time = same_previous.and_then(|prev| prev.end_time)
                    .filter(|end| *end > 0)
                    .or_else(|| Some(settlement.end_time.max(turn.start_time)));
                turn.finish_reason = Some(settlement.outcome.finish_reason().into());
            } else if let Some(prev) = same_previous.filter(|prev| prev.status == turn.status) {
                // A richer terminal renderer save can arrive after LRU eviction or restart.
                if turn.end_time.unwrap_or_default() == 0 {
                    turn.end_time = prev.end_time;
                }
                if turn.finish_reason.is_none() {
                    turn.finish_reason.clone_from(&prev.finish_reason);
                }
            }
            let writer = (turn.status == TurnStatus::InProgress)
                .then(|| repair.writer_id())
                .transpose()?;
            write_session_turn(&bucket_dir, &mut turn, writer)?;

            let created_new_metadata = existing.is_none();
            let (mut metadata, publish) = match existing {
                Some(existing) => {
                    let was_draft = existing.is_unpublished_draft();
                    (existing, was_draft)
                }
                None => {
                    let preview_name = derive_title_from_turn(&turn);
                    let mut created = SessionMetadata {
                        session_id: turn.session_id.clone(),
                        session_name: preview_name,
                        agent_type: turn
                            .agent_type
                            .clone()
                            .unwrap_or_else(default_agent_type),
                        last_user_dialog_agent_type: turn.agent_type.clone(),
                        last_submitted_agent_type: turn.agent_type.clone(),
                        session_kind: SessionKind::Standard,
                        model_name: String::new(),
                        created_at: turn.timestamp.min(now),
                        last_active_at: now,
                        last_finished_at: None,
                        last_turn: None,
                        turn_count: 0,
                        message_count: 0,
                        tool_call_count: 0,
                        status: SessionStatus::Active,
                        tags: Vec::new(),
                        custom_metadata: None,
                        current_context_usage: None,
                        relationship: None,
                        todos: None,
                        review_action_state: None,
                        workspace_id: None,
                        project_workspace_id: None,
                        workspace_path: None,
                        project_workspace_path: None,
                        remote_connection_id: None,
                        remote_ssh_host: None,
                        workspace_hostname: None,
                        unread_completion: None,
                        needs_user_attention: None,
                        extra: Map::new(),
                    };
                    fill_scope_fields(&mut created, &scope);
                    (created, true)
                }
            };

            if let Some(link) = subagent_relationship {
                metadata.relationship = Some(link);
                metadata.session_kind = SessionKind::Subagent;
            }
            let effective_active_at = now.max(turn.timestamp);
            let refreshed_incrementally = match previous_turn_state.as_ref() {
                Some(previous_turn) => try_refresh_metadata_incrementally(
                    &bucket_dir,
                    &mut metadata,
                    &turn,
                    previous_turn.as_ref(),
                    !had_turns_dir,
                    effective_active_at,
                ),
                None => false,
            };
            if !refreshed_incrementally {
                let turns = read_all_session_turns(
                    &bucket_dir,
                    &turn.session_id,
                    can_repair.then_some(&repair),
                )?;
                if metadata.has_default_title() {
                    if let Some(first) = turns.iter().find(|t| t.kind == DialogTurnKind::UserDialog
                        && (!user_title_text(&t.user_message).is_empty() || is_image_only_message(&t.user_message))) {
                        metadata.session_name = derive_title_from_turn(first);
                    }
                }
                refresh_metadata_from_turns(&mut metadata, &turns, effective_active_at);
            }
            if let Some(ref agent_type) = turn.agent_type {
                if turn.kind == DialogTurnKind::UserDialog {
                    metadata.last_user_dialog_agent_type = Some(agent_type.clone());
                    metadata.last_submitted_agent_type = Some(agent_type.clone());
                }
            }
            write_session_metadata(&bucket_dir, &metadata)?;
            upsert_session_index_entry(
                &bucket_dir,
                &count_path,
                &metadata,
                created_new_metadata,
                now,
            )?;
            Ok::<_, String>(publish.then_some(metadata))
        })
        .await
        .map_err(|err| format!("Failed to save session turn: {err}"))??;

        if let Some(metadata) = publication {
            emit_session_created(events, &metadata);
        }
        Ok(())
    }

    fn build_live_session_checker(
        &self,
    ) -> impl Fn(&str) -> Result<bool, String> + Send + Sync + 'static {
        let live_kernel = self.history_kernel.get().cloned();
        let live_acp = self.get_acp_bridge();
        let live_guard = self.active_session_guard.get().cloned();
        move |candidate_id: &str| -> Result<bool, String> {
            if live_kernel
                .as_ref()
                .and_then(Weak::upgrade)
                .is_some_and(|km| km.active_turn_id(candidate_id).is_some())
            {
                return Ok(true);
            }
            if live_acp
                .as_ref()
                .is_some_and(|acp| acp.is_session_running(candidate_id))
            {
                return Ok(true);
            }
            if let Some(guard) = live_guard.as_ref() {
                return guard(candidate_id);
            }
            Ok(false)
        }
    }

    /// Atomically validates and deletes a root session together with all of its
    /// descendant child sessions inside a single `io_lock` acquisition:
    /// - Strictly confined to the requested workspace bucket when `scope` is non-empty.
    /// - Resolves the full subtree using both `relationship.parentSessionId` and
    ///   legacy `customMetadata.parentSessionId`.
    /// - Fails closed if any session metadata in the bucket is corrupted/unreadable.
    /// - Rejects if `expected_session_ids` is provided and the live subtree has
    ///   expanded with previously unconfirmed child sessions.
    /// - Rejects the entire subtree if ANY member (root or descendant) is active
    ///   or if live-state verification fails — zero partial deletions.
    pub(crate) async fn delete_session_subtree(
        &self,
        scope: SessionScope,
        root_session_id: &str,
        expected_session_ids: Option<&[String]>,
        events: &DaemonEventBus,
    ) -> Result<DeleteSessionSubtreeResult, String> {
        validate_session_id(root_session_id)?;
        let scope = self.enrich_scope(scope).await;
        let _io_guard = self.io_lock.lock().await;
        let Some(resolved) = self
            .locate_session_dir_for_write(&scope, root_session_id)
            .await?
        else {
            return Ok(DeleteSessionSubtreeResult {
                deleted_ids: Vec::new(),
                missing: true,
            });
        };
        let bucket_dir = resolved.dir;
        let count_path = self.navigation_count_path(&bucket_dir);
        let root_sid = root_session_id.to_string();
        let expected_set: Option<HashSet<String>> = expected_session_ids.map(|ids| {
            ids.iter()
                .map(|id| id.trim().to_string())
                .filter(|id| !id.is_empty())
                .collect()
        });

        let is_live = self.build_live_session_checker();
        let check_bucket = bucket_dir.clone();
        let check_root = root_sid.clone();
        let subtree_ids = tokio::task::spawn_blocking(move || -> Result<Vec<String>, String> {
            let all_sessions = read_all_session_metadata_from_dirs_strict(&check_bucket)?;
            let (by_id, children_by_parent) = build_session_subtree_index(all_sessions);
            let post_order = collect_subtree_post_order(&check_root, &children_by_parent);

            if let Some(expected) = expected_set.as_ref() {
                let mut unexpected: Vec<String> = post_order
                    .iter()
                    .filter(|sid| {
                        by_id
                            .get(*sid)
                            .map_or(true, SessionMetadata::published_in_history)
                            && !expected.contains(*sid)
                    })
                    .cloned()
                    .collect();
                if !unexpected.is_empty() {
                    unexpected.sort();
                    return Err(format!(
                        "Session subtree for '{check_root}' expanded since confirmation (unexpected child sessions: [{}]); refresh and confirm again",
                        unexpected.join(", ")
                    ));
                }
            }

            // Atomic whole-subtree live check BEFORE deleting any node.
            if let Some(active_id) = find_active_in_subtree(&post_order, &by_id, &is_live)? {
                if active_id == check_root {
                    return Err(format!(
                        "Cannot delete active running session '{check_root}'"
                    ));
                }
                return Err(format!(
                    "Cannot delete session '{check_root}': active child session '{active_id}' is still running"
                ));
            }

            Ok(post_order)
        })
        .await
        .map_err(|err| format!("Failed to inspect session subtree before delete: {err}"))??;

        if let Some(acp_bridge) = self.get_acp_bridge() {
            for sid in &subtree_ids {
                acp_bridge.release_session(sid).await;
            }
        }

        let delete_ids = subtree_ids.clone();
        tokio::task::spawn_blocking(move || -> Result<(), String> {
            let now = now_unix_ms();
            for sid in &delete_ids {
                let session_dir = bucket_dir.join(sid);
                let had_metadata_file = session_metadata_path(&bucket_dir, sid).is_file();
                if session_dir.exists() {
                    fs::remove_dir_all(&session_dir).map_err(|err| {
                        format!(
                            "Failed to remove session directory '{}': {err}",
                            session_dir.display()
                        )
                    })?;
                }
                remove_session_index_entry(&bucket_dir, &count_path, sid, had_metadata_file, now)?;
            }
            Ok(())
        })
        .await
        .map_err(|err| format!("Failed to delete session subtree: {err}"))??;
        drop(_io_guard);

        for sid in &subtree_ids {
            emit_session_deleted(events, sid);
        }
        Ok(DeleteSessionSubtreeResult {
            deleted_ids: subtree_ids,
            missing: false,
        })
    }

    async fn delete_session(
        &self,
        scope: SessionScope,
        session_id: &str,
        events: &DaemonEventBus,
    ) -> Result<(), String> {
        validate_session_id(session_id)?;
        if self.is_session_live_running(session_id)? {
            return Err(format!(
                "Cannot delete active running session '{session_id}'"
            ));
        }
        let scope = self.enrich_scope(scope).await;
        let _io_guard = self.io_lock.lock().await;
        let Some(resolved) = self.locate_session_dir_for_write(&scope, session_id).await? else {
            return Ok(());
        };
        let bucket_dir = resolved.dir;
        let count_path = self.navigation_count_path(&bucket_dir);
        let sid = session_id.to_string();
        // Check target session and all descendant sessions in the same bucket for
        // in-progress turns or live runtime activity before mutating anything.
        let is_live = self.build_live_session_checker();
        let check_bucket = bucket_dir.clone();
        let check_sid = sid.clone();
        let blocking_active = tokio::task::spawn_blocking(move || -> Result<Option<String>, String> {
            let all_sessions = read_all_session_metadata_from_dirs_strict(&check_bucket)?;
            let (by_id, children_by_parent) = build_session_subtree_index(all_sessions);
            let subtree_ids = collect_subtree_post_order(&check_sid, &children_by_parent);
            find_active_in_subtree(&subtree_ids, &by_id, &is_live)
        })
        .await
        .map_err(|err| format!("Failed to inspect session subtree before delete: {err}"))??;

        if let Some(active_id) = blocking_active {
            if active_id == session_id {
                return Err(format!(
                    "Cannot delete active running session '{session_id}'"
                ));
            }
            return Err(format!(
                "Cannot delete session '{session_id}': active child session '{active_id}' is still running"
            ));
        }

        // Release any active ACP runtime binding & replay journal before
        // deleting persisted files (matching Tauri's `delete_session_with_host_effects`).
        if let Some(acp_bridge) = self.get_acp_bridge() {
            acp_bridge.release_session(session_id).await;
        }
        tokio::task::spawn_blocking(move || {
            let session_dir = bucket_dir.join(&sid);
            let had_metadata_file = session_metadata_path(&bucket_dir, &sid).is_file();
            if session_dir.exists() {
                fs::remove_dir_all(&session_dir).map_err(|err| {
                    format!(
                        "Failed to remove session directory '{}': {err}",
                        session_dir.display()
                    )
                })?;
            }
            remove_session_index_entry(&bucket_dir, &count_path, &sid, had_metadata_file, now_unix_ms())
        })
        .await
        .map_err(|err| format!("Failed to delete session: {err}"))??;
        drop(_io_guard);

        emit_session_deleted(events, session_id);
        Ok(())
    }

    async fn touch_session_activity(
        &self,
        scope: SessionScope,
        session_id: &str,
    ) -> Result<(), String> {
        validate_session_id(session_id)?;
        let scope = self.enrich_scope(scope).await;
        let _io_guard = self.io_lock.lock().await;
        let resolved = self
            .locate_session_dir_async(&scope, session_id)
            .await?
            .ok_or_else(|| format!("Session not found: '{session_id}'"))?;
        let bucket_dir = resolved.dir;
        let count_path = self.navigation_count_path(&bucket_dir);
        let sid = session_id.to_string();
        tokio::task::spawn_blocking(move || {
            let mut metadata = read_session_metadata(&bucket_dir, &sid)?
                .ok_or_else(|| format!("Session not found: '{sid}'"))?;
            let now = now_unix_ms();
            metadata.last_active_at = now.max(metadata.last_active_at);
            write_session_metadata(&bucket_dir, &metadata)?;
            upsert_session_index_entry(&bucket_dir, &count_path, &metadata, false, now)
        })
        .await
        .map_err(|err| format!("Failed to touch session activity: {err}"))?
    }

    pub(crate) async fn update_session_title_with_source(
        &self,
        scope: SessionScope,
        session_id: &str,
        title: &str,
        user_edited: bool,
    ) -> Result<String, String> {
        validate_session_id(session_id)?;
        let normalized = title.trim().to_string();
        if normalized.is_empty() {
            return Err("Session title cannot be empty".to_string());
        }

        let scope = self.enrich_scope(scope).await;
        let _io_guard = self.io_lock.lock().await;
        let auto_image = !user_edited && normalized == "[Image]";
        let Some(resolved) = self.locate_session_dir_async(&scope, session_id).await? else {
            // Title generation may race the very first turn save. Its RPC
            // uses the proposed title on errors: don't echo an unproven image.
            return if auto_image { Ok("New Session".into()) }
                else { Err(format!("Session not found: '{session_id}'")) };
        };
        let bucket_dir = resolved.dir;
        let count_path = self.navigation_count_path(&bucket_dir);
        let sid = session_id.to_string();
        let final_title = tokio::task::spawn_blocking(move || {
            let Some(mut metadata) = read_session_metadata(&bucket_dir, &sid)? else {
                return if auto_image { Ok("New Session".into()) } else { Err(format!("Session not found: '{sid}'")) };
            };
            let existing_user_edited = metadata
                .custom_metadata
                .as_ref()
                .and_then(|c| c.get("titleUserEdited"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if !user_edited && existing_user_edited {
                return Ok::<String, String>(metadata.session_name);
            }
            // Older clients ask the contextual title RPC for "[Image]" even
            // when only the assistant spoke. Manual titles remain verbatim.
            let normalized = if auto_image {
                let Some(title) = confirmed_contextual_title(&bucket_dir, &sid) else {
                    return Ok(metadata.session_name);
                };
                title
            } else {
                normalized
            };
            let now = now_unix_ms();
            metadata.session_name = normalized.clone();
            metadata.last_active_at = now.max(metadata.last_active_at);
            let mut custom = metadata
                .custom_metadata
                .as_ref()
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            if user_edited {
                custom.insert("titleUserEdited".to_string(), Value::Bool(true));
                custom.insert("titleSource".to_string(), Value::String("text".to_string()));
            } else {
                custom
                    .entry("titleSource".to_string())
                    .or_insert_with(|| Value::String("generated".to_string()));
            }
            custom.remove("titleKey");
            custom.remove("titleParams");
            metadata.custom_metadata = Some(Value::Object(custom));

            write_session_metadata(&bucket_dir, &metadata)?;
            upsert_session_index_entry(&bucket_dir, &count_path, &metadata, false, now)?;
            Ok(normalized)
        })
        .await
        .map_err(|err| format!("Failed to update session title: {err}"))??;
        Ok(final_title)
    }

    async fn update_session_title(
        &self,
        scope: SessionScope,
        session_id: &str,
        title: &str,
    ) -> Result<String, String> {
        self.update_session_title_with_source(scope, session_id, title, true)
            .await
    }

    /// Resolve the execution owner independently of the history viewer, which can
    /// search unrelated projects. Raw kernel sessions may not have a record yet.
    pub(super) async fn native_selection_record(
        &self,
        requested: SessionScope,
        sid: &str,
    ) -> Result<(Option<PathBuf>, Option<SessionMetadata>), String> {
        validate_session_id(sid)?;
        let scope = self.enrich_scope(requested.clone()).await;
        if crate::chat_ai::is_acp_session_id_prefix(sid)
            || scope.remote_connection_id.is_some()
            || scope
                .remote_ssh_host
                .as_deref()
                .is_some_and(|h| !h.eq_ignore_ascii_case("localhost"))
        {
            return Err("Session is not owned by the local native engine".into());
        }

        let scoped = !scope.is_empty();
        let requested_dir = if scoped {
            Some(self.resolve_sessions_dir_async(&scope, false).await?.dir)
        } else {
            None
        };
        let id = sid.to_owned();
        let read = |dir: PathBuf| {
            let id = id.clone();
            tokio::task::spawn_blocking(move || read_session_metadata(&dir, &id))
        };
        let mut dir = requested_dir.clone();
        let mut record = None;
        if let Some(path) = &dir {
            record = read(path.clone()).await.map_err(|e| e.to_string())??;
        }
        if record.is_none() {
            if let Some(found) = self
                .locate_session_dir_async(&SessionScope::default(), sid)
                .await?
            {
                record = read(found.dir.clone()).await.map_err(|e| e.to_string())??;
                dir = Some(found.dir);
            }
        }
        if let Some(meta) = &record {
            if meta.session_id != sid
                || meta.remote_connection_id.is_some()
                || meta
                    .remote_ssh_host
                    .as_deref()
                    .is_some_and(|h| !h.eq_ignore_ascii_case("localhost"))
                || crate::chat_ai::is_acp_session_metadata(sid, meta)
            {
                return Err("Session is not owned by the local native engine".into());
            }
            let ids = [
                meta.workspace_id.as_deref(),
                meta.project_workspace_id.as_deref(),
            ];
            let execution_path = meta
                .extra
                .get("executionTarget")
                .or_else(|| meta.custom_metadata.as_ref()?.get("executionTarget"))
                .and_then(|target| target.get("rootPath").or_else(|| target.get("root_path")))
                .and_then(Value::as_str);
            let paths = [
                meta.workspace_path.as_deref(),
                meta.project_workspace_path.as_deref(),
                execution_path,
            ];
            let matches_path = |requested: &str| {
                paths.iter().flatten().any(|p| {
                    normalize_path_key(p, None, None) == normalize_path_key(requested, None, None)
                })
            };
            // Linked worktrees can use the execution or the owning project
            // identity. A cross-bucket legacy lookup needs positive proof.
            let foreign_bucket = scoped && requested_dir != dir;
            if [
                scope.workspace_id.as_deref(),
                requested.project_workspace_id.as_deref(),
            ]
            .into_iter()
            .flatten()
            .any(|id| ids.iter().any(Option::is_some) && !ids.contains(&Some(id)))
                || [
                    scope.workspace_path.as_deref(),
                    requested.project_workspace_path.as_deref(),
                ]
                .into_iter()
                .flatten()
                .any(|p| paths.iter().any(Option::is_some) && !matches_path(p))
                || (foreign_bucket && !scope.workspace_path.as_deref().is_some_and(matches_path))
            {
                return Err("Session does not belong to the selected workspace".into());
            }
        }
        Ok((dir, record))
    }

    /// One serialized read/modify/write for selectors and reused native workers.
    pub(super) async fn update_native_selection<T: Send + 'static>(
        &self,
        scope: SessionScope,
        session_id: &str,
        update: impl FnOnce(&mut SessionMetadata) -> Result<T, String> + Send + 'static,
    ) -> Result<Option<T>, String> {
        let scoped = !scope.is_empty();
        let _io_guard = self.io_lock.lock().await;
        let (dir, record) = self.native_selection_record(scope, session_id).await?;
        let (Some(dir), Some(mut metadata)) = (dir, record) else {
            return if scoped {
                Err("Session not found in the selected workspace".into())
            } else {
                Ok(None)
            };
        };
        let count_path = self.navigation_count_path(&dir);
        tokio::task::spawn_blocking(move || {
            let result = update(&mut metadata)?;
            write_session_metadata(&dir, &metadata)?;
            rebuild_and_write_index(&dir, &count_path, now_unix_ms())?;
            Ok(Some(result))
        })
        .await
        .map_err(|err| format!("Failed to persist session selection: {err}"))?
    }

    /// Persists a session's model / reasoning / routing selection into its
    /// on-disk `metadata.json` (if persisted) under `self.io_lock` and rebuilds
    /// the bucket index so un-opened sessions retain model switches across restarts.
    pub(crate) async fn persist_session_model_selection(
        &self,
        scope: SessionScope,
        session_id: &str,
        model_id: &str,
        resolved_model_id: &str,
        reasoning_preset: Option<Option<String>>,
        routing_mode: Option<String>,
        pool_binding: Option<crate::ai_tools::ModelPoolBinding>,
    ) -> Result<(), String> {
        let model_owned = model_id.to_owned();
        let deployment = resolved_model_id.to_owned();
        self.update_native_selection(scope, session_id, move |metadata| {
            metadata.model_name = model_owned;
            let mut custom = metadata
                .custom_metadata
                .as_ref()
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            if let Some(binding) = pool_binding {
                custom.insert(
                    "modelPoolBinding".into(),
                    serde_json::to_value(binding).map_err(|e| e.to_string())?,
                );
            } else {
                custom.remove("modelPoolBinding");
            }
            if let Some(opt_reasoning) = reasoning_preset {
                custom.remove("reasoning_preset");
                match opt_reasoning
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    Some(preset) => {
                        custom.insert("reasoningModelId".to_string(), Value::String(deployment));
                        custom.insert(
                            "reasoningPreset".to_string(),
                            Value::String(preset.to_string()),
                        );
                    }
                    None => {
                        custom.remove("reasoningPreset");
                        custom.remove("reasoningModelId");
                    }
                }
            }
            if let Some(mode) = routing_mode
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                custom.insert("routingMode".to_string(), Value::String(mode.to_string()));
            }
            metadata.custom_metadata = if custom.is_empty() {
                None
            } else {
                Some(Value::Object(custom))
            };
            Ok(())
        })
        .await
        .map(|_| ())
    }

    /// Persists a session's active harness preset / mode selection (`agent_type`)
    /// into its on-disk `metadata.json` and rebuilds the bucket index so mode
    /// switches (e.g. `autopilot`, `plan`, `review`, `freehand`) survive session
    /// switches and app restarts.
    pub(crate) async fn persist_session_mode_selection(
        &self,
        scope: SessionScope,
        session_id: &str,
        mode_id: &str,
    ) -> Result<(), String> {
        let mode_owned = mode_id.trim().to_owned();
        if mode_owned.is_empty() {
            return Ok(());
        }
        self.update_native_selection(scope, session_id, move |metadata| {
            if !metadata.agent_type.trim().starts_with("acp:") {
                metadata.agent_type = mode_owned;
            }
            Ok(())
        })
        .await
        .map(|_| ())
    }

    pub(crate) async fn set_session_archived_if_inactive(
        &self,
        scope: SessionScope,
        session_id: &str,
        archived: bool,
        extra_active_check: Arc<dyn Fn(&str) -> Result<bool, String> + Send + Sync>,
    ) -> Result<ArchiveTransition, String> {
        validate_session_id(session_id)?;
        let scope = self.enrich_scope(scope).await;
        let _io_guard = self.io_lock.lock().await;
        let Some(resolved) = self.locate_session_dir_for_write(&scope, session_id).await? else {
            return Ok(ArchiveTransition::Missing);
        };
        let bucket_dir = resolved.dir;
        let count_path = self.navigation_count_path(&bucket_dir);
        let sid = session_id.to_string();
        let is_live = self.build_live_session_checker();
        tokio::task::spawn_blocking(move || {
            let Some(mut metadata) = read_session_metadata(&bucket_dir, &sid)? else {
                return Ok(ArchiveTransition::Missing);
            };
            if archived {
                // Strictly scan the bucket under io_lock to verify that neither the target
                // nor any descendant session is active (fail-closed on corrupted metadata
                // or live-guard errors).
                let all_sessions = read_all_session_metadata_from_dirs_strict(&bucket_dir)?;
                let (by_id, children_by_parent) = build_session_subtree_index(all_sessions);
                let subtree_ids = collect_subtree_post_order(&sid, &children_by_parent);
                let combined_live = |candidate_id: &str| -> Result<bool, String> {
                    if is_live(candidate_id)? {
                        return Ok(true);
                    }
                    extra_active_check(candidate_id)
                };
                if find_active_in_subtree(&subtree_ids, &by_id, &combined_live)?.is_some() {
                    return Ok(ArchiveTransition::SkippedActive);
                }
                if metadata.status == SessionStatus::Archived {
                    return Ok(ArchiveTransition::AlreadyInTargetState);
                }
                metadata.status = SessionStatus::Archived;
            } else {
                if metadata.status != SessionStatus::Archived {
                    return Ok(ArchiveTransition::AlreadyInTargetState);
                }
                metadata.status = SessionStatus::Active;
            }
            let now = now_unix_ms();
            write_session_metadata(&bucket_dir, &metadata)?;
            rebuild_and_write_index(&bucket_dir, &count_path, now)?;
            Ok(ArchiveTransition::Updated)
        })
        .await
        .map_err(|err| format!("Failed to set session archived state: {err}"))?
    }

    pub(crate) async fn set_session_archived(
        &self,
        scope: SessionScope,
        session_id: &str,
        archived: bool,
    ) -> Result<(), String> {
        match self
            .set_session_archived_if_inactive(scope, session_id, archived, Arc::new(|_| Ok(false)))
            .await?
        {
            ArchiveTransition::Updated | ArchiveTransition::AlreadyInTargetState => Ok(()),
            ArchiveTransition::SkippedActive => Err(format!(
                "Cannot archive active running session '{session_id}'"
            )),
            ArchiveTransition::Missing => Err(format!("Session not found: '{session_id}'")),
        }
    }

    async fn archive_all_sessions(&self, scope: SessionScope) -> Result<u32, String> {
        let scope = self.enrich_scope(scope).await;
        let _io_guard = self.io_lock.lock().await;
        let resolved = self.resolve_sessions_dir_async(&scope, false).await?;
        let bucket_dir = resolved.dir;
        let count_path = self.navigation_count_path(&bucket_dir);
        let is_live = self.build_live_session_checker();
        tokio::task::spawn_blocking(move || {
            let sessions = read_all_session_metadata_from_dirs_strict(&bucket_dir)?;
            let (by_id, children_by_parent) = build_session_subtree_index(sessions);
            // Phase 1: check every candidate subtree BEFORE mutating any file so live-guard
            // errors fail closed with zero partial writes.
            let mut to_archive: Vec<SessionMetadata> = Vec::new();
            for meta in by_id.values() {
                if meta.visible_in_navigation() && meta.session_kind == SessionKind::Standard {
                    let subtree_ids =
                        collect_subtree_post_order(&meta.session_id, &children_by_parent);
                    if find_active_in_subtree(&subtree_ids, &by_id, &is_live)?.is_some() {
                        continue;
                    }
                    to_archive.push(meta.clone());
                }
            }
            // Phase 2: persist archived status for verified inactive sessions.
            let mut count: u32 = 0;
            for mut meta in to_archive {
                meta.status = SessionStatus::Archived;
                write_session_metadata(&bucket_dir, &meta)?;
                count = count.saturating_add(1);
            }
            if count > 0 {
                rebuild_and_write_index(&bucket_dir, &count_path, now_unix_ms())?;
            }
            Ok(count)
        })
        .await
        .map_err(|err| format!("Failed to archive all sessions: {err}"))?
    }

    async fn list_archived_sessions(
        &self,
        scope: SessionScope,
    ) -> Result<Vec<SessionMetadata>, String> {
        let sessions = self.list_persisted_sessions(scope).await?;
        Ok(sessions
            .into_iter()
            .filter(|meta| meta.status == SessionStatus::Archived)
            .collect())
    }

    async fn delete_all_archived_sessions(
        &self,
        scope: SessionScope,
        events: &DaemonEventBus,
    ) -> Result<Vec<String>, String> {
        let scope = self.enrich_scope(scope).await;
        let _io_guard = self.io_lock.lock().await;
        let resolved = self.resolve_sessions_dir_async(&scope, false).await?;
        let bucket_dir = resolved.dir;
        let count_path = self.navigation_count_path(&bucket_dir);
        let is_live = self.build_live_session_checker();
        let check_bucket = bucket_dir.clone();
        // Phase 1: verify all archived candidates and their subtrees BEFORE deleting anything
        // so live-guard failures or corrupted metadata fail closed with zero partial deletions.
        let to_delete = tokio::task::spawn_blocking(move || -> Result<Vec<String>, String> {
            let sessions = read_all_session_metadata_from_dirs_strict(&check_bucket)?;
            let (by_id, children_by_parent) = build_session_subtree_index(sessions);
            let mut eligible = Vec::new();
            for meta in by_id.values() {
                if !meta.is_hidden_from_user_lists() && meta.status == SessionStatus::Archived {
                    let subtree_ids =
                        collect_subtree_post_order(&meta.session_id, &children_by_parent);
                    if find_active_in_subtree(&subtree_ids, &by_id, &is_live)?.is_some() {
                        continue;
                    }
                    eligible.push(meta.session_id.clone());
                }
            }
            eligible.sort();
            Ok(eligible)
        })
        .await
        .map_err(|err| format!("Failed to inspect archived sessions before delete: {err}"))??;

        if let Some(acp_bridge) = self.get_acp_bridge() {
            for sid in &to_delete {
                acp_bridge.release_session(sid).await;
            }
        }

        let delete_ids = to_delete.clone();
        let deleted_ids = tokio::task::spawn_blocking(move || {
            let mut deleted_ids = Vec::new();
            for sid in delete_ids {
                let dir = bucket_dir.join(&sid);
                if dir.exists() {
                    fs::remove_dir_all(&dir).map_err(|err| {
                        format!("Failed to delete archived session '{sid}': {err}")
                    })?;
                }
                deleted_ids.push(sid);
            }
            if !deleted_ids.is_empty() {
                rebuild_and_write_index(&bucket_dir, &count_path, now_unix_ms())?;
            }
            Ok::<Vec<String>, String>(deleted_ids)
        })
        .await
        .map_err(|err| format!("Failed to delete archived sessions: {err}"))??;
        drop(_io_guard);

        for session_id in &deleted_ids {
            emit_session_deleted(events, session_id);
        }
        Ok(deleted_ids)
    }

    async fn branch_session(
        &self,
        scope: SessionScope,
        source_session_id: &str,
        source_turn_id: Option<&str>,
        events: &DaemonEventBus,
    ) -> Result<SessionBranchResult, String> {
        validate_session_id(source_session_id)?;
        let scope = self.enrich_scope(scope).await;
        let _io_guard = self.io_lock.lock().await;
        let resolved = self
            .locate_session_dir_async(&scope, source_session_id)
            .await?
            .ok_or_else(|| format!("Source session not found: '{source_session_id}'"))?;
        let bucket_dir = resolved.dir;
        let count_path = self.navigation_count_path(&bucket_dir);
        let src_sid = source_session_id.to_string();
        let src_turn_id = source_turn_id.map(str::to_string);

        let new_meta = tokio::task::spawn_blocking(move || {
            let source_meta = read_session_metadata(&bucket_dir, &src_sid)?
                .ok_or_else(|| format!("Source session not found: '{src_sid}'"))?;
            let source_turns = read_all_session_turns(&bucket_dir, &src_sid, None)?;

            let (copied_turns, origin_turn_id, origin_turn_index) = match src_turn_id.as_deref() {
                Some(turn_id) => {
                    let trimmed = turn_id.trim();
                    if trimmed.is_empty() {
                        return Err("source_turn_id cannot be empty".to_string());
                    }
                    let pos = source_turns
                        .iter()
                        .position(|turn| turn.turn_id == trimmed)
                        .ok_or_else(|| {
                            format!(
                                "Turn '{trimmed}' not found in session '{src_sid}'"
                            )
                        })?;
                    let slice = source_turns[..=pos].to_vec();
                    let idx = source_turns[pos].turn_index;
                    (slice, Some(trimmed.to_string()), Some(idx))
                }
                None => {
                    let last_id = source_turns.last().map(|t| t.turn_id.clone());
                    let last_idx = source_turns.last().map(|t| t.turn_index);
                    (source_turns, last_id, last_idx)
                }
            };

            let existing_all = read_all_session_metadata(&bucket_dir)?;
            let (base_title, ordinal) =
                resolve_branch_title(&source_meta, &source_meta.session_name, &existing_all);
            let target_session_name = format!("{base_title} ({ordinal})");
            let target_session_id = generate_session_id();
            let now = now_unix_ms();

            let mut reindexed_turns = Vec::with_capacity(copied_turns.len());
            for (idx, mut turn) in copied_turns.into_iter().enumerate() {
                turn.session_id = target_session_id.clone();
                turn.turn_index = idx;
                write_session_turn(&bucket_dir, &mut turn, None)?;
                reindexed_turns.push(turn);
            }

            let mut custom = source_meta
                .custom_metadata
                .as_ref()
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            for key in LINEAGE_CUSTOM_METADATA_KEYS {
                custom.remove(*key);
            }
            custom.insert(
                "forkOrigin".to_string(),
                serde_json::json!({
                    "sessionId": src_sid,
                    "turnId": origin_turn_id,
                    "turnIndex": origin_turn_index,
                    "baseTitle": base_title,
                }),
            );

            // Match Tauri's `services_core::session::lineage::build_branch_custom_metadata`:
            // isolate forked/copied ACP sessions from the source's remote ACP trajectory
            // while carrying forward active model & thinking overrides and marking
            // `acpSeedHistoryContextPending` when history turns were copied.
            let is_acp_session = source_meta.agent_type.starts_with("acp:")
                || custom
                    .get("sessionProvider")
                    .and_then(Value::as_str)
                    == Some("acp")
                || custom
                    .get("acpClientId")
                    .and_then(Value::as_str)
                    .is_some_and(|id| !id.trim().is_empty());
            if is_acp_session {
                if !custom
                    .get("acpDefaultModelId")
                    .and_then(Value::as_str)
                    .is_some_and(|v| !v.trim().is_empty())
                {
                    if let Some(model_id) = custom
                        .get("acpSessionOptions")
                        .and_then(|opts| opts.get("currentModelId"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|v| !v.is_empty())
                        .map(ToOwned::to_owned)
                    {
                        custom.insert("acpDefaultModelId".to_string(), Value::String(model_id));
                    }
                }
                if !custom
                    .get("acpDefaultReasoningPreset")
                    .and_then(Value::as_str)
                    .is_some_and(|v| !v.trim().is_empty())
                {
                    if let Some(reasoning) = custom
                        .get("acpSessionOptions")
                        .and_then(|opts| opts.get("configOptions"))
                        .and_then(Value::as_array)
                        .and_then(|options| {
                            options.iter().find_map(|opt| {
                                let is_thinking = opt
                                    .get("category")
                                    .and_then(Value::as_str)
                                    == Some("thought_level")
                                    || matches!(
                                        opt.get("id").and_then(Value::as_str),
                                        Some("thought_level" | "thinking")
                                    );
                                is_thinking
                                    .then(|| {
                                        opt.get("currentValue")
                                            .and_then(Value::as_str)
                                            .map(str::trim)
                                            .filter(|v| !v.is_empty())
                                            .map(ToOwned::to_owned)
                                    })
                                    .flatten()
                            })
                        })
                    {
                        custom.insert(
                            "acpDefaultReasoningPreset".to_string(),
                            Value::String(reasoning),
                        );
                    }
                }
                for key in [
                    "acpRemoteSessionId",
                    "acpResumeStrategy",
                    "acpLastResumeError",
                    "acpPendingTurn",
                    "acpHistoryGap",
                    "acpRestoreRequired",
                    "acpHistoryRepairAttempt",
                    "acpRuntimeFromTurn",
                ] {
                    custom.remove(key);
                }
                if !reindexed_turns.is_empty() {
                    custom.insert(
                        "acpSeedHistoryContextPending".to_string(),
                        Value::Bool(true),
                    );
                } else {
                    custom.remove("acpSeedHistoryContextPending");
                }
            }

            let filtered_tags: Vec<String> = source_meta
                .tags
                .iter()
                .filter(|tag| !BRANCH_EXCLUDED_TAGS.contains(&tag.as_str()))
                .cloned()
                .collect();

            let mut new_meta = source_meta;
            new_meta.session_id = target_session_id;
            new_meta.session_name = target_session_name;
            new_meta.session_kind = SessionKind::Standard;
            new_meta.created_at = now;
            new_meta.last_active_at = now;
            new_meta.status = SessionStatus::Active;
            new_meta.relationship = None;
            new_meta.tags = filtered_tags;
            new_meta.unread_completion = None;
            new_meta.needs_user_attention = None;
            new_meta.custom_metadata = Some(Value::Object(custom));
            refresh_metadata_from_turns(&mut new_meta, &reindexed_turns, now);

            write_session_metadata(&bucket_dir, &new_meta)?;
            upsert_session_index_entry(&bucket_dir, &count_path, &new_meta, true, now)?;
            Ok::<SessionMetadata, String>(new_meta)
        })
        .await
        .map_err(|err| format!("Failed to branch session: {err}"))??;
        drop(_io_guard);

        emit_session_created(events, &new_meta);

        Ok(SessionBranchResult {
            session_id: new_meta.session_id,
            session_name: new_meta.session_name,
            agent_type: new_meta.agent_type,
        })
    }

    async fn get_session_lineage(
        &self,
        scope: SessionScope,
        anchor_session_id: &str,
    ) -> Result<Option<SessionLineageSnapshot>, String> {
        let trimmed = anchor_session_id.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        validate_session_id(trimmed)?;

        let scope = self.enrich_scope(scope).await;
        let Some(resolved) = self.locate_session_dir_async(&scope, trimmed).await? else {
            return Ok(None);
        };
        let bucket_dir = resolved.dir;
        let all = tokio::task::spawn_blocking(move || read_display_catalog(&bucket_dir))
            .await
            .map_err(|err| format!("Failed to scan lineage metadata: {err}"))??;
        let by_id: HashMap<String, SessionMetadata> = all
            .into_iter()
            .map(|m| (m.session_id.clone(), m))
            .collect();
        if !by_id.contains_key(trimmed) {
            return Ok(None);
        }

        let mut root_session_id = trimmed.to_string();
        let mut seen = HashSet::from([root_session_id.clone()]);
        while let Some(parent_id) = by_id
            .get(&root_session_id)
            .and_then(SessionMetadata::parent_session_id)
            .filter(|pid| by_id.contains_key(pid))
        {
            if !seen.insert(parent_id.clone()) {
                root_session_id = trimmed.to_string();
                break;
            }
            root_session_id = parent_id;
        }

        let mut children_by_parent: HashMap<String, Vec<String>> = HashMap::new();
        for meta in by_id.values() {
            if let Some(parent_id) = meta.parent_session_id() {
                if by_id.contains_key(&parent_id) {
                    children_by_parent
                        .entry(parent_id)
                        .or_default()
                        .push(meta.session_id.clone());
                }
            }
        }
        for child_ids in children_by_parent.values_mut() {
            child_ids.sort_by(|a, b| {
                let left = by_id.get(a).map(|m| m.created_at).unwrap_or(0);
                let right = by_id.get(b).map(|m| m.created_at).unwrap_or(0);
                left.cmp(&right).then_with(|| a.cmp(b))
            });
        }

        let mut visited = HashSet::new();
        let mut ordered = Vec::new();
        collect_lineage_preorder(&root_session_id, &children_by_parent, &mut visited, &mut ordered);

        let entries = ordered
            .into_iter()
            .filter_map(|id| by_id.get(&id))
            .map(|meta| {
                let parent_session_id = meta.parent_session_id();
                let parent_tool_call_id = meta
                    .relationship
                    .as_ref()
                    .and_then(|rel| rel.parent_tool_call_id.clone())
                    .or_else(|| {
                        meta.custom_metadata
                            .as_ref()
                            .and_then(|c| c.get("parentToolCallId"))
                            .and_then(Value::as_str)
                            .map(str::to_string)
                    });
                let subagent_type = meta
                    .relationship
                    .as_ref()
                    .and_then(|rel| rel.subagent_type.clone())
                    .or_else(|| {
                        meta.custom_metadata
                            .as_ref()
                            .and_then(|c| c.get("subagentType"))
                            .and_then(Value::as_str)
                            .map(str::to_string)
                    });
                SessionLineageEntry {
                    session_id: meta.session_id.clone(),
                    session_name: meta.session_name.clone(),
                    agent_type: meta.agent_type.clone(),
                    created_at_ms: meta.created_at,
                    status: meta.status,
                    active_turn_id: None,
                    parent_session_id,
                    parent_tool_call_id,
                    subagent_type,
                    agent_id: None,
                    workspace_id: meta.workspace_id.clone().or_else(|| scope.workspace_id.clone()),
                    workspace_path: meta
                        .workspace_path
                        .clone()
                        .or_else(|| scope.workspace_path.clone()),
                    remote_connection_id: meta.remote_connection_id.clone(),
                    remote_ssh_host: meta.remote_ssh_host.clone(),
                    unread_completion: meta.unread_completion.clone(),
                    needs_user_attention: meta.needs_user_attention.clone(),
                }
            })
            .collect();

        Ok(Some(SessionLineageSnapshot {
            root_session_id,
            sessions: entries,
        }))
    }

    async fn search_session_content(
        &self,
        scope: SessionScope,
        raw_query: &str,
        limit: usize,
        include_archived: bool,
    ) -> Result<SessionContentSearchResponse, String> {
        let query = raw_query.trim().to_lowercase();
        let limit = limit.clamp(1, MAX_SEARCH_LIMIT);
        if query.is_empty() {
            return Ok(SessionContentSearchResponse {
                hits: Vec::new(),
                truncated: false,
            });
        }

        let scope = self.enrich_scope(scope).await;
        let search_dirs: Vec<PathBuf> = if scope.is_empty() && self.projects_root.is_some() {
            let projects_root = self.projects_root.clone();
            let workspaces_dir = self.workspaces_dir();
            tokio::task::spawn_blocking(move || {
                list_all_session_dirs(projects_root.as_deref(), &workspaces_dir)
                    .into_iter()
                    .map(|entry| entry.dir)
                    .collect()
            })
            .await
            .map_err(|err| format!("Failed to enumerate session directories: {err}"))?
        } else {
            let resolved = self.resolve_sessions_dir_async(&scope, false).await?;
            vec![resolved.dir]
        };

        let hits = tokio::task::spawn_blocking(move || {
            let mut hits = Vec::new();
            let mut seen_sessions = HashSet::new();
            for bucket_dir in search_dirs {
                let sessions = read_display_catalog(&bucket_dir)?;

                for meta in sessions {
                    if !seen_sessions.insert(meta.session_id.clone()) {
                        continue;
                    }
                    if !meta.published_in_history() {
                        continue;
                    }
                    let archived = meta.status == SessionStatus::Archived;
                    if archived && !include_archived {
                        continue;
                    }
                    let updated_at_ms = meta.last_active_at as i64;

                    if let Some(score) = match_score(&meta.session_name, &query, 95.0, 80.0) {
                        hits.push(SessionSearchHit {
                            kind: SessionSearchHitKind::Session,
                            matched_field: SessionSearchMatchField::Title,
                            session_id: meta.session_id.clone(),
                            session_title: meta.session_name.clone(),
                            turn_id: None,
                            turn_index: None,
                            snippet: build_snippet(&meta.session_name, &query),
                            archived,
                            updated_at_ms,
                            score,
                        });
                    }

                    let joined_tags = meta.tags.join(", ");
                    if !joined_tags.is_empty() {
                        if let Some(score) = match_score(&joined_tags, &query, 75.0, 65.0) {
                            hits.push(SessionSearchHit {
                                kind: SessionSearchHitKind::Session,
                                matched_field: SessionSearchMatchField::Tags,
                                session_id: meta.session_id.clone(),
                                session_title: meta.session_name.clone(),
                                turn_id: None,
                                turn_index: None,
                                snippet: build_snippet(&joined_tags, &query),
                                archived,
                                updated_at_ms,
                                score,
                            });
                        }
                    }

                    let turns = read_all_session_turns(&bucket_dir, &meta.session_id, None)?;
                    for (ordinal, turn) in turns.iter().enumerate() {
                        if let Some(score) =
                            match_score(&turn.user_message.content, &query, 70.0, 60.0)
                        {
                            hits.push(SessionSearchHit {
                                kind: SessionSearchHitKind::Message,
                                matched_field: SessionSearchMatchField::UserMessage,
                                session_id: meta.session_id.clone(),
                                session_title: meta.session_name.clone(),
                                turn_id: Some(turn.turn_id.clone()),
                                turn_index: Some(ordinal),
                                snippet: build_snippet(&turn.user_message.content, &query),
                                archived,
                                updated_at_ms,
                                score,
                            });
                        }

                        let assistant_text = collect_assistant_text(turn);
                        if !assistant_text.is_empty() {
                            if let Some(score) = match_score(&assistant_text, &query, 65.0, 50.0) {
                                hits.push(SessionSearchHit {
                                    kind: SessionSearchHitKind::Message,
                                    matched_field: SessionSearchMatchField::AssistantMessage,
                                    session_id: meta.session_id.clone(),
                                    session_title: meta.session_name.clone(),
                                    turn_id: Some(turn.turn_id.clone()),
                                    turn_index: Some(ordinal),
                                    snippet: build_snippet(&assistant_text, &query),
                                    archived,
                                    updated_at_ms,
                                    score,
                                });
                            }
                        }
                    }
                }
            }
            Ok::<Vec<SessionSearchHit>, String>(hits)
        })
        .await
        .map_err(|err| format!("Session content search task failed: {err}"))??;
        let mut hits = hits;

        hits.sort_by(|a, b| {
            b.score
                .total_cmp(&a.score)
                .then_with(|| b.updated_at_ms.cmp(&a.updated_at_ms))
                .then_with(|| a.session_id.cmp(&b.session_id))
        });

        let truncated = hits.len() > limit;
        hits.truncate(limit);

        Ok(SessionContentSearchResponse { hits, truncated })
    }

    async fn search_referenceable_sessions(
        &self,
        query: Option<String>,
        limit: usize,
    ) -> Result<Vec<SessionReferenceCandidate>, String> {
        let normalized_query = query.map(|q| q.trim().to_lowercase());
        if normalized_query.as_deref() == Some("") {
            return Ok(Vec::new());
        }
        let limit = limit.clamp(1, MAX_REFERENCEABLE_LIMIT);

        let registry = {
            let guard = self.inner.lock().await;
            guard.registry.clone()
        };
        let projects_root = self.projects_root.clone();
        let workspaces_dir = self.workspaces_dir();
        let mut candidates = tokio::task::spawn_blocking(move || {
            let mut candidates = Vec::new();
            let mut seen_sessions = HashSet::new();
            for entry in list_all_session_dirs(projects_root.as_deref(), &workspaces_dir) {
                let bucket = entry.key;
                let bucket_dir = entry.dir;
                let sessions = read_display_catalog(&bucket_dir)?;
                let fallback_ws_id = registry
                    .bucket_ids
                    .get(&bucket)
                    .cloned()
                    .unwrap_or_else(|| bucket.clone());
                let fallback_ws_path = registry
                    .bucket_paths
                    .get(&bucket)
                    .cloned()
                    .unwrap_or_default();
                let fallback_conn = registry.bucket_remote_connections.get(&bucket).cloned();
                let fallback_host = registry.bucket_remote_hosts.get(&bucket).cloned();

                for meta in sessions {
                    if !meta.published_in_history()
                        || meta.status == SessionStatus::Archived
                        || meta.session_kind != SessionKind::Standard
                    {
                        continue;
                    }
                    if !seen_sessions.insert(meta.session_id.clone()) {
                        continue;
                    }
                    if let Some(ref q) = normalized_query {
                        if !meta.session_name.to_lowercase().contains(q) {
                            continue;
                        }
                    }

                    let ws_id = meta
                        .workspace_id
                        .clone()
                        .unwrap_or_else(|| fallback_ws_id.clone());
                    let ws_path = meta
                        .workspace_path
                        .clone()
                        .unwrap_or_else(|| fallback_ws_path.clone());
                    let workspace_label = workspace_label_from_path(&ws_path, &ws_id);

                    candidates.push(SessionReferenceCandidate {
                        session_id: meta.session_id,
                        session_name: meta.session_name,
                        workspace_id: ws_id,
                        workspace_path: ws_path,
                        remote_connection_id: meta
                            .remote_connection_id
                            .or_else(|| fallback_conn.clone()),
                        remote_ssh_host: meta.remote_ssh_host.or_else(|| fallback_host.clone()),
                        workspace_label,
                        last_activity_at: meta.last_active_at,
                    });
                }
            }
            Ok::<Vec<SessionReferenceCandidate>, String>(candidates)
        })
        .await
        .map_err(|err| format!("Search referenceable sessions task failed: {err}"))??;

        candidates.sort_by(|a, b| {
            b.last_activity_at
                .cmp(&a.last_activity_at)
                .then_with(|| a.session_id.cmp(&b.session_id))
        });
        candidates.truncate(limit);
        Ok(candidates)
    }

    async fn get_session_usage_report(
        &self,
        scope: SessionScope,
        session_id: &str,
        include_hidden_subagents: bool,
    ) -> Result<Value, String> {
        validate_session_id(session_id)?;
        let scope = self.enrich_scope(scope).await;
        let (metadata, turns) = self.load_session_for_view(scope.clone(), session_id).await?
            .ok_or_else(|| format!("Session not found: '{session_id}'"))?;

        Ok(build_usage_report(
            &metadata,
            &turns,
            &scope,
            include_hidden_subagents,
        ))
    }

    async fn restore_session(
        &self,
        scope: SessionScope,
        session_id: &str,
    ) -> Result<SessionResponse, String> {
        let meta = self
            .load_session_metadata(scope, session_id)
            .await?
            .ok_or_else(|| format!("Session not found: '{session_id}'"))?;
        Ok(metadata_to_session_response(&meta))
    }

    async fn restore_session_with_turns(
        &self,
        scope: SessionScope,
        session_id: &str,
    ) -> Result<RestoreSessionWithTurnsResponse, String> {
        validate_session_id(session_id)?;
        let scope = self.enrich_scope(scope).await;
        let resolved = self
            .locate_session_dir_async(&scope, session_id)
            .await?
            .ok_or_else(|| format!("Session not found: '{session_id}'"))?;
        let bucket_dir = resolved.dir;
        let sid = session_id.to_string();
        let repair = self.history_repair(&bucket_dir, true);
        let (meta, mut turns) = tokio::task::spawn_blocking(move || {
            let meta = read_display_metadata(&bucket_dir, &sid)?
                .ok_or_else(|| format!("Session not found: '{sid}'"))?;
            let turns = read_all_session_turns(&bucket_dir, &sid, Some(&repair))?;
            Ok::<(SessionMetadata, Vec<DialogTurnData>), String>((meta, turns))
        })
        .await
        .map_err(|err| format!("Restore session read task failed: {err}"))??;
        compact_tool_results_for_session_view(&mut turns);
        Ok(RestoreSessionWithTurnsResponse {
            session: metadata_to_session_response(&meta),
            turns,
        })
    }
}

fn list_all_buckets_in(workspaces_dir: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(workspaces_dir) else {
        return Vec::new();
    };
    let mut buckets = Vec::new();
    for entry in entries.flatten() {
        if matches!(entry.file_type(), Ok(t) if t.is_dir()) {
            if let Some(name) = entry.file_name().to_str() {
                buckets.push(name.to_string());
            }
        }
    }
    buckets.sort();
    buckets
}

fn list_all_session_dirs(
    projects_root: Option<&Path>,
    workspaces_dir: &Path,
) -> Vec<ResolvedSessionsDir> {
    let mut dirs = Vec::new();
    let mut seen = HashSet::new();

    if let Some(projects_root) = projects_root {
        if let Ok(entries) = fs::read_dir(projects_root) {
            let mut project_keys = Vec::new();
            for entry in entries.flatten() {
                if matches!(entry.file_type(), Ok(t) if t.is_dir()) {
                    if let Some(name) = entry.file_name().to_str() {
                        project_keys.push(name.to_string());
                    }
                }
            }
            project_keys.sort();
            for key in project_keys {
                let sessions_dir = projects_root.join(&key).join("sessions");
                if sessions_dir.is_dir() && seen.insert(sessions_dir.clone()) {
                    dirs.push(ResolvedSessionsDir {
                        key,
                        dir: sessions_dir,
                    });
                }
            }
        }
    }

    for bucket in list_all_buckets_in(workspaces_dir) {
        let dir = workspaces_dir.join(&bucket);
        if seen.insert(dir.clone()) {
            dirs.push(ResolvedSessionsDir { key: bucket, dir });
        }
    }

    dirs
}

// ============================================================================
// Pure helpers & filesystem persistence
// ============================================================================

fn session_metadata_path(bucket_dir: &Path, session_id: &str) -> PathBuf {
    bucket_dir.join(session_id).join("metadata.json")
}

fn session_turns_dir(bucket_dir: &Path, session_id: &str) -> PathBuf {
    bucket_dir.join(session_id).join("turns")
}

fn session_turn_path(bucket_dir: &Path, session_id: &str, turn_index: usize) -> PathBuf {
    session_turns_dir(bucket_dir, session_id).join(format!("turn-{turn_index:04}.json"))
}

fn load_scope_registry(path: &Path) -> ScopeRegistry {
    match fs::read_to_string(path) {
        Ok(content) => serde_json::from_str::<ScopeRegistry>(&content).unwrap_or_default(),
        Err(_) => ScopeRegistry::default(),
    }
}

fn save_scope_registry(path: &Path, registry: &ScopeRegistry) -> Result<(), String> {
    let value = serde_json::to_value(registry)
        .map_err(|err| format!("Failed to serialize session scope registry: {err}"))?;
    atomic_write_json(path, &value)
}

fn truncate_string_for_session_view(text: &str, remaining_budget: &mut usize) -> Option<String> {
    let char_count = text.chars().count();
    let available = SESSION_VIEW_TOOL_RESULT_STRING_CHAR_LIMIT.min(*remaining_budget);

    if char_count <= available {
        *remaining_budget = remaining_budget.saturating_sub(char_count);
        return None;
    }

    let omitted_chars = SESSION_VIEW_OMITTED_MARKER.chars().count();
    if available <= omitted_chars {
        *remaining_budget = remaining_budget.saturating_sub(omitted_chars.min(*remaining_budget));
        return Some(SESSION_VIEW_OMITTED_MARKER.to_string());
    }

    let suffix_chars = SESSION_VIEW_TRUNCATED_MARKER.chars().count();
    if available <= suffix_chars {
        *remaining_budget = remaining_budget.saturating_sub(omitted_chars.min(*remaining_budget));
        return Some(SESSION_VIEW_OMITTED_MARKER.to_string());
    }

    let keep_chars = available - suffix_chars;
    let mut preview = text.chars().take(keep_chars).collect::<String>();
    preview.push_str(SESSION_VIEW_TRUNCATED_MARKER);
    let preview_chars = preview.chars().count();
    *remaining_budget = remaining_budget.saturating_sub(preview_chars);
    Some(preview)
}

fn compact_json_for_session_view(value: &mut Value, remaining_budget: &mut usize) {
    match value {
        Value::String(text) => {
            if let Some(preview) = truncate_string_for_session_view(text, remaining_budget) {
                *text = preview;
            }
        }
        Value::Array(items) => {
            for item in items {
                compact_json_for_session_view(item, remaining_budget);
            }
        }
        Value::Object(map) => {
            for item in map.values_mut() {
                compact_json_for_session_view(item, remaining_budget);
            }
        }
        _ => {}
    }
}

/// Compacts oversized tool results for session view responses, matching Tauri's
/// `desktop::api::agentic_api::compact_tool_results_for_session_view` (16 KiB per
/// string, 512 KiB total char budget, stripping `result_for_assistant`).
pub(crate) fn compact_tool_results_for_session_view(turns: &mut [DialogTurnData]) {
    let mut remaining_budget = SESSION_VIEW_TOOL_RESULT_TOTAL_CHAR_BUDGET;
    for turn in turns {
        for round in &mut turn.model_rounds {
            for tool in &mut round.tool_items {
                if let Some(result) = tool.tool_result.as_mut() {
                    result.result_for_assistant = None;
                    compact_json_for_session_view(&mut result.result, &mut remaining_budget);
                }
            }
        }
    }
}

fn read_index_sessions(bucket_dir: &Path) -> Vec<SessionMetadata> {
    let index_path = bucket_dir.join("index.json");
    let Ok(content) = fs::read_to_string(&index_path) else {
        return Vec::new();
    };
    let mut sessions = if let Ok(index) = serde_json::from_str::<StoredSessionIndexFile>(&content) {
        index.sessions
    } else {
        let Ok(Value::Object(mut obj)) = serde_json::from_str::<Value>(&content) else {
            return Vec::new();
        };
        let Some(Value::Array(items)) = obj.remove("sessions") else {
            return Vec::new();
        };
        items
            .into_iter()
            .filter_map(|item| serde_json::from_value::<SessionMetadata>(item).ok())
            .collect()
    };
    for meta in &mut sessions {
        meta.normalize_read_compatibility();
    }
    sessions
}

fn session_exists_in_dir(bucket_dir: &Path, session_id: &str) -> bool {
    session_metadata_path(bucket_dir, session_id).is_file()
        || session_turns_dir(bucket_dir, session_id).is_dir()
}

/// Upgrades (or a crash between the turn and metadata writes) can leave a
/// default title with stale zero counters. Inspect only these candidates;
/// never parse transcripts or traverse unrelated sessions during a compact read.
fn recover_catalog_turn_count(bucket_dir: &Path, meta: &mut SessionMetadata) {
    if !meta.is_unpublished_draft() {
        return;
    }
    let dir = session_turns_dir(bucket_dir, &meta.session_id);
    if !fs::symlink_metadata(&dir).is_ok_and(|m| m.file_type().is_dir()) {
        return;
    }
    if let Ok(files) = fs::read_dir(dir) {
        meta.turn_count = files
            .flatten()
            .filter(|f| {
                turn_file_index(&f.path()).is_some() && f.file_type().is_ok_and(|t| t.is_file())
            })
            .count();
    }
}

fn read_session_metadata_file(
    bucket_dir: &Path,
    session_id: &str,
) -> Result<Option<Arc<SessionMetadata>>, String> {
    validate_session_id(session_id)?;
    let path = session_metadata_path(bucket_dir, session_id);
    let file_meta = match fs::metadata(&path) {
        Ok(meta) if meta.is_file() => meta,
        Ok(_) => {
            if let Ok(mut cache) = SESSION_METADATA_CACHE.lock() {
                cache.remove(&path);
            }
            return Ok(None);
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            if let Ok(mut cache) = SESSION_METADATA_CACHE.lock() {
                cache.remove(&path);
            }
            return Ok(None);
        }
        Err(err) => {
            return Err(format!(
                "Failed to inspect session metadata '{}': {err}",
                path.display()
            ));
        }
    };
    let modified = file_meta.modified().ok();
    let len = file_meta.len();
    if let Ok(cache) = SESSION_METADATA_CACHE.lock() {
        if let Some(hit) = cache.get(&path) {
            if hit.modified == modified && hit.len == len {
                return Ok(Some(hit.metadata.clone()));
            }
        }
    }

    match fs::read_to_string(&path) {
        Ok(content) => {
            let mut stored: StoredSessionMetadataFile = serde_json::from_str(&content)
                .map_err(|err| format!("Failed to parse session metadata '{}': {err}", path.display()))?;
            validate_session_id(&stored.metadata.session_id)?;
            stored.metadata.normalize_read_compatibility();
            if stored.metadata.session_id == session_id {
                recover_catalog_turn_count(bucket_dir, &mut stored.metadata);
            }
            let metadata = Arc::new(stored.metadata);
            if let Ok(mut cache) = SESSION_METADATA_CACHE.lock() {
                cache_metadata(&mut cache, path, CachedMetadataEntry {
                    modified, len, metadata: Arc::clone(&metadata),
                });
            }
            Ok(Some(metadata))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(format!(
            "Failed to read session metadata '{}': {err}",
            path.display()
        )),
    }
}

fn read_session_metadata(
    bucket_dir: &Path,
    session_id: &str,
) -> Result<Option<SessionMetadata>, String> {
    Ok(read_session_metadata_file(bucket_dir, session_id)?.map(|m| (*m).clone()))
}

fn write_session_metadata(bucket_dir: &Path, metadata: &SessionMetadata) -> Result<(), String> {
    let mut clean = metadata.clone();
    clean.normalize_kernel_child_kind();
    clean.extra.remove("schema_version");
    clean.extra.remove("schemaVersion");
    let envelope = StoredSessionMetadataFile {
        schema_version: SESSION_STORAGE_SCHEMA_VERSION,
        metadata: clean.clone(),
    };
    let value = serde_json::to_value(&envelope)
        .map_err(|err| format!("Failed to serialize session metadata: {err}"))?;
    let meta_path = session_metadata_path(bucket_dir, &metadata.session_id);
    atomic_write_json(&meta_path, &value)?;
    if let Some((modified, len)) = file_stamp(&meta_path) {
        clean.normalize_read_compatibility();
        recover_catalog_turn_count(bucket_dir, &mut clean);
        if let Ok(mut cache) = SESSION_METADATA_CACHE.lock() {
            cache_metadata(
                &mut cache, meta_path,
                CachedMetadataEntry {
                    modified,
                    len,
                    metadata: Arc::new(clean),
                },
            );
        }
    }
    invalidate_bucket_cache(bucket_dir);
    Ok(())
}

fn build_session_subtree_index(
    all_sessions: Vec<SessionMetadata>,
) -> (HashMap<String, SessionMetadata>, HashMap<String, Vec<String>>) {
    let mut by_id: HashMap<String, SessionMetadata> = HashMap::with_capacity(all_sessions.len());
    let mut children_by_parent: HashMap<String, Vec<String>> = HashMap::new();
    for meta in all_sessions {
        if let Some(parent_id) = extract_parent_session_id(&meta) {
            children_by_parent
                .entry(parent_id.to_string())
                .or_default()
                .push(meta.session_id.clone());
        }
        by_id.insert(meta.session_id.clone(), meta);
    }
    (by_id, children_by_parent)
}

fn collect_subtree_post_order(
    root_id: &str,
    children_by_parent: &HashMap<String, Vec<String>>,
) -> Vec<String> {
    let mut visited = HashSet::new();
    let mut post_order = Vec::new();
    let mut stack: Vec<(String, bool)> = vec![(root_id.to_string(), false)];
    while let Some((current, expanded)) = stack.pop() {
        if expanded {
            post_order.push(current);
            continue;
        }
        if !visited.insert(current.clone()) {
            continue;
        }
        stack.push((current.clone(), true));
        if let Some(children) = children_by_parent.get(&current) {
            for child in children {
                if !visited.contains(child) {
                    stack.push((child.clone(), false));
                }
            }
        }
    }
    post_order
}

fn find_active_in_subtree<F>(
    subtree_ids: &[String],
    by_id: &HashMap<String, SessionMetadata>,
    is_live: &F,
) -> Result<Option<String>, String>
where
    F: Fn(&str) -> Result<bool, String>,
{
    for sid in subtree_ids {
        if is_live(sid)? {
            return Ok(Some(sid.clone()));
        }
        if let Some(meta) = by_id.get(sid) {
            if meta
                .last_turn
                .as_ref()
                .is_some_and(|lt| lt.status == TurnStatus::InProgress)
            {
                return Ok(Some(sid.clone()));
            }
        }
    }
    Ok(None)
}

/// Strictly scans all session directories in `bucket_dir`, failing closed if any
/// `metadata.json` is unreadable or corrupted so destructive delete/archive
/// operations can never silently miss a child session in the subtree graph.
fn read_all_session_metadata_from_dirs_strict(
    bucket_dir: &Path,
) -> Result<Vec<SessionMetadata>, String> {
    if !bucket_dir.is_dir() {
        return Ok(Vec::new());
    }
    let entries = fs::read_dir(bucket_dir).map_err(|err| {
        format!(
            "Failed to read sessions directory '{}': {err}",
            bucket_dir.display()
        )
    })?;
    let mut sessions = Vec::new();
    for entry_res in entries {
        let entry = entry_res.map_err(|err| {
            format!(
                "Failed to inspect entry in sessions directory '{}': {err}",
                bucket_dir.display()
            )
        })?;
        let file_type = entry.file_type().map_err(|err| {
            format!(
                "Failed to read file type in sessions directory '{}': {err}",
                entry.path().display()
            )
        })?;
        if !file_type.is_dir() {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if validate_session_id(&name).is_err() {
            continue;
        }
        match read_session_metadata(bucket_dir, &name) {
            Ok(Some(meta)) => sessions.push(meta),
            Ok(None) => {}
            Err(err) => {
                return Err(format!(
                    "Refusing mutation: corrupted or unreadable metadata for session '{name}' in '{}': {err}",
                    bucket_dir.display()
                ));
            }
        }
    }
    Ok(sessions)
}

fn read_all_session_metadata_from_dirs(bucket_dir: &Path) -> Result<Vec<SessionMetadata>, String> {
    if !bucket_dir.is_dir() {
        return Ok(Vec::new());
    }
    let entries = fs::read_dir(bucket_dir).map_err(|err| {
        format!(
            "Failed to read sessions directory '{}': {err}",
            bucket_dir.display()
        )
    })?;
    let mut sessions = Vec::new();
    for entry in entries.flatten() {
        if !matches!(entry.file_type(), Ok(t) if t.is_dir()) {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if validate_session_id(&name).is_err() {
            continue;
        }
        if let Ok(Some(meta)) = read_session_metadata(bucket_dir, &name) {
            sessions.push(meta);
        }
    }
    Ok(sessions)
}

fn read_all_session_metadata(bucket_dir: &Path) -> Result<Vec<SessionMetadata>, String> {
    if !bucket_dir.is_dir() {
        return Ok(Vec::new());
    }

    let dir_modified = fs::metadata(bucket_dir).ok().and_then(|m| m.modified().ok());
    let index_path = bucket_dir.join("index.json");
    let (index_modified, index_len) = file_stamp(&index_path).unwrap_or((None, 0));

    let cached = SESSION_BUCKET_CACHE.lock().ok().and_then(|mut cache| {
        cached_bucket_rows(&mut cache, bucket_dir, dir_modified, index_modified, index_len)
    });
    if let Some(rows) = cached {
        return Ok(rows.into_iter().map(Arc::unwrap_or_clone).collect());
    }

    let entries = fs::read_dir(bucket_dir).map_err(|err| {
        format!(
            "Failed to read sessions directory '{}': {err}",
            bucket_dir.display()
        )
    })?;
    let mut dir_names: HashSet<String> = HashSet::new();
    for entry in entries.flatten() {
        if !matches!(entry.file_type(), Ok(t) if t.is_dir()) {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if validate_session_id(&name).is_ok() {
            dir_names.insert(name);
        }
    }

    let mut by_id = HashMap::with_capacity(dir_names.len());
    // Fast path: reuse fresh `index.json` entries whose on-disk `<session_id>/metadata.json`
    // exists and has not been modified after `index.json`, avoiding O(N) file reads & JSON
    // parsing on every sidebar refresh / workspace switch.
    for mut meta in read_index_sessions(bucket_dir) {
        if meta.session_id.is_empty() || !dir_names.contains(&meta.session_id) {
            continue;
        }
        let meta_path = session_metadata_path(bucket_dir, &meta.session_id);
        let Some((meta_modified, meta_len)) = file_stamp(&meta_path) else {
            continue;
        };
        let index_covers_file = match (index_modified, meta_modified) {
            (Some(idx_t), Some(file_t)) => file_t <= idx_t,
            _ => false,
        };
        if index_covers_file {
            recover_catalog_turn_count(bucket_dir, &mut meta);
            let meta = Arc::new(meta);
            if let Ok(mut cache) = SESSION_METADATA_CACHE.lock() {
                cache_metadata(
                    &mut cache, meta_path,
                    CachedMetadataEntry {
                        modified: meta_modified,
                        len: meta_len,
                        metadata: meta.clone(),
                    },
                );
            }
            by_id.insert(meta.session_id.clone(), meta);
        }
    }

    for name in &dir_names {
        if by_id.contains_key(name) {
            continue;
        }
        if let Ok(Some(meta)) = read_session_metadata_file(bucket_dir, name) {
            if !meta.session_id.is_empty() {
                by_id.insert(meta.session_id.clone(), meta);
            }
        }
    }

    let rows: Vec<_> = by_id.into_values().collect();
    if rows.len() <= SESSION_METADATA_CACHE_MAX_ENTRIES {
        if let Ok(mut cache) = SESSION_BUCKET_CACHE.lock() {
            cache.insert(bucket_dir.to_path_buf(), CachedBucketEntry {
                cached_at: Instant::now(), dir_modified, index_modified, index_len,
                sessions: rows.iter().map(Arc::downgrade).collect(),
            });
        }
    }
    Ok(rows.into_iter().map(Arc::unwrap_or_clone).collect())
}

/// Direct lookups have the same directory boundary as read_dir/file_type:
/// never follow a linked session directory, or accept a case alias on Windows.
/// Missing, malformed and unsafe IDs are misses just as in the full listing.
fn read_compact_metadata(bucket: &Path, ids: &[String]) -> Vec<Arc<SessionMetadata>> {
    ids.iter()
        .take(MAX_ACTIVITY_BATCH_IDS)
        .filter(|id| validate_session_id(id).is_ok())
        .filter(|id| fs::symlink_metadata(bucket.join(id)).is_ok_and(|m| m.file_type().is_dir()))
        .filter_map(|id| {
            read_session_metadata_file(bucket, id)
                .ok()
                .flatten()
                .filter(|meta| meta.session_id == *id)
        })
        .collect()
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
struct NavigationRevision {
    directory_modified: SystemTime,
    index_stamp: Option<(Option<SystemTime>, u64)>,
}

impl NavigationRevision {
    fn read(bucket: &Path) -> Option<Self> {
        Some(Self {
            directory_modified: fs::metadata(bucket).ok()?.modified().ok()?,
            index_stamp: file_stamp(&bucket.join("index.json")),
        })
    }
}

#[derive(Serialize, Deserialize)]
struct NavigationCount {
    bucket: PathBuf,
    revision: NavigationRevision,
    top_level: usize,
}

type CountCache = BoundedLruMap<PathBuf, (NavigationRevision, usize)>;
static NAVIGATION_COUNTS: LazyLock<StdMutex<CountCache>> =
    LazyLock::new(|| StdMutex::new(CountCache::new(128)));

fn remember_count(bucket: &Path, revision: &NavigationRevision, total: usize) {
    if let Ok(mut counts) = NAVIGATION_COUNTS.lock() {
        counts.insert(bucket.to_owned(), (revision.clone(), total));
    }
}

fn current_navigation_count(
    bucket: &Path,
    path: &Path,
    revision: &NavigationRevision,
) -> Option<usize> {
    if let Some(total) = NAVIGATION_COUNTS.lock().ok().and_then(|counts| {
        counts
            .get(bucket)
            .filter(|(stamp, _)| stamp == revision)
            .map(|(_, n)| *n)
    }) {
        return Some(total);
    }
    let bytes = fs::read(path).ok()?;
    let count: NavigationCount = serde_json::from_slice(&bytes).ok()?;
    if count.bucket != bucket || &count.revision != revision {
        return None;
    }
    remember_count(bucket, revision, count.top_level);
    Some(count.top_level)
}

fn navigation_top_level_count(rows: &[SessionMetadata]) -> usize {
    let visible = rows.iter().filter(|meta| meta.visible_in_navigation());
    let ids: HashSet<_> = visible
        .clone()
        .map(|meta| meta.session_id.as_str())
        .collect();
    // Same unfiltered page grouping: a visible child becomes a root if its
    // parent disappears, is archived, or becomes hidden in this bucket.
    visible
        .filter(|meta| {
            !meta
                .parent_session_id()
                .is_some_and(|id| ids.contains(id.as_str()))
        })
        .count()
}

fn save_navigation_count(
    bucket: &Path,
    path: &Path,
    revision: NavigationRevision,
    top_level: usize,
) {
    remember_count(bucket, &revision, top_level);
    // Derived only: a read-only cache must never fail an authoritative index write.
    let count = NavigationCount {
        bucket: bucket.to_owned(),
        revision,
        top_level,
    };
    if let Ok(value) = serde_json::to_value(count) {
        if let Err(error) = atomic_write_json(path, &value) {
            log::debug!("Could not cache session navigation count: {error}");
        }
    }
}

fn read_navigation_count(bucket: &Path, count_path: &Path) -> Result<usize, String> {
    let Some(revision) = NavigationRevision::read(bucket) else {
        // Missing bucket (or no reliable filesystem stamp): never trust a
        // cached total. The ordinary reader handles missing directories as empty.
        return Ok(navigation_top_level_count(&read_all_session_metadata(
            bucket,
        )?));
    };
    if let Some(total) = current_navigation_count(bucket, count_path, &revision) {
        return Ok(total);
    }
    // Legacy buckets and generations published by another host have no scalar
    // yet. Reconcile once, not once per batch or per metadata-cache TTL.
    let total = navigation_top_level_count(&read_all_session_metadata(bucket)?);
    if NavigationRevision::read(bucket).as_ref() == Some(&revision) {
        save_navigation_count(bucket, count_path, revision, total);
    }
    Ok(total)
}

fn write_session_index(
    bucket_dir: &Path,
    count_path: &Path,
    mut index: StoredSessionIndexFile,
) -> Result<(), String> {
    index.sessions.sort_by(|a, b| {
        b.last_active_at
            .cmp(&a.last_active_at)
            .then_with(|| a.session_id.cmp(&b.session_id))
    });
    let navigation_count = navigation_top_level_count(&index.sessions);
    let value = serde_json::to_value(&index)
        .map_err(|err| format!("Failed to serialize session index: {err}"))?;
    atomic_write_json(&bucket_dir.join("index.json"), &value)?;
    invalidate_bucket_cache(bucket_dir);
    if let Some(revision) = NavigationRevision::read(bucket_dir) {
        save_navigation_count(bucket_dir, count_path, revision, navigation_count);
    }
    Ok(())
}

fn read_stored_session_index(bucket_dir: &Path) -> Option<StoredSessionIndexFile> {
    let content = fs::read_to_string(bucket_dir.join("index.json")).ok()?;
    let mut index = serde_json::from_str::<StoredSessionIndexFile>(&content).ok()?;
    if index.schema_version != SESSION_STORAGE_SCHEMA_VERSION
        || index.metadata_file_count < index.sessions.len()
    {
        return None;
    }
    for meta in &mut index.sessions {
        meta.normalize_read_compatibility();
    }
    Some(index)
}

/// Incrementally upsert one session's metadata into `index.json` without scanning
/// every `<session_id>/metadata.json` in the workspace bucket (which can hold
/// thousands of historical sessions). Falls back to `rebuild_and_write_index`
/// whenever `index.json` is absent, outdated, or inconsistent.
fn upsert_session_index_entry(
    bucket_dir: &Path,
    count_path: &Path,
    metadata: &SessionMetadata,
    created_new: bool,
    updated_at: u64,
) -> Result<(), String> {
    let Some(mut index) = read_stored_session_index(bucket_dir) else {
        return rebuild_and_write_index(bucket_dir, count_path, updated_at);
    };
    index
        .sessions
        .retain(|entry| entry.session_id != metadata.session_id);
    if metadata.published_in_history() {
        index.sessions.push(metadata.clone());
    }
    if created_new {
        index.metadata_file_count = index.metadata_file_count.saturating_add(1);
    }
    if index.metadata_file_count < index.sessions.len() {
        return rebuild_and_write_index(bucket_dir, count_path, updated_at);
    }
    index.updated_at = updated_at;
    write_session_index(bucket_dir, count_path, index)
}

fn remove_session_index_entry(
    bucket_dir: &Path,
    count_path: &Path,
    session_id: &str,
    removed_metadata_file: bool,
    updated_at: u64,
) -> Result<(), String> {
    let Some(mut index) = read_stored_session_index(bucket_dir) else {
        return rebuild_and_write_index(bucket_dir, count_path, updated_at);
    };
    index
        .sessions
        .retain(|entry| entry.session_id != session_id);
    if removed_metadata_file {
        index.metadata_file_count = index.metadata_file_count.saturating_sub(1);
    }
    if index.metadata_file_count < index.sessions.len() {
        return rebuild_and_write_index(bucket_dir, count_path, updated_at);
    }
    index.updated_at = updated_at;
    write_session_index(bucket_dir, count_path, index)
}

fn rebuild_and_write_index(
    bucket_dir: &Path,
    count_path: &Path,
    updated_at: u64,
) -> Result<(), String> {
    let all = read_all_session_metadata_from_dirs(bucket_dir)?;
    let metadata_file_count = all.len();
    let visible: Vec<SessionMetadata> = all
        .into_iter()
        .filter(SessionMetadata::published_in_history)
        .collect();
    let index = StoredSessionIndexFile {
        schema_version: SESSION_STORAGE_SCHEMA_VERSION,
        updated_at,
        metadata_file_count,
        sessions: visible,
    };
    write_session_index(bucket_dir, count_path, index)
}

/// Prefer the native `command` value but keep a single `cmd` for older clients.
/// Normalize only the presentation copy, never the model's invocation.
pub(crate) fn normalize_exec_input(tool_name: &str, input: &mut Value) {
    let args = match tool_name {
        "ExecCommand" => input,
        "CallDeferredTool" if input["tool_name"] == "ExecCommand" && input["args"].is_object() => {
            &mut input["args"]
        }
        _ => return,
    };
    let Some(obj) = args.as_object_mut() else { return };
    if let Some(command) = obj.remove("command") {
        if command.as_str().is_some_and(|s| !s.trim().is_empty()) || !obj.contains_key("cmd") {
            obj.insert("cmd".into(), command);
        }
    }
}

fn write_session_turn(
    bucket_dir: &Path,
    turn: &mut DialogTurnData,
    writer: Option<&str>,
) -> Result<(), String> {
    turn.extra.remove("persistenceWriter");
    turn.extra.remove("schema_version");
    turn.extra.remove("schemaVersion");
    for item in turn.model_rounds.iter_mut().flat_map(|r| &mut r.tool_items) {
        normalize_exec_input(&item.tool_name, &mut item.tool_call.input);
        if let Some(ms) = item.tool_result.as_ref().and_then(|r| r.duration_ms) {
            item.duration_ms = Some(ms);
        }
    }
    tool_results::bound_persisted_results(turn);
    let envelope = StoredDialogTurnFile {
        schema_version: SESSION_STORAGE_SCHEMA_VERSION,
        persistence_writer: writer.map(str::to_owned),
        turn: &*turn,
    };
    let bytes = serde_json::to_vec(&envelope)
        .map_err(|err| format!("Failed to serialize session turn: {err}"))?;
    crate::config::atomic_write_json_bytes(
        &session_turn_path(bucket_dir, &turn.session_id, turn.turn_index),
        &bytes,
    )
}

// Missing or malformed optional state is a property of that file version.
// A sharing violation, permission error or incomplete enumeration is not:
// preserve the legacy best-effort response, but do not put it in the index.
struct ViewScan {
    cacheable: bool,
    record_edits: bool,
}

impl ViewScan {
    fn new(record_edits: bool) -> Self {
        Self {
            cacheable: true,
            record_edits,
        }
    }

    fn optional_json<T: serde::de::DeserializeOwned>(&mut self, path: &Path) -> Option<T> {
        match fs::read(path) {
            Ok(raw) => match serde_json::from_slice(&raw) {
                Ok(value) => Some(value),
                Err(err) => {
                    log::warn!(
                        "Ignoring malformed session state '{}': {err}",
                        path.display()
                    );
                    None
                }
            },
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
            Err(err) => {
                self.cacheable = false;
                log::warn!(
                    "Cannot read optional session state '{}': {err}",
                    path.display()
                );
                None
            }
        }
    }
}

fn read_staged_revert_boundary(
    bucket_dir: &Path,
    session_id: &str,
    scan: &mut ViewScan,
) -> Option<usize> {
    let revert_path = bucket_dir.join(session_id).join("session-revert.json");
    let parsed: Value = scan.optional_json(&revert_path)?;
    let schema_ok = parsed
        .get("schemaVersion")
        .or_else(|| parsed.get("schema_version"))
        .and_then(Value::as_u64)
        .is_none_or(|ver| ver == 1);
    if !schema_ok {
        return None;
    }
    let phase = parsed.get("phase").and_then(Value::as_str)?;
    if !phase.eq_ignore_ascii_case("staged") {
        return None;
    }
    parsed
        .get("boundaryTurn")
        .or_else(|| parsed.get("boundary_turn"))
        .and_then(Value::as_u64)
        .map(|n| n as usize)
}

struct ViewTurn {
    body: DialogTurnData,
    path: Option<PathBuf>,
    writer: Option<String>,
    edits: Vec<compaction::CardEdit>,
}

impl ViewTurn {
    fn new(path: Option<PathBuf>, body: DialogTurnData) -> Self {
        Self {
            body,
            path,
            writer: None,
            edits: Vec::new(),
        }
    }
}

impl std::ops::Deref for ViewTurn {
    type Target = DialogTurnData;
    fn deref(&self) -> &Self::Target {
        &self.body
    }
}

fn turn_file_index(path: &Path) -> Option<usize> {
    if path.extension()?.to_str()? != "json" {
        return None;
    }
    let stem = path.file_stem()?.to_str()?;
    stem.strip_prefix("turn-")
        .or_else(|| stem.strip_prefix("turn_"))?
        .parse()
        .ok()
}

fn turn_files(dir: &Path, scan: &mut ViewScan) -> Result<Vec<(usize, fs::DirEntry)>, String> {
    match fs::metadata(dir) {
        Ok(m) if m.is_dir() => (),
        Ok(_) => return Ok(Vec::new()),
        Err(e) => {
            scan.cacheable &= e.kind() == std::io::ErrorKind::NotFound;
            return Ok(Vec::new());
        }
    }
    let entries = fs::read_dir(dir)
        .map_err(|e| format!("Failed to read turns directory '{}': {e}", dir.display()))?;
    let mut files = Vec::new();
    for entry in entries {
        match entry {
            Ok(entry) => {
                if let Some(index) = turn_file_index(&entry.path()) {
                    files.push((index, entry));
                }
            }
            Err(_) => scan.cacheable = false,
        }
    }
    files.sort_by_key(|(i, _)| *i);
    Ok(files)
}

#[cfg(test)]
thread_local! {
    static VIEW_TURN_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static VIEW_KERNEL_SCANS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn read_stored_turn(path: &Path) -> std::io::Result<StoredDialogTurnFile> {
    #[cfg(test)]
    VIEW_TURN_READS.with(|n| n.set(n.get() + 1));
    Ok(serde_json::from_slice(&fs::read(path)?)?)
}

fn read_turn_file(path: &Path) -> std::io::Result<DialogTurnData> {
    Ok(read_stored_turn(path)?.turn)
}

fn read_view_turns(
    bucket: &Path,
    sid: &str,
    revert: Option<usize>,
    scan: &mut ViewScan,
    repair: Option<&HistoryRepair>,
) -> Result<Vec<ViewTurn>, String> {
    let mut turns = Vec::new();
    for (_, file) in turn_files(&session_turns_dir(bucket, sid), scan)? {
        let path = file.path();
        match read_stored_turn(&path) {
            Ok(stored) if revert.is_none_or(|boundary| stored.turn.turn_index < boundary) => {
                let mut row = ViewTurn::new(Some(path), stored.turn);
                row.writer = stored.persistence_writer;
                turns.push(row);
            }
            Ok(_) => (),
            Err(e) => {
                // A sharing/permission error must never become a cached omission.
                if e.kind() != std::io::ErrorKind::InvalidData
                    && e.kind() != std::io::ErrorKind::UnexpectedEof
                {
                    scan.cacheable = false;
                }
                eprintln!(
                    "[flint-daemon] warning: failed to read turn file '{}': {e}; skipping",
                    path.display()
                );
            }
        }
    }
    turns.sort_by_key(|t| (t.turn_index, t.timestamp));
    if let (Some(repair), Some(last)) = (repair, turns.last().map(|t| t.turn_index)) {
        if let Err(err) = repair.reconcile(bucket, sid, &mut turns, last, scan) {
            // Read-only media or an external writer must not make history unreadable.
            scan.cacheable = false;
            log::warn!("Session history repair deferred for {sid}: {err}");
        }
    }
    Ok(turns)
}

fn read_all_session_turns(
    bucket: &Path,
    sid: &str,
    repair: Option<&HistoryRepair>,
) -> Result<Vec<DialogTurnData>, String> {
    let mut scan = ViewScan::new(false);
    let revert = read_staged_revert_boundary(bucket, sid, &mut scan);
    let turns = read_view_turns(bucket, sid, revert, &mut scan, repair)?;
    Ok(turns.into_iter().map(|t| t.body).collect())
}

fn project_view(
    bucket: &Path,
    sid: &str,
    kernel: Option<&Path>,
    meta: &mut SessionMetadata,
    record_edits: bool,
    repair: Option<&HistoryRepair>,
) -> Result<(Vec<ViewTurn>, HashSet<String>, bool), String> {
    let mut scan = ViewScan::new(record_edits);
    let revert = read_staged_revert_boundary(bucket, sid, &mut scan);
    let mut turns = read_view_turns(bucket, sid, revert, &mut scan, repair)?;
    if meta
        .last_turn
        .as_ref()
        .is_some_and(|last| last.status == TurnStatus::InProgress)
    {
        for row in turns.iter().filter(|r| {
            r.status == TurnStatus::Cancelled || turn_recovery::is_repaired(r)
        }) {
            if turn_recovery::mark_last_repaired(meta, row) {
                break;
            }
        }
    }
    let inactive = match kernel {
        Some(dir) => project_kernel_compactions(dir, meta, &mut turns, revert, &mut scan)?,
        None => HashSet::new(),
    };
    Ok((turns, inactive, scan.cacheable))
}

type Stamp = (SystemTime, u64);

#[derive(PartialEq, Eq)]
struct ViewVersion {
    // Directory mtime alone does not notice in-place rewrites of existing turns.
    files: Vec<(PathBuf, Stamp)>,
    metadata: Option<Stamp>,
    revert: Option<Stamp>,
    kernel: Option<(PathBuf, Option<Stamp>, Option<Stamp>)>,
}

fn optional_stamp(path: &Path) -> Option<Option<Stamp>> {
    match fs::metadata(path) {
        Ok(m) if m.is_file() => Some(Some((m.modified().ok()?, m.len()))),
        Ok(_) => None,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some(None),
        Err(_) => None,
    }
}

impl ViewVersion {
    fn read(bucket: &Path, sid: &str, kernel: Option<&Path>) -> Option<Self> {
        let dir = bucket.join(sid);
        let mut files = Vec::new();
        let mut scan = ViewScan::new(false);
        for (_, entry) in turn_files(&dir.join("turns"), &mut scan).ok()? {
            let path = entry.path();
            let m = if entry.file_type().ok()?.is_symlink() {
                fs::metadata(&path).ok()?
            } else {
                entry.metadata().ok()?
            };
            files.push((path, (m.modified().ok()?, m.len())));
        }
        if !scan.cacheable {
            return None;
        }
        Some(Self {
            files,
            metadata: optional_stamp(&dir.join("metadata.json"))?,
            revert: optional_stamp(&dir.join("session-revert.json"))?,
            kernel: match kernel {
                Some(k) => Some((
                    k.to_owned(),
                    optional_stamp(&k.join("session.jsonl"))?,
                    optional_stamp(&k.join(".state/meta.json"))?,
                )),
                None => None,
            },
        })
    }
}

enum IndexedBody {
    File(PathBuf, Vec<compaction::CardEdit>),
    // Only a headless compression receipt has no corresponding turn file.
    Receipt(Box<DialogTurnData>),
}

struct ViewIndex {
    version: ViewVersion,
    catalog: Arc<Value>,
    bodies: Vec<IndexedBody>,
    inactive_cards: HashSet<String>,
    usage: Option<Value>,
    compaction_count: usize,
}

pub(crate) enum ViewRange {
    Tail(usize), // 0 means restore the entire view
    Around {
        target: usize,
        before: usize,
        after: usize,
        expected: Option<String>,
    },
}

impl ViewRange {
    fn select(&self, catalog: &Value) -> std::ops::Range<usize> {
        let entries = catalog["entries"].as_array().expect("turn catalog entries");
        let len = entries.len();
        match self {
            Self::Tail(0) => 0..len,
            Self::Tail(n) => len.saturating_sub(*n)..len,
            Self::Around {
                target,
                before,
                after,
                expected,
            } => {
                if expected
                    .as_deref()
                    .is_some_and(|rev| catalog["revision"] != rev)
                {
                    return 0..0;
                }
                match entries
                    .iter()
                    .position(|entry| entry["storageTurnIndex"].as_u64() == Some(*target as u64))
                {
                    Some(i) => {
                        i.saturating_sub(*before)
                            ..len.min(i.saturating_add(*after).saturating_add(1))
                    }
                    None => 0..0,
                }
            }
        }
    }
}

pub(crate) struct SessionViewWindow {
    pub metadata: SessionMetadata,
    pub turns: Vec<DialogTurnData>,
    pub catalog: Arc<Value>,
    pub start: usize,
    pub compaction_count: usize,
}

type ViewCache = BoundedLruMap<(PathBuf, Option<PathBuf>), Arc<ViewIndex>>;
const MAX_CACHED_VIEWS: usize = 16;

fn load_view_window(
    cache: &StdMutex<ViewCache>,
    bucket: &Path,
    sid: &str,
    kernel: Option<&Path>,
    range: &ViewRange,
    repair: Option<&HistoryRepair>,
) -> Result<Option<SessionViewWindow>, String> {
    let key = (bucket.join(sid), kernel.map(Path::to_owned));
    let version = ViewVersion::read(bucket, sid, kernel);
    let Some(mut metadata) = read_session_metadata(bucket, sid)? else {
        return Ok(None);
    };
    let hit = cache
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(&key)
        .cloned();
    if let Some(index) = hit.filter(|i| Some(&i.version) == version.as_ref()) {
        let selected = range.select(&index.catalog);
        let turns = index.bodies[selected.clone()]
            .iter()
            .map(|body| match body {
                IndexedBody::Receipt(t) => Ok((**t).clone()),
                IndexedBody::File(path, edits) => {
                    let mut turn = read_turn_file(path)?;
                    compaction::remove_inactive_cards(&mut turn, &index.inactive_cards);
                    for edit in edits {
                        edit.apply(&mut turn);
                    }
                    Ok(turn)
                }
            })
            .collect::<std::io::Result<Vec<_>>>();
        // Do not return mismatched bodies/catalog if a writer raced the indexed reads.
        if let Ok(turns) = turns {
            if ViewVersion::read(bucket, sid, kernel).as_ref() == Some(&index.version) {
                metadata.current_context_usage = index.usage.clone();
                return Ok(Some(SessionViewWindow {
                    metadata,
                    turns,
                    catalog: index.catalog.clone(),
                    start: selected.start,
                    compaction_count: index.compaction_count,
                }));
            }
        }
        let Some(fresh) = read_session_metadata(bucket, sid)? else {
            return Ok(None);
        };
        metadata = fresh;
    }
    let (mut rows, inactive_cards, cacheable) =
        project_view(bucket, sid, kernel, &mut metadata, version.is_some(), repair)?;
    let catalog = Arc::new(crate::chat_ai::build_turn_catalog(
        sid,
        rows.iter().map(|t| &t.body),
    ));
    let compaction_count = rows
        .iter()
        .map(|r| {
            let (m, a) = compression_counts(std::slice::from_ref(&r.body));
            m + a
        })
        .sum();
    let selected = range.select(&catalog);
    if let Some(version) =
        version.filter(|v| cacheable && ViewVersion::read(bucket, sid, kernel).as_ref() == Some(v))
    {
        let bodies = rows
            .iter_mut()
            .map(|r| match r.path.take() {
                Some(path) => IndexedBody::File(path, std::mem::take(&mut r.edits)),
                None => IndexedBody::Receipt(Box::new(r.body.clone())),
            })
            .collect();
        let index = ViewIndex {
            version,
            bodies,
            inactive_cards,
            catalog: catalog.clone(),
            usage: metadata.current_context_usage.clone(),
            compaction_count,
        };
        cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(key, Arc::new(index));
    }
    let turns = rows.drain(selected.clone()).map(|t| t.body).collect();
    Ok(Some(SessionViewWindow {
        metadata,
        turns,
        catalog,
        start: selected.start,
        compaction_count,
    }))
}

fn fill_scope_fields(metadata: &mut SessionMetadata, scope: &SessionScope) {
    if metadata.workspace_id.is_none() {
        metadata.workspace_id = scope.workspace_id.clone();
    }
    if metadata.project_workspace_id.is_none() {
        metadata.project_workspace_id = scope
            .project_workspace_id
            .clone()
            .or_else(|| scope.workspace_id.clone());
    }
    if metadata.workspace_path.is_none() {
        metadata.workspace_path = scope.workspace_path.clone();
    }
    if metadata.project_workspace_path.is_none() {
        metadata.project_workspace_path = scope
            .project_workspace_path
            .clone()
            .or_else(|| scope.workspace_path.clone());
    }
    if metadata.remote_connection_id.is_none() {
        metadata.remote_connection_id = scope.remote_connection_id.clone();
    }
    if metadata.remote_ssh_host.is_none() {
        metadata.remote_ssh_host = scope.remote_ssh_host.clone();
    }
    if metadata.workspace_hostname.is_none() {
        metadata.workspace_hostname = Some(
            scope
                .remote_ssh_host
                .clone()
                .unwrap_or_else(|| "localhost".to_string()),
        );
    }
}

fn merge_ui_owned_session_metadata(
    current: &mut SessionMetadata,
    incoming: &SessionMetadata,
    fields: &[UiSessionMetadataField],
) {
    if fields.contains(&UiSessionMetadataField::SessionName) {
        current.session_name = incoming.session_name.clone();
    }
    if fields.contains(&UiSessionMetadataField::Tags) {
        current.tags = incoming.tags.clone();
    }
    if fields.contains(&UiSessionMetadataField::Todos) {
        current.todos = incoming.todos.clone();
    }
    if fields.contains(&UiSessionMetadataField::ReviewActionState) {
        current.review_action_state = incoming.review_action_state.clone();
    }
    if fields.contains(&UiSessionMetadataField::UnreadCompletion) {
        current.unread_completion = incoming.unread_completion.clone();
        if current.unread_completion.is_none() {
            if let Some(obj) = current
                .custom_metadata
                .as_mut()
                .and_then(Value::as_object_mut)
            {
                obj.remove("unreadCompletionTarget");
            }
        }
    }
    if fields.contains(&UiSessionMetadataField::NeedsUserAttention) {
        current.needs_user_attention = incoming.needs_user_attention.clone();
    }
    if fields.contains(&UiSessionMetadataField::TitleMetadata) {
        let mut custom = current
            .custom_metadata
            .as_ref()
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let incoming_custom = incoming.custom_metadata.as_ref().and_then(Value::as_object);
        for key in ["titleSource", "titleKey", "titleParams"] {
            custom.remove(key);
            if let Some(val) = incoming_custom.and_then(|m| m.get(key)) {
                custom.insert(key.to_string(), val.clone());
            }
        }
        current.custom_metadata = (!custom.is_empty()).then_some(Value::Object(custom));
    }
}

fn finished_user_turn_end_time(turn: &DialogTurnData) -> Option<u64> {
    (turn.kind == DialogTurnKind::UserDialog
        && matches!(
            turn.status,
            TurnStatus::Completed | TurnStatus::Error | TurnStatus::Cancelled
        ))
    .then_some(turn.end_time)
    .flatten()
}

/// Update `metadata` in O(1) from the single saved `turn` and its prior on-disk
/// snapshot (`previous_turn`), avoiding an O(N) full-session turn scan on every
/// streaming checkpoint. Returns `false` whenever any edge case requires a full
/// `read_all_session_turns` scan.
fn try_refresh_metadata_incrementally(
    bucket_dir: &Path,
    metadata: &mut SessionMetadata,
    turn: &DialogTurnData,
    previous_turn: Option<&DialogTurnData>,
    was_new_session_dir: bool,
    last_active_at: u64,
) -> bool {
    if bucket_dir
        .join(&turn.session_id)
        .join("session-revert.json")
        .exists()
    {
        return false;
    }

    if metadata.last_turn.as_ref().is_some_and(|last| {
        last.turn_index != turn.turn_index && last.status == TurnStatus::InProgress
    }) {
        return false;
    }

    if metadata.turn_count > 0 && metadata.last_turn.is_none() {
        return false;
    }

    if metadata.has_default_title() && turn.turn_index > 0 {
        return false;
    }

    if was_new_session_dir {
        if turn.turn_index != 0 {
            return false;
        }
        if metadata.has_default_title()
            && turn.kind == DialogTurnKind::UserDialog
            && (!user_title_text(&turn.user_message).is_empty()
                || is_image_only_message(&turn.user_message))
        {
            metadata.session_name = derive_title_from_turn(turn);
        }
        refresh_metadata_from_turns(metadata, std::slice::from_ref(turn), last_active_at);
        return true;
    }

    let new_msgs = turn.estimate_message_count();
    let new_tools = turn.count_tool_calls();
    let prev_fin = previous_turn.and_then(finished_user_turn_end_time);
    let new_fin = finished_user_turn_end_time(turn);

    if prev_fin.is_some() && prev_fin == metadata.last_finished_at && new_fin < prev_fin {
        return false;
    }

    if previous_turn.is_some_and(|p| p.kind == DialogTurnKind::UserDialog)
        && turn.kind != DialogTurnKind::UserDialog
        && metadata
            .last_turn
            .as_ref()
            .is_some_and(|last| last.turn_index == turn.turn_index)
    {
        return false;
    }

    match previous_turn {
        Some(prev) => {
            if metadata.turn_count <= turn.turn_index {
                return false;
            }
            let old_msgs = prev.estimate_message_count();
            let old_tools = prev.count_tool_calls();
            if metadata.message_count < old_msgs || metadata.tool_call_count < old_tools {
                return false;
            }
            metadata.message_count = metadata.message_count - old_msgs + new_msgs;
            metadata.tool_call_count = metadata.tool_call_count - old_tools + new_tools;
        }
        None => {
            if turn.turn_index != metadata.turn_count {
                return false;
            }
            if turn.turn_index > 0
                && !session_turn_path(bucket_dir, &turn.session_id, turn.turn_index - 1).is_file()
            {
                return false;
            }
            if session_turn_path(bucket_dir, &turn.session_id, turn.turn_index + 1).exists() {
                return false;
            }
            metadata.turn_count += 1;
            metadata.message_count += new_msgs;
            metadata.tool_call_count += new_tools;
        }
    }

    if metadata.has_default_title()
        && turn.turn_index == 0
        && turn.kind == DialogTurnKind::UserDialog
        && (!user_title_text(&turn.user_message).is_empty()
            || is_image_only_message(&turn.user_message))
    {
        metadata.session_name = derive_title_from_turn(turn);
    }

    if let Some(end_time) = new_fin {
        metadata.last_finished_at = Some(
            metadata
                .last_finished_at
                .map_or(end_time, |cur| cur.max(end_time)),
        );
    }
    if turn.kind == DialogTurnKind::UserDialog
        && metadata
            .last_turn
            .as_ref()
            .is_none_or(|last| turn.turn_index >= last.turn_index)
    {
        metadata.last_turn = Some(SessionLastTurn {
            turn_id: turn.turn_id.clone(),
            turn_index: turn.turn_index,
            status: turn.status,
            end_time: turn.end_time,
            execution_generation: None,
            recovery_pending: None,
        });
    }
    metadata.last_active_at = last_active_at.max(metadata.last_active_at);
    true
}

fn refresh_metadata_from_turns(
    metadata: &mut SessionMetadata,
    turns: &[DialogTurnData],
    last_active_at: u64,
) {
    metadata.turn_count = turns.len();
    metadata.message_count = turns.iter().map(DialogTurnData::estimate_message_count).sum();
    metadata.tool_call_count = turns.iter().map(DialogTurnData::count_tool_calls).sum();
    metadata.last_finished_at = turns
        .iter()
        .filter(|turn| {
            turn.kind == DialogTurnKind::UserDialog
                && matches!(
                    turn.status,
                    TurnStatus::Completed | TurnStatus::Error | TurnStatus::Cancelled
                )
        })
        .filter_map(|turn| turn.end_time)
        .max();
    metadata.last_turn = turns
        .iter()
        .filter(|turn| turn.kind == DialogTurnKind::UserDialog)
        .max_by_key(|turn| turn.turn_index)
        .map(|turn| SessionLastTurn {
            turn_id: turn.turn_id.clone(),
            turn_index: turn.turn_index,
            status: turn.status,
            end_time: turn.end_time,
            execution_generation: None,
            recovery_pending: None,
        });
    metadata.last_active_at = last_active_at.max(metadata.last_active_at);
}

/// Inspect user-visible content only. Never use tool arguments/results, image
/// bytes or the serialized JSON object itself as a title.
pub(crate) fn user_content_blocks(value: &Value) -> &[Value] {
    if value
        .get("role")
        .and_then(Value::as_str)
        .is_some_and(|role| role != "user")
    {
        return &[];
    }
    let content = match value.get("type").and_then(Value::as_str) {
        None | Some("message") => value.get("content").unwrap_or(value),
        _ => value,
    };
    content
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_else(|| std::slice::from_ref(content))
}

pub(crate) fn user_block_text(block: &Value) -> Option<&str> {
    block
        .as_str()
        .or_else(|| match block.get("type").and_then(Value::as_str) {
            None | Some("text" | "input_text") => block.get("text")?.as_str(),
            _ => None,
        })
}

pub(crate) fn readable_user_content(value: &Value) -> String {
    user_content_blocks(value)
        .iter()
        .filter_map(user_block_text)
        .filter(|text| !text.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn deserialize_user_message<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<UserMessageData, D::Error> {
    let UserMessageData {
        id,
        content,
        timestamp,
        metadata,
        mut extra,
    } = UserMessageData::<Value>::deserialize(d)?;
    let content = match content {
        Value::String(text) => text,
        Value::Null => String::new(),
        blocks => {
            // FlowChat's wire DTO expects text. Retain unknown attachment blocks
            // alongside it across saves, without copying the normal string path.
            let text = readable_user_content(&blocks);
            extra.insert("contentBlocks".into(), blocks);
            text
        }
    };
    Ok(UserMessageData {
        id,
        content,
        timestamp,
        metadata,
        extra,
    })
}

fn has_image_reference(image: &Value) -> bool {
    let mime = image
        .get("mimeType")
        .or_else(|| image.get("mime_type"))
        .and_then(Value::as_str);
    if mime.is_some_and(|m| !m.starts_with("image/")) {
        return false;
    }
    [
        "dataUrl",
        "data_url",
        "imagePath",
        "image_path",
        "image_url",
        "imageUrl",
    ]
    .iter()
    .filter_map(|key| image.get(key))
    .any(|v| {
        v.as_str()
            .or_else(|| v.get("url")?.as_str())
            .is_some_and(|s| {
                !s.trim().is_empty() && (!s.starts_with("data:") || s.starts_with("data:image/"))
            })
    }) || mime.is_some()
        && image
            .get("id")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
        || image
            .pointer("/source/media_type")
            .and_then(Value::as_str)
            .is_some_and(|s| s.starts_with("image/"))
            && image
                .pointer("/source/data")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.trim().is_empty())
}

fn is_image_only_message(message: &UserMessageData) -> bool {
    let mut has_image = false;
    if let Some(blocks) = message.extra.get("contentBlocks") {
        for block in user_content_blocks(blocks) {
            if user_block_text(block).is_some_and(|s| s.trim().is_empty()) {
                continue;
            }
            if !matches!(
                block.get("type").and_then(Value::as_str),
                Some("input_image" | "image_url" | "image")
            ) || !has_image_reference(block)
            {
                return false;
            }
            has_image = true;
        }
    }
    for owner in [
        message.metadata.as_ref().and_then(Value::as_object),
        Some(&message.extra),
    ]
    .into_iter()
    .flatten()
    {
        for image in owner
            .get("images")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if !has_image_reference(image) {
                return false;
            }
            has_image = true;
        }
        for attachment in owner
            .get("attachments")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if !has_image_reference(attachment) {
                return false;
            }
            has_image = true;
        }
    }
    has_image
}

// Image-bearing UI checkpoints may store the caption as original_text even
// when the provider-facing content is empty. Leave the underlying message intact.
fn user_title_text(message: &UserMessageData) -> &str {
    message
        .metadata
        .as_ref()
        .and_then(|meta| meta.get("original_text"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .unwrap_or_else(|| message.content.trim())
}

fn derive_title_from_turn(turn: &DialogTurnData) -> String {
    if turn.kind != DialogTurnKind::UserDialog {
        return "New Session".into();
    }
    let trimmed = user_title_text(&turn.user_message);
    if trimmed.is_empty() {
        return if is_image_only_message(&turn.user_message) {
            "[Image]"
        } else {
            "New Session"
        }
        .into();
    }
    let first_line = trimmed.lines().next().unwrap_or(trimmed).trim();
    let mut chars = first_line.chars();
    let truncated: String = chars.by_ref().take(60).collect();
    if chars.next().is_some() {
        format!("{truncated}...")
    } else {
        truncated
    }
}

/// Title context is limited to the opening two slots before a staged rollback.
fn opening_user_turns<'a>(
    bucket: &'a Path,
    sid: &'a str,
) -> impl Iterator<Item = DialogTurnData> + 'a {
    let mut scan = ViewScan::new(false);
    let end = if validate_session_id(sid).is_ok() {
        read_staged_revert_boundary(bucket, sid, &mut scan)
            .unwrap_or(2)
            .min(2)
    } else {
        0
    };
    let end = if scan.cacheable { end } else { 0 };
    (0..end)
        .map_while(move |index| {
            let path = session_turn_path(bucket, sid, index);
            let turn = read_turn_file(&path)
                .or_else(|err| {
                    if err.kind() != std::io::ErrorKind::NotFound {
                        return Err(err);
                    }
                    // Older stores also used unpadded or underscore file names.
                    for name in [
                        format!("turn_{index}.json"),
                        format!("turn_{index:04}.json"),
                        format!("turn-{index}.json"),
                    ] {
                        match read_turn_file(&path.with_file_name(name)) {
                            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                            result => return result,
                        }
                    }
                    Err(err)
                })
                .ok()?;
            (turn.turn_index == index && (turn.session_id.is_empty() || turn.session_id == sid))
                .then_some(turn)
        })
        .filter(|turn| turn.kind == DialogTurnKind::UserDialog)
}

/// Older contextual title requests collapse an assistant-only reply to an image
/// placeholder. Prefer readable user text; no assistant output or guessed image.
fn confirmed_contextual_title(bucket: &Path, sid: &str) -> Option<String> {
    let mut image_only = false;
    for turn in opening_user_turns(bucket, sid) {
        if !user_title_text(&turn.user_message).is_empty() {
            return Some(derive_title_from_turn(&turn));
        }
        image_only |= is_image_only_message(&turn.user_message);
    }
    image_only.then(|| "[Image]".into())
}

/// A display-only upgrade. Never cache a transcript-derived title in the metadata
/// index: an edit or staged rollback can change the prompt without changing metadata.
fn project_legacy_catalog_title(bucket: &Path, meta: &mut SessionMetadata) {
    if !meta.has_legacy_generated_image_title() {
        return;
    }
    for turn in opening_user_turns(bucket, &meta.session_id) {
        if !user_title_text(&turn.user_message).is_empty() {
            meta.session_name = derive_title_from_turn(&turn);
            break;
        }
        if is_image_only_message(&turn.user_message) {
            break; // A later text reply does not invalidate a genuine image opener.
        }
    }
    // The recovered prompt can itself be "New Session" in a stale zero-count row.
    recover_catalog_turn_count(bucket, meta);
}

fn read_display_catalog(bucket: &Path) -> Result<Vec<SessionMetadata>, String> {
    let mut rows = read_all_session_metadata(bucket)?;
    for row in rows.iter_mut().filter(|row| row.published_in_history()) {
        project_legacy_catalog_title(bucket, row);
    }
    Ok(rows)
}

fn read_display_metadata(bucket: &Path, sid: &str) -> Result<Option<SessionMetadata>, String> {
    let mut row = read_session_metadata(bucket, sid)?;
    if let Some(meta) = row.as_mut().filter(|row| row.session_id == sid) {
        project_legacy_catalog_title(bucket, meta);
    }
    Ok(row)
}

/// A live execution may not have a turn ID yet (ACP startup). A persisted
/// in-progress turn, by itself, is *not* evidence of a live runtime after restart.
struct RunningSessionTurn {
    turn_id: Option<String>,
}

fn build_activity_summary(
    meta: &SessionMetadata,
    running: Option<RunningSessionTurn>,
) -> SessionActivitySummary {
    let unread_turn = meta.unread_completion.as_ref().and_then(|_| {
        meta.custom_metadata
            .as_ref()
            .and_then(|c| c.get("unreadCompletionTarget"))
            .and_then(|v| serde_json::from_value::<SessionLastTurn>(v.clone()).ok())
            .or_else(|| meta.last_turn.clone())
    });
    SessionActivitySummary {
        session_id: meta.session_id.clone(),
        execution: if running.is_some() { "running" } else { "idle" }.to_string(),
        active_turn_id: running.and_then(|run| run.turn_id),
        pending_approvals: 0,
        pending_questions: 0,
        last_turn: meta.last_turn.clone(),
        unread_completion: meta.unread_completion.clone(),
        unread_turn,
    }
}

fn metadata_to_session_response(meta: &SessionMetadata) -> SessionResponse {
    SessionResponse {
        session_id: meta.session_id.clone(),
        session_name: meta.session_name.clone(),
        agent_type: meta.agent_type.clone(),
        model_name: (!meta.model_name.trim().is_empty()).then(|| meta.model_name.clone()),
        total_tokens: None,
        reasoning_preset: crate::kernel::NativeExecutionSelection::from_metadata(Some(meta))
            .reasoning,
        last_user_dialog_agent_type: meta.last_user_dialog_agent_type.clone(),
        last_submitted_agent_type: meta.last_submitted_agent_type.clone(),
        state: "Idle".to_string(),
        turn_count: meta.turn_count,
        created_at: meta.created_at / 1000,
    }
}

fn catalog_source_matches(meta: &SessionMetadata, query: &SessionCatalogQuery) -> bool {
    let source = meta.source_id();
    if !query.sources.is_empty() {
        return query.sources.iter().any(|s| s == source);
    }
    query.source == "all" || source == query.source
}

fn catalog_sort_key(meta: &SessionMetadata, query: &SessionCatalogQuery) -> (u64, u64) {
    // Matches `openbitfun_services_core::session::page::catalog_sort_key`:
    // `Updated` ordering uses `sort_timestamps -> lastFinishedAt -> createdAt`,
    // never `lastActiveAt` (which bumps on read-only clicks/touches and would
    // push genuinely recent sessions off page 1).
    let timestamp = if query.ordering == SessionCatalogOrdering::Created {
        meta.created_at
    } else {
        query
            .sort_timestamps
            .get(&meta.session_id)
            .copied()
            .or(meta.last_finished_at)
            .or_else(|| {
                meta.custom_metadata
                    .as_ref()
                    .and_then(|custom| custom.get("lastFinishedAt"))
                    .and_then(Value::as_u64)
            })
            .unwrap_or(meta.created_at)
    };
    (timestamp, meta.created_at)
}

fn compare_catalog_order(
    left: &SessionMetadata,
    right: &SessionMetadata,
    query: &SessionCatalogQuery,
) -> std::cmp::Ordering {
    catalog_sort_key(right, query)
        .cmp(&catalog_sort_key(left, query))
        .then_with(|| left.session_id.cmp(&right.session_id))
}

fn compute_catalog_revision(
    bucket: &str,
    sessions: &[SessionMetadata],
    query: &SessionCatalogQuery,
) -> String {
    let mut material = format!(
        "{bucket}:{}:{:?}:{}:{:?}",
        query.workspace_id, query.ordering, query.source, query.sources
    );
    for meta in sessions {
        let (ts, created) = catalog_sort_key(meta, query);
        material.push('|');
        material.push_str(&meta.session_id);
        material.push(':');
        material.push_str(&ts.to_string());
        material.push(':');
        material.push_str(&created.to_string());
    }
    fnv1a_64_hex(&material)
}

fn resolve_cursor_offset(cursor: Option<&str>, offsets: &HashMap<&str, usize>) -> usize {
    let Some(raw) = cursor.map(str::trim).filter(|c| !c.is_empty()) else {
        return 0;
    };
    if let Ok(parsed) = serde_json::from_str::<PageCursor>(raw) {
        if let Some(&idx) = offsets.get(parsed.session_id.as_str()) {
            return idx.saturating_add(1);
        }
    }
    raw.parse::<usize>().unwrap_or(0)
}

fn resolve_branch_title(
    source_meta: &SessionMetadata,
    source_name: &str,
    all_sessions: &[SessionMetadata],
) -> (String, usize) {
    let trimmed = source_name.trim();
    let fork_base = source_meta
        .custom_metadata
        .as_ref()
        .and_then(|c| c.get("forkOrigin"))
        .and_then(|f| f.get("baseTitle"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty());

    let base_name = fork_base
        .filter(|base| branch_name_ordinal(trimmed, base).is_some())
        .map(str::to_string)
        .unwrap_or_else(|| trimmed.to_string());

    let max_ordinal = std::iter::once(trimmed)
        .chain(all_sessions.iter().map(|m| m.session_name.as_str()))
        .filter_map(|name| branch_name_ordinal(name, &base_name))
        .max()
        .unwrap_or(0);

    (base_name, max_ordinal.saturating_add(1))
}

fn branch_name_ordinal(session_name: &str, base_name: &str) -> Option<usize> {
    let suffix = session_name
        .trim()
        .strip_prefix(base_name)?
        .strip_prefix(" (")?
        .strip_suffix(')')?;
    suffix.parse::<usize>().ok().filter(|v| *v > 0)
}

fn collect_lineage_preorder(
    session_id: &str,
    children_by_parent: &HashMap<String, Vec<String>>,
    visited: &mut HashSet<String>,
    out: &mut Vec<String>,
) {
    if !visited.insert(session_id.to_string()) {
        return;
    }
    out.push(session_id.to_string());
    if let Some(children) = children_by_parent.get(session_id) {
        for child in children {
            collect_lineage_preorder(child, children_by_parent, visited, out);
        }
    }
}

fn collect_assistant_text(turn: &DialogTurnData) -> String {
    let mut parts = Vec::new();
    for round in &turn.model_rounds {
        for item in &round.text_items {
            let trimmed = item.content.trim();
            if !trimmed.is_empty() {
                parts.push(trimmed);
            }
        }
    }
    parts.join("\n")
}

fn match_score(text: &str, query_lower: &str, exact_score: f64, contains_score: f64) -> Option<f64> {
    let lower = text.to_lowercase();
    if lower == query_lower {
        Some(exact_score)
    } else if lower.contains(query_lower) {
        Some(contains_score)
    } else {
        None
    }
}

fn build_snippet(text: &str, query_lower: &str) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let lower = collapsed.to_lowercase();
    let Some(byte_idx) = lower.find(query_lower) else {
        return collapsed.chars().take(160).collect();
    };
    let char_pos = lower[..byte_idx].chars().count();
    let chars: Vec<char> = collapsed.chars().collect();
    let start = char_pos.saturating_sub(40).min(chars.len());
    let end = (char_pos + query_lower.chars().count() + 80).min(chars.len());
    let mut snippet: String = chars[start..end].iter().collect();
    if start > 0 {
        snippet = format!("...{snippet}");
    }
    if end < chars.len() {
        snippet.push_str("...");
    }
    snippet
}

#[derive(Default)]
struct ToolUsageStats {
    call_count: usize,
    success_count: usize,
    error_count: usize,
    duration_ms: u64,
}

fn build_usage_report(
    metadata: &SessionMetadata,
    turns: &[DialogTurnData],
    scope: &SessionScope,
    include_hidden_subagents: bool,
) -> Value {
    let now = now_unix_ms();
    let mut input_tokens: u64 = 0;
    let mut output_tokens: u64 = 0;
    let mut total_tokens: u64 = 0;
    let mut cached_tokens: u64 = 0;
    let mut has_token_records = false;
    let mut has_cache_records = false;
    let mut active_turn_ms: u64 = 0;
    let mut tool_errors: usize = 0;
    let mut model_errors: usize = 0;

    let (manual_compactions, auto_compactions) = compression_counts(turns);
    let mut tool_stats: HashMap<String, ToolUsageStats> = HashMap::new();
    let mut model_stats: HashMap<String, (usize, u64)> = HashMap::new();

    for turn in turns {
        if let Some(dur) = turn.duration_ms {
            active_turn_ms = active_turn_ms.saturating_add(dur);
        } else if let Some(end) = turn.end_time {
            active_turn_ms = active_turn_ms.saturating_add(end.saturating_sub(turn.start_time));
        }
        if turn.status == TurnStatus::Error || turn.error.is_some() {
            model_errors += 1;
        }
        if let Some(ref usage) = turn.token_usage {
            has_token_records = true;
            input_tokens = input_tokens.saturating_add(usage.input_tokens);
            output_tokens = output_tokens.saturating_add(usage.output_tokens.unwrap_or(0));
            total_tokens = total_tokens.saturating_add(usage.total_tokens);
            if let Some(cached) = usage.cached_tokens {
                has_cache_records = true;
                cached_tokens = cached_tokens.saturating_add(cached);
            }
        }
        for round in &turn.model_rounds {
            let model_id = round
                .effective_model_name
                .clone()
                .filter(|m| !m.is_empty())
                .unwrap_or_else(|| {
                    if metadata.model_name.is_empty() {
                        "unknown".to_string()
                    } else {
                        metadata.model_name.clone()
                    }
                });
            let entry = model_stats.entry(model_id).or_insert((0, 0));
            entry.0 += 1;
            entry.1 = entry.1.saturating_add(round.duration_ms.unwrap_or(0));

            for tool in &round.tool_items {
                let stats = tool_stats.entry(tool.tool_name.clone()).or_default();
                stats.call_count += 1;
                let failed = tool
                    .tool_result
                    .as_ref()
                    .is_some_and(|r| !r.success || r.error.is_some());
                if failed {
                    stats.error_count += 1;
                    tool_errors += 1;
                } else {
                    stats.success_count += 1;
                }
                stats.duration_ms = stats.duration_ms.saturating_add(tool.duration_ms.unwrap_or(0));
            }
        }
    }

    let wall_time_ms = metadata
        .last_active_at
        .saturating_sub(metadata.created_at);
    let has_non_local_ssh_host = metadata
        .remote_ssh_host
        .as_deref()
        .map(str::trim)
        .is_some_and(|h| !h.is_empty() && !h.eq_ignore_ascii_case("localhost"));
    let workspace_kind = if metadata.remote_connection_id.is_some()
        || has_non_local_ssh_host
        || scope.remote_connection_id.is_some()
    {
        "remote_ssh"
    } else if metadata.workspace_id.is_some() || metadata.workspace_path.is_some() {
        "local"
    } else {
        "unknown"
    };

    let models: Vec<Value> = model_stats
        .into_iter()
        .map(|(model_id, (call_count, duration_ms))| {
            serde_json::json!({
                "modelId": model_id,
                "modelIdSource": "recorded",
                "callCount": call_count,
                "durationMs": duration_ms,
            })
        })
        .collect();

    let tools: Vec<Value> = tool_stats
        .into_iter()
        .map(|(tool_name, stats)| {
            serde_json::json!({
                "toolName": tool_name,
                "callCount": stats.call_count,
                "successCount": stats.success_count,
                "errorCount": stats.error_count,
                "durationMs": stats.duration_ms,
                "redacted": false,
            })
        })
        .collect();

    let tokens = if has_token_records {
        let cache_hit_rate = if has_cache_records && input_tokens > 0 {
            Some((cached_tokens as f64 / input_tokens as f64).clamp(0.0, 1.0))
        } else {
            None
        };
        serde_json::json!({
            "source": "token_usage_records",
            "inputTokens": input_tokens,
            "outputTokens": output_tokens,
            "totalTokens": total_tokens,
            "cachedTokens": cached_tokens,
            "cacheCoverage": if has_cache_records { "available" } else { "unavailable" },
            "cacheHitRate": cache_hit_rate,
        })
    } else {
        serde_json::json!({
            "source": "unavailable",
            "cacheCoverage": "unavailable",
        })
    };

    serde_json::json!({
        "schemaVersion": 1,
        "reportId": format!("usage-{}-{now}", metadata.session_id),
        "sessionId": metadata.session_id,
        "generatedAt": now,
        "workspace": {
            "kind": workspace_kind,
            "pathLabel": metadata.workspace_path.clone().or_else(|| scope.workspace_path.clone()),
            "workspaceId": metadata.workspace_id.clone().or_else(|| scope.workspace_id.clone()),
            "remoteConnectionId": metadata.remote_connection_id.clone().or_else(|| scope.remote_connection_id.clone()),
            "remoteSshHost": metadata.remote_ssh_host.clone().or_else(|| scope.remote_ssh_host.clone()),
        },
        "scope": {
            "kind": "entire_session",
            "turnCount": turns.len(),
            "fromTurnId": turns.first().map(|t| t.turn_id.as_str()),
            "toTurnId": turns.last().map(|t| t.turn_id.as_str()),
            "includesSubagents": include_hidden_subagents,
        },
        "coverage": {
            "level": if has_token_records { "complete" } else { "partial" },
            "available": if has_token_records { vec!["turns", "tokens", "tools"] } else { vec!["turns", "tools"] },
            "missing": if has_token_records { Vec::<&str>::new() } else { vec!["tokens"] },
            "notes": Vec::<String>::new(),
        },
        "time": {
            "accounting": "approximate",
            "denominator": "session_wall_time",
            "wallTimeMs": wall_time_ms,
            "activeTurnMs": active_turn_ms,
        },
        "tokens": tokens,
        "models": models,
        "tools": tools,
        "files": {
            "scope": "unavailable",
            "files": Vec::<Value>::new(),
        },
        "compression": {
            "compactionCount": manual_compactions + auto_compactions,
            "manualCompactionCount": manual_compactions,
            "automaticCompactionCount": auto_compactions,
        },
        "errors": {
            "totalErrors": tool_errors + model_errors,
            "toolErrors": tool_errors,
            "modelErrors": model_errors,
            "examples": Vec::<Value>::new(),
        },
        "slowest": Vec::<Value>::new(),
        "privacy": {
            "promptContentIncluded": false,
            "toolInputsIncluded": false,
            "commandOutputsIncluded": false,
            "fileContentsIncluded": false,
            "redactedFields": Vec::<String>::new(),
        },
    })
}

pub(crate) fn emit_session_created(events: &DaemonEventBus, metadata: &SessionMetadata) {
    // A creation event registers an ordinary remote session in older UIs.
    // Children have their own link event; drafts publish on first activity.
    if !metadata.published_in_history() {
        return;
    }
    events.emit(
        "agentic://session-created",
        serde_json::json!({
            "sessionId": metadata.session_id,
            "sessionName": metadata.session_name,
            "agentType": metadata.agent_type,
            "modelName": metadata.model_name,
            "reasoningPreset": metadata.custom_metadata.as_ref().and_then(|m| m.get("reasoningPreset")),
            "serviceTier": metadata.custom_metadata.as_ref().and_then(|m| m.get("serviceTier")),
            "customMetadata": metadata.custom_metadata,
            "workspacePath": metadata.workspace_path,
            "projectWorkspacePath": metadata.project_workspace_path,
            "executionTarget": metadata.extra.get("executionTarget").cloned().unwrap_or(Value::Null),
            "workspaceId": metadata.workspace_id,
            "remoteConnectionId": metadata.remote_connection_id,
            "remoteSshHost": metadata.remote_ssh_host,
        }),
    );
}

fn emit_session_deleted(events: &DaemonEventBus, session_id: &str) {
    events.emit(
        "agentic://session-deleted",
        serde_json::json!({
            "sessionId": session_id,
        }),
    );
}

// ============================================================================
// Request field extraction helpers (accept both snake_case and camelCase)
// ============================================================================

fn str_field(req: &Value, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|key| req.get(*key).and_then(Value::as_str))
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
}

fn raw_str_field(req: &Value, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|key| req.get(*key).and_then(Value::as_str))
        .map(str::to_string)
}

fn required_str_field(req: &Value, keys: &[&str], label: &str) -> Result<String, String> {
    str_field(req, keys).ok_or_else(|| format!("Missing '{label}' parameter"))
}

fn usize_field(req: &Value, keys: &[&str]) -> Option<usize> {
    keys.iter()
        .find_map(|key| req.get(*key).and_then(Value::as_u64))
        .map(|v| v as usize)
}

fn bool_field(req: &Value, keys: &[&str]) -> Option<bool> {
    keys.iter()
        .find_map(|key| req.get(*key).and_then(Value::as_bool))
}

fn parse_create_session_input(req: &Value) -> Result<(SessionScope, CreateSessionInput), String> {
    let mut scope = SessionScope::from_value(req);
    let config = req.get("config").and_then(Value::as_object);
    if scope.remote_connection_id.is_none() {
        scope.remote_connection_id = config
            .and_then(|c| c.get("remoteConnectionId").or_else(|| c.get("remote_connection_id")))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string);
    }
    if scope.remote_ssh_host.is_none() {
        scope.remote_ssh_host = config
            .and_then(|c| c.get("remoteSshHost").or_else(|| c.get("remote_ssh_host")))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string);
    }

    let session_id = str_field(req, &["sessionId", "session_id"]);
    if let Some(id) = &session_id {
        validate_session_id(id)?;
    }
    let session_name = str_field(req, &["sessionName", "session_name"])
        .unwrap_or_else(|| "New Session".to_string());
    let agent_type =
        str_field(req, &["agentType", "agent_type"]).unwrap_or_else(default_agent_type);
    let model_name = config
        .and_then(|c| c.get("modelName").or_else(|| c.get("model_name")))
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default()
        .to_string();
    let reasoning_preset = config
        .and_then(|c| {
            c.get("reasoningPreset")
                .or_else(|| c.get("reasoning_preset"))
        })
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string);
    let session_kind = req
        .get("sessionKind")
        .or_else(|| req.get("session_kind"))
        .and_then(|v| serde_json::from_value::<SessionKind>(v.clone()).ok())
        .unwrap_or_default();
    let project_workspace_path = str_field(req, &["projectWorkspacePath", "project_workspace_path"]);
    let relationship = req
        .get("relationship")
        .filter(|v| !v.is_null())
        .map(|v| serde_json::from_value::<SessionRelationship>(v.clone()))
        .transpose()
        .map_err(|err| format!("Invalid 'relationship' parameter: {err}"))?;

    let mut extra = Map::new();
    if let Some(cfg) = req.get("config") {
        if !flint_kernel::compaction::session_allows_automatic(cfg) {
            extra.insert("autoCompact".into(), Value::Bool(false));
        }
    }

    for key in [
        "executionTarget",
        "deepReviewRunManifest",
        "reviewTargetEvidence",
    ] {
        if let Some(val) = req.get(key).filter(|v| !v.is_null()) {
            extra.insert(key.to_string(), val.clone());
        }
    }
    if let Some(src) = str_field(req, &["source", "origin"]).or_else(|| {
        req.get("customMetadata")
            .or_else(|| req.get("custom_metadata"))
            .and_then(|c| str_field(c, &["source", "origin", "kind"]))
    }) {
        extra.insert("source".to_string(), Value::String(src));
    }

    Ok((
        scope,
        CreateSessionInput {
            session_id,
            session_name,
            agent_type,
            model_name,
            reasoning_preset,
            reasoning_model_id: req
                .get("config")
                .and_then(|c| str_field(c, &["reasoningModelId", "reasoning_model_id"])),
            session_kind,
            project_workspace_path,
            relationship,
            extra,
        },
    ))
}

// ============================================================================
// Router registration
// ============================================================================

/// Registers all Session Persistence JSON-RPC commands on `router`:
/// - `list_persisted_sessions`, `list_persisted_sessions_page`,
///   `load_persisted_session_metadata`, `save_session_metadata`,
///   `load_session_turns`, `save_session_turn`, `delete_persisted_session`,
///   `touch_session_activity`, `fork_session`, `copy_session`,
///   `archive_session`, `unarchive_session`, `archive_all_sessions`,
///   `list_archived_sessions`, `delete_all_archived_sessions`,
///   `get_session_lineage`, `search_session_content`,
///   `search_referenceable_sessions`, `get_session_usage_report`,
///   `reveal_session_storage_directory`
/// - Session lifecycle & title CRUD commands: `create_session`, `list_sessions`,
///   `delete_session`, `update_session_title`, `restore_session`,
///   `restore_session_with_turns`
fn acp_session_created_new(
    requested_session_id: Option<&str>,
    returned_session_id: &str,
    existed_before: bool,
    acp_resp: &Value,
) -> bool {
    if let Some(explicit) = acp_resp
        .get("createdNew")
        .or_else(|| acp_resp.get("created_new"))
        .and_then(Value::as_bool)
    {
        return explicit;
    }
    if existed_before {
        let same_as_requested = requested_session_id
            .map(str::trim)
            .is_some_and(|req_id| req_id == returned_session_id.trim());
        if same_as_requested {
            return false;
        }
    }
    true
}

pub fn register_session_commands(router: &mut DaemonRouter, store: Arc<SessionStore>) {
    register_session_commands_with_kernel(router, store, None);
}

/// Registers all session commands and optionally wires `DaemonKernelManager` so deleting
/// a persisted session also evicts any live in-memory `KernelSession` state.
pub fn register_session_commands_with_kernel(
    router: &mut DaemonRouter,
    store: Arc<SessionStore>,
    kernel_manager: Option<Arc<crate::kernel::DaemonKernelManager>>,
) {
    if let Some(kernel) = &kernel_manager {
        store.history_kernel.get_or_init(|| Arc::downgrade(kernel));
    }
    {
        let store = Arc::clone(&store);
        let kernel = kernel_manager.clone();
        router.register("create_session", move |params, events| {
            let store = Arc::clone(&store);
            let kernel = kernel.clone();
            async move {
                let req = unwrap_request(&params);
                let create_source = str_field(req, &["source", "origin"]).or_else(|| {
                    req.get("customMetadata")
                        .or_else(|| req.get("custom_metadata"))
                        .and_then(|c| str_field(c, &["source", "origin", "kind"]))
                });
                let create_hidden = req
                    .get("hidden")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                    || req
                        .get("customMetadata")
                        .or_else(|| req.get("custom_metadata"))
                        .and_then(|c| c.get("hidden"))
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                let (scope, mut input) = parse_create_session_input(req)?;
                let has_relationship = input.relationship.is_some();
                let created_kind = input.session_kind;
                if let (Some(acp_bridge), Some(ws_store)) =
                    (store.get_acp_bridge(), store.get_workspace_store())
                {
                    let requested_agent = if input.agent_type.trim().is_empty() {
                        None
                    } else {
                        Some(input.agent_type.as_str())
                    };
                    let requested_model = if input.model_name.trim().is_empty() {
                        None
                    } else {
                        Some(input.model_name.as_str())
                    };
                    let requested_name = if input.session_name.trim().is_empty() {
                        None
                    } else {
                        Some(input.session_name.as_str())
                    };
                    let is_subagent = matches!(input.session_kind, SessionKind::Subagent);
                    let requested_exec_target = input.extra.get("executionTarget");
                    let acp_requested_id_existed = match input
                        .session_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        Some(sid) => {
                            matches!(store.find_session_metadata_by_id(sid).await, Ok(Some(_)))
                        }
                        None => false,
                    };
                    if let Some(acp_resp) = acp_bridge
                        .create_session_if_acp(
                            &ws_store,
                            scope.workspace_id.as_deref(),
                            scope.workspace_path.as_deref(),
                            input.session_id.as_deref(),
                            requested_agent,
                            requested_model,
                            input.reasoning_preset.as_deref(),
                            requested_exec_target,
                            is_subagent,
                            requested_name,
                            &events,
                        )
                        .await?
                    {
                        if let Some(wx) = store.get_weixin_bridge() {
                            if let Some(sid) = acp_resp
                                .get("sessionId")
                                .or_else(|| acp_resp.get("session_id"))
                                .and_then(Value::as_str)
                            {
                                let created_new = acp_session_created_new(
                                    input.session_id.as_deref(),
                                    sid,
                                    acp_requested_id_existed,
                                    &acp_resp,
                                );
                                if created_new {
                                    let ws_id = acp_resp
                                        .get("workspaceId")
                                        .and_then(Value::as_str)
                                        .or(scope.workspace_id.as_deref());
                                    let ws_path = acp_resp
                                        .get("workspacePath")
                                        .and_then(Value::as_str)
                                        .or(scope.workspace_path.as_deref());
                                    wx.on_desktop_session_created(
                                        sid,
                                        ws_id,
                                        ws_path,
                                        create_source.as_deref(),
                                        created_kind,
                                        has_relationship,
                                        create_hidden,
                                    )
                                    .await;
                                }
                            }
                        }
                        return Ok(acp_resp);
                    }
                }
                if let Some(target) = input.extra.get("executionTarget").filter(|v| !v.is_null()) {
                    if let Some(root) = target
                        .get("rootPath")
                        .or_else(|| target.get("root_path"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        if !Path::new(root).is_dir() {
                            return Err(format!(
                                "Execution target worktree directory does not exist: '{root}'"
                            ));
                        }
                    }
                }
                if let (Some(kernel), Some(preset)) = (kernel, input.reasoning_preset.as_deref()) {
                    use flint_kernel::ModelCatalogPort;
                    let selector = if input.model_name.is_empty() {
                        "primary"
                    } else {
                        &input.model_name
                    };
                    let model = kernel.catalog().resolve_model(selector).await.ok_or_else(|| {
                        format!("Cannot bind reasoning to unresolved model `{selector}`")
                    })?;
                    if input.reasoning_model_id.as_ref().is_some_and(|id| id != &model.id) {
                        return Err("Draft model deployment changed before applying reasoning".into());
                    }
                    if !kernel
                        .catalog()
                        .reasoning_preset_support(&model.id)
                        .await
                        .supports(preset)
                    {
                        return Err(format!(
                            "Unsupported reasoning preset `{preset}` for model `{}`",
                            model.id
                        ));
                    }
                    input.reasoning_model_id = Some(model.id);
                }
                let (resp, created_new) = store
                    .create_session_with_status(scope.clone(), input, &events)
                    .await?;
                if created_new {
                    if let Some(wx) = store.get_weixin_bridge() {
                        wx.on_desktop_session_created(
                            &resp.session_id,
                            scope.workspace_id.as_deref(),
                            scope.workspace_path.as_deref(),
                            create_source.as_deref(),
                            created_kind,
                            has_relationship,
                            create_hidden,
                        )
                        .await;
                    }
                }
                serde_json::to_value(resp)
                    .map_err(|err| format!("Failed to serialize create_session response: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("list_sessions", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let scope = SessionScope::from_value(req);
                let sessions = store.list_persisted_sessions(scope).await?;
                // Publication/child filtering belongs to the catalog. Usage only enriches
                // these rows; it must never create sessions or overwrite saved model selections.
                let visible: Vec<_> = sessions.iter()
                    .filter(|meta| meta.session_kind == SessionKind::Standard)
                    .collect();
                let mut usage = None;
                if let Some(ledger) = store.token_usage_store.get().filter(|_| !visible.is_empty()) {
                    let ids = visible.iter().map(|m| (m.session_id.clone(), m.workspace_id.clone())).collect();
                    match ledger.session_usage_summaries(ids).await {
                        Ok(summaries) => usage = Some(summaries),
                        Err(error) => log::warn!("Could not enrich session list with token usage: {error}"),
                    }
                }
                let responses: Vec<_> = visible.into_iter().map(|meta| {
                    let mut row = metadata_to_session_response(meta);
                    if let Some(usage) = &mut usage {
                        let (total, latest_model) = usage.remove(&meta.session_id).unwrap_or_default();
                        row.total_tokens = Some(total);
                        row.model_name = latest_model.or(row.model_name);
                    }
                    row
                }).collect();
                serde_json::to_value(responses)
                    .map_err(|err| format!("Failed to serialize sessions: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("restore_session", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let session_id = required_str_field(req, &["sessionId", "session_id"], "sessionId")?;
                let scope = SessionScope::from_value(req);
                let resp = store.restore_session(scope, &session_id).await?;
                serde_json::to_value(resp)
                    .map_err(|err| format!("Failed to serialize session: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("restore_session_with_turns", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let session_id = required_str_field(req, &["sessionId", "session_id"], "sessionId")?;
                let scope = SessionScope::from_value(req);
                let resp = store.restore_session_with_turns(scope, &session_id).await?;
                serde_json::to_value(resp)
                    .map_err(|err| format!("Failed to serialize restored session: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        let km = kernel_manager.clone();
        router.register("delete_session", move |params, events| {
            let store = Arc::clone(&store);
            let km = km.clone();
            async move {
                let req = unwrap_request(&params);
                let session_id = required_str_field(req, &["sessionId", "session_id"], "sessionId")?;
                let scope = SessionScope::from_value(req);
                store.delete_session(scope, &session_id, &events).await?;
                if let Some(kernel_mgr) = &km {
                    kernel_mgr.close_session(&session_id);
                }
                if let Some(wx) = store.get_weixin_bridge() {
                    wx.on_sessions_invalidated(std::slice::from_ref(&session_id))
                        .await;
                }
                Ok(Value::Null)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("update_session_title", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let session_id = required_str_field(req, &["sessionId", "session_id"], "sessionId")?;
                let title = raw_str_field(req, &["title", "sessionName", "session_name"])
                    .ok_or_else(|| "Missing 'title' parameter".to_string())?;
                let scope = SessionScope::from_value(req);
                let updated = store
                    .update_session_title(scope, &session_id, &title)
                    .await?;
                if let Some(wx) = store.get_weixin_bridge() {
                    wx.on_session_title_updated(&session_id).await;
                }
                Ok(Value::String(updated))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("list_persisted_sessions", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let scope = SessionScope::from_value(req);
                let sessions = store.list_persisted_sessions(scope).await?;
                serde_json::to_value(sessions)
                    .map_err(|err| format!("Failed to serialize persisted sessions: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        let kernel = kernel_manager.clone();
        router.register("list_persisted_sessions_page", move |params, _events| {
            let store = Arc::clone(&store);
            let kernel = kernel.clone();
            async move {
                let req = unwrap_request(&params);
                let scope = SessionScope::from_value(req);
                let limit = usize_field(req, &["limit"]).unwrap_or(DEFAULT_PAGE_LIMIT);
                let cursor = str_field(req, &["cursor"]);
                let session_ids = req
                    .get("session_ids")
                    .or_else(|| req.get("sessionIds"))
                    .filter(|v| !v.is_null())
                    .map(|v| serde_json::from_value::<Vec<String>>(v.clone()))
                    .transpose()
                    .map_err(|err| format!("Invalid 'session_ids' parameter: {err}"))?;
                let query = req
                    .get("query")
                    .filter(|v| !v.is_null())
                    .map(|v| serde_json::from_value::<SessionCatalogQuery>(v.clone()))
                    .transpose()
                    .map_err(|err| format!("Invalid 'query' parameter: {err}"))?;
                let refresh_external_discovery = bool_field(
                    req,
                    &["refresh_external_discovery", "refreshExternalDiscovery"],
                )
                .unwrap_or(false);

                let acp = store.get_acp_bridge();
                let page = store
                    .list_persisted_sessions_page(
                        scope,
                        PageOptions {
                            limit,
                            cursor,
                            session_ids,
                            query,
                            refresh_external_discovery,
                        },
                        |id| {
                            if let Some(turn_id) = kernel
                                .as_ref()
                                .filter(|manager| manager.has_session(id))
                                .and_then(|manager| manager.active_turn_id(id))
                            {
                                return Some(RunningSessionTurn {
                                    turn_id: Some(turn_id),
                                });
                            }
                            acp.as_ref()?
                                .acp_execution_snapshot(id)
                                .filter(|snapshot| snapshot.running)
                                .map(|snapshot| RunningSessionTurn {
                                    turn_id: snapshot.projection.active_turn_id,
                                })
                        },
                    )
                    .await?;
                serde_json::to_value(page)
                    .map_err(|err| format!("Failed to serialize session metadata page: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("load_persisted_session_metadata", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let session_id = required_str_field(req, &["session_id", "sessionId"], "session_id")?;
                let scope = SessionScope::from_value(req);
                let meta = store.load_session_metadata(scope, &session_id).await?;
                serde_json::to_value(meta)
                    .map_err(|err| format!("Failed to serialize session metadata: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("save_session_metadata", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let scope = SessionScope::from_value(req);
                let raw_metadata = req
                    .get("metadata")
                    .cloned()
                    .ok_or_else(|| "Missing 'metadata' parameter".to_string())?;
                let metadata: SessionMetadata = serde_json::from_value(raw_metadata)
                    .map_err(|err| format!("Invalid 'metadata' parameter: {err}"))?;
                let fields = match req.get("fields") {
                    Some(v) if !v.is_null() => Some(
                        serde_json::from_value::<Vec<UiSessionMetadataField>>(v.clone())
                            .map_err(|err| format!("Invalid 'fields' parameter: {err}"))?,
                    ),
                    _ => None,
                };
                store
                    .save_session_metadata(scope, metadata, fields, &events)
                    .await?;
                Ok(Value::Null)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("load_session_turns", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let session_id = required_str_field(req, &["session_id", "sessionId"], "session_id")?;
                let scope = SessionScope::from_value(req);
                let limit = usize_field(req, &["limit"]);
                let turns = store.load_session_turns(scope, &session_id, limit).await?;
                serde_json::to_value(turns)
                    .map_err(|err| format!("Failed to serialize session turns: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("save_session_turn", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let scope = SessionScope::from_value(req);
                let raw_turn = req
                    .get("turn_data")
                    .or_else(|| req.get("turnData"))
                    .cloned()
                    .ok_or_else(|| "Missing 'turn_data' parameter".to_string())?;
                let turn: DialogTurnData = serde_json::from_value(raw_turn)
                    .map_err(|err| format!("Invalid 'turn_data' parameter: {err}"))?;
                store.save_session_turn(scope, turn, &events).await?;
                Ok(Value::Null)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        let km = kernel_manager.clone();
        router.register("delete_persisted_session", move |params, events| {
            let store = Arc::clone(&store);
            let km = km.clone();
            async move {
                let req = unwrap_request(&params);
                let session_id = required_str_field(req, &["session_id", "sessionId"], "session_id")?;
                let scope = SessionScope::from_value(req);
                let cascade = bool_field(req, &["cascade"]).unwrap_or(false);
                let expected_ids = req
                    .get("expected_session_ids")
                    .or_else(|| req.get("expectedSessionIds"))
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(ToString::to_string)
                            .collect::<Vec<_>>()
                    });
                if cascade || expected_ids.is_some() {
                    let result = store
                        .delete_session_subtree(scope, &session_id, expected_ids.as_deref(), &events)
                        .await?;
                    if let Some(kernel_mgr) = &km {
                        for sid in &result.deleted_ids {
                            kernel_mgr.close_session(sid);
                        }
                    }
                    return serde_json::to_value(result)
                        .map_err(|err| format!("Failed to serialize delete_persisted_session result: {err}"));
                }
                store.delete_session(scope, &session_id, &events).await?;
                if let Some(kernel_mgr) = &km {
                    kernel_mgr.close_session(&session_id);
                }
                if let Some(wx) = store.get_weixin_bridge() {
                    wx.on_sessions_invalidated(std::slice::from_ref(&session_id))
                        .await;
                }
                Ok(Value::Null)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("touch_session_activity", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let session_id = required_str_field(req, &["session_id", "sessionId"], "session_id")?;
                let scope = SessionScope::from_value(req);
                store.touch_session_activity(scope, &session_id).await?;
                Ok(Value::Null)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("fork_session", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let source_session_id = required_str_field(
                    req,
                    &["source_session_id", "sourceSessionId"],
                    "source_session_id",
                )?;
                let source_turn_id = required_str_field(
                    req,
                    &["source_turn_id", "sourceTurnId"],
                    "source_turn_id",
                )?;
                let scope = SessionScope::from_value(req);
                let result = store
                    .branch_session(scope, &source_session_id, Some(&source_turn_id), &events)
                    .await?;
                serde_json::to_value(result)
                    .map_err(|err| format!("Failed to serialize fork_session result: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("copy_session", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let source_session_id = required_str_field(
                    req,
                    &["source_session_id", "sourceSessionId"],
                    "source_session_id",
                )?;
                let scope = SessionScope::from_value(req);
                let result = store
                    .branch_session(scope, &source_session_id, None, &events)
                    .await?;
                serde_json::to_value(result)
                    .map_err(|err| format!("Failed to serialize copy_session result: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("archive_session", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let session_id = required_str_field(req, &["session_id", "sessionId"], "session_id")?;
                let scope = SessionScope::from_value(req);
                store.set_session_archived(scope, &session_id, true).await?;
                if let Some(wx) = store.get_weixin_bridge() {
                    wx.on_sessions_invalidated(std::slice::from_ref(&session_id))
                        .await;
                }
                Ok(Value::Null)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("unarchive_session", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let session_id = required_str_field(req, &["session_id", "sessionId"], "session_id")?;
                let scope = SessionScope::from_value(req);
                store.set_session_archived(scope, &session_id, false).await?;
                Ok(Value::Null)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("archive_all_sessions", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let scope = SessionScope::from_value(req);
                let count = store.archive_all_sessions(scope).await?;
                if count > 0 {
                    if let Some(wx) = store.get_weixin_bridge() {
                        wx.on_active_session_may_be_invalidated().await;
                    }
                }
                Ok(Value::from(count))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("list_archived_sessions", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let scope = SessionScope::from_value(req);
                let archived = store.list_archived_sessions(scope).await?;
                serde_json::to_value(archived)
                    .map_err(|err| format!("Failed to serialize archived sessions: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        let km = kernel_manager;
        router.register("delete_all_archived_sessions", move |params, events| {
            let store = Arc::clone(&store);
            let km = km.clone();
            async move {
                let req = unwrap_request(&params);
                let scope = SessionScope::from_value(req);
                let deleted_ids = store.delete_all_archived_sessions(scope, &events).await?;
                if let Some(kernel_mgr) = &km {
                    for sid in &deleted_ids {
                        kernel_mgr.close_session(sid);
                    }
                }
                Ok(Value::from(deleted_ids.len() as u32))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("get_session_lineage", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let session_id = required_str_field(req, &["session_id", "sessionId"], "session_id")?;
                let scope = SessionScope::from_value(req);
                let lineage = store.get_session_lineage(scope, &session_id).await?;
                serde_json::to_value(lineage)
                    .map_err(|err| format!("Failed to serialize session lineage: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("search_session_content", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let scope = SessionScope::from_value(req);
                let query = raw_str_field(req, &["query"])
                    .ok_or_else(|| "Missing 'query' parameter".to_string())?;
                let limit = usize_field(req, &["limit"]).unwrap_or(DEFAULT_SEARCH_LIMIT);
                let include_archived =
                    bool_field(req, &["includeArchived", "include_archived"]).unwrap_or(false);
                let response = store
                    .search_session_content(scope, &query, limit, include_archived)
                    .await?;
                serde_json::to_value(response)
                    .map_err(|err| format!("Failed to serialize search response: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("search_referenceable_sessions", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let query = raw_str_field(req, &["query"]);
                let limit = usize_field(req, &["limit"]).unwrap_or(DEFAULT_REFERENCEABLE_LIMIT);
                let results = store.search_referenceable_sessions(query, limit).await?;
                serde_json::to_value(results)
                    .map_err(|err| format!("Failed to serialize referenceable sessions: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("get_session_usage_report", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let session_id = required_str_field(req, &["session_id", "sessionId"], "session_id")?;
                let scope = SessionScope::from_value(req);
                let include_hidden_subagents = bool_field(
                    req,
                    &["include_hidden_subagents", "includeHiddenSubagents"],
                )
                .unwrap_or(true);
                store
                    .get_session_usage_report(scope, &session_id, include_hidden_subagents)
                    .await
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("reveal_session_storage_directory", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let workspace_id = str_field(req, &["workspace_id", "workspaceId"]);
                let workspace_path = str_field(req, &["workspace_path", "workspacePath"]);
                let session_id = raw_str_field(req, &["session_id", "sessionId"]);
                let _directory = store
                    .resolve_storage_directory(
                        workspace_id.as_deref(),
                        workspace_path.as_deref(),
                        session_id.as_deref(),
                    )
                    .await?;
                Ok(Value::Null)
            }
        });
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn native_kernel_status_maps_terminal_finish_reasons() {
        assert_eq!(NativeTurnOutcome::from_kernel_status("stopped_max_turns").unwrap().finish_reason(), "max_rounds");
        assert_eq!(NativeTurnOutcome::from_kernel_status("stopped_max_cost").unwrap().finish_reason(), "stopped_max_cost");
        assert_eq!(NativeTurnOutcome::from_kernel_status("timed_out").unwrap().finish_reason(), "timed_out");
        assert_eq!(NativeTurnOutcome::from_kernel_status("cancelled").unwrap().status(), TurnStatus::Cancelled);
        assert!(NativeTurnOutcome::from_kernel_status("unknown").is_none());
    }

    use super::*;
    use std::sync::atomic::AtomicUsize;

    static TEST_SEQ: AtomicUsize = AtomicUsize::new(0);

    fn fresh_temp_root(label: &str) -> PathBuf {
        let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "flint-daemon-rpc-sessions-{label}-{}-{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn indexed_tail_matches_full_projection_and_revalidates_each_input() {
        use flint_kernel::{SessionEntryKind, SessionTree};
        use serde_json::json;
        let root = fresh_temp_root("tail-index");
        let sid = "history";
        let dir = root.join(sid);
        let files = dir.join("turns");
        let kernel = root.join("kernel");
        fs::create_dir_all(&files).unwrap();
        fs::create_dir_all(kernel.join(".state")).unwrap();
        fs::write(
            dir.join("metadata.json"),
            json!({"sessionId":sid}).to_string(),
        )
        .unwrap();
        let write_turn = |i: usize, text: &str| {
            // Filename != storage index, including the supported underscore spelling.
            fs::write(
                files.join(format!("turn_{}.json", 120 - i)),
                sample_turn(sid, &format!("t{i}"), i, text, "reply").to_string(),
            )
            .unwrap()
        };
        for i in 0..100 {
            write_turn(i, "old");
        }
        fs::write(files.join("turn-9999.json"), b"{torn").unwrap();
        let transcript = kernel.join("session.jsonl");
        let mut tree = SessionTree::open_or_create(&transcript, "/repo", "standard").unwrap();
        let append = |tree: &mut SessionTree, index: usize, trigger: &str| {
            let tid = format!("t{index}");
            tree.append(
                Some(tid.clone()),
                SessionEntryKind::Compaction {
                    summary: format!("summary {tid}"),
                    kept_from_entry_id: None,
                    tokens_before: 80,
                    archive_ref: None,
                    receipt: Some(
                        serde_json::from_value(json!({"id": format!("card{index}"),
                    "trigger":trigger,"tokens_after":20,"context_window":200,"turn_index":index,
                    "duration_ms":3,"summary_source":"model"}))
                        .unwrap(),
                    ),
                },
            )
            .unwrap()
        };
        append(&mut tree, 99, "auto");
        let leaf = append(&mut tree, 101, "manual");
        let cache = StdMutex::new(ViewCache::new(MAX_CACHED_VIEWS));
        let tail = || {
            load_view_window(&cache, &root, sid, Some(&kernel), &ViewRange::Tail(3), None)
                .unwrap()
                .unwrap()
        };
        let cold = tail();
        let mut meta = read_session_metadata(&root, sid).unwrap().unwrap();
        let (full, _, _) = project_view(&root, sid, Some(&kernel), &mut meta, false, None).unwrap();
        assert_eq!(
            *cold.catalog,
            crate::chat_ai::build_turn_catalog(sid, full.iter().map(|t| &t.body))
        );
        assert_eq!(
            json!(cold.turns),
            json!(full[full.len() - 3..]
                .iter()
                .map(|t| &t.body)
                .collect::<Vec<_>>())
        );
        assert_eq!(cold.compaction_count, 2);
        let scans = VIEW_KERNEL_SCANS.with(|n| n.get());
        let reads = VIEW_TURN_READS.with(|n| n.get());
        let warm = tail();
        assert_eq!(warm.catalog, cold.catalog);
        assert_eq!(json!(warm.turns), json!(cold.turns));
        assert_eq!(
            warm.metadata.current_context_usage,
            meta.current_context_usage
        );
        assert_eq!(VIEW_KERNEL_SCANS.with(|n| n.get()), scans);
        assert_eq!(
            VIEW_TURN_READS.with(|n| n.get()) - reads,
            2,
            "third row is a headless receipt"
        );

        for (expected, indexes) in [
            (Some("stale".to_string()), vec![]),
            (
                warm.catalog["revision"].as_str().map(str::to_owned),
                vec![50, 51],
            ),
        ] {
            let reads = VIEW_TURN_READS.with(|n| n.get());
            let window = load_view_window(
                &cache,
                &root,
                sid,
                Some(&kernel),
                &ViewRange::Around {
                    target: 50,
                    before: 0,
                    after: 1,
                    expected,
                },
                None,
            )
            .unwrap()
            .unwrap();
            assert_eq!(
                window
                    .turns
                    .iter()
                    .map(|t| t.turn_index)
                    .collect::<Vec<_>>(),
                indexes
            );
            assert_eq!(VIEW_TURN_READS.with(|n| n.get()) - reads, indexes.len());
            assert_eq!(window.catalog, warm.catalog);
            assert_eq!(VIEW_KERNEL_SCANS.with(|n| n.get()), scans);
        }

        // Rewrite a non-tail file without changing length or the directory entries.
        let path = files.join("turn_120.json");
        let previous = fs::metadata(&path).unwrap().modified().unwrap();
        write_turn(0, "new");
        fs::OpenOptions::new()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(previous + Duration::from_secs(5))
            .unwrap();
        assert_eq!(tail().catalog["entries"][0]["preview"], "new");
        let mut state = json!(flint_kernel::SessionMeta::default());
        state["last_model_usage"] = json!({"leaf_id":leaf,"turn_id":"t99","input_tokens":51,
            "output_tokens":2,"timestamp_ms":u64::MAX,"context_window":200});
        fs::write(kernel.join(".state/meta.json"), state.to_string()).unwrap();
        assert_eq!(
            tail().metadata.current_context_usage.unwrap()["inputTokens"],
            51
        );
        fs::remove_file(kernel.join(".state/meta.json")).unwrap();
        assert_eq!(
            tail().metadata.current_context_usage.unwrap()["inputTokens"],
            20
        );
        fs::write(
            dir.join("session-revert.json"),
            json!({"phase":"staged","boundaryTurn":99}).to_string(),
        )
        .unwrap();
        let reverted = tail();
        assert_eq!(reverted.compaction_count, 0);
        assert_eq!(reverted.turns.last().unwrap().turn_index, 98);
        fs::remove_file(dir.join("session-revert.json")).unwrap();
        append(&mut tree, 102, "manual");
        assert_eq!(tail().compaction_count, 3);
        fs::write(
            files.join("turn-9999.json"),
            sample_turn(sid, "fixed", 111, "repaired", "").to_string(),
        )
        .unwrap();
        assert_eq!(tail().turns.last().unwrap().turn_id, "fixed");
        fs::remove_file(files.join("turn-9999.json")).unwrap();
        assert_eq!(tail().turns.last().unwrap().turn_id, "t102");
        // Rewind the DAG while the renderer still has a manual card from the
        // abandoned leaf on disk. Both cold and warm ranges must omit it.
        let mut orphan = sample_turn(sid, "t102", 102, "/compact", "");
        orphan["kind"] = json!("manual_compaction");
        let orphan_file = files.join("turn-0102.json");
        fs::write(&orphan_file, orphan.to_string()).unwrap();
        tree.switch_branch(&leaf, None).unwrap();
        for _ in 0..2 {
            let restored = tail();
            assert_eq!(restored.compaction_count, 2);
            assert_eq!(restored.turns.last().unwrap().turn_id, "t101");
        }
        fs::remove_file(orphan_file).unwrap();
        fs::remove_file(transcript).unwrap();
        let no_kernel = tail();
        assert_eq!(no_kernel.compaction_count, 0);
        assert_eq!(no_kernel.catalog["totalTurnCount"], 100);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn indexed_tail_retries_optional_state_after_io_errors() {
        use serde_json::json;
        let root = fresh_temp_root("view-transient-io");
        let sid = "transient";
        let session = root.join(sid);
        let kernel = root.join("kernel");
        fs::create_dir_all(session.join("turns")).unwrap();
        fs::create_dir_all(kernel.join(".state")).unwrap();
        fs::write(
            session.join("metadata.json"),
            json!({"sessionId":sid}).to_string(),
        )
        .unwrap();
        fs::write(
            session.join("turns/turn-0000.json"),
            sample_turn(sid, "t0", 0, "hello", "world").to_string(),
        )
        .unwrap();
        let mut tree = flint_kernel::SessionTree::open_or_create(
            kernel.join("session.jsonl"),
            "/repo",
            "standard",
        )
        .unwrap();
        let leaf = tree
            .append(
                Some("t0".into()),
                flint_kernel::SessionEntryKind::ModeSwitch {
                    from_preset: "standard".into(),
                    to_preset: "code".into(),
                },
            )
            .unwrap();
        let revert = json!({"phase":"staged","boundaryTurn":0});
        let mut usage = json!(flint_kernel::SessionMeta::default());
        usage["last_model_usage"] = json!({"leaf_id":leaf,"turn_id":"t0","input_tokens":7,
            "output_tokens":2,"timestamp_ms":20,"context_window":100});

        for (path, content, has_revert) in [
            (session.join("session-revert.json"), revert, true),
            (kernel.join(".state/meta.json"), usage, false),
        ] {
            let cache = StdMutex::new(ViewCache::new(2));
            let load = || {
                load_view_window(&cache, &root, sid, Some(&kernel), &ViewRange::Tail(1), None)
                    .unwrap()
                    .unwrap()
            };
            // The path exists but reading its bytes fails. Keep best-effort
            // history available without retaining an incomplete projection.
            #[cfg(windows)]
            let held = {
                use std::os::windows::fs::OpenOptionsExt;
                fs::write(&path, content.to_string()).unwrap();
                fs::OpenOptions::new()
                    .read(true)
                    .share_mode(0)
                    .open(&path)
                    .unwrap()
            };
            #[cfg(not(windows))]
            fs::create_dir(&path).unwrap();
            assert_eq!(load().turns[0].turn_id, "t0");
            assert!(cache.lock().unwrap().is_empty());
            #[cfg(windows)]
            drop(held); // existing file now readable with identical mtime + len
            #[cfg(not(windows))]
            {
                fs::remove_dir(&path).unwrap();
                fs::write(&path, content.to_string()).unwrap();
            }
            let recovered = load();
            if has_revert {
                assert!(recovered.turns.is_empty());
            } else {
                assert_eq!(
                    recovered.metadata.current_context_usage.unwrap()["inputTokens"],
                    7
                );
            }
            assert!(!cache.lock().unwrap().is_empty());
            fs::remove_file(&path).unwrap();
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn bucket_snapshots_cannot_pin_evicted_metadata_and_cold_reads_are_lossless() {
        let root = fresh_temp_root("bucket-residency");
        let bucket = root.join("first");
        let session_dir = bucket.join("session-a");
        fs::create_dir_all(&session_dir).unwrap();
        let path = session_dir.join("metadata.json");
        fs::write(&path, serde_json::json!({
            "sessionId": "session-a", "sessionName": "saved", "agentType": "Standard",
            "createdAt": 1, "lastActiveAt": 2, "workspaceId": "ws", "modelName": "m"
        }).to_string()).unwrap();
        assert_eq!(read_all_session_metadata(&bucket).unwrap().len(), 1);
        let mut buckets = BucketCache::new(2);
        let body = Arc::new(read_session_metadata(&bucket, "session-a").unwrap().unwrap());
        buckets.insert(bucket.clone(), CachedBucketEntry {
            cached_at: Instant::now(), dir_modified: None, index_modified: None, index_len: 0,
            sessions: vec![Arc::downgrade(&body)],
        });
        assert_eq!(cached_bucket_rows(&mut buckets, &bucket, None, None, 0).unwrap().len(), 1);
        drop(body);
        assert!(cached_bucket_rows(&mut buckets, &bucket, None, None, 0).is_none());
        SESSION_METADATA_CACHE.lock().unwrap().remove(&path);
        assert_eq!(read_all_session_metadata(&bucket).unwrap()[0].session_name, "saved");
        buckets.get_mut(&bucket).unwrap().cached_at = Instant::now() - SESSION_BUCKET_CACHE_TTL;
        cached_bucket_rows(&mut buckets, Path::new("other"), None, None, 0);
        assert!(buckets.is_empty());
        let mut small = MetadataCache::new(2);
        let meta = read_session_metadata_file(&bucket, "session-a").unwrap().unwrap();
        for (key, len) in [("a", 1), ("b", 1), ("c", 1), ("c", MAX_CACHEABLE_METADATA_BYTES + 1)] {
            cache_metadata(&mut small, key.into(), CachedMetadataEntry {
                modified: None, len, metadata: Arc::clone(&meta),
            });
        }
        assert_eq!(small.len(), 1);
        assert!(small.contains_key(Path::new("b")));
        let _ = fs::remove_dir_all(root);
    }

    fn sample_turn(session_id: &str, turn_id: &str, index: usize, user_text: &str, reply: &str) -> Value {
        serde_json::json!({
            "turnId": turn_id,
            "turnIndex": index,
            "sessionId": session_id,
            "timestamp": 1_700_000_000_000u64 + (index as u64) * 1_000,
            "kind": "user_dialog",
            "agentType": "Standard",
            "userMessage": {
                "id": format!("msg-{index}"),
                "content": user_text,
                "timestamp": 1_700_000_000_000u64 + (index as u64) * 1_000
            },
            "modelRounds": [
                {
                    "id": format!("round-{index}"),
                    "turnId": turn_id,
                    "roundIndex": 0,
                    "timestamp": 1_700_000_000_500u64 + (index as u64) * 1_000,
                    "textItems": [
                        {
                            "id": format!("txt-{index}"),
                            "content": reply,
                            "isStreaming": false,
                            "timestamp": 1_700_000_000_500u64 + (index as u64) * 1_000
                        }
                    ],
                    "toolItems": [
                        {
                            "id": format!("tool-{index}"),
                            "toolName": "read_file",
                            "toolCall": { "id": format!("tc-{index}"), "input": { "path": "README.md" } },
                            "toolResult": { "result": "ok", "success": true },
                            "startTime": 1_700_000_000_200u64,
                            "endTime": 1_700_000_000_400u64,
                            "durationMs": 200
                        }
                    ],
                    "thinkingItems": [],
                    "startTime": 1_700_000_000_100u64,
                    "endTime": 1_700_000_000_600u64,
                    "durationMs": 500,
                    "effectiveModelName": "claude-sonnet",
                    "status": "completed"
                }
            ],
            "startTime": 1_700_000_000_000u64 + (index as u64) * 1_000,
            "endTime": 1_700_000_000_900u64 + (index as u64) * 1_000,
            "durationMs": 900,
            "tokenUsage": {
                "inputTokens": 100,
                "outputTokens": 50,
                "cachedTokens": 25,
                "totalTokens": 150,
                "timestamp": 1_700_000_000_900u64 + (index as u64) * 1_000
            },
            "status": "completed"
        })
    }

    #[tokio::test]
    async fn cold_history_repair_persists_without_rewriting_legacy_content_or_a_live_owner() {
        use openbitfun_core::service::session::SessionWriteLock;
        use serde_json::json;
        let root = fresh_temp_root("cold-orphan");
        let sid = "cold-history";
        let bucket = root.join("workspaces").join("default");
        let dir = session_turns_dir(&bucket, sid);
        fs::create_dir_all(&dir).unwrap();
        // Legacy underscore filename, snake-case fields, structured user content
        // and extension data must all survive an automatic maintenance write.
        let path = dir.join("turn_0014.json");
        let statuses = [
            "running",
            "pending",
            "streaming",
            "preparing",
            "confirmed",
            "analyzing",
            "completed",
            "error",
        ];
        let tools: Vec<_> = statuses.iter().map(|s| json!({
            "tool_name":"ExecCommand", "status":s, "tool_result":
                if *s == "completed" { json!({"success":true, "result":{"answer":42}}) } else {Value::Null}
        })).collect();
        let doc = json!({
            "schema_version":1,"turn_index":14,"turn_id":"old","session_id":sid,"status":"in_progress",
            "user_message":{"content":[{"type":"text","text":"keep me"}]},
            "model_rounds":[{"status":"streaming","tool_items":tools, "text_items":[{"is_streaming":true}]}],
            "extension":{"untouched":[1,2,3]}
        });
        fs::write(&path, doc.to_string()).unwrap();
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(UNIX_EPOCH + Duration::from_secs(1_700_000_000))
            .unwrap();
        fs::write(
            session_metadata_path(&bucket, sid),
            json!({
                "sessionId":sid,"turnCount":1,"lastActiveAt":42,
                "lastTurn":{"turnId":"old","turnIndex":14,"status":"inprogress", "extension":{"keep":true}}
            })
            .to_string(),
        )
        .unwrap();
        let store = SessionStore::new(root.clone());
        let owner = SessionWriteLock::try_acquire(&bucket, sid).unwrap();
        let load = || store.load_indexed_window(SessionScope::default(), sid, ViewRange::Tail(1));
        assert_eq!(
            load().await.unwrap().unwrap().turns[0].status,
            TurnStatus::InProgress
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), doc.to_string());
        drop(owner);

        let view = load().await.unwrap().unwrap();
        assert_eq!(view.turns[0].status, TurnStatus::Cancelled);
        assert_eq!(
            view.metadata.last_turn.unwrap().status,
            TurnStatus::Cancelled
        );
        let bytes = fs::read(&path).unwrap();
        let persisted: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(persisted["status"], "cancelled");
        assert_eq!(persisted["user_message"], doc["user_message"]);
        assert_eq!(persisted["extension"], doc["extension"]);
        assert_eq!(persisted["schema_version"], 1);
        assert!(!session_turn_path(&bucket, sid, 14).exists());
        let round = &persisted["model_rounds"][0];
        assert_eq!(round["status"], "cancelled");
        assert_eq!(round["text_items"][0]["is_streaming"], false);
        let items = round["tool_items"].as_array().unwrap();
        let first_settled = statuses.iter().position(|s| *s == "completed").unwrap();
        for item in &items[..first_settled] {
            assert_eq!(item["status"], "cancelled");
            assert_eq!(item["tool_result"], Value::Null);
        }
        assert_eq!(items[first_settled..], tools[first_settled..]);
        let raw_meta: Value =
            serde_json::from_slice(&fs::read(session_metadata_path(&bucket, sid)).unwrap())
                .unwrap();
        assert_eq!(raw_meta["lastTurn"]["extension"], json!({"keep":true}));
        let meta = read_session_metadata(&bucket, sid).unwrap().unwrap();
        assert_eq!(meta.last_active_at, 42);
        assert_eq!(meta.last_turn.unwrap().status, TurnStatus::Cancelled);
        assert_eq!(
            read_index_sessions(&bucket)[0]
                .last_turn
                .as_ref()
                .unwrap()
                .status,
            TurnStatus::Cancelled
        );
        // Simulate restart between the atomic turn rename and the separate
        // catalog write. Even with an already settled turn, the head must retry.
        let mut lagging = raw_meta.clone();
        lagging["lastTurn"]["status"] = "inprogress".into();
        fs::write(session_metadata_path(&bucket, sid), lagging.to_string()).unwrap();
        let reopened = SessionStore::new(root.clone());
        let restored = reopened
            .restore_session_with_turns(SessionScope::default(), sid)
            .await
            .unwrap();
        assert_eq!(restored.turns[0].status, TurnStatus::Cancelled);
        assert_eq!(
            read_session_metadata(&bucket, sid)
                .unwrap()
                .unwrap()
                .last_turn
                .unwrap()
                .status,
            TurnStatus::Cancelled
        );
        let stale: DialogTurnData = serde_json::from_value(doc).unwrap();
        reopened
            .save_session_turn(SessionScope::default(), stale, &DaemonEventBus::new(8))
            .await
            .unwrap();
        assert!(!session_turn_path(&bucket, sid, 14).exists());
        assert_eq!(fs::read(path).unwrap(), bytes);
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn legacy_acp_pending_receipt_and_unindexed_head_remain_with_the_recovery_owner() {
        let root = fresh_temp_root("acp-history-owner");
        let sid = "legacy-acp-history";
        let bucket = root.join("workspaces/default");
        fs::create_dir_all(session_turns_dir(&bucket, sid)).unwrap();
        let meta = serde_json::json!({"sessionId":sid,"customMetadata":{
            "provider":"acp","acpPendingTurn":{"turnId":"pending"}
        }});
        fs::write(session_metadata_path(&bucket, sid), meta.to_string()).unwrap();
        let mut paths = Vec::new();
        for (index, tid) in ["orphan", "pending", "last"].iter().enumerate() {
            let mut doc = sample_turn(sid, tid, index, "user", "");
            doc["status"] = "inprogress".into();
            doc.as_object_mut().unwrap().remove("agentType");
            let path = session_turn_path(&bucket, sid, index);
            let bytes = serde_json::to_vec(&doc).unwrap();
            fs::write(&path, &bytes).unwrap();
            fs::File::options()
                .write(true)
                .open(&path)
                .unwrap()
                .set_modified(UNIX_EPOCH + Duration::from_secs(1_700_000_000))
                .unwrap();
            paths.push((path, bytes));
        }
        let store = SessionStore::new(root.clone());
        let turns = store
            .load_session_turns(SessionScope::default(), sid, None)
            .await
            .unwrap();
        assert_eq!(turns[0].status, TurnStatus::Cancelled);
        for (i, (path, bytes)) in paths.iter().enumerate().skip(1) {
            assert_eq!(turns[i].status, TurnStatus::InProgress);
            assert_eq!(&fs::read(path).unwrap(), bytes);
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn history_from_another_live_daemon_is_not_an_orphan_and_retries_after_exit() {
        let root = fresh_temp_root("writer-lease");
        let owner = SessionStore::new(root.clone());
        let sid = "two-hosts";
        let mut doc = sample_turn(sid, "busy", 0, "keep working", "");
        doc["status"] = "inprogress".into();
        let events = DaemonEventBus::new(16);
        owner
            .save_session_turn(
                SessionScope::default(),
                serde_json::from_value(doc.clone()).unwrap(),
                &events,
            )
            .await
            .unwrap();
        let path = session_turn_path(&owner.bucket_dir("default"), sid, 0);
        let original = fs::read(&path).unwrap();
        let observer = SessionStore::new(root.clone());
        let load = || observer.load_session_turns(SessionScope::default(), sid, Some(1));
        assert_eq!(load().await.unwrap()[0].status, TurnStatus::InProgress);
        assert_eq!(fs::read(&path).unwrap(), original);
        drop(owner);
        assert_eq!(load().await.unwrap()[0].status, TurnStatus::Cancelled);
        let repaired = fs::read(&path).unwrap();
        observer
            .save_session_turn(
                SessionScope::default(),
                serde_json::from_value(doc).unwrap(),
                &events,
            )
            .await
            .unwrap();
        assert_eq!(
            fs::read(&path).unwrap(),
            repaired,
            "no resurrection by a delayed head save"
        );
        drop(observer);
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn persisted_tool_items_use_single_cmd_and_receipt_duration() {
        use serde_json::json;
        let root = fresh_temp_root("tool-item-mapping");
        let store = SessionStore::new(root.clone());
        let sid = "tool-mapping";
        let mut turn = sample_turn(sid, "t", 0, "user", "reply");
        turn["modelRounds"][0]["toolItems"] = json!([
            {"toolName":"ExecCommand", "toolCall":{"input":{"cmd":"ls","command":"pwd","tty":true}},
             "durationMs":99, "toolResult":{"success":true,"durationMs":0}},
            {"toolName":"ExecCommand", "toolCall":{"input":{"command":"ls"}},
             "toolResult":{"success":false,"duration_ms":42}},
            {"toolName":"GetToolSpec", "toolCall":{"input":{"names":["A","B"]}},
             "toolResult":{"success":true,"durationMs":7}},
            {"toolName":"Bash", "toolCall":{"input":{"command":"id"}}, "durationMs":12}
        ]);
        store.save_session_turn(
            SessionScope::default(),
            serde_json::from_value(turn).unwrap(),
            &DaemonEventBus::new(16),
        ).await.unwrap();
        let path = session_turn_path(&store.bucket_dir("default"), sid, 0);
        let disk: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        let items = &disk["modelRounds"][0]["toolItems"];
        assert_eq!(items[0]["toolCall"]["input"], json!({"cmd":"pwd","tty":true}));
        assert_eq!(items[1]["toolCall"]["input"], json!({"cmd":"ls"}));
        assert_eq!(items[2]["toolCall"]["input"], json!({"names":["A","B"]}));
        for (i, ms) in [0, 42, 7].into_iter().enumerate() {
            assert_eq!(items[i]["durationMs"], ms);
            assert_eq!(items[i]["toolResult"]["durationMs"], ms);
        }
        assert_eq!(items[3]["toolCall"]["input"], json!({"command":"id"}));
        assert_eq!(items[3]["durationMs"], 12);
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn persisted_tool_results_bound_entire_envelope_and_aggregate_without_touching_small_results(
    ) {
        use serde_json::json;
        let root = fresh_temp_root("tool-receipt-budget");
        let store = SessionStore::new(root.clone());
        let events = DaemonEventBus::new(16);
        let sid = "result-budget";
        let big = format!("HEAD{}TAIL", "中🦀\"\n".repeat(140_000));
        let normal =
            json!({"success":true,"result":{"output":"normal"},"durationMs":7,"extension":[1,2]});
        let large = json!({"success":false,"result":{"output":big}, "resultForAssistant":big,
            "durationMs":11,"error":"diagnostic"});
        let structural = json!({"success":true,"result":(0..90_000).collect::<Vec<_>>(),
            "unexpected":big, "resultForAssistant":big});
        let mut receipts = vec![normal.clone(), large.clone(), structural.clone()];
        // Individually ordinary receipts, enough to exceed 10 MiB in aggregate.
        receipts.extend(
            (0..100).map(
                |_| json!({"success":true, "result":format!("HEAD{}TAIL","x".repeat(110_000))}),
            ),
        );
        let tools: Vec<_> = receipts
            .iter()
            .map(|r| json!({"toolName":"ExecCommand","toolResult":r}))
            .collect();
        let mut turn = sample_turn(sid, "t", 0, "user", "reply");
        turn["modelRounds"][0]["toolItems"] = json!(tools);
        store
            .save_session_turn(
                SessionScope::default(),
                serde_json::from_value(turn).unwrap(),
                &events,
            )
            .await
            .unwrap();
        let path = session_turn_path(&store.bucket_dir("default"), sid, 0);
        let bytes = fs::read(&path).unwrap();
        assert!(
            bytes.len() < 2 * 1024 * 1024 + 64 * 1024,
            "turn is {} bytes",
            bytes.len()
        );
        let disk: Value = serde_json::from_slice(&bytes).unwrap();
        let tools = disk["modelRounds"][0]["toolItems"].as_array().unwrap();
        assert_eq!(tools[0]["toolResult"], normal);
        for (t, original) in tools[1..].iter().zip(&receipts[1..]) {
            let r = &t["toolResult"];
            assert_eq!(r["persistedTruncated"], true);
            assert_eq!(
                r["originalBytes"],
                serde_json::to_vec(original).unwrap().len()
            );
            assert!(serde_json::to_vec(r).unwrap().len() <= 128 * 1024);
        }
        let output = tools[1]["toolResult"]["result"]["output"].as_str().unwrap();
        assert!(output.starts_with("HEAD") && output.ends_with("TAIL"));
        assert_eq!(tools[1]["toolResult"]["success"], false);
        assert_eq!(tools[1]["toolResult"]["error"], "diagnostic");
        let fallback = tools[2]["toolResult"]["result"].as_str().unwrap();
        assert!(fallback.starts_with("[0,1,2") && fallback.ends_with("89999]"));
        let reread = store
            .load_session_turns(SessionScope::default(), sid, None)
            .await
            .unwrap();
        assert_eq!(
            reread[0].model_rounds[0].tool_items[1]
                .tool_result
                .as_ref()
                .unwrap()
                .result["output"],
            output
        );
        eprintln!(
            "oversized receipt: {} bytes; persisted turn ({} receipts): {} bytes",
            serde_json::to_vec(&large).unwrap().len(),
            tools.len(),
            bytes.len()
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn persisted_budget_preserves_normal_receipts_after_actual_oversize_previews_fit() {
        let normal = serde_json::json!({"success":true,"result":"n".repeat(100 * 1024)});
        let huge = serde_json::json!({"success":true,"result":"ok",
            "extension":format!("HEAD{}TAIL", "x".repeat(192 * 1024))});
        let mut items = vec![serde_json::json!({"toolResult":huge}); 24];
        items.push(serde_json::json!({"toolResult":normal}));
        let mut turn = sample_turn("s", "t", 0, "", "");
        turn["modelRounds"][0]["toolItems"] = items.into();
        let mut turn: DialogTurnData = serde_json::from_value(turn).unwrap();
        tool_results::bound_persisted_results(&mut turn);
        let rows = &turn.model_rounds[0].tool_items;
        assert_eq!(serde_json::to_value(&rows[24].tool_result).unwrap(), normal);
        for row in &rows[..24] {
            let receipt = row.tool_result.as_ref().unwrap();
            assert_eq!(receipt.result, "ok");
            assert_eq!(
                receipt.extra["originalBytes"],
                serde_json::to_vec(&huge).unwrap().len()
            );
            let preview = receipt.extra["extension"].as_str().unwrap();
            assert!(preview.starts_with("HEAD") && preview.ends_with("TAIL"));
        }
    }

    #[test]
    fn catalog_titles_use_readable_user_blocks_and_require_image_evidence() {
        let title = |content: Value, metadata: Value| {
            let mut raw = sample_turn("sid", "t", 0, "", "Assistant text isn't the title");
            raw["userMessage"]["content"] = content.clone();
            raw["userMessage"]["metadata"] = metadata;
            let turn: DialogTurnData = serde_json::from_value(raw).unwrap();
            if !content.is_string() && !content.is_null() {
                assert_eq!(turn.user_message.extra["contentBlocks"], content);
            }
            let loaded: DialogTurnData =
                serde_json::from_value(serde_json::to_value(turn).unwrap()).unwrap();
            derive_title_from_turn(&loaded)
        };
        let image =
            serde_json::json!({"type":"input_image","image_url":"data:image/png;base64,AA=="});
        for text in [
            serde_json::json!("Check scrolling\nPlease keep the existing tests"),
            serde_json::json!([image.clone(), {"type":"text", "text":"Check scrolling"}]),
            serde_json::json!({"role":"user", "content":[{"type":"input_text","text":"Check scrolling"}]}),
        ] {
            assert_eq!(title(text, Value::Null), "Check scrolling");
        }
        assert_eq!(
            title(
                serde_json::json!([image, {"type":"text","text":" "}]),
                Value::Null
            ),
            "[Image]"
        );
        assert_eq!(title(Value::Null, Value::Null), "New Session");
        assert_eq!(
            title(
                serde_json::json!(""),
                serde_json::json!({"original_text":"Describe this", "images":[{"image_path":"/capture.png"}]})
            ),
            "Describe this"
        );
        assert_eq!(
            title(
                serde_json::json!(""),
                serde_json::json!({"images":[{"image_path":"/capture.png"}]})
            ),
            "[Image]"
        );
        assert_eq!(
            title(
                serde_json::json!([{"type":"tool_result", "content":"private output"}]),
                serde_json::json!({"images":[{"image_path":"/capture.png"}]})
            ),
            "New Session"
        );
        assert_eq!(
            title(serde_json::json!([{"type":"image"}]), Value::Null),
            "New Session"
        );
        assert_eq!(
            title(serde_json::json!(" "), serde_json::json!({"images":[{}]})),
            "New Session"
        );
    }

    #[tokio::test]
    async fn upgrade_recovers_proven_automatic_image_titles_without_rewriting_history() {
        let root = fresh_temp_root("legacy-generated-titles");
        let store = SessionStore::new(root.clone());
        let scope = SessionScope {
            workspace_id: Some("assistant".into()),
            ..Default::default()
        };
        let bucket = store
            .resolve_sessions_dir_async(&scope, true)
            .await
            .unwrap()
            .dir;
        let automatic = serde_json::json!({"titleSource":"generated"});
        let text = serde_json::json!([{"type":"input_text","text":"Inspect scrolling"}]);
        let image =
            serde_json::json!([{"type":"input_image","image_url":"data:image/png;base64,AA=="}]);
        let mut rows = Vec::new();
        for (id, provenance, opening) in [
            ("auto", automatic.clone(), text.clone()),
            (
                "edited",
                serde_json::json!({"titleSource":"generated","titleUserEdited":true}),
                text.clone(),
            ),
            ("unknown", Value::Null, text.clone()),
            ("image", automatic, image),
        ] {
            let meta = serde_json::json!({
                "sessionId":id, "sessionName":"[Image]", "turnCount":1, "customMetadata":provenance,
            });
            let mut turn = sample_turn(id, "first", 0, "", "Assistant reply");
            turn["userMessage"]["content"] = opening;
            atomic_write_json(&session_metadata_path(&bucket, id), &meta).unwrap();
            let path = session_turn_path(&bucket, id, 0);
            let path = if id == "auto" {
                path.with_file_name("turn_0.json")
            } else {
                path
            };
            atomic_write_json(&path, &turn).unwrap();
            rows.push(meta);
        }
        atomic_write_json(
            &session_turn_path(&bucket, "image", 1),
            &sample_turn("image", "followup", 1, "Thanks", "OK"),
        )
        .unwrap();
        // The cold list may use an old fresh index without deserializing the metadata files.
        atomic_write_json(
            &bucket.join("index.json"),
            &serde_json::json!({"sessions":rows}),
        )
        .unwrap();
        let disk_path = session_metadata_path(&bucket, "auto");
        let original = fs::read(&disk_path).unwrap();
        let page = store
            .list_persisted_sessions_page(
                scope.clone(),
                PageOptions {
                    session_ids: None,
                    cursor: None,
                    limit: 10,
                    query: None,
                    refresh_external_discovery: false,
                },
                |_| None,
            )
            .await
            .unwrap();
        assert_eq!(page.total_top_level_count, 4);
        for (id, expected) in [
            ("auto", "Inspect scrolling"),
            ("edited", "[Image]"),
            ("unknown", "[Image]"),
            ("image", "[Image]"),
        ] {
            assert_eq!(
                page.sessions
                    .iter()
                    .find(|s| s.session_id == id)
                    .unwrap()
                    .session_name,
                expected
            );
            assert_eq!(
                store
                    .load_session_metadata(scope.clone(), id)
                    .await
                    .unwrap()
                    .unwrap()
                    .session_name,
                expected
            );
        }
        let hits = store
            .search_referenceable_sessions(Some("Inspect scrolling".into()), 10)
            .await
            .unwrap();
        assert_eq!(
            hits.iter()
                .map(|hit| hit.session_id.as_str())
                .collect::<Vec<_>>(),
            ["auto"]
        );
        // A read does not write a new historical title, nor pin a rolled-back prompt in a row cache.
        atomic_write_json(
            &bucket.join("auto/session-revert.json"),
            &serde_json::json!({"phase":"staged","boundaryTurn":0}),
        )
        .unwrap();
        assert_eq!(
            store
                .load_session_metadata(scope, "auto")
                .await
                .unwrap()
                .unwrap()
                .session_name,
            "[Image]"
        );
        assert_eq!(
            read_session_metadata(&bucket, "auto")
                .unwrap()
                .unwrap()
                .session_name,
            "[Image]"
        );
        assert_eq!(fs::read(disk_path).unwrap(), original);
        assert!(read_index_sessions(&bucket)
            .iter()
            .all(|row| row.session_name == "[Image]"));
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn bulk_archive_only_includes_published_zero_turn_sessions() {
        let root = fresh_temp_root("catalog-archive-edited");
        let store = SessionStore::new(root.clone());
        let scope = SessionScope {
            workspace_id: Some("assistant".into()),
            ..Default::default()
        };
        let bucket = store
            .resolve_sessions_dir_async(&scope, true)
            .await
            .unwrap()
            .dir;
        for (id, edits) in [
            (
                "untouched",
                serde_json::json!({"todos": [], "tags": [], "executionTarget": {"kind": "local"}}),
            ),
            (
                "worktree",
                serde_json::json!({"executionTarget": {"kind":"managedWorktree", "worktreeId":"wt"}}),
            ),
            ("tagged", serde_json::json!({"tags": ["bookmark"]})),
            (
                "checklist",
                serde_json::json!({"todos": [{"title": "Follow up"}]}),
            ),
            (
                "renamed",
                serde_json::json!({"customMetadata": {"titleUserEdited": true}}),
            ),
        ] {
            let mut meta =
                serde_json::json!({"sessionId":id, "sessionName":"New Session", "turnCount":0});
            meta.as_object_mut()
                .unwrap()
                .extend(edits.as_object().unwrap().clone());
            atomic_write_json(&session_metadata_path(&bucket, id), &meta).unwrap();
        }
        let listed = store.list_persisted_sessions(scope.clone()).await.unwrap();
        assert_eq!(listed.len(), 4);
        assert!(listed.iter().any(|m| m.session_id == "worktree"));
        assert_eq!(store.archive_all_sessions(scope.clone()).await.unwrap(), 4);
        let archived = store.list_archived_sessions(scope.clone()).await.unwrap();
        assert_eq!(archived.len(), 4);
        assert!(archived.iter().all(|m| m.session_id != "untouched"));
        assert_eq!(
            store
                .load_session_metadata(scope, "untouched")
                .await
                .unwrap()
                .unwrap()
                .status,
            SessionStatus::Active
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn catalog_keeps_history_when_an_old_zero_counter_disagrees_with_stored_turns() {
        let bucket = fresh_temp_root("catalog-old-counter");
        let id = "stored-history";
        let meta = serde_json::json!({"sessionId":id, "sessionName":"New Session", "turnCount":0});
        atomic_write_json(&session_metadata_path(&bucket, id), &meta).unwrap();
        atomic_write_json(
            &session_turn_path(&bucket, id, 0),
            &sample_turn(id, "first", 0, "Real prompt", "OK"),
        )
        .unwrap();
        // Even a fresh index with stale counters must not hide the conversation.
        atomic_write_json(
            &bucket.join("index.json"),
            &serde_json::json!({"sessions":[meta]}),
        )
        .unwrap();
        let rows = read_all_session_metadata(&bucket).unwrap();
        assert_eq!(navigation_top_level_count(&rows), 1);
        assert_eq!(rows[0].turn_count, 1);
        fs::remove_dir_all(bucket).unwrap();
    }

    #[tokio::test]
    async fn catalog_isolates_legacy_children_drafts_indexes_and_first_publication() {
        let root = fresh_temp_root("catalog-visibility");
        let store = SessionStore::new(root.clone());
        let scope = SessionScope {
            workspace_id: Some("assistant".into()),
            ..Default::default()
        };
        let events = DaemonEventBus::new(32);
        let mut rx = events.subscribe();
        let bucket = store
            .resolve_sessions_dir_async(&scope, true)
            .await
            .unwrap()
            .dir;
        let legacy_id = "sub_custom_reviewer_a1b2c3d4";
        let mut old_rows = Vec::new();
        for (id, name, turns) in [
            (legacy_id, "[Image]", 1),
            ("real-image", "[Image]", 1),
            ("sub_notes_not_a_nonce", "User notes", 0),
            ("flint-delegation-existing", "Task", 0),
            ("empty-0", "New Session", 0),
            ("empty-1", "新会话", 0),
            ("empty-2", "New Session", 0),
            ("empty-3", "New Session", 0),
        ] {
            let raw = serde_json::json!({
                "sessionId":id, "sessionName":name, "sessionKind":"standard",
                "turnCount":turns, "lastActiveAt":100 + old_rows.len(),
            });
            fs::create_dir_all(bucket.join(id)).unwrap();
            atomic_write_json(&session_metadata_path(&bucket, id), &raw).unwrap();
            old_rows.push(raw);
        }
        // A fresh index and scalar from the previous executable must not
        // resurrect old rows, even if the *first* request is a compact read.
        atomic_write_json(
            &bucket.join("index.json"),
            &serde_json::json!({"sessions":old_rows}),
        )
        .unwrap();
        let old_path = root
            .join("navigation-counts")
            .join(format!("{}.json", fnv1a_64_hex(&bucket.to_string_lossy())));
        atomic_write_json(
            &old_path,
            &serde_json::json!({"bucket":bucket,
            "revision": NavigationRevision::read(&bucket).unwrap(), "top_level":8}),
        )
        .unwrap();
        let page = |ids, cursor| {
            store.list_persisted_sessions_page(
                scope.clone(),
                PageOptions {
                    session_ids: ids,
                    cursor,
                    limit: 1,
                    query: None,
                    refresh_external_discovery: false,
                },
                |_| None,
            )
        };
        assert_eq!(
            page(Some(vec![]), None)
                .await
                .unwrap()
                .total_top_level_count,
            3
        );
        let mut seen = Vec::new();
        let mut cursor = None;
        loop {
            let result = page(None, cursor).await.unwrap();
            assert_eq!(result.total_top_level_count, 3);
            seen.extend(result.sessions.into_iter().map(|m| m.session_id));
            if !result.has_more {
                break;
            }
            cursor = result.next_cursor;
        }
        assert_eq!(
            seen,
            [
                "flint-delegation-existing",
                "sub_notes_not_a_nonce",
                "real-image"
            ]
        );
        assert_eq!(
            store
                .list_persisted_sessions(scope.clone())
                .await
                .unwrap()
                .len(),
            3
        );
        assert_eq!(
            store
                .load_session_metadata(scope.clone(), legacy_id)
                .await
                .unwrap()
                .unwrap()
                .session_kind,
            SessionKind::Subagent
        );

        let create = |id: &str| {
            let (_, input) =
                parse_create_session_input(&serde_json::json!({"sessionId": id})).unwrap();
            store.create_session(scope.clone(), input, &events)
        };
        for id in ["new-0", "new-1", "new-2", "new-3", "new-3"] {
            create(id).await.unwrap();
        }
        assert!(
            rx.try_recv().is_err(),
            "no top-level creation event before publication"
        );
        assert_eq!(read_index_sessions(&bucket).len(), 3);
        let sid = "flint-subagent-cafebabecafebabecafebabecafebabe";
        let mut child = sample_turn(sid, "child-turn", 0, "Review the tests", "Done");
        child["userMessage"]["metadata"] = serde_json::json!({
            "sessionRelationship": { "kind":"subagent", "parentSessionId":"real-image", "parentToolCallId":"call-1" }
        });
        store
            .save_session_turn(
                scope.clone(),
                serde_json::from_value(child).unwrap(),
                &events,
            )
            .await
            .unwrap();
        assert!(rx.try_recv().is_err());
        let disk: Value =
            serde_json::from_slice(&fs::read(session_metadata_path(&bucket, sid)).unwrap())
                .unwrap();
        assert_eq!(disk["sessionKind"], "subagent");
        assert_eq!(disk["relationship"]["parentSessionId"], "real-image");
        let stale_ui =
            serde_json::from_value(serde_json::json!({"sessionId":sid, "sessionKind":"standard"}))
                .unwrap();
        store
            .save_session_metadata(scope.clone(), stale_ui, None, &events)
            .await
            .unwrap();
        let child = store
            .load_session_metadata(scope.clone(), sid)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(child.session_kind, SessionKind::Subagent);
        assert_eq!(child.parent_session_id().as_deref(), Some("real-image"));
        assert_eq!(page(None, None).await.unwrap().total_top_level_count, 3);
        // Old contextual-title clients can also race the initial create/save.
        assert_eq!(
            store
                .update_session_title_with_source(scope.clone(), "not-created", "[Image]", false)
                .await
                .unwrap(),
            "New Session"
        );
        assert_eq!(
            store
                .update_session_title_with_source(scope.clone(), "new-3", "[Image]", false)
                .await
                .unwrap(),
            "New Session"
        );
        let mut turn = sample_turn("new-2", "first", 0, "", "OK");
        turn["userMessage"]["content"] =
            serde_json::json!([{"type":"input_text","text":"A real message"}]);
        for _ in 0..2 {
            store
                .save_session_turn(
                    scope.clone(),
                    serde_json::from_value(turn.clone()).unwrap(),
                    &events,
                )
                .await
                .unwrap();
        }
        assert_eq!(rx.try_recv().unwrap().payload["sessionId"], "new-2");
        assert!(rx.try_recv().is_err());
        assert_eq!(read_index_sessions(&bucket).len(), 4);
        assert_eq!(
            page(Some(vec![]), None)
                .await
                .unwrap()
                .total_top_level_count,
            4
        );
        assert_eq!(
            store
                .update_session_title_with_source(scope.clone(), "new-2", "[Image]", false)
                .await
                .unwrap(),
            "A real message"
        );
        assert_eq!(
            store
                .update_session_title_with_source(scope.clone(), "new-2", "[Image]", true)
                .await
                .unwrap(),
            "[Image]"
        );
        assert_eq!(
            store
                .update_session_title_with_source(scope, "new-2", "auto", false)
                .await
                .unwrap(),
            "[Image]"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn catalog_and_activity_batch_sample_the_live_turn_not_the_persisted_status() {
        let root = fresh_temp_root("catalog-live-turn");
        let store = SessionStore::new(root.clone());
        let scope = SessionScope {
            workspace_id: Some("assistant".into()),
            ..Default::default()
        };
        let bucket = store
            .resolve_sessions_dir_async(&scope, true)
            .await
            .unwrap()
            .dir;
        let sid = "flint-delegation-example";
        fs::create_dir_all(bucket.join(sid)).unwrap();
        fs::write(
            bucket.join(sid).join("metadata.json"),
            serde_json::json!({
                "sessionId": sid, "workspaceId": "assistant", "unreadCompletion": "completed",
                "lastTurn": { "turnId": "previous", "status": "completed" }
            })
            .to_string(),
        )
        .unwrap();

        for ids in [None, Some(vec![sid.to_string()])] {
            for (is_live, turn_id) in [(true, None), (true, Some("current")), (false, None)] {
                let page = store
                    .list_persisted_sessions_page(
                        scope.clone(),
                        PageOptions {
                            limit: 5,
                            cursor: None,
                            session_ids: ids.clone(),
                            query: None,
                            refresh_external_discovery: false,
                        },
                        |id| {
                            assert_eq!(id, sid);
                            is_live.then(|| RunningSessionTurn {
                                turn_id: turn_id.map(str::to_owned),
                            })
                        },
                    )
                    .await
                    .unwrap();
                let activities = page.activities.unwrap();
                assert_eq!(activities.len(), 1);
                let row = &activities[0];
                assert_eq!(row.execution, if is_live { "running" } else { "idle" });
                assert_eq!(row.active_turn_id.as_deref(), turn_id);
                // A prior unread result isn't a liveness signal.
                assert_eq!(row.unread_completion.as_deref(), Some("completed"));
                assert_eq!(row.unread_turn.as_ref().unwrap().turn_id, "previous");
            }
        }
        let _ = fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn compact_ids_only_read_requested_metadata_and_keep_an_independent_total() {
        let root = fresh_temp_root("compact-ids");
        let store = SessionStore::new(root.clone());
        let scope = SessionScope {
            workspace_id: Some("primary".into()),
            ..Default::default()
        };
        let other = SessionScope {
            workspace_id: Some("other".into()),
            ..Default::default()
        };
        let bucket = store
            .resolve_sessions_dir_async(&scope, true)
            .await
            .unwrap()
            .dir;
        let events = DaemonEventBus::new(16);
        let metadata =
            |id: &str| serde_json::json!({"sessionId": id, "unreadCompletion": "completed"});
        let save = |id: &str, scope| {
            store.save_session_metadata(
                scope,
                serde_json::from_value(metadata(id)).unwrap(),
                None,
                &events,
            )
        };
        save("foreign", other).await.unwrap();
        // Create a pre-counter bucket; one bootstrap may scan it.
        for i in 0..256 {
            let id = format!("s{i}");
            let dir = bucket.join(&id);
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("metadata.json"), metadata(&id).to_string()).unwrap();
        }
        let options = |ids| PageOptions {
            limit: 512,
            cursor: None,
            session_ids: ids,
            query: None,
            refresh_external_discovery: false,
        };
        let page = |ids| store.list_persisted_sessions_page(scope.clone(), options(ids), |_| None);
        let all = page(None).await.unwrap();
        let expected = all
            .activities
            .as_ref()
            .unwrap()
            .iter()
            .find(|a| a.session_id == "s80")
            .unwrap();
        invalidate_bucket_cache(&bucket);
        SESSION_METADATA_CACHE
            .lock()
            .unwrap()
            .retain(|path, _| !path.starts_with(&bucket));
        let selected = page(Some(vec!["s80".into()])).await.unwrap();
        assert!(!SESSION_METADATA_CACHE
            .lock()
            .unwrap()
            .contains_key(&session_metadata_path(&bucket, "s79")));
        assert_eq!(selected.total_top_level_count, all.total_top_level_count);
        assert_eq!(
            serde_json::json!(selected.activities.unwrap()),
            serde_json::json!([expected])
        );

        let count = || page(Some(Vec::new()));
        save("added", scope.clone()).await.unwrap();
        assert_eq!(count().await.unwrap().total_top_level_count, 257);
        store
            .set_session_archived(scope.clone(), "s1", true)
            .await
            .unwrap();
        assert_eq!(count().await.unwrap().total_top_level_count, 256);
        let mut hidden = read_session_metadata(&bucket, "s2").unwrap().unwrap();
        hidden.session_kind = SessionKind::Subagent;
        store
            .save_session_metadata(scope.clone(), hidden, None, &events)
            .await
            .unwrap();
        assert_eq!(count().await.unwrap().total_top_level_count, 255);
        store
            .delete_session(scope.clone(), "added", &events)
            .await
            .unwrap();
        assert_eq!(count().await.unwrap().total_top_level_count, 254);
        store
            .set_session_archived(scope.clone(), "s1", false)
            .await
            .unwrap();
        assert_eq!(count().await.unwrap().total_top_level_count, 255);

        let mut child = read_session_metadata(&bucket, "s77").unwrap().unwrap();
        child.custom_metadata = Some(serde_json::json!({"parentSessionId":"s1"}));
        store
            .save_session_metadata(scope.clone(), child, None, &events)
            .await
            .unwrap();
        assert_eq!(count().await.unwrap().total_top_level_count, 254);
        assert_eq!(page(None).await.unwrap().total_top_level_count, 254);
        // Archiving a visible parent promotes its child; the root total stays the same.
        store
            .set_session_archived(scope.clone(), "s1", true)
            .await
            .unwrap();
        assert_eq!(count().await.unwrap().total_top_level_count, 254);
        assert_eq!(page(None).await.unwrap().total_top_level_count, 254);

        // Drop *all* row caches. Even a process-cold compact lookup for this
        // index generation must not load an unrequested row or sample its runtime.
        invalidate_bucket_cache(&bucket);
        SESSION_METADATA_CACHE
            .lock()
            .unwrap()
            .retain(|path, _| !path.starts_with(&bucket));
        let reopened = SessionStore::new(root.clone());
        let page = reopened
            .list_persisted_sessions_page(
                scope,
                options(Some(
                    ["s80", "foreign", "../other/foreign", "s2", "s80"]
                        .into_iter()
                        .map(str::to_owned)
                        .collect(),
                )),
                |id| {
                    assert!(matches!(id, "s80" | "s2"));
                    None
                },
            )
            .await
            .unwrap();
        assert_eq!(page.total_top_level_count, 254);
        assert!(page.sessions.is_empty());
        let ids: Vec<_> = page
            .activities
            .unwrap()
            .into_iter()
            .map(|a| a.session_id)
            .collect();
        assert_eq!(ids, ["s80", "s2", "s80"]);
        assert!(!SESSION_METADATA_CACHE
            .lock()
            .unwrap()
            .contains_key(&session_metadata_path(&bucket, "s79")));

        // A different writer/legacy host can add or delete directories without
        // using this daemon's store. A stale scalar must not mask that generation.
        fs::remove_dir_all(bucket.join("s80")).unwrap();
        let count_path = reopened.navigation_count_path(&bucket);
        assert_eq!(read_navigation_count(&bucket, &count_path).unwrap(), 253);
        let _ = fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn session_crud_turns_metadata_merge_and_reload_persistence() {
        let root = fresh_temp_root("crud-reload");
        let store = Arc::new(SessionStore::new(root.clone()));
        let mut router = DaemonRouter::new();
        register_session_commands(&mut router, Arc::clone(&store));
        let events = DaemonEventBus::new(32);
        let mut rx = events.subscribe();

        // Create session (wrapped request envelope).
        let create_resp = router
            .dispatch(
                "create_session",
                serde_json::json!({
                    "request": {
                        "sessionId": "sess-alpha",
                        "sessionName": "Alpha Session",
                        "agentType": "Standard",
                        "workspaceId": "ws-1",
                        "workspacePath": "/tmp/alpha-repo",
                        "config": { "modelName": "claude-sonnet" }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(create_resp.error.is_none(), "create error: {:?}", create_resp.error);
        let created = create_resp.result.unwrap();
        assert_eq!(created["sessionId"], "sess-alpha");
        assert_eq!(created["sessionName"], "Alpha Session");
        assert_eq!(created["modelId"], "claude-sonnet");

        let evt = rx.recv().await.expect("expected session-created event");
        assert_eq!(evt.event, "agentic://session-created");
        assert_eq!(evt.payload["sessionId"], "sess-alpha");

        // Save two turns (testing both wrapped and flat request shapes).
        let save_t0 = router
            .dispatch(
                "save_session_turn",
                serde_json::json!({
                    "request": {
                        "workspace_id": "ws-1",
                        "turn_data": sample_turn("sess-alpha", "turn-0", 0, "Hello Flint", "Hi there!")
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(save_t0.error.is_none(), "save turn 0: {:?}", save_t0.error);

        let save_t1 = router
            .dispatch(
                "save_session_turn",
                serde_json::json!({
                    "workspaceId": "ws-1",
                    "turnData": sample_turn("sess-alpha", "turn-1", 1, "Summarize Rust code", "Here is the summary.")
                }),
                events.clone(),
            )
            .await;
        assert!(save_t1.error.is_none(), "save turn 1: {:?}", save_t1.error);

        // Load turns with and without limit (tail window).
        let all_turns = router
            .dispatch(
                "load_session_turns",
                serde_json::json!({ "request": { "session_id": "sess-alpha", "workspace_id": "ws-1" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(all_turns.as_array().unwrap().len(), 2);
        assert_eq!(all_turns[0]["turnId"], "turn-0");
        assert_eq!(all_turns[1]["turnId"], "turn-1");

        let tail_turns = router
            .dispatch(
                "load_session_turns",
                serde_json::json!({ "request": { "session_id": "sess-alpha", "workspace_id": "ws-1", "limit": 1 } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(tail_turns.as_array().unwrap().len(), 1);
        assert_eq!(tail_turns[0]["turnId"], "turn-1");

        // UI metadata field-masked update preserves host-authoritative turnCount & agentType.
        let save_meta_resp = router
            .dispatch(
                "save_session_metadata",
                serde_json::json!({
                    "request": {
                        "workspace_id": "ws-1",
                        "fields": ["sessionName", "tags"],
                        "metadata": {
                            "sessionId": "sess-alpha",
                            "sessionName": "Alpha Renamed via Metadata",
                            "agentType": "stale-agent-should-not-overwrite",
                            "modelName": "stale-model",
                            "createdAt": 1,
                            "lastActiveAt": 1,
                            "turnCount": 999,
                            "messageCount": 999,
                            "toolCallCount": 999,
                            "status": "archived",
                            "tags": ["rust", "daemon"]
                        }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(save_meta_resp.error.is_none(), "save_meta: {:?}", save_meta_resp.error);

        // Empty fields array must return the exact validation error.
        let empty_fields = router
            .dispatch(
                "save_session_metadata",
                serde_json::json!({
                    "request": {
                        "workspace_id": "ws-1",
                        "fields": [],
                        "metadata": { "sessionId": "sess-alpha", "sessionName": "X" }
                    }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(
            empty_fields.error.as_ref().map(|e| e.message.as_str()),
            Some("At least one session metadata field is required")
        );

        // Rename via update_session_title.
        let rename_resp = router
            .dispatch(
                "update_session_title",
                serde_json::json!({
                    "request": {
                        "sessionId": "sess-alpha",
                        "workspaceId": "ws-1",
                        "title": "  Alpha Final Title  "
                    }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(
            rename_resp.result,
            Some(Value::String("Alpha Final Title".to_string()))
        );

        // Reload a fresh SessionStore instance from the same directory to verify daemon restart durability.
        let reloaded_store = Arc::new(SessionStore::new(root.clone()));
        let mut reloaded_router = DaemonRouter::new();
        register_session_commands(&mut reloaded_router, reloaded_store);

        // Lookup by legacy workspace_path works via persisted scopes.json mapping.
        let loaded_meta = reloaded_router
            .dispatch(
                "load_persisted_session_metadata",
                serde_json::json!({
                    "request": {
                        "session_id": "sess-alpha",
                        "workspace_path": "/tmp/alpha-repo"
                    }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(loaded_meta["sessionName"], "Alpha Final Title");
        assert_eq!(loaded_meta["agentType"], "Standard");
        assert_eq!(loaded_meta["turnCount"], 2);
        assert_eq!(loaded_meta["messageCount"], 4);
        assert_eq!(loaded_meta["toolCallCount"], 2);
        assert_eq!(loaded_meta["status"], "active");
        assert_eq!(loaded_meta["tags"], serde_json::json!(["rust", "daemon"]));

        // Restore with turns & usage report after reload.
        let restored = reloaded_router
            .dispatch(
                "restore_session_with_turns",
                serde_json::json!({ "request": { "sessionId": "sess-alpha", "workspaceId": "ws-1" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(restored["session"]["sessionName"], "Alpha Final Title");
        assert_eq!(restored["turns"].as_array().unwrap().len(), 2);

        let usage = reloaded_router
            .dispatch(
                "get_session_usage_report",
                serde_json::json!({ "request": { "session_id": "sess-alpha", "workspace_id": "ws-1" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(usage["scope"]["turnCount"], 2);
        assert_eq!(usage["tokens"]["totalTokens"], 300);
        assert_eq!(usage["tokens"]["inputTokens"], 200);
        assert_eq!(usage["tokens"]["cachedTokens"], 50);

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn fork_copy_archive_pagination_search_and_delete() {
        let root = fresh_temp_root("lifecycle-full");
        let store = Arc::new(SessionStore::new(root.clone()));
        let mut router = DaemonRouter::new();
        register_session_commands(&mut router, Arc::clone(&store));
        let events = DaemonEventBus::new(64);
        let mut rx = events.subscribe();

        // Create source session with 2 turns.
        router
            .dispatch(
                "create_session",
                serde_json::json!({
                    "request": {
                        "sessionId": "src-1",
                        "sessionName": "Design Doc",
                        "agentType": "Standard",
                        "workspaceId": "ws-main",
                        "workspacePath": "/workspace/flint"
                    }
                }),
                events.clone(),
            )
            .await;
        for (idx, (uid, q, a)) in [
            ("t-0", "Discuss architecture", "Layered daemon architecture"),
            ("t-1", "Discuss storage", "Atomic JSON persistence"),
        ]
        .into_iter()
        .enumerate()
        {
            let r = router
                .dispatch(
                    "save_session_turn",
                    serde_json::json!({
                        "request": {
                            "workspace_id": "ws-main",
                            "turn_data": sample_turn("src-1", uid, idx, q, a)
                        }
                    }),
                    events.clone(),
                )
                .await;
            assert!(r.error.is_none());
        }

        // Fork at turn 0 -> copies only turn 0 and names "Design Doc (1)".
        let forked = router
            .dispatch(
                "fork_session",
                serde_json::json!({
                    "request": {
                        "source_session_id": "src-1",
                        "source_turn_id": "t-0",
                        "workspace_id": "ws-main"
                    }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(forked["sessionName"], "Design Doc (1)");
        let forked_id = forked["sessionId"].as_str().unwrap().to_string();
        let forked_turns = router
            .dispatch(
                "load_session_turns",
                serde_json::json!({ "request": { "session_id": forked_id, "workspace_id": "ws-main" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(forked_turns.as_array().unwrap().len(), 1);

        // Copy entire session -> copies both turns and names "Design Doc (2)".
        let copied = router
            .dispatch(
                "copy_session",
                serde_json::json!({
                    "request": {
                        "source_session_id": "src-1",
                        "workspace_id": "ws-main"
                    }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(copied["sessionName"], "Design Doc (2)");
        let copied_id = copied["sessionId"].as_str().unwrap().to_string();
        let copied_turns = router
            .dispatch(
                "load_session_turns",
                serde_json::json!({ "request": { "session_id": copied_id, "workspace_id": "ws-main" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(copied_turns.as_array().unwrap().len(), 2);

        // Paginated list with limit 2 -> hasMore true, then second page has 1 item.
        let page1 = router
            .dispatch(
                "list_persisted_sessions_page",
                serde_json::json!({
                    "request": {
                        "workspace_id": "ws-main",
                        "limit": 2
                    }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(page1["totalTopLevelCount"], 3);
        assert_eq!(page1["loadedTopLevelCount"], 2);
        assert_eq!(page1["hasMore"], true);
        let cursor = page1["nextCursor"].as_str().unwrap().to_string();

        let page2 = router
            .dispatch(
                "list_persisted_sessions_page",
                serde_json::json!({
                    "request": {
                        "workspace_id": "ws-main",
                        "limit": 2,
                        "cursor": cursor
                    }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(page2["loadedTopLevelCount"], 1);
        assert_eq!(page2["hasMore"], false);

        // Content search matches message content across sessions.
        let search_resp = router
            .dispatch(
                "search_session_content",
                serde_json::json!({
                    "request": {
                        "workspaceId": "ws-main",
                        "workspacePath": "/workspace/flint",
                        "query": "atomic json"
                    }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert!(!search_resp["hits"].as_array().unwrap().is_empty());
        assert_eq!(search_resp["hits"][0]["matchedField"], "assistant_message");

        // Referenceable sessions: blank query returns empty, omitted query browses all.
        let blank_ref = router
            .dispatch(
                "search_referenceable_sessions",
                serde_json::json!({ "request": { "query": "", "limit": 10 } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert!(blank_ref.as_array().unwrap().is_empty());

        let browse_ref = router
            .dispatch(
                "search_referenceable_sessions",
                serde_json::json!({ "request": { "limit": 10 } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(browse_ref.as_array().unwrap().len(), 3);

        // Archive one, verify list_archived_sessions, unarchive, then archive_all & delete_all_archived.
        router
            .dispatch(
                "archive_session",
                serde_json::json!({ "request": { "session_id": "src-1", "workspace_id": "ws-main" } }),
                events.clone(),
            )
            .await;
        let archived = router
            .dispatch(
                "list_archived_sessions",
                serde_json::json!({ "request": { "workspace_id": "ws-main" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(archived.as_array().unwrap().len(), 1);
        assert_eq!(archived[0]["sessionId"], "src-1");

        router
            .dispatch(
                "unarchive_session",
                serde_json::json!({ "request": { "session_id": "src-1", "workspace_id": "ws-main" } }),
                events.clone(),
            )
            .await;
        let archived_after_unarchive = router
            .dispatch(
                "list_archived_sessions",
                serde_json::json!({ "request": { "workspace_id": "ws-main" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert!(archived_after_unarchive.as_array().unwrap().is_empty());

        let archived_count = router
            .dispatch(
                "archive_all_sessions",
                serde_json::json!({ "request": { "workspace_id": "ws-main" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(archived_count, 3);

        let deleted_count = router
            .dispatch(
                "delete_all_archived_sessions",
                serde_json::json!({ "request": { "workspace_id": "ws-main" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(deleted_count, 3);

        let remaining = router
            .dispatch(
                "list_persisted_sessions",
                serde_json::json!({ "request": { "workspace_id": "ws-main" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert!(remaining.as_array().unwrap().is_empty());

        // Drain events and verify session-deleted events were emitted.
        let mut deleted_events = 0usize;
        while let Ok(evt) = rx.try_recv() {
            if evt.event == "agentic://session-deleted" {
                deleted_events += 1;
            }
        }
        assert_eq!(deleted_events, 3);

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn lineage_storage_directory_and_error_handling() {
        let root = fresh_temp_root("lineage-errors");
        let store = Arc::new(SessionStore::new(root.clone()));
        let mut router = DaemonRouter::new();
        register_session_commands(&mut router, Arc::clone(&store));
        let events = DaemonEventBus::new(16);

        // Parent & hidden subagent child.
        router
            .dispatch(
                "create_session",
                serde_json::json!({
                    "request": {
                        "sessionId": "parent-1",
                        "sessionName": "Parent",
                        "agentType": "Standard",
                        "workspaceId": "ws-lin"
                    }
                }),
                events.clone(),
            )
            .await;
        router
            .dispatch(
                "create_session",
                serde_json::json!({
                    "request": {
                        "sessionId": "child-1",
                        "sessionName": "Subagent Child",
                        "agentType": "Explore",
                        "workspaceId": "ws-lin",
                        "sessionKind": "subagent",
                        "relationship": {
                            "kind": "subagent",
                            "parentSessionId": "parent-1",
                            "parentToolCallId": "tc-99",
                            "subagentType": "explore"
                        }
                    }
                }),
                events.clone(),
            )
            .await;

        // Visible list hides subagent, but direct metadata load and lineage see it.
        let visible = router
            .dispatch(
                "list_persisted_sessions",
                serde_json::json!({ "request": { "workspace_id": "ws-lin" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(visible.as_array().unwrap().len(), 1);
        assert_eq!(visible[0]["sessionId"], "parent-1");

        let direct_child = router
            .dispatch(
                "load_persisted_session_metadata",
                serde_json::json!({ "request": { "session_id": "child-1", "workspace_id": "ws-lin" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(direct_child["sessionId"], "child-1");

        let lineage = router
            .dispatch(
                "get_session_lineage",
                serde_json::json!({ "request": { "session_id": "child-1", "workspace_id": "ws-lin" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(lineage["rootSessionId"], "parent-1");
        assert_eq!(lineage["sessions"].as_array().unwrap().len(), 2);
        assert_eq!(lineage["sessions"][0]["sessionId"], "parent-1");
        assert_eq!(lineage["sessions"][1]["sessionId"], "child-1");

        // reveal_session_storage_directory accepts existing session & workspace root, rejects traversal/missing.
        let ok_root = router
            .dispatch(
                "reveal_session_storage_directory",
                serde_json::json!({ "request": { "workspace_id": "ws-lin" } }),
                events.clone(),
            )
            .await;
        assert!(ok_root.error.is_none());

        let ok_session = router
            .dispatch(
                "reveal_session_storage_directory",
                serde_json::json!({ "request": { "workspace_id": "ws-lin", "session_id": "parent-1" } }),
                events.clone(),
            )
            .await;
        assert!(ok_session.error.is_none());

        for bad_id in ["missing-session", "", "../escape", "nested/id"] {
            let err_resp = router
                .dispatch(
                    "reveal_session_storage_directory",
                    serde_json::json!({ "request": { "workspace_id": "ws-lin", "session_id": bad_id } }),
                    events.clone(),
                )
                .await;
            assert!(
                err_resp.error.is_some(),
                "expected error for session_id '{bad_id}'"
            );
        }

        // Touch missing session fails cleanly.
        let touch_missing = router
            .dispatch(
                "touch_session_activity",
                serde_json::json!({ "request": { "session_id": "no-such-session", "workspace_id": "ws-lin" } }),
                events,
            )
            .await;
        assert!(touch_missing.error.is_some());

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn delete_session_and_delete_persisted_session_evict_kernel_memory_and_restore_session_works() {
        let root = std::env::temp_dir().join(format!(
            "flint-daemon-rpc-sess-kernel-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        let _ = fs::remove_dir_all(&root);
        let ws_dir = root.join("ws");
        fs::create_dir_all(&ws_dir).unwrap();

        let config_store = Arc::new(crate::config::ConfigStore::new(
            root.join("config").join("app.json"),
        ));
        let workspace_store = Arc::new(crate::workspace::WorkspaceStore::new(
            root.join("workspaces.json"),
        ));
        let session_store = Arc::new(SessionStore::new(root.join("sessions")));
        let kernel_manager = Arc::new(crate::kernel::DaemonKernelManager::new(
            root.clone(),
            config_store,
            workspace_store,
            Arc::clone(&session_store),
        ));

        let mut router = DaemonRouter::new();
        register_session_commands_with_kernel(
            &mut router,
            Arc::clone(&session_store),
            Some(Arc::clone(&kernel_manager)),
        );
        crate::kernel::register_kernel_commands(&mut router, Arc::clone(&kernel_manager));
        let events = DaemonEventBus::new(32);

        // Create and restore a persisted session via `restore_session`.
        let create_a = router
            .dispatch(
                "create_session",
                serde_json::json!({
                    "request": {
                        "sessionId": "sess-del-a",
                        "sessionName": "Session A",
                        "workspaceId": "ws-del",
                        "workspacePath": ws_dir.to_string_lossy()
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(create_a.error.is_none());

        let restored_a = router
            .dispatch(
                "restore_session",
                serde_json::json!({
                    "request": { "sessionId": "sess-del-a", "workspaceId": "ws-del" }
                }),
                events.clone(),
            )
            .await;
        assert!(restored_a.error.is_none());
        assert_eq!(restored_a.result.unwrap()["sessionId"], "sess-del-a");

        // Open both sess-del-a (persisted) and sess-del-b (persisted) in DaemonKernelManager.
        let create_b = router
            .dispatch(
                "create_session",
                serde_json::json!({
                    "request": {
                        "sessionId": "sess-del-b",
                        "sessionName": "Session B",
                        "workspaceId": "ws-del",
                        "workspacePath": ws_dir.to_string_lossy()
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(create_b.error.is_none());

        for sid in ["sess-del-a", "sess-del-b", "sess-mem-only"] {
            let open = router
                .dispatch(
                    "flint_kernel_open_session",
                    serde_json::json!({
                        "request": {
                            "sessionId": sid,
                            "workspacePath": ws_dir.to_string_lossy()
                        }
                    }),
                    events.clone(),
                )
                .await;
            assert!(open.error.is_none(), "{:?}", open.error);
            assert!(kernel_manager.has_session(sid));
        }

        // `delete_session` removes persisted session AND evicts live DaemonKernelManager state.
        let del_a = router
            .dispatch(
                "delete_session",
                serde_json::json!({
                    "request": { "sessionId": "sess-del-a", "workspaceId": "ws-del" }
                }),
                events.clone(),
            )
            .await;
        assert!(del_a.error.is_none());
        assert!(!kernel_manager.has_session("sess-del-a"));
        assert!(router
            .dispatch(
                "restore_session",
                serde_json::json!({
                    "request": { "sessionId": "sess-del-a", "workspaceId": "ws-del" }
                }),
                events.clone(),
            )
            .await
            .error
            .is_some());

        // `delete_persisted_session` also evicts live DaemonKernelManager state.
        let del_b = router
            .dispatch(
                "delete_persisted_session",
                serde_json::json!({
                    "request": { "session_id": "sess-del-b", "workspace_id": "ws-del" }
                }),
                events.clone(),
            )
            .await;
        assert!(del_b.error.is_none());
        assert!(!kernel_manager.has_session("sess-del-b"));

        // Even a kernel-only session (not on disk in SessionStore) is evicted by `delete_session`.
        let del_mem = router
            .dispatch(
                "delete_session",
                serde_json::json!({ "request": { "sessionId": "sess-mem-only" } }),
                events,
            )
            .await;
        assert!(del_mem.error.is_none());
        assert!(!kernel_manager.has_session("sess-mem-only"));

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn tauri_projects_runtime_key_loads_real_layout_sessions() {
        assert_eq!(
            crate::config::local_workspace_runtime_key(
                "C:/Users/alice/.flint/personal_assistant/workspace-demo"
            ),
            "1399d7a3d7f68f063857f8d0"
        );

        let root = fresh_temp_root("tauri-projects-layout");
        let user_root = root.join("user_root");
        let user_data_dir = user_root.join("data");
        let product_home_dir = root.join("flint_home");
        let ws_dir = product_home_dir
            .join("personal_assistant")
            .join("workspace-demo");
        fs::create_dir_all(&ws_dir).unwrap();

        let roots = FlintStorageRoots::new(
            user_root.clone(),
            user_data_dir.clone(),
            product_home_dir.clone(),
        );
        let workspace_store = Arc::new(crate::workspace::WorkspaceStore::new(
            roots.workspace_data_file(),
        ));
        let ws_info = workspace_store
            .open_path(&ws_dir.to_string_lossy())
            .await
            .expect("open workspace in WorkspaceStore");

        let runtime_key = local_workspace_runtime_key_for_path(&ws_dir);
        let sessions_dir = roots.projects_root_dir().join(&runtime_key).join("sessions");
        let session_id = "88df0350-6fc1-433a-b62e-a6c12c6ffbd1";
        let turns_dir = sessions_dir.join(session_id).join("turns");
        fs::create_dir_all(&turns_dir).unwrap();

        let ws_path_str = ws_dir.to_string_lossy().into_owned();
        let session_meta_body = serde_json::json!({
            "sessionId": session_id,
            "sessionName": "Tauri Real Layout Session",
            "agentType": "acp:antigravity",
            "lastUserDialogAgentType": "acp:antigravity",
            "sessionKind": "standard",
            "memoryMode": "enabled",
            "modelName": "gemini-4-hydrogen",
            "createdAt": 1_796_678_806_785u64,
            "lastActiveAt": 1_796_678_956_305u64,
            "lastFinishedAt": 1_796_678_811_039u64,
            "lastTurn": {
                "turnId": "127f62c5-adef-4e4f-bb5d-b49dced7cc86",
                "turnIndex": 0,
                "status": "completed",
                "endTime": 1_796_678_811_039u64,
                "recoveryPending": false
            },
            "turnCount": 1,
            "messageCount": 2,
            "toolCallCount": 0,
            "status": "active",
            "tags": ["tauri", "compat"],
            "customMetadata": {
                "kind": "normal",
                "provider": "acp",
                "acpClientId": "antigravity"
            },
            "todos": [],
            "workspacePath": ws_path_str,
            "projectWorkspacePath": ws_path_str,
            "workspaceHostname": "localhost",
            "workspaceId": ws_info.id,
            "projectWorkspaceId": ws_info.id
        });

        let index_json = serde_json::json!({
            "schema_version": 2,
            "updated_at": 1_796_682_112_893u64,
            "metadata_file_count": 1,
            "sessions": [session_meta_body]
        });
        let index_path = sessions_dir.join("index.json");
        let original_index_bytes = serde_json::to_string(&index_json).unwrap();
        fs::write(&index_path, &original_index_bytes).unwrap();

        let mut metadata_file_obj = session_meta_body.as_object().unwrap().clone();
        metadata_file_obj.insert("schema_version".to_string(), Value::from(2u32));
        fs::write(
            sessions_dir.join(session_id).join("metadata.json"),
            serde_json::to_string(&Value::Object(metadata_file_obj)).unwrap(),
        )
        .unwrap();

        let turn_file_json = serde_json::json!({
            "schema_version": 2,
            "turnId": "127f62c5-adef-4e4f-bb5d-b49dced7cc86",
            "turnIndex": 0,
            "sessionId": session_id,
            "timestamp": 1_796_678_807_344u64,
            "kind": "user_dialog",
            "agentType": "acp:antigravity",
            "userMessage": {
                "id": "user_1796678806698_ydzdmhw8v",
                "content": "Verify Tauri session loading",
                "timestamp": 1_796_678_807_344u64
            },
            "modelRounds": [
                {
                    "id": "round_1796678810194",
                    "turnId": "127f62c5-adef-4e4f-bb5d-b49dced7cc86",
                    "roundIndex": 0,
                    "timestamp": 1_796_678_810_197u64,
                    "textItems": [
                        {
                            "id": "text_1796678810217",
                            "content": "Loaded directly from ~/.flint/projects/<24-hex>/sessions!",
                            "isStreaming": false,
                            "timestamp": 1_796_678_810_217u64,
                            "isMarkdown": true,
                            "orderIndex": 0,
                            "status": "completed"
                        }
                    ],
                    "toolItems": [],
                    "thinkingItems": [],
                    "startTime": 1_796_678_810_197u64,
                    "endTime": 1_796_678_810_492u64,
                    "status": "completed"
                }
            ],
            "startTime": 1_796_678_807_344u64,
            "endTime": 1_796_678_811_039u64,
            "hasFinalResponse": true,
            "status": "completed"
        });
        fs::write(
            turns_dir.join("turn-0000.json"),
            serde_json::to_string(&turn_file_json).unwrap(),
        )
        .unwrap();

        // Also seed a remote workspace session under `<projects_root>/<remote_runtime_key>/sessions/`.
        let remote_key = remote_workspace_runtime_key("devbox-01", "/home/dev/flint");
        let remote_sessions_dir = roots.projects_root_dir().join(&remote_key).join("sessions");
        fs::create_dir_all(remote_sessions_dir.join("remote-sess-1")).unwrap();
        let remote_meta = serde_json::json!({
            "sessionId": "remote-sess-1",
            "sessionName": "Remote Devbox Build",
            "agentType": "Standard",
            "sessionKind": "standard",
            "modelName": "claude-sonnet",
            "createdAt": 1_796_678_800_000u64,
            "lastActiveAt": 1_796_678_900_000u64,
            "turnCount": 0,
            "messageCount": 0,
            "toolCallCount": 0,
            "status": "active",
            "tags": [],
            "workspacePath": "/home/dev/flint",
            "remoteSshHost": "devbox-01",
            "workspaceHostname": "devbox-01"
        });
        let remote_index = serde_json::json!({
            "schema_version": 2,
            "updated_at": 1_796_682_112_900u64,
            "metadata_file_count": 1,
            "sessions": [remote_meta]
        });
        fs::write(
            remote_sessions_dir.join("index.json"),
            serde_json::to_string(&remote_index).unwrap(),
        )
        .unwrap();
        let mut remote_meta_file = remote_meta.as_object().unwrap().clone();
        remote_meta_file.insert("schema_version".to_string(), Value::from(2u32));
        fs::write(
            remote_sessions_dir.join("remote-sess-1").join("metadata.json"),
            serde_json::to_string(&Value::Object(remote_meta_file)).unwrap(),
        )
        .unwrap();

        // Construct store via `with_roots` + `attach_workspace_store`.
        let store = Arc::new(SessionStore::with_roots(roots.clone(), None));
        store.attach_workspace_store(Arc::clone(&workspace_store));

        let mut router = DaemonRouter::new();
        register_session_commands(&mut router, Arc::clone(&store));
        let events = DaemonEventBus::new(16);

        // 1. List by workspaceId ONLY (resolved via attached WorkspaceStore -> projects_root/<24-hex>/sessions).
        let by_id = router
            .dispatch(
                "list_persisted_sessions",
                serde_json::json!({ "request": { "workspaceId": ws_info.id } }),
                events.clone(),
            )
            .await;
        assert!(by_id.error.is_none(), "by_id error: {:?}", by_id.error);
        let by_id_arr = by_id.result.unwrap();
        assert_eq!(by_id_arr.as_array().unwrap().len(), 1);
        assert_eq!(by_id_arr[0]["sessionId"], session_id);
        assert_eq!(by_id_arr[0]["sessionName"], "Tauri Real Layout Session");
        assert_eq!(by_id_arr[0]["agentType"], "acp:antigravity");
        assert_eq!(by_id_arr[0]["memoryMode"], "enabled");
        assert_eq!(by_id_arr[0]["projectWorkspacePath"], ws_path_str);
        assert_eq!(by_id_arr[0]["todos"], serde_json::json!([]));
        assert_eq!(by_id_arr[0]["customMetadata"]["provider"], "acp");

        // 2. List by workspacePath ONLY.
        let by_path = router
            .dispatch(
                "list_persisted_sessions",
                serde_json::json!({ "request": { "workspacePath": ws_dir.to_string_lossy() } }),
                events.clone(),
            )
            .await;
        assert!(by_path.error.is_none(), "by_path error: {:?}", by_path.error);
        let by_path_arr = by_path.result.unwrap();
        assert_eq!(by_path_arr.as_array().unwrap().len(), 1);
        assert_eq!(by_path_arr[0]["sessionId"], session_id);

        // 3. Load turns by workspaceId, by workspacePath, and without workspace (global scan).
        for req in [
            serde_json::json!({ "request": { "session_id": session_id, "workspace_id": ws_info.id } }),
            serde_json::json!({ "request": { "session_id": session_id, "workspace_path": ws_dir.to_string_lossy() } }),
            serde_json::json!({ "request": { "session_id": session_id } }),
        ] {
            let turns_resp = router
                .dispatch("load_session_turns", req, events.clone())
                .await;
            assert!(
                turns_resp.error.is_none(),
                "load_session_turns error: {:?}",
                turns_resp.error
            );
            let turns = turns_resp.result.unwrap();
            assert_eq!(turns.as_array().unwrap().len(), 1);
            assert_eq!(turns[0]["turnId"], "127f62c5-adef-4e4f-bb5d-b49dced7cc86");
            assert_eq!(turns[0]["kind"], "user_dialog");
            assert_eq!(turns[0]["agentType"], "acp:antigravity");
            assert_eq!(turns[0]["hasFinalResponse"], true);
            assert_eq!(turns[0]["status"], "completed");
            assert_eq!(
                turns[0]["userMessage"]["content"],
                "Verify Tauri session loading"
            );
            assert_eq!(
                turns[0]["modelRounds"][0]["textItems"][0]["content"],
                "Loaded directly from ~/.flint/projects/<24-hex>/sessions!"
            );
        }

        // 4. Remote workspace resolves `<projects_root>/<remote_runtime_key>/sessions` and loads index-only session.
        let remote_list = router
            .dispatch(
                "list_persisted_sessions",
                serde_json::json!({
                    "request": {
                        "workspacePath": "/home/dev/flint/",
                        "remoteSshHost": "devbox-01"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(remote_list.error.is_none(), "remote_list error: {:?}", remote_list.error);
        let remote_arr = remote_list.result.unwrap();
        assert_eq!(remote_arr.as_array().unwrap().len(), 1);
        assert_eq!(remote_arr[0]["sessionId"], "remote-sess-1");

        // 5. Global search & referenceable sessions scan `<projects_root>/*/sessions`.
        let global_search = router
            .dispatch(
                "search_session_content",
                serde_json::json!({ "request": { "query": "projects/<24-hex>/sessions" } }),
                events.clone(),
            )
            .await;
        assert!(global_search.error.is_none());
        assert_eq!(
            global_search.result.unwrap()["hits"][0]["sessionId"],
            session_id
        );

        let ref_sessions = router
            .dispatch(
                "search_referenceable_sessions",
                serde_json::json!({ "request": { "limit": 10 } }),
                events,
            )
            .await;
        assert!(ref_sessions.error.is_none());
        let ref_ids: HashSet<String> = ref_sessions
            .result
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v["sessionId"].as_str().map(str::to_string))
            .collect();
        assert!(ref_ids.contains(session_id));
        assert!(ref_ids.contains("remote-sess-1"));

        // 6. `resolve_storage_directory` points directly to `<projects_root>/<runtime_key>/sessions/<session_id>`.
        let resolved_dir = store
            .resolve_storage_directory(Some(&ws_info.id), None, Some(session_id))
            .await
            .expect("resolve_storage_directory");
        assert_eq!(resolved_dir, sessions_dir.join(session_id));

        // 7. Reading never overwrites or corrupts Tauri's `index.json`.
        let after_index_bytes = fs::read_to_string(&index_path).unwrap();
        assert_eq!(after_index_bytes, original_index_bytes);

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn non_main_worktree_resolves_to_main_repo_24_hex_sessions_dir() {
        let root = fresh_temp_root("worktree-main-repo");
        let roots = FlintStorageRoots::from_test_root(root.clone());
        let main_repo = root.join("main-repo");
        let wt_repo = root.join("wt-feature");
        fs::create_dir_all(&main_repo).unwrap();
        fs::create_dir_all(&wt_repo).unwrap();

        let main_id = crate::config::local_workspace_stable_storage_id(
            &crate::config::canonical_workspace_root_norm(&main_repo),
        );
        let wt_id = crate::config::local_workspace_stable_storage_id(
            &crate::config::canonical_workspace_root_norm(&wt_repo),
        );

        let catalog_path = roots.workspace_data_file();
        fs::create_dir_all(catalog_path.parent().unwrap()).unwrap();
        let mut ws_map = Map::new();
        ws_map.insert(
            main_id.clone(),
            serde_json::json!({
                "id": main_id,
                "name": "Main Repo",
                "rootPath": main_repo.to_string_lossy(),
                "workspaceType": "RustProject",
                "workspaceKind": "normal",
                "status": "Active",
                "openedAt": "2026-10-01T08:00:00Z",
                "lastAccessed": "2026-10-01T08:00:00Z",
                "metadata": {}
            }),
        );
        ws_map.insert(
            wt_id.clone(),
            serde_json::json!({
                "id": wt_id,
                "name": "Worktree Feature",
                "rootPath": wt_repo.to_string_lossy(),
                "workspaceType": "RustProject",
                "workspaceKind": "normal",
                "status": "Active",
                "openedAt": "2026-10-01T09:00:00Z",
                "lastAccessed": "2026-10-01T09:00:00Z",
                "worktree": {
                    "mainWorkspaceId": main_id,
                    "mainRepoPath": main_repo.to_string_lossy(),
                    "path": wt_repo.to_string_lossy(),
                    "branch": "feat/wt",
                    "isMain": false
                },
                "metadata": {}
            }),
        );
        fs::write(
            &catalog_path,
            serde_json::to_string_pretty(&serde_json::json!({
                "format_version": 1,
                "product_id": "flint",
                "workspaces": Value::Object(ws_map),
                "opened_workspace_ids": [main_id, wt_id],
                "current_workspace_id": wt_id,
                "recent_workspaces": [wt_id, main_id],
                "recent_assistant_workspaces": [],
                "saved_at": "2026-10-01T12:00:00Z"
            }))
            .unwrap(),
        )
        .unwrap();

        // Seed a session in the MAIN repo's `<24-hex>/sessions/` directory.
        let main_sessions_dir = roots.local_workspace_sessions_dir(&main_repo);
        let session_id = "wt-shared-sess";
        fs::create_dir_all(main_sessions_dir.join(session_id)).unwrap();
        fs::write(
            main_sessions_dir.join(session_id).join("metadata.json"),
            serde_json::to_string(&serde_json::json!({
                "schema_version": 2,
                "sessionId": session_id,
                "sessionName": "Shared Main Repo Session",
                "agentType": "Standard",
                "modelName": "primary",
                "createdAt": 1_700_000_000_000u64,
                "lastActiveAt": 1_700_000_001_000u64,
                "turnCount": 0,
                "messageCount": 0,
                "toolCallCount": 0,
                "status": "active",
                "workspaceId": wt_id,
                "projectWorkspaceId": main_id
            }))
            .unwrap(),
        )
        .unwrap();

        let ws_store = Arc::new(crate::workspace::WorkspaceStore::with_roots(roots.clone()));
        let store = Arc::new(SessionStore::with_roots(roots.clone(), Some(ws_store)));
        let mut router = DaemonRouter::new();
        register_session_commands(&mut router, Arc::clone(&store));
        let events = DaemonEventBus::new(16);

        // Querying by the non-main worktree ID finds the session stored under the main repo's 24-hex dir.
        let listed = router
            .dispatch(
                "list_persisted_sessions",
                serde_json::json!({ "request": { "workspaceId": wt_id } }),
                events.clone(),
            )
            .await;
        assert!(listed.error.is_none(), "{:?}", listed.error);
        let arr = listed.result.unwrap();
        assert_eq!(arr.as_array().unwrap().len(), 1);
        assert_eq!(arr[0]["sessionId"], session_id);

        // `resolve_storage_directory` for the worktree also points to the main repo's 24-hex sessions dir.
        let resolved = store
            .resolve_storage_directory(Some(&wt_id), None, Some(session_id))
            .await
            .expect("resolve worktree session storage dir");
        assert_eq!(resolved, main_sessions_dir.join(session_id));

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn normalize_acp_binding_staged_revert_corrupt_turn_ghost_index_and_compaction() {
        let root = fresh_temp_root("parity-hardening");
        let roots = FlintStorageRoots::from_test_root(root.clone());
        let ws_dir = root.join("repo");
        fs::create_dir_all(&ws_dir).unwrap();
        let sessions_dir = roots.local_workspace_sessions_dir(&ws_dir);
        let session_id = "sess-parity-1";
        let turns_dir = sessions_dir.join(session_id).join("turns");
        fs::create_dir_all(&turns_dir).unwrap();

        // 1. Seed a downgraded ACP session (`agentType: "Standard"` + `customMetadata.provider = "acp"`)
        //    AND a deleted ghost entry in `index.json` with no on-disk `metadata.json`.
        let downgraded_meta = serde_json::json!({
            "schema_version": 2,
            "sessionId": session_id,
            "sessionName": "ACP Session",
            "agentType": "Standard",
            "modelName": "primary",
            "createdAt": 1_700_000_000_000u64,
            "lastActiveAt": 1_700_000_005_000u64,
            "turnCount": 4,
            "messageCount": 8,
            "toolCallCount": 1,
            "status": "active",
            "customMetadata": {
                "provider": "acp",
                "acpClientId": "antigravity",
                "acpDefaultModelId": "gemini-3.1-pro"
            }
        });
        fs::write(
            sessions_dir.join(session_id).join("metadata.json"),
            serde_json::to_string(&downgraded_meta).unwrap(),
        )
        .unwrap();
        fs::write(
            sessions_dir.join("index.json"),
            serde_json::to_string(&serde_json::json!({
                "schema_version": 2,
                "updated_at": 1_700_000_005_000u64,
                "metadata_file_count": 2,
                "sessions": [
                    downgraded_meta,
                    {
                        "sessionId": "ghost-deleted-session",
                        "sessionName": "Ghost",
                        "agentType": "Standard",
                        "modelName": "auto",
                        "createdAt": 1_700_000_000_000u64,
                        "lastActiveAt": 1_700_000_006_000u64,
                        "turnCount": 0,
                        "messageCount": 0,
                        "toolCallCount": 0,
                        "status": "active"
                    }
                ]
            }))
            .unwrap(),
        )
        .unwrap();

        // 2. Seed turns 0, 1 (corrupt JSON!), 2 (oversized tool result), 3 (hidden by staged revert).
        let huge_output = "x".repeat(SESSION_VIEW_TOOL_RESULT_STRING_CHAR_LIMIT + 4096);
        let mut turn0 = sample_turn(session_id, "t-0", 0, "first", "reply 0");
        turn0["modelRounds"][0]["toolItems"][0]["toolResult"] = serde_json::json!({
            "result": huge_output,
            "resultForAssistant": "assistant-only secret blob",
            "success": true
        });
        fs::write(
            turns_dir.join("turn-0000.json"),
            serde_json::to_string(&turn0).unwrap(),
        )
        .unwrap();
        fs::write(turns_dir.join("turn-0001.json"), "{ corrupt json").unwrap();
        fs::write(
            turns_dir.join("turn-0002.json"),
            serde_json::to_string(&sample_turn(session_id, "t-2", 2, "third", "reply 2")).unwrap(),
        )
        .unwrap();
        fs::write(
            turns_dir.join("turn-0003.json"),
            serde_json::to_string(&sample_turn(session_id, "t-3", 3, "reverted", "reply 3"))
                .unwrap(),
        )
        .unwrap();

        // 3. Stage a revert at boundaryTurn = 3 (hiding turn 3 while keeping turns 0 and 2).
        fs::write(
            sessions_dir.join(session_id).join("session-revert.json"),
            serde_json::to_string(&serde_json::json!({
                "schemaVersion": 1,
                "boundaryTurn": 3,
                "originalTurnEnd": 4,
                "phase": "staged"
            }))
            .unwrap(),
        )
        .unwrap();

        let store = Arc::new(SessionStore::with_roots(roots, None));
        let mut router = DaemonRouter::new();
        register_session_commands(&mut router, Arc::clone(&store));
        let events = DaemonEventBus::new(16);

        // Ghost session must NOT appear in sidebar list, and ACP binding must be restored.
        let listed = router
            .dispatch(
                "list_persisted_sessions",
                serde_json::json!({ "request": { "workspacePath": ws_dir.to_string_lossy() } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        let arr = listed.as_array().unwrap();
        assert_eq!(arr.len(), 1);
        assert_eq!(arr[0]["sessionId"], session_id);
        assert_eq!(arr[0]["agentType"], "acp:antigravity");
        assert_eq!(arr[0]["modelName"], "gemini-3.1-pro");

        // Loading turns skips corrupt turn-0001.json, filters out reverted turn-0003.json,
        // strips `resultForAssistant`, and truncates oversized tool result.
        let turns_val = router
            .dispatch(
                "load_session_turns",
                serde_json::json!({
                    "request": { "session_id": session_id, "workspace_path": ws_dir.to_string_lossy() }
                }),
                events,
            )
            .await
            .result
            .unwrap();
        let turns_arr = turns_val.as_array().unwrap();
        assert_eq!(turns_arr.len(), 2);
        assert_eq!(turns_arr[0]["turnId"], "t-0");
        assert_eq!(turns_arr[1]["turnId"], "t-2");
        let tool_res = &turns_arr[0]["modelRounds"][0]["toolItems"][0]["toolResult"];
        assert!(tool_res.get("resultForAssistant").is_none());
        let compacted_str = tool_res["result"].as_str().unwrap();
        assert!(compacted_str.chars().count() <= SESSION_VIEW_TOOL_RESULT_STRING_CHAR_LIMIT);
        assert!(compacted_str.ends_with(SESSION_VIEW_TRUNCATED_MARKER));

        // Legacy model selector "auto" -> "primary" for native sessions only.
        let mut native_meta = serde_json::from_value::<SessionMetadata>(serde_json::json!({
            "sessionId": "native-auto",
            "sessionName": "Legacy Native",
            "agentType": "primary",
            "modelName": "auto",
            "customMetadata": { "importedFrom": "codex", "sourceSessionId": "ext-1" }
        }))
        .unwrap();
        native_meta.normalize_read_compatibility();
        assert_eq!(native_meta.agent_type, "Standard");
        assert_eq!(native_meta.model_name, "primary");

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn catalog_query_orders_by_last_finished_not_last_active_and_ignores_touch_in_revision() {
        let root = std::env::temp_dir().join(format!(
            "flint-daemon-catalog-order-{}-{}",
            std::process::id(),
            now_unix_ms()
        ));
        let store = Arc::new(SessionStore::new(root.clone()));
        let mut router = DaemonRouter::new();
        register_session_commands(&mut router, Arc::clone(&store));
        let events = DaemonEventBus::new(16);

        let ws_id = "ws-order";
        let save = |sid: &str, name: &str, created: u64, last_active: u64, last_finished: Option<u64>| {
            serde_json::json!({
                "request": {
                    "workspaceId": ws_id,
                    "metadata": {
                        "sessionId": sid,
                        "sessionName": name,
                        "agentType": "acp:antigravity",
                        "modelName": "gemini-4-neon",
                        "createdAt": created,
                        "lastActiveAt": last_active,
                        "lastFinishedAt": last_finished,
                        "status": "active",
                        "tags": [],
                        "workspaceId": ws_id
                    }
                }
            })
        };

        // Old finished session that was clicked/touched recently (high lastActiveAt, old lastFinishedAt).
        assert!(router
            .dispatch("save_session_metadata", save("old-touched", "Old Touched", 1000, 9999, Some(1500)), events.clone())
            .await
            .error
            .is_none());
        // Genuinely recent finished session (lower lastActiveAt than old-touched, much newer lastFinishedAt).
        assert!(router
            .dispatch("save_session_metadata", save("recent-1", "Recent 1", 2000, 5000, Some(5000)), events.clone())
            .await
            .error
            .is_none());
        // Second genuinely recent finished session.
        assert!(router
            .dispatch("save_session_metadata", save("recent-2", "Recent 2", 3000, 4000, Some(4000)), events.clone())
            .await
            .error
            .is_none());

        let query = serde_json::json!({
            "workspaceId": ws_id,
            "ordering": "updated",
            "source": "openbitfun"
        });
        let page1 = router
            .dispatch(
                "list_persisted_sessions_page",
                serde_json::json!({ "request": { "workspaceId": ws_id, "limit": 2, "query": query } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        let ids1: Vec<&str> = page1["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["sessionId"].as_str().unwrap())
            .collect();
        assert_eq!(ids1, vec!["recent-1", "recent-2"]);
        let rev1 = page1["catalogRevision"].as_str().unwrap().to_string();
        let cursor1 = page1["nextCursor"].as_str().unwrap().to_string();

        // Touching a session updates lastActiveAt but must NOT invalidate catalogRevision or reset page 2.
        assert!(router
            .dispatch(
                "touch_session_activity",
                serde_json::json!({ "request": { "workspaceId": ws_id, "sessionId": "old-touched" } }),
                events.clone(),
            )
            .await
            .error
            .is_none());

        let page2 = router
            .dispatch(
                "list_persisted_sessions_page",
                serde_json::json!({
                    "request": {
                        "workspaceId": ws_id,
                        "limit": 2,
                        "cursor": cursor1,
                        "query": query
                    }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(page2["catalogRevision"].as_str().unwrap(), rev1);
        assert!(!page2["catalogReset"].as_bool().unwrap_or(false));
        let ids2: Vec<&str> = page2["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["sessionId"].as_str().unwrap())
            .collect();
        assert_eq!(ids2, vec!["old-touched"]);

        // `parse_create_session_input` preserves draft sessionId, modelName, and reasoningPreset.
        let (_scope, parsed) = parse_create_session_input(&serde_json::json!({
            "sessionId": "draft-1234",
            "sessionName": "New Session",
            "agentType": "Standard",
            "workspaceId": ws_id,
            "config": {
                "modelName": "gemini-4-neon",
                "reasoningPreset": "high"
            }
        }))
        .unwrap();
        assert_eq!(parsed.session_id.as_deref(), Some("draft-1234"));
        assert_eq!(parsed.model_name, "gemini-4-neon");
        assert_eq!(parsed.reasoning_preset.as_deref(), Some("high"));

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn fork_and_copy_acp_session_isolates_remote_binding_and_seeds_history() {
        let root = std::env::temp_dir().join(format!(
            "flint-daemon-acp-fork-{}-{}",
            std::process::id(),
            now_unix_ms()
        ));
        let roots = FlintStorageRoots::from_user_root(root.join("user"));
        let ws_dir = root.join("assistant");
        fs::create_dir_all(&ws_dir).unwrap();

        let ws_store = Arc::new(crate::workspace::WorkspaceStore::with_roots(roots.clone()));
        let ws_info = ws_store
            .open_path(ws_dir.to_string_lossy().as_ref())
            .await
            .unwrap();
        let store = Arc::new(SessionStore::with_roots(roots, Some(Arc::clone(&ws_store))));

        let mut router = DaemonRouter::new();
        register_session_commands(&mut router, Arc::clone(&store));
        let events = DaemonEventBus::new(16);

        let src_sid = "acp-src-session";
        let now = now_unix_ms();
        let src_meta = serde_json::json!({
            "sessionId": src_sid,
            "sessionName": "Antigravity Thread",
            "agentType": "acp:antigravity",
            "modelName": "gemini-4-neon",
            "createdAt": now - 10_000,
            "lastActiveAt": now - 5_000,
            "turnCount": 1,
            "messageCount": 2,
            "toolCallCount": 0,
            "status": "active",
            "workspaceId": ws_info.id,
            "workspacePath": ws_info.root_path,
            "customMetadata": {
                "sessionProvider": "acp",
                "acpClientId": "antigravity",
                "acpRemoteSessionId": "remote-conv-999",
                "acpResumeStrategy": "load",
                "acpLastResumeError": "stale",
                "acpPendingTurn": { "turnId": "t0" },
                "acpHistoryGap": true,
                "acpRestoreRequired": true,
                "acpHistoryRepairAttempt": 2,
                "acpRuntimeFromTurn": 0,
                "acpSessionOptions": {
                    "currentModelId": "gemini-4-neon",
                    "configOptions": [
                        { "id": "thought_level", "category": "thought_level", "currentValue": "high" }
                    ]
                }
            }
        });
        assert!(router
            .dispatch(
                "save_session_metadata",
                serde_json::json!({ "request": { "workspaceId": ws_info.id, "metadata": src_meta } }),
                events.clone(),
            )
            .await
            .error
            .is_none());

        let turn = serde_json::json!({
            "turnId": "turn-1",
            "turnIndex": 0,
            "sessionId": src_sid,
            "timestamp": now - 5_000,
            "kind": "user_dialog",
            "userMessage": { "id": "u1", "content": "hi", "timestamp": now - 5_000 },
            "modelRounds": [],
            "status": "completed"
        });
        assert!(router
            .dispatch(
                "save_session_turn",
                serde_json::json!({ "request": { "workspaceId": ws_info.id, "turnData": turn } }),
                events.clone(),
            )
            .await
            .error
            .is_none());

        let forked = router
            .dispatch(
                "fork_session",
                serde_json::json!({
                    "request": {
                        "workspaceId": ws_info.id,
                        "sourceSessionId": src_sid,
                        "sourceTurnId": "turn-1"
                    }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        let forked_id = forked["sessionId"].as_str().unwrap().to_string();

        let forked_meta = router
            .dispatch(
                "load_persisted_session_metadata",
                serde_json::json!({ "request": { "workspaceId": ws_info.id, "sessionId": forked_id } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        let custom = &forked_meta["customMetadata"];
        for stripped in [
            "acpRemoteSessionId",
            "acpResumeStrategy",
            "acpLastResumeError",
            "acpPendingTurn",
            "acpHistoryGap",
            "acpRestoreRequired",
            "acpHistoryRepairAttempt",
            "acpRuntimeFromTurn",
        ] {
            assert!(
                custom.get(stripped).is_none() || custom[stripped].is_null(),
                "expected {stripped} to be stripped from forked ACP metadata"
            );
        }
        assert_eq!(custom["acpDefaultModelId"], "gemini-4-neon");
        assert_eq!(custom["acpDefaultReasoningPreset"], "high");
        assert_eq!(custom["acpSeedHistoryContextPending"], true);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn build_usage_report_ignores_localhost_remote_ssh_host_for_local_sessions() {
        let mut meta: SessionMetadata = serde_json::from_value(serde_json::json!({
            "sessionId": "local-hist-1",
            "workspaceId": "local_ws_1",
            "workspacePath": "C:/Users/demo/project",
            "workspaceHostname": "localhost",
            "remoteSshHost": "localhost"
        }))
        .unwrap();
        let scope = SessionScope::default();

        let local_report = build_usage_report(&meta, &[], &scope, false);
        assert_eq!(local_report["workspace"]["kind"], "local");

        meta.remote_connection_id = Some("ssh-tunnel-2222".to_string());
        let tunnel_report = build_usage_report(&meta, &[], &scope, false);
        assert_eq!(tunnel_report["workspace"]["kind"], "remote_ssh");

        meta.remote_connection_id = None;
        meta.remote_ssh_host = Some("devbox-01".to_string());
        let remote_report = build_usage_report(&meta, &[], &scope, false);
        assert_eq!(remote_report["workspace"]["kind"], "remote_ssh");
    }

    #[tokio::test]
    async fn save_session_turn_updates_metadata_and_index_incrementally_with_exact_parity() {
        let root = std::env::temp_dir().join(format!(
            "flint-daemon-inc-save-{}-{}",
            std::process::id(),
            now_unix_ms()
        ));
        let roots = FlintStorageRoots::from_user_root(root.join("user"));
        let ws_dir = root.join("workspace");
        fs::create_dir_all(&ws_dir).unwrap();

        let ws_store = Arc::new(crate::workspace::WorkspaceStore::with_roots(roots.clone()));
        let ws_info = ws_store
            .open_path(ws_dir.to_string_lossy().as_ref())
            .await
            .unwrap();
        let store = Arc::new(SessionStore::with_roots(roots, Some(Arc::clone(&ws_store))));

        let mut router = DaemonRouter::new();
        register_session_commands(&mut router, Arc::clone(&store));
        let events = DaemonEventBus::new(16);
        let sid = "sess-inc-1";
        let now = now_unix_ms();

        // Seed 6 completed turns sequentially, then repeatedly update turn 5 in place
        // and verify incremental metadata + index.json match full-scan values exactly.
        for idx in 0..6usize {
            let turn = serde_json::json!({
                "turnId": format!("turn-{idx}"),
                "turnIndex": idx,
                "sessionId": sid,
                "timestamp": now + (idx as u64) * 1000,
                "endTime": now + (idx as u64) * 1000 + 500,
                "kind": "user_dialog",
                "userMessage": { "id": format!("u-{idx}"), "content": format!("Question {idx}"), "timestamp": now + (idx as u64) * 1000 },
                "modelRounds": [{
                    "id": format!("r-{idx}"),
                    "turnId": format!("turn-{idx}"),
                    "roundIndex": 0,
                    "timestamp": now + (idx as u64) * 1000 + 100,
                    "textItems": [{ "id": format!("t-{idx}"), "content": "answer", "isStreaming": false, "timestamp": now + (idx as u64) * 1000 + 200, "status": "completed", "orderIndex": 0 }],
                    "toolItems": [{ "id": format!("tool-{idx}"), "toolName": "read_file", "status": "completed", "timestamp": now + (idx as u64) * 1000 + 150, "orderIndex": 1 }],
                    "status": "completed"
                }],
                "status": "completed"
            });
            assert!(router
                .dispatch(
                    "save_session_turn",
                    serde_json::json!({ "request": { "workspaceId": ws_info.id, "turnData": turn } }),
                    events.clone(),
                )
                .await
                .error
                .is_none());
        }

        // Update turn 5 in place with an extra tool call (simulating streaming checkpoint -> completion)
        let updated_turn_5 = serde_json::json!({
            "turnId": "turn-5",
            "turnIndex": 5,
            "sessionId": sid,
            "timestamp": now + 5000,
            "endTime": now + 9000,
            "kind": "user_dialog",
            "userMessage": { "id": "u-5", "content": "Question 5", "timestamp": now + 5000 },
            "modelRounds": [{
                "id": "r-5",
                "turnId": "turn-5",
                "roundIndex": 0,
                "timestamp": now + 5100,
                "textItems": [{ "id": "t-5", "content": "updated answer", "isStreaming": false, "timestamp": now + 8000, "status": "completed", "orderIndex": 0 }],
                "toolItems": [
                    { "id": "tool-5a", "toolName": "read_file", "status": "completed", "timestamp": now + 5150, "orderIndex": 1 },
                    { "id": "tool-5b", "toolName": "grep", "status": "completed", "timestamp": now + 5200, "orderIndex": 2 }
                ],
                "status": "completed"
            }],
            "status": "completed"
        });
        assert!(router
            .dispatch(
                "save_session_turn",
                serde_json::json!({ "request": { "workspaceId": ws_info.id, "turnData": updated_turn_5 } }),
                events.clone(),
            )
            .await
            .error
            .is_none());

        let meta_val = router
            .dispatch(
                "load_persisted_session_metadata",
                serde_json::json!({ "request": { "workspaceId": ws_info.id, "sessionId": sid } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(meta_val["turnCount"], 6);
        assert_eq!(meta_val["toolCallCount"], 7);
        assert_eq!(meta_val["lastFinishedAt"], now + 9000);
        assert_eq!(meta_val["lastTurn"]["turnId"], "turn-5");
        assert_eq!(meta_val["lastTurn"]["turnIndex"], 5);
        assert_eq!(meta_val["sessionName"], "Question 0");

        // Verify incremental helper performs zero extra turn file reads on in-place update.
        let bucket_dir = store
            .locate_session_dir_async(&SessionScope::default(), sid)
            .await
            .unwrap()
            .unwrap()
            .dir;
        let mut meta_direct = read_session_metadata(&bucket_dir, sid).unwrap().unwrap();
        let prev_turn = read_turn_file(&session_turn_path(&bucket_dir, sid, 5)).unwrap();
        let mut next_turn = prev_turn.clone();
        next_turn.end_time = Some(now + 12_000);

        VIEW_TURN_READS.with(|n| n.set(0));
        let used_fast_path = try_refresh_metadata_incrementally(
            &bucket_dir,
            &mut meta_direct,
            &next_turn,
            Some(&prev_turn),
            false,
            now + 12_000,
        );
        assert!(used_fast_path, "expected O(1) incremental metadata fast path");
        assert_eq!(VIEW_TURN_READS.with(|n| n.get()), 0);
        assert_eq!(meta_direct.turn_count, 6);
        assert_eq!(meta_direct.tool_call_count, 7);
        assert_eq!(meta_direct.last_finished_at, Some(now + 12_000));

        // Verify index.json has exact metadata_file_count after upsert and delete.
        let index_before = read_stored_session_index(&bucket_dir).unwrap();
        assert_eq!(index_before.metadata_file_count, 1);
        assert_eq!(index_before.sessions.len(), 1);
        assert_eq!(index_before.sessions[0].tool_call_count, 7);

        assert!(router
            .dispatch(
                "delete_session",
                serde_json::json!({ "request": { "workspaceId": ws_info.id, "sessionId": sid } }),
                events.clone(),
            )
            .await
            .error
            .is_none());
        let index_after = read_stored_session_index(&bucket_dir).unwrap();
        assert_eq!(index_after.metadata_file_count, 0);
        assert!(index_after.sessions.is_empty());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_kernel_session_dir_finds_nested_subagent_directory() {
        let root = std::env::temp_dir().join(format!(
            "flint-subagent-kernel-dir-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let parent_id = "parent-session-1";
        let child_id = "flint-subagent-0123456789abcdef0123456789abcdef";
        let nested = root.join(parent_id).join("subagents").join(child_id);
        fs::create_dir_all(&nested).unwrap();

        // Fast path via parentSessionId hint.
        let via_hint = resolve_kernel_session_dir(Some(&root), child_id, Some(parent_id));
        assert_eq!(via_hint.as_deref(), Some(nested.as_path()));

        // Fallback scan when parent hint is absent.
        let via_scan = resolve_kernel_session_dir(Some(&root), child_id, None);
        assert_eq!(via_scan.as_deref(), Some(nested.as_path()));

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn delete_session_refuses_active_session_and_parent_with_running_child() {
        let root = fresh_temp_root("delete-active-subtree");
        let store = SessionStore::new(root.clone());
        let events = DaemonEventBus::new(16);
        let scope = SessionScope {
            workspace_id: Some("ws-delete-guard".to_string()),
            ..Default::default()
        };
        let bucket = store
            .resolve_storage_directory(scope.workspace_id.as_deref(), None, None)
            .await
            .unwrap();

        let parent_meta = serde_json::json!({
            "schema_version": 2,
            "sessionId": "parent-idle",
            "sessionName": "Parent Idle",
            "agentType": "Standard",
            "sessionKind": "standard",
            "modelName": "gpt-5",
            "createdAt": 1000,
            "lastActiveAt": 1000,
            "status": "active",
            "workspaceId": "ws-delete-guard",
        });
        let child_meta = serde_json::json!({
            "schema_version": 2,
            "sessionId": "child-running",
            "sessionName": "Child Running",
            "agentType": "Standard",
            "sessionKind": "standard",
            "modelName": "gpt-5",
            "createdAt": 1001,
            "lastActiveAt": 1001,
            "status": "active",
            "workspaceId": "ws-delete-guard",
            "sessionRelationship": {
                "kind": "btw",
                "parentSessionId": "parent-idle"
            },
            "lastTurn": {
                "turnId": "t-1",
                "turnIndex": 0,
                "status": "inprogress"
            }
        });
        fs::create_dir_all(bucket.join("parent-idle")).unwrap();
        fs::write(
            bucket.join("parent-idle").join("metadata.json"),
            serde_json::to_vec(&parent_meta).unwrap(),
        )
        .unwrap();
        fs::create_dir_all(bucket.join("child-running")).unwrap();
        fs::write(
            bucket.join("child-running").join("metadata.json"),
            serde_json::to_vec(&child_meta).unwrap(),
        )
        .unwrap();

        // Direct delete of running child is rejected.
        let child_err = store
            .delete_session(scope.clone(), "child-running", &events)
            .await
            .expect_err("running child delete must be rejected");
        assert!(child_err.contains("active running session"));
        assert!(bucket.join("child-running").join("metadata.json").exists());

        // Cascade-risk delete of idle parent with running child is rejected.
        let parent_err = store
            .delete_session(scope.clone(), "parent-idle", &events)
            .await
            .expect_err("parent with running child must be rejected");
        assert!(parent_err.contains("child-running"));
        assert!(bucket.join("parent-idle").join("metadata.json").exists());
        assert!(bucket.join("child-running").join("metadata.json").exists());

        // Once child finishes, parent deletion succeeds cleanly.
        let mut child_done = child_meta.clone();
        child_done["lastTurn"]["status"] = serde_json::json!("completed");
        fs::write(
            bucket.join("child-running").join("metadata.json"),
            serde_json::to_vec(&child_done).unwrap(),
        )
        .unwrap();
        store
            .delete_session(scope, "parent-idle", &events)
            .await
            .expect("idle parent with completed child can be deleted");
        assert!(!bucket.join("parent-idle").exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn delete_session_subtree_rejects_active_parent_with_idle_child_and_expanded_subtree() {
        let root = fresh_temp_root("delete-subtree-atomic");
        let store = SessionStore::new(root.clone());
        let events = DaemonEventBus::new(16);
        let scope = SessionScope {
            workspace_id: Some("ws-subtree-atomic".to_string()),
            ..Default::default()
        };
        let bucket = store
            .resolve_storage_directory(scope.workspace_id.as_deref(), None, None)
            .await
            .unwrap();

        let write_meta = |sid: &str, value: serde_json::Value| {
            fs::create_dir_all(bucket.join(sid)).unwrap();
            fs::write(
                bucket.join(sid).join("metadata.json"),
                serde_json::to_vec(&value).unwrap(),
            )
            .unwrap();
        };

        // Parent becomes active AFTER confirmation while both a modern relationship child
        // and a legacy customMetadata.parentSessionId child are idle.
        write_meta(
            "root-active-now",
            serde_json::json!({
                "schema_version": 2,
                "sessionId": "root-active-now",
                "sessionName": "Root Active Now",
                "agentType": "Standard",
                "sessionKind": "standard",
                "modelName": "gpt-5",
                "createdAt": 1000,
                "lastActiveAt": 1000,
                "status": "active",
                "workspaceId": "ws-subtree-atomic",
                "lastTurn": { "turnId": "t-p", "turnIndex": 0, "status": "inprogress" }
            }),
        );
        write_meta(
            "child-idle-rel",
            serde_json::json!({
                "schema_version": 2,
                "sessionId": "child-idle-rel",
                "sessionName": "Idle Rel Child",
                "agentType": "Standard",
                "sessionKind": "standard",
                "modelName": "gpt-5",
                "createdAt": 1001,
                "lastActiveAt": 1001,
                "status": "active",
                "workspaceId": "ws-subtree-atomic",
                "sessionRelationship": { "kind": "btw", "parentSessionId": "root-active-now" }
            }),
        );
        write_meta(
            "child-idle-legacy",
            serde_json::json!({
                "schema_version": 2,
                "sessionId": "child-idle-legacy",
                "sessionName": "Idle Legacy Child",
                "agentType": "Standard",
                "sessionKind": "standard",
                "modelName": "gpt-5",
                "createdAt": 1002,
                "lastActiveAt": 1002,
                "status": "active",
                "workspaceId": "ws-subtree-atomic",
                "customMetadata": { "parentSessionId": "root-active-now" }
            }),
        );

        let err = store
            .delete_session_subtree(
                scope.clone(),
                "root-active-now",
                Some(&[
                    "root-active-now".to_string(),
                    "child-idle-rel".to_string(),
                    "child-idle-legacy".to_string(),
                ]),
                &events,
            )
            .await
            .expect_err("active parent must reject entire subtree without deleting idle children");
        assert!(err.contains("root-active-now"));
        assert!(bucket.join("root-active-now").join("metadata.json").exists());
        assert!(bucket.join("child-idle-rel").join("metadata.json").exists());
        assert!(bucket.join("child-idle-legacy").join("metadata.json").exists());

        // Mark parent completed, then test expanded subtree guard: caller only confirmed
        // root + child-idle-rel, while child-idle-legacy exists -> MUST refuse deletion.
        write_meta(
            "root-active-now",
            serde_json::json!({
                "schema_version": 2,
                "sessionId": "root-active-now",
                "sessionName": "Root Completed",
                "agentType": "Standard",
                "sessionKind": "standard",
                "modelName": "gpt-5",
                "createdAt": 1000,
                "lastActiveAt": 1000,
                "status": "active",
                "workspaceId": "ws-subtree-atomic",
                "lastTurn": { "turnId": "t-p", "turnIndex": 0, "status": "completed" }
            }),
        );
        let expand_err = store
            .delete_session_subtree(
                scope.clone(),
                "root-active-now",
                Some(&["root-active-now".to_string(), "child-idle-rel".to_string()]),
                &events,
            )
            .await
            .expect_err("expanded subtree beyond confirmed IDs must be rejected");
        assert!(expand_err.contains("expanded since confirmation"));
        assert!(bucket.join("child-idle-legacy").join("metadata.json").exists());

        // With all 3 IDs confirmed and all idle, atomic subtree delete removes all 3.
        let deleted = store
            .delete_session_subtree(
                scope,
                "root-active-now",
                Some(&[
                    "root-active-now".to_string(),
                    "child-idle-rel".to_string(),
                    "child-idle-legacy".to_string(),
                ]),
                &events,
            )
            .await
            .expect("confirmed idle subtree should delete atomically");
        assert!(!deleted.missing);
        assert_eq!(deleted.deleted_ids.len(), 3);
        assert!(!bucket.join("root-active-now").exists());
        assert!(!bucket.join("child-idle-rel").exists());
        assert!(!bucket.join("child-idle-legacy").exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn explicit_workspace_writes_never_fall_back_to_other_assistant_bucket() {
        let root = fresh_temp_root("strict-bucket-writes");
        let roots = FlintStorageRoots::from_user_root(root.join("user"));
        let ws_store = Arc::new(crate::workspace::WorkspaceStore::with_roots(roots.clone()));
        let ws_a = ws_store
            .create_assistant_workspace(Some("Assistant A"), None, None)
            .await
            .unwrap();
        let ws_b = ws_store
            .create_assistant_workspace(Some("Assistant B"), None, None)
            .await
            .unwrap();
        let store = SessionStore::with_roots(roots, Some(Arc::clone(&ws_store)));
        let events = DaemonEventBus::new(16);

        let bucket_a = store
            .resolve_storage_directory(Some(&ws_a.id), Some(&ws_a.root_path), None)
            .await
            .unwrap();
        let bucket_b = store
            .resolve_storage_directory(Some(&ws_b.id), Some(&ws_b.root_path), None)
            .await
            .unwrap();

        for (ws_ref, bkt) in [(&ws_a, &bucket_a), (&ws_b, &bucket_b)] {
            fs::create_dir_all(bkt.join("session-X")).unwrap();
            fs::write(
                bkt.join("session-X").join("metadata.json"),
                serde_json::to_vec(&serde_json::json!({
                    "schema_version": 2,
                    "sessionId": "session-X",
                    "sessionName": "Shared Session X",
                    "agentType": "Standard",
                    "sessionKind": "standard",
                    "modelName": "gpt-5",
                    "createdAt": 1000,
                    "lastActiveAt": 1000,
                    "status": "active",
                    "workspaceId": ws_ref.id,
                    "workspacePath": ws_ref.root_path,
                }))
                .unwrap(),
            )
            .unwrap();
        }

        let scope_a = SessionScope {
            workspace_id: Some(ws_a.id.clone()),
            ..Default::default()
        };
        let scope_b = SessionScope {
            workspace_id: Some(ws_b.id.clone()),
            ..Default::default()
        };

        // 1. Delete A's session-X -> succeeds, B's session-X remains intact.
        let first_del = store
            .delete_session_subtree(scope_a.clone(), "session-X", None, &events)
            .await
            .expect("delete A's session-X");
        assert!(!first_del.missing);
        assert_eq!(first_del.deleted_ids, vec!["session-X"]);
        assert!(!bucket_a.join("session-X").exists());
        assert!(bucket_b.join("session-X").join("metadata.json").exists());

        // 2. Second delete targeting A's session-X -> returns Missing and MUST NOT touch B.
        let second_del = store
            .delete_session_subtree(scope_a.clone(), "session-X", None, &events)
            .await
            .expect("second delete on A should return missing");
        assert!(second_del.missing);
        assert!(second_del.deleted_ids.is_empty());
        assert!(bucket_b.join("session-X").join("metadata.json").exists());

        // 3. Archive targeting A's already-deleted session-X -> returns Missing and MUST NOT archive B.
        let archive_a = store
            .set_session_archived_if_inactive(
                scope_a,
                "session-X",
                true,
                Arc::new(|_| Ok(false)),
            )
            .await
            .expect("archive call returns Missing outcome");
        assert_eq!(archive_a, ArchiveTransition::Missing);
        let meta_b = store
            .load_session_metadata(scope_b, "session-X")
            .await
            .unwrap()
            .expect("B's session-X must remain untouched");
        assert_eq!(meta_b.status, SessionStatus::Active);

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn archive_and_delete_fail_closed_when_active_guard_errors() {
        let root = fresh_temp_root("fail-closed-guard");
        let store = SessionStore::new(root.clone());
        store.attach_active_session_guard(Arc::new(|_sid| {
            Err("super-agent delegation db unavailable".to_string())
        }));
        let events = DaemonEventBus::new(16);
        let scope = SessionScope {
            workspace_id: Some("ws-fail-closed".to_string()),
            ..Default::default()
        };
        let bucket = store
            .resolve_storage_directory(scope.workspace_id.as_deref(), None, None)
            .await
            .unwrap();
        fs::create_dir_all(bucket.join("sess-idle")).unwrap();
        fs::write(
            bucket.join("sess-idle").join("metadata.json"),
            serde_json::to_vec(&serde_json::json!({
                "schema_version": 2,
                "sessionId": "sess-idle",
                "sessionName": "Idle Session",
                "agentType": "Standard",
                "sessionKind": "standard",
                "modelName": "gpt-5",
                "createdAt": 1000,
                "lastActiveAt": 1000,
                "status": "active",
                "workspaceId": "ws-fail-closed",
            }))
            .unwrap(),
        )
        .unwrap();

        let archive_err = store
            .set_session_archived(scope.clone(), "sess-idle", true)
            .await
            .expect_err("archive must fail closed when active guard errors");
        assert!(archive_err.contains("delegation db unavailable"));

        let delete_err = store
            .delete_session_subtree(scope.clone(), "sess-idle", None, &events)
            .await
            .expect_err("delete must fail closed when active guard errors");
        assert!(delete_err.contains("delegation db unavailable"));

        let meta = store
            .load_session_metadata(scope, "sess-idle")
            .await
            .unwrap()
            .expect("session must remain intact on disk");
        assert_eq!(meta.status, SessionStatus::Active);

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn delete_session_subtree_handles_archived_and_subagent_children_and_blocks_if_active() {
        let root = fresh_temp_root("subtree-archived-subagent");
        let store = SessionStore::new(root.clone());
        let events = DaemonEventBus::new(16);
        let scope = SessionScope {
            workspace_id: Some("ws-hidden-children".to_string()),
            ..Default::default()
        };
        let bucket = store
            .resolve_storage_directory(scope.workspace_id.as_deref(), None, None)
            .await
            .unwrap();
        let write_meta = |sid: &str, value: serde_json::Value| {
            fs::create_dir_all(bucket.join(sid)).unwrap();
            fs::write(
                bucket.join(sid).join("metadata.json"),
                serde_json::to_vec(&value).unwrap(),
            )
            .unwrap();
        };

        write_meta(
            "parent-root",
            serde_json::json!({
                "schema_version": 2,
                "sessionId": "parent-root",
                "sessionName": "Parent",
                "agentType": "Standard",
                "sessionKind": "standard",
                "modelName": "gpt-5",
                "createdAt": 1000,
                "lastActiveAt": 1000,
                "status": "active",
                "workspaceId": "ws-hidden-children",
            }),
        );
        write_meta(
            "child-archived",
            serde_json::json!({
                "schema_version": 2,
                "sessionId": "child-archived",
                "sessionName": "Archived Child",
                "agentType": "Standard",
                "sessionKind": "standard",
                "modelName": "gpt-5",
                "createdAt": 1001,
                "lastActiveAt": 1001,
                "status": "archived",
                "workspaceId": "ws-hidden-children",
                "sessionRelationship": { "kind": "btw", "parentSessionId": "parent-root" }
            }),
        );
        write_meta(
            "child-subagent",
            serde_json::json!({
                "schema_version": 2,
                "sessionId": "child-subagent",
                "sessionName": "Subagent Child",
                "agentType": "Standard",
                "sessionKind": "subagent",
                "modelName": "gpt-5",
                "createdAt": 1002,
                "lastActiveAt": 1002,
                "status": "active",
                "workspaceId": "ws-hidden-children",
                "sessionRelationship": { "kind": "subagent", "parentSessionId": "parent-root" },
                "lastTurn": { "turnId": "t-sub", "turnIndex": 0, "status": "inprogress" }
            }),
        );

        let all_expected = vec![
            "parent-root".to_string(),
            "child-archived".to_string(),
            "child-subagent".to_string(),
        ];
        // Active hidden subagent child must reject whole-subtree deletion.
        let active_err = store
            .delete_session_subtree(scope.clone(), "parent-root", Some(&all_expected), &events)
            .await
            .expect_err("active subagent child must block parent subtree delete");
        assert!(active_err.contains("child-subagent"));
        assert!(bucket.join("parent-root").exists());
        assert!(bucket.join("child-archived").exists());
        assert!(bucket.join("child-subagent").exists());

        // Once hidden subagent finishes, supplying full expected_session_ids deletes entire subtree cleanly.
        write_meta(
            "child-subagent",
            serde_json::json!({
                "schema_version": 2,
                "sessionId": "child-subagent",
                "sessionName": "Subagent Child",
                "agentType": "Standard",
                "sessionKind": "subagent",
                "modelName": "gpt-5",
                "createdAt": 1002,
                "lastActiveAt": 1002,
                "status": "active",
                "workspaceId": "ws-hidden-children",
                "sessionRelationship": { "kind": "subagent", "parentSessionId": "parent-root" },
                "lastTurn": { "turnId": "t-sub", "turnIndex": 0, "status": "completed" }
            }),
        );
        let res = store
            .delete_session_subtree(scope, "parent-root", Some(&all_expected), &events)
            .await
            .expect("idle parent with archived + subagent children should delete cleanly");
        assert_eq!(res.deleted_ids.len(), 3);
        assert!(!bucket.join("parent-root").exists());
        assert!(!bucket.join("child-archived").exists());
        assert!(!bucket.join("child-subagent").exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn delete_session_subtree_aligns_expected_ids_with_real_list_persisted_sessions() {
        let root = fresh_temp_root("subtree-real-list-alignment");
        let store = SessionStore::new(root.clone());
        let events = DaemonEventBus::new(16);
        let scope = SessionScope {
            workspace_id: Some("ws-real-list-align".to_string()),
            ..Default::default()
        };
        let bucket = store
            .resolve_storage_directory(scope.workspace_id.as_deref(), None, None)
            .await
            .unwrap();
        let write_meta = |sid: &str, value: serde_json::Value| {
            fs::create_dir_all(bucket.join(sid)).unwrap();
            fs::write(
                bucket.join(sid).join("metadata.json"),
                serde_json::to_vec(&value).unwrap(),
            )
            .unwrap();
        };

        write_meta(
            "parent-root",
            serde_json::json!({
                "schema_version": 2,
                "sessionId": "parent-root",
                "sessionName": "Parent Root",
                "agentType": "Standard",
                "sessionKind": "standard",
                "modelName": "gpt-5",
                "createdAt": 1000,
                "lastActiveAt": 1000,
                "status": "active",
                "turnCount": 1,
                "messageCount": 2,
                "workspaceId": "ws-real-list-align",
            }),
        );
        write_meta(
            "child-archived",
            serde_json::json!({
                "schema_version": 2,
                "sessionId": "child-archived",
                "sessionName": "Archived Child",
                "agentType": "Standard",
                "sessionKind": "standard",
                "modelName": "gpt-5",
                "createdAt": 1001,
                "lastActiveAt": 1001,
                "status": "archived",
                "turnCount": 1,
                "messageCount": 2,
                "workspaceId": "ws-real-list-align",
                "sessionRelationship": { "kind": "btw", "parentSessionId": "parent-root" }
            }),
        );
        write_meta(
            "child-subagent",
            serde_json::json!({
                "schema_version": 2,
                "sessionId": "child-subagent",
                "sessionName": "Hidden Subagent Child",
                "agentType": "Standard",
                "sessionKind": "subagent",
                "modelName": "gpt-5",
                "createdAt": 1002,
                "lastActiveAt": 1002,
                "status": "active",
                "turnCount": 1,
                "messageCount": 2,
                "workspaceId": "ws-real-list-align",
                "sessionRelationship": { "kind": "subagent", "parentSessionId": "parent-root" },
                "lastTurn": { "turnId": "t-sub", "turnIndex": 0, "status": "inprogress" }
            }),
        );

        // Build expected_session_ids from the REAL `list_persisted_sessions` API (not fabricated):
        // it naturally contains `parent-root` and `child-archived`, while omitting hidden `child-subagent`.
        let initial_listed: Vec<String> = store
            .list_persisted_sessions(scope.clone())
            .await
            .unwrap()
            .into_iter()
            .map(|m| m.session_id)
            .collect();
        assert!(initial_listed.contains(&"parent-root".to_string()));
        assert!(initial_listed.contains(&"child-archived".to_string()));
        assert!(
            !initial_listed.contains(&"child-subagent".to_string()),
            "real list_persisted_sessions must hide subagent sessions"
        );

        // 1. Active hidden subagent MUST still reject the entire subtree deletion.
        let active_err = store
            .delete_session_subtree(scope.clone(), "parent-root", Some(&initial_listed), &events)
            .await
            .expect_err("active hidden subagent must still block parent subtree delete");
        assert!(active_err.contains("child-subagent"));
        assert!(bucket.join("parent-root").exists());
        assert!(bucket.join("child-archived").exists());
        assert!(bucket.join("child-subagent").exists());

        // Mark hidden subagent idle, then add a new unconfirmed visible child session.
        write_meta(
            "child-subagent",
            serde_json::json!({
                "schema_version": 2,
                "sessionId": "child-subagent",
                "sessionName": "Hidden Subagent Child",
                "agentType": "Standard",
                "sessionKind": "subagent",
                "modelName": "gpt-5",
                "createdAt": 1002,
                "lastActiveAt": 1002,
                "status": "active",
                "turnCount": 1,
                "messageCount": 2,
                "workspaceId": "ws-real-list-align",
                "sessionRelationship": { "kind": "subagent", "parentSessionId": "parent-root" },
                "lastTurn": { "turnId": "t-sub", "turnIndex": 0, "status": "completed" }
            }),
        );
        write_meta(
            "child-new-visible",
            serde_json::json!({
                "schema_version": 2,
                "sessionId": "child-new-visible",
                "sessionName": "New Visible Child",
                "agentType": "Standard",
                "sessionKind": "standard",
                "modelName": "gpt-5",
                "createdAt": 1003,
                "lastActiveAt": 1003,
                "status": "active",
                "turnCount": 1,
                "messageCount": 2,
                "workspaceId": "ws-real-list-align",
                "sessionRelationship": { "kind": "btw", "parentSessionId": "parent-root" }
            }),
        );

        // 3. Unconfirmed visible child MUST still trigger `expanded since confirmation`.
        let expand_err = store
            .delete_session_subtree(scope.clone(), "parent-root", Some(&initial_listed), &events)
            .await
            .expect_err("new visible child beyond confirmed list must still be rejected");
        assert!(expand_err.contains("expanded since confirmation"));
        assert!(expand_err.contains("child-new-visible"));
        assert!(bucket.join("parent-root").exists());
        assert!(bucket.join("child-new-visible").exists());

        // 2. After refreshing expected_session_ids from REAL `list_persisted_sessions` (still
        //    omitting hidden `child-subagent`), atomic subtree delete succeeds and removes all 4.
        let refreshed_listed: Vec<String> = store
            .list_persisted_sessions(scope.clone())
            .await
            .unwrap()
            .into_iter()
            .map(|m| m.session_id)
            .collect();
        assert!(refreshed_listed.contains(&"child-new-visible".to_string()));
        assert!(!refreshed_listed.contains(&"child-subagent".to_string()));

        let deleted = store
            .delete_session_subtree(scope, "parent-root", Some(&refreshed_listed), &events)
            .await
            .expect("idle subtree with hidden subagent must delete cleanly using real listed IDs");
        assert!(!deleted.missing);
        assert_eq!(deleted.deleted_ids.len(), 4);
        assert!(!bucket.join("parent-root").exists());
        assert!(!bucket.join("child-archived").exists());
        assert!(!bucket.join("child-subagent").exists());
        assert!(!bucket.join("child-new-visible").exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn set_session_archived_if_inactive_rejects_parent_with_active_descendant() {
        let root = fresh_temp_root("archive-active-descendant");
        let store = SessionStore::new(root.clone());
        let scope = SessionScope {
            workspace_id: Some("ws-archive-subtree".to_string()),
            ..Default::default()
        };
        let bucket = store
            .resolve_storage_directory(scope.workspace_id.as_deref(), None, None)
            .await
            .unwrap();
        let write_meta = |sid: &str, value: serde_json::Value| {
            fs::create_dir_all(bucket.join(sid)).unwrap();
            fs::write(
                bucket.join(sid).join("metadata.json"),
                serde_json::to_vec(&value).unwrap(),
            )
            .unwrap();
        };

        write_meta(
            "parent-idle",
            serde_json::json!({
                "schema_version": 2,
                "sessionId": "parent-idle",
                "sessionName": "Parent Idle",
                "agentType": "Standard",
                "sessionKind": "standard",
                "modelName": "gpt-5",
                "createdAt": 1000,
                "lastActiveAt": 1000,
                "status": "active",
                "workspaceId": "ws-archive-subtree",
            }),
        );
        write_meta(
            "grandchild-running",
            serde_json::json!({
                "schema_version": 2,
                "sessionId": "grandchild-running",
                "sessionName": "Child Running",
                "agentType": "Standard",
                "sessionKind": "standard",
                "modelName": "gpt-5",
                "createdAt": 1001,
                "lastActiveAt": 1001,
                "status": "active",
                "workspaceId": "ws-archive-subtree",
                "customMetadata": { "parentSessionId": "parent-idle" },
                "lastTurn": { "turnId": "t-1", "turnIndex": 0, "status": "inprogress" }
            }),
        );

        let outcome = store
            .set_session_archived_if_inactive(
                scope.clone(),
                "parent-idle",
                true,
                Arc::new(|_| Ok(false)),
            )
            .await
            .expect("returns SkippedActive without error");
        assert_eq!(outcome, ArchiveTransition::SkippedActive);
        assert!(store
            .set_session_archived(scope.clone(), "parent-idle", true)
            .await
            .is_err());

        // Mark child completed on disk, but keep it active via extra_active_check -> still SkippedActive.
        write_meta(
            "grandchild-running",
            serde_json::json!({
                "schema_version": 2,
                "sessionId": "grandchild-running",
                "sessionName": "Child Running",
                "agentType": "Standard",
                "sessionKind": "standard",
                "modelName": "gpt-5",
                "createdAt": 1001,
                "lastActiveAt": 1001,
                "status": "active",
                "workspaceId": "ws-archive-subtree",
                "customMetadata": { "parentSessionId": "parent-idle" },
                "lastTurn": { "turnId": "t-1", "turnIndex": 0, "status": "completed" }
            }),
        );
        let guarded = store
            .set_session_archived_if_inactive(
                scope.clone(),
                "parent-idle",
                true,
                Arc::new(|sid| Ok(sid == "grandchild-running")),
            )
            .await
            .unwrap();
        assert_eq!(guarded, ArchiveTransition::SkippedActive);

        // Once descendant is completely idle, archiving succeeds.
        let archived = store
            .set_session_archived_if_inactive(
                scope.clone(),
                "parent-idle",
                true,
                Arc::new(|_| Ok(false)),
            )
            .await
            .unwrap();
        assert_eq!(archived, ArchiveTransition::Updated);

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn bulk_archive_and_delete_all_archived_respect_live_guard_and_fail_closed() {
        let root = fresh_temp_root("bulk-rpc-live-guard");
        let guard_mode = Arc::new(std::sync::atomic::AtomicU8::new(0));
        let store = SessionStore::new(root.clone());
        let mode_clone = Arc::clone(&guard_mode);
        store.attach_active_session_guard(Arc::new(move |sid| match mode_clone.load(std::sync::atomic::Ordering::SeqCst) {
            0 => Ok(sid == "live-guarded" || sid == "archived-live-child"),
            _ => Err("live guard backend unreachable".to_string()),
        }));
        let events = DaemonEventBus::new(16);
        let scope = SessionScope {
            workspace_id: Some("ws-bulk-guard".to_string()),
            ..Default::default()
        };
        let bucket = store
            .resolve_storage_directory(scope.workspace_id.as_deref(), None, None)
            .await
            .unwrap();
        let write_meta = |sid: &str, value: serde_json::Value| {
            fs::create_dir_all(bucket.join(sid)).unwrap();
            fs::write(
                bucket.join(sid).join("metadata.json"),
                serde_json::to_vec(&value).unwrap(),
            )
            .unwrap();
        };

        // Visible standard sessions for archive_all_sessions:
        // 1. idle-ok -> should archive
        // 2. live-guarded -> active via live guard, must be skipped
        // 3. parent-of-active -> child is inprogress, must be skipped
        for (sid, status, extra) in [
            ("idle-ok", "active", serde_json::json!({})),
            ("live-guarded", "active", serde_json::json!({})),
            ("parent-of-active", "active", serde_json::json!({})),
            (
                "child-inprogress",
                "active",
                serde_json::json!({
                    "sessionRelationship": { "kind": "btw", "parentSessionId": "parent-of-active" },
                    "lastTurn": { "turnId": "t-c", "turnIndex": 0, "status": "inprogress" }
                }),
            ),
            ("archived-idle", "archived", serde_json::json!({})),
            ("archived-parent-of-live", "archived", serde_json::json!({})),
            (
                "archived-live-child",
                "archived",
                serde_json::json!({
                    "sessionRelationship": { "kind": "btw", "parentSessionId": "archived-parent-of-live" }
                }),
            ),
        ] {
            let mut obj = serde_json::json!({
                "schema_version": 2,
                "sessionId": sid,
                "sessionName": sid,
                "agentType": "Standard",
                "sessionKind": "standard",
                "modelName": "gpt-5",
                "createdAt": 1000,
                "lastActiveAt": 1000,
                "status": status,
                "workspaceId": "ws-bulk-guard",
                "turnCount": 1,
                "messageCount": 2,
            });
            if let Some(map) = extra.as_object() {
                for (k, v) in map {
                    obj[k] = v.clone();
                }
            }
            write_meta(sid, obj);
        }

        // archive_all_sessions must only archive `idle-ok` and skip active/guarded ones.
        let archived_count = store.archive_all_sessions(scope.clone()).await.unwrap();
        assert_eq!(archived_count, 1);
        assert_eq!(
            store.load_session_metadata(scope.clone(), "idle-ok").await.unwrap().unwrap().status,
            SessionStatus::Archived
        );
        assert_eq!(
            store.load_session_metadata(scope.clone(), "live-guarded").await.unwrap().unwrap().status,
            SessionStatus::Active
        );
        assert_eq!(
            store.load_session_metadata(scope.clone(), "parent-of-active").await.unwrap().unwrap().status,
            SessionStatus::Active
        );

        // delete_all_archived_sessions must delete `archived-idle` + `idle-ok`, but skip
        // `archived-live-child` and `archived-parent-of-live`.
        let deleted = store
            .delete_all_archived_sessions(scope.clone(), &events)
            .await
            .unwrap();
        assert_eq!(deleted, vec!["archived-idle", "idle-ok"]);
        assert!(bucket.join("archived-parent-of-live").exists());
        assert!(bucket.join("archived-live-child").exists());

        // When live guard errors, both archive_all_sessions and delete_all_archived_sessions
        // must fail closed with zero mutations.
        guard_mode.store(1, std::sync::atomic::Ordering::SeqCst);
        let archive_err = store
            .archive_all_sessions(scope.clone())
            .await
            .expect_err("archive_all_sessions must fail closed on guard error");
        assert!(archive_err.contains("live guard backend unreachable"));
        let delete_err = store
            .delete_all_archived_sessions(scope.clone(), &events)
            .await
            .expect_err("delete_all_archived_sessions must fail closed on guard error");
        assert!(delete_err.contains("live guard backend unreachable"));
        assert!(bucket.join("archived-parent-of-live").exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn corrupted_metadata_blocks_subtree_delete_and_archive_fail_closed() {
        let root = fresh_temp_root("corrupt-metadata-fail-closed");
        let store = SessionStore::new(root.clone());
        let events = DaemonEventBus::new(16);
        let scope = SessionScope {
            workspace_id: Some("ws-corrupt".to_string()),
            ..Default::default()
        };
        let bucket = store
            .resolve_storage_directory(scope.workspace_id.as_deref(), None, None)
            .await
            .unwrap();
        fs::create_dir_all(bucket.join("parent-clean")).unwrap();
        fs::write(
            bucket.join("parent-clean").join("metadata.json"),
            serde_json::to_vec(&serde_json::json!({
                "schema_version": 2,
                "sessionId": "parent-clean",
                "sessionName": "Clean Parent",
                "agentType": "Standard",
                "sessionKind": "standard",
                "modelName": "gpt-5",
                "createdAt": 1000,
                "lastActiveAt": 1000,
                "status": "active",
                "workspaceId": "ws-corrupt",
            }))
            .unwrap(),
        )
        .unwrap();
        // Corrupted metadata in sibling/child session directory must NOT be silently ignored.
        fs::create_dir_all(bucket.join("corrupt-child")).unwrap();
        fs::write(
            bucket.join("corrupt-child").join("metadata.json"),
            b"{ not valid json !!!",
        )
        .unwrap();

        let del_err = store
            .delete_session_subtree(
                scope.clone(),
                "parent-clean",
                Some(&["parent-clean".to_string()]),
                &events,
            )
            .await
            .expect_err("corrupted metadata must block destructive subtree delete");
        assert!(del_err.contains("corrupt-child"));
        assert!(bucket.join("parent-clean").join("metadata.json").exists());

        let arch_err = store
            .set_session_archived(scope, "parent-clean", true)
            .await
            .expect_err("corrupted metadata must block archive");
        assert!(arch_err.contains("corrupt-child"));

        let _ = fs::remove_dir_all(&root);
    }

    /// Unit guard coverage for `acp_session_created_new`.
    /// End-to-end coverage with a real attached `DaemonAcpBridge` lives in
    /// `acp_bridge::chief_delivery_tests::acp_create_session_created_new_guard_and_auto_follow`.
    #[test]
    fn acp_session_created_new_guard_unit() {
        assert!(acp_session_created_new(
            None,
            "acp_mock_new",
            false,
            &serde_json::json!({ "sessionId": "acp_mock_new" })
        ));
        assert!(!acp_session_created_new(
            Some("acp_mock_old"),
            "acp_mock_old",
            true,
            &serde_json::json!({ "sessionId": "acp_mock_old" })
        ));
        assert!(acp_session_created_new(
            Some("acp_mock_old"),
            "acp_mock_brand_new",
            true,
            &serde_json::json!({ "sessionId": "acp_mock_brand_new" })
        ));
        assert!(!acp_session_created_new(
            Some("acp_mock_old"),
            "acp_mock_old",
            false,
            &serde_json::json!({ "sessionId": "acp_mock_old", "createdNew": false })
        ));
    }
}
