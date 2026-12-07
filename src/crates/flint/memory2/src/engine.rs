//! Memory 2.0 engine facade.
//!
//! One [`MemoryEngine`] is cheap: it owns the Markdown store, the derived SQLite
//! index, the cloud-embedding settings, and the secret store for one client
//! view. Hosts call [`MemoryEngine::open`] per request instead of caching a
//! global engine, so every call sees the current files on disk and upgrades in
//! place.
//!
//! Rules enforced here:
//! - Markdown is the source of truth; the SQLite index is rebuilt from a scan.
//! - Every blocking store/index operation runs in `spawn_blocking`.
//! - Semantic retrieval is optional and degrades loudly to keyword retrieval.
//! - Cloud embedding configuration never persists the API key in JSON.
//! - Consolidation is explicit, commits one snapshot, and records its commit.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use log::{debug, info, warn};
use serde::{Deserialize, Serialize};

use crate::consolidation::{self, ConsolidationPlan};
use crate::embedding::{self, EmbeddingProvider, OpenAiEmbeddingClient};
use crate::error::{MemoryError, MemoryResult};
use crate::hybrid_search::{self, HybridOptions, SemanticCandidate};
use crate::markdown_store::{write_text_atomic, MarkdownStore};
use crate::snapshot::SnapshotRepo;
use crate::sqlite_index::{
    entry_content_hash, KeywordHit, SqliteIndex, StoredVector,
};
use crate::text::{
    cosine_similarity, is_windows_reserved_name, mask_secret, scope_key, sha256_hex,
};
use crate::types::{
    now_rfc3339, CloudEmbeddingConfigView, CloudEmbeddingConfigWrite, CloudEmbeddingSettings,
    CloudEmbeddingTestRequest, CloudEmbeddingTestResult, LastConsolidation,
    MemoryConsolidationDiff, MemoryDurability, MemoryEntry, MemoryEntryPatch, MemoryListOptions,
    MemoryRememberRequest, MemoryRollbackResult, MemoryRoots, MemoryScope, MemoryScopeDescriptor,
    MemorySearchRequest, MemorySearchResponse, MemoryWorkbenchSnapshot,
};

/// Credential-vault entry that owns the cloud embedding API key.
pub const CLOUD_EMBEDDING_SECRET_NAME: &str = "cloud-embedding-api-key";
/// Search results requested from the agent surface when a caller omits a limit.
const DEFAULT_SEARCH_LIMIT: usize = 8;
/// Embedding probe timeout ceiling used by the settings dialog (UI timeout is 10s).
const PROBE_TIMEOUT_MS: u64 = 8_000;
/// Prompt-path recall budget so a slow or failing embedding backend degrades to
/// summary-only instead of stalling first-turn startup.
const PROMPT_CONTEXT_RECALL_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_CANDIDATES: usize = 400;
const SEMANTIC_SIMILARITY_FLOOR: f32 = 0.15;

/// Serializes Markdown mutation, snapshot commits, and rollback across every
/// engine instance in this process. A host opens one engine per request, so the
/// lock cannot live in [`Inner`]. Cross-process writers are not covered: a host
/// process owns a memory workspace, and a second process surfaces git's own
/// index lock error instead of interleaving commits.
static MEMORY_WRITE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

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
    index: Mutex<SqliteIndex>,
    settings: RwLock<CloudEmbeddingSettings>,
    secrets: Arc<dyn MemorySecretStore>,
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

impl MemoryEngine {
    /// Open or reuse a process-cached engine for `roots`, avoiding repeated
    /// SQLite connection setup and full Markdown directory scans on every IPC
    /// or MCP request while still picking up external Markdown edits periodically.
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
        create_dir(&roots.global_root)?;
        let store = MarkdownStore::new(roots.clone());
        store.ensure_all_layouts()?;
        let mut index = SqliteIndex::open(&roots.index_db)?;
        let scan = store.scan_all()?;
        index.sync(&scan)?;
        let settings = read_settings(&roots.config_file);
        debug!(
            "memory: engine opened at {} (index {})",
            roots.global_root.display(),
            roots.index_db.display()
        );
        Ok(Self {
            inner: Arc::new(Inner {
                roots,
                store,
                index: Mutex::new(index),
                settings: RwLock::new(settings),
                secrets,
            }),
        })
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
        let path_manager = flint_host_paths::try_resolve_host_paths().map_err(|error| {
            MemoryError::Unavailable(format!("application paths are not initialized: {error}"))
        })?;
        let memory_home = path_manager.product_home_dir().join("memory");
        let mut roots = MemoryRoots::new(memory_home.clone())
            .with_credential_dir(path_manager.user_data_dir().join("memory"));

        let normalized_assistant_id = assistant_id.map(str::trim).filter(|id| !id.is_empty());
        if is_assistant_workspace {
            if let Some(workspace) = workspace {
                roots = roots.with_assistant(workspace.to_path_buf());
            } else {
                roots = roots.with_assistant(
                    path_manager.resolve_assistant_workspace_dir(normalized_assistant_id, None),
                );
            }
        } else {
            if let Some(workspace) = workspace {
                let private_root = workspace
                    .join(flint_host_paths::hidden_data_directory())
                    .join("memory");
                roots = roots.with_project(private_root, workspace);
            }
            if let Some(id) = normalized_assistant_id {
                roots = roots
                    .with_assistant(path_manager.resolve_assistant_workspace_dir(Some(id), None));
            }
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
            // The workbench reads Markdown directly; a broken derived index must
            // not hide authoritative entries.
            if let Err(error) = refresh_index(&inner) {
                warn!("memory: workbench index refresh failed: {error}");
            }
            let scan = inner.store.scan_all()?;
            let visible_scopes = inner.roots.workbench_scopes();
            let mut all: Vec<MemoryEntry> = scan
                .entries
                .iter()
                .filter(|located| located.entry.scope.is_workbench_visible())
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
                        .map(|scope| entry.scope == scope)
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
                        path: inner
                            .roots
                            .root_for(scope)
                            .map(|path| path.to_string_lossy().to_string()),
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
        self.require_scope(scope)?;
        let _guard = MEMORY_WRITE_LOCK.lock().await;
        let mut request = request;
        request.scope = Some(scope);
        // `source` marks imported read-only facts. Only the import path inside
        // the Markdown store may set it; an explicit remember must not spoof it.
        request.source = None;
        let inner = Arc::clone(&self.inner);
        blocking(move || {
            let entry = inner.store.remember(&request)?;
            // Markdown is authoritative. A derived-index failure must not make
            // the caller retry a write that already landed.
            if let Err(error) = refresh_index(&inner) {
                warn!("memory: remembered entry persisted but index refresh failed: {error}");
            }
            Ok(entry)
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
        blocking(move || {
            let entry = inner.store.update(&id, &patch)?;
            if let Err(error) = refresh_index(&inner) {
                warn!("memory: updated entry persisted but index refresh failed: {error}");
            }
            Ok(entry)
        })
        .await
    }

    pub async fn forget(&self, id: &str) -> MemoryResult<bool> {
        let _guard = MEMORY_WRITE_LOCK.lock().await;
        let inner = Arc::clone(&self.inner);
        let id = id.to_string();
        blocking(move || {
            let forgotten = inner.store.forget(&id)?;
            if let Err(error) = refresh_index(&inner) {
                warn!("memory: forgotten entry persisted but index refresh failed: {error}");
            }
            Ok(forgotten)
        })
        .await
    }

    pub async fn summary(&self, budget: usize) -> MemoryResult<String> {
        let inner = Arc::clone(&self.inner);
        blocking(move || inner.store.summary(budget.clamp(400, 4_000))).await
    }

    pub async fn reindex(&self) -> MemoryResult<usize> {
        let inner = Arc::clone(&self.inner);
        blocking(move || {
            let scan = inner.store.scan_all()?;
            let mut index = lock_index(&inner);
            index.rebuild(&scan)
        })
        .await
    }

    /// Hybrid retrieval: keyword hits always, semantic ranking when cloud
    /// embeddings are configured and reachable.
    pub async fn search(&self, request: MemorySearchRequest) -> MemoryResult<MemorySearchResponse> {
        let query = request.query.trim().to_string();
        if query.is_empty() {
            return Err(MemoryError::InvalidEntry(
                "memory search requires a non-empty query".to_string(),
            ));
        }
        let scope_keys = self.scope_keys_for(&self.resolve_search_scopes(request.scope)?);
        let limit = request.limit.unwrap_or(DEFAULT_SEARCH_LIMIT).clamp(1, 50);
        let include_superseded = request.include_superseded.unwrap_or(false);
        let durability = request.durability;
        let track_access = request.track_access.unwrap_or(false);
        let settings = self.current_settings();

        let mut degraded: Option<String> = None;
        let provider = if settings.enabled {
            match self.build_provider(&settings).await {
                Ok(provider) => Some(provider),
                Err(error) => {
                    degraded = Some(format!("semantic retrieval unavailable: {error}"));
                    None
                }
            }
        } else {
            None
        };
        let embedding_model = provider
            .as_ref()
            .map(|provider| provider.model().to_string());

        if let Some(provider) = provider.as_ref() {
            match self.embed_pending(provider, &scope_keys).await {
                Ok(()) => {}
                Err(error) => {
                    warn!("memory: embedding refresh failed: {error}");
                    degraded = Some(format!("semantic retrieval degraded: {error}"));
                }
            }
        }

        let (keyword_hits, candidates, vectors) = self
            .keyword_and_candidates(
                &query,
                &scope_keys,
                include_superseded,
                durability,
                embedding_model.as_deref(),
                limit,
            )
            .await?;

        let mut semantic = Vec::new();
        if let (Some(provider), Some(model)) = (provider.as_ref(), embedding_model.as_deref()) {
            match provider.embed(&[query.clone()]).await {
                Ok(mut vectors_for_query) => {
                    if let Some(query_vector) = vectors_for_query.pop() {
                        let mut scored: Vec<SemanticCandidate> = candidates
                            .iter()
                            .filter_map(|entry| {
                                let stored = vectors.get(&entry.id)?;
                                let similarity = cosine_similarity(&query_vector, &stored.vector);
                                (similarity >= SEMANTIC_SIMILARITY_FLOOR).then(|| {
                                    SemanticCandidate {
                                        entry: entry.clone(),
                                        similarity,
                                        rank: 0,
                                    }
                                })
                            })
                            .collect();
                        scored.sort_by(|left, right| {
                            right
                                .similarity
                                .partial_cmp(&left.similarity)
                                .unwrap_or(std::cmp::Ordering::Equal)
                                .then_with(|| left.entry.id.cmp(&right.entry.id))
                        });
                        scored.truncate(limit.saturating_mul(4).max(20));
                        for (index, candidate) in scored.iter_mut().enumerate() {
                            candidate.rank = index + 1;
                        }
                        if scored.is_empty() {
                            degraded = Some(format!(
                                "semantic retrieval degraded: no semantic matches for model {model}"
                            ));
                        }
                        semantic = scored;
                    } else {
                        degraded = Some(format!(
                            "semantic retrieval degraded: provider returned no query embedding for model {model}"
                        ));
                    }
                }
                Err(error) => {
                    warn!("memory: query embedding failed: {error}");
                    degraded = Some(format!("semantic retrieval degraded: {error}"));
                }
            }
        }

        let candidate_count = keyword_hits.len() + semantic.len();
        let dense_vectors: HashMap<String, Vec<f32>> = vectors
            .iter()
            .map(|(id, stored)| (id.clone(), stored.vector.clone()))
            .collect();
        let hits = hybrid_search::fuse(
            keyword_hits,
            semantic,
            &dense_vectors,
            &HybridOptions {
                limit,
                ..HybridOptions::default()
            },
        );

        if track_access && !hits.is_empty() {
            let ids = hits
                .iter()
                .map(|hit| hit.entry.id.clone())
                .collect::<Vec<_>>();
            let inner = Arc::clone(&self.inner);
            let _ = blocking(move || lock_index(&inner).touch(&ids)).await;
        }

        Ok(MemorySearchResponse {
            query,
            hits,
            degraded,
            candidate_count,
            embedding_model,
        })
    }

    /// Latest consolidation diff, or `None` when no consolidation has run.
    pub async fn consolidation_diff(
        &self,
        commit_id: Option<String>,
    ) -> MemoryResult<Option<MemoryConsolidationDiff>> {
        match commit_id {
            Some(commit_id) => self.diff_for_commit(&commit_id).await.map(Some),
            None => {
                let inner = Arc::clone(&self.inner);
                let last = blocking(move || lock_index(&inner).last_consolidation()).await?;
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
        let Some((_scope, repo)) = owner else {
            return Err(MemoryError::SnapshotCommitNotFound {
                commit_id: commit_id.to_string(),
            });
        };

        let result = repo.rollback(commit_id).await?;

        let inner = Arc::clone(&self.inner);
        let commit = result.commit_id.clone();
        blocking(move || {
            let index = lock_index(&inner);
            match index.last_consolidation() {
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
            drop(index);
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
        let repo = SnapshotRepo::new(root);
        repo.ensure_baseline().await?;
        // Never fold a half-finished rollback into the input snapshot.
        repo.abort_stale_revert().await;
        // Facts written since the last snapshot get their own commit before
        // consolidation rewrites lines. Rolling back the consolidation commit
        // then restores the pre-consolidation entries instead of deleting
        // memories that were remembered in the meantime.
        let _ = repo.commit("Memory consolidation input").await?;

        let store = self.inner.store.clone();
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
                if let Err(error) =
                    blocking(move || lock_index(&inner).set_last_consolidation(Some(&record))).await
                {
                    warn!(
                        "memory: consolidation committed but latest-diff metadata failed: {error}"
                    );
                }
            }
        }
        let inner = Arc::clone(&self.inner);
        if let Err(error) = blocking(move || refresh_index(&inner)).await {
            warn!("memory: consolidation succeeded but index refresh failed: {error}");
        }
        Ok(plan)
    }

    pub async fn cloud_embedding_config(&self) -> MemoryResult<CloudEmbeddingConfigView> {
        self.config_view().await
    }

    pub async fn set_cloud_embedding_config(
        &self,
        write: CloudEmbeddingConfigWrite,
    ) -> MemoryResult<CloudEmbeddingConfigView> {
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
        let fingerprint = provider.fingerprint();
        let inner = Arc::clone(&self.inner);
        blocking(move || {
            let mut index = lock_index(&inner);
            if index.embedding_fingerprint()?.as_deref() != Some(fingerprint.as_str()) {
                index.clear_embeddings()?;
                index.set_embedding_fingerprint(Some(&fingerprint))?;
            }
            Ok(())
        })
        .await?;
        Ok(Arc::new(provider))
    }

    async fn embed_pending(
        &self,
        provider: &Arc<dyn EmbeddingProvider>,
        scope_keys: &[(MemoryScope, String)],
    ) -> MemoryResult<()> {
        let inner = Arc::clone(&self.inner);
        let scope_keys = scope_keys.to_vec();
        let model = provider.model().to_string();
        let pending = blocking(move || {
            let mut index = lock_index(&inner);
            let scan = inner.store.scan_all()?;
            index.sync(&scan)?;
            index.need_embeddings(&model, &scope_keys, 64)
        })
        .await?;
        if pending.is_empty() {
            return Ok(());
        }
        let rows = embedding::embed_entries(provider.as_ref(), &pending).await?;
        let inner = Arc::clone(&self.inner);
        let model = provider.model().to_string();
        blocking(move || {
            lock_index(&inner).store_embeddings(&model, &rows)?;
            Ok(())
        })
        .await
    }

    async fn keyword_and_candidates(
        &self,
        query: &str,
        scope_keys: &[(MemoryScope, String)],
        include_superseded: bool,
        durability: Option<MemoryDurability>,
        embedding_model: Option<&str>,
        limit: usize,
    ) -> MemoryResult<(
        Vec<KeywordHit>,
        Vec<MemoryEntry>,
        HashMap<String, StoredVector>,
    )> {
        let inner = Arc::clone(&self.inner);
        let query = query.to_string();
        let scope_keys = scope_keys.to_vec();
        let model = embedding_model.map(|value| value.to_string());
        let pool = limit.saturating_mul(4).max(20).min(MAX_CANDIDATES);
        blocking(move || {
            let mut index = lock_index(&inner);
            let scan = inner.store.scan_all()?;
            index.sync(&scan)?;
            let keyword =
                index.search_keyword(&query, &scope_keys, include_superseded, durability, pool)?;
            let Some(model) = model else {
                return Ok((keyword, Vec::new(), HashMap::<String, StoredVector>::new()));
            };
            let candidates = index.candidates_in_scopes(
                &scope_keys,
                include_superseded,
                durability,
                MAX_CANDIDATES,
            )?;
            let ids = candidates
                .iter()
                .map(|entry| entry.id.clone())
                .collect::<Vec<_>>();
            let mut vectors = index.load_vectors(&model, Some(&ids))?;
            // Embedding refresh is bounded per search, so a row may still hold
            // the vector of an older text revision. Only a hash match may rank.
            let hashes = candidates
                .iter()
                .map(|entry| entry_content_hash(entry).map(|hash| (entry.id.clone(), hash)))
                .collect::<MemoryResult<HashMap<String, String>>>()?;
            vectors.retain(|id, stored| {
                hashes
                    .get(id)
                    .is_some_and(|hash| hash == &stored.content_hash)
            });
            Ok((keyword, candidates, vectors))
        })
        .await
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
                self.require_scope(scope)?;
                Ok(vec![scope])
            }
            None => Ok(self.inner.roots.configured_scopes()),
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

fn lock_index(inner: &Inner) -> std::sync::MutexGuard<'_, SqliteIndex> {
    inner
        .index
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn refresh_index(inner: &Inner) -> MemoryResult<()> {
    let scan = inner.store.scan_all()?;
    lock_index(inner).sync(&scan)?;
    Ok(())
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

fn create_dir(path: &Path) -> MemoryResult<()> {
    std::fs::create_dir_all(path)
        .map_err(|error| MemoryError::io("create memory directory", path, error))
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

    let summary = engine.summary(budget).await?;
    let has_entries = !summary.starts_with("# Memory (0 entries");

    let mut extra_recalled = Vec::new();
    if let Some(query) = user_query.map(str::trim).filter(|q| !q.is_empty()) {
        match tokio::time::timeout(
            PROMPT_CONTEXT_RECALL_TIMEOUT,
            engine.search(MemorySearchRequest {
                query: query.to_string(),
                scope: None,
                limit: Some(4),
                include_superseded: Some(false),
                durability: None,
                track_access: Some(false),
            }),
        )
        .await
        {
            Ok(Ok(search_resp)) => {
                for hit in search_resp.hits {
                    if !summary.contains(&hit.entry.title) {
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

    let mut section = String::from(
        "## Flint Persistent Memory (Memory 2.0)\n\n\
         You have access to Flint's persistent Markdown memory across global and workspace/assistant scopes via MCP/built-in tools:\n\
         - Call `memory_search` before guessing user preferences, prior decisions, infrastructure setup, or historical context.\n\
         - Call `memory_remember` to persist durable preferences, decisions, or facts that will matter in future sessions (never store secrets or credentials).\n\
         - Call `memory_forget` when the user asks to forget an entry or when a remembered fact is obsolete.\n",
    );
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
mod tests {
    use super::{is_windows_reserved_name, sanitize_path_component};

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
