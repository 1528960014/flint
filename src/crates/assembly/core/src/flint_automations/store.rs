//! SQLite persistence for automations, run history, and event dedupe cursors.

use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{bail, Context, Result};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::Value;

use super::types::{
    Automation, AutomationEvent, AutomationRun, AutomationTrigger, EventTrigger, RunStatus,
    WebhookSecret,
};

/// Keep enough history to explain recent firings without unbounded growth.
const RUN_RETENTION: i64 = 200;
/// Delivery ids older than this are no longer deduplicated.
const DEDUPE_RETENTION_MS: i64 = 90 * 24 * 60 * 60 * 1000;

const MIGRATE_V1: &str = r#"
CREATE TABLE IF NOT EXISTS automations (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    prompt TEXT NOT NULL,
    target_json TEXT NOT NULL,
    trigger_json TEXT NOT NULL,
    trigger_kind TEXT NOT NULL,
    webhook_secret_hash TEXT,
    item_id TEXT,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS automations_enabled ON automations(enabled, trigger_kind);
CREATE TABLE IF NOT EXISTS automation_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    automation_id TEXT NOT NULL,
    dedupe_key TEXT NOT NULL,
    trigger_kind TEXT NOT NULL,
    status TEXT NOT NULL,
    detail TEXT,
    event_json TEXT,
    started_at_ms INTEGER NOT NULL,
    finished_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS automation_runs_by_automation
    ON automation_runs(automation_id, id DESC);
CREATE TABLE IF NOT EXISTS automation_dedupe (
    automation_id TEXT NOT NULL,
    dedupe_key TEXT NOT NULL,
    claimed_at_ms INTEGER NOT NULL,
    PRIMARY KEY (automation_id, dedupe_key)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS automation_dedupe_claimed
    ON automation_dedupe(claimed_at_ms);
"#;

const AUTOMATION_COLUMNS: &str = "id, name, enabled, prompt, target_json, trigger_json, \
     trigger_kind, webhook_secret_hash, item_id, created_at_ms, updated_at_ms";

#[derive(Debug, Clone)]
pub struct AutomationStore {
    path: PathBuf,
}

struct RawAutomation {
    id: String,
    name: String,
    enabled: i64,
    prompt: String,
    target_json: String,
    trigger_json: String,
    webhook_secret_hash: Option<String>,
    item_id: Option<String>,
    created_at_ms: i64,
    updated_at_ms: i64,
}

impl AutomationStore {
    pub fn product() -> Result<Self> {
        let paths = crate::infrastructure::app_paths::try_get_path_manager_arc()?;
        Ok(Self::at(paths.user_data_dir().join("flint_automations.db")))
    }

    pub fn at(path: PathBuf) -> Self {
        Self { path }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn connect(&self) -> Result<Connection> {
        if let Some(parent) = self.path.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent)?;
        }
        let mut db = Connection::open(&self.path)
            .with_context(|| format!("Open automations database at {}", self.path.display()))?;
        db.busy_timeout(Duration::from_secs(5))?;
        let schema: i64 = db.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if schema == 0 {
            let mode: String = db.query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))?;
            if !mode.eq_ignore_ascii_case("wal") {
                bail!("Automations database does not support WAL: {mode}");
            }
        }
        if schema < 1 {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let schema: i64 = tx.pragma_query_value(None, "user_version", |row| row.get(0))?;
            if schema == 0 {
                tx.execute_batch(MIGRATE_V1)?;
                tx.pragma_update(None, "user_version", 1)?;
            }
            tx.commit()?;
        }
        Ok(db)
    }

    pub fn upsert(&self, automation: &Automation) -> Result<()> {
        let (trigger_json, trigger_kind, secret_hash) = encode_trigger(automation)?;
        let target_json = serde_json::to_string(&automation.target)?;
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "INSERT INTO automations (
                id, name, enabled, prompt, target_json, trigger_json, trigger_kind,
                webhook_secret_hash, item_id, created_at_ms, updated_at_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                enabled = excluded.enabled,
                prompt = excluded.prompt,
                target_json = excluded.target_json,
                trigger_json = excluded.trigger_json,
                trigger_kind = excluded.trigger_kind,
                webhook_secret_hash = excluded.webhook_secret_hash,
                item_id = excluded.item_id,
                updated_at_ms = excluded.updated_at_ms",
            params![
                automation.id,
                automation.name,
                automation.enabled,
                automation.prompt,
                target_json,
                trigger_json,
                trigger_kind,
                secret_hash,
                automation.item_id,
                automation.created_at_ms,
                automation.updated_at_ms,
            ],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn get(&self, id: &str) -> Result<Option<Automation>> {
        let db = self.connect()?;
        let raw = db
            .query_row(
                &format!("SELECT {AUTOMATION_COLUMNS} FROM automations WHERE id = ?1"),
                [id],
                read_raw,
            )
            .optional()?;
        raw.map(decode_raw).transpose()
    }

    pub fn list(&self) -> Result<Vec<Automation>> {
        self.list_where("1 = 1")
    }

    pub fn list_enabled(&self) -> Result<Vec<Automation>> {
        self.list_where("enabled = 1")
    }

    fn list_where(&self, predicate: &str) -> Result<Vec<Automation>> {
        let db = self.connect()?;
        let mut query = db.prepare(&format!(
            "SELECT {AUTOMATION_COLUMNS} FROM automations WHERE {predicate} \
             ORDER BY created_at_ms, id"
        ))?;
        let rows = query
            .query_map([], read_raw)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows.into_iter().map(decode_raw).collect()
    }

    pub fn update_enabled(&self, id: &str, enabled: bool, now_ms: i64) -> Result<bool> {
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = tx.execute(
            "UPDATE automations SET enabled = ?2, updated_at_ms = ?3 WHERE id = ?1",
            params![id, enabled, now_ms],
        )?;
        tx.commit()?;
        Ok(changed > 0)
    }

    pub fn delete(&self, id: &str) -> Result<bool> {
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let deleted = tx.execute("DELETE FROM automations WHERE id = ?1", [id])?;
        tx.execute("DELETE FROM automation_runs WHERE automation_id = ?1", [id])?;
        tx.execute(
            "DELETE FROM automation_dedupe WHERE automation_id = ?1",
            [id],
        )?;
        tx.commit()?;
        Ok(deleted > 0)
    }

    /// Claim a delivery for one automation. Returns true exactly once per
    /// `(automation_id, dedupe_key)` pair.
    pub fn claim(&self, automation_id: &str, dedupe_key: &str, now_ms: i64) -> Result<bool> {
        let cutoff = now_ms.saturating_sub(DEDUPE_RETENTION_MS);
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "DELETE FROM automation_dedupe WHERE claimed_at_ms < ?1",
            [cutoff],
        )?;
        let inserted = tx.execute(
            "INSERT OR IGNORE INTO automation_dedupe
                (automation_id, dedupe_key, claimed_at_ms) VALUES (?1, ?2, ?3)",
            params![automation_id, dedupe_key, now_ms],
        )?;
        tx.commit()?;
        Ok(inserted == 1)
    }

    /// Insert a run, trim history, and stamp the generated id back.
    pub fn record_run(&self, run: &mut AutomationRun) -> Result<()> {
        let event_json = run.event.as_ref().map(serde_json::to_string).transpose()?;
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "INSERT INTO automation_runs (
                automation_id, dedupe_key, trigger_kind, status, detail, event_json,
                started_at_ms, finished_at_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                run.automation_id,
                run.dedupe_key,
                run.trigger_kind,
                run.status.as_str(),
                run.detail,
                event_json,
                run.started_at_ms,
                run.finished_at_ms,
            ],
        )?;
        run.id = tx.last_insert_rowid();
        tx.execute(
            "DELETE FROM automation_runs
             WHERE automation_id = ?1 AND id NOT IN (
                SELECT id FROM automation_runs
                WHERE automation_id = ?1 ORDER BY id DESC LIMIT ?2
             )",
            params![run.automation_id, RUN_RETENTION],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn runs(&self, automation_id: &str, limit: Option<u32>) -> Result<Vec<AutomationRun>> {
        let limit = limit.unwrap_or(50).clamp(1, 200) as i64;
        let db = self.connect()?;
        let mut query = db.prepare(
            "SELECT id, automation_id, dedupe_key, trigger_kind, status, detail, event_json,
                    started_at_ms, finished_at_ms
             FROM automation_runs WHERE automation_id = ?1 ORDER BY id DESC LIMIT ?2",
        )?;
        let rows = query
            .query_map(params![automation_id, limit], |row| {
                let status: String = row.get(4)?;
                let event_json: Option<String> = row.get(6)?;
                Ok((
                    AutomationRun {
                        id: row.get(0)?,
                        automation_id: row.get(1)?,
                        dedupe_key: row.get(2)?,
                        trigger_kind: row.get(3)?,
                        status: RunStatus::from_str(&status).unwrap_or(RunStatus::Failed),
                        detail: row.get(5)?,
                        event: None,
                        started_at_ms: row.get(7)?,
                        finished_at_ms: row.get(8)?,
                    },
                    event_json,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut runs = Vec::with_capacity(rows.len());
        for (mut run, event_json) in rows {
            if let Some(json) = event_json {
                run.event = Some(
                    serde_json::from_str::<AutomationEvent>(&json)
                        .with_context(|| format!("Decode run event for {}", run.automation_id))?,
                );
            }
            runs.push(run);
        }
        Ok(runs)
    }
}

fn read_raw(row: &rusqlite::Row<'_>) -> rusqlite::Result<RawAutomation> {
    Ok(RawAutomation {
        id: row.get(0)?,
        name: row.get(1)?,
        enabled: row.get(2)?,
        prompt: row.get(3)?,
        target_json: row.get(4)?,
        trigger_json: row.get(5)?,
        webhook_secret_hash: row.get(7)?,
        item_id: row.get(8)?,
        created_at_ms: row.get(9)?,
        updated_at_ms: row.get(10)?,
    })
}

fn decode_raw(raw: RawAutomation) -> Result<Automation> {
    let target = serde_json::from_str(&raw.target_json)
        .with_context(|| format!("Decode automation target for {}", raw.id))?;
    let trigger: AutomationTrigger = serde_json::from_str(&raw.trigger_json)
        .with_context(|| format!("Decode automation trigger for {}", raw.id))?;
    Ok(Automation {
        id: raw.id,
        name: raw.name,
        enabled: raw.enabled != 0,
        prompt: raw.prompt,
        target,
        trigger,
        item_id: raw.item_id,
        created_at_ms: raw.created_at_ms,
        updated_at_ms: raw.updated_at_ms,
        webhook_secret_hash: raw.webhook_secret_hash,
    })
}

/// Serialize a trigger for storage and strip the webhook plaintext, keeping
/// only its SHA-256 digest in the dedicated column.
fn encode_trigger(automation: &Automation) -> Result<(String, String, Option<String>)> {
    let mut value = serde_json::to_value(&automation.trigger)?;
    let mut secret_hash = automation.webhook_secret_hash.clone();
    if let AutomationTrigger::Event {
        event: EventTrigger::Webhook { secret, .. },
    } = &automation.trigger
    {
        if !secret.is_empty() {
            secret_hash = Some(WebhookSecret::hash(secret));
        }
        if let Some(slot) = value.pointer_mut("/event/secret") {
            *slot = Value::String(String::new());
        }
    }
    Ok((
        value.to_string(),
        automation.trigger.kind().to_string(),
        secret_hash,
    ))
}
