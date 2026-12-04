//! 3-tier memory bridge for Flint's Super-Agent backend:
//! - L0 -> L1 handoff compression into the owning L1 assistant's isolated memory
//! - Track 1 (immediate structured events) and Track 2 (1v1 cooldown distillation)
//!   into L2 Chief's 3 living tables + human-readable Markdown mirrors
//! - Pull-on-demand read-only peek into an L1 assistant's recent entries
//! - Pluggable Vector Model switch (OFF = instant FTS5; ON = hybrid RRF with cloud or local models)

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use flint_memory2::embedding::{EmbeddingProvider, OpenAiEmbeddingClient};
use flint_memory2::engine::{MemoryEngine, MemorySecretStore, VaultSecretStore};
use flint_memory2::markdown_store::write_text_atomic;
use flint_memory2::text::{cosine_similarity, mask_secret};
use flint_memory2::types::{
    CloudEmbeddingSettings, MemoryDurability, MemoryEntry, MemoryRememberRequest, MemoryRoots,
    MemoryScope, MemorySearchRequest,
};
use crate::store::{require_non_empty, SuperAgentStore};
use crate::types::{
    now_rfc3339, AssistantProfileCard, ChiefMemoryHit, ChiefMemorySearchResponse, DigestCategory,
    DigestTrack, DistillCooldownRequest, DistillCooldownResult, GlobalTimelineEntry,
    HandoffOutcome, TimelineEntryStatus, UpdateAssistantProfileRequest, VectorModelConfig,
    VectorModelConfigWrite, VectorProviderKind, WorkerHandoff,
};

pub const CHIEF_VECTOR_SECRET_NAME: &str = "chief-vector-embedding-api-key";
const VECTOR_CONFIG_FILE_NAME: &str = "vector-config.json";
const RRF_K: f32 = 60.0;
const SEMANTIC_FLOOR: f32 = 0.15;
const MAX_RECENT_PITFALLS: usize = 8;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "snake_case")]
struct PersistedVectorConfig {
    enabled: bool,
    provider_kind: VectorProviderKind,
    endpoint: String,
    model: String,
    dimensions: Option<usize>,
}

#[derive(Clone)]
pub struct ChiefMemoryBridge {
    store: SuperAgentStore,
    chief_root: PathBuf,
    secrets: Arc<dyn MemorySecretStore>,
    override_provider: Option<Arc<dyn EmbeddingProvider>>,
}

impl ChiefMemoryBridge {
    pub fn product(store: SuperAgentStore) -> Result<Self> {
        let paths = flint_host_paths::try_resolve_host_paths().map_err(anyhow::Error::msg)?;
        let chief_root = paths.product_home_dir().join("memory").join("chief");
        let cred_dir = paths.user_data_dir().join("memory");
        let secrets = Arc::new(VaultSecretStore::new(cred_dir));
        Ok(Self::new(store, chief_root, secrets))
    }

    pub fn new(
        store: SuperAgentStore,
        chief_root: impl Into<PathBuf>,
        secrets: Arc<dyn MemorySecretStore>,
    ) -> Self {
        Self {
            store,
            chief_root: chief_root.into(),
            secrets,
            override_provider: None,
        }
    }

    /// Inject a deterministic embedding provider (used by tests or custom local runners).
    pub fn with_embedding_provider(mut self, provider: Arc<dyn EmbeddingProvider>) -> Self {
        self.override_provider = Some(provider);
        self
    }

    pub fn chief_root(&self) -> &Path {
        &self.chief_root
    }

    // -----------------------------------------------------------------------
    // L0 -> L1 Handoff Compression (isolated per-assistant memory)
    // -----------------------------------------------------------------------

    /// Persists a stateless L0 worker's handoff into the owning L1 assistant's
    /// private isolated Markdown memory before the worker is destroyed.
    pub async fn persist_handoff_to_assistant(
        &self,
        assistant_workspace: &Path,
        handoff: &WorkerHandoff,
    ) -> Result<MemoryEntry> {
        let global_root = self
            .chief_root
            .parent()
            .unwrap_or(&self.chief_root)
            .to_path_buf();
        let roots = MemoryRoots::new(global_root).with_assistant(assistant_workspace.to_path_buf());
        let secrets = Arc::clone(&self.secrets);
        let engine =
            tokio::task::spawn_blocking(move || MemoryEngine::open_with_secrets(roots, secrets))
                .await??;

        let mut text = format!(
            "[L0 Handoff | engine={}] {}",
            handoff.engine,
            handoff.summary.trim()
        );
        if !handoff.files_changed.is_empty() {
            text.push_str(&format!(" | files: {}", handoff.files_changed.join(", ")));
        }
        if !handoff.pitfalls.is_empty() {
            text.push_str(&format!(" | pitfalls: {}", handoff.pitfalls.join("; ")));
        }

        let entry = engine
            .remember(MemoryRememberRequest {
                text,
                title: Some(format!("Worker {} handoff", handoff.worker_id)),
                scope: Some(MemoryScope::Assistant),
                durability: Some(MemoryDurability::Episodic),
                tags: vec![
                    "handoff".to_string(),
                    handoff.engine.clone(),
                    handoff.mission_id.clone(),
                ],
                pinned: false,
                topic: Some("worker-handoffs".to_string()),
                source: Some(format!("worker:{}", handoff.worker_id)),
                supersedes: None,
            })
            .await?;
        Ok(entry)
    }

    /// Pull-on-demand strictly read-only peek into an L1 assistant's recent entries
    /// (covers the gap before the 1v1 cooldown distiller fires).
    pub async fn peek_recent_assistant_context(
        &self,
        assistant_workspace: &Path,
        query: &str,
        limit: usize,
    ) -> Result<Vec<MemoryEntry>> {
        let global_root = self
            .chief_root
            .parent()
            .unwrap_or(&self.chief_root)
            .to_path_buf();
        let roots = MemoryRoots::new(global_root).with_assistant(assistant_workspace.to_path_buf());
        let secrets = Arc::clone(&self.secrets);
        let engine =
            tokio::task::spawn_blocking(move || MemoryEngine::open_with_secrets(roots, secrets))
                .await??;

        let response = engine
            .search(MemorySearchRequest {
                query: query.to_string(),
                scope: Some(MemoryScope::Assistant),
                limit: Some(limit.clamp(1, 20)),
                include_superseded: Some(false),
                durability: None,
                track_access: Some(false),
            })
            .await?;
        Ok(response.hits.into_iter().map(|hit| hit.entry).collect())
    }

    // -----------------------------------------------------------------------
    // Track 1: Immediate Structured Roll-up + Live Profile Card Update
    // -----------------------------------------------------------------------

    pub fn record_structured_event(
        &self,
        assistant_id: &str,
        category: DigestCategory,
        title: &str,
        summary: &str,
        tags: Vec<String>,
        item_id: Option<String>,
    ) -> Result<GlobalTimelineEntry> {
        let now = now_rfc3339();
        let entry = GlobalTimelineEntry {
            id: format!("tl_{}", Uuid::new_v4().simple()),
            assistant_id: require_non_empty("assistantId", assistant_id)?,
            track: DigestTrack::StructuredEvent,
            category,
            title: require_non_empty("title", title)?,
            summary: require_non_empty("summary", summary)?,
            tags,
            item_id,
            status: TimelineEntryStatus::Active,
            superseded_by: None,
            created_at: now.clone(),
            updated_at: now,
        };
        self.store.insert_timeline_entry(&entry)?;
        self.sync_timeline_markdown()?;
        Ok(entry)
    }

    /// Updates the L1 assistant's capability profile card from a real L0 outcome
    /// and syncs its human-readable Markdown mirror.
    pub fn apply_handoff_to_profile(
        &self,
        handoff: &WorkerHandoff,
    ) -> Result<AssistantProfileCard> {
        let mut card = self
            .store
            .get_assistant_profile(&handoff.lead_assistant_id)?
            .unwrap_or_else(|| AssistantProfileCard {
                assistant_id: handoff.lead_assistant_id.clone(),
                display_name: handoff.lead_assistant_id.clone(),
                updated_at: now_rfc3339(),
                ..AssistantProfileCard::default()
            });

        match handoff.outcome {
            Some(HandoffOutcome::Succeeded) => card.total_completed += 1,
            Some(HandoffOutcome::Failed) => card.total_failed += 1,
            Some(HandoffOutcome::Rejected) => card.total_rejected += 1,
            None => {}
        }

        if !handoff.engine.trim().is_empty()
            && !card
                .preferred_worker_engines
                .iter()
                .any(|e| e == &handoff.engine)
        {
            card.preferred_worker_engines.push(handoff.engine.clone());
        }

        for pitfall in &handoff.pitfalls {
            let trimmed = pitfall.trim();
            if !trimmed.is_empty() && !card.recent_pitfalls.iter().any(|p| p == trimmed) {
                card.recent_pitfalls.insert(0, trimmed.to_string());
            }
        }
        card.recent_pitfalls.truncate(MAX_RECENT_PITFALLS);
        card.updated_at = now_rfc3339();

        self.store.upsert_assistant_profile(&card)?;
        self.sync_profile_markdown(&card)?;
        Ok(card)
    }

    /// Allows the user to directly correct or enrich an L1 assistant's profile card.
    pub fn update_assistant_profile(
        &self,
        req: UpdateAssistantProfileRequest,
    ) -> Result<AssistantProfileCard> {
        let assistant_id = require_non_empty("assistantId", &req.assistant_id)?;
        let mut card = self
            .store
            .get_assistant_profile(&assistant_id)?
            .unwrap_or_else(|| AssistantProfileCard {
                assistant_id: assistant_id.clone(),
                display_name: assistant_id.clone(),
                updated_at: now_rfc3339(),
                ..AssistantProfileCard::default()
            });
        if let Some(name) = req.display_name {
            if !name.trim().is_empty() {
                card.display_name = name.trim().to_string();
            }
        }
        if let Some(engine) = req.engine {
            card.engine = engine.trim().to_string();
        }
        if let Some(specialties) = req.specialties {
            card.specialties = specialties;
        }
        if let Some(preferred) = req.preferred_worker_engines {
            card.preferred_worker_engines = preferred;
        }
        if let Some(notes) = req.notes {
            card.notes = notes;
        }
        card.updated_at = now_rfc3339();
        self.store.upsert_assistant_profile(&card)?;
        self.sync_profile_markdown(&card)?;
        Ok(card)
    }

    /// Synchronizes an L1 assistant's display name and configured engine from its
    /// workspace record into Chief's Living Table #2 without overwriting user notes
    /// or learned specialties.
    pub fn sync_assistant_workspace_identity(
        &self,
        assistant_id: &str,
        display_name: &str,
        engine: Option<&str>,
    ) -> Result<bool> {
        let assistant_id = require_non_empty("assistantId", assistant_id)?;
        let desired_name = display_name.trim();
        let desired_engine = engine.map(str::trim).unwrap_or("");
        let existing = self.store.get_assistant_profile(&assistant_id)?;
        let mut card = existing.clone().unwrap_or_else(|| AssistantProfileCard {
            assistant_id: assistant_id.clone(),
            display_name: if desired_name.is_empty() {
                assistant_id.clone()
            } else {
                desired_name.to_string()
            },
            engine: desired_engine.to_string(),
            updated_at: now_rfc3339(),
            ..AssistantProfileCard::default()
        });
        let mut changed = existing.is_none();
        if !desired_name.is_empty() && card.display_name != desired_name {
            card.display_name = desired_name.to_string();
            changed = true;
        }
        if !desired_engine.is_empty() && card.engine != desired_engine {
            card.engine = desired_engine.to_string();
            changed = true;
        }
        if !changed {
            return Ok(false);
        }
        card.updated_at = now_rfc3339();
        self.store.upsert_assistant_profile(&card)?;
        self.sync_profile_markdown(&card)?;
        Ok(true)
    }

    /// Unidirectional Track 2 distillation from an L1 assistant's isolated
    /// Markdown memory into Chief's global timeline. Strictly read-only on the
    /// assistant workspace and idempotent via `cooldown_distill_cursors`.
    pub fn distill_assistant_memory_entries(
        &self,
        assistant_id: &str,
        assistant_workspace: &Path,
    ) -> Result<DistillCooldownResult> {
        const SYNC_SESSION_ID: &str = "assistant-memory-sync";
        let assistant_id = require_non_empty("assistantId", assistant_id)?;
        let global_root = self
            .chief_root
            .parent()
            .unwrap_or(&self.chief_root)
            .to_path_buf();
        let roots = MemoryRoots::new(global_root).with_assistant(assistant_workspace.to_path_buf());
        let store = flint_memory2::markdown_store::MarkdownStore::new(roots);
        let scan = store.scan(&[MemoryScope::Assistant])?;

        let prev_watermark = self
            .store
            .get_distill_watermark(&assistant_id, SYNC_SESSION_ID)?;
        let mut max_ts_ms: i64 = prev_watermark;
        let mut signals = Vec::new();

        for located in scan.entries {
            let entry = located.entry;
            if entry.is_superseded() {
                continue;
            }
            // Skip L0 worker handoffs (already rolled up via Track 1) and imported SOUL bullets.
            if entry.tags.iter().any(|t| t == "handoff" || t == "imported") {
                continue;
            }
            let ts_ms = chrono::DateTime::parse_from_rfc3339(&entry.updated_at)
                .map(|dt| dt.timestamp_millis())
                .unwrap_or(0);
            if ts_ms <= prev_watermark {
                continue;
            }
            if ts_ms > max_ts_ms {
                max_ts_ms = ts_ms;
            }
            signals.push(crate::types::CooldownSignal {
                category: match entry.durability {
                    MemoryDurability::Evergreen => DigestCategory::UserPreference,
                    MemoryDurability::Episodic => DigestCategory::Decision,
                },
                title: entry.title,
                summary: entry.text,
                tags: entry.tags,
                supersedes_entry_id: None,
            });
        }

        if signals.is_empty() || max_ts_ms <= prev_watermark {
            return Ok(DistillCooldownResult {
                skipped_noop: true,
                written_entries: Vec::new(),
                superseded_count: 0,
            });
        }

        self.distill_session_cooldown(DistillCooldownRequest {
            assistant_id,
            session_id: SYNC_SESSION_ID.to_string(),
            watermark_seq: max_ts_ms,
            signals,
        })
    }

    // -----------------------------------------------------------------------
    // Track 2: 1v1 Session Cooldown Distillation (with NO-OP & Superseding)
    // -----------------------------------------------------------------------

    pub fn distill_session_cooldown(
        &self,
        req: DistillCooldownRequest,
    ) -> Result<DistillCooldownResult> {
        let assistant_id = require_non_empty("assistantId", &req.assistant_id)?;
        let session_id = require_non_empty("sessionId", &req.session_id)?;
        let mut entries = Vec::with_capacity(req.signals.len());
        for signal in req.signals {
            if signal.title.trim().is_empty() || signal.summary.trim().is_empty() {
                continue;
            }
            let now = now_rfc3339();
            let entry = GlobalTimelineEntry {
                id: format!("tl_{}", Uuid::new_v4().simple()),
                assistant_id: assistant_id.clone(),
                track: DigestTrack::SessionCooldown,
                category: signal.category,
                title: signal.title.trim().to_string(),
                summary: signal.summary.trim().to_string(),
                tags: signal.tags,
                item_id: None,
                status: TimelineEntryStatus::Active,
                superseded_by: None,
                created_at: now.clone(),
                updated_at: now,
            };
            entries.push((entry, signal.supersedes_entry_id));
        }

        let (written, superseded_count) =
            self.store
                .write_cooldown(&assistant_id, &session_id, req.watermark_seq, entries)?;
        if !written.is_empty() {
            self.sync_timeline_markdown()?;
        }

        Ok(DistillCooldownResult {
            skipped_noop: written.is_empty(),
            written_entries: written,
            superseded_count,
        })
    }

    // -----------------------------------------------------------------------
    // Pluggable Vector Switch & Hybrid Search (FTS5 + Optional Vector RRF)
    // -----------------------------------------------------------------------

    fn vector_config_path(&self) -> PathBuf {
        self.chief_root.join(VECTOR_CONFIG_FILE_NAME)
    }

    fn read_persisted_vector_config(&self) -> PersistedVectorConfig {
        let path = self.vector_config_path();
        match std::fs::read_to_string(&path) {
            Ok(raw) => serde_json::from_str(&raw).unwrap_or_default(),
            Err(_) => PersistedVectorConfig::default(),
        }
    }

    pub async fn get_vector_config(&self) -> Result<VectorModelConfig> {
        let persisted = self.read_persisted_vector_config();
        let secret = self
            .secrets
            .get(CHIEF_VECTOR_SECRET_NAME)
            .await
            .map_err(|e| anyhow!("read vector embedding secret: {e}"))?;
        let has_api_key = secret
            .as_ref()
            .map(|v| !v.trim().is_empty())
            .unwrap_or(false);
        Ok(VectorModelConfig {
            enabled: persisted.enabled,
            provider_kind: persisted.provider_kind,
            endpoint: persisted.endpoint,
            model: persisted.model,
            dimensions: persisted.dimensions,
            has_api_key,
            api_key_masked: secret
                .filter(|v| !v.trim().is_empty())
                .map(|v| mask_secret(&v)),
        })
    }

    pub async fn set_vector_config(
        &self,
        write: VectorModelConfigWrite,
    ) -> Result<VectorModelConfig> {
        let endpoint = write.endpoint.trim().to_string();
        let model = write.model.trim().to_string();
        if write.enabled && (endpoint.is_empty() || model.is_empty()) {
            return Err(anyhow!(
                "Vector search requires both an endpoint and a model when enabled"
            ));
        }

        if let Some(key) = write.api_key {
            if key.trim().is_empty() {
                self.secrets
                    .remove(CHIEF_VECTOR_SECRET_NAME)
                    .await
                    .map_err(|e| anyhow!("remove vector embedding secret: {e}"))?;
            } else {
                self.secrets
                    .set(CHIEF_VECTOR_SECRET_NAME, key.trim())
                    .await
                    .map_err(|e| anyhow!("store vector embedding secret: {e}"))?;
            }
        }

        let persisted = PersistedVectorConfig {
            enabled: write.enabled,
            provider_kind: write.provider_kind,
            endpoint,
            model,
            dimensions: write.dimensions.filter(|&d| d > 0),
        };
        std::fs::create_dir_all(&self.chief_root)?;
        let encoded = serde_json::to_string_pretty(&persisted)?;
        write_text_atomic(&self.vector_config_path(), &format!("{encoded}\n"))
            .map_err(|e| anyhow!("persist vector config: {e}"))?;
        self.get_vector_config().await
    }

    async fn resolve_provider(
        &self,
        cfg: &PersistedVectorConfig,
    ) -> Result<Arc<dyn EmbeddingProvider>> {
        if let Some(provider) = &self.override_provider {
            return Ok(Arc::clone(provider));
        }
        let api_key = self
            .secrets
            .get(CHIEF_VECTOR_SECRET_NAME)
            .await
            .map_err(|e| anyhow!("read vector secret: {e}"))?
            .unwrap_or_default();
        let settings = CloudEmbeddingSettings {
            enabled: true,
            endpoint: cfg.endpoint.clone(),
            model: cfg.model.clone(),
            dimensions: cfg.dimensions,
            batch_size: 32,
            timeout_ms: 15_000,
        };
        let client =
            OpenAiEmbeddingClient::from_settings(&settings, api_key).map_err(|e| anyhow!("{e}"))?;
        Ok(Arc::new(client))
    }

    /// Searches Chief's global timeline.
    /// - Vector switch OFF: zero-dependency FTS5 / LIKE keyword recall (never touches network).
    /// - Vector switch ON: lazily embeds active entries under `(entry_id, model_fingerprint)`
    ///   and fuses FTS5 + Cosine similarity via RRF; degrades gracefully to keyword recall on error.
    pub async fn search_chief_memory(
        &self,
        query: &str,
        include_superseded: bool,
        limit: usize,
    ) -> Result<ChiefMemorySearchResponse> {
        let limit = limit.clamp(1, 50);
        let cfg = self.read_persisted_vector_config();
        let keyword_hits =
            self.store
                .keyword_search_timeline(query, include_superseded, limit * 2)?;

        if !cfg.enabled || query.trim().is_empty() {
            let hits = keyword_hits
                .into_iter()
                .take(limit)
                .map(|(entry, score)| ChiefMemoryHit {
                    entry,
                    score,
                    matched_by: "keyword".to_string(),
                })
                .collect();
            return Ok(ChiefMemorySearchResponse {
                query: query.to_string(),
                hits,
                vector_enabled: false,
                embedding_model: None,
                degraded: None,
            });
        }

        let provider = match self.resolve_provider(&cfg).await {
            Ok(p) => p,
            Err(error) => {
                let hits = keyword_hits
                    .into_iter()
                    .take(limit)
                    .map(|(entry, score)| ChiefMemoryHit {
                        entry,
                        score,
                        matched_by: "keyword".to_string(),
                    })
                    .collect();
                return Ok(ChiefMemorySearchResponse {
                    query: query.to_string(),
                    hits,
                    vector_enabled: true,
                    embedding_model: Some(cfg.model),
                    degraded: Some(format!("Vector provider unavailable: {error}")),
                });
            }
        };

        let fingerprint = provider.fingerprint();
        let model_name = provider.model().to_string();

        // Incrementally embed any active entries not yet indexed for this model fingerprint.
        let pending = self.store.entries_needing_vectors(&fingerprint, 64)?;
        if !pending.is_empty() {
            let texts: Vec<String> = pending
                .iter()
                .map(|(entry, _)| format!("{}\n{}", entry.title, entry.summary))
                .collect();
            match provider.embed(&texts).await {
                Ok(vectors) if vectors.len() == pending.len() => {
                    let rows: Vec<(String, String, Vec<f32>)> = pending
                        .into_iter()
                        .zip(vectors)
                        .map(|((entry, hash), vec)| (entry.id, hash, vec))
                        .collect();
                    self.store.store_timeline_vectors(&fingerprint, &rows)?;
                }
                Ok(_) => {
                    log::warn!("super_agent: embedding batch length mismatch; continuing with existing vectors");
                }
                Err(error) => {
                    let hits = keyword_hits
                        .into_iter()
                        .take(limit)
                        .map(|(entry, score)| ChiefMemoryHit {
                            entry,
                            score,
                            matched_by: "keyword".to_string(),
                        })
                        .collect();
                    return Ok(ChiefMemorySearchResponse {
                        query: query.to_string(),
                        hits,
                        vector_enabled: true,
                        embedding_model: Some(model_name),
                        degraded: Some(format!(
                            "Vector embedding failed, fell back to FTS5: {error}"
                        )),
                    });
                }
            }
        }

        let query_vec = match provider.embed(&[query.trim().to_string()]).await {
            Ok(mut vecs) if !vecs.is_empty() => vecs.remove(0),
            Ok(_) => {
                let hits = keyword_hits
                    .into_iter()
                    .take(limit)
                    .map(|(entry, score)| ChiefMemoryHit {
                        entry,
                        score,
                        matched_by: "keyword".to_string(),
                    })
                    .collect();
                return Ok(ChiefMemorySearchResponse {
                    query: query.to_string(),
                    hits,
                    vector_enabled: true,
                    embedding_model: Some(model_name),
                    degraded: Some("Empty query vector returned; fell back to FTS5".to_string()),
                });
            }
            Err(error) => {
                let hits = keyword_hits
                    .into_iter()
                    .take(limit)
                    .map(|(entry, score)| ChiefMemoryHit {
                        entry,
                        score,
                        matched_by: "keyword".to_string(),
                    })
                    .collect();
                return Ok(ChiefMemorySearchResponse {
                    query: query.to_string(),
                    hits,
                    vector_enabled: true,
                    embedding_model: Some(model_name),
                    degraded: Some(format!(
                        "Query embedding failed, fell back to FTS5: {error}"
                    )),
                });
            }
        };

        let stored_vectors = self.store.load_active_vectors(&fingerprint)?;
        let active_entries = self.store.list_timeline(include_superseded, 200)?;
        let entry_map: HashMap<String, GlobalTimelineEntry> = active_entries
            .into_iter()
            .map(|e| (e.id.clone(), e))
            .collect();

        let mut semantic_ranked: Vec<(String, f32)> = stored_vectors
            .values()
            .filter(|sv| entry_map.contains_key(&sv.entry_id))
            .filter_map(|sv| {
                let sim = cosine_similarity(&query_vec, &sv.vector);
                (sim >= SEMANTIC_FLOOR).then_some((sv.entry_id.clone(), sim))
            })
            .collect();
        semantic_ranked.sort_by(|a, b| b.1.total_cmp(&a.1));

        // Reciprocal Rank Fusion (RRF) across keyword and semantic ranks.
        let mut fused_scores: HashMap<String, (f32, bool, bool)> = HashMap::new();
        for (rank, (entry, _)) in keyword_hits.iter().enumerate() {
            let slot = fused_scores
                .entry(entry.id.clone())
                .or_insert((0.0, false, false));
            slot.0 += 1.0 / (RRF_K + (rank as f32) + 1.0);
            slot.1 = true;
        }
        for (rank, (entry_id, _)) in semantic_ranked.iter().enumerate() {
            let slot = fused_scores
                .entry(entry_id.clone())
                .or_insert((0.0, false, false));
            slot.0 += 1.0 / (RRF_K + (rank as f32) + 1.0);
            slot.2 = true;
        }

        let mut ranked: Vec<ChiefMemoryHit> = fused_scores
            .into_iter()
            .filter_map(|(id, (score, has_kw, has_sem))| {
                let entry = entry_map.get(&id)?.clone();
                let matched_by = match (has_kw, has_sem) {
                    (true, true) => "hybrid",
                    (true, false) => "keyword",
                    (false, true) => "semantic",
                    (false, false) => "keyword",
                }
                .to_string();
                Some(ChiefMemoryHit {
                    entry,
                    score,
                    matched_by,
                })
            })
            .collect();
        ranked.sort_by(|a, b| b.score.total_cmp(&a.score));
        ranked.truncate(limit);

        Ok(ChiefMemorySearchResponse {
            query: query.to_string(),
            hits: ranked,
            vector_enabled: true,
            embedding_model: Some(model_name),
            degraded: None,
        })
    }

    // -----------------------------------------------------------------------
    // Human-Readable Markdown Mirrors (Source Transparency)
    // -----------------------------------------------------------------------

    fn sync_timeline_markdown(&self) -> Result<()> {
        std::fs::create_dir_all(&self.chief_root)?;
        let entries = self.store.list_timeline(true, 200)?;
        let mut out = String::from("# Flint Chief Global Timeline\n\n");
        for entry in entries {
            let status_tag = match entry.status {
                TimelineEntryStatus::Active => "",
                TimelineEntryStatus::Superseded => " [SUPERSEDED]",
                TimelineEntryStatus::Archived => " [ARCHIVED]",
            };
            out.push_str(&format!(
                "- **{}** `{}` ({} / {}){} — **{}**: {}\n",
                &entry.created_at[..entry.created_at.len().min(19)],
                entry.assistant_id,
                entry.track.as_str(),
                entry.category.as_str(),
                status_tag,
                entry.title,
                entry.summary
            ));
        }
        write_text_atomic(&self.chief_root.join("timeline.md"), &out)
            .map_err(|e| anyhow!("write chief timeline markdown: {e}"))?;
        Ok(())
    }

    fn sync_profile_markdown(&self, card: &AssistantProfileCard) -> Result<()> {
        let dir = self.chief_root.join("profiles");
        std::fs::create_dir_all(&dir)?;
        let safe_id: String = card
            .assistant_id
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let mut out = format!(
            "# Assistant Profile: {} (`{}`)\n\n- Engine: {}\n- Completed: {} | Failed: {} | Rejected: {}\n- Specialties: {}\n- Preferred Worker Engines: {}\n",
            card.display_name,
            card.assistant_id,
            if card.engine.is_empty() { "unspecified" } else { &card.engine },
            card.total_completed,
            card.total_failed,
            card.total_rejected,
            if card.specialties.is_empty() {
                "learning from outcomes".to_string()
            } else {
                card.specialties.join(", ")
            },
            if card.preferred_worker_engines.is_empty() {
                "none yet".to_string()
            } else {
                card.preferred_worker_engines.join(", ")
            },
        );
        if !card.notes.trim().is_empty() {
            out.push_str(&format!("\n## Notes\n\n{}\n", card.notes.trim()));
        }
        if !card.recent_pitfalls.is_empty() {
            out.push_str("\n## Recent Pitfalls\n\n");
            for p in &card.recent_pitfalls {
                out.push_str(&format!("- {p}\n"));
            }
        }
        write_text_atomic(&dir.join(format!("{safe_id}.md")), &out)
            .map_err(|e| anyhow!("write assistant profile markdown: {e}"))?;
        Ok(())
    }
}
