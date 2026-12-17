//! Wire types shared by the Memory 2.0 engine, the Tauri command layer, and the
//! MCP tools.
//!
//! The workbench DTOs mirror `src/web-ui/src/features/memory-workbench/types.ts`
//! field for field (camelCase on the wire) so the frontend never needs a
//! translation layer.

use std::path::PathBuf;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

pub const MEMORY_SCHEMA_VERSION: u32 = 1;
pub const MEMORY_INDEX_FILE_NAME: &str = "MEMORY.md";
pub const MEMORY_TOPICS_DIR_NAME: &str = "topics";
pub const MEMORY_HIDDEN_DIR_NAME: &str = ".index";
pub const MEMORY_INDEX_DB_FILE_NAME: &str = "memory2.sqlite3";
pub const MEMORY_CONFIG_FILE_NAME: &str = "config.json";
pub const MEMORY_IGNORE_FILE_NAME: &str = ".gitignore";
pub const MEMORY_IMPORT_LEDGER_FILE_NAME: &str = "imports.json";
pub const MEMORY_SUMMARY_BYTE_BUDGET: usize = 1500;
pub const MEMORY_ENTRY_TEXT_MAX_CHARS: usize = 4_000;
pub const MEMORY_ENTRY_TITLE_MAX_CHARS: usize = 72;

/// Scope of a memory entry.
///
/// `Session` is ephemeral handoff state: it is searchable when a session root is
/// configured but never appears in the workbench or in consolidation snapshots.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryScope {
    Global,
    Project,
    Assistant,
    Session,
    Room,
}

impl MemoryScope {
    pub const WORKBENCH_SCOPES: [Self; 3] = [Self::Global, Self::Project, Self::Assistant];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Global => "global",
            Self::Project => "project",
            Self::Assistant => "assistant",
            Self::Session => "session",
            Self::Room => "room",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "global" | "l0" => Some(Self::Global),
            "project" | "l1" => Some(Self::Project),
            "assistant" | "l2" => Some(Self::Assistant),
            "session" | "l3" => Some(Self::Session),
            "room" => Some(Self::Room),
            _ => None,
        }
    }

    pub fn is_workbench_visible(self) -> bool {
        matches!(self, Self::Global | Self::Project | Self::Assistant)
    }

    pub fn is_summary_visible(self) -> bool {
        !matches!(self, Self::Session)
    }

    pub fn supports_snapshots(self) -> bool {
        self.is_workbench_visible()
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Global => "Global",
            Self::Project => "Project",
            Self::Assistant => "Assistant",
            Self::Session => "Session",
            Self::Room => "Room",
        }
    }
}

/// Engine-level access boundary enforced on reads, prompt summaries, writes,
/// and deletions.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum MemoryAccessPolicy {
    /// Normal single-user session: all configured scopes are accessible.
    #[default]
    Unrestricted,
    /// Hard isolation for Flint Collab Room:
    /// - Hard-blocks `Global` and `Assistant` for all reads, summaries, writes, and deletes.
    /// - Optionally allows read-only `Project` retrieval when `allow_project_read` is true,
    ///   stripping any entry tagged `private` or `local-only`.
    /// - Forces writes and deletions strictly into `MemoryScope::Room`.
    RoomIsolated {
        room_id: String,
        #[serde(default)]
        allow_project_read: bool,
    },
}

impl MemoryAccessPolicy {
    pub fn room_isolated(room_id: impl Into<String>, allow_project_read: bool) -> Self {
        Self::RoomIsolated {
            room_id: room_id.into(),
            allow_project_read,
        }
    }

    pub fn is_room_isolated(&self) -> bool {
        matches!(self, Self::RoomIsolated { .. })
    }

    pub fn allows_read_scope(&self, scope: MemoryScope) -> bool {
        match self {
            Self::Unrestricted => true,
            Self::RoomIsolated {
                allow_project_read, ..
            } => {
                scope == MemoryScope::Room
                    || (*allow_project_read && scope == MemoryScope::Project)
            }
        }
    }

    pub fn allows_write_scope(&self, scope: MemoryScope) -> bool {
        match self {
            Self::Unrestricted => true,
            Self::RoomIsolated { .. } => scope == MemoryScope::Room,
        }
    }

    pub fn allows_entry_read(&self, entry: &MemoryEntry) -> bool {
        if !self.allows_read_scope(entry.scope) {
            return false;
        }
        if matches!(self, Self::RoomIsolated { .. }) && entry.scope == MemoryScope::Project {
            return !entry.tags.iter().any(|tag| {
                let normalized = tag.trim().to_ascii_lowercase();
                normalized == "private" || normalized == "local-only" || normalized == "local_only"
            });
        }
        true
    }

    pub fn filter_read_scopes(&self, scopes: Vec<MemoryScope>) -> Vec<MemoryScope> {
        scopes
            .into_iter()
            .filter(|scope| self.allows_read_scope(*scope))
            .collect()
    }
}

/// Two durability tiers from the Memory 2.0 blueprint.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryDurability {
    /// Long-lived knowledge; never decayed or automatically pruned.
    Evergreen,
    /// Observation that decays and may be pruned once it is no longer relevant.
    Episodic,
}

impl MemoryDurability {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Evergreen => "evergreen",
            Self::Episodic => "episodic",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "evergreen" | "durable" | "long_term" => Some(Self::Evergreen),
            "episodic" | "short_term" => Some(Self::Episodic),
            _ => None,
        }
    }
}

/// Canonical memory entry rendered by the workbench.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MemoryEntry {
    pub id: String,
    pub scope: MemoryScope,
    pub title: String,
    pub text: String,
    pub durability: MemoryDurability,
    pub pinned: bool,
    pub tags: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub superseded_by: Option<String>,
    pub superseded_at: Option<String>,
}

impl MemoryEntry {
    pub fn is_superseded(&self) -> bool {
        self.superseded_by.is_some() || self.superseded_at.is_some()
    }

    pub fn updated_at_utc(&self) -> Option<DateTime<Utc>> {
        parse_rfc3339(&self.updated_at)
    }

    pub fn created_at_utc(&self) -> Option<DateTime<Utc>> {
        parse_rfc3339(&self.created_at)
    }

    pub fn effective_activity_at(&self) -> DateTime<Utc> {
        self.updated_at_utc()
            .or_else(|| self.created_at_utc())
            .unwrap_or_else(Utc::now)
    }
}

pub fn parse_rfc3339(value: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(value.trim())
        .ok()
        .map(|value| value.with_timezone(&Utc))
}

pub fn now_rfc3339() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// Patch applied by `memory_workbench_update_entry`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MemoryEntryPatch {
    pub title: Option<String>,
    pub text: Option<String>,
    pub durability: Option<MemoryDurability>,
    pub pinned: Option<bool>,
}

impl MemoryEntryPatch {
    pub fn is_empty(&self) -> bool {
        self.title.is_none()
            && self.text.is_none()
            && self.durability.is_none()
            && self.pinned.is_none()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryScopeDescriptor {
    pub id: MemoryScope,
    pub entry_count: usize,
    pub evergreen_count: usize,
    pub episodic_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryWorkbenchSnapshot {
    pub entries: Vec<MemoryEntry>,
    pub scopes: Vec<MemoryScopeDescriptor>,
    pub generated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MemoryListOptions {
    pub scope: Option<MemoryScope>,
    pub include_superseded: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryFileChangeStatus {
    Added,
    Modified,
    Removed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryConsolidationFile {
    pub path: String,
    pub status: MemoryFileChangeStatus,
    pub diff: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryConsolidationDiff {
    pub commit_id: String,
    pub committed_at: String,
    pub summary: String,
    pub files: Vec<MemoryConsolidationFile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryRollbackResult {
    pub commit_id: String,
    pub restored_files: usize,
}

/// Persisted cloud-embedding settings. Secrets never live here: only the
/// credential vault stores the API key.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "snake_case")]
pub struct CloudEmbeddingSettings {
    pub enabled: bool,
    #[serde(alias = "base_url")]
    pub endpoint: String,
    pub model: String,
    pub dimensions: Option<usize>,
    pub batch_size: usize,
    pub timeout_ms: u64,
}

impl Default for CloudEmbeddingSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            endpoint: String::new(),
            model: String::new(),
            dimensions: None,
            batch_size: 32,
            timeout_ms: 30_000,
        }
    }
}

impl CloudEmbeddingSettings {
    pub fn normalized(mut self) -> Self {
        self.endpoint = self.endpoint.trim().to_string();
        self.model = self.model.trim().to_string();
        if self.batch_size == 0 || self.batch_size > 256 {
            self.batch_size = 32;
        }
        if self.timeout_ms < 500 {
            self.timeout_ms = 30_000;
        }
        if self.dimensions == Some(0) {
            self.dimensions = None;
        }
        self
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudEmbeddingConfigView {
    pub enabled: bool,
    pub endpoint: String,
    pub model: String,
    pub has_api_key: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_key_masked: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CloudEmbeddingConfigWrite {
    pub enabled: bool,
    pub endpoint: String,
    pub model: String,
    pub api_key: Option<String>,
}

impl Default for CloudEmbeddingConfigWrite {
    fn default() -> Self {
        Self {
            enabled: false,
            endpoint: String::new(),
            model: String::new(),
            api_key: None,
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CloudEmbeddingTestRequest {
    pub endpoint: String,
    pub model: String,
    pub api_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudEmbeddingTestResult {
    pub ok: bool,
    pub latency_ms: u64,
    pub model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dimensions: Option<usize>,
}

/// Resolved directories for one memory client.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct MemoryRoots {
    pub global_root: PathBuf,
    pub project_root: Option<PathBuf>,
    pub project_workspace: Option<PathBuf>,
    pub assistant_root: Option<PathBuf>,
    pub session_root: Option<PathBuf>,
    pub room_root: Option<PathBuf>,
    pub index_db: PathBuf,
    pub config_file: PathBuf,
    pub credential_dir: PathBuf,
}

impl MemoryRoots {
    pub fn new(global_root: impl Into<PathBuf>) -> Self {
        let global_root = global_root.into();
        let index_db = global_root
            .join(MEMORY_HIDDEN_DIR_NAME)
            .join(MEMORY_INDEX_DB_FILE_NAME);
        let config_file = global_root.join(MEMORY_CONFIG_FILE_NAME);
        Self {
            credential_dir: global_root.clone(),
            global_root,
            project_root: None,
            project_workspace: None,
            assistant_root: None,
            session_root: None,
            room_root: None,
            index_db,
            config_file,
        }
    }

    /// Construct isolated memory roots dedicated to a single Collab Room
    /// (`.flint/collab/rooms/<room_id>/memory/`), with its own derived SQLite index
    /// and a distinct non-aliased sentinel `global_root` that is never populated.
    pub fn for_room(room_memory_root: impl Into<PathBuf>) -> Self {
        let room_root = room_memory_root.into();
        let index_db = room_root
            .join(MEMORY_HIDDEN_DIR_NAME)
            .join(MEMORY_INDEX_DB_FILE_NAME);
        let config_file = room_root.join(MEMORY_CONFIG_FILE_NAME);
        let disabled_global = room_root.join(".isolated-global-disabled");
        Self {
            credential_dir: room_root.clone(),
            global_root: disabled_global,
            project_root: None,
            project_workspace: None,
            assistant_root: None,
            session_root: None,
            room_root: Some(room_root),
            index_db,
            config_file,
        }
    }

    pub fn with_credential_dir(mut self, credential_dir: impl Into<PathBuf>) -> Self {
        self.credential_dir = credential_dir.into();
        self
    }

    pub fn with_project(
        mut self,
        private_root: impl Into<PathBuf>,
        workspace: impl Into<PathBuf>,
    ) -> Self {
        self.project_root = Some(private_root.into());
        self.project_workspace = Some(workspace.into());
        self
    }

    pub fn with_assistant(mut self, assistant_root: impl Into<PathBuf>) -> Self {
        self.assistant_root = Some(assistant_root.into());
        self
    }

    pub fn with_session(mut self, session_root: impl Into<PathBuf>) -> Self {
        self.session_root = Some(session_root.into());
        self
    }

    pub fn with_room(mut self, room_root: impl Into<PathBuf>) -> Self {
        self.room_root = Some(room_root.into());
        self
    }

    pub fn root_for(&self, scope: MemoryScope) -> Option<&PathBuf> {
        match scope {
            MemoryScope::Global => Some(&self.global_root),
            MemoryScope::Project => self.project_root.as_ref(),
            MemoryScope::Assistant => self.assistant_root.as_ref(),
            MemoryScope::Session => self.session_root.as_ref(),
            MemoryScope::Room => self.room_root.as_ref(),
        }
    }

    pub fn configured_scopes(&self) -> Vec<MemoryScope> {
        let mut scopes = Vec::new();
        for scope in [
            MemoryScope::Global,
            MemoryScope::Project,
            MemoryScope::Assistant,
            MemoryScope::Session,
            MemoryScope::Room,
        ] {
            if self.root_for(scope).is_some() {
                scopes.push(scope);
            }
        }
        scopes
    }

    pub fn workbench_scopes(&self) -> Vec<MemoryScope> {
        self.configured_scopes()
            .into_iter()
            .filter(|scope| scope.is_workbench_visible())
            .collect()
    }

    /// Directory holding topic files for a scope.
    pub fn topics_dir_for(&self, scope: MemoryScope) -> Option<PathBuf> {
        self.root_for(scope)
            .map(|root| root.join(MEMORY_TOPICS_DIR_NAME))
    }

    pub fn index_file_for(&self, scope: MemoryScope) -> Option<PathBuf> {
        self.root_for(scope)
            .map(|root| root.join(MEMORY_INDEX_FILE_NAME))
    }

    /// Assistant persona file that seeds assistant-scope import.
    pub fn assistant_soul_file(&self) -> Option<PathBuf> {
        self.assistant_root
            .as_ref()
            .map(|root| root.join("SOUL.md"))
    }

    /// Project instruction file that seeds project-scope import.
    pub fn project_agents_file(&self) -> Option<PathBuf> {
        self.project_workspace
            .as_ref()
            .map(|root| root.join("AGENTS.md"))
    }

    /// Deterministic sandbox layout for tests. Every directory stays under
    /// `base` so tests never touch the user's real memory roots.
    pub fn sandbox(base: impl Into<PathBuf>) -> Self {
        let base = base.into();
        let global_root = base.join("global");
        let index_db = base.join("index.sqlite3");
        Self {
            config_file: base.join("config.json"),
            credential_dir: base.join("credentials"),
            global_root,
            project_root: Some(base.join("project").join("memory")),
            project_workspace: Some(base.join("project").join("workspace")),
            assistant_root: Some(base.join("assistant")),
            session_root: None,
            room_root: None,
            index_db,
        }
    }
}

/// Request accepted by the explicit (`memory_remember`) write path.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MemoryRememberRequest {
    pub text: String,
    pub title: Option<String>,
    pub scope: Option<MemoryScope>,
    pub durability: Option<MemoryDurability>,
    pub tags: Vec<String>,
    pub pinned: bool,
    pub topic: Option<String>,
    pub source: Option<String>,
    /// Replace an existing entry, marking it superseded in place.
    pub supersedes: Option<String>,
}

/// Retrieval request shared by the engine, the Tauri layer, and `memory_search`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MemorySearchRequest {
    pub query: String,
    /// Restrict to one scope. `None` searches every configured scope, including
    /// the session scope when one is attached.
    pub scope: Option<MemoryScope>,
    pub limit: Option<usize>,
    pub include_superseded: Option<bool>,
    pub durability: Option<MemoryDurability>,
    pub track_access: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryMatchKind {
    Keyword,
    Semantic,
    Hybrid,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemorySearchHit {
    pub entry: MemoryEntry,
    pub score: f32,
    pub matched_by: MemoryMatchKind,
    pub fts_rank: Option<usize>,
    pub semantic_rank: Option<usize>,
    pub similarity: Option<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemorySearchResponse {
    pub query: String,
    pub hits: Vec<MemorySearchHit>,
    pub degraded: Option<String>,
    pub candidate_count: usize,
    pub embedding_model: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LastConsolidation {
    pub scope: MemoryScope,
    pub commit_id: String,
    pub committed_at: String,
    pub summary: String,
}
