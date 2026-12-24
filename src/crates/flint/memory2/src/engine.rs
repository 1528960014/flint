//! Memory 2.0 engine facade.
//!
//! Engines capture versioned Markdown snapshots for reads; the durable SQLite
//! writer opens lazily on mutation. Cold and warm queries share a RAM keyword
//! index and access stored vectors only through a separate read-only connection.
//!
//! Rules enforced here:
//! - Markdown is the source of truth; only changed files need reconciliation.
//! - Async entry points move blocking store/index operations to spawn_blocking.
//! - Semantic retrieval is optional and degrades loudly to keyword retrieval.
//! - Cloud embedding configuration never persists the API key in JSON.
//! - Consolidation is explicit, commits one snapshot, and records its commit.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, RwLock};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use log::{debug, info, warn};
use serde::{Deserialize, Serialize};

use crate::consolidation::{self, ConsolidationPlan};
use crate::embedding::{self, EmbeddingProvider, OpenAiEmbeddingClient};
use crate::error::{MemoryError, MemoryResult};
use crate::hybrid_search::{self, HybridOptions};
use crate::markdown_store::{write_text_atomic, MarkdownSnapshot, MarkdownStore};
use crate::snapshot::SnapshotRepo;
use crate::sqlite_index::{QueryVector, Selection, SqliteIndex};
use crate::text::{is_windows_reserved_name, mask_secret, scope_key, sha256_hex, token_set, token_set_similarity};
use crate::types::{
    now_rfc3339, CloudEmbeddingConfigView, CloudEmbeddingConfigWrite, CloudEmbeddingSettings,
    CloudEmbeddingTestRequest, CloudEmbeddingTestResult, LastConsolidation, MemoryAccessPolicy,
    MemoryConsolidationDiff, MemoryDurability, MemoryEntry, MemoryEntryPatch, MemoryListOptions,
    MemoryRememberRequest, MemoryRollbackResult, MemoryRoots, MemoryScope, MemoryScopeDescriptor,
    MemorySearchRequest, MemorySearchResponse, MemoryWorkbenchSnapshot,
};

/// Credential-vault entry that owns the cloud embedding API key.
pub const CLOUD_EMBEDDING_SECRET_NAME: &str = "cloud-embedding-api-key";
/// Cache-stable startup guidance shared by the built-in and native prompt paths.
pub const AGENT_MEMORY_GUIDE: &str = "## Flint Persistent Memory (Memory 2.0)\n\n\
         You have access to Flint's persistent Markdown memory across global and workspace/assistant scopes via MCP/built-in tools:\n\
         - Call `memory_search` before guessing user preferences, prior decisions, infrastructure setup, or historical context.\n\
         - Call `memory_remember` to persist durable preferences, decisions, or facts that will matter in future sessions (never store secrets or credentials).\n\
         - Call `memory_forget` when the user asks to forget an entry or when a remembered fact is obsolete.\n";
/// Search results requested from the agent surface when a caller omits a limit.
const DEFAULT_SEARCH_LIMIT: usize = 8;
/// Embedding probe timeout ceiling used by the settings dialog (UI timeout is 10s).
const PROBE_TIMEOUT_MS: u64 = 8_000;
/// Prompt-path recall budget so a slow or failing embedding backend degrades to
/// summary-only instead of stalling first-turn startup.
const PROMPT_CONTEXT_RECALL_TIMEOUT: Duration = Duration::from_secs(5);

/// Serializes Markdown mutation, snapshot commits, and rollback across every
/// engine instance in this process. A host opens one engine per request, so the
/// lock cannot live in [`Inner`]. The Markdown store additionally locks the
/// canonical scope on disk; sibling hosts do not share this mutex.
static MEMORY_WRITE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Hard ceiling for the write-time prompt embedding of one freshly remembered
/// entry. Long enough for a healthy endpoint, short enough that a dead one
/// cannot pile up detached tasks; the newest-first backfill is the safety net.
const PROMPT_EMBEDDING_TIMEOUT: Duration = Duration::from_secs(5);
static PROMPT_EMBEDDING_INFLIGHT: LazyLock<Mutex<HashSet<String>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

/// Removes a remembered entry id from the in-flight prompt-embedding gate on
/// task completion, including early returns and panics.
struct InflightEntryGuard(String);

impl Drop for InflightEntryGuard {
    fn drop(&mut self) {
        PROMPT_EMBEDDING_INFLIGHT
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.0);
    }
}

#[async_trait]
pub trait MemorySecretStore: Send + Sync {
    async fn get(&self, name: &str) -> MemoryResult<Option<String>>;
    async fn set(&self, name: &str, secret: &str) -> MemoryResult<()>;
    async fn remove(&self, name: &str) -> MemoryResult<()>;
}

/// Production secret store backed by the local encrypted credential vault.
pub struct VaultSecretStore {
    vault: crate::vault::LocalCredentialVault,
}

impl VaultSecretStore {
    pub fn new(credential_dir: impl AsRef<Path>) -> Self {
        let dir = credential_dir.as_ref();
        Self {
            vault: crate::vault::LocalCredentialVault::new(
                dir.join("memory-credentials.key"),
                dir.join("memory-credentials.json"),
            ),
        }
    }
}

#[async_trait]
impl MemorySecretStore for VaultSecretStore {
    async fn get(&self, name: &str) -> MemoryResult<Option<String>> {
        let value = self
            .vault
            .get(name)
            .await
            .map_err(|error| MemoryError::Other(format!("read memory credential: {error}")))?;
        match value {
            Some(bytes) => String::from_utf8(bytes)
                .map(Some)
                .map_err(|_| MemoryError::Other("memory credential is not UTF-8".to_string())),
            None => Ok(None),
        }
    }

    async fn set(&self, name: &str, secret: &str) -> MemoryResult<()> {
        self.vault
            .set(name, secret.as_bytes())
            .await
            .map_err(|error| MemoryError::Other(format!("write memory credential: {error}")))
    }

    async fn remove(&self, name: &str) -> MemoryResult<()> {
        self.vault
            .remove(name)
            .await
            .map_err(|error| MemoryError::Other(format!("remove memory credential: {error}")))
    }
}

/// Deterministic secret store used by tests and by hosts that inject their own
/// credential layer.
#[derive(Debug, Default)]
pub struct InMemorySecretStore {
    values: Mutex<HashMap<String, String>>,
}

impl InMemorySecretStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_secret(name: impl Into<String>, secret: impl Into<String>) -> Self {
        let store = Self::new();
        store
            .values
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(name.into(), secret.into());
        store
    }
}

#[async_trait]
impl MemorySecretStore for InMemorySecretStore {
    async fn get(&self, name: &str) -> MemoryResult<Option<String>> {
        Ok(self
            .values
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(name)
            .cloned())
    }

    async fn set(&self, name: &str, secret: &str) -> MemoryResult<()> {
        self.values
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(name.to_string(), secret.to_string());
        Ok(())
    }

    async fn remove(&self, name: &str) -> MemoryResult<()> {
        self.values
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(name);
        Ok(())
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct MemoryConfigFile {
    #[serde(default)]
    cloud_embedding: Option<CloudEmbeddingSettings>,
}

struct Inner {
    roots: MemoryRoots,
    store: MarkdownStore,
    writer: Mutex<Option<SqliteIndex>>,
    settings: RwLock<CloudEmbeddingSettings>,
    secrets: Arc<dyn MemorySecretStore>,
    policy: MemoryAccessPolicy,
}

#[derive(Clone)]
pub struct MemoryEngine {
    inner: Arc<Inner>,
}

const MAX_CACHED_MEMORY_ENGINES: usize = 16;
const CACHED_MEMORY_ENGINE_TTL: Duration = Duration::from_secs(120);

static CACHED_MEMORY_ENGINES: std::sync::LazyLock<
    Mutex<HashMap<MemoryRoots, (MemoryEngine, Instant)>>,
> = std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

type RamIndex = Arc<Mutex<Option<(MarkdownSnapshot, SqliteIndex)>>>;
type RootKeys = Vec<(MemoryScope, String)>;
static READ_INDEXES: LazyLock<Mutex<VecDeque<(RootKeys, RamIndex)>>> =
    LazyLock::new(Mutex::default);

/// Lightweight, bounded, version-keyed hot query cache for pure keyword searches on
/// `MemoryReadSnapshot`. Invalidates automatically whenever any underlying scope's
/// `Arc<ScopeFiles>` pointer changes (i.e. whenever Markdown on disk changes), and never
/// touches `MEMORY_WRITE_LOCK` or SQLite writer locks.
const MAX_HOT_QUERY_CACHE_ENTRIES: usize = 64;
const HOT_QUERY_CACHE_TTL: Duration = Duration::from_secs(30);

#[derive(Clone, PartialEq, Eq, Hash)]
struct HotQueryKey {
    /// Content-versioned scope identity: `(scope, scope_key, arc_ptr, file_versions)`.
    /// Including explicit `(relative_path, file.version)` pairs prevents ABA pointer reuse
    /// if an evicted `Arc<ScopeFiles>` is freed and reallocated at the same address.
    snapshot_version: Vec<(MemoryScope, String, usize, Vec<(String, String)>)>,
    policy: MemoryAccessPolicy,
    query: String,
    scope: Option<MemoryScope>,
    durability: Option<MemoryDurability>,
    include_superseded: bool,
    limit: usize,
}

struct HotQueryCache {
    order: VecDeque<HotQueryKey>,
    entries: HashMap<HotQueryKey, (Instant, MemorySearchResponse)>,
}

impl HotQueryCache {
    fn new() -> Self {
        Self {
            order: VecDeque::new(),
            entries: HashMap::new(),
        }
    }

    fn get(&mut self, key: &HotQueryKey) -> Option<MemorySearchResponse> {
        let now = Instant::now();
        if let Some((stored_at, resp)) = self.entries.get(key) {
            if now.duration_since(*stored_at) <= HOT_QUERY_CACHE_TTL {
                return Some(resp.clone());
            }
        }
        self.entries.remove(key);
        None
    }

    fn insert(&mut self, key: HotQueryKey, value: MemorySearchResponse) {
        let now = Instant::now();
        if self.entries.contains_key(&key) {
            self.entries.insert(key, (now, value));
            return;
        }
        while self.entries.len() >= MAX_HOT_QUERY_CACHE_ENTRIES {
            if let Some(oldest) = self.order.pop_front() {
                self.entries.remove(&oldest);
            } else {
                self.entries.clear();
                break;
            }
        }
        self.order.push_back(key.clone());
        self.entries.insert(key, (now, value));
    }
}

static HOT_KEYWORD_QUERY_CACHE: LazyLock<Mutex<HotQueryCache>> =
    LazyLock::new(|| Mutex::new(HotQueryCache::new()));

/// Candidate existing memory that closely matches a newly submitted `memory_remember` text.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NearDuplicateHint {
    pub existing_id: String,
    pub existing_title: String,
    pub existing_scope: MemoryScope,
    pub similarity: f32,
    pub suggestion: String,
}

/// Minimum token-set Jaccard similarity to emit a non-blocking near-duplicate merge hint on write.
const WRITE_NEAR_DUPLICATE_THRESHOLD: f32 = 0.80;

fn snapshot_version_tag(
    source: &MarkdownSnapshot,
) -> Vec<(MemoryScope, String, usize, Vec<(String, String)>)> {
    source
        .0
        .iter()
        .map(|arc| {
            let file_versions = arc
                .files
                .iter()
                .map(|(rel, sf)| (rel.clone(), sf.version.clone()))
                .collect();
            (
                arc.scope,
                arc.key.clone(),
                Arc::as_ptr(arc) as usize,
                file_versions,
            )
        })
        .collect()
}

fn ram_index(keys: RootKeys) -> RamIndex {
    let mut cache = READ_INDEXES.lock().unwrap_or_else(|e| e.into_inner());
    let slot = cache
        .iter()
        .position(|(k, _)| *k == keys)
        .and_then(|i| cache.remove(i))
        .unwrap_or_else(|| (keys, Arc::default()));
    let db = slot.1.clone();
    cache.push_back(slot);
    if cache.len() > MAX_CACHED_MEMORY_ENGINES {
        cache.pop_front();
    }
    db
}

/// A single authoritative revision for summary and recall. Capturing one never
/// initializes layouts, databases, credentials or maintenance. A Research host
/// needs only this type, not a writable engine.
#[derive(Clone)]
pub struct MemoryReadSnapshot {
    roots: MemoryRoots,
    source: MarkdownSnapshot,
    index: RamIndex,
    policy: MemoryAccessPolicy,
}

impl MemoryReadSnapshot {
    pub fn load(roots: &MemoryRoots) -> MemoryResult<Self> {
        Self::load_for_scope(roots, None)
    }

    /// An explicitly scoped lookup must not even enumerate other roots.
    pub fn load_for_scope(roots: &MemoryRoots, scope: Option<MemoryScope>) -> MemoryResult<Self> {
        Self::load_with_policy(roots, scope, MemoryAccessPolicy::Unrestricted)
    }

    /// Capture a Markdown snapshot strictly honoring `policy`.
    /// Blocked scopes (e.g. `Global` / `Assistant` under `RoomIsolated`) are never enumerated.
    pub fn load_with_policy(
        roots: &MemoryRoots,
        scope: Option<MemoryScope>,
        policy: MemoryAccessPolicy,
    ) -> MemoryResult<Self> {
        let scopes = match scope {
            None => policy.filter_read_scopes(roots.configured_scopes()),
            Some(scope) => {
                if !policy.allows_read_scope(scope) {
                    Vec::new()
                } else if roots.root_for(scope).is_some() {
                    vec![scope]
                } else {
                    return Err(MemoryError::Unavailable(format!(
                        "the {} memory scope is not configured",
                        scope.as_str()
                    )));
                }
            }
        };
        let source = MarkdownStore::new(roots.clone()).snapshot(&scopes)?;
        Ok(Self {
            roots: roots.clone(),
            index: ram_index(source.scope_keys()),
            source,
            policy,
        })
    }

    pub fn same_version(&self, other: &Self) -> bool {
        self.source.same_version(&other.source)
    }

    pub fn policy(&self) -> &MemoryAccessPolicy {
        &self.policy
    }

    pub fn summary_with_ids(&self, budget: usize) -> MemoryResult<(String, Vec<String>)> {
        MarkdownStore::render_summary_with_policy(&self.source, budget, &self.policy)
    }

    /// Entirely in memory after Markdown capture; never opens the disk DB or vault.
    pub fn search_keyword(
        &self,
        request: MemorySearchRequest,
    ) -> MemoryResult<MemorySearchResponse> {
        self.rank(request, None, false)
    }

    fn rank(
        &self,
        request: MemorySearchRequest,
        embedding: Option<QueryVector>,
        persistent: bool,
    ) -> MemoryResult<MemorySearchResponse> {
        let query = request.query.trim().to_owned();
        if query.is_empty() {
            return Err(MemoryError::InvalidEntry(
                "memory search requires a non-empty query".into(),
            ));
        }
        if let Some(scope) = request.scope {
            if !self.policy.allows_read_scope(scope) {
                return Ok(MemorySearchResponse {
                    query,
                    hits: Vec::new(),
                    degraded: None,
                    candidate_count: 0,
                    embedding_model: None,
                });
            }
        }
        let mut keys = self.source.scope_keys();
        keys.retain(|(s, _)| self.policy.allows_read_scope(*s));
        if let Some(scope) = request.scope {
            keys.retain(|(s, _)| *s == scope);
            if keys.is_empty() {
                return Err(MemoryError::Unavailable(format!(
                    "the {} memory scope is not configured",
                    scope.as_str()
                )));
            }
        }
        if keys.is_empty() {
            return Ok(MemorySearchResponse {
                query,
                hits: Vec::new(),
                degraded: None,
                candidate_count: 0,
                embedding_model: None,
            });
        }
        let history = request.include_superseded.unwrap_or(false);
        let limit = request.limit.unwrap_or(DEFAULT_SEARCH_LIMIT).clamp(1, 50);
        // Pure keyword searches against an unchanged Markdown snapshot revision can be served
        // directly from the bounded hot query cache without touching SQLite or any write lock.
        let hot_cache_key = embedding.is_none().then(|| HotQueryKey {
            snapshot_version: snapshot_version_tag(&self.source),
            policy: self.policy.clone(),
            query: query.clone(),
            scope: request.scope,
            durability: request.durability,
            include_superseded: history,
            limit,
        });
        if let Some(cache_key) = &hot_cache_key {
            if let Some(cached) = HOT_KEYWORD_QUERY_CACHE
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(cache_key)
            {
                return Ok(cached);
            }
        }
        let pool = (limit * 4).max(20);
        // Under RoomIsolated policy, never read the shared global disk DB.
        let disk = if persistent && !self.policy.is_room_isolated() {
            SqliteIndex::read_only(&self.roots.index_db)
        } else {
            Ok(None)
        };
        let selection = Selection {
            query: &query,
            keys: &keys,
            history,
            durability: request.durability,
            limit: pool,
        };
        let query_index = |db: &SqliteIndex| -> MemoryResult<_> {
            let keyword = db.keyword_pools(selection)?;
            let model = embedding.as_ref().map(|e| e.model.clone());
            let mut degraded = None;
            let (semantic, vectors) = if let Some(e) = &embedding {
                // Never initialize or lock the writer. Missing, busy, legacy or broken
                // vector stores cannot suppress authoritative Markdown/FTS matches.
                let result = match &disk {
                    Ok(Some(disk)) => db.exact_semantic(disk, selection, e, &keyword),
                    Ok(None) => Ok(Default::default()),
                    Err(err) => Err(MemoryError::Unavailable(err.to_string())),
                };
                match result {
                    Ok((sem, vecs)) => {
                        if sem.general.is_empty() {
                            degraded =
                                Some(format!("no matching indexed vectors for model {}", e.model));
                        }
                        (sem, vecs)
                    }
                    Err(err) => {
                        degraded = Some(format!("semantic retrieval degraded: {err}"));
                        Default::default()
                    }
                }
            } else {
                Default::default()
            };
            Ok((keyword, semantic, vectors, degraded, model))
        };
        let from_disk = disk
            .as_ref()
            .ok()
            .and_then(Option::as_ref)
            .filter(|db| db.covers(&self.source).unwrap_or(false))
            .and_then(|db| match query_index(db) {
                Ok(rows) => Some(rows),
                Err(e) => {
                    warn!("memory: disk keyword index unavailable, using Markdown snapshot: {e}");
                    None
                }
            });
        let (mut keyword, mut semantic, vectors, degraded, model) = if let Some(rows) = from_disk {
            rows
        } else {
            let mut cache = self.index.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((previous, db)) = cache.as_mut() {
                if !previous.same_version(&self.source) {
                    db.sync_snapshot(&self.source)?;
                    *previous = self.source.clone();
                }
            } else {
                let mut db = SqliteIndex::open(Path::new(":memory:"))?;
                db.sync_snapshot(&self.source)?;
                *cache = Some((self.source.clone(), db));
            }
            query_index(&cache.as_ref().expect("initialized RAM index").1)?
        };
        keyword.retain(|k| self.policy.allows_entry_read(&k.entry));
        semantic.retain(|s| self.policy.allows_entry_read(&s.entry));
        let candidate_count = keyword
            .iter()
            .map(|k| &k.entry.id)
            .chain(semantic.iter().map(|s| &s.entry.id))
            .collect::<HashSet<_>>()
            .len();
        let hits = hybrid_search::fuse_ranked(
            keyword,
            semantic,
            &vectors,
            &HybridOptions {
                limit,
                ..Default::default()
            },
        );
        let response = MemorySearchResponse {
            query,
            hits,
            degraded,
            candidate_count,
            embedding_model: model,
        };
        if let Some(cache_key) = hot_cache_key {
            HOT_KEYWORD_QUERY_CACHE
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(cache_key, response.clone());
        }
        Ok(response)
    }
}

impl MemoryEngine {
    /// Reuse writer/config state between host requests. Markdown freshness is
    /// checked independently of this engine cache on every new read snapshot.
    pub fn open_cached(roots: MemoryRoots) -> MemoryResult<Self> {
        let now = Instant::now();
        {
            let guard = CACHED_MEMORY_ENGINES
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some((engine, opened_at)) = guard.get(&roots) {
                if now.duration_since(*opened_at) < CACHED_MEMORY_ENGINE_TTL {
                    return Ok(engine.clone());
                }
            }
        }
        let engine = Self::open(roots.clone())?;
        let mut guard = CACHED_MEMORY_ENGINES
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.len() >= MAX_CACHED_MEMORY_ENGINES && !guard.contains_key(&roots) {
            guard.clear();
        }
        guard.insert(roots, (engine.clone(), Instant::now()));
        Ok(engine)
    }

    /// Open or reuse a process-cached engine for `roots` using an explicit
    /// secret store.
    pub fn open_cached_with_secrets(
        roots: MemoryRoots,
        secrets: Arc<dyn MemorySecretStore>,
    ) -> MemoryResult<Self> {
        let now = Instant::now();
        {
            let guard = CACHED_MEMORY_ENGINES
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some((engine, opened_at)) = guard.get(&roots) {
                if now.duration_since(*opened_at) < CACHED_MEMORY_ENGINE_TTL {
                    return Ok(engine.clone());
                }
            }
        }
        let engine = Self::open_with_secrets(roots.clone(), secrets)?;
        let mut guard = CACHED_MEMORY_ENGINES
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.len() >= MAX_CACHED_MEMORY_ENGINES && !guard.contains_key(&roots) {
            guard.clear();
        }
        guard.insert(roots, (engine.clone(), Instant::now()));
        Ok(engine)
    }

    /// Open the engine rooted at `roots`, defaulting to the encrypted vault at
    /// `<credential_dir>/memory-credentials.*` for the cloud embedding key.
    pub fn open(roots: MemoryRoots) -> MemoryResult<Self> {
        let secrets = Arc::new(VaultSecretStore::new(&roots.credential_dir));
        Self::open_with_secrets(roots, secrets)
    }

    pub fn open_with_secrets(
        roots: MemoryRoots,
        secrets: Arc<dyn MemorySecretStore>,
    ) -> MemoryResult<Self> {
        Self::open_with_secrets_and_policy(roots, secrets, MemoryAccessPolicy::Unrestricted)
    }

    /// Open a policy-enforced engine (e.g. `MemoryAccessPolicy::RoomIsolated`).
    pub fn open_with_policy(
        roots: MemoryRoots,
        policy: MemoryAccessPolicy,
    ) -> MemoryResult<Self> {
        let secrets = Arc::new(VaultSecretStore::new(&roots.credential_dir));
        Self::open_with_secrets_and_policy(roots, secrets, policy)
    }

    pub fn open_with_secrets_and_policy(
        roots: MemoryRoots,
        secrets: Arc<dyn MemorySecretStore>,
        policy: MemoryAccessPolicy,
    ) -> MemoryResult<Self> {
        let store = MarkdownStore::new(roots.clone());
        let settings = read_settings(&roots.config_file);
        debug!(
            "memory: engine opened at {} (index {}, room_isolated={})",
            roots.global_root.display(),
            roots.index_db.display(),
            policy.is_room_isolated()
        );
        Ok(Self {
            inner: Arc::new(Inner {
                roots,
                store,
                writer: Mutex::default(),
                settings: RwLock::new(settings),
                secrets,
                policy,
            }),
        })
    }

    pub fn access_policy(&self) -> &MemoryAccessPolicy {
        &self.inner.policy
    }

    /// Resolve the standard roots for a host view. `workspace` enables the
    /// project scope (private `<workspace>/<hidden_data_directory>/memory`),
    /// `assistant_id` the assistant scope, and `session_id` the session scope.
    ///
    /// When `workspace` points inside the local `personal_assistant/` directory,
    /// it is mapped to the `assistant` scope rather than creating a nested
    /// `.flint/memory` project store inside the assistant workspace.
    pub fn default_roots(
        workspace: Option<&Path>,
        assistant_id: Option<&str>,
        session_id: Option<&str>,
    ) -> MemoryResult<MemoryRoots> {
        let is_assistant_workspace = workspace.is_some_and(|path| {
            flint_host_paths::try_resolve_host_paths()
                .map(|pm| pm.is_local_assistant_workspace_path(&path.to_string_lossy()))
                .unwrap_or(false)
        });
        Self::roots_for_workspace(workspace, is_assistant_workspace, assistant_id, session_id)
    }

    /// Resolve standard roots when the caller already knows whether `workspace`
    /// is an assistant workspace (e.g., from `WorkspaceKind::Assistant`).
    pub fn roots_for_workspace(
        workspace: Option<&Path>,
        is_assistant_workspace: bool,
        assistant_id: Option<&str>,
        session_id: Option<&str>,
    ) -> MemoryResult<MemoryRoots> {
        Self::roots_for_workspace_with_assistant_root(
            workspace,
            is_assistant_workspace,
            assistant_id,
            None,
            session_id,
        )
    }

    /// Resolve a host view using the assistant workspace supplied by its owner
    /// (e.g. WorkspaceStore). A project cwd and its assistant root are independent.
    /// Only legacy callers without an explicit root use the id-based fallback.
    pub fn roots_for_workspace_with_assistant_root(
        workspace: Option<&Path>,
        is_assistant_workspace: bool,
        assistant_id: Option<&str>,
        assistant_root: Option<&Path>,
        session_id: Option<&str>,
    ) -> MemoryResult<MemoryRoots> {
        let paths = flint_host_paths::try_resolve_host_paths().map_err(|error| {
            MemoryError::Unavailable(format!("application paths are not initialized: {error}"))
        })?;
        Self::resolve_workspace_roots(
            paths.as_ref(),
            workspace,
            is_assistant_workspace,
            assistant_id,
            assistant_root,
            session_id,
        )
    }

    /// Resolve a view against an explicit host (also usable by isolated daemon adapters).
    pub fn resolve_workspace_roots(
        path_manager: &dyn flint_host_paths::FlintHostPaths,
        workspace: Option<&Path>,
        is_assistant_workspace: bool,
        assistant_id: Option<&str>,
        assistant_root: Option<&Path>,
        session_id: Option<&str>,
    ) -> MemoryResult<MemoryRoots> {
        let memory_home = path_manager.product_home_dir().join("memory");
        let mut roots = MemoryRoots::new(memory_home.clone())
            .with_credential_dir(path_manager.user_data_dir().join("memory"));

        let normalized_assistant_id = assistant_id.map(str::trim).filter(|id| !id.is_empty());
        if let Some(workspace) = workspace.filter(|_| !is_assistant_workspace) {
            let private_root = workspace
                .join(flint_host_paths::hidden_data_directory())
                .join("memory");
            roots = roots.with_project(private_root, workspace);
        }
        if let Some(root) = assistant_root {
            if !root.is_absolute() {
                return Err(MemoryError::InvalidEntry(
                    "assistant_root must be an absolute host path".into(),
                ));
            }
            roots = roots.with_assistant(root);
        } else if is_assistant_workspace {
            roots = roots.with_assistant(workspace.map(Path::to_owned).unwrap_or_else(|| {
                path_manager.resolve_assistant_workspace_dir(normalized_assistant_id, None)
            }));
        } else if let Some(id) = normalized_assistant_id {
            roots =
                roots.with_assistant(path_manager.resolve_assistant_workspace_dir(Some(id), None));
        }
        if let Some(session_id) = session_id.map(str::trim).filter(|id| !id.is_empty()) {
            roots = roots.with_session(
                memory_home
                    .join("sessions")
                    .join(sanitize_path_component(session_id)),
            );
        }
        Ok(roots)
    }

    pub fn roots(&self) -> &MemoryRoots {
        &self.inner.roots
    }

    pub fn default_scope(&self) -> MemoryScope {
        if self.inner.policy.is_room_isolated() {
            return MemoryScope::Room;
        }
        if self.inner.roots.project_root.is_some() {
            MemoryScope::Project
        } else if self.inner.roots.assistant_root.is_some() {
            MemoryScope::Assistant
        } else {
            MemoryScope::Global
        }
    }

    pub async fn list(&self, options: MemoryListOptions) -> MemoryResult<MemoryWorkbenchSnapshot> {
        let inner = Arc::clone(&self.inner);
        blocking(move || {
            let visible_scopes: Vec<MemoryScope> = if inner.policy.is_room_isolated() {
                inner
                    .policy
                    .filter_read_scopes(inner.roots.configured_scopes())
            } else {
                inner.roots.workbench_scopes()
            };
            let scan = inner.store.snapshot(&visible_scopes)?;
            let mut all: Vec<MemoryEntry> = scan
                .entries()
                .filter(|located| {
                    if inner.policy.is_room_isolated() {
                        inner.policy.allows_entry_read(&located.entry)
                    } else {
                        located.entry.scope.is_workbench_visible()
                    }
                })
                .map(|located| located.entry.clone())
                .collect();
            all.sort_by(|left, right| {
                right
                    .pinned
                    .cmp(&left.pinned)
                    .then_with(|| right.updated_at.cmp(&left.updated_at))
                    .then_with(|| left.id.cmp(&right.id))
            });

            let include_superseded = options.include_superseded.unwrap_or(false);
            let entries = all
                .iter()
                .filter(|entry| include_superseded || !entry.is_superseded())
                .filter(|entry| {
                    options
                        .scope
                        .map(|scope| {
                            entry.scope == scope && inner.policy.allows_read_scope(scope)
                        })
                        .unwrap_or(true)
                })
                .cloned()
                .collect::<Vec<_>>();

            let scopes = visible_scopes
                .into_iter()
                .map(|scope| {
                    let scoped = all
                        .iter()
                        .filter(|entry| entry.scope == scope && !entry.is_superseded());
                    let evergreen_count = scoped
                        .clone()
                        .filter(|entry| entry.durability == MemoryDurability::Evergreen)
                        .count();
                    let episodic_count = scoped
                        .clone()
                        .filter(|entry| entry.durability == MemoryDurability::Episodic)
                        .count();
                    MemoryScopeDescriptor {
                        id: scope,
                        entry_count: evergreen_count + episodic_count,
                        evergreen_count,
                        episodic_count,
                        path: if inner.policy.is_room_isolated() {
                            None
                        } else {
                            inner
                                .roots
                                .root_for(scope)
                                .map(|path| path.to_string_lossy().to_string())
                        },
                    }
                })
                .collect::<Vec<_>>();

            Ok(MemoryWorkbenchSnapshot {
                entries,
                scopes,
                generated_at: now_rfc3339(),
            })
        })
        .await
    }

    pub async fn remember(&self, request: MemoryRememberRequest) -> MemoryResult<MemoryEntry> {
        let scope = match request.scope {
            Some(scope) => scope,
            None => self.default_scope(),
        };
        if !self.inner.policy.allows_write_scope(scope) {
            return Err(MemoryError::PolicyDenied(format!(
                "writing to the {} memory scope is blocked under the active room isolation policy",
                scope.as_str()
            )));
        }
        self.require_scope(scope)?;
        let _guard = MEMORY_WRITE_LOCK.lock().await;
        let mut request = request;
        request.scope = Some(scope);
        // `source` marks imported read-only facts. Only the import path inside
        // the Markdown store may set it; an explicit remember must not spoof it.
        request.source = None;
        let inner = Arc::clone(&self.inner);
        let entry = blocking(move || {
            let entry = if inner.policy.is_room_isolated() {
                if let Some(supersedes) = request
                    .supersedes
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                {
                    inner
                        .store
                        .supersede_in_scope(MemoryScope::Room, supersedes, &request)?
                } else {
                    inner.store.remember(&request)?
                }
            } else {
                inner.store.remember(&request)?
            };
            // Markdown is authoritative. A derived-index failure must not make
            // the caller retry a write that already landed.
            if !inner.policy.is_room_isolated() {
                if let Err(error) = refresh_index(&inner) {
                    warn!("memory: remembered entry persisted but index refresh failed: {error}");
                }
            }
            Ok(entry)
        })
        .await?;
        // Write-time indexing: try to embed the new entry right away so a search
        // moments later can rank it semantically, without ever blocking or
        // failing the write that already landed.
        self.promptly_embed_new_entry(entry.clone());
        Ok(entry)
    }

    /// Fire-and-forget single-entry embedding for a freshly remembered entry.
    ///
    /// Bounded to [`PROMPT_EMBEDDING_TIMEOUT`] and fully detached: the write has
    /// already landed, so any transport failure, provider rejection or timeout
    /// only logs and leaves the entry to the newest-first background backfill.
    /// The writer mutex is taken directly (never `MEMORY_WRITE_LOCK`) so a slow
    /// endpoint cannot stall other remembers; a repeat write of the same entry
    /// id while an attempt is in flight is dropped as redundant.
    fn promptly_embed_new_entry(&self, entry: MemoryEntry) {
        if self.inner.policy.is_room_isolated() || !self.current_settings().enabled {
            return;
        }
        let inflight_key = format!(
            "{}|{}",
            entry.id,
            crate::sqlite_index::entry_content_hash(&entry)
                .unwrap_or_else(|_| entry.updated_at.clone())
        );
        if !PROMPT_EMBEDDING_INFLIGHT
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(inflight_key.clone())
        {
            return;
        }
        let engine = self.clone();
        tokio::spawn(async move {
            let _guard = InflightEntryGuard(inflight_key);
            let outcome = tokio::time::timeout(PROMPT_EMBEDDING_TIMEOUT, async {
                let settings = engine.current_settings();
                let provider = engine.build_provider(&settings).await?;
                let fingerprint = provider.fingerprint();
                let model = provider.model().to_owned();
                let rows = embedding::embed_entries(provider.as_ref(), &[entry]).await?;
                let inner = Arc::clone(&engine.inner);
                let stored = blocking(move || {
                    with_writer(&inner, |db| {
                        db.prepare_embeddings(&fingerprint)?;
                        db.store_embeddings_for(&model, Some(&fingerprint), &rows)
                    })
                })
                .await?;
                if stored.is_none() {
                    debug!("memory: prompt embedding skipped after an embedding model switch");
                }
                Ok::<(), MemoryError>(())
            })
            .await;
            match outcome {
                Ok(Ok(())) => {}
                Ok(Err(error)) => {
                    warn!("memory: prompt embedding deferred to backfill: {error}")
                }
                Err(_) => warn!("memory: prompt embedding timed out; deferred to backfill"),
            }
        });
    }

    /// Inspect readable scopes (honoring `MemoryAccessPolicy`) for an active entry that is
    /// near-duplicate to `candidate_text` (excluding `exclude_id`). Read-only and lock-free
    /// against `MEMORY_WRITE_LOCK`, designed for non-blocking write-time merge hints.
    pub async fn find_near_duplicate_hint(
        &self,
        candidate_text: &str,
        scope: Option<MemoryScope>,
        exclude_id: Option<&str>,
    ) -> MemoryResult<Option<NearDuplicateHint>> {
        let candidate_tokens = token_set(candidate_text);
        if candidate_tokens.is_empty() {
            return Ok(None);
        }
        let inner = Arc::clone(&self.inner);
        let exclude = exclude_id.map(ToString::to_string);
        blocking(move || {
            let scopes = match scope {
                Some(s) if inner.policy.allows_read_scope(s) && inner.roots.root_for(s).is_some() => {
                    vec![s]
                }
                Some(_) => return Ok(None),
                None => inner
                    .policy
                    .filter_read_scopes(inner.roots.configured_scopes()),
            };
            let snap = inner.store.snapshot(&scopes)?;
            let mut best: Option<(f32, &MemoryEntry)> = None;
            for located in snap.entries() {
                let entry = &located.entry;
                if entry.is_superseded() || !inner.policy.allows_entry_read(entry) {
                    continue;
                }
                if exclude.as_deref() == Some(entry.id.as_str()) {
                    continue;
                }
                let sim = token_set_similarity(&candidate_tokens, &token_set(&entry.text));
                if sim >= WRITE_NEAR_DUPLICATE_THRESHOLD
                    && best.is_none_or(|(best_sim, _)| sim > best_sim)
                {
                    best = Some((sim, entry));
                }
            }
            Ok(best.map(|(similarity, existing)| NearDuplicateHint {
                existing_id: existing.id.clone(),
                existing_title: existing.title.clone(),
                existing_scope: existing.scope,
                similarity,
                suggestion: format!(
                    "A very similar memory ({}, {:.0}% token overlap) already exists; prefer updating or passing `supersedes: \"{}\"` on future edits to avoid duplicate entries.",
                    existing.id,
                    similarity * 100.0,
                    existing.id
                ),
            }))
        })
        .await
    }

    pub async fn update_entry(
        &self,
        id: &str,
        patch: MemoryEntryPatch,
    ) -> MemoryResult<MemoryEntry> {
        if patch.is_empty() {
            return Err(MemoryError::InvalidEntry(
                "memory update carries no fields".to_string(),
            ));
        }
        let _guard = MEMORY_WRITE_LOCK.lock().await;
        let inner = Arc::clone(&self.inner);
        let id = id.to_string();
        let entry = blocking(move || {
            let entry = if inner.policy.is_room_isolated() {
                inner.store.update_in_scope(MemoryScope::Room, &id, &patch)?
            } else {
                inner.store.update(&id, &patch)?
            };
            if !inner.policy.is_room_isolated() {
                if let Err(error) = refresh_index(&inner) {
                    warn!("memory: updated entry persisted but index refresh failed: {error}");
                }
            }
            Ok(entry)
        })
        .await?;
        drop(_guard);
        // Re-embed active entries right away after an edit invalidates their
        // content_hash, so semantic recall sees the updated text immediately.
        if !entry.is_superseded() {
            self.promptly_embed_new_entry(entry.clone());
        }
        Ok(entry)
    }

    pub async fn forget(&self, id: &str) -> MemoryResult<bool> {
        let _guard = MEMORY_WRITE_LOCK.lock().await;
        let inner = Arc::clone(&self.inner);
        let id = id.to_string();
        blocking(move || {
            let forgotten = if inner.policy.is_room_isolated() {
                inner.store.forget_in_scope(MemoryScope::Room, &id)?
            } else {
                inner.store.forget(&id)?
            };
            if !inner.policy.is_room_isolated() {
                if let Err(error) = refresh_index(&inner) {
                    warn!("memory: forgotten entry persisted but index refresh failed: {error}");
                }
            }
            Ok(forgotten)
        })
        .await
    }

    pub async fn summary(&self, budget: usize) -> MemoryResult<String> {
        let inner = Arc::clone(&self.inner);
        blocking(move || {
            let scopes = inner.policy.filter_read_scopes(inner.roots.configured_scopes());
            let snap = inner.store.snapshot(&scopes)?;
            MarkdownStore::render_summary_with_policy(
                &snap,
                budget.clamp(400, 4_000),
                &inner.policy,
            )
            .map(|(summary, _)| summary)
        })
        .await
    }

    pub async fn reindex(&self) -> MemoryResult<usize> {
        if self.inner.policy.is_room_isolated() {
            return Err(MemoryError::PolicyDenied(
                "cross-scope reindex is blocked under room isolation policy".to_string(),
            ));
        }
        let inner = Arc::clone(&self.inner);
        let count = blocking(move || {
            let source = inner.store.snapshot(&inner.roots.configured_scopes())?;
            with_writer(&inner, |index| {
                let n = index.rebuild_snapshot(&source)?;
                flush_queued_access(&inner, index)?;
                Ok(n)
            })
        })
        .await?;
        self.backfill_embeddings(&self.roots().configured_scopes())
            .await?;
        Ok(count)
    }

    /// Backfills missing embeddings for all currently configured scopes without
    /// rebuilding the full Markdown/FTS snapshot.
    pub async fn backfill_configured_embeddings(&self) -> MemoryResult<()> {
        if self.inner.policy.is_room_isolated() {
            return Ok(());
        }
        self.backfill_embeddings(&self.roots().configured_scopes())
            .await
    }

    /// Hybrid retrieval: keyword hits always, semantic ranking when cloud
    /// embeddings are configured and reachable.
    pub async fn search(&self, request: MemorySearchRequest) -> MemoryResult<MemorySearchResponse> {
        let query = request.query.trim().to_string();
        if query.is_empty() {
            return Err(MemoryError::InvalidEntry(
                "memory search requires a non-empty query".into(),
            ));
        }
        if let Some(scope) = request.scope {
            if !self.inner.policy.allows_read_scope(scope) {
                return Ok(MemorySearchResponse {
                    query,
                    hits: Vec::new(),
                    degraded: None,
                    candidate_count: 0,
                    embedding_model: None,
                });
            }
        }
        let roots = self.roots().clone();
        let scope = request.scope;
        let policy = self.inner.policy.clone();
        let snapshot =
            blocking(move || MemoryReadSnapshot::load_with_policy(&roots, scope, policy)).await?;
        self.search_snapshot(snapshot, request).await
    }

    /// Hybrid retrieval against the exact same revision that supplied a prompt summary.
    pub async fn search_snapshot(
        &self,
        snapshot: MemoryReadSnapshot,
        request: MemorySearchRequest,
    ) -> MemoryResult<MemorySearchResponse> {
        if &snapshot.roots != self.roots() {
            return Err(MemoryError::InvalidEntry(
                "memory snapshot belongs to another view".into(),
            ));
        }
        if snapshot.policy() != self.access_policy() {
            return Err(MemoryError::PolicyDenied(
                "memory snapshot access policy does not match engine policy".into(),
            ));
        }
        let query = request.query.trim();
        if query.is_empty() {
            return Err(MemoryError::InvalidEntry(
                "memory search requires a non-empty query".into(),
            ));
        }
        if let Some(scope) = request.scope {
            if !self.inner.policy.allows_read_scope(scope) {
                return Ok(MemorySearchResponse {
                    query: query.to_string(),
                    hits: Vec::new(),
                    degraded: None,
                    candidate_count: 0,
                    embedding_model: None,
                });
            }
        }
        self.resolve_search_scopes(request.scope)?;
        let settings = self.current_settings();
        let mut degraded = None;
        let embedding = if settings.enabled {
            let result = async {
                let provider = self.build_provider(&settings).await?;
                let mut vectors = provider.embed(&[query.to_owned()]).await?;
                let vector = vectors
                    .pop()
                    .filter(|v| !v.is_empty() && v.iter().all(|n| n.is_finite()))
                    .ok_or_else(|| MemoryError::Unavailable("invalid query embedding".into()))?;
                Ok::<_, MemoryError>(QueryVector {
                    model: provider.model().to_owned(),
                    fingerprint: provider.fingerprint(),
                    vector,
                })
            }
            .await;
            match result {
                Ok(v) => Some(v),
                Err(err) => {
                    degraded = Some(format!("semantic retrieval degraded: {err}"));
                    None
                }
            }
        } else {
            None
        };
        let track = request.track_access.unwrap_or(false) && !self.inner.policy.is_room_isolated();
        let mut result = blocking(move || snapshot.rank(request, embedding, true)).await?;
        result
            .hits
            .retain(|hit| self.inner.policy.allows_entry_read(&hit.entry));
        if degraded.is_some() {
            result.degraded = degraded;
        }
        if track {
            queue_access(&self.roots().index_db, &result);
        }
        Ok(result)
    }

    /// Latest consolidation diff, or `None` when no consolidation has run.
    pub async fn consolidation_diff(
        &self,
        commit_id: Option<String>,
    ) -> MemoryResult<Option<MemoryConsolidationDiff>> {
        if self.inner.policy.is_room_isolated() {
            return Err(MemoryError::PolicyDenied(
                "consolidation diff is blocked under room isolation policy".to_string(),
            ));
        }
        match commit_id {
            Some(commit_id) => self.diff_for_commit(&commit_id).await.map(Some),
            None => {
                let inner = Arc::clone(&self.inner);
                let last = blocking(
                    move || match SqliteIndex::read_only(&inner.roots.index_db)? {
                        Some(db) => db.last_consolidation(),
                        None => Ok(None),
                    },
                )
                .await?;
                let Some(last) = last else {
                    return Ok(None);
                };
                let Some(root) = self.inner.roots.root_for(last.scope) else {
                    return Ok(None);
                };
                // The record is global but the selected workspace is not. A
                // stale record from another project must not fail the workbench.
                match SnapshotRepo::new(root.clone()).diff(&last.commit_id).await {
                    Ok(diff) => Ok(Some(diff)),
                    Err(MemoryError::SnapshotCommitNotFound { .. }) => Ok(None),
                    Err(error) => Err(error),
                }
            }
        }
    }

    pub async fn rollback_consolidation(
        &self,
        commit_id: &str,
    ) -> MemoryResult<MemoryRollbackResult> {
        if self.inner.policy.is_room_isolated() {
            return Err(MemoryError::PolicyDenied(
                "consolidation rollback is blocked under room isolation policy".to_string(),
            ));
        }
        // Locate and revert under the same lock: a consolidation that commits
        // between the lookup and the revert would make this rollback race a
        // newer snapshot.
        let _guard = MEMORY_WRITE_LOCK.lock().await;
        let mut owner: Option<(MemoryScope, SnapshotRepo)> = None;
        for scope in self.snapshot_scopes() {
            let Some(root) = self.inner.roots.root_for(scope) else {
                continue;
            };
            let repo = SnapshotRepo::new(root.clone());
            if repo.contains_commit(commit_id).await {
                owner = Some((scope, repo));
                break;
            }
        }
        let Some((scope, repo)) = owner else {
            return Err(MemoryError::SnapshotCommitNotFound {
                commit_id: commit_id.to_string(),
            });
        };

        let store = self.inner.store.clone();
        let _locked = blocking(move || store.lock_scope(scope)).await?;
        let result = repo.rollback(commit_id).await?;

        let inner = Arc::clone(&self.inner);
        let commit = result.commit_id.clone();
        blocking(move || {
            let metadata = with_writer(&inner, |index| { match index.last_consolidation() {
                Ok(Some(last)) if last.commit_id == commit => {
                    if let Err(error) = index.set_last_consolidation(None) {
                        warn!("memory: rollback cleared snapshots but index metadata update failed: {error}");
                    }
                }
                Ok(_) => {}
                Err(error) => {
                    warn!("memory: rollback succeeded but index metadata was unreadable: {error}");
                }
            }
            Ok(()) });
            if let Err(err) = metadata { warn!("memory: rollback metadata unavailable: {err}"); }
            if let Err(error) = refresh_index(&inner) {
                warn!("memory: rollback succeeded but index refresh failed: {error}");
            }
            Ok::<(), MemoryError>(())
        })
        .await?;
        info!(
            "memory: rolled back consolidation {} ({} files)",
            result.commit_id, result.restored_files
        );
        Ok(result)
    }

    /// Run consolidation for one snapshot-capable scope and commit it.
    pub async fn consolidate(&self, scope: MemoryScope) -> MemoryResult<ConsolidationPlan> {
        self.consolidate_with_snapshot(scope, false).await
    }

    /// Apply the same import/merge/prune policy, without automatically staging
    /// unrelated files or pending user changes from an assistant workspace.
    pub(crate) async fn consolidate_for_maintenance(
        &self,
        scope: MemoryScope,
    ) -> MemoryResult<ConsolidationPlan> {
        self.consolidate_with_snapshot(scope, true).await
    }

    async fn consolidate_with_snapshot(
        &self,
        scope: MemoryScope,
        background: bool,
    ) -> MemoryResult<ConsolidationPlan> {
        if self.inner.policy.is_room_isolated() {
            return Err(MemoryError::PolicyDenied(
                "consolidation is blocked under room isolation policy".to_string(),
            ));
        }
        if !scope.supports_snapshots() {
            return Err(MemoryError::Unavailable(format!(
                "the {} scope does not keep snapshots",
                scope.as_str()
            )));
        }
        let Some(root) = self.inner.roots.root_for(scope).cloned() else {
            return Err(MemoryError::Unavailable(format!(
                "the {} scope is not configured",
                scope.as_str()
            )));
        };
        let _guard = MEMORY_WRITE_LOCK.lock().await;
        let store = self.inner.store.clone();
        let transaction = blocking(move || {
            let locked = store.lock_scope(scope)?;
            locked.ensure_layout(scope)?;
            Ok(locked)
        })
        .await?;
        let repo = if background {
            SnapshotRepo::for_maintenance(root)
        } else {
            SnapshotRepo::new(root)
        };
        repo.ensure_baseline().await?;
        // Never fold a half-finished rollback into the input snapshot.
        repo.abort_stale_revert().await;
        // Facts written since the last snapshot get their own commit before
        // consolidation rewrites lines. Rolling back the consolidation commit
        // then restores the pre-consolidation entries instead of deleting
        // memories that were remembered in the meantime.
        let _ = repo.commit("Memory consolidation input").await?;

        let store = transaction.clone();
        let plan = blocking(move || consolidation::consolidate(&store, scope)).await?;
        if plan.changed() {
            let message = format!("Memory consolidation: {}", plan.summary());
            if let Some(commit_id) = repo.commit(&message).await? {
                let record = LastConsolidation {
                    scope,
                    commit_id,
                    committed_at: now_rfc3339(),
                    summary: plan.summary(),
                };
                let inner = Arc::clone(&self.inner);
                if let Err(error) = blocking(move || {
                    with_writer(&inner, |db| db.set_last_consolidation(Some(&record)))
                })
                .await
                {
                    warn!(
                        "memory: consolidation committed but latest-diff metadata failed: {error}"
                    );
                }
            }
        }
        let inner = Arc::clone(&self.inner);
        let refreshed = blocking(move || refresh_index(&inner)).await;
        drop(transaction);
        drop(_guard);
        if let Err(error) = refreshed {
            warn!("memory: consolidation succeeded but index refresh failed: {error}");
        } else if background {
            if let Err(err) = self.backfill_embeddings(&[scope]).await {
                warn!("memory: background embedding backfill failed: {err}");
            }
        }
        Ok(plan)
    }

    pub async fn cloud_embedding_config(&self) -> MemoryResult<CloudEmbeddingConfigView> {
        if self.inner.policy.is_room_isolated() {
            return Err(MemoryError::PolicyDenied(
                "cloud embedding config is blocked under room isolation policy".to_string(),
            ));
        }
        self.config_view().await
    }

    pub async fn set_cloud_embedding_config(
        &self,
        write: CloudEmbeddingConfigWrite,
    ) -> MemoryResult<CloudEmbeddingConfigView> {
        if self.inner.policy.is_room_isolated() {
            return Err(MemoryError::PolicyDenied(
                "modifying cloud embedding config is blocked under room isolation policy"
                    .to_string(),
            ));
        }
        let _guard = MEMORY_WRITE_LOCK.lock().await;
        let mut settings = self.current_settings();
        settings.enabled = write.enabled;
        settings.endpoint = write.endpoint.trim().to_string();
        settings.model = write.model.trim().to_string();
        let settings = settings.normalized();
        if settings.enabled && (settings.endpoint.is_empty() || settings.model.is_empty()) {
            return Err(MemoryError::InvalidEntry(
                "cloud embeddings need both an endpoint and a model".to_string(),
            ));
        }

        let path = self.inner.roots.config_file.clone();
        // Validate and load the existing object before touching the vault: a
        // malformed file must not leave a changed key behind a failed save.
        let preflight_path = path.clone();
        let config = blocking(move || read_config_object(&preflight_path)).await?;

        let has_api_key_update = write.api_key.is_some();
        let previous_secret = if has_api_key_update {
            self.inner.secrets.get(CLOUD_EMBEDDING_SECRET_NAME).await?
        } else {
            None
        };
        match write.api_key {
            Some(api_key) if api_key.trim().is_empty() => {
                self.inner
                    .secrets
                    .remove(CLOUD_EMBEDDING_SECRET_NAME)
                    .await?;
            }
            Some(api_key) => {
                self.inner
                    .secrets
                    .set(CLOUD_EMBEDDING_SECRET_NAME, api_key.trim())
                    .await?;
            }
            None => {}
        }

        let persisted = settings.clone();
        let config_write = blocking(move || {
            // Preserve keys written by a newer build. Rewriting the whole file
            // from this build's struct would silently drop them on downgrade.
            let mut config = config;
            config["cloud_embedding"] = serde_json::to_value(&persisted)?;
            let encoded = serde_json::to_string_pretty(&config)?;
            write_text_atomic(&path, &format!("{encoded}\n"))
        })
        .await;
        if let Err(error) = config_write {
            if has_api_key_update {
                // Best effort: keep the vault and the persisted settings in step
                // when only the config file rejects the update.
                let restored = match previous_secret {
                    Some(secret) => {
                        self.inner
                            .secrets
                            .set(CLOUD_EMBEDDING_SECRET_NAME, &secret)
                            .await
                    }
                    None => self.inner.secrets.remove(CLOUD_EMBEDDING_SECRET_NAME).await,
                };
                if let Err(restore_error) = restored {
                    warn!("memory: could not restore the previous embedding key: {restore_error}");
                }
            }
            return Err(error);
        }
        *self
            .inner
            .settings
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = settings;
        debug!("memory: cloud embedding settings updated");
        self.config_view().await
    }

    /// Probe an embedding endpoint without persisting anything. Transport and
    /// configuration failures stay `Err`; an HTTP rejection is `ok = false` so
    /// the dialog can show the provider's message.
    pub async fn test_cloud_embedding(
        &self,
        request: CloudEmbeddingTestRequest,
    ) -> MemoryResult<CloudEmbeddingTestResult> {
        if self.inner.policy.is_room_isolated() {
            return Err(MemoryError::PolicyDenied(
                "testing cloud embedding is blocked under room isolation policy".to_string(),
            ));
        }
        let endpoint = request.endpoint.trim().to_string();
        let model = request.model.trim().to_string();
        let api_key = match request.api_key.map(|key| key.trim().to_string()) {
            Some(key) if !key.is_empty() => key,
            _ => self
                .inner
                .secrets
                .get(CLOUD_EMBEDDING_SECRET_NAME)
                .await?
                .unwrap_or_default(),
        };
        let settings = CloudEmbeddingSettings {
            enabled: true,
            endpoint,
            model: model.clone(),
            dimensions: None,
            batch_size: 1,
            timeout_ms: PROBE_TIMEOUT_MS,
        }
        .normalized();
        let provider = OpenAiEmbeddingClient::from_settings(&settings, api_key)?;
        let started = Instant::now();
        let probe = vec![embedding::probe_text().to_string()];
        match provider.embed(&probe).await {
            Ok(mut vectors) => {
                let dimensions = vectors.pop().map(|vector| vector.len());
                Ok(CloudEmbeddingTestResult {
                    ok: true,
                    latency_ms: started.elapsed().as_millis() as u64,
                    model,
                    dimensions,
                })
            }
            Err(MemoryError::EmbeddingRejected { status, body }) => {
                warn!("memory: embedding probe rejected with HTTP {status}");
                debug!("memory: embedding probe body: {body}");
                Ok(CloudEmbeddingTestResult {
                    ok: false,
                    latency_ms: started.elapsed().as_millis() as u64,
                    model,
                    dimensions: None,
                })
            }
            Err(error) => Err(error),
        }
    }

    async fn config_view(&self) -> MemoryResult<CloudEmbeddingConfigView> {
        let settings = self.current_settings();
        let secret = self.inner.secrets.get(CLOUD_EMBEDDING_SECRET_NAME).await?;
        let has_api_key = secret
            .as_ref()
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false);
        Ok(CloudEmbeddingConfigView {
            enabled: settings.enabled,
            endpoint: settings.endpoint,
            model: settings.model,
            has_api_key,
            api_key_masked: secret
                .filter(|value| !value.trim().is_empty())
                .map(|value| mask_secret(&value)),
        })
    }

    async fn build_provider(
        &self,
        settings: &CloudEmbeddingSettings,
    ) -> MemoryResult<Arc<dyn EmbeddingProvider>> {
        let api_key = self
            .inner
            .secrets
            .get(CLOUD_EMBEDDING_SECRET_NAME)
            .await?
            .unwrap_or_default();
        let provider = OpenAiEmbeddingClient::from_settings(settings, api_key)?;
        Ok(Arc::new(provider))
    }

    /// Explicit rebuild and host-enabled background maintenance own document
    /// embedding. Search embeds only its query, even on an entirely cold index.
    async fn backfill_embeddings(&self, scopes: &[MemoryScope]) -> MemoryResult<()> {
        self.backfill_embeddings_bounded(scopes, None)
            .await
            .map(|_| ())
    }

    /// Incrementally refresh the SQLite index without touching Git snapshots
    /// or `MEMORY_WRITE_LOCK`.
    pub(crate) async fn refresh_index_for_maintenance(&self) -> MemoryResult<()> {
        if self.inner.policy.is_room_isolated() {
            return Ok(());
        }
        let inner = Arc::clone(&self.inner);
        blocking(move || refresh_index(&inner)).await
    }

    /// Incrementally refresh the SQLite index for `scope` and backfill up to
    /// `max_entries` newest-first missing vectors without touching Git snapshots
    /// or `MEMORY_WRITE_LOCK`.
    pub(crate) async fn backfill_scope_for_maintenance(
        &self,
        scope: MemoryScope,
        max_entries: usize,
    ) -> MemoryResult<usize> {
        if self.inner.policy.is_room_isolated() || !self.current_settings().enabled {
            return Ok(0);
        }
        self.refresh_index_for_maintenance().await?;
        if max_entries == 0 {
            return Ok(0);
        }
        self.backfill_embeddings_bounded(&[scope], Some(max_entries))
            .await
    }

    /// Backfill missing or stale vectors newest-first (`updated_at DESC, id DESC`),
    /// committing each provider batch immediately so a transient error never
    /// discards earlier batches. When `max_entries` is `Some(n)`, stops after
    /// embedding at most `n` entries.
    pub(crate) async fn backfill_embeddings_bounded(
        &self,
        scopes: &[MemoryScope],
        max_entries: Option<usize>,
    ) -> MemoryResult<usize> {
        let settings = self.current_settings();
        if !settings.enabled || max_entries == Some(0) {
            return Ok(0);
        }
        let provider = self.build_provider(&settings).await?;
        let keys = self.scope_keys_for(scopes);
        if keys.is_empty() {
            return Ok(0);
        }
        let fingerprint = provider.fingerprint();
        let inner = self.inner.clone();
        let fp = fingerprint.clone();
        blocking(move || with_writer(&inner, |db| db.prepare_embeddings(&fp))).await?;

        let chunk_size = settings.batch_size.clamp(1, 64);
        // Newest-first composite keyset traversal `(updated_at, id)`:
        // newly remembered/digested entries always embed first, and churn or a
        // mid-flight edit cannot starve older entries.
        let mut cursor: Option<(String, String)> = None;
        let mut embedded_total = 0usize;
        loop {
            let batch_limit = match max_entries {
                Some(limit) => {
                    let remaining = limit.saturating_sub(embedded_total);
                    if remaining == 0 {
                        return Ok(embedded_total);
                    }
                    chunk_size.min(remaining)
                }
                None => chunk_size,
            };
            let (inner, model, keys, before) = (
                self.inner.clone(),
                provider.model().to_owned(),
                keys.clone(),
                cursor.clone(),
            );
            let pending = blocking(move || {
                with_writer(&inner, |db| {
                    db.pending_embeddings(
                        &model,
                        &keys,
                        batch_limit,
                        before.as_ref().map(|(ts, id)| (ts.as_str(), id.as_str())),
                    )
                })
            })
            .await?;
            let Some(last) = pending.last() else {
                return Ok(embedded_total);
            };
            cursor = Some((last.updated_at.clone(), last.id.clone()));
            // Do not hold a SQLite slot (or a Markdown mutation lock) over network I/O.
            let rows = embedding::embed_entries(provider.as_ref(), &pending).await?;
            let (inner, model, fp) = (
                self.inner.clone(),
                provider.model().to_owned(),
                fingerprint.clone(),
            );
            let Some(stored_rows) = blocking(move || {
                with_writer(&inner, |db| {
                    db.store_embeddings_for(&model, Some(&fp), &rows)
                })
            })
            .await?
            else {
                return Ok(embedded_total);
            };
            embedded_total += stored_rows;
        }
    }

    async fn diff_for_commit(&self, commit_id: &str) -> MemoryResult<MemoryConsolidationDiff> {
        for scope in self.snapshot_scopes() {
            let Some(root) = self.inner.roots.root_for(scope) else {
                continue;
            };
            let repo = SnapshotRepo::new(root.clone());
            if repo.contains_commit(commit_id).await {
                return repo.diff(commit_id).await;
            }
        }
        Err(MemoryError::SnapshotCommitNotFound {
            commit_id: commit_id.to_string(),
        })
    }

    fn snapshot_scopes(&self) -> Vec<MemoryScope> {
        self.inner
            .roots
            .configured_scopes()
            .into_iter()
            .filter(|scope| scope.supports_snapshots())
            .collect()
    }

    fn resolve_search_scopes(&self, scope: Option<MemoryScope>) -> MemoryResult<Vec<MemoryScope>> {
        match scope {
            Some(scope) => {
                if !self.inner.policy.allows_read_scope(scope) {
                    return Ok(Vec::new());
                }
                self.require_scope(scope)?;
                Ok(vec![scope])
            }
            None => Ok(self
                .inner
                .policy
                .filter_read_scopes(self.inner.roots.configured_scopes())),
        }
    }

    fn scope_keys_for(&self, scopes: &[MemoryScope]) -> Vec<(MemoryScope, String)> {
        scopes
            .iter()
            .filter_map(|scope| {
                self.inner
                    .roots
                    .root_for(*scope)
                    .map(|root| (*scope, scope_key(root)))
            })
            .collect()
    }

    fn require_scope(&self, scope: MemoryScope) -> MemoryResult<()> {
        if self.inner.roots.root_for(scope).is_some() {
            Ok(())
        } else {
            Err(MemoryError::Unavailable(format!(
                "the {} memory scope is not configured for this workspace",
                scope.as_str()
            )))
        }
    }

    fn current_settings(&self) -> CloudEmbeddingSettings {
        self.inner
            .settings
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }
}

async fn blocking<T, F>(task: F) -> MemoryResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> MemoryResult<T> + Send + 'static,
{
    tokio::task::spawn_blocking(task)
        .await
        .map_err(|error| MemoryError::Unavailable(format!("memory task failed: {error}")))?
}

fn with_writer<T>(
    inner: &Inner,
    f: impl FnOnce(&mut SqliteIndex) -> MemoryResult<T>,
) -> MemoryResult<T> {
    let mut slot = inner.writer.lock().unwrap_or_else(|e| e.into_inner());
    if slot.is_none() {
        *slot = Some(SqliteIndex::open(&inner.roots.index_db)?);
    }
    f(slot.as_mut().expect("writer initialized"))
}

// Access tracking is best-effort telemetry, never a reason for a SELECT to
// wait for a writer. Drain bounded counts only on the next real index mutation.
type AccessCounts = HashMap<(PathBuf, String), (u64, String)>;
static PENDING_ACCESS: LazyLock<Mutex<AccessCounts>> = LazyLock::new(Mutex::default);
fn queue_access(path: &Path, response: &MemorySearchResponse) {
    let mut pending = PENDING_ACCESS.lock().unwrap_or_else(|e| e.into_inner());
    let now = now_rfc3339();
    for hit in &response.hits {
        let key = (path.to_owned(), hit.entry.id.clone());
        if pending.len() < 4096 || pending.contains_key(&key) {
            let record = pending.entry(key).or_default();
            record.0 = record.0.saturating_add(1);
            record.1.clone_from(&now);
        }
    }
}

fn refresh_index(inner: &Inner) -> MemoryResult<()> {
    let source = inner.store.snapshot(&inner.roots.configured_scopes())?;
    with_writer(inner, |db| {
        db.sync_snapshot(&source)?;
        flush_queued_access(inner, db)
    })
}

fn flush_queued_access(inner: &Inner, db: &mut SqliteIndex) -> MemoryResult<()> {
    let mut counts = Vec::new();
    PENDING_ACCESS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|(path, id), (n, at)| {
            if path == &inner.roots.index_db {
                counts.push((id.clone(), *n, at.clone()));
                false
            } else {
                true
            }
        });
    db.flush_access(&counts)
}

fn read_config_object(path: &Path) -> MemoryResult<serde_json::Value> {
    match std::fs::read_to_string(path) {
        Ok(raw) => match serde_json::from_str::<serde_json::Value>(&raw) {
            Ok(value) if value.is_object() => Ok(value),
            Ok(_) => Err(MemoryError::Other(format!(
                "memory config {} is not a JSON object",
                path.display()
            ))),
            Err(error) => Err(MemoryError::Other(format!(
                "memory config {} is not valid JSON: {error}",
                path.display()
            ))),
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(serde_json::json!({})),
        Err(error) => Err(MemoryError::io("read memory config", path, error)),
    }
}

pub(crate) fn cloud_embedding_enabled(config_file: &Path) -> bool {
    read_settings(config_file).enabled
}

fn read_settings(path: &Path) -> CloudEmbeddingSettings {
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return CloudEmbeddingSettings::default();
        }
        Err(error) => {
            warn!(
                "memory: failed to read {}: {error}; cloud embeddings stay disabled",
                path.display()
            );
            return CloudEmbeddingSettings::default();
        }
    };
    match serde_json::from_str::<MemoryConfigFile>(&raw) {
        Ok(config) => config.cloud_embedding.unwrap_or_default().normalized(),
        Err(error) => {
            warn!(
                "memory: ignoring invalid {}: {error}; cloud embeddings stay disabled",
                path.display()
            );
            CloudEmbeddingSettings::default()
        }
    }
}

fn sanitize_path_component(value: &str) -> String {
    let mut sanitized = String::new();
    for character in value.chars().take(64) {
        if character.is_ascii_alphanumeric() || character == '-' || character == '_' {
            sanitized.push(character);
        } else {
            sanitized.push('-');
        }
    }
    let sanitized = sanitized.trim_matches('-').to_string();
    if sanitized.is_empty() || is_windows_reserved_name(&sanitized) {
        return format!("session-{}", &sha256_hex(value.as_bytes())[..16]);
    }
    if sanitized == value {
        return sanitized;
    }
    // Replacing separators is not injective: "a/b" and "a-b" would share a
    // directory and leak memories across sessions. Append a stable suffix for
    // every value that had to be rewritten or truncated.
    let prefix = sanitized
        .chars()
        .take(48)
        .collect::<String>()
        .trim_end_matches('-')
        .to_string();
    format!("{}-{}", prefix, &sha256_hex(value.as_bytes())[..8])
}

/// Convenience constructor used by a Tauri command layer: resolve standard
/// roots, then open the engine.
pub fn open_for_view(
    workspace: Option<&Path>,
    assistant_id: Option<&str>,
    session_id: Option<&str>,
) -> MemoryResult<MemoryEngine> {
    let roots = MemoryEngine::default_roots(workspace, assistant_id, session_id)?;
    MemoryEngine::open(roots)
}

/// Build a compact Memory 2.0 prompt section for session startup injection
/// (shared by built-in and ACP runtimes).
///
/// When `include_when_empty` is `false`, returns `Ok(None)` if no active
/// memories exist so callers like built-in prompt tests stay quiet on empty
/// stores. When `true` (e.g., ACP turn-1 bootstrap), still emits concise tool
/// instructions so external harnesses know to use `memory_search`/`memory_remember`.
pub async fn build_memory2_prompt_context(
    workspace: Option<&Path>,
    is_assistant_workspace: bool,
    assistant_id: Option<&str>,
    session_id: Option<&str>,
    user_query: Option<&str>,
    budget: usize,
    include_when_empty: bool,
) -> MemoryResult<Option<String>> {
    let workspace_owned = workspace.map(Path::to_path_buf);
    let assistant_owned = assistant_id.map(str::to_string);
    let session_owned = session_id.map(str::to_string);
    let engine = blocking(move || {
        let roots = MemoryEngine::roots_for_workspace(
            workspace_owned.as_deref(),
            is_assistant_workspace,
            assistant_owned.as_deref(),
            session_owned.as_deref(),
        )?;
        MemoryEngine::open(roots)
    })
    .await?;

    render_prompt_context(&engine, user_query, budget, include_when_empty).await
}

/// Use an already resolved host view (e.g. a project executed on behalf of
/// another assistant). Do not infer assistant paths from opaque storage ids.
pub async fn build_memory2_prompt_context_for_roots(
    roots: MemoryRoots,
    user_query: Option<&str>,
    budget: usize,
    include_when_empty: bool,
) -> MemoryResult<Option<String>> {
    let engine = blocking(move || MemoryEngine::open(roots)).await?;
    render_prompt_context(&engine, user_query, budget, include_when_empty).await
}

/// Build a policy-isolated Memory 2.0 prompt context (e.g. `MemoryAccessPolicy::RoomIsolated`
/// for Flint Collab Room), guaranteeing zero leakage of `Global` or `Assistant` memories.
pub async fn build_memory2_prompt_context_with_policy(
    roots: MemoryRoots,
    policy: MemoryAccessPolicy,
    user_query: Option<&str>,
    budget: usize,
    include_when_empty: bool,
) -> MemoryResult<Option<String>> {
    let engine = blocking(move || MemoryEngine::open_with_policy(roots, policy)).await?;
    render_prompt_context(&engine, user_query, budget, include_when_empty).await
}

async fn render_prompt_context(
    engine: &MemoryEngine,
    user_query: Option<&str>,
    budget: usize,
    include_when_empty: bool,
) -> MemoryResult<Option<String>> {
    let roots = engine.roots().clone();
    let policy = engine.access_policy().clone();
    let (snapshot, (summary, ids)) = blocking(move || {
        let view = MemoryReadSnapshot::load_with_policy(&roots, None, policy)?;
        let summary = view.summary_with_ids(budget.clamp(400, 4000))?;
        Ok((view, summary))
    })
    .await?;
    let has_entries = !summary.starts_with("# Memory (0 entries");

    let mut extra_recalled = Vec::new();
    if let Some(query) = user_query.map(str::trim).filter(|q| !q.is_empty()) {
        match tokio::time::timeout(
            PROMPT_CONTEXT_RECALL_TIMEOUT,
            engine.search_snapshot(
                snapshot,
                MemorySearchRequest {
                    query: query.to_string(),
                    scope: None,
                    limit: Some(4),
                    include_superseded: Some(false),
                    durability: None,
                    track_access: Some(false),
                },
            ),
        )
        .await
        {
            Ok(Ok(search_resp)) => {
                for hit in search_resp.hits {
                    if !ids.contains(&hit.entry.id) {
                        let snippet = crate::text::truncate_chars(
                            &crate::text::normalize_whitespace(&hit.entry.text),
                            160,
                            "…",
                        );
                        extra_recalled.push(format!(
                            "- [{}] {}: {}",
                            hit.entry.scope.label(),
                            hit.entry.title,
                            snippet
                        ));
                    }
                }
            }
            Ok(Err(error)) => {
                warn!("memory: prompt-context recall failed: {error}");
            }
            Err(_) => {
                warn!(
                    "memory: prompt-context recall timed out after {}ms; continuing with summary only",
                    PROMPT_CONTEXT_RECALL_TIMEOUT.as_millis()
                );
            }
        }
    }

    if !has_entries && extra_recalled.is_empty() && !include_when_empty {
        return Ok(None);
    }

    let mut section = String::from(AGENT_MEMORY_GUIDE);
    if has_entries {
        section.push('\n');
        section.push_str(summary.trim());
        section.push('\n');
    }
    if !extra_recalled.is_empty() {
        section.push_str("\n### Relevant Recalled Memories\n");
        for line in extra_recalled {
            section.push_str(&line);
            section.push('\n');
        }
    }
    Ok(Some(section))
}

#[cfg(test)]
#[path = "engine_memory2_tests.rs"]
mod memory2_regression;

#[cfg(test)]
mod tests {
    use super::{is_windows_reserved_name, sanitize_path_component};

    #[test]
    fn explicit_assistant_root_reads_existing_memory_across_projects() {
        use crate::{MarkdownStore, MemoryEngine, MemoryRememberRequest, MemoryRoots, MemoryScope};
        use std::path::PathBuf;

        struct Paths(PathBuf);
        impl flint_host_paths::FlintHostPaths for Paths {
            fn product_home_dir(&self) -> PathBuf {
                self.0.clone()
            }
            fn user_data_dir(&self) -> PathBuf {
                self.0.join("data")
            }
            fn is_local_assistant_workspace_path(&self, _: &str) -> bool {
                false
            }
            fn resolve_assistant_workspace_dir(
                &self,
                id: Option<&str>,
                _: Option<&str>,
            ) -> PathBuf {
                self.0
                    .join("personal_assistant")
                    .join(format!("workspace-{}", id.unwrap()))
            }
        }

        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let paths = Paths(home.clone());
        let project = temp.path().join("project");
        let actual = home.join("personal_assistant").join("workspace");
        let old = MarkdownStore::new(MemoryRoots::new(home.join("memory")).with_assistant(&actual))
            .remember(&MemoryRememberRequest {
                scope: Some(MemoryScope::Assistant),
                text: "A durable assistant convention stored before the upgrade.".into(),
                ..Default::default()
            })
            .unwrap();
        assert!(actual.join("MEMORY.md").is_file());

        let resolve = |is_assistant, explicit| {
            MemoryEngine::resolve_workspace_roots(
                &paths,
                Some(&project),
                is_assistant,
                Some("local_test"),
                explicit,
                Some("chat"),
            )
            .unwrap()
        };
        let roots = resolve(false, Some(actual.as_path()));
        assert_eq!(roots.project_workspace.as_ref(), Some(&project));
        assert_eq!(roots.assistant_root.as_ref(), Some(&actual));
        let engine = MemoryEngine::open(roots).unwrap();
        let found = MarkdownStore::new(engine.roots().clone())
            .find(&old.id)
            .unwrap()
            .unwrap();
        assert_eq!(found.file, actual.join("MEMORY.md"));
        // The persisted workspace selection also wins over an assistant cwd.
        let assistant_view = resolve(true, Some(actual.as_path()));
        assert_eq!(assistant_view.assistant_root.as_ref(), Some(&actual));
        assert!(assistant_view.project_root.is_none());
        let fallback = resolve(false, None).assistant_root.unwrap();
        assert_eq!(fallback, actual.with_file_name("workspace-local_test"));
        assert!(!fallback.exists());
    }

    #[test]
    fn session_component_is_filesystem_safe_and_unique() {
        let rewritten = sanitize_path_component("abc/DEF_1");
        assert!(rewritten.starts_with("abc-DEF_1-"));
        assert_ne!(rewritten, sanitize_path_component("abc-DEF_1"));
        assert_ne!(
            sanitize_path_component("../../etc"),
            sanitize_path_component("etc")
        );
        assert_eq!(sanitize_path_component("abc_DEF-1"), "abc_DEF-1");
        assert!(sanitize_path_component("///").starts_with("session-"));
        assert!(sanitize_path_component("").starts_with("session-"));
        assert!(sanitize_path_component("CON").starts_with("session-"));
        assert!(!is_windows_reserved_name(&sanitize_path_component(
            "nul.txt"
        )));
        assert!(sanitize_path_component(&"x".repeat(200)).len() <= 64);
    }
}
