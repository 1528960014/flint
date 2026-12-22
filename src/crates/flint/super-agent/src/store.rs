//! Durable SQLite ledger for Flint's Super-Agent backend (`flint_super_agent.db`).
//!
//! Uses WAL mode, short transactions, FTS5 trigram indexing (with LIKE fallback),
//! and an optional derived vector table keyed by `(entry_id, model_fingerprint)`.
//! Markdown files under `<product_home>/memory/chief/` remain human-readable mirrors
//! of Chief timeline and assistant profile cards.

use std::collections::{HashMap, HashSet};
use std::ops::{Deref, DerefMut};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use rusqlite::{params, Connection, OptionalExtension, Row, TransactionBehavior};
use serde_json::Value;

mod chief_delivery;
mod overview;
pub(crate) use overview::preview;
pub(crate) mod write_scope;

use crate::types::{
    normalize_reasoning_effort, normalize_service_tier, now_rfc3339, resolve_effective_fast_mode,
    ActiveThreadEntry, ActiveThreadStatus, ApprovalItem, ApprovalKind, ApprovalStatus,
    AssistantProfileCard, ChiefConfig, ChiefDeliveryTarget, DelegationBinding, DelegationProgress,
    DelegationRecord,
    DelegationStatus, DigestCategory, DigestTrack, GlobalPoolStats, GlobalTimelineEntry,
    MissionArtifact, MissionKind, MissionRecord, MissionStatus, ProactiveAlert, ProactiveAlertKind,
    ProactiveAlertStatus, TimelineEntryStatus, UpdateQueuedExecutionRequest, WorkerHandoff,
    WorkerMandate, WorkerRunRecord, WorkerRunStatus, WorkflowDraftRecord, WorkflowDraftStatus,
    WorkflowDraftStep, DEFAULT_CHIEF_ID, DEFAULT_STALL_THRESHOLD_SECS,
};

const SCHEMA_VERSION: i64 = 10;

const MIGRATE_V10: &str = "
    ALTER TABLE workflow_drafts ADD COLUMN chief_delivery_json TEXT;
    PRAGMA user_version = 10;
";

const MIGRATE_V9: &str = "
    ALTER TABLE delegations ADD COLUMN progress_json TEXT;
    PRAGMA user_version = 9;
";

const MIGRATE_V8: &str = "
    ALTER TABLE delegations ADD COLUMN reused_session INTEGER NOT NULL DEFAULT 0;
    PRAGMA user_version = 8;
";

const MIGRATE_V7: &str = "
    CREATE TABLE IF NOT EXISTS workflow_drafts (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'user',
        status TEXT NOT NULL DEFAULT 'draft',
        workspace_path TEXT,
        project_workspace_id TEXT,
        steps_json TEXT NOT NULL DEFAULT '[]',
        launched_workflow_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS workflow_drafts_status_idx ON workflow_drafts(status, updated_at);
    PRAGMA user_version = 7;
";

const MIGRATE_V6: &str = "
    ALTER TABLE assistant_profiles ADD COLUMN model_id TEXT;
    ALTER TABLE assistant_profiles ADD COLUMN persona_summary TEXT NOT NULL DEFAULT '';
    ALTER TABLE assistant_profiles ADD COLUMN active_focus_json TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE assistant_profiles ADD COLUMN last_active_at TEXT;
    PRAGMA user_version = 6;
";

const MIGRATE_V5: &str = "
    ALTER TABLE missions ADD COLUMN workflow_id TEXT;
    ALTER TABLE missions ADD COLUMN depends_on_json TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE missions ADD COLUMN artifacts_json TEXT NOT NULL DEFAULT '[]';
    CREATE INDEX IF NOT EXISTS missions_workflow_idx ON missions(workflow_id);
    PRAGMA user_version = 5;
";

const MISSION_COLUMNS: &str = "id, lead_assistant_id, delegated_by_chief, item_id, workspace_path,
    title, summary, kind, status, retry_count, max_retries, created_at, updated_at,
    workflow_id, depends_on_json, artifacts_json";

const MIGRATE_V4: &str = "
    CREATE TABLE delegations (
        delegation_id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL UNIQUE REFERENCES missions(id),
        target_assistant_id TEXT NOT NULL,
        target_workspace_id TEXT,
        project_workspace_id TEXT,
        session_id TEXT,
        turn_id TEXT,
        engine TEXT,
        status TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        last_report TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        execution_epoch TEXT NOT NULL,
        mandate_json TEXT NOT NULL,
        UNIQUE(session_id, turn_id)
    );
    PRAGMA user_version = 4;
";

const DELEGATION_COLUMNS: &str = "d.delegation_id, d.mission_id, d.target_assistant_id, d.target_workspace_id,
    d.project_workspace_id, d.session_id, d.turn_id, d.engine, d.status, d.title, d.summary, d.last_report,
    d.created_at, d.updated_at, d.reused_session, d.mandate_json, d.progress_json";

const MIGRATE_V3: &str = "
    ALTER TABLE worker_runs ADD COLUMN superseded_by TEXT;
    ALTER TABLE worker_runs ADD COLUMN execution_epoch TEXT;
    ALTER TABLE worker_runs ADD COLUMN runtime_live INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE approval_queue ADD COLUMN review_snapshot_json TEXT;
    ALTER TABLE approval_queue ADD COLUMN operation_epoch TEXT;
    ALTER TABLE approval_queue ADD COLUMN git_result TEXT;
    ALTER TABLE approval_queue ADD COLUMN claim_cleanup TEXT;
    ALTER TABLE global_timeline ADD COLUMN source_session_id TEXT;
    PRAGMA user_version = 3;
";

const MIGRATE_V2: &str = "
    ALTER TABLE chief_config ADD COLUMN engine TEXT NOT NULL DEFAULT 'Standard';
    ALTER TABLE chief_config ADD COLUMN model_id TEXT;
    PRAGMA user_version = 2;
";

const MIGRATE_V1: &str = "
    CREATE TABLE IF NOT EXISTS chief_config (
        id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        proactive_enabled INTEGER NOT NULL DEFAULT 1,
        patrol_cooldown_secs INTEGER NOT NULL DEFAULT 900,
        stall_threshold_secs INTEGER NOT NULL DEFAULT 1800,
        max_concurrent_write_workers INTEGER NOT NULL DEFAULT 4,
        max_retry_rounds INTEGER NOT NULL DEFAULT 2,
        updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS missions (
        id TEXT PRIMARY KEY,
        lead_assistant_id TEXT NOT NULL,
        delegated_by_chief INTEGER NOT NULL DEFAULT 0,
        item_id TEXT,
        workspace_path TEXT,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        retry_count INTEGER NOT NULL DEFAULT 0,
        max_retries INTEGER NOT NULL DEFAULT 2,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS missions_lead_idx ON missions(lead_assistant_id, status);

    CREATE TABLE IF NOT EXISTS worker_runs (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
        lead_assistant_id TEXT NOT NULL,
        item_id TEXT,
        template_id TEXT NOT NULL,
        role_name TEXT NOT NULL,
        title TEXT NOT NULL,
        engine TEXT NOT NULL,
        layer INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        uses_worktree INTEGER NOT NULL DEFAULT 0,
        worktree_id TEXT,
        worktree_path TEXT,
        branch TEXT,
        claim_key TEXT,
        depends_on_json TEXT NOT NULL DEFAULT '[]',
        retry_round INTEGER NOT NULL DEFAULT 0,
        mandate_json TEXT NOT NULL DEFAULT '{}',
        handoff_json TEXT,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS worker_runs_mission_idx ON worker_runs(mission_id);
    CREATE INDEX IF NOT EXISTS worker_runs_status_idx ON worker_runs(status);
    CREATE INDEX IF NOT EXISTS worker_runs_claim_idx ON worker_runs(claim_key);

    CREATE TABLE IF NOT EXISTS approval_queue (
        id TEXT PRIMARY KEY,
        item_id TEXT,
        mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
        worker_id TEXT,
        lead_assistant_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        diff_stats TEXT,
        branch TEXT,
        worktree_path TEXT,
        options_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL,
        decision_note TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT
    );
    CREATE INDEX IF NOT EXISTS approval_queue_status_idx ON approval_queue(status, created_at);

    CREATE TABLE IF NOT EXISTS proactive_alerts (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        dedup_key TEXT NOT NULL UNIQUE,
        severity TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        related_assistant_ids_json TEXT NOT NULL DEFAULT '[]',
        related_item_ids_json TEXT NOT NULL DEFAULT '[]',
        requires_user_approval INTEGER NOT NULL DEFAULT 1,
        draft_action_json TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        cooldown_until TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS proactive_alerts_status_idx ON proactive_alerts(status, cooldown_until);

    CREATE TABLE IF NOT EXISTS global_timeline (
        id TEXT PRIMARY KEY,
        assistant_id TEXT NOT NULL,
        track TEXT NOT NULL,
        category TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        tags_text TEXT NOT NULL DEFAULT '',
        item_id TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        superseded_by TEXT,
        content_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS global_timeline_status_idx ON global_timeline(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS global_timeline_assistant_idx ON global_timeline(assistant_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS global_timeline_vectors (
        entry_id TEXT NOT NULL REFERENCES global_timeline(id) ON DELETE CASCADE,
        model_fingerprint TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        dimensions INTEGER NOT NULL,
        vector BLOB NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (entry_id, model_fingerprint)
    );

    CREATE TABLE IF NOT EXISTS assistant_profiles (
        assistant_id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        engine TEXT NOT NULL DEFAULT '',
        specialties_json TEXT NOT NULL DEFAULT '[]',
        preferred_worker_engines_json TEXT NOT NULL DEFAULT '[]',
        total_completed INTEGER NOT NULL DEFAULT 0,
        total_failed INTEGER NOT NULL DEFAULT 0,
        total_rejected INTEGER NOT NULL DEFAULT 0,
        recent_pitfalls_json TEXT NOT NULL DEFAULT '[]',
        notes TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS active_threads (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        assistant_ids_json TEXT NOT NULL DEFAULT '[]',
        item_ids_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL,
        conflict_note TEXT,
        updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cooldown_distill_cursors (
        assistant_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        watermark_seq INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (assistant_id, session_id)
    );

    PRAGMA user_version = 1;
";

const TIMELINE_FTS_SQL: &str = "
    CREATE VIRTUAL TABLE IF NOT EXISTS global_timeline_fts USING fts5(
        title, summary, tags_text,
        content='global_timeline', content_rowid='rowid',
        tokenize='trigram'
    );
    CREATE TRIGGER IF NOT EXISTS global_timeline_fts_ai AFTER INSERT ON global_timeline BEGIN
        INSERT INTO global_timeline_fts(rowid, title, summary, tags_text)
        VALUES (new.rowid, new.title, new.summary, new.tags_text);
    END;
    CREATE TRIGGER IF NOT EXISTS global_timeline_fts_ad AFTER DELETE ON global_timeline BEGIN
        INSERT INTO global_timeline_fts(global_timeline_fts, rowid, title, summary, tags_text)
        VALUES ('delete', old.rowid, old.title, old.summary, old.tags_text);
    END;
    CREATE TRIGGER IF NOT EXISTS global_timeline_fts_au AFTER UPDATE ON global_timeline BEGIN
        INSERT INTO global_timeline_fts(global_timeline_fts, rowid, title, summary, tags_text)
        VALUES ('delete', old.rowid, old.title, old.summary, old.tags_text);
        INSERT INTO global_timeline_fts(rowid, title, summary, tags_text)
        VALUES (new.rowid, new.title, new.summary, new.tags_text);
    END;
";

/// Bound the write rate well below the minimum (60 s) stall threshold.
pub const ACTIVITY_WRITE_INTERVAL: Duration = Duration::from_secs(10);

pub(super) enum StallSnapshot<'a> {
    Worker(&'a WorkerRunRecord),
    Delegation(&'a DelegationRecord),
}

#[derive(Debug)]
pub struct ActivityReceipt {
    pub updated_at: String,
    pub cleared_stall: bool,
}

pub type DelegationActivityReceipt = ActivityReceipt;

/// Only expire this run's active warning, not an explicit user snooze. A later
/// period of silence must be able to surface the same dedup key again. A batch
/// delayed beyond the configured threshold is no longer evidence of recovery.
fn clear_active_stall(db: &Connection, key: &str, at: &str) -> Result<bool> {
    Ok(db.execute(
        "UPDATE proactive_alerts SET status = 'dismissed', cooldown_until = ?1
         WHERE dedup_key = ?2 AND status = 'active' AND kind = 'stalled_worker'
           AND (julianday('now') - julianday(?1)) * 86400 <= COALESCE(
               (SELECT stall_threshold_secs FROM chief_config WHERE id = ?3), ?4)",
        params![at, key, DEFAULT_CHIEF_ID, DEFAULT_STALL_THRESHOLD_SECS],
    )? != 0)
}

#[derive(Debug, Clone)]
pub struct StoredTimelineVector {
    pub entry_id: String,
    pub content_hash: String,
    pub vector: Vec<f32>,
}

/// Run a synchronous ledger phase off the Tokio worker. Only owned results
/// cross this boundary; a SQLite connection/transaction never spans an await.
pub(super) async fn run_blocking<T: Send + 'static>(
    job: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(job)
        .await
        .context("Super-Agent blocking task failed")?
}

#[derive(Clone)]
pub struct SuperAgentStore {
    path: PathBuf,
    conn: Arc<Mutex<Option<Connection>>>,
}

impl std::fmt::Debug for SuperAgentStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SuperAgentStore")
            .field("path", &self.path)
            .finish_non_exhaustive()
    }
}

struct PooledConnection<'a> {
    guard: MutexGuard<'a, Option<Connection>>,
}

impl Deref for PooledConnection<'_> {
    type Target = Connection;

    fn deref(&self) -> &Self::Target {
        self.guard
            .as_ref()
            .expect("SuperAgentStore connection initialized")
    }
}

impl DerefMut for PooledConnection<'_> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.guard
            .as_mut()
            .expect("SuperAgentStore connection initialized")
    }
}

impl SuperAgentStore {
    pub fn product() -> Result<Self> {
        let paths = flint_host_paths::try_resolve_host_paths().map_err(anyhow::Error::msg)?;
        Ok(Self::at(paths.user_data_dir().join("flint_super_agent.db")))
    }

    pub fn at(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            conn: Arc::new(Mutex::new(None)),
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn open_fresh_connection(&self) -> Result<Connection> {
        if let Some(parent) = self.path.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent)?;
        }
        let mut db = Connection::open(&self.path).with_context(|| {
            format!("Open Flint Super-Agent database at {}", self.path.display())
        })?;
        db.busy_timeout(Duration::from_secs(5))?;
        db.pragma_update(None, "foreign_keys", true)?;

        let schema: i64 = db.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if schema == 0 {
            let mode: String = db.query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))?;
            if !mode.eq_ignore_ascii_case("wal") {
                bail!("Flint Super-Agent database does not support WAL: {mode}");
            }
        }
        if schema < SCHEMA_VERSION {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let current: i64 = tx.pragma_query_value(None, "user_version", |row| row.get(0))?;
            if current == 0 {
                tx.execute_batch(MIGRATE_V1)?;
            }
            if current < 2 {
                tx.execute_batch(MIGRATE_V2)?;
            }
            if current < 3 {
                tx.execute_batch(MIGRATE_V3)?;
            }
            if current < 4 {
                tx.execute_batch(MIGRATE_V4)?;
            }
            if current < 5 {
                tx.execute_batch(MIGRATE_V5)?;
            }
            if current < 6 {
                tx.execute_batch(MIGRATE_V6)?;
            }
            if current < 7 {
                tx.execute_batch(MIGRATE_V7)?;
            }
            if current < 8 {
                tx.execute_batch(MIGRATE_V8)?;
            }
            if current < 9 {
                tx.execute_batch(MIGRATE_V9)?;
            }
            if current < 10 {
                tx.execute_batch(MIGRATE_V10)?;
            }
            tx.commit()?;
            if let Err(error) = db.execute_batch(TIMELINE_FTS_SQL) {
                log::warn!(
                    "super_agent: FTS5 trigram unavailable, falling back to LIKE search: {error}"
                );
            }
        }
        Ok(db)
    }

    fn connect(&self) -> Result<PooledConnection<'_>> {
        let mut guard = self
            .conn
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.is_none() {
            *guard = Some(self.open_fresh_connection()?);
        }
        Ok(PooledConnection { guard })
    }

    // -----------------------------------------------------------------------
    // Chief Config
    // -----------------------------------------------------------------------

    pub fn get_chief_config(&self) -> Result<ChiefConfig> {
        let db = self.connect()?;
        if let Some(cfg) = Self::read_chief_config(&db)? {
            return Ok(cfg);
        }
        let default = ChiefConfig::default();
        db.execute(
            "INSERT INTO chief_config (id, display_name, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(id) DO NOTHING",
            params![default.chief_id, default.display_name, default.updated_at],
        )?;
        Self::read_chief_config(&db)?.context("Chief config missing after initialization")
    }

    fn read_chief_config(db: &Connection) -> Result<Option<ChiefConfig>> {
        db.query_row(
                "SELECT id, display_name, engine, model_id, proactive_enabled, patrol_cooldown_secs,
                        stall_threshold_secs, max_concurrent_write_workers, max_retry_rounds, updated_at
                 FROM chief_config WHERE id = ?1",
                params![DEFAULT_CHIEF_ID],
                |row| {
                    Ok(ChiefConfig {
                        chief_id: row.get(0)?,
                        display_name: row.get(1)?,
                        engine: row.get(2)?,
                        model_id: row.get(3)?,
                        proactive_enabled: row.get::<_, i64>(4)? != 0,
                        patrol_cooldown_secs: row.get(5)?,
                        stall_threshold_secs: row.get(6)?,
                        max_concurrent_write_workers: (row.get::<_, i64>(7)?).max(1) as usize,
                        max_retry_rounds: (row.get::<_, i64>(8)?).max(0) as u32,
                        updated_at: row.get(9)?,
                    })
                },
            )
            .optional()
            .map_err(Into::into)
    }

    pub fn save_chief_config(&self, cfg: &ChiefConfig) -> Result<()> {
        let db = self.connect()?;
        db.execute(
            "INSERT INTO chief_config (
                id, display_name, engine, model_id, proactive_enabled, patrol_cooldown_secs,
                stall_threshold_secs, max_concurrent_write_workers, max_retry_rounds, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT(id) DO UPDATE SET
                display_name = excluded.display_name,
                engine = excluded.engine,
                model_id = excluded.model_id,
                proactive_enabled = excluded.proactive_enabled,
                patrol_cooldown_secs = excluded.patrol_cooldown_secs,
                stall_threshold_secs = excluded.stall_threshold_secs,
                max_concurrent_write_workers = excluded.max_concurrent_write_workers,
                max_retry_rounds = excluded.max_retry_rounds,
                updated_at = excluded.updated_at",
            params![
                cfg.chief_id,
                cfg.display_name,
                if cfg.engine.trim().is_empty() {
                    "Standard"
                } else {
                    cfg.engine.trim()
                },
                cfg.model_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty()),
                i64::from(cfg.proactive_enabled),
                cfg.patrol_cooldown_secs.max(30),
                cfg.stall_threshold_secs.max(60),
                cfg.max_concurrent_write_workers.max(1) as i64,
                i64::from(cfg.max_retry_rounds),
                cfg.updated_at,
            ],
        )?;
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Missions & Workers
    // -----------------------------------------------------------------------

    pub fn insert_mission_with_workers(
        &self,
        mission: &MissionRecord,
        workers: &[WorkerRunRecord],
    ) -> Result<()> {
        self.insert_mission(mission, workers, None)
    }

    pub(super) fn insert_mission_with_delegation(
        &self,
        mission: &MissionRecord,
        delegation: &DelegationRecord,
        mandate: &WorkerMandate,
        epoch: &str,
    ) -> Result<()> {
        self.insert_mission(mission, &[], Some((delegation, mandate, epoch)))
    }

    fn insert_mission(
        &self,
        mission: &MissionRecord,
        workers: &[WorkerRunRecord],
        delegation: Option<(&DelegationRecord, &WorkerMandate, &str)>,
    ) -> Result<()> {
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        Self::insert_mission_on(&tx, mission, workers, delegation)?;
        tx.commit()?;
        Ok(())
    }

    fn insert_mission_on(
        tx: &rusqlite::Transaction<'_>,
        mission: &MissionRecord,
        workers: &[WorkerRunRecord],
        delegation: Option<(&DelegationRecord, &WorkerMandate, &str)>,
    ) -> Result<()> {
        tx.execute(
            "INSERT INTO missions (
                id, lead_assistant_id, delegated_by_chief, item_id, workspace_path,
                title, summary, kind, status, retry_count, max_retries, created_at, updated_at,
                workflow_id, depends_on_json, artifacts_json
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
            params![
                mission.id,
                mission.lead_assistant_id,
                i64::from(mission.delegated_by_chief),
                mission.item_id,
                mission.workspace_path,
                mission.title,
                mission.summary,
                mission.kind.as_str(),
                mission.status.as_str(),
                i64::from(mission.retry_count),
                i64::from(mission.max_retries),
                mission.created_at,
                mission.updated_at,
                mission.workflow_id,
                serde_json::to_string(&mission.depends_on_mission_ids)?,
                serde_json::to_string(&mission.artifacts)?,
            ],
        )?;
        for worker in workers {
            insert_worker_tx(tx, worker)?;
        }
        if let Some((row, mandate, epoch)) = delegation {
            let mandate_json = chief_delivery::encode_mandate_for_insert(tx, mission, mandate)?;
            tx.execute(
                "INSERT INTO delegations (delegation_id, mission_id, target_assistant_id, project_workspace_id,
                    status, title, summary, created_at, updated_at, execution_epoch, mandate_json)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, ?9, ?10)",
                params![
                    row.delegation_id,
                    row.mission_id,
                    row.target_assistant_id,
                    row.project_workspace_id,
                    row.status.as_str(),
                    row.title,
                    row.summary,
                    row.created_at,
                    epoch,
                    mandate_json
                ],
            )?;
        }
        Ok(())
    }

    pub fn list_delegations(&self) -> Result<Vec<DelegationRecord>> {
        let db = self.connect()?;
        let mut stmt = db.prepare(&format!(
            "SELECT {DELEGATION_COLUMNS} FROM delegations d ORDER BY updated_at DESC"
        ))?;
        let rows = stmt.query_map([], read_delegation)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn get_delegation(&self, id: &str) -> Result<Option<DelegationRecord>> {
        let db = self.connect()?;
        Ok(db
            .query_row(
                &format!("SELECT {DELEGATION_COLUMNS} FROM delegations d WHERE delegation_id = ?1"),
                [id],
                read_delegation,
            )
            .optional()?)
    }

    pub(super) fn delegation_mandate(&self, mission_id: &str) -> Result<Option<WorkerMandate>> {
        let value: Option<String> = self
            .connect()?
            .query_row(
                "SELECT mandate_json FROM delegations WHERE mission_id = ?1",
                [mission_id],
                |row| row.get(0),
            )
            .optional()?;
        value.as_deref().map(write_scope::execution_mandate).transpose()
    }

    pub fn bind_delegation(&self, id: &str, binding: DelegationBinding<'_>) -> Result<bool> {
        let updated = self.connect()?.execute(
            "UPDATE delegations SET target_workspace_id = ?1, project_workspace_id = ?2,
                 session_id = ?3, turn_id = ?4, engine = ?5, reused_session = ?6, updated_at = ?7
             WHERE delegation_id = ?8 AND status = 'starting' AND session_id IS NULL",
            params![
                binding.target_workspace_id,
                binding.project_workspace_id,
                binding.session_id,
                binding.turn_id,
                binding.engine,
                i32::from(binding.reused_session),
                now_rfc3339(),
                id
            ],
        )?;
        Ok(updated == 1)
    }

    /// Race the claim atomically: once the executor has its mandate, it is immutable.
    /// json_patch changes only these four canonical keys, preserving permissions,
    /// unknown fields, and the original prompt even across mixed-version clients.
    pub fn update_queued_execution(&self, req: &UpdateQueuedExecutionRequest) -> Result<bool> {
        let next = &req.execution;
        let expected = &req.expected;
        let patch = serde_json::json!({
            "reasoningEffort": normalize_reasoning_effort(next.reasoning_effort.as_deref()),
            "serviceTier": normalize_service_tier(next.service_tier.as_deref(), next.fast_mode),
            "fastMode": resolve_effective_fast_mode(next.service_tier.as_deref(), next.fast_mode),
            "presetId": next.preset_id.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        });
        let updated = self.connect()?.execute(
            "UPDATE delegations SET mandate_json = json_patch(mandate_json, ?1), updated_at = ?2
             WHERE delegation_id = ?3 AND status = 'queued' AND session_id IS NULL
             AND json_extract(mandate_json, '$.reasoningEffort') IS ?4
             AND json_extract(mandate_json, '$.serviceTier') IS ?5
             AND json_extract(mandate_json, '$.fastMode') IS ?6
             AND json_extract(mandate_json, '$.presetId') IS ?7",
            params![
                patch.to_string(),
                now_rfc3339(),
                req.delegation_id,
                expected.reasoning_effort,
                expected.service_tier,
                expected.fast_mode,
                expected.preset_id
            ],
        )?;
        Ok(updated == 1)
    }

    /// Only a still-running, bound turn can publish progress. This never
    /// transitions the mission, replaces a report, or revives a settled run.
    pub fn record_delegation_activity(
        &self,
        id: &str,
        session_id: &str,
        turn_id: &str,
        progress: &DelegationProgress,
    ) -> Result<Option<DelegationActivityReceipt>> {
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let now = now_rfc3339();
        let updated = tx.execute(
            "UPDATE delegations SET updated_at = ?1, progress_json = ?2
             WHERE delegation_id = ?3 AND session_id = ?4 AND turn_id = ?5 AND status = 'running'",
            params![
                now,
                serde_json::to_string(progress)?,
                id,
                session_id,
                turn_id
            ],
        )?;
        let cleared_stall =
            updated == 1 && clear_active_stall(&tx, &format!("stalled_delegation:{id}"), &now)?;
        tx.commit()?;
        Ok((updated == 1).then_some(DelegationActivityReceipt {
            updated_at: now,
            cleared_stall,
        }))
    }

    /// Runtime events cannot move a settled delegation back into execution.
    pub fn transition_delegation(
        &self,
        id: &str,
        status: DelegationStatus,
        report: Option<&str>,
    ) -> Result<bool> {
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let now = now_rfc3339();
        let mission: Option<String> = tx.query_row(
            "UPDATE delegations SET status = ?1, last_report = COALESCE(?2, last_report), updated_at = ?3
             WHERE delegation_id = ?4 AND status IN ('starting', 'running', 'waiting') AND status != ?1
                 AND (?1 NOT IN ('running', 'waiting', 'completed') OR session_id IS NOT NULL)
             RETURNING mission_id",
            params![status.as_str(), report, now, id], |row| row.get(0),
        ).optional()?;
        if let Some(mission_id) = mission.as_ref() {
            tx.execute("UPDATE missions SET status = ?1, updated_at = ?2 WHERE id = ?3 AND status != 'cancelled'",
                params![status.mission_status().as_str(), now, mission_id])?;
            Self::refresh_mission_on(&tx, mission_id)?;
        }
        tx.commit()?;
        Ok(mission.is_some())
    }

    /// Parks a delegation in `waiting` while its bound session still runs
    /// `wake_on_complete` background jobs. Unlike [`Self::transition_delegation`]
    /// this also refreshes an already-`waiting` row so repeated defers can
    /// update the waiting report, and it keeps the mission mapped to `running`.
    pub fn defer_delegation_to_waiting(&self, id: &str, report: &str) -> Result<bool> {
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let now = now_rfc3339();
        let mission: Option<String> = tx.query_row(
            "UPDATE delegations SET status = 'waiting', last_report = ?2, updated_at = ?3
             WHERE delegation_id = ?4 AND status IN ('starting', 'running', 'waiting')
                 AND session_id IS NOT NULL
             RETURNING mission_id",
            params!["waiting", report, now, id],
            |row| row.get(0),
        )
        .optional()?;
        if let Some(mission_id) = mission.as_ref() {
            tx.execute(
                "UPDATE missions SET status = 'running', updated_at = ?1 WHERE id = ?2 AND status != 'cancelled'",
                params![now, mission_id],
            )?;
            Self::refresh_mission_on(&tx, mission_id)?;
        }
        tx.commit()?;
        Ok(mission.is_some())
    }

    pub(super) fn claim_runnable_delegations(
        &self,
        epoch: &str,
    ) -> Result<Vec<(DelegationRecord, Option<String>, WorkerMandate)>> {
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let candidates = {
            let mut stmt = tx.prepare(&format!(
                "SELECT {DELEGATION_COLUMNS}, m.workspace_path
                 FROM delegations d
                 JOIN missions m ON m.id = d.mission_id
                 WHERE d.status = 'queued'
                   AND m.status NOT IN ('completed', 'failed', 'cancelled')
                   AND NOT EXISTS (
                     SELECT 1 FROM json_each(m.depends_on_json) dep
                     LEFT JOIN missions up ON up.id = dep.value
                     WHERE up.id IS NULL OR up.status != 'completed'
                   )
                 ORDER BY d.created_at ASC, d.rowid ASC"
            ))?;
            let rows = stmt.query_map([], |row| {
                let delegation = read_delegation(row)?;
                let workspace_path: Option<String> = row.get("workspace_path")?;
                let mandate_json: String = row.get("mandate_json")?;
                Ok((delegation, workspace_path, mandate_json))
            })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };

        let mut claimed = Vec::new();
        let now = now_rfc3339();
        for (mut delegation, workspace_path, mandate_json) in candidates {
            let mandate = match write_scope::execution_mandate(&mandate_json) {
                Ok(mandate) => mandate,
                Err(err) => {
                    log::warn!("Not claiming delegation {} with invalid mandate: {err:#}", delegation.delegation_id);
                    continue;
                }
            };
            tx.execute(
                "UPDATE delegations SET status = 'starting', execution_epoch = ?1, updated_at = ?2
                 WHERE delegation_id = ?3 AND status = 'queued'",
                params![epoch, now, delegation.delegation_id],
            )?;
            tx.execute(
                "UPDATE missions SET status = 'running', updated_at = ?1
                 WHERE id = ?2 AND status = 'planned'",
                params![now, delegation.mission_id],
            )?;
            delegation.status = DelegationStatus::Starting;
            delegation.updated_at.clone_from(&now);
            claimed.push((delegation, workspace_path, mandate));
        }
        tx.commit()?;
        Ok(claimed)
    }

    /// Recursively cancels any `planned` downstream missions that depend on a failed or cancelled
    /// upstream mission so queued chained delegations/workers never hang indefinitely.
    pub(super) fn cascade_blocked_downstream_missions(
        &self,
        upstream_mission_id: &str,
        reason: &str,
    ) -> Result<Vec<MissionRecord>> {
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let now = now_rfc3339();
        let report_text = if reason.trim().is_empty() {
            "Upstream mission did not complete; downstream relay cancelled automatically"
                .to_string()
        } else {
            format!(
                "Upstream mission did not complete ({}); downstream relay cancelled automatically",
                reason.trim()
            )
        };

        let mut frontier = vec![upstream_mission_id.to_string()];
        let mut visited = std::collections::HashSet::from([upstream_mission_id.to_string()]);
        let mut cancelled_missions = Vec::new();

        while let Some(blocked_id) = frontier.pop() {
            let dependents: Vec<MissionRecord> = {
                let mut stmt = tx.prepare(&format!(
                    "SELECT {MISSION_COLUMNS}
                     FROM missions m
                     WHERE m.status = 'planned'
                       AND EXISTS (
                         SELECT 1 FROM json_each(m.depends_on_json) dep
                         WHERE dep.value = ?1
                       )"
                ))?;
                let rows = stmt.query_map(params![blocked_id], read_mission)?;
                rows.collect::<rusqlite::Result<Vec<_>>>()?
            };

            for mut downstream in dependents {
                if !visited.insert(downstream.id.clone()) {
                    continue;
                }
                tx.execute(
                    "UPDATE missions SET status = 'cancelled', updated_at = ?1
                     WHERE id = ?2 AND status = 'planned'",
                    params![now, downstream.id],
                )?;
                tx.execute(
                    "UPDATE delegations SET status = 'cancelled', last_report = ?1, updated_at = ?2
                     WHERE mission_id = ?3 AND status = 'queued'",
                    params![report_text, now, downstream.id],
                )?;
                tx.execute(
                    "UPDATE worker_runs SET status = 'stopped', finished_at = ?1, updated_at = ?1
                     WHERE mission_id = ?2 AND status = 'queued' AND superseded_by IS NULL",
                    params![now, downstream.id],
                )?;
                downstream.status = MissionStatus::Cancelled;
                downstream.updated_at.clone_from(&now);
                frontier.push(downstream.id.clone());
                cancelled_missions.push(downstream);
            }
        }

        tx.commit()?;
        Ok(cancelled_missions)
    }

    pub fn append_mission_artifact(
        &self,
        mission_id: &str,
        artifact: MissionArtifact,
    ) -> Result<MissionRecord> {
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut mission = tx
            .query_row(
                &format!("SELECT {MISSION_COLUMNS} FROM missions WHERE id = ?1"),
                params![mission_id],
                read_mission,
            )
            .optional()?
            .ok_or_else(|| anyhow!("Mission not found: {mission_id}"))?;

        let duplicate = mission.artifacts.iter().any(|existing| {
            (artifact.url.is_some() && existing.url == artifact.url)
                || (artifact.path.is_some() && existing.path == artifact.path)
                || (artifact.url.is_none()
                    && artifact.path.is_none()
                    && existing.title == artifact.title
                    && existing.kind == artifact.kind)
        });
        if !duplicate {
            mission.artifacts.push(artifact);
            mission.updated_at = now_rfc3339();
            tx.execute(
                "UPDATE missions SET artifacts_json = ?1, updated_at = ?2 WHERE id = ?3",
                params![
                    serde_json::to_string(&mission.artifacts)?,
                    mission.updated_at,
                    mission_id
                ],
            )?;
        }
        tx.commit()?;
        Ok(mission)
    }

    pub(super) fn claim_runnable_workers(
        &self,
        epoch: &str,
    ) -> Result<Vec<(WorkerRunRecord, Option<String>)>> {
        write_scope::with_claim_transaction(self, |tx, repos| Self::claim_workers_on(tx, epoch, repos))
    }

    fn claim_workers_on(
        tx: rusqlite::Transaction<'_>,
        epoch: &str,
        repos: &write_scope::Repositories,
    ) -> Result<Vec<(WorkerRunRecord, Option<String>)>> {
        let cap: i64 = tx.query_row(
            "SELECT COALESCE((SELECT max_concurrent_write_workers FROM chief_config WHERE id = ?1), ?2)",
            params![DEFAULT_CHIEF_ID, crate::types::DEFAULT_MAX_CONCURRENT_WRITE_WORKERS as i64],
            |row| row.get(0),
        )?;
        let mut reservations = write_scope::Reservations::load(&tx, repos)?;
        let mut available = (cap.max(1) as usize).saturating_sub(reservations.count);
        let candidates = {
            let mut stmt = tx.prepare(&format!(
                "SELECT w.*, m.workspace_path FROM worker_runs w JOIN missions m ON m.id = w.mission_id
                 WHERE {} ORDER BY w.started_at, w.rowid",
                write_scope::READY_TO_CLAIM,
            ))?;
            let rows = stmt.query_map([], |row| {
                // Do not turn a corrupt permissions document into an unrestricted
                // write mandate via the tolerant display/history row reader.
                let raw: String = row.get("mandate_json")?;
                let mandate = match write_scope::execution_mandate(&raw) {
                    Ok(mandate) => mandate,
                    Err(err) => {
                        log::warn!("Not claiming worker {} with invalid mandate: {err}", row.get::<_, String>("id")?);
                        return Ok(None);
                    }
                };
                Ok(Some((read_worker_with_mandate(row, mandate)?, row.get::<_, Option<String>>("workspace_path")?)))
            })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?.into_iter().flatten().collect::<Vec<_>>()
        };
        let mut claimed = Vec::new();
        let now = now_rfc3339();
        for (mut worker, workspace) in candidates {
            if worker.uses_worktree {
                if available == 0 {
                    continue;
                }
                match reservations.try_claim(&worker.id, repos, workspace.as_deref(), &worker.mandate) {
                    Ok(true) => available -= 1,
                    Ok(false) => continue,
                    Err(err) => {
                        log::warn!("Not claiming write worker {}: {err:#}", worker.id);
                        continue;
                    }
                }
            }
            tx.execute(
                "UPDATE worker_runs SET status = 'starting', execution_epoch = ?1, updated_at = ?2 WHERE id = ?3",
                params![epoch, now, worker.id],
            )?;
            tx.execute(
                "UPDATE missions SET status = 'running', updated_at = ?1 WHERE id = ?2 AND status = 'planned'",
                params![now, worker.mission_id],
            )?;
            worker.status = WorkerRunStatus::Starting;
            worker.updated_at.clone_from(&now);
            claimed.push((worker, workspace));
        }
        tx.commit()?;
        Ok(claimed)
    }

    pub(super) fn begin_worker(&self, id: &str, epoch: &str) -> Result<bool> {
        Ok(self.connect()?.execute(
            "UPDATE worker_runs SET status = 'running', runtime_live = 1, updated_at = ?1
             WHERE id = ?2 AND status = 'starting' AND execution_epoch = ?3",
            params![now_rfc3339(), id, epoch],
        )? == 1)
    }

    pub(super) fn record_worker_activity(
        &self,
        id: &str,
        epoch: &str,
        observed_at: chrono::DateTime<chrono::Utc>,
    ) -> Result<Option<ActivityReceipt>> {
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let now = chrono::Utc::now();
        let observed_at = observed_at.min(now);
        let updated_at = observed_at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        // Compare freshness to the write window, but advance only to the
        // observation itself (including the trailing sample of a short burst).
        let cutoff =
            (now - ACTIVITY_WRITE_INTERVAL).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let updated = tx.execute(
            "UPDATE worker_runs SET updated_at = ?1
             WHERE id = ?2 AND execution_epoch = ?3 AND runtime_live = 1
               AND status = 'running' AND superseded_by IS NULL
               AND updated_at < ?1 AND updated_at <= ?4",
            params![updated_at, id, epoch, cutoff],
        )?;
        if updated == 0 {
            return Ok(None);
        }
        let cleared_stall = clear_active_stall(&tx, &format!("stalled:{id}"), &updated_at)?;
        tx.commit()?;
        Ok(Some(ActivityReceipt {
            updated_at,
            cleared_stall,
        }))
    }

    pub(super) fn mark_runtime_finished(&self, id: &str, epoch: &str) -> Result<()> {
        self.connect()?.execute(
            "UPDATE worker_runs SET runtime_live = 0 WHERE id = ?1 AND execution_epoch = ?2 AND runtime_live = 1",
            params![id, epoch],
        )?;
        Ok(())
    }

    pub fn set_permission_wait(&self, id: &str, waiting: bool) -> Result<()> {
        let (from, to) = if waiting {
            ("running", "waiting")
        } else {
            ("waiting", "running")
        };
        self.connect()?.execute(
            "UPDATE worker_runs SET status = ?1, updated_at = ?2 WHERE id = ?3 AND status = ?4 AND runtime_live = 1",
            params![to, now_rfc3339(), id, from],
        )?;
        Ok(())
    }

    pub(super) fn reinforce_mission(&self, worker: &mut WorkerRunRecord) -> Result<()> {
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = tx.execute(
            "UPDATE missions SET kind = 'squad', updated_at = ?1 WHERE id = ?2
             AND status NOT IN ('completed', 'failed', 'cancelled')",
            params![worker.updated_at, worker.mission_id],
        )?;
        if changed != 1 {
            bail!("Mission is no longer open: {}", worker.mission_id);
        }
        if worker.layer > 0 {
            let mut stmt = tx.prepare("SELECT id FROM worker_runs WHERE mission_id = ?1 AND layer = 0 AND superseded_by IS NULL")?;
            worker.depends_on = stmt
                .query_map([&worker.mission_id], |row| row.get(0))?
                .collect::<rusqlite::Result<_>>()?;
        }
        insert_worker_tx(&tx, worker)?;
        Self::refresh_mission_on(&tx, &worker.mission_id)?;
        tx.commit()?;
        Ok(())
    }

    pub fn get_mission(&self, mission_id: &str) -> Result<Option<MissionRecord>> {
        let db = self.connect()?;
        db.query_row(
            &format!("SELECT {MISSION_COLUMNS} FROM missions WHERE id = ?1"),
            params![mission_id],
            read_mission,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn list_missions(&self, include_terminal: bool) -> Result<Vec<MissionRecord>> {
        let db = self.connect()?;
        let mut stmt = db.prepare(&format!(
            "SELECT {MISSION_COLUMNS}
             FROM missions
             WHERE ?1 OR status NOT IN ('completed', 'failed', 'cancelled')
             ORDER BY updated_at DESC"
        ))?;
        let rows = stmt.query_map(params![include_terminal], read_mission)?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(Into::into)
    }

    pub fn get_worker(&self, worker_id: &str) -> Result<Option<WorkerRunRecord>> {
        let db = self.connect()?;
        db.query_row(
            "SELECT id, mission_id, lead_assistant_id, item_id, template_id, role_name, title,
                    engine, layer, status, uses_worktree, worktree_id, worktree_path, branch,
                    claim_key, depends_on_json, retry_round, mandate_json, handoff_json,
                    started_at, updated_at, finished_at, superseded_by
             FROM worker_runs WHERE id = ?1",
            params![worker_id],
            read_worker,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn list_workers(&self, include_terminal: bool) -> Result<Vec<WorkerRunRecord>> {
        let db = self.connect()?;
        let mut stmt = db.prepare(
            "SELECT id, mission_id, lead_assistant_id, item_id, template_id, role_name, title,
                    engine, layer, status, uses_worktree, worktree_id, worktree_path, branch,
                    claim_key, depends_on_json, retry_round, mandate_json, handoff_json,
                    started_at, updated_at, finished_at, superseded_by
             FROM worker_runs
             WHERE ?1 OR status NOT IN ('merged', 'completed', 'failed', 'stopped')
             ORDER BY layer ASC, started_at ASC",
        )?;
        let rows = stmt.query_map(params![include_terminal], read_worker)?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(Into::into)
    }

    pub fn list_workers_for_mission(&self, mission_id: &str) -> Result<Vec<WorkerRunRecord>> {
        let db = self.connect()?;
        let mut stmt = db.prepare(
            "SELECT id, mission_id, lead_assistant_id, item_id, template_id, role_name, title,
                    engine, layer, status, uses_worktree, worktree_id, worktree_path, branch,
                    claim_key, depends_on_json, retry_round, mandate_json, handoff_json,
                    started_at, updated_at, finished_at, superseded_by
             FROM worker_runs WHERE mission_id = ?1
             ORDER BY layer ASC, started_at ASC",
        )?;
        let rows = stmt.query_map(params![mission_id], read_worker)?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(Into::into)
    }

    pub fn attach_worker_worktree(
        &self,
        worker_id: &str,
        worktree_id: &str,
        path: &str,
        branch: Option<&str>,
    ) -> Result<()> {
        let db = self.connect()?;
        let updated = db.execute(
            "UPDATE worker_runs SET worktree_id = ?1, worktree_path = ?2, branch = ?3,
                    updated_at = ?4 WHERE id = ?5 AND uses_worktree = 1
                    AND status IN ('starting', 'running', 'waiting')",
            params![worktree_id, path, branch, now_rfc3339(), worker_id],
        )?;
        if updated != 1 {
            bail!("Cannot attach a worktree to inactive worker {worker_id}");
        }
        Ok(())
    }

    /// Commit the delivery and its approval together. A concurrent or replayed
    /// delivery cannot overwrite the winning delivery or create another approval.
    pub(super) fn settle_active_worker(
        &self,
        worker: &WorkerRunRecord,
        approval: Option<&ApprovalItem>,
    ) -> Result<bool> {
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let active: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM worker_runs WHERE id = ?1
             AND status IN ('starting', 'running', 'waiting'))",
            [&worker.id],
            |row| row.get(0),
        )?;
        if !active {
            return Ok(false);
        }
        tx.execute(
            "UPDATE worker_runs SET status = ?1, handoff_json = ?2, retry_round = ?3,
                    updated_at = ?4, finished_at = ?5 WHERE id = ?6",
            params![
                worker.status.as_str(),
                worker
                    .handoff
                    .as_ref()
                    .map(serde_json::to_string)
                    .transpose()?,
                worker.retry_round,
                worker.updated_at,
                worker.finished_at,
                worker.id
            ],
        )?;
        if let Some(approval) = approval {
            Self::insert_approval_on(&tx, approval)?;
        }
        Self::refresh_mission_on(&tx, &worker.mission_id)?;
        tx.commit()?;
        Ok(true)
    }

    pub(super) fn refresh_mission(&self, mission_id: &str) -> Result<()> {
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        Self::refresh_mission_on(&tx, mission_id)?;
        tx.commit()?;
        Ok(())
    }

    fn refresh_mission_on(db: &Connection, mission_id: &str) -> Result<()> {
        let mut stmt = db
            .prepare("SELECT id, status, depends_on_json FROM worker_runs WHERE mission_id = ?1 AND superseded_by IS NULL")?;
        let mut workers = stmt
            .query_map([mission_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    WorkerRunStatus::parse(&row.get::<_, String>(1)?),
                    row.get::<_, String>(2)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let delegation: Option<String> = db
            .query_row(
                "SELECT status FROM delegations WHERE mission_id = ?1",
                [mission_id],
                |row| row.get(0),
            )
            .optional()?;
        let delegation = delegation.as_deref();
        if workers.is_empty() {
            // Reconcile delegation-only or orphan running missions when no workers exist.
            let next_status = match delegation {
                Some("completed") => Some(MissionStatus::Completed),
                Some("failed") => Some(MissionStatus::Failed),
                Some("cancelled") => Some(MissionStatus::Cancelled),
                Some("interrupted") => Some(MissionStatus::Interrupted),
                Some("queued") => Some(MissionStatus::Planned),
                Some("starting" | "running" | "waiting") => Some(MissionStatus::Running),
                _ => None,
            };
            if let Some(status) = next_status {
                let now = now_rfc3339();
                db.execute(
                    "UPDATE missions SET status = ?1, updated_at = ?2 WHERE id = ?3 AND status != 'cancelled' AND status != ?1",
                    params![status.as_str(), now, mission_id],
                )?;
            }
            return Ok(());
        }
        let now = now_rfc3339();
        let reviewing = {
            let mut stmt = db.prepare(
                "SELECT worker_id FROM approval_queue WHERE mission_id = ?1
                AND status IN ('pending', 'applying', 'needs_review') AND worker_id IS NOT NULL",
            )?;
            let rows = stmt.query_map([mission_id], |row| row.get::<_, String>(0))?;
            rows.collect::<rusqlite::Result<HashSet<_>>>()?
        };
        let mut blocked: HashSet<String> = workers
            .iter()
            .filter(|(id, status, _)| {
                matches!(status, WorkerRunStatus::Failed | WorkerRunStatus::Stopped)
                    && !reviewing.contains(id)
            })
            .map(|(id, _, _)| id.clone())
            .collect();
        loop {
            let before = blocked.len();
            for (id, status, deps) in &mut workers {
                if *status == WorkerRunStatus::Queued
                    && serde_json::from_str::<Vec<String>>(deps)?
                        .iter()
                        .any(|dep| blocked.contains(dep))
                {
                    let reason = WorkerHandoff {
                        worker_id: id.clone(),
                        mission_id: mission_id.to_owned(),
                        outcome: Some(crate::types::HandoffOutcome::Rejected),
                        summary: "Worker did not start because a prerequisite did not succeed"
                            .into(),
                        ..Default::default()
                    };
                    db.execute(
                        "UPDATE worker_runs SET status = 'stopped', handoff_json = ?1,
                                finished_at = ?2, updated_at = ?2 WHERE id = ?3",
                        params![serde_json::to_string(&reason)?, now, id.as_str()],
                    )?;
                    *status = WorkerRunStatus::Stopped;
                    blocked.insert(id.clone());
                }
            }
            if blocked.len() == before {
                break;
            }
        }
        let has_incomplete_upstream: bool = db
            .query_row(
                "SELECT EXISTS(
                    SELECT 1 FROM json_each((SELECT depends_on_json FROM missions WHERE id = ?1)) dep
                    LEFT JOIN missions up ON up.id = dep.value
                    WHERE up.id IS NULL OR up.status != 'completed'
                 )",
                params![mission_id],
                |row| row.get(0),
            )
            .unwrap_or(false);
        let has = |target| workers.iter().any(|(_, status, _)| *status == target);
        let status = if matches!(delegation, Some("starting" | "running" | "waiting"))
            || workers
                .iter()
                .any(|(_, status, _)| status.is_active_execution())
        {
            MissionStatus::Running
        } else if delegation == Some("queued") {
            MissionStatus::Planned
        } else if delegation == Some("interrupted") || has(WorkerRunStatus::Interrupted) {
            MissionStatus::Interrupted
        } else if !reviewing.is_empty() {
            MissionStatus::NeedsApproval
        } else if has(WorkerRunStatus::Queued) {
            if has_incomplete_upstream {
                MissionStatus::Planned
            } else {
                MissionStatus::Running
            }
        } else if delegation == Some("failed") || has(WorkerRunStatus::Failed) {
            MissionStatus::Failed
        } else if has(WorkerRunStatus::ReadyForApproval) {
            MissionStatus::NeedsApproval
        } else if has(WorkerRunStatus::Stopped) {
            MissionStatus::Cancelled
        } else {
            MissionStatus::Completed
        };
        db.execute(
            "UPDATE missions SET status = ?1, updated_at = ?2 WHERE id = ?3 AND status != 'cancelled'",
            params![status.as_str(), now, mission_id],
        )?;
        Ok(())
    }

    pub fn count_active_write_workers(&self) -> Result<usize> {
        let db = self.connect()?;
        Self::count_active_writes_on(&db)
    }

    fn count_active_writes_on(db: &Connection) -> Result<usize> {
        let count: i64 = db.query_row(
            &format!("SELECT COUNT(*) FROM worker_runs w WHERE w.uses_worktree = 1 AND {}", write_scope::ACTIVE_LEASE),
            [],
            |row| row.get(0),
        )?;
        Ok(count.max(0) as usize)
    }

    pub fn global_pool_stats(&self) -> Result<GlobalPoolStats> {
        let cfg = self.get_chief_config()?;
        let workers = self.list_workers(false)?;
        let mut active_write_workers = 0;
        let mut active_readonly_workers = 0;
        let mut interrupted_workers = 0;
        let mut leads = HashSet::new();

        for w in &workers {
            if w.status.is_active_execution() {
                if w.uses_worktree {
                    active_write_workers += 1;
                } else {
                    active_readonly_workers += 1;
                }
                leads.insert(w.lead_assistant_id.clone());
            } else if w.status == WorkerRunStatus::Interrupted {
                interrupted_workers += 1;
                leads.insert(w.lead_assistant_id.clone());
            } else if w.status == WorkerRunStatus::ReadyForApproval {
                leads.insert(w.lead_assistant_id.clone());
            }
        }

        let pending_approvals = self.list_approvals(Some(ApprovalStatus::Pending))?.len();
        let active_alerts = self.list_alerts(Some(ProactiveAlertStatus::Active))?.len();

        Ok(GlobalPoolStats {
            active_write_workers,
            max_concurrent_write_workers: cfg.max_concurrent_write_workers,
            active_readonly_workers,
            active_lead_assistants: leads.len(),
            interrupted_workers,
            pending_approvals,
            active_alerts,
        })
    }

    // -----------------------------------------------------------------------
    // Unified Approval Queue
    // -----------------------------------------------------------------------

    pub(super) fn claim_approval(&self, id: &str, epoch: &str) -> Result<bool> {
        Ok(self.connect()?.execute(
            "UPDATE approval_queue SET status = 'applying', operation_epoch = ?2
             WHERE id = ?1 AND status = 'pending'
               AND NOT EXISTS (SELECT 1 FROM worker_runs w WHERE w.id = worker_id AND w.runtime_live = 1)",
            params![id, epoch],
        )? == 1)
    }

    pub(super) fn checkpoint_merge(&self, id: &str, epoch: &str, oid: Option<&str>) -> Result<()> {
        let oid = oid
            .filter(|oid| !oid.is_empty())
            .ok_or_else(|| anyhow::anyhow!("Merge did not report a result OID"))?;
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = tx.execute(
            "UPDATE approval_queue SET git_result = ?1, claim_cleanup = 'Not confirmed'
             WHERE id = ?2 AND status = 'applying' AND operation_epoch = ?3",
            params![oid, id, epoch],
        )?;
        if changed != 1 {
            bail!("Approval is no longer applying: {id}");
        }
        tx.execute("UPDATE worker_runs SET status = 'merged', updated_at = ?1, finished_at = ?1
            WHERE id = (SELECT worker_id FROM approval_queue WHERE id = ?2) AND status = 'ready_for_approval'",
            params![now_rfc3339(), id])?;
        tx.commit()?;
        Ok(())
    }

    pub(super) fn finish_approval(
        &self,
        item: &ApprovalItem,
        worker_status: Option<WorkerRunStatus>,
        retry: Option<&WorkerRunRecord>,
        escalation: Option<&ApprovalItem>,
    ) -> Result<()> {
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let now = now_rfc3339();
        let changed = tx.execute(
            "UPDATE approval_queue SET status = ?1, decision_note = ?2, resolved_at = ?3,
             git_result = ?4, claim_cleanup = ?5, operation_epoch = NULL WHERE id = ?6 AND status = 'applying'",
            params![item.status.as_str(), item.decision_note, (item.status != ApprovalStatus::Pending).then_some(&now), item.git_result, item.claim_cleanup, item.id],
        )?;
        if changed != 1 {
            bail!("Approval is no longer applying: {}", item.id);
        }
        if let (Some(worker_id), Some(status)) = (&item.worker_id, worker_status) {
            tx.execute("UPDATE worker_runs SET status = ?1, updated_at = ?2, finished_at = ?2 WHERE id = ?3 AND superseded_by IS NULL",
                params![status.as_str(), now, worker_id])?;
            if let Some(retry) = retry {
                Self::replace_attempt(&tx, worker_id, retry)?;
                tx.execute(
                    "UPDATE missions SET retry_count = MAX(retry_count, ?1) WHERE id = ?2",
                    params![retry.retry_round, retry.mission_id],
                )?;
            }
        }
        if let Some(escalation) = escalation {
            Self::insert_approval_on(&tx, escalation)?;
        }
        Self::refresh_mission_on(&tx, &item.mission_id)?;
        tx.commit()?;
        Ok(())
    }

    fn replace_attempt(
        tx: &rusqlite::Transaction<'_>,
        old_id: &str,
        retry: &WorkerRunRecord,
    ) -> Result<()> {
        insert_worker_tx(tx, retry)?;
        tx.execute("UPDATE worker_runs SET status = 'stopped', superseded_by = ?1, updated_at = ?2, finished_at = ?2 WHERE id = ?3",
            params![retry.id, retry.updated_at, old_id])?;
        tx.execute(
            "UPDATE worker_runs AS w SET depends_on_json = (
                 SELECT json_group_array(CASE WHEN d.value = ?1 THEN ?2 ELSE d.value END) FROM json_each(w.depends_on_json) d
             ) WHERE w.mission_id = ?3 AND w.status = 'queued'
               AND EXISTS (SELECT 1 FROM json_each(w.depends_on_json) WHERE value = ?1)",
            params![old_id, retry.id, retry.mission_id],
        )?;
        Ok(())
    }

    pub(super) fn resume_attempt(&self, old_id: &str, retry: &WorkerRunRecord) -> Result<()> {
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let allowed: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM worker_runs w JOIN missions m ON m.id = w.mission_id
             WHERE w.id = ?1 AND w.superseded_by IS NULL AND m.status != 'cancelled'
               AND (w.status = 'interrupted' OR (w.status IN ('failed', 'stopped') AND EXISTS (
                   SELECT 1 FROM approval_queue a WHERE a.worker_id = w.id AND a.kind = 'escalation' AND a.status = 'pending'
               ))))",
            [old_id], |r| r.get(0),
        )?;
        if !allowed {
            bail!("Worker {old_id} no longer has a resumable attempt");
        }
        tx.execute("UPDATE approval_queue SET status = 'superseded', resolved_at = ?1 WHERE worker_id = ?2 AND status = 'pending'",
            params![retry.updated_at, old_id])?;
        Self::replace_attempt(&tx, old_id, retry)?;
        Self::refresh_mission_on(&tx, &retry.mission_id)?;
        tx.commit()?;
        Ok(())
    }

    pub(super) fn reconcile_startup(&self, epoch: &str) -> Result<(Vec<WorkerRunRecord>, usize)> {
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let now = now_rfc3339();
        let interrupted = {
            let mut stmt = tx.prepare("UPDATE worker_runs SET status = 'interrupted', updated_at = ?1
                WHERE status IN ('starting', 'running', 'waiting') AND execution_epoch IS NOT ?2 RETURNING *")?;
            let rows = stmt.query_map(params![now, epoch], read_worker)?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        tx.execute("UPDATE worker_runs SET runtime_live = 0 WHERE runtime_live = 1 AND execution_epoch IS NOT ?1", [epoch])?;
        let reviewed = {
            let mut stmt = tx.prepare("UPDATE approval_queue SET status = 'needs_review', resolved_at = ?1,
                decision_note = 'Host exited during approval. Inspect the recorded target ref, worktree, and claim before taking further action.', operation_epoch = NULL
                WHERE status = 'applying' AND operation_epoch IS NOT ?2 RETURNING mission_id")?;
            let rows = stmt.query_map(params![now, epoch], |r| r.get::<_, String>(0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        let delegations = {
            let mut stmt = tx.prepare("UPDATE delegations SET status = 'interrupted', updated_at = ?1,
                last_report = 'Host exited before the receiving turn settled'
                WHERE status IN ('starting', 'running', 'waiting') AND execution_epoch != ?2 RETURNING mission_id")?;
            let rows = stmt.query_map(params![now, epoch], |row| row.get::<_, String>(0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        for mission in &delegations {
            tx.execute("UPDATE missions SET status = 'interrupted', updated_at = ?1 WHERE id = ?2 AND status != 'cancelled'",
                params![now, mission])?;
        }
        // Also sweep any stale non-terminal missions left behind by earlier runs
        // (e.g. a mission still marked `running` whose workers/delegations already terminated).
        let stale_missions: Vec<String> = {
            let mut stmt = tx
                .prepare("SELECT id FROM missions WHERE status IN ('running', 'needs_approval')")?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        let missions: HashSet<_> = interrupted
            .iter()
            .map(|w| w.mission_id.as_str())
            .chain(reviewed.iter().map(String::as_str))
            .chain(delegations.iter().map(String::as_str))
            .chain(stale_missions.iter().map(String::as_str))
            .collect();
        for mission in missions {
            Self::refresh_mission_on(&tx, mission)?;
        }
        tx.commit()?;
        Ok((interrupted, reviewed.len()))
    }

    pub(super) fn cancel(&self, mission_id: &str, worker_id: Option<&str>) -> Result<Vec<String>> {
        self.cancel_with_reason(mission_id, worker_id, None)
    }

    pub(super) fn cancel_with_reason(
        &self,
        mission_id: &str,
        worker_id: Option<&str>,
        reason: Option<&str>,
    ) -> Result<Vec<String>> {
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let busy: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM approval_queue WHERE mission_id = ?1
            AND (?2 IS NULL OR worker_id = ?2) AND status IN ('applying', 'needs_review'))",
            params![mission_id, worker_id],
            |row| row.get(0),
        )?;
        if busy {
            bail!("Cannot cancel while an approval is applying or needs manual review");
        }
        if !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM missions WHERE id = ?1)",
            [mission_id],
            |r| r.get::<_, bool>(0),
        )? {
            bail!("Mission not found: {mission_id}");
        }
        let now = now_rfc3339();
        let report_note = reason
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Mission cancelled");
        if worker_id.is_none() {
            tx.execute("UPDATE missions SET status = 'cancelled', updated_at = ?1 WHERE id = ?2 AND status NOT IN ('completed', 'failed', 'cancelled')", params![now, mission_id])?;
        }
        tx.execute(
            "UPDATE approval_queue SET status = 'superseded', decision_note = ?1, resolved_at = ?2
            WHERE mission_id = ?3 AND (?4 IS NULL OR worker_id = ?4) AND status = 'pending'",
            params![
                reason
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Cancelled"),
                now,
                mission_id,
                worker_id
            ],
        )?;
        let mut ids = {
            let mut stmt = tx.prepare("UPDATE worker_runs SET status = 'stopped', finished_at = ?1, updated_at = ?1
                WHERE mission_id = ?2 AND (?3 IS NULL OR id = ?3) AND superseded_by IS NULL
                  AND (status NOT IN ('merged', 'completed', 'failed', 'stopped') OR runtime_live = 1) RETURNING id")?;
            let rows = stmt.query_map(params![now, mission_id, worker_id], |r| r.get(0))?;
            rows.collect::<rusqlite::Result<Vec<String>>>()?
        };
        if worker_id.is_none() {
            let mut stmt = tx.prepare("UPDATE delegations SET status = 'cancelled', updated_at = ?1, last_report = ?2
                WHERE mission_id = ?3 AND status IN ('queued', 'starting', 'running', 'waiting', 'interrupted') RETURNING delegation_id")?;
            let rows = stmt.query_map(params![now, report_note, mission_id], |row| {
                row.get::<_, String>(0)
            })?;
            ids.extend(rows.collect::<rusqlite::Result<Vec<_>>>()?);
        }
        Self::refresh_mission_on(&tx, mission_id)?;
        tx.commit()?;
        Ok(ids)
    }

    fn insert_approval_on(db: &Connection, item: &ApprovalItem) -> Result<()> {
        let options_json = serde_json::to_string(&item.options)?;
        db.execute(
            "INSERT INTO approval_queue (
                id, item_id, mission_id, worker_id, lead_assistant_id, kind, title, summary,
                diff_stats, branch, worktree_path, options_json, status, decision_note,
                created_at, resolved_at, review_snapshot_json
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)",
            params![
                item.id,
                item.item_id,
                item.mission_id,
                item.worker_id,
                item.lead_assistant_id,
                item.kind.as_str(),
                item.title,
                item.summary,
                item.diff_stats,
                item.branch,
                item.worktree_path,
                options_json,
                item.status.as_str(),
                item.decision_note,
                item.created_at,
                item.resolved_at,
                item.merge_review
                    .as_ref()
                    .map(serde_json::to_string)
                    .transpose()?,
            ],
        )?;
        Ok(())
    }

    pub fn get_approval(&self, approval_id: &str) -> Result<Option<ApprovalItem>> {
        let db = self.connect()?;
        db.query_row(
            "SELECT id, item_id, mission_id, worker_id, lead_assistant_id, kind, title, summary,
                    diff_stats, branch, worktree_path, options_json, status, decision_note,
                    created_at, resolved_at, review_snapshot_json, git_result, claim_cleanup
             FROM approval_queue WHERE id = ?1",
            params![approval_id],
            read_approval,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn list_approvals(&self, status: Option<ApprovalStatus>) -> Result<Vec<ApprovalItem>> {
        let db = self.connect()?;
        Self::list_approvals_on(&db, status)
    }

    fn list_approvals_on(
        db: &Connection,
        status: Option<ApprovalStatus>,
    ) -> Result<Vec<ApprovalItem>> {
        if let Some(status) = status {
            let mut stmt = db.prepare(
                "SELECT id, item_id, mission_id, worker_id, lead_assistant_id, kind, title, summary,
                        diff_stats, branch, worktree_path, options_json, status, decision_note,
                        created_at, resolved_at, review_snapshot_json, git_result, claim_cleanup
                 FROM approval_queue WHERE status = ?1 ORDER BY created_at ASC",
            )?;
            let rows = stmt.query_map(params![status.as_str()], read_approval)?;
            rows.collect::<std::result::Result<Vec<_>, _>>()
                .map_err(Into::into)
        } else {
            let mut stmt = db.prepare(
                "SELECT id, item_id, mission_id, worker_id, lead_assistant_id, kind, title, summary,
                        diff_stats, branch, worktree_path, options_json, status, decision_note,
                        created_at, resolved_at, review_snapshot_json, git_result, claim_cleanup
                 FROM approval_queue ORDER BY created_at DESC LIMIT 100",
            )?;
            let rows = stmt.query_map([], read_approval)?;
            rows.collect::<std::result::Result<Vec<_>, _>>()
                .map_err(Into::into)
        }
    }

    // -----------------------------------------------------------------------
    // Proactive Chief Alerts (with dedup_key + cooldown)
    // -----------------------------------------------------------------------

    /// Upserts a proactive alert respecting `dedup_key` and `cooldown_until`.
    /// Returns `Some(alert)` when a new or newly-reopened alert was surfaced,
    /// or `None` when suppressed by an active cooldown window.
    pub fn upsert_proactive_alert(&self, alert: &ProactiveAlert) -> Result<Option<ProactiveAlert>> {
        self.upsert_alert_if_current(alert, None)
    }

    pub(super) fn upsert_alert_if_current(
        &self,
        alert: &ProactiveAlert,
        stalled: Option<StallSnapshot<'_>>,
    ) -> Result<Option<ProactiveAlert>> {
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        // The snapshot may predate a heartbeat or completion.
        if let Some(snapshot) = stalled {
            let (sql, id, updated_at) = match snapshot {
                StallSnapshot::Worker(w) => (
                    "SELECT EXISTS(SELECT 1 FROM worker_runs WHERE id = ?1
                     AND updated_at = ?2 AND status = 'running')",
                    &w.id,
                    &w.updated_at,
                ),
                StallSnapshot::Delegation(d) => (
                    "SELECT EXISTS(SELECT 1 FROM delegations WHERE delegation_id = ?1
                     AND updated_at = ?2 AND status IN ('starting', 'running'))",
                    &d.delegation_id,
                    &d.updated_at,
                ),
            };
            let unchanged: bool = tx.query_row(sql, params![id, updated_at], |row| row.get(0))?;
            if !unchanged {
                return Ok(None);
            }
        }
        let existing: Option<(String, String)> = tx
            .query_row(
                "SELECT status, cooldown_until FROM proactive_alerts WHERE dedup_key = ?1",
                params![alert.dedup_key],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;

        if let Some((status_raw, cooldown_until)) = existing {
            let status = ProactiveAlertStatus::parse(&status_raw);
            if status == ProactiveAlertStatus::Active
                || (cooldown_until > alert.created_at && status != ProactiveAlertStatus::Applied)
            {
                tx.commit()?;
                return Ok(None);
            }
        }

        let related_assistants = serde_json::to_string(&alert.related_assistant_ids)?;
        let related_items = serde_json::to_string(&alert.related_item_ids)?;
        let draft_json = alert
            .draft_action
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;

        let id: String = tx.query_row(
            "INSERT INTO proactive_alerts (
                id, kind, dedup_key, severity, title, summary,
                related_assistant_ids_json, related_item_ids_json,
                requires_user_approval, draft_action_json, status, created_at, cooldown_until
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(dedup_key) DO UPDATE SET
                severity = excluded.severity,
                title = excluded.title,
                summary = excluded.summary,
                related_assistant_ids_json = excluded.related_assistant_ids_json,
                related_item_ids_json = excluded.related_item_ids_json,
                requires_user_approval = excluded.requires_user_approval,
                draft_action_json = excluded.draft_action_json,
                status = excluded.status,
                created_at = excluded.created_at,
                cooldown_until = excluded.cooldown_until
             RETURNING id",
            params![
                alert.id,
                alert.kind.as_str(),
                alert.dedup_key,
                alert.severity,
                alert.title,
                alert.summary,
                related_assistants,
                related_items,
                i64::from(alert.requires_user_approval),
                draft_json,
                alert.status.as_str(),
                alert.created_at,
                alert.cooldown_until,
            ],
            |row| row.get(0),
        )?;
        tx.commit()?;
        let mut surfaced = alert.clone();
        surfaced.id = id;
        Ok(Some(surfaced))
    }

    pub fn get_alert(&self, alert_id: &str) -> Result<Option<ProactiveAlert>> {
        let db = self.connect()?;
        db.query_row(
            "SELECT id, kind, dedup_key, severity, title, summary,
                    related_assistant_ids_json, related_item_ids_json,
                    requires_user_approval, draft_action_json, status, created_at, cooldown_until
             FROM proactive_alerts WHERE id = ?1",
            params![alert_id],
            read_alert,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn list_alerts(&self, status: Option<ProactiveAlertStatus>) -> Result<Vec<ProactiveAlert>> {
        let db = self.connect()?;
        Self::list_alerts_on(&db, status)
    }

    fn list_alerts_on(
        db: &Connection,
        status: Option<ProactiveAlertStatus>,
    ) -> Result<Vec<ProactiveAlert>> {
        if let Some(status) = status {
            let mut stmt = db.prepare(
                "SELECT id, kind, dedup_key, severity, title, summary,
                        related_assistant_ids_json, related_item_ids_json,
                        requires_user_approval, draft_action_json, status, created_at, cooldown_until
                 FROM proactive_alerts WHERE status = ?1 ORDER BY created_at DESC",
            )?;
            let rows = stmt.query_map(params![status.as_str()], read_alert)?;
            rows.collect::<std::result::Result<Vec<_>, _>>()
                .map_err(Into::into)
        } else {
            let mut stmt = db.prepare(
                "SELECT id, kind, dedup_key, severity, title, summary,
                        related_assistant_ids_json, related_item_ids_json,
                        requires_user_approval, draft_action_json, status, created_at, cooldown_until
                 FROM proactive_alerts ORDER BY created_at DESC LIMIT 100",
            )?;
            let rows = stmt.query_map([], read_alert)?;
            rows.collect::<std::result::Result<Vec<_>, _>>()
                .map_err(Into::into)
        }
    }

    pub fn set_alert_status(
        &self,
        alert_id: &str,
        status: ProactiveAlertStatus,
        cooldown_until: Option<&str>,
    ) -> Result<bool> {
        let db = self.connect()?;
        let affected = if let Some(until) = cooldown_until {
            db.execute(
                "UPDATE proactive_alerts SET status = ?1, cooldown_until = ?2 WHERE id = ?3",
                params![status.as_str(), until, alert_id],
            )?
        } else {
            db.execute(
                "UPDATE proactive_alerts SET status = ?1 WHERE id = ?2",
                params![status.as_str(), alert_id],
            )?
        };
        Ok(affected > 0)
    }

    // -----------------------------------------------------------------------
    // Chief Living Table #1: Global Timeline + FTS5 + Optional Vector Sidecar
    // -----------------------------------------------------------------------

    pub(super) fn insert_timeline_entry(&self, entry: &GlobalTimelineEntry) -> Result<()> {
        let db = self.connect()?;
        Self::insert_timeline_on(&db, entry, None)
    }

    fn insert_timeline_on(
        db: &Connection,
        entry: &GlobalTimelineEntry,
        session: Option<&str>,
    ) -> Result<()> {
        let tags_json = serde_json::to_string(&entry.tags)?;
        let tags_text = entry.tags.join(" ");
        let hash = timeline_content_hash(entry);

        db.execute(
            "INSERT INTO global_timeline (
                id, assistant_id, track, category, title, summary,
                tags_json, tags_text, item_id, status, superseded_by,
                content_hash, created_at, updated_at, source_session_id
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
            params![
                entry.id,
                entry.assistant_id,
                entry.track.as_str(),
                entry.category.as_str(),
                entry.title,
                entry.summary,
                tags_json,
                tags_text,
                entry.item_id,
                entry.status.as_str(),
                entry.superseded_by,
                hash,
                entry.created_at,
                entry.updated_at,
                session,
            ],
        )?;

        Ok(())
    }

    pub fn list_timeline(
        &self,
        include_superseded: bool,
        limit: usize,
    ) -> Result<Vec<GlobalTimelineEntry>> {
        let db = self.connect()?;
        let limit = limit.clamp(1, 200) as i64;
        let mut stmt = db.prepare(
            "SELECT id, assistant_id, track, category, title, summary, tags_json,
                    item_id, status, superseded_by, created_at, updated_at
             FROM global_timeline
             WHERE ?1 OR status = 'active'
             ORDER BY created_at DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![include_superseded, limit], read_timeline)?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(Into::into)
    }

    pub fn keyword_search_timeline(
        &self,
        query: &str,
        include_superseded: bool,
        limit: usize,
    ) -> Result<Vec<(GlobalTimelineEntry, f32)>> {
        let trimmed = query.trim();
        let limit = limit.clamp(1, 100) as i64;
        if trimmed.is_empty() {
            return Ok(self
                .list_timeline(include_superseded, limit as usize)?
                .into_iter()
                .map(|e| (e, 1.0))
                .collect());
        }

        // Try FTS5 trigram match first when query has >= 3 chars; fall back to LIKE
        // for short CJK queries (e.g. 2-char Chinese words) or builds without FTS5.
        if trimmed.chars().count() >= 3 {
            let db = self.connect()?;
            let escaped = format!("\"{}\"", trimmed.replace('"', "\"\""));
            let sql = "SELECT g.id, g.assistant_id, g.track, g.category, g.title, g.summary,
                              g.tags_json, g.item_id, g.status, g.superseded_by, g.created_at,
                              g.updated_at, bm25(global_timeline_fts, 8.0, 4.0, 3.0) AS rank
                       FROM global_timeline_fts f
                       JOIN global_timeline g ON g.rowid = f.rowid
                       WHERE global_timeline_fts MATCH ?1
                         AND (?2 OR g.status = 'active')
                       ORDER BY rank ASC, g.created_at DESC
                       LIMIT ?3";
            let fts_hits = match db.prepare(sql) {
                Ok(mut stmt) => match stmt.query_map(
                    params![escaped, include_superseded, limit],
                    |row| {
                        let entry = read_timeline(row)?;
                        let bm25: f64 = row.get(12)?;
                        let score = (1.0 / (1.0 + bm25.abs())) as f32;
                        Ok((entry, score))
                    },
                ) {
                    Ok(mapped) => mapped.filter_map(|r| r.ok()).collect::<Vec<_>>(),
                    Err(_) => Vec::new(),
                },
                Err(_) => Vec::new(),
            };
            if !fts_hits.is_empty() {
                return Ok(fts_hits);
            }
        }

        // Fallback tokenized LIKE search (works cleanly for 1-2 char CJK terms too)
        let terms: Vec<String> = trimmed
            .split_whitespace()
            .map(|t| t.to_ascii_lowercase())
            .filter(|t| !t.is_empty())
            .collect();
        let candidates = self.list_timeline(include_superseded, 200)?;
        let mut scored = Vec::new();
        for entry in candidates {
            let hay_title = entry.title.to_ascii_lowercase();
            let hay_body = format!(
                "{} {} {}",
                entry.summary.to_ascii_lowercase(),
                entry.tags.join(" ").to_ascii_lowercase(),
                entry.assistant_id.to_ascii_lowercase()
            );
            let mut score = 0.0f32;
            for term in &terms {
                if hay_title.contains(term) {
                    score += 2.0;
                } else if hay_body.contains(term) {
                    score += 1.0;
                }
            }
            if score > 0.0 {
                scored.push((entry, score / (terms.len().max(1) as f32 * 2.0)));
            }
        }
        scored.sort_by(|a, b| b.1.total_cmp(&a.1));
        scored.truncate(limit as usize);
        Ok(scored)
    }

    pub fn entries_needing_vectors(
        &self,
        model_fingerprint: &str,
        limit: usize,
    ) -> Result<Vec<(GlobalTimelineEntry, String)>> {
        let db = self.connect()?;
        let mut stmt = db.prepare(
            "SELECT g.id, g.assistant_id, g.track, g.category, g.title, g.summary, g.tags_json,
                    g.item_id, g.status, g.superseded_by, g.created_at, g.updated_at, g.content_hash
             FROM global_timeline g
             LEFT JOIN global_timeline_vectors v
               ON v.entry_id = g.id AND v.model_fingerprint = ?1
             WHERE g.status = 'active'
               AND (v.entry_id IS NULL OR v.content_hash != g.content_hash)
             ORDER BY g.created_at DESC
             LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![model_fingerprint, limit as i64], |row| {
            Ok((read_timeline(row)?, row.get::<_, String>(12)?))
        })?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(Into::into)
    }

    pub fn store_timeline_vectors(
        &self,
        model_fingerprint: &str,
        rows: &[(String, String, Vec<f32>)],
    ) -> Result<()> {
        if rows.is_empty() {
            return Ok(());
        }
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let now = now_rfc3339();
        for (entry_id, content_hash, vector) in rows {
            let bytes = encode_f32_le(vector);
            tx.execute(
                "INSERT INTO global_timeline_vectors (
                    entry_id, model_fingerprint, content_hash, dimensions, vector, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(entry_id, model_fingerprint) DO UPDATE SET
                    content_hash = excluded.content_hash,
                    dimensions = excluded.dimensions,
                    vector = excluded.vector,
                    updated_at = excluded.updated_at",
                params![
                    entry_id,
                    model_fingerprint,
                    content_hash,
                    vector.len() as i64,
                    bytes,
                    now
                ],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn load_active_vectors(
        &self,
        model_fingerprint: &str,
    ) -> Result<HashMap<String, StoredTimelineVector>> {
        let db = self.connect()?;
        let mut stmt = db.prepare(
            "SELECT v.entry_id, v.content_hash, v.vector
             FROM global_timeline_vectors v
             JOIN global_timeline g ON g.id = v.entry_id
             WHERE v.model_fingerprint = ?1 AND g.status = 'active'",
        )?;
        let rows = stmt.query_map(params![model_fingerprint], |row| {
            let entry_id: String = row.get(0)?;
            let content_hash: String = row.get(1)?;
            let bytes: Vec<u8> = row.get(2)?;
            Ok(StoredTimelineVector {
                entry_id,
                content_hash,
                vector: decode_f32_le(&bytes),
            })
        })?;
        let mut map = HashMap::new();
        for row in rows {
            let item = row?;
            map.insert(item.entry_id.clone(), item);
        }
        Ok(map)
    }

    pub fn clear_timeline_vectors(&self) -> Result<()> {
        let db = self.connect()?;
        db.execute("DELETE FROM global_timeline_vectors", [])?;
        Ok(())
    }

    pub fn list_timeline_for_assistant(
        &self,
        assistant_id: &str,
        limit: usize,
    ) -> Result<Vec<GlobalTimelineEntry>> {
        let db = self.connect()?;
        let mut stmt = db.prepare(
            "SELECT id, assistant_id, track, category, title, summary, tags_json,
                    item_id, status, superseded_by, created_at, updated_at
             FROM global_timeline
             WHERE assistant_id = ?1 AND status = 'active'
             ORDER BY created_at DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![assistant_id, limit as i64], read_timeline)?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(Into::into)
    }

    // -----------------------------------------------------------------------
    // Chief Living Table #2: Assistant Capability Profile Cards
    // -----------------------------------------------------------------------

    pub fn get_assistant_profile(
        &self,
        assistant_id: &str,
    ) -> Result<Option<AssistantProfileCard>> {
        let db = self.connect()?;
        Self::assistant_profile_on(&db, assistant_id)
    }

    fn assistant_profile_on(
        db: &Connection,
        assistant_id: &str,
    ) -> Result<Option<AssistantProfileCard>> {
        db.query_row(
            "SELECT assistant_id, display_name, engine, specialties_json,
                    preferred_worker_engines_json, total_completed, total_failed,
                    total_rejected, recent_pitfalls_json, notes, updated_at,
                    model_id, persona_summary, active_focus_json, last_active_at
             FROM assistant_profiles WHERE assistant_id = ?1",
            params![assistant_id],
            read_profile,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn list_assistant_profiles(&self) -> Result<Vec<AssistantProfileCard>> {
        let db = self.connect()?;
        let mut stmt = db.prepare(
            "SELECT assistant_id, display_name, engine, specialties_json,
                    preferred_worker_engines_json, total_completed, total_failed,
                    total_rejected, recent_pitfalls_json, notes, updated_at,
                    model_id, persona_summary, active_focus_json, last_active_at
             FROM assistant_profiles ORDER BY assistant_id ASC",
        )?;
        let rows = stmt.query_map([], read_profile)?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(Into::into)
    }

    /// Explicit full-card replacement for callers that own a snapshot. Live
    /// profile writers use `edit_assistant_profile`, never a detached snapshot.
    pub fn upsert_assistant_profile(&self, profile: &AssistantProfileCard) -> Result<()> {
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        Self::upsert_profile_metadata(&tx, profile)?;
        tx.execute(
            "UPDATE assistant_profiles SET total_completed=?2, total_failed=?3, total_rejected=?4
             WHERE assistant_id=?1",
            params![profile.assistant_id, profile.total_completed, profile.total_failed, profile.total_rejected],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Merge against the latest committed card, including for writers using a
    /// different connection. The edit receives `is_new` and returns whether to
    /// persist the change; it must not do I/O or re-enter the store.
    pub(super) fn edit_assistant_profile(
        &self,
        assistant_id: &str,
        outcome: Option<crate::types::HandoffOutcome>,
        edit: impl FnOnce(&mut AssistantProfileCard, bool) -> bool,
    ) -> Result<(AssistantProfileCard, bool)> {
        use crate::types::HandoffOutcome;

        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing = Self::assistant_profile_on(&tx, assistant_id)?;
        let is_new = existing.is_none();
        let mut card = existing.unwrap_or_else(|| AssistantProfileCard {
            assistant_id: assistant_id.to_owned(),
            display_name: assistant_id.to_owned(),
            ..Default::default()
        });
        if !edit(&mut card, is_new) && outcome.is_none() {
            return Ok((card, false));
        }
        Self::upsert_profile_metadata(&tx, &card)?;
        if let Some(outcome) = outcome {
            (card.total_completed, card.total_failed, card.total_rejected) = tx.query_row(
                "UPDATE assistant_profiles SET total_completed=total_completed+?2,
                        total_failed=total_failed+?3, total_rejected=total_rejected+?4
                 WHERE assistant_id=?1 RETURNING total_completed, total_failed, total_rejected",
                params![
                    assistant_id,
                    outcome == HandoffOutcome::Succeeded,
                    outcome == HandoffOutcome::Failed,
                    outcome == HandoffOutcome::Rejected,
                ],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?;
        }
        tx.commit()?;
        Ok((card, true))
    }

    fn upsert_profile_metadata(db: &Connection, profile: &AssistantProfileCard) -> Result<()> {
        let specialties_json = serde_json::to_string(&profile.specialties)?;
        let preferred_json = serde_json::to_string(&profile.preferred_worker_engines)?;
        let pitfalls_json = serde_json::to_string(&profile.recent_pitfalls)?;
        let active_focus_json = serde_json::to_string(&profile.active_focus)?;
        db.execute(
            "INSERT INTO assistant_profiles (
                assistant_id, display_name, engine, specialties_json,
                preferred_worker_engines_json, recent_pitfalls_json, notes, updated_at,
                model_id, persona_summary, active_focus_json, last_active_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
             ON CONFLICT(assistant_id) DO UPDATE SET
                display_name = excluded.display_name,
                engine = excluded.engine,
                specialties_json = excluded.specialties_json,
                preferred_worker_engines_json = excluded.preferred_worker_engines_json,
                recent_pitfalls_json = excluded.recent_pitfalls_json,
                notes = excluded.notes,
                updated_at = excluded.updated_at,
                model_id = excluded.model_id,
                persona_summary = excluded.persona_summary,
                active_focus_json = excluded.active_focus_json,
                last_active_at = excluded.last_active_at",
            params![
                profile.assistant_id,
                profile.display_name,
                profile.engine,
                specialties_json,
                preferred_json,
                pitfalls_json,
                profile.notes,
                profile.updated_at,
                profile.model_id,
                profile.persona_summary,
                active_focus_json,
                profile.last_active_at,
            ],
        )?;
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Chief Living Table #3: Active Cross-Assistant Threads & Conflicts
    // -----------------------------------------------------------------------

    pub fn upsert_active_thread(&self, thread: &ActiveThreadEntry) -> Result<()> {
        let db = self.connect()?;
        let assistant_ids_json = serde_json::to_string(&thread.assistant_ids)?;
        let item_ids_json = serde_json::to_string(&thread.item_ids)?;
        db.execute(
            "INSERT INTO active_threads (
                id, title, assistant_ids_json, item_ids_json, status, conflict_note, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(id) DO UPDATE SET
                title = excluded.title,
                assistant_ids_json = excluded.assistant_ids_json,
                item_ids_json = excluded.item_ids_json,
                status = excluded.status,
                conflict_note = excluded.conflict_note,
                updated_at = excluded.updated_at",
            params![
                thread.id,
                thread.title,
                assistant_ids_json,
                item_ids_json,
                thread.status.as_str(),
                thread.conflict_note,
                thread.updated_at,
            ],
        )?;
        Ok(())
    }

    pub fn resolve_active_thread(&self, thread_id: &str) -> Result<bool> {
        let db = self.connect()?;
        let affected = db.execute(
            "UPDATE active_threads
             SET status = 'resolved', conflict_note = NULL, updated_at = ?1
             WHERE id = ?2 AND status != 'resolved'",
            params![now_rfc3339(), thread_id],
        )?;
        Ok(affected > 0)
    }

    pub fn list_active_threads(&self, include_resolved: bool) -> Result<Vec<ActiveThreadEntry>> {
        let db = self.connect()?;
        Self::list_active_threads_on(&db, include_resolved)
    }

    fn list_active_threads_on(
        db: &Connection,
        include_resolved: bool,
    ) -> Result<Vec<ActiveThreadEntry>> {
        let mut stmt = db.prepare(
            "SELECT id, title, assistant_ids_json, item_ids_json, status, conflict_note, updated_at
             FROM active_threads
             WHERE ?1 OR status != 'resolved'
             ORDER BY updated_at DESC",
        )?;
        let rows = stmt.query_map(params![include_resolved], read_thread)?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(Into::into)
    }

    // -----------------------------------------------------------------------
    // Track 2 Cooldown Distillation Watermarks
    // -----------------------------------------------------------------------

    pub fn get_distill_watermark(&self, assistant_id: &str, session_id: &str) -> Result<i64> {
        let db = self.connect()?;
        Self::distill_watermark_on(&db, assistant_id, session_id)
    }

    fn distill_watermark_on(db: &Connection, assistant_id: &str, session_id: &str) -> Result<i64> {
        let seq = db
            .query_row(
                "SELECT watermark_seq FROM cooldown_distill_cursors
                 WHERE assistant_id = ?1 AND session_id = ?2",
                params![assistant_id, session_id],
                |row| row.get::<_, i64>(0),
            )
            .optional()?;
        Ok(seq.unwrap_or(0))
    }

    pub(super) fn write_cooldown(
        &self,
        assistant_id: &str,
        session_id: &str,
        watermark_seq: i64,
        entries: Vec<(GlobalTimelineEntry, Option<String>)>,
    ) -> Result<(Vec<GlobalTimelineEntry>, usize)> {
        if entries.is_empty() {
            return Ok((Vec::new(), 0));
        }
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if watermark_seq > 0
            && watermark_seq <= Self::distill_watermark_on(&tx, assistant_id, session_id)?
        {
            return Ok((Vec::new(), 0));
        }
        let mut superseded = 0;
        let mut written = Vec::with_capacity(entries.len());
        for (entry, old) in entries {
            Self::insert_timeline_on(&tx, &entry, Some(session_id))?;
            if let Some(old_id) = old.as_deref().map(str::trim).filter(|id| !id.is_empty()) {
                superseded += tx.execute(
                    "UPDATE global_timeline SET status = 'superseded', superseded_by = ?1, updated_at = ?2
                     WHERE id = ?3 AND status = 'active' AND assistant_id = ?4 AND track = ?5 AND source_session_id = ?6",
                    params![entry.id, entry.updated_at, old_id, assistant_id, entry.track.as_str(), session_id],
                )?;
            }
            written.push(entry);
        }
        if watermark_seq > 0 {
            tx.execute(
                "INSERT INTO cooldown_distill_cursors (assistant_id, session_id, watermark_seq, updated_at)
                 VALUES (?1, ?2, ?3, ?4) ON CONFLICT(assistant_id, session_id) DO UPDATE SET
                   watermark_seq = excluded.watermark_seq, updated_at = excluded.updated_at",
                params![assistant_id, session_id, watermark_seq, now_rfc3339()],
            )?;
        }
        tx.commit()?;
        Ok((written, superseded))
    }

    // -----------------------------------------------------------------------
    // Workflow Drafts (Mission Canvas Planning Blueprints)
    // -----------------------------------------------------------------------

    pub fn upsert_workflow_draft(&self, draft: &WorkflowDraftRecord) -> Result<()> {
        self.upsert_workflow_draft_with_delivery(draft, None)
    }

    pub(super) fn upsert_workflow_draft_with_delivery(
        &self,
        draft: &WorkflowDraftRecord,
        target: Option<&ChiefDeliveryTarget>,
    ) -> Result<()> {
        let db = self.connect()?;
        let steps_json = serde_json::to_string(&draft.steps)?;
        // Canvas edits cannot set or redirect the return address. Reusing a closed
        // draft ID starts a new lifetime and must not resurrect an old binding.
        let changed = db.execute(
            "INSERT INTO workflow_drafts (
                id, title, summary, source, status, workspace_path, project_workspace_id,
                steps_json, launched_workflow_id, created_at, updated_at, chief_delivery_json
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
             ON CONFLICT(id) DO UPDATE SET
                title = excluded.title,
                summary = excluded.summary,
                source = excluded.source,
                status = excluded.status,
                workspace_path = excluded.workspace_path,
                project_workspace_id = excluded.project_workspace_id,
                steps_json = excluded.steps_json,
                launched_workflow_id = excluded.launched_workflow_id,
                updated_at = excluded.updated_at,
                chief_delivery_json = CASE WHEN workflow_drafts.status = 'draft'
                    THEN COALESCE(excluded.chief_delivery_json, workflow_drafts.chief_delivery_json)
                    ELSE excluded.chief_delivery_json END
             WHERE workflow_drafts.status != 'draft' OR workflow_drafts.chief_delivery_json IS NULL
                OR excluded.chief_delivery_json IS NULL
                OR workflow_drafts.chief_delivery_json = excluded.chief_delivery_json",
            params![
                draft.id,
                draft.title,
                draft.summary,
                draft.source,
                draft.status.as_str(),
                draft.workspace_path,
                draft.project_workspace_id,
                steps_json,
                draft.launched_workflow_id,
                draft.created_at,
                draft.updated_at,
                target.map(serde_json::to_string).transpose()?,
            ],
        )?;
        if changed == 0 {
            bail!("Cannot rebind an active workflow draft to another Chief session");
        }
        Ok(())
    }

    pub(super) fn launch_workflow_batch(
        &self,
        mut draft: WorkflowDraftRecord,
        workflow_id: &str,
        batch: &mut [(MissionRecord, DelegationRecord, WorkerMandate)],
        epoch: &str,
    ) -> Result<WorkflowDraftRecord> {
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let now = now_rfc3339();
        let raw: Option<String> = tx
            .query_row(
                "UPDATE workflow_drafts
                 SET status = 'launched', launched_workflow_id = ?1, updated_at = ?2
                 WHERE id = ?3 AND status = 'draft' AND updated_at = ?4
                 RETURNING chief_delivery_json",
                params![workflow_id, now, draft.id, draft.updated_at],
                |row| row.get(0),
            )
            .optional()?
            .context("Workflow draft changed or already launched")?;
        let target: Option<ChiefDeliveryTarget> = raw.as_deref().map(serde_json::from_str).transpose()?;
        for (mission, delegation, mandate) in batch {
            mandate.chief_delivery.clone_from(&target);
            Self::insert_mission_on(&tx, mission, &[], Some((delegation, mandate, epoch)))?;
        }
        tx.commit()?;
        draft.status = WorkflowDraftStatus::Launched;
        draft.launched_workflow_id = Some(workflow_id.to_owned());
        draft.updated_at = now;
        Ok(draft)
    }

    pub fn get_workflow_draft(&self, draft_id: &str) -> Result<Option<WorkflowDraftRecord>> {
        let db = self.connect()?;
        db.query_row(
            "SELECT id, title, summary, source, status, workspace_path, project_workspace_id,
                    steps_json, launched_workflow_id, created_at, updated_at
             FROM workflow_drafts WHERE id = ?1",
            params![draft_id],
            read_workflow_draft,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn list_workflow_drafts(
        &self,
        status: Option<WorkflowDraftStatus>,
    ) -> Result<Vec<WorkflowDraftRecord>> {
        let db = self.connect()?;
        let mut out = Vec::new();
        if let Some(filter) = status {
            let mut stmt = db.prepare(
                "SELECT id, title, summary, source, status, workspace_path, project_workspace_id,
                        steps_json, launched_workflow_id, created_at, updated_at
                 FROM workflow_drafts WHERE status = ?1 ORDER BY updated_at DESC LIMIT 64",
            )?;
            let rows = stmt.query_map(params![filter.as_str()], read_workflow_draft)?;
            for row in rows {
                out.push(row?);
            }
        } else {
            let mut stmt = db.prepare(
                "SELECT id, title, summary, source, status, workspace_path, project_workspace_id,
                        steps_json, launched_workflow_id, created_at, updated_at
                 FROM workflow_drafts ORDER BY updated_at DESC LIMIT 64",
            )?;
            let rows = stmt.query_map([], read_workflow_draft)?;
            for row in rows {
                out.push(row?);
            }
        }
        Ok(out)
    }

    pub fn mark_workflow_draft_launched(
        &self,
        draft_id: &str,
        launched_workflow_id: &str,
    ) -> Result<Option<WorkflowDraftRecord>> {
        let db = self.connect()?;
        let now = now_rfc3339();
        let changed = db.execute(
            "UPDATE workflow_drafts
             SET status = 'launched', launched_workflow_id = ?1, updated_at = ?2
             WHERE id = ?3",
            params![launched_workflow_id, now, draft_id],
        )?;
        if changed == 0 {
            return Ok(None);
        }
        db.query_row(
            "SELECT id, title, summary, source, status, workspace_path, project_workspace_id,
                    steps_json, launched_workflow_id, created_at, updated_at
             FROM workflow_drafts WHERE id = ?1",
            params![draft_id],
            read_workflow_draft,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn discard_workflow_draft(&self, draft_id: &str) -> Result<bool> {
        let db = self.connect()?;
        let changed = db.execute(
            "UPDATE workflow_drafts SET status = 'discarded', updated_at = ?1 WHERE id = ?2 AND status = 'draft'",
            params![now_rfc3339(), draft_id],
        )?;
        Ok(changed > 0)
    }
}

fn read_workflow_draft(row: &Row<'_>) -> rusqlite::Result<WorkflowDraftRecord> {
    let steps_raw: String = row.get(7)?;
    let steps: Vec<WorkflowDraftStep> = serde_json::from_str(&steps_raw).unwrap_or_default();
    Ok(WorkflowDraftRecord {
        id: row.get(0)?,
        title: row.get(1)?,
        summary: row.get(2)?,
        source: row.get(3)?,
        status: WorkflowDraftStatus::parse(&row.get::<_, String>(4)?),
        workspace_path: row.get(5)?,
        project_workspace_id: row.get(6)?,
        steps,
        launched_workflow_id: row.get(8)?,
        created_at: row.get(9)?,
        updated_at: row.get(10)?,
    })
}

// ---------------------------------------------------------------------------
// Internal Row Mapping & Encoding Helpers
// ---------------------------------------------------------------------------

fn insert_worker_tx(tx: &rusqlite::Transaction<'_>, worker: &WorkerRunRecord) -> Result<()> {
    let depends_on_json = serde_json::to_string(&worker.depends_on)?;
    let mandate_json = serde_json::to_string(&worker.mandate)?;
    let handoff_json = worker
        .handoff
        .as_ref()
        .map(serde_json::to_string)
        .transpose()?;
    tx.execute(
        "INSERT INTO worker_runs (
            id, mission_id, lead_assistant_id, item_id, template_id, role_name, title,
            engine, layer, status, uses_worktree, worktree_id, worktree_path, branch,
            claim_key, depends_on_json, retry_round, mandate_json, handoff_json,
            started_at, updated_at, finished_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22)",
        params![
            worker.id,
            worker.mission_id,
            worker.lead_assistant_id,
            worker.item_id,
            worker.template_id,
            worker.role_name,
            worker.title,
            worker.engine,
            i64::from(worker.layer),
            worker.status.as_str(),
            i64::from(worker.uses_worktree),
            worker.worktree_id,
            worker.worktree_path,
            worker.branch,
            worker.claim_key,
            depends_on_json,
            i64::from(worker.retry_round),
            mandate_json,
            handoff_json,
            worker.started_at,
            worker.updated_at,
            worker.finished_at,
        ],
    )?;
    Ok(())
}

fn read_delegation(row: &Row<'_>) -> rusqlite::Result<DelegationRecord> {
    let status: String = row.get(8)?;
    let status = serde_json::from_value(Value::String(status)).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(8, rusqlite::types::Type::Text, Box::new(error))
    })?;
    Ok(DelegationRecord {
        delegation_id: row.get(0)?,
        mission_id: row.get(1)?,
        target_assistant_id: row.get(2)?,
        target_workspace_id: row.get(3)?,
        project_workspace_id: row.get(4)?,
        session_id: row.get(5)?,
        turn_id: row.get(6)?,
        engine: row.get(7)?,
        status,
        title: row.get(9)?,
        summary: row.get(10)?,
        last_report: row.get(11)?,
        created_at: row.get(12)?,
        updated_at: row.get(13)?,
        reused_session: row.get::<_, i32>(14)? != 0,
        execution: parse_delegation_json(&row.get::<_, String>(15)?, 15)?,
        progress: row
            .get::<_, Option<String>>(16)?
            .map(|json| parse_delegation_json(&json, 16))
            .transpose()?,
        active_jobs: Vec::new(),
    })
}

fn parse_delegation_json<T: serde::de::DeserializeOwned>(
    json: &str,
    column: usize,
) -> rusqlite::Result<T> {
    serde_json::from_str(json).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(
            column,
            rusqlite::types::Type::Text,
            Box::new(error),
        )
    })
}

fn read_mission(row: &Row<'_>) -> rusqlite::Result<MissionRecord> {
    let depends_raw: String = row.get(14)?;
    let artifacts_raw: String = row.get(15)?;
    Ok(MissionRecord {
        id: row.get(0)?,
        lead_assistant_id: row.get(1)?,
        delegated_by_chief: row.get::<_, i64>(2)? != 0,
        item_id: row.get(3)?,
        workspace_path: row.get(4)?,
        title: row.get(5)?,
        summary: row.get(6)?,
        kind: MissionKind::parse(&row.get::<_, String>(7)?),
        status: MissionStatus::parse(&row.get::<_, String>(8)?),
        retry_count: row.get::<_, i64>(9)?.max(0) as u32,
        max_retries: row.get::<_, i64>(10)?.max(0) as u32,
        created_at: row.get(11)?,
        updated_at: row.get(12)?,
        workflow_id: row.get(13)?,
        depends_on_mission_ids: serde_json::from_str(&depends_raw).unwrap_or_default(),
        artifacts: serde_json::from_str(&artifacts_raw).unwrap_or_default(),
    })
}

fn read_worker(row: &Row<'_>) -> rusqlite::Result<WorkerRunRecord> {
    let raw: String = row.get("mandate_json")?;
    read_worker_with_mandate(row, serde_json::from_str(&raw).unwrap_or_default())
}

fn read_worker_with_mandate(row: &Row<'_>, mandate: WorkerMandate) -> rusqlite::Result<WorkerRunRecord> {
    let depends_raw: String = row.get(15)?;
    let handoff_raw: Option<String> = row.get(18)?;
    Ok(WorkerRunRecord {
        id: row.get(0)?,
        mission_id: row.get(1)?,
        lead_assistant_id: row.get(2)?,
        item_id: row.get(3)?,
        template_id: row.get(4)?,
        role_name: row.get(5)?,
        title: row.get(6)?,
        engine: row.get(7)?,
        layer: row.get::<_, i64>(8)?.max(0) as u32,
        status: WorkerRunStatus::parse(&row.get::<_, String>(9)?),
        uses_worktree: row.get::<_, i64>(10)? != 0,
        worktree_id: row.get(11)?,
        worktree_path: row.get(12)?,
        branch: row.get(13)?,
        claim_key: row.get(14)?,
        depends_on: serde_json::from_str(&depends_raw).unwrap_or_default(),
        retry_round: row.get::<_, i64>(16)?.max(0) as u32,
        mandate,
        handoff: handoff_raw.and_then(|raw| serde_json::from_str::<WorkerHandoff>(&raw).ok()),
        started_at: row.get(19)?,
        updated_at: row.get(20)?,
        finished_at: row.get(21)?,
        superseded_by: row.get(22)?,
    })
}

fn read_approval(row: &Row<'_>) -> rusqlite::Result<ApprovalItem> {
    let options_raw: String = row.get(11)?;
    Ok(ApprovalItem {
        id: row.get(0)?,
        item_id: row.get(1)?,
        mission_id: row.get(2)?,
        worker_id: row.get(3)?,
        lead_assistant_id: row.get(4)?,
        kind: ApprovalKind::parse(&row.get::<_, String>(5)?),
        title: row.get(6)?,
        summary: row.get(7)?,
        diff_stats: row.get(8)?,
        branch: row.get(9)?,
        worktree_path: row.get(10)?,
        options: serde_json::from_str(&options_raw).unwrap_or_default(),
        status: ApprovalStatus::parse(&row.get::<_, String>(12)?),
        decision_note: row.get(13)?,
        created_at: row.get(14)?,
        resolved_at: row.get(15)?,
        merge_review: row
            .get::<_, Option<String>>(16)?
            .and_then(|raw| serde_json::from_str(&raw).ok()),
        git_result: row.get(17)?,
        claim_cleanup: row.get(18)?,
    })
}

fn read_alert(row: &Row<'_>) -> rusqlite::Result<ProactiveAlert> {
    let assistants_raw: String = row.get(6)?;
    let items_raw: String = row.get(7)?;
    let draft_raw: Option<String> = row.get(9)?;
    Ok(ProactiveAlert {
        id: row.get(0)?,
        kind: ProactiveAlertKind::parse(&row.get::<_, String>(1)?),
        dedup_key: row.get(2)?,
        severity: row.get(3)?,
        title: row.get(4)?,
        summary: row.get(5)?,
        related_assistant_ids: serde_json::from_str(&assistants_raw).unwrap_or_default(),
        related_item_ids: serde_json::from_str(&items_raw).unwrap_or_default(),
        requires_user_approval: row.get::<_, i64>(8)? != 0,
        draft_action: draft_raw.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()),
        status: ProactiveAlertStatus::parse(&row.get::<_, String>(10)?),
        created_at: row.get(11)?,
        cooldown_until: row.get(12)?,
    })
}

fn read_timeline(row: &Row<'_>) -> rusqlite::Result<GlobalTimelineEntry> {
    let tags_raw: String = row.get(6)?;
    Ok(GlobalTimelineEntry {
        id: row.get(0)?,
        assistant_id: row.get(1)?,
        track: DigestTrack::parse(&row.get::<_, String>(2)?),
        category: DigestCategory::parse(&row.get::<_, String>(3)?),
        title: row.get(4)?,
        summary: row.get(5)?,
        tags: serde_json::from_str(&tags_raw).unwrap_or_default(),
        item_id: row.get(7)?,
        status: TimelineEntryStatus::parse(&row.get::<_, String>(8)?),
        superseded_by: row.get(9)?,
        created_at: row.get(10)?,
        updated_at: row.get(11)?,
    })
}

fn read_profile(row: &Row<'_>) -> rusqlite::Result<AssistantProfileCard> {
    let specialties_raw: String = row.get(3)?;
    let preferred_raw: String = row.get(4)?;
    let pitfalls_raw: String = row.get(8)?;
    let active_focus_raw: String = row.get(13)?;
    Ok(AssistantProfileCard {
        assistant_id: row.get(0)?,
        display_name: row.get(1)?,
        engine: row.get(2)?,
        model_id: row.get(11)?,
        persona_summary: row.get(12)?,
        specialties: serde_json::from_str(&specialties_raw).unwrap_or_default(),
        active_focus: serde_json::from_str(&active_focus_raw).unwrap_or_default(),
        preferred_worker_engines: serde_json::from_str(&preferred_raw).unwrap_or_default(),
        total_completed: row.get::<_, i64>(5)?.max(0) as u64,
        total_failed: row.get::<_, i64>(6)?.max(0) as u64,
        total_rejected: row.get::<_, i64>(7)?.max(0) as u64,
        recent_pitfalls: serde_json::from_str(&pitfalls_raw).unwrap_or_default(),
        notes: row.get(9)?,
        last_active_at: row.get(14)?,
        updated_at: row.get(10)?,
    })
}

fn read_thread(row: &Row<'_>) -> rusqlite::Result<ActiveThreadEntry> {
    let assistants_raw: String = row.get(2)?;
    let items_raw: String = row.get(3)?;
    Ok(ActiveThreadEntry {
        id: row.get(0)?,
        title: row.get(1)?,
        assistant_ids: serde_json::from_str(&assistants_raw).unwrap_or_default(),
        item_ids: serde_json::from_str(&items_raw).unwrap_or_default(),
        status: ActiveThreadStatus::parse(&row.get::<_, String>(4)?),
        conflict_note: row.get(5)?,
        updated_at: row.get(6)?,
    })
}

pub fn timeline_content_hash(entry: &GlobalTimelineEntry) -> String {
    let payload = format!(
        "{}\n{}\n{}",
        entry.title,
        entry.summary,
        entry.tags.join(",")
    );
    flint_memory2::text::sha256_hex(payload.as_bytes())
}

fn encode_f32_le(values: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(values.len() * 4);
    for v in values {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out
}

fn decode_f32_le(bytes: &[u8]) -> Vec<f32> {
    bytes
        .chunks_exact(4)
        .map(|chunk| f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
        .collect()
}

pub fn require_non_empty(field: &str, value: &str) -> Result<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("{field} is required"));
    }
    Ok(trimmed.to_string())
}
