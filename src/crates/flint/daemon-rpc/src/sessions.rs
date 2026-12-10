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
use compaction::project_kernel_compactions;
pub(crate) use compaction::compression_counts;

use crate::chat_ai::BoundedLruMap;
use crate::config::{
    atomic_write_json, legacy_local_workspace_sessions_dir, legacy_remote_workspace_sessions_dir,
    local_workspace_runtime_key_for_path, normalize_remote_workspace_path,
    remote_workspace_runtime_key, resolve_flint_data_dir, ssh_workspace_identity_host,
    unwrap_request, FlintStorageRoots,
};
use crate::{DaemonEventBus, DaemonRouter};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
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

/// Validates that a session ID is a single safe path component (mirrors `core-types`).
pub fn validate_session_id(session_id: &str) -> Result<(), String> {
    if session_id.is_empty() {
        return Err("session_id cannot be empty".to_string());
    }
    if session_id == "." || session_id == ".." {
        return Err("session_id cannot be '.' or '..'".to_string());
    }
    if session_id.contains('/') || session_id.contains('\\') {
        return Err("session_id cannot contain path separators".to_string());
    }
    if session_id.chars().any(char::is_control) {
        return Err("session_id cannot contain control characters".to_string());
    }
    let bytes = session_id.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err("session_id cannot use a drive-relative path prefix".to_string());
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

impl SessionMetadata {
    fn is_hidden_from_user_lists(&self) -> bool {
        if matches!(
            self.session_kind,
            SessionKind::Subagent | SessionKind::EphemeralChild
        ) {
            return true;
        }
        if self
            .relationship
            .as_ref()
            .and_then(|rel| rel.kind.as_ref())
            .is_some_and(|kind| *kind == SessionRelationshipKind::Subagent)
        {
            return true;
        }
        self.custom_metadata
            .as_ref()
            .and_then(|custom| custom.get("kind"))
            .and_then(Value::as_str)
            == Some("subagent")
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
pub struct UserMessageData {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub content: String,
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
    #[serde(default, alias = "user_message")]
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
struct StoredDialogTurnFile {
    #[serde(default = "default_schema_version", alias = "schemaVersion")]
    schema_version: u32,
    #[serde(flatten)]
    turn: DialogTurnData,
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

/// Thread-safe, atomically persisted local-disk session store.
pub struct SessionStore {
    pub(crate) kernel_sessions_root: std::sync::OnceLock<PathBuf>,
    root_dir: PathBuf,
    projects_root: Option<PathBuf>,
    product_home_dir: Option<PathBuf>,
    workspace_store: std::sync::Mutex<Option<Arc<crate::workspace::WorkspaceStore>>>,
    acp_bridge: std::sync::Mutex<Option<Arc<crate::acp_bridge::DaemonAcpBridge>>>,
    inner: Mutex<SessionStoreInner>,
    io_lock: Mutex<()>,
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
            kernel_sessions_root: Default::default(),
            inner: Mutex::new(SessionStoreInner { registry }),
            io_lock: Mutex::new(()),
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
            kernel_sessions_root: Default::default(),
            inner: Mutex::new(SessionStoreInner { registry }),
            io_lock: Mutex::new(()),
        }
    }

    /// Creates a store resolved from `FlintStorageRoots::from_env()` (Tauri-compatible layout).
    pub fn from_env() -> Self {
        Self::with_roots(FlintStorageRoots::from_env(), None)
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
        let kernel_dir = self.kernel_sessions_root.get().map(|r| r.join(&sid));
        let ws_id_fallback = scope.workspace_id.clone();
        tokio::task::spawn_blocking(move || {
            let Some(mut meta) = read_session_metadata(&bucket_dir, &sid)? else {
                return Ok(None);
            };
            if meta.workspace_id.is_none() {
                meta.workspace_id = ws_id_fallback;
            }
            let mut turns = read_all_session_turns(&bucket_dir, &sid)?;
            if let Some(dir) = kernel_dir {
                project_kernel_compactions(&dir, &mut meta, &mut turns, read_staged_revert_boundary(&bucket_dir, &sid))?;
            }
            Ok(Some((meta, turns)))
        })
        .await
        .map_err(|err| format!("Failed to load session view data: {err}"))?
    }

    async fn create_session(
        &self,
        scope: SessionScope,
        input: CreateSessionInput,
        events: &DaemonEventBus,
    ) -> Result<CreateSessionResponse, String> {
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
        let sid_check = session_id.clone();
        let existing = tokio::task::spawn_blocking({
            let bd = bucket_dir.clone();
            move || read_session_metadata(&bd, &sid_check)
        })
        .await
        .map_err(|err| format!("Failed to check existing session: {err}"))??;

        if let Some(existing) = existing {
            return Ok(CreateSessionResponse {
                session_id: existing.session_id,
                session_name: existing.session_name,
                agent_type: existing.agent_type,
                model_id: (!existing.model_name.trim().is_empty()).then_some(existing.model_name),
                workspace_path: existing.workspace_path,
                workspace_id: existing.workspace_id.or(scope.workspace_id),
                project_workspace_path: existing.project_workspace_path,
            });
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
            custom_metadata: input.reasoning_preset.map(|id| serde_json::json!({
                "reasoningPreset": id, "reasoningModelId": input.reasoning_model_id,
            })),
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
            rebuild_and_write_index(&bucket_dir, now)
        })
        .await
        .map_err(|err| format!("Failed to persist new session: {err}"))??;
        drop(_io_guard);

        emit_session_created(events, &metadata);

        Ok(CreateSessionResponse {
            session_id: metadata.session_id,
            session_name: metadata.session_name,
            agent_type: metadata.agent_type,
            model_id: (!metadata.model_name.trim().is_empty()).then_some(metadata.model_name),
            workspace_path: metadata.workspace_path,
            workspace_id: metadata.workspace_id,
            project_workspace_path: metadata.project_workspace_path,
        })
    }

    async fn list_persisted_sessions(
        &self,
        scope: SessionScope,
    ) -> Result<Vec<SessionMetadata>, String> {
        let scope = self.enrich_scope(scope).await;
        let resolved = self.resolve_sessions_dir_async(&scope, false).await?;
        let bucket_dir = resolved.dir;
        let mut sessions =
            tokio::task::spawn_blocking(move || read_all_session_metadata(&bucket_dir))
                .await
                .map_err(|err| format!("Failed to scan sessions directory: {err}"))??;
        sessions.retain(|meta| !meta.is_hidden_from_user_lists());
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

    async fn list_persisted_sessions_page(
        &self,
        scope: SessionScope,
        options: PageOptions,
    ) -> Result<SessionMetadataPage, String> {
        let scope = self.enrich_scope(scope).await;
        let resolved = self.resolve_sessions_dir_async(&scope, false).await?;
        let bucket = resolved.key;
        let bucket_dir = resolved.dir;
        let mut all_sessions =
            tokio::task::spawn_blocking(move || read_all_session_metadata(&bucket_dir))
                .await
                .map_err(|err| format!("Failed to scan sessions directory: {err}"))??;
        if let Some(ws_id) = scope.workspace_id.as_deref() {
            for meta in &mut all_sessions {
                if meta.workspace_id.is_none() {
                    meta.workspace_id = Some(ws_id.to_string());
                }
            }
        }

        // Compact activity batch mode (`sessionIds` supplied).
        if let Some(requested_ids) = options.session_ids {
            let by_id: HashMap<&str, &SessionMetadata> = all_sessions
                .iter()
                .map(|m| (m.session_id.as_str(), m))
                .collect();
            let mut activities = Vec::new();
            for id in requested_ids.iter().take(MAX_ACTIVITY_BATCH_IDS) {
                if let Some(meta) = by_id.get(id.as_str()) {
                    activities.push(build_activity_summary(meta));
                }
            }
            let total_top_level = all_sessions
                .iter()
                .filter(|m| !m.is_hidden_from_user_lists() && m.status != SessionStatus::Archived)
                .count();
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

        let effective_query = options.query.filter(|q| {
            !q.workspace_id.is_empty()
                && match scope.workspace_id.as_deref() {
                    Some(ws_id) => q.workspace_id == ws_id,
                    None => true,
                }
        });

        let visible: Vec<SessionMetadata> = all_sessions
            .into_iter()
            .filter(|m| !m.is_hidden_from_user_lists() && m.status != SessionStatus::Archived)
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
        let activities = sessions.iter().map(build_activity_summary).collect();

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
            tokio::task::spawn_blocking(move || read_session_metadata(&bucket_dir, &sid))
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
            rebuild_and_write_index(&bucket_dir, now)?;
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

    async fn load_session_turns(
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
        let mut turns =
            tokio::task::spawn_blocking(move || read_all_session_turns(&bucket_dir, &sid))
                .await
                .map_err(|err| format!("Failed to load session turns: {err}"))??;
        if let Some(limit) = limit {
            let start = turns.len().saturating_sub(limit);
            turns = turns.split_off(start);
        }
        compact_tool_results_for_session_view(&mut turns);
        Ok(turns)
    }

    async fn save_session_turn(
        &self,
        scope: SessionScope,
        mut turn: DialogTurnData,
        events: &DaemonEventBus,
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
        let _io_guard = self.io_lock.lock().await;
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

        let (metadata, created_new) = tokio::task::spawn_blocking(move || {
            write_session_turn(&bucket_dir, &turn)?;
            let turns = read_all_session_turns(&bucket_dir, &turn.session_id)?;

            let (mut metadata, created_new) =
                match read_session_metadata(&bucket_dir, &turn.session_id)? {
                    Some(existing) => (existing, false),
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

            refresh_metadata_from_turns(&mut metadata, &turns, now.max(turn.timestamp));
            if let Some(ref agent_type) = turn.agent_type {
                if turn.kind == DialogTurnKind::UserDialog {
                    metadata.last_user_dialog_agent_type = Some(agent_type.clone());
                    metadata.last_submitted_agent_type = Some(agent_type.clone());
                }
            }
            write_session_metadata(&bucket_dir, &metadata)?;
            rebuild_and_write_index(&bucket_dir, now)?;
            Ok::<(SessionMetadata, bool), String>((metadata, created_new))
        })
        .await
        .map_err(|err| format!("Failed to save session turn: {err}"))??;
        drop(_io_guard);

        if created_new {
            emit_session_created(events, &metadata);
        }
        Ok(())
    }

    async fn delete_session(
        &self,
        scope: SessionScope,
        session_id: &str,
        events: &DaemonEventBus,
    ) -> Result<(), String> {
        validate_session_id(session_id)?;
        // Release any active ACP runtime binding & replay journal before
        // deleting persisted files (matching Tauri's `delete_session_with_host_effects`).
        if let Some(acp_bridge) = self.get_acp_bridge() {
            acp_bridge.release_session(session_id).await;
        }
        let scope = self.enrich_scope(scope).await;
        let _io_guard = self.io_lock.lock().await;
        let Some(resolved) = self.locate_session_dir_async(&scope, session_id).await? else {
            return Ok(());
        };
        let bucket_dir = resolved.dir;
        let sid = session_id.to_string();
        tokio::task::spawn_blocking(move || {
            let session_dir = bucket_dir.join(&sid);
            if session_dir.exists() {
                fs::remove_dir_all(&session_dir).map_err(|err| {
                    format!(
                        "Failed to remove session directory '{}': {err}",
                        session_dir.display()
                    )
                })?;
            }
            rebuild_and_write_index(&bucket_dir, now_unix_ms())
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
        let sid = session_id.to_string();
        tokio::task::spawn_blocking(move || {
            let mut metadata = read_session_metadata(&bucket_dir, &sid)?
                .ok_or_else(|| format!("Session not found: '{sid}'"))?;
            let now = now_unix_ms();
            metadata.last_active_at = now.max(metadata.last_active_at);
            write_session_metadata(&bucket_dir, &metadata)?;
            rebuild_and_write_index(&bucket_dir, now)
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
        let resolved = self
            .locate_session_dir_async(&scope, session_id)
            .await?
            .ok_or_else(|| format!("Session not found: '{session_id}'"))?;
        let bucket_dir = resolved.dir;
        let sid = session_id.to_string();
        let final_title = tokio::task::spawn_blocking(move || {
            let mut metadata = read_session_metadata(&bucket_dir, &sid)?
                .ok_or_else(|| format!("Session not found: '{sid}'"))?;
            let existing_user_edited = metadata
                .custom_metadata
                .as_ref()
                .and_then(|c| c.get("titleUserEdited"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if !user_edited && existing_user_edited {
                return Ok::<String, String>(metadata.session_name);
            }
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
            rebuild_and_write_index(&bucket_dir, now)?;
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
            || scope.remote_ssh_host.as_deref().is_some_and(|h| !h.eq_ignore_ascii_case("localhost"))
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
            if let Some(found) = self.locate_session_dir_async(&SessionScope::default(), sid).await? {
                record = read(found.dir.clone()).await.map_err(|e| e.to_string())??;
                dir = Some(found.dir);
            }
        }
        if let Some(meta) = &record {
            if meta.session_id != sid || meta.remote_connection_id.is_some()
                || meta.remote_ssh_host.as_deref().is_some_and(|h| !h.eq_ignore_ascii_case("localhost"))
                || crate::chat_ai::is_acp_session_metadata(sid, meta)
            {
                return Err("Session is not owned by the local native engine".into());
            }
            let ids = [meta.workspace_id.as_deref(), meta.project_workspace_id.as_deref()];
            let execution_path = meta.extra.get("executionTarget")
                .or_else(|| meta.custom_metadata.as_ref()?.get("executionTarget"))
                .and_then(|target| target.get("rootPath").or_else(|| target.get("root_path")))
                .and_then(Value::as_str);
            let paths = [meta.workspace_path.as_deref(), meta.project_workspace_path.as_deref(), execution_path];
            let matches_path = |requested: &str| paths.iter().flatten().any(|p|
                normalize_path_key(p, None, None) == normalize_path_key(requested, None, None));
            // Linked worktrees can use the execution or the owning project
            // identity. A cross-bucket legacy lookup needs positive proof.
            let foreign_bucket = scoped && requested_dir != dir;
            if [scope.workspace_id.as_deref(), requested.project_workspace_id.as_deref()].into_iter().flatten()
                .any(|id| ids.iter().any(Option::is_some) && !ids.contains(&Some(id)))
                || [scope.workspace_path.as_deref(), requested.project_workspace_path.as_deref()].into_iter().flatten()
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
            return if scoped { Err("Session not found in the selected workspace".into()) } else { Ok(None) };
        };
        tokio::task::spawn_blocking(move || {
            let result = update(&mut metadata)?;
            write_session_metadata(&dir, &metadata)?;
            rebuild_and_write_index(&dir, now_unix_ms())?;
            Ok(Some(result))
        }).await.map_err(|err| format!("Failed to persist session selection: {err}"))?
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
                custom.insert("modelPoolBinding".into(), serde_json::to_value(binding).map_err(|e| e.to_string())?);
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
        }).await.map(|_| ())
    }

    async fn set_session_archived(
        &self,
        scope: SessionScope,
        session_id: &str,
        archived: bool,
    ) -> Result<(), String> {
        validate_session_id(session_id)?;
        let scope = self.enrich_scope(scope).await;
        let _io_guard = self.io_lock.lock().await;
        let resolved = self
            .locate_session_dir_async(&scope, session_id)
            .await?
            .ok_or_else(|| format!("Session not found: '{session_id}'"))?;
        let bucket_dir = resolved.dir;
        let sid = session_id.to_string();
        tokio::task::spawn_blocking(move || {
            let mut metadata = read_session_metadata(&bucket_dir, &sid)?
                .ok_or_else(|| format!("Session not found: '{sid}'"))?;
            metadata.status = if archived {
                SessionStatus::Archived
            } else {
                SessionStatus::Active
            };
            let now = now_unix_ms();
            write_session_metadata(&bucket_dir, &metadata)?;
            rebuild_and_write_index(&bucket_dir, now)
        })
        .await
        .map_err(|err| format!("Failed to set session archived state: {err}"))?
    }

    async fn archive_all_sessions(&self, scope: SessionScope) -> Result<u32, String> {
        let scope = self.enrich_scope(scope).await;
        let _io_guard = self.io_lock.lock().await;
        let resolved = self.resolve_sessions_dir_async(&scope, false).await?;
        let bucket_dir = resolved.dir;
        tokio::task::spawn_blocking(move || {
            let sessions = read_all_session_metadata(&bucket_dir)?;
            let mut count: u32 = 0;
            for mut meta in sessions {
                if !meta.is_hidden_from_user_lists()
                    && meta.status != SessionStatus::Archived
                    && meta.session_kind == SessionKind::Standard
                {
                    meta.status = SessionStatus::Archived;
                    write_session_metadata(&bucket_dir, &meta)?;
                    count = count.saturating_add(1);
                }
            }
            if count > 0 {
                rebuild_and_write_index(&bucket_dir, now_unix_ms())?;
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
        let deleted_ids = tokio::task::spawn_blocking(move || {
            let sessions = read_all_session_metadata(&bucket_dir)?;
            let mut deleted_ids = Vec::new();
            for meta in sessions {
                if !meta.is_hidden_from_user_lists() && meta.status == SessionStatus::Archived {
                    let dir = bucket_dir.join(&meta.session_id);
                    if dir.exists() {
                        fs::remove_dir_all(&dir).map_err(|err| {
                            format!(
                                "Failed to delete archived session '{}': {err}",
                                meta.session_id
                            )
                        })?;
                    }
                    deleted_ids.push(meta.session_id);
                }
            }
            if !deleted_ids.is_empty() {
                rebuild_and_write_index(&bucket_dir, now_unix_ms())?;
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
        let src_sid = source_session_id.to_string();
        let src_turn_id = source_turn_id.map(str::to_string);

        let new_meta = tokio::task::spawn_blocking(move || {
            let source_meta = read_session_metadata(&bucket_dir, &src_sid)?
                .ok_or_else(|| format!("Source session not found: '{src_sid}'"))?;
            let source_turns = read_all_session_turns(&bucket_dir, &src_sid)?;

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
                write_session_turn(&bucket_dir, &turn)?;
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
            rebuild_and_write_index(&bucket_dir, now)?;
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
        let all = tokio::task::spawn_blocking(move || read_all_session_metadata(&bucket_dir))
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
                let sessions = read_all_session_metadata(&bucket_dir)?;

                for meta in sessions {
                    if !seen_sessions.insert(meta.session_id.clone()) {
                        continue;
                    }
                    if meta.is_hidden_from_user_lists() {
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

                    let turns = read_all_session_turns(&bucket_dir, &meta.session_id)?;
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
                let sessions = read_all_session_metadata(&bucket_dir)?;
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
                    if meta.is_hidden_from_user_lists()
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
        let (meta, mut turns) = tokio::task::spawn_blocking(move || {
            let meta = read_session_metadata(&bucket_dir, &sid)?
                .ok_or_else(|| format!("Session not found: '{sid}'"))?;
            let turns = read_all_session_turns(&bucket_dir, &sid)?;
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

fn read_session_metadata_file(
    bucket_dir: &Path,
    session_id: &str,
) -> Result<Option<Arc<SessionMetadata>>, String> {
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
            stored.metadata.normalize_read_compatibility();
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
    for meta in read_index_sessions(bucket_dir) {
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

fn rebuild_and_write_index(bucket_dir: &Path, updated_at: u64) -> Result<(), String> {
    let all = read_all_session_metadata_from_dirs(bucket_dir)?;
    let metadata_file_count = all.len();
    let mut visible: Vec<SessionMetadata> = all
        .into_iter()
        .filter(|meta| !meta.is_hidden_from_user_lists())
        .collect();
    visible.sort_by(|a, b| {
        b.last_active_at
            .cmp(&a.last_active_at)
            .then_with(|| a.session_id.cmp(&b.session_id))
    });
    let index = StoredSessionIndexFile {
        schema_version: SESSION_STORAGE_SCHEMA_VERSION,
        updated_at,
        metadata_file_count,
        sessions: visible,
    };
    let value = serde_json::to_value(&index)
        .map_err(|err| format!("Failed to serialize session index: {err}"))?;
    atomic_write_json(&bucket_dir.join("index.json"), &value)?;
    invalidate_bucket_cache(bucket_dir);
    Ok(())
}

fn write_session_turn(bucket_dir: &Path, turn: &DialogTurnData) -> Result<(), String> {
    let mut clean = turn.clone();
    clean.extra.remove("schema_version");
    clean.extra.remove("schemaVersion");
    let envelope = StoredDialogTurnFile {
        schema_version: SESSION_STORAGE_SCHEMA_VERSION,
        turn: clean,
    };
    let value = serde_json::to_value(&envelope)
        .map_err(|err| format!("Failed to serialize session turn: {err}"))?;
    atomic_write_json(
        &session_turn_path(bucket_dir, &turn.session_id, turn.turn_index),
        &value,
    )
}

fn read_staged_revert_boundary(bucket_dir: &Path, session_id: &str) -> Option<usize> {
    let revert_path = bucket_dir.join(session_id).join("session-revert.json");
    let raw = match fs::read_to_string(&revert_path) {
        Ok(content) => content,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return None,
        Err(err) => {
            eprintln!(
                "[flint-daemon] warning: failed to read revert state '{}': {err}; ignoring",
                revert_path.display()
            );
            return None;
        }
    };
    let parsed: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(err) => {
            eprintln!(
                "[flint-daemon] warning: failed to parse revert state '{}': {err}; ignoring",
                revert_path.display()
            );
            return None;
        }
    };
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

fn read_all_session_turns(
    bucket_dir: &Path,
    session_id: &str,
) -> Result<Vec<DialogTurnData>, String> {
    let turns_dir = session_turns_dir(bucket_dir, session_id);
    if !turns_dir.is_dir() {
        return Ok(Vec::new());
    }
    let entries = fs::read_dir(&turns_dir).map_err(|err| {
        format!(
            "Failed to read turns directory '{}': {err}",
            turns_dir.display()
        )
    })?;
    let mut indexed = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        let Some(index_str) = stem
            .strip_prefix("turn-")
            .or_else(|| stem.strip_prefix("turn_"))
        else {
            continue;
        };
        let Ok(index) = index_str.parse::<usize>() else {
            continue;
        };
        indexed.push((index, path));
    }
    indexed.sort_by_key(|(idx, _)| *idx);

    let mut turns = Vec::with_capacity(indexed.len());
    for (_, path) in indexed {
        let content = match fs::read_to_string(&path) {
            Ok(raw) => raw,
            Err(err) => {
                eprintln!(
                    "[flint-daemon] warning: failed to read turn file '{}': {err}; skipping",
                    path.display()
                );
                continue;
            }
        };
        let stored: StoredDialogTurnFile = match serde_json::from_str(&content) {
            Ok(parsed) => parsed,
            Err(err) => {
                eprintln!(
                    "[flint-daemon] warning: failed to parse corrupt turn file '{}': {err}; skipping",
                    path.display()
                );
                continue;
            }
        };
        turns.push(stored.turn);
    }
    turns.sort_by(|a, b| {
        a.turn_index
            .cmp(&b.turn_index)
            .then_with(|| a.timestamp.cmp(&b.timestamp))
    });
    if let Some(boundary_turn) = read_staged_revert_boundary(bucket_dir, session_id) {
        turns.retain(|turn| turn.turn_index < boundary_turn);
    }
    Ok(turns)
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

fn derive_title_from_turn(turn: &DialogTurnData) -> String {
    let trimmed = turn.user_message.content.trim();
    if trimmed.is_empty() {
        return "New Session".to_string();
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

fn build_activity_summary(meta: &SessionMetadata) -> SessionActivitySummary {
    let unread_turn = meta.unread_completion.as_ref().and_then(|_| {
        meta.custom_metadata
            .as_ref()
            .and_then(|c| c.get("unreadCompletionTarget"))
            .and_then(|v| serde_json::from_value::<SessionLastTurn>(v.clone()).ok())
            .or_else(|| meta.last_turn.clone())
    });
    SessionActivitySummary {
        session_id: meta.session_id.clone(),
        execution: "idle".to_string(),
        active_turn_id: None,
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
        reasoning_preset: crate::kernel::NativeExecutionSelection::from_metadata(Some(meta)).reasoning,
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

fn emit_session_created(events: &DaemonEventBus, metadata: &SessionMetadata) {
    events.emit(
        "agentic://session-created",
        serde_json::json!({
            "sessionId": metadata.session_id,
            "sessionName": metadata.session_name,
            "agentType": metadata.agent_type,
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

    Ok((
        scope,
        CreateSessionInput {
            session_id,
            session_name,
            agent_type,
            model_name,
            reasoning_preset,
            reasoning_model_id: req.get("config").and_then(|c| str_field(c, &["reasoningModelId", "reasoning_model_id"])),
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
    {
        let store = Arc::clone(&store);
        let kernel = kernel_manager.clone();
        router.register("create_session", move |params, events| {
            let store = Arc::clone(&store);
            let kernel = kernel.clone();
            async move {
                let req = unwrap_request(&params);
                let (scope, mut input) = parse_create_session_input(req)?;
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
                    let selector = if input.model_name.is_empty() { "primary" } else { &input.model_name };
                    let model = kernel.catalog().resolve_model(selector).await
                        .ok_or_else(|| format!("Cannot bind reasoning to unresolved model `{selector}`"))?;
                    if input.reasoning_model_id.as_ref().is_some_and(|id| id != &model.id) {
                        return Err("Draft model deployment changed before applying reasoning".into());
                    }
                    if !kernel.catalog().reasoning_preset_support(&model.id).await.supports(preset) {
                        return Err(format!("Unsupported reasoning preset `{preset}` for model `{}`", model.id));
                    }
                    input.reasoning_model_id = Some(model.id);
                }
                let resp = store.create_session(scope, input, &events).await?;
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
                let responses: Vec<SessionResponse> = sessions
                    .iter()
                    .filter(|meta| meta.session_kind == SessionKind::Standard)
                    .map(metadata_to_session_response)
                    .collect();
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
        router.register("list_persisted_sessions_page", move |params, _events| {
            let store = Arc::clone(&store);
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
                store.delete_session(scope, &session_id, &events).await?;
                if let Some(kernel_mgr) = &km {
                    kernel_mgr.close_session(&session_id);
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
}
