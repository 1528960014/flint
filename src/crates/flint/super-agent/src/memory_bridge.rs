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

use crate::store::{require_non_empty, run_blocking, SuperAgentStore};
use crate::types::{
    now_rfc3339, AssistantProfileCard, ChiefMemoryHit, ChiefMemorySearchResponse, DelegationRecord,
    DelegationStatus, DigestCategory, DigestTrack, DistillCooldownRequest, DistillCooldownResult,
    GlobalTimelineEntry, HandoffOutcome, TimelineEntryStatus, UpdateAssistantProfileRequest,
    VectorModelConfig, VectorModelConfigWrite, VectorProviderKind, WorkerHandoff,
};
use flint_memory2::embedding::{EmbeddingProvider, OpenAiEmbeddingClient};
use flint_memory2::engine::{MemoryEngine, MemorySecretStore, VaultSecretStore};
use flint_memory2::markdown_store::write_text_atomic;
use flint_memory2::text::{cosine_similarity, mask_secret};
use flint_memory2::types::{
    CloudEmbeddingSettings, MemoryDurability, MemoryEntry, MemoryRememberRequest, MemoryRoots,
    MemoryScope, MemorySearchRequest,
};

pub const CHIEF_VECTOR_SECRET_NAME: &str = "chief-vector-embedding-api-key";
const VECTOR_CONFIG_FILE_NAME: &str = "vector-config.json";
const RRF_K: f32 = 60.0;
const SEMANTIC_FLOOR: f32 = 0.15;
const MAX_RECENT_PITFALLS: usize = 8;
const MAX_ACTIVE_FOCUS: usize = 5;
const MAX_SEED_SPECIALTIES: usize = 4;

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
        let (card, _) = self.store.edit_assistant_profile(
            &handoff.lead_assistant_id,
            handoff.outcome,
            |card, _| {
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
                let now = now_rfc3339();
                card.last_active_at = Some(now.clone());
                card.updated_at = now;
                true
            },
        )?;
        self.sync_profile_markdown(&card)?;
        Ok(card)
    }

    /// Updates an L1 assistant's capability profile card and Track 1 Chief timeline
    /// when a Chief -> L1 delegation completes or fails.
    pub fn apply_delegation_to_profile(
        &self,
        delegation: &DelegationRecord,
        workspace_path: Option<&str>,
        model_id: Option<&str>,
    ) -> Result<AssistantProfileCard> {
        let outcome = match delegation.status {
            DelegationStatus::Completed => Some(HandoffOutcome::Succeeded),
            DelegationStatus::Failed => Some(HandoffOutcome::Failed),
            _ => None,
        };
        let (card, _) = self.store.edit_assistant_profile(
            &delegation.target_assistant_id,
            outcome,
            |card, _| {
                let now = now_rfc3339();
                if let Some(eng) = delegation
                    .engine
                    .as_deref()
                    .map(str::trim)
                    .filter(|e| !e.is_empty())
                {
                    if card.engine.trim().is_empty() {
                        card.engine = eng.to_string();
                    }
                }
                if let Some(model) = model_id.map(str::trim).filter(|m| !m.is_empty()) {
                    card.model_id = Some(model.to_string());
                }

                if delegation.status == DelegationStatus::Failed {
                    if let Some(reason) = delegation
                        .last_report
                        .as_deref()
                        .map(str::trim)
                        .filter(|r| !r.is_empty())
                    {
                        let pitfall = truncate_chars(reason, 140);
                        if !card.recent_pitfalls.iter().any(|p| p == &pitfall) {
                            card.recent_pitfalls.insert(0, pitfall);
                            card.recent_pitfalls.truncate(MAX_RECENT_PITFALLS);
                        }
                    }
                }
                if let Some(focus) = derive_focus_label(workspace_path, &delegation.title) {
                    push_front_unique(&mut card.active_focus, focus, MAX_ACTIVE_FOCUS);
                }
                card.last_active_at = Some(now.clone());
                card.updated_at = now;
                true
            },
        )?;
        self.sync_profile_markdown(&card)?;

        if matches!(
            delegation.status,
            DelegationStatus::Completed | DelegationStatus::Failed
        ) {
            let outcome_tag = if delegation.status == DelegationStatus::Completed {
                "delegation-completed"
            } else {
                "delegation-failed"
            };
            let report = delegation
                .last_report
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(if delegation.status == DelegationStatus::Completed {
                    "Delegation completed"
                } else {
                    "Delegation failed"
                });
            let mut tags = vec![outcome_tag.to_string()];
            if let Some(eng) = delegation
                .engine
                .as_deref()
                .filter(|e| !e.trim().is_empty())
            {
                tags.push(eng.trim().to_string());
            }
            if let Some(focus) = derive_focus_label(workspace_path, "") {
                tags.push(focus);
            }
            let prefix = if delegation.status == DelegationStatus::Completed {
                "交付完成"
            } else {
                "委派失败"
            };
            let _ = self.record_structured_event(
                &delegation.target_assistant_id,
                DigestCategory::MissionOutcome,
                &format!("{prefix}：{}", truncate_chars(&delegation.title, 72)),
                &truncate_chars(report, 420),
                tags,
                None,
            );
        }

        Ok(card)
    }

    /// Allows the user to directly correct or enrich an L1 assistant's profile card.
    pub fn update_assistant_profile(
        &self,
        req: UpdateAssistantProfileRequest,
    ) -> Result<AssistantProfileCard> {
        let assistant_id = require_non_empty("assistantId", &req.assistant_id)?;
        let (card, _) = self
            .store
            .edit_assistant_profile(&assistant_id, None, |card, _| {
                if let Some(name) = req.display_name {
                    if !name.trim().is_empty() {
                        card.display_name = name.trim().to_string();
                    }
                }
                if let Some(engine) = req.engine {
                    card.engine = engine.trim().to_string();
                }
                if let Some(model_id) = req.model_id {
                    let trimmed = model_id.trim();
                    card.model_id = (!trimmed.is_empty()).then(|| trimmed.to_string());
                }
                if let Some(specialties) = req.specialties {
                    card.specialties = specialties
                        .into_iter()
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .collect();
                }
                if let Some(active_focus) = req.active_focus {
                    card.active_focus = active_focus
                        .into_iter()
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .take(MAX_ACTIVE_FOCUS)
                        .collect();
                }
                if let Some(preferred) = req.preferred_worker_engines {
                    card.preferred_worker_engines = preferred;
                }
                if let Some(notes) = req.notes {
                    card.notes = notes;
                }
                card.updated_at = now_rfc3339();
                true
            })?;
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
        self.sync_assistant_workspace_profile(assistant_id, display_name, engine, None, None, None)
    }

    /// Rich workspace sync that keeps display name, engine, model, persona summary,
    /// recent active focus, and cold-start specialty seeds fresh without overwriting
    /// user-curated specialties or notes.
    pub fn sync_assistant_workspace_profile(
        &self,
        assistant_id: &str,
        display_name: &str,
        engine: Option<&str>,
        model_id: Option<&str>,
        persona_hint: Option<&str>,
        workspace_path: Option<&Path>,
    ) -> Result<bool> {
        let assistant_id = require_non_empty("assistantId", assistant_id)?;
        let desired_name = display_name.trim();
        let desired_engine = engine.map(str::trim).unwrap_or("");
        let desired_model = model_id.map(str::trim).filter(|m| !m.is_empty());
        // Read external inputs before taking the SQLite writer lock.
        let derived_persona = derive_persona_summary(persona_hint, workspace_path);
        let timeline = self.store.list_timeline_for_assistant(&assistant_id, 25)?;
        let (card, changed) =
            self.store
                .edit_assistant_profile(&assistant_id, None, |card, is_new| {
                    let mut changed = is_new;
                    if !desired_name.is_empty() && card.display_name != desired_name {
                        card.display_name = desired_name.to_string();
                        changed = true;
                    }
                    if !desired_engine.is_empty() && card.engine != desired_engine {
                        card.engine = desired_engine.to_string();
                        changed = true;
                    }
                    if let Some(model) = desired_model {
                        if card.model_id.as_deref() != Some(model) {
                            card.model_id = Some(model.to_string());
                            changed = true;
                        }
                    }
                    if !derived_persona.is_empty() && card.persona_summary != derived_persona {
                        card.persona_summary = derived_persona;
                        changed = true;
                    }

                    changed |= Self::refresh_profile_from_timeline(card, &timeline);
                    if changed {
                        card.updated_at = now_rfc3339();
                    }
                    changed
                })?;
        if changed {
            self.sync_profile_markdown(&card)?;
        }
        Ok(changed)
    }

    fn refresh_profile_from_timeline(
        card: &mut AssistantProfileCard,
        timeline: &[GlobalTimelineEntry],
    ) -> bool {
        if timeline.is_empty() {
            return false;
        }
        let mut changed = false;
        if let Some(latest) = timeline.first() {
            if card
                .last_active_at
                .as_deref()
                .is_none_or(|prev| latest.updated_at.as_str() > prev)
            {
                card.last_active_at = Some(latest.updated_at.clone());
                changed = true;
            }
        }

        let ranked_tags = extract_distinctive_tags(timeline);
        if !ranked_tags.is_empty() {
            // Merge top recent distinctive tags into active_focus without clobbering existing items.
            for tag in ranked_tags.iter().take(MAX_ACTIVE_FOCUS) {
                if !card
                    .active_focus
                    .iter()
                    .any(|f| f.eq_ignore_ascii_case(tag))
                    && card.active_focus.len() < MAX_ACTIVE_FOCUS
                {
                    card.active_focus.push(tag.clone());
                    changed = true;
                }
            }
            // Cold-start seed specialties ONLY when still empty (never overwrite manual edits).
            if card.specialties.is_empty() {
                card.specialties = ranked_tags.into_iter().take(MAX_SEED_SPECIALTIES).collect();
                if !card.specialties.is_empty() {
                    changed = true;
                }
            }
        }
        changed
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
            // Refresh only an existing card. Its metadata may have changed since
            // the cooldown committed; never write a previously loaded card back.
            let timeline = self.store.list_timeline_for_assistant(&assistant_id, 25)?;
            let (card, changed) =
                self.store
                    .edit_assistant_profile(&assistant_id, None, |card, is_new| {
                        if !is_new && Self::refresh_profile_from_timeline(card, &timeline) {
                            card.updated_at = now_rfc3339();
                            true
                        } else {
                            false
                        }
                    })?;
            if changed {
                self.sync_profile_markdown(&card)?;
            }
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

    fn read_persisted_vector_config(path: &Path) -> PersistedVectorConfig {
        match std::fs::read_to_string(path) {
            Ok(raw) => serde_json::from_str(&raw).unwrap_or_default(),
            Err(_) => PersistedVectorConfig::default(),
        }
    }

    async fn read_effective_vector_secret(
        &self,
        provider_kind: VectorProviderKind,
    ) -> Result<Option<String>> {
        let primary = self
            .secrets
            .get(CHIEF_VECTOR_SECRET_NAME)
            .await
            .map_err(|e| anyhow!("read vector embedding secret: {e}"))?
            .filter(|v| !v.trim().is_empty());
        if primary.is_some() || provider_kind != VectorProviderKind::CloudOpenAi {
            return Ok(primary);
        }
        // Unify key management: fall back to Memory 2.0's cloud embedding key in the
        // same encrypted vault so users do not have to paste the same key twice.
        let fallback = self
            .secrets
            .get(flint_memory2::CLOUD_EMBEDDING_SECRET_NAME)
            .await
            .map_err(|e| anyhow!("read fallback cloud embedding secret: {e}"))?
            .filter(|v| !v.trim().is_empty());
        Ok(fallback)
    }

    pub async fn get_vector_config(&self) -> Result<VectorModelConfig> {
        let path = self.vector_config_path();
        let persisted = run_blocking(move || Ok(Self::read_persisted_vector_config(&path))).await?;
        let secret = self
            .read_effective_vector_secret(persisted.provider_kind)
            .await?;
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
        let path = self.vector_config_path();
        run_blocking(move || {
            let encoded = serde_json::to_string_pretty(&persisted)?;
            write_text_atomic(&path, &format!("{encoded}\n"))
                .map_err(|e| anyhow!("persist vector config: {e}"))
        })
        .await?;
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
            .read_effective_vector_secret(cfg.provider_kind)
            .await?
            .unwrap_or_default();
        let settings = CloudEmbeddingSettings {
            enabled: true,
            endpoint: cfg.endpoint.clone(),
            model: cfg.model.clone(),
            dimensions: cfg.dimensions,
            batch_size: 32,
            timeout_ms: 15_000,
        };
        let client = run_blocking(move || {
            OpenAiEmbeddingClient::from_settings(&settings, api_key).map_err(|e| anyhow!("{e}"))
        })
        .await?;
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
        let path = self.vector_config_path();
        let store = self.store.clone();
        let keyword_query = query.to_owned();
        let (cfg, keyword_hits) = run_blocking(move || {
            let cfg = Self::read_persisted_vector_config(&path);
            let hits =
                store.keyword_search_timeline(&keyword_query, include_superseded, limit * 2)?;
            Ok((cfg, hits))
        })
        .await?;

        let keyword_response =
            |hits: Vec<(GlobalTimelineEntry, f32)>, model: Option<String>, degraded| {
                ChiefMemorySearchResponse {
                    query: query.to_owned(),
                    hits: hits
                        .into_iter()
                        .take(limit)
                        .map(|(entry, score)| ChiefMemoryHit {
                            entry,
                            score,
                            matched_by: "keyword".to_owned(),
                        })
                        .collect(),
                    vector_enabled: model.is_some(),
                    embedding_model: model,
                    degraded,
                }
            };
        if !cfg.enabled || query.trim().is_empty() {
            return Ok(keyword_response(keyword_hits, None, None));
        }

        let provider = match self.resolve_provider(&cfg).await {
            Ok(p) => p,
            Err(error) => {
                return Ok(keyword_response(
                    keyword_hits,
                    Some(cfg.model),
                    Some(format!("Vector provider unavailable: {error}")),
                ))
            }
        };
        let fingerprint = provider.fingerprint();
        let model_name = provider.model().to_string();

        // Only owned keys/texts cross the async embedding call; no SQLite
        // connection or transaction stays checked out while waiting for a model.
        let store = self.store.clone();
        let fp = fingerprint.clone();
        let (keys, texts): (Vec<_>, Vec<_>) = run_blocking(move || {
            Ok(store
                .entries_needing_vectors(&fp, 64)?
                .into_iter()
                .map(|(entry, hash)| {
                    (
                        (entry.id, hash),
                        format!("{}\n{}", entry.title, entry.summary),
                    )
                })
                .unzip())
        })
        .await?;
        if !keys.is_empty() {
            match provider.embed(&texts).await {
                Ok(vectors) if vectors.len() == keys.len() => {
                    let store = self.store.clone();
                    let fp = fingerprint.clone();
                    run_blocking(move || {
                        let rows: Vec<_> = keys
                            .into_iter()
                            .zip(vectors)
                            .map(|((id, hash), vector)| (id, hash, vector))
                            .collect();
                        store.store_timeline_vectors(&fp, &rows)
                    })
                    .await?;
                }
                Ok(_) => {
                    log::warn!("super_agent: embedding batch length mismatch; continuing with existing vectors");
                }
                Err(error) => {
                    return Ok(keyword_response(
                        keyword_hits,
                        Some(model_name),
                        Some(format!(
                            "Vector embedding failed, fell back to FTS5: {error}"
                        )),
                    ))
                }
            }
        }

        let query_vec = match provider.embed(&[query.trim().to_string()]).await {
            Ok(mut vecs) if !vecs.is_empty() => vecs.remove(0),
            Ok(_) => {
                return Ok(keyword_response(
                    keyword_hits,
                    Some(model_name),
                    Some("Empty query vector returned; fell back to FTS5".to_string()),
                ))
            }
            Err(error) => {
                return Ok(keyword_response(
                    keyword_hits,
                    Some(model_name),
                    Some(format!(
                        "Query embedding failed, fell back to FTS5: {error}"
                    )),
                ))
            }
        };

        let store = self.store.clone();
        let hits = run_blocking(move || {
            Self::rank_hybrid_hits(
                &store,
                &fingerprint,
                &query_vec,
                keyword_hits,
                include_superseded,
                limit,
            )
        })
        .await?;
        Ok(ChiefMemorySearchResponse {
            query: query.to_owned(),
            hits,
            vector_enabled: true,
            embedding_model: Some(model_name),
            degraded: None,
        })
    }

    fn rank_hybrid_hits(
        store: &SuperAgentStore,
        fingerprint: &str,
        query_vec: &[f32],
        keyword_hits: Vec<(GlobalTimelineEntry, f32)>,
        include_superseded: bool,
        limit: usize,
    ) -> Result<Vec<ChiefMemoryHit>> {
        let stored_vectors = store.load_active_vectors(fingerprint)?;
        let active_entries = store.list_timeline(include_superseded, 200)?;
        let entry_map: HashMap<String, GlobalTimelineEntry> = active_entries
            .into_iter()
            .map(|e| (e.id.clone(), e))
            .collect();

        let mut semantic_ranked: Vec<(String, f32)> = stored_vectors
            .values()
            .filter(|sv| entry_map.contains_key(&sv.entry_id))
            .filter_map(|sv| {
                let sim = cosine_similarity(query_vec, &sv.vector);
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

        Ok(ranked)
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
        // Commits and atomic renames on independent connections can finish in
        // opposite orders. Validate *after* publishing and repair a stale
        // mirror without doing any filesystem I/O under the SQLite writer lock.
        let mut published = std::borrow::Cow::Borrowed(card);
        loop {
            self.write_profile_markdown(&published)?;
            match self.store.get_assistant_profile(&card.assistant_id)? {
                Some(latest) if latest != *published => published = std::borrow::Cow::Owned(latest),
                _ => return Ok(()),
            }
        }
    }

    fn write_profile_markdown(&self, card: &AssistantProfileCard) -> Result<()> {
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
            "# Assistant Profile: {} (`{}`)\n\n- Engine: {}\n- Model: {}\n- Persona: {}\n- Completed: {} | Failed: {} | Rejected: {}\n- Specialties: {}\n- Active Focus: {}\n- Preferred Worker Engines: {}\n",
            card.display_name,
            card.assistant_id,
            if card.engine.is_empty() { "unspecified" } else { &card.engine },
            card.model_id.as_deref().filter(|m| !m.trim().is_empty()).unwrap_or("default"),
            if card.persona_summary.trim().is_empty() {
                "unspecified"
            } else {
                card.persona_summary.trim()
            },
            card.total_completed,
            card.total_failed,
            card.total_rejected,
            if card.specialties.is_empty() {
                "learning from outcomes".to_string()
            } else {
                card.specialties.join(", ")
            },
            if card.active_focus.is_empty() {
                "none yet".to_string()
            } else {
                card.active_focus.join(", ")
            },
            if card.preferred_worker_engines.is_empty() {
                "none yet".to_string()
            } else {
                card.preferred_worker_engines.join(", ")
            },
        );
        if let Some(last_active) = card
            .last_active_at
            .as_deref()
            .filter(|s| !s.trim().is_empty())
        {
            out.push_str(&format!("- Last Active: {last_active}\n"));
        }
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

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    let mut chars = trimmed.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{}…", head.trim_end())
    } else {
        head
    }
}

fn push_front_unique(list: &mut Vec<String>, item: String, max_len: usize) {
    let trimmed = item.trim();
    if trimmed.is_empty() {
        return;
    }
    list.retain(|existing| !existing.eq_ignore_ascii_case(trimmed));
    list.insert(0, trimmed.to_string());
    list.truncate(max_len);
}

fn derive_focus_label(workspace_path: Option<&str>, fallback_title: &str) -> Option<String> {
    if let Some(path) = workspace_path.map(str::trim).filter(|p| !p.is_empty()) {
        if let Some(name) = Path::new(path)
            .file_name()
            .and_then(|n| n.to_str())
            .map(str::trim)
            .filter(|n| !n.is_empty())
        {
            return Some(truncate_chars(name, 36));
        }
    }
    let clean = fallback_title.trim();
    if clean.is_empty() {
        None
    } else {
        Some(truncate_chars(clean, 28))
    }
}

fn derive_persona_summary(persona_hint: Option<&str>, workspace_path: Option<&Path>) -> String {
    if let Some(hint) = persona_hint.map(str::trim).filter(|h| !h.is_empty()) {
        return truncate_chars(hint, 120);
    }
    let Some(root) = workspace_path else {
        return String::new();
    };
    let identity_path = root.join("IDENTITY.md");
    if let Ok(raw) = std::fs::read_to_string(&identity_path) {
        let mut creature = None;
        let mut vibe = None;
        for line in raw.lines().take(24) {
            let trimmed = line.trim();
            if let Some(val) = trimmed.strip_prefix("creature:") {
                let v = val.trim().trim_matches('"').trim_matches('\'');
                if !v.is_empty() {
                    creature = Some(v.to_string());
                }
            } else if let Some(val) = trimmed.strip_prefix("vibe:") {
                let v = val.trim().trim_matches('"').trim_matches('\'');
                if !v.is_empty() {
                    vibe = Some(v.to_string());
                }
            }
        }
        let combined = match (creature, vibe) {
            (Some(c), Some(v)) => format!("{c} · {v}"),
            (Some(c), None) => c,
            (None, Some(v)) => v,
            (None, None) => String::new(),
        };
        if !combined.is_empty() {
            return truncate_chars(&combined, 120);
        }
    }
    let soul_path = root.join("SOUL.md");
    if let Ok(raw) = std::fs::read_to_string(&soul_path) {
        for line in raw.lines().take(30) {
            let trimmed = line.trim();
            if trimmed.is_empty()
                || trimmed.starts_with('#')
                || trimmed.starts_with("---")
                || trimmed.starts_with('_')
                || trimmed.contains("You're not a chatbot")
            {
                continue;
            }
            let cleaned = trimmed.trim_start_matches('-').trim();
            if cleaned.chars().count() >= 6 {
                return truncate_chars(cleaned, 120);
            }
        }
    }
    String::new()
}

fn is_noise_profile_tag(tag: &str) -> bool {
    let lower = tag.trim().to_ascii_lowercase();
    lower.is_empty()
        || lower.chars().count() > 28
        || matches!(
            lower.as_str(),
            "auto-digest"
                | "approved"
                | "handoff"
                | "imported"
                | "delegation"
                | "delegation-completed"
                | "delegation-failed"
                | "milestone"
                | "standard"
                | "readonly"
                | "coder"
                | "verifier"
                | "researcher"
                | "frontend"
                | "项目进度"
                | "下一步计划"
                | "里程碑"
                | "验证通过"
                | "架构决策"
                | "分支"
        )
        || lower.starts_with("acp:")
}

fn extract_distinctive_tags(timeline: &[GlobalTimelineEntry]) -> Vec<String> {
    let mut scores: HashMap<String, (String, usize, usize)> = HashMap::new();
    for (idx, entry) in timeline.iter().enumerate() {
        let recency_weight = timeline.len().saturating_sub(idx);
        for raw_tag in &entry.tags {
            let trimmed = raw_tag.trim();
            if is_noise_profile_tag(trimmed) {
                continue;
            }
            let key = trimmed.to_ascii_lowercase();
            let slot = scores
                .entry(key)
                .or_insert_with(|| (trimmed.to_string(), 0, 0));
            slot.1 += 1;
            slot.2 += recency_weight;
        }
    }
    let mut ranked: Vec<(String, usize, usize)> = scores.into_values().collect();
    ranked.sort_by(|a, b| {
        b.1.cmp(&a.1)
            .then_with(|| b.2.cmp(&a.2))
            .then_with(|| a.0.cmp(&b.0))
    });
    ranked.into_iter().map(|(label, _, _)| label).collect()
}

#[cfg(test)]
mod tests;
