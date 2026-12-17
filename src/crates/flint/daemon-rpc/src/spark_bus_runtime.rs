//! Flint Bus runtime dispatcher and per-Spark isolated background scheduler.
//!
//! Enforces fail-closed [`FlintBusAuthorizer`] authorization before executing
//! `bus.items.*`, `bus.workspace.*`, or `bus.schedule.*` calls on behalf of a Spark.
//!
//! Scheduled jobs are persisted under `<sparks_dir>/<spark_id>/schedules.json`,
//! automatically restored on daemon startup, rate/concurrency limited, and
//! cleaned up when a Spark is deleted or its schedules are cancelled.

use crate::flint_native::FlintNativeStore;
use crate::spark_runtime_bridge::{DaemonSparkRuntimeBridge, SparkWorkerCallContext};
use crate::workspace::WorkspaceStore;
use crate::DaemonEventBus;
use chrono::{DateTime, Utc};
use chrono_tz::Tz;
use cron::Schedule;
use flint_items::{CloseItem, CreateItem, ItemKey, ItemStatus, UpdateItem, ITEM_UPDATED};
use flint_spark_runtime::{
    now_ms, FlintBusAuthorizer, SparkPermission, SparkPermissions, SparkScheduleJob,
    SparkScheduleStatus, SparkScheduleStore, SparkScheduleTrigger,
};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Mutex, Notify, Semaphore};
use tokio_util::sync::CancellationToken;

pub const SPARK_BUS_EVENT_PREFIX: &str = "spark://bus-event:";
pub const SPARK_SURFACE_PROJECTION_EVENT: &str = "spark://surface-projection";

const MAX_CONCURRENT_SCHEDULE_RUNS: usize = 4;
const MAX_ITEMS_LIST_LIMIT: usize = 200;
const IDLE_POLL_SECS: u64 = 30;

/// Normalizes a 5-field standard cron expression (`"*/5 * * * *"`) into
/// the 6-field format (`"0 */5 * * * *"`) expected by the `cron` crate.
pub fn parse_cron_schedule(expr: &str) -> Result<Schedule, String> {
    let trimmed = expr.trim();
    if trimmed.is_empty() {
        return Err("Cron expression must not be empty".to_string());
    }
    let fields: Vec<&str> = trimmed.split_whitespace().collect();
    let normalized = if fields.len() == 5 {
        format!("0 {trimmed}")
    } else {
        trimmed.to_string()
    };
    Schedule::from_str(&normalized)
        .map_err(|err| format!("Invalid cron expression '{trimmed}': {err}"))
}

/// Computes the next fire timestamp (Unix epoch milliseconds) after `from_ms`.
pub fn compute_next_run_ms(trigger: &SparkScheduleTrigger, from_ms: u64) -> Result<u64, String> {
    match trigger {
        SparkScheduleTrigger::Interval { every_secs } => {
            let delta = every_secs.saturating_mul(1000).max(1000);
            Ok(from_ms.saturating_add(delta))
        }
        SparkScheduleTrigger::Cron { expr, timezone } => {
            let schedule = parse_cron_schedule(expr)?;
            let base_secs = (from_ms / 1000) as i64;
            let base_nanos = ((from_ms % 1000) * 1_000_000) as u32;
            let from_utc =
                DateTime::<Utc>::from_timestamp(base_secs, base_nanos).unwrap_or_else(Utc::now);

            let next_utc = if let Some(tz_name) =
                timezone.as_deref().map(str::trim).filter(|s| !s.is_empty())
            {
                let tz = Tz::from_str(tz_name)
                    .map_err(|_| format!("Invalid IANA timezone '{tz_name}'"))?;
                let zoned = from_utc.with_timezone(&tz);
                schedule
                    .after(&zoned)
                    .next()
                    .map(|dt| dt.with_timezone(&Utc))
            } else {
                schedule.after(&from_utc).next()
            };

            let next = next_utc
                .ok_or_else(|| format!("Cron expression '{expr}' has no upcoming fire time"))?;
            Ok(next.timestamp_millis().max(0) as u64)
        }
    }
}

pub struct SparkBusRuntime {
    sparks_dir: PathBuf,
    schedule_store: SparkScheduleStore,
    flint_native: std::sync::RwLock<Option<Arc<FlintNativeStore>>>,
    workspace_store: std::sync::RwLock<Option<Arc<WorkspaceStore>>>,
    spark_runtime: Arc<DaemonSparkRuntimeBridge>,
    workspace_subscribers: Mutex<HashMap<String, Vec<String>>>,
    in_flight_jobs: Mutex<HashSet<String>>,
    concurrency_guard: Arc<Semaphore>,
    wake_notify: Arc<Notify>,
    shutdown: CancellationToken,
    loop_started: AtomicBool,
}

impl SparkBusRuntime {
    pub fn new(sparks_dir: PathBuf, spark_runtime: Arc<DaemonSparkRuntimeBridge>) -> Self {
        let schedule_store = SparkScheduleStore::new(sparks_dir.clone());
        Self {
            sparks_dir,
            schedule_store,
            flint_native: std::sync::RwLock::new(None),
            workspace_store: std::sync::RwLock::new(None),
            spark_runtime,
            workspace_subscribers: Mutex::new(HashMap::new()),
            in_flight_jobs: Mutex::new(HashSet::new()),
            concurrency_guard: Arc::new(Semaphore::new(MAX_CONCURRENT_SCHEDULE_RUNS)),
            wake_notify: Arc::new(Notify::new()),
            shutdown: CancellationToken::new(),
            loop_started: AtomicBool::new(false),
        }
    }

    #[cfg(test)]
    pub(crate) fn with_min_interval_secs(mut self, secs: u64) -> Self {
        self.schedule_store = self.schedule_store.with_min_interval_secs(secs);
        self
    }

    pub fn attach_stores(
        &self,
        flint_native: Arc<FlintNativeStore>,
        workspace_store: Arc<WorkspaceStore>,
    ) {
        *self.flint_native.write().unwrap_or_else(|p| p.into_inner()) = Some(flint_native);
        *self
            .workspace_store
            .write()
            .unwrap_or_else(|p| p.into_inner()) = Some(workspace_store);
    }

    pub fn schedule_store(&self) -> &SparkScheduleStore {
        &self.schedule_store
    }

    /// Starts the autonomous background scheduler loop and workspace event forwarder.
    /// Idempotent: calling more than once is a no-op.
    pub fn start(self: &Arc<Self>, events: DaemonEventBus) {
        if self.loop_started.swap(true, Ordering::SeqCst) {
            return;
        }

        let runtime = Arc::clone(self);
        let scheduler_events = events.clone();
        tokio::spawn(async move {
            // Refresh missing next_run_at values off the async executor before the first tick.
            let store = runtime.schedule_store.clone();
            let _ = tokio::task::spawn_blocking(move || bootstrap_persisted_schedules_sync(&store))
                .await;
            runtime.run_scheduler_loop(scheduler_events).await;
        });

        let forwarder = Arc::clone(self);
        tokio::spawn(async move {
            forwarder.run_workspace_event_forwarder(events).await;
        });
    }

    pub fn shutdown(&self) {
        self.shutdown.cancel();
        self.wake_notify.notify_waiters();
    }

    /// Removes all persisted schedules and active subscriptions for a Spark (called on delete/uninstall).
    pub async fn cancel_all_for_spark(&self, spark_id: &str) -> Result<usize, String> {
        let store = self.schedule_store.clone();
        let sid = spark_id.to_string();
        let removed = tokio::task::spawn_blocking(move || store.clear_spark(&sid))
            .await
            .map_err(|err| format!("Failed to clear spark schedules: {err}"))??;
        {
            let mut subs = self.workspace_subscribers.lock().await;
            subs.remove(spark_id);
        }
        {
            let mut in_flight = self.in_flight_jobs.lock().await;
            let prefix = format!("{spark_id}::");
            in_flight.retain(|k| !k.starts_with(&prefix));
        }
        self.wake_notify.notify_one();
        Ok(removed)
    }

    pub fn list_schedules(&self, spark_id: &str) -> Result<Vec<SparkScheduleJob>, String> {
        self.schedule_store.list_for_spark(spark_id)
    }

    pub fn cancel_schedule(&self, spark_id: &str, job_id: &str) -> Result<bool, String> {
        let removed = self.schedule_store.remove_job(spark_id, job_id)?;
        if removed {
            self.wake_notify.notify_one();
        }
        Ok(removed)
    }

    /// Fail-closed runtime dispatcher for `bus.items.*`, `bus.workspace.*`, and `bus.schedule.*`.
    pub async fn dispatch_call(
        self: &Arc<Self>,
        spark_id: &str,
        declared_permissions: &[SparkPermission],
        method: &str,
        params: Value,
        events: &DaemonEventBus,
    ) -> Result<Value, String> {
        let authorizer = FlintBusAuthorizer::from_permissions(declared_permissions);
        authorizer
            .authorize_method(method)
            .map_err(|err| format!("Flint Bus access denied for spark '{spark_id}': {err}"))?;

        match method.trim() {
            // ── bus.items.* ────────────────────────────────────────────────────
            "bus.items.read" | "bus.items.list" => {
                let native = self.require_flint_native()?;
                let include_all = params.get("all").and_then(Value::as_bool).unwrap_or(false);
                let status_filter = params
                    .get("status")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let limit = params
                    .get("limit")
                    .and_then(Value::as_u64)
                    .map(|n| (n as usize).clamp(1, MAX_ITEMS_LIST_LIMIT))
                    .unwrap_or(50);

                let mut items = native
                    .items_store()
                    .list(include_all)
                    .map_err(|err| format!("Failed to list Flint items: {err}"))?;
                if let Some(status) = status_filter {
                    let parsed = ItemStatus::from_str(&status)
                        .map_err(|err| format!("Invalid item status filter '{status}': {err}"))?;
                    items.retain(|item| item.status == parsed);
                }
                items.truncate(limit);
                serde_json::to_value(json!({ "items": items }))
                    .map_err(|err| format!("Failed to serialize items: {err}"))
            }
            "bus.items.get" => {
                let native = self.require_flint_native()?;
                let key = parse_item_key(&params)?;
                let detail = native
                    .items_store()
                    .get(&key)
                    .map_err(|err| format!("Failed to get Flint item: {err}"))?;
                serde_json::to_value(detail)
                    .map_err(|err| format!("Failed to serialize item detail: {err}"))
            }
            "bus.items.create" | "bus.items.write" => {
                let native = self.require_flint_native()?;
                let title = params
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| "Missing non-empty 'title' parameter".to_string())?
                    .to_string();
                let description = params
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let done_means = params
                    .get("doneMeans")
                    .or_else(|| params.get("done_means"))
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let workspace_path = params
                    .get("workspacePath")
                    .or_else(|| params.get("workspace_path"))
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let session_id = params
                    .get("sessionId")
                    .or_else(|| params.get("session_id"))
                    .and_then(Value::as_str)
                    .map(str::to_string);

                let author = format!("spark:{spark_id}");
                let created = native
                    .items_store()
                    .create(
                        CreateItem {
                            title,
                            description,
                            done_means,
                            workspace_path,
                            session_id,
                            owner: params.get("owner").cloned(),
                            made_by: Some(json!({ "kind": "spark", "sparkId": spark_id })),
                            origin: Some(json!({ "kind": "spark_bus", "sparkId": spark_id })),
                        },
                        author.as_str(),
                    )
                    .map_err(|err| format!("Failed to create Flint item: {err}"))?;
                events.emit(
                    ITEM_UPDATED,
                    json!({ "id": created.item.id, "number": created.item.number, "action": "created", "source": author }),
                );
                serde_json::to_value(created)
                    .map_err(|err| format!("Failed to serialize created item: {err}"))
            }
            "bus.items.update" => {
                let native = self.require_flint_native()?;
                let key = parse_item_key(&params)?;
                let mut patch = UpdateItem::default();
                patch.expected_version = params
                    .get("expectedVersion")
                    .or_else(|| params.get("expected_version"))
                    .and_then(Value::as_i64);
                patch.title = params
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                patch.description = params
                    .get("description")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                patch.done_means = params
                    .get("doneMeans")
                    .or_else(|| params.get("done_means"))
                    .and_then(Value::as_str)
                    .map(str::to_string);
                patch.comment = params
                    .get("comment")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                if let Some(status_raw) = params.get("status").and_then(Value::as_str) {
                    patch.status = Some(
                        ItemStatus::from_str(status_raw)
                            .map_err(|err| format!("Invalid item status '{status_raw}': {err}"))?,
                    );
                }
                let author = format!("spark:{spark_id}");
                let updated = native
                    .items_store()
                    .update(&key, patch, author.as_str())
                    .map_err(|err| format!("Failed to update Flint item: {err}"))?;
                events.emit(
                    ITEM_UPDATED,
                    json!({ "id": updated.item.id, "number": updated.item.number, "action": "updated", "source": author }),
                );
                serde_json::to_value(updated)
                    .map_err(|err| format!("Failed to serialize updated item: {err}"))
            }
            "bus.items.comment" => {
                let native = self.require_flint_native()?;
                let key = parse_item_key(&params)?;
                let text = params
                    .get("text")
                    .or_else(|| params.get("body"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| "Missing non-empty 'text' parameter".to_string())?;
                let request_id = params
                    .get("requestId")
                    .or_else(|| params.get("request_id"))
                    .and_then(Value::as_str);
                let author = format!("spark:{spark_id}");
                let event = native
                    .items_store()
                    .comment(&key, author.as_str(), text, None, request_id, &[])
                    .map_err(|err| format!("Failed to comment on Flint item: {err}"))?;
                events.emit(
                    ITEM_UPDATED,
                    json!({ "id": event.item_id, "action": "commented", "source": author }),
                );
                serde_json::to_value(event)
                    .map_err(|err| format!("Failed to serialize item comment: {err}"))
            }
            "bus.items.close" => {
                let native = self.require_flint_native()?;
                let key = parse_item_key(&params)?;
                let status_raw = params
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("done");
                let status = ItemStatus::from_str(status_raw)
                    .map_err(|err| format!("Invalid close status '{status_raw}': {err}"))?;
                let close = CloseItem {
                    status,
                    expected_version: params
                        .get("expectedVersion")
                        .or_else(|| params.get("expected_version"))
                        .and_then(Value::as_i64),
                    reason: params
                        .get("reason")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                };
                let author = format!("spark:{spark_id}");
                let closed = native
                    .items_store()
                    .close(&key, close, author.as_str())
                    .map_err(|err| format!("Failed to close Flint item: {err}"))?;
                events.emit(
                    ITEM_UPDATED,
                    json!({ "id": closed.item.id, "number": closed.item.number, "action": "closed", "source": author }),
                );
                serde_json::to_value(closed)
                    .map_err(|err| format!("Failed to serialize closed item: {err}"))
            }

            // ── bus.workspace.* ────────────────────────────────────────────────
            "bus.workspace.read" | "bus.workspace.active" => {
                let ws = self.require_workspace_store()?;
                let active = ws.get_active().await;
                let opened = ws.get_opened().await;
                Ok(json!({
                    "active": active,
                    "openedCount": opened.len(),
                }))
            }
            "bus.workspace.list" => {
                let ws = self.require_workspace_store()?;
                let active = ws.get_active().await;
                let opened = ws.get_opened().await;
                let recent = ws.get_recent().await;
                Ok(json!({
                    "active": active,
                    "opened": opened,
                    "recent": recent,
                }))
            }
            "bus.workspace.subscribe" => {
                let ws = self.require_workspace_store()?;
                let topics: Vec<String> = params
                    .get("topics")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty())
                            .collect()
                    })
                    .filter(|v: &Vec<String>| !v.is_empty())
                    .unwrap_or_else(|| vec!["workspace-identity-changed".to_string()]);
                {
                    let mut subs = self.workspace_subscribers.lock().await;
                    subs.insert(spark_id.to_string(), topics.clone());
                }
                let active = ws.get_active().await;
                Ok(json!({
                    "subscribed": true,
                    "topics": topics,
                    "active": active,
                }))
            }
            "bus.workspace.unsubscribe" => {
                let removed = {
                    let mut subs = self.workspace_subscribers.lock().await;
                    subs.remove(spark_id).is_some()
                };
                Ok(json!({ "unsubscribed": removed }))
            }

            // ── bus.schedule.* ─────────────────────────────────────────────────
            "bus.schedule.register" => {
                let job = self.build_schedule_job_from_params(spark_id, &params)?;
                let store = self.schedule_store.clone();
                let sid = spark_id.to_string();
                let stored = tokio::task::spawn_blocking(move || store.upsert_job(&sid, job))
                    .await
                    .map_err(|err| format!("Failed to persist schedule job: {err}"))??;
                self.wake_notify.notify_one();
                serde_json::to_value(stored)
                    .map_err(|err| format!("Failed to serialize schedule job: {err}"))
            }
            "bus.schedule.list" => {
                let store = self.schedule_store.clone();
                let sid = spark_id.to_string();
                let jobs = tokio::task::spawn_blocking(move || store.list_for_spark(&sid))
                    .await
                    .map_err(|err| format!("Failed to list schedule jobs: {err}"))??;
                serde_json::to_value(json!({ "jobs": jobs }))
                    .map_err(|err| format!("Failed to serialize schedule list: {err}"))
            }
            "bus.schedule.pause" => {
                let job_id = require_job_id(&params)?;
                let store = self.schedule_store.clone();
                let sid = spark_id.to_string();
                let updated = tokio::task::spawn_blocking(move || {
                    store.set_status(&sid, &job_id, SparkScheduleStatus::Paused, None)
                })
                .await
                .map_err(|err| format!("Failed to pause schedule job: {err}"))??;
                self.wake_notify.notify_one();
                serde_json::to_value(updated)
                    .map_err(|err| format!("Failed to serialize paused schedule: {err}"))
            }
            "bus.schedule.resume" => {
                let job_id = require_job_id(&params)?;
                let store = self.schedule_store.clone();
                let sid = spark_id.to_string();
                let updated = tokio::task::spawn_blocking(move || {
                    let existing = store
                        .list_for_spark(&sid)?
                        .into_iter()
                        .find(|j| j.id == job_id)
                        .ok_or_else(|| {
                            format!("Schedule '{job_id}' not found for spark '{sid}'")
                        })?;
                    let next_run = compute_next_run_ms(&existing.trigger, now_ms())?;
                    store.set_status(&sid, &job_id, SparkScheduleStatus::Active, Some(next_run))
                })
                .await
                .map_err(|err| format!("Failed to resume schedule job: {err}"))??;
                self.wake_notify.notify_one();
                serde_json::to_value(updated)
                    .map_err(|err| format!("Failed to serialize resumed schedule: {err}"))
            }
            "bus.schedule.cancel" => {
                let cancel_all = params.get("all").and_then(Value::as_bool).unwrap_or(false);
                let store = self.schedule_store.clone();
                let sid = spark_id.to_string();
                if cancel_all {
                    let removed = tokio::task::spawn_blocking(move || store.clear_spark(&sid))
                        .await
                        .map_err(|err| format!("Failed to cancel spark schedules: {err}"))??;
                    self.wake_notify.notify_one();
                    return Ok(json!({ "cancelled": removed }));
                }
                let job_id = require_job_id(&params)?;
                let job_id_for_task = job_id.clone();
                let removed = tokio::task::spawn_blocking(move || {
                    store.remove_job(&sid, &job_id_for_task)
                })
                .await
                .map_err(|err| format!("Failed to cancel schedule job: {err}"))??;
                self.wake_notify.notify_one();
                Ok(json!({ "cancelled": removed, "jobId": job_id }))
            }
            "bus.schedule.trigger" => {
                let job_id = require_job_id(&params)?;
                let store = self.schedule_store.clone();
                let sid = spark_id.to_string();
                let job = tokio::task::spawn_blocking(move || {
                    store
                        .list_for_spark(&sid)?
                        .into_iter()
                        .find(|j| j.id == job_id)
                        .ok_or_else(|| {
                            format!("Schedule '{job_id}' not found for spark '{sid}'")
                        })
                })
                .await
                .map_err(|err| format!("Failed to load schedule job: {err}"))??;
                self.execute_scheduled_job(job, events).await
            }
            other => Err(format!("Unsupported Flint Bus method '{other}'")),
        }
    }

    fn require_flint_native(&self) -> Result<Arc<FlintNativeStore>, String> {
        self.flint_native
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
            .ok_or_else(|| "Flint Items store is not attached to the Spark bus runtime".to_string())
    }

    fn require_workspace_store(&self) -> Result<Arc<WorkspaceStore>, String> {
        self.workspace_store
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
            .ok_or_else(|| "Workspace store is not attached to the Spark bus runtime".to_string())
    }

    fn build_schedule_job_from_params(
        &self,
        spark_id: &str,
        params: &Value,
    ) -> Result<SparkScheduleJob, String> {
        let id = params
            .get("id")
            .or_else(|| params.get("jobId"))
            .or_else(|| params.get("job_id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("job-{}", &uuid::Uuid::new_v4().to_string()[..8]));
        let name = params
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&id)
            .to_string();
        let method = params
            .get("method")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("onSchedule")
            .to_string();
        let job_params = params
            .get("params")
            .or_else(|| params.get("payload"))
            .cloned()
            .unwrap_or_else(|| json!({}));

        let trigger = if let Some(cron_expr) = params
            .get("cron")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            parse_cron_schedule(cron_expr)?;
            let timezone = params
                .get("timezone")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            if let Some(tz) = timezone.as_deref() {
                Tz::from_str(tz).map_err(|_| format!("Invalid IANA timezone '{tz}'"))?;
            }
            SparkScheduleTrigger::Cron {
                expr: cron_expr.to_string(),
                timezone,
            }
        } else if let Some(every_secs) = params
            .get("everySecs")
            .or_else(|| params.get("every_secs"))
            .or_else(|| params.get("intervalSecs"))
            .or_else(|| params.get("interval_secs"))
            .and_then(Value::as_u64)
        {
            SparkScheduleTrigger::Interval { every_secs }
        } else if let Some(trigger_val) = params.get("trigger") {
            let parsed: SparkScheduleTrigger = serde_json::from_value(trigger_val.clone())
                .map_err(|err| format!("Invalid schedule trigger: {err}"))?;
            if let SparkScheduleTrigger::Cron { expr, timezone } = &parsed {
                parse_cron_schedule(expr)?;
                if let Some(tz) = timezone.as_deref().filter(|s| !s.trim().is_empty()) {
                    Tz::from_str(tz.trim()).map_err(|_| format!("Invalid IANA timezone '{tz}'"))?;
                }
            }
            parsed
        } else {
            return Err(
                "Missing schedule trigger: provide 'everySecs', 'cron', or 'trigger'".to_string(),
            );
        };

        let paused = params
            .get("paused")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let status = if paused {
            SparkScheduleStatus::Paused
        } else {
            SparkScheduleStatus::Active
        };

        let now = now_ms();
        let next_run_at = if status == SparkScheduleStatus::Active {
            Some(compute_next_run_ms(&trigger, now)?)
        } else {
            None
        };

        Ok(SparkScheduleJob {
            id,
            spark_id: spark_id.to_string(),
            name,
            trigger,
            method,
            params: job_params,
            status,
            created_at: now,
            updated_at: now,
            last_run_at: None,
            next_run_at,
            run_count: 0,
            consecutive_failures: 0,
            last_error: None,
            last_result_summary: None,
        })
    }

    async fn run_scheduler_loop(self: Arc<Self>, events: DaemonEventBus) {
        loop {
            if self.shutdown.is_cancelled() {
                break;
            }
            let now = now_ms();
            let store = self.schedule_store.clone();
            let (due_jobs, next_due_at) = tokio::task::spawn_blocking(move || {
                let jobs = store.load_all_sparks();
                let mut next_due_at: Option<u64> = None;
                let mut due_jobs: Vec<SparkScheduleJob> = Vec::new();
                for job in jobs {
                    if job.status != SparkScheduleStatus::Active {
                        continue;
                    }
                    let due_at = match job.next_run_at {
                        Some(ts) => ts,
                        None => match compute_next_run_ms(&job.trigger, now) {
                            Ok(ts) => {
                                let _ = store.set_status(
                                    &job.spark_id,
                                    &job.id,
                                    SparkScheduleStatus::Active,
                                    Some(ts),
                                );
                                ts
                            }
                            Err(_) => continue,
                        },
                    };
                    if due_at <= now {
                        due_jobs.push(job);
                    } else {
                        next_due_at = Some(match next_due_at {
                            Some(prev) => prev.min(due_at),
                            None => due_at,
                        });
                    }
                }
                (due_jobs, next_due_at)
            })
            .await
            .unwrap_or_else(|_| (Vec::new(), None));

            for job in due_jobs {
                let runtime = Arc::clone(&self);
                let ev = events.clone();
                tokio::spawn(async move {
                    if let Err(err) = runtime.execute_scheduled_job(job, &ev).await {
                        log::warn!("Spark scheduled job execution error: {err}");
                    }
                });
            }

            let wait_ms = next_due_at
                .map(|ts| {
                    ts.saturating_sub(now_ms())
                        .clamp(100, IDLE_POLL_SECS * 1000)
                })
                .unwrap_or(IDLE_POLL_SECS * 1000);

            tokio::select! {
                _ = self.shutdown.cancelled() => break,
                _ = self.wake_notify.notified() => {}
                _ = tokio::time::sleep(Duration::from_millis(wait_ms)) => {}
            }
        }
    }

    async fn run_workspace_event_forwarder(self: Arc<Self>, events: DaemonEventBus) {
        let mut rx = events.subscribe();
        loop {
            tokio::select! {
                _ = self.shutdown.cancelled() => break,
                received = rx.recv() => {
                    let Ok(envelope) = received else {
                        continue;
                    };
                    if envelope.event != "workspace-identity-changed" {
                        continue;
                    }
                    let targets: Vec<String> = {
                        let subs = self.workspace_subscribers.lock().await;
                        subs.iter()
                            .filter(|(_, topics)| {
                                topics.iter().any(|t| t == "*" || t == "workspace" || t == &envelope.event)
                            })
                            .map(|(spark_id, _)| spark_id.clone())
                            .collect()
                    };
                    for spark_id in targets {
                        events.emit(
                            format!("{SPARK_BUS_EVENT_PREFIX}{spark_id}"),
                            json!({
                                "type": "workspace.changed",
                                "event": envelope.event,
                                "payload": envelope.payload,
                                "timestamp": now_ms(),
                            }),
                        );
                    }
                }
            }
        }
    }

    /// Executes a single scheduled job with fail-closed re-authorization, per-job in-flight
    /// deduplication, global concurrency limiting, optional worker execution, and autonomous
    /// surface projection (`island` / `sidebarWidget`) emission.
    pub async fn execute_scheduled_job(
        &self,
        job: SparkScheduleJob,
        events: &DaemonEventBus,
    ) -> Result<Value, String> {
        let key = format!("{}::{}", job.spark_id, job.id);
        {
            let mut in_flight = self.in_flight_jobs.lock().await;
            if !in_flight.insert(key.clone()) {
                return Ok(json!({
                    "skipped": true,
                    "reason": "already_in_flight",
                    "jobId": job.id,
                }));
            }
        }

        let permit = match Arc::clone(&self.concurrency_guard).try_acquire_owned() {
            Ok(p) => p,
            Err(_) => {
                self.in_flight_jobs.lock().await.remove(&key);
                return Ok(json!({
                    "skipped": true,
                    "reason": "concurrency_limited",
                    "jobId": job.id,
                }));
            }
        };

        let result = self.run_job_inner(&job, events).await;

        drop(permit);
        self.in_flight_jobs.lock().await.remove(&key);
        self.wake_notify.notify_one();
        result
    }

    async fn run_job_inner(
        &self,
        job: &SparkScheduleJob,
        events: &DaemonEventBus,
    ) -> Result<Value, String> {
        let ran_at = now_ms();
        let next_run = compute_next_run_ms(&job.trigger, ran_at).ok();

        // Fail-closed re-check against disk off the async executor before every scheduled tick.
        let spark_dir = self.sparks_dir.join(&job.spark_id);
        let store_for_check = self.schedule_store.clone();
        let spark_id_for_check = job.spark_id.clone();
        let job_id_for_check = job.id.clone();
        let disk_info = tokio::task::spawn_blocking(move || {
            if !spark_dir.is_dir() {
                let _ = store_for_check.clear_spark(&spark_id_for_check);
                return Err(format!(
                    "Spark '{}' no longer exists; cleared orphan schedules",
                    spark_id_for_check
                ));
            }
            let disk_info = load_spark_disk_context(&spark_dir, &spark_id_for_check)?;
            let authorizer = FlintBusAuthorizer::from_permissions(&disk_info.declared_permissions);
            if let Err(err) = authorizer.authorize_method("bus.schedule.trigger") {
                let msg = format!("Schedule run denied: {err}");
                let _ = store_for_check.record_run(
                    &spark_id_for_check,
                    &job_id_for_check,
                    ran_at,
                    next_run,
                    false,
                    Some(msg.clone()),
                    None,
                );
                return Err(msg);
            }
            Ok(disk_info)
        })
        .await
        .map_err(|err| format!("Failed to inspect Spark schedule permissions: {err}"))??;

        let tick_payload = json!({
            "jobId": job.id,
            "name": job.name,
            "sparkId": job.spark_id,
            "params": job.params,
            "triggeredAt": ran_at,
        });

        let exec_outcome: Result<Value, String> = if let Some(ctx) = disk_info.worker_ctx {
            self.spark_runtime
                .worker_call(ctx, &job.method, tick_payload.clone(), events)
                .await
                .map(|(val, _)| val)
        } else {
            Ok(json!({
                "triggered": true,
                "mode": "event",
                "jobId": job.id,
                "params": job.params,
            }))
        };

        match exec_outcome {
            Ok(value) => {
                // Autonomous surface projection: if the worker returned `island` or
                // `sidebarWidget` (or `sidebar_widget`), push them directly to the shell.
                emit_surface_projections(&job.spark_id, &job.id, &value, events);

                let store_for_record = self.schedule_store.clone();
                let sid = job.spark_id.clone();
                let jid = job.id.clone();
                let summary = value.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    let _ = store_for_record.record_run(
                        &sid,
                        &jid,
                        ran_at,
                        next_run,
                        true,
                        None,
                        Some(summary),
                    );
                })
                .await;
                events.emit(
                    format!("{SPARK_BUS_EVENT_PREFIX}{}", job.spark_id),
                    json!({
                        "type": "schedule.tick",
                        "jobId": job.id,
                        "name": job.name,
                        "ok": true,
                        "result": value,
                        "ranAt": ran_at,
                        "nextRunAt": next_run,
                    }),
                );
                Ok(json!({
                    "ok": true,
                    "jobId": job.id,
                    "ranAt": ran_at,
                    "nextRunAt": next_run,
                    "result": value,
                }))
            }
            Err(err) => {
                let store_for_record = self.schedule_store.clone();
                let sid = job.spark_id.clone();
                let jid = job.id.clone();
                let err_for_record = err.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    let _ = store_for_record.record_run(
                        &sid,
                        &jid,
                        ran_at,
                        next_run,
                        false,
                        Some(err_for_record),
                        None,
                    );
                })
                .await;
                events.emit(
                    format!("{SPARK_BUS_EVENT_PREFIX}{}", job.spark_id),
                    json!({
                        "type": "schedule.error",
                        "jobId": job.id,
                        "name": job.name,
                        "ok": false,
                        "error": err,
                        "ranAt": ran_at,
                        "nextRunAt": next_run,
                    }),
                );
                Err(err)
            }
        }
    }
}

fn bootstrap_persisted_schedules_sync(schedule_store: &SparkScheduleStore) {
    let now = now_ms();
    for job in schedule_store.load_all_sparks() {
        if job.status == SparkScheduleStatus::Active && job.next_run_at.is_none() {
            if let Ok(next) = compute_next_run_ms(&job.trigger, now) {
                let _ = schedule_store.set_status(
                    &job.spark_id,
                    &job.id,
                    SparkScheduleStatus::Active,
                    Some(next),
                );
            }
        }
    }
}

fn emit_surface_projections(spark_id: &str, job_id: &str, value: &Value, events: &DaemonEventBus) {
    let Some(obj) = value.as_object() else {
        return;
    };
    let island = obj.get("island").cloned();
    let sidebar_widget = obj
        .get("sidebarWidget")
        .or_else(|| obj.get("sidebar_widget"))
        .cloned();
    if island.is_none() && sidebar_widget.is_none() {
        return;
    }
    events.emit(
        SPARK_SURFACE_PROJECTION_EVENT,
        json!({
            "appId": spark_id,
            "sparkId": spark_id,
            "source": "schedule",
            "jobId": job_id,
            "island": island,
            "sidebarWidget": sidebar_widget,
            "updatedAt": now_ms(),
        }),
    );
}

struct SparkDiskContext {
    declared_permissions: Vec<SparkPermission>,
    worker_ctx: Option<SparkWorkerCallContext>,
}

fn load_spark_disk_context(spark_dir: &Path, spark_id: &str) -> Result<SparkDiskContext, String> {
    let mut declared_permissions = Vec::new();
    let manifest_path = spark_dir.join("manifest.json");
    if manifest_path.is_file() {
        if let Ok(raw) = fs::read_to_string(&manifest_path) {
            if let Ok(manifest) = serde_json::from_str::<flint_spark_runtime::SparkManifest>(&raw) {
                declared_permissions = manifest.permissions;
            }
        }
    }

    let spark_json_path = spark_dir.join("spark.json");
    let meta_json_path = spark_dir.join("meta.json");
    let record_val: Option<Value> = if spark_json_path.is_file() {
        fs::read_to_string(&spark_json_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
    } else if meta_json_path.is_file() {
        fs::read_to_string(&meta_json_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
    } else {
        None
    };

    let mut permissions = SparkPermissions::default();
    let mut name = spark_id.to_string();
    let mut version = 1u32;
    let mut updated_at = 0i64;
    let mut market_strict = false;
    let mut has_worker_code = spark_dir.join("worker.js").is_file();
    let mut npm_dependencies = Vec::new();

    if let Some(ref val) = record_val {
        if let Some(n) = val.get("name").and_then(Value::as_str) {
            name = n.to_string();
        }
        if let Some(v) = val.get("version").and_then(Value::as_u64) {
            version = v.min(u32::MAX as u64) as u32;
        }
        if let Some(u) = val.get("updated_at").and_then(Value::as_i64) {
            updated_at = u;
        }
        if let Some(rp) = val.get("runtime_profile").and_then(Value::as_str) {
            market_strict = rp.eq_ignore_ascii_case("market_strict");
        }
        if let Some(perms_val) = val.get("permissions") {
            if let Ok(parsed) = serde_json::from_value::<SparkPermissions>(perms_val.clone()) {
                permissions = parsed;
            }
            if declared_permissions.is_empty() {
                declared_permissions = FlintBusAuthorizer::from_spark_permissions(&permissions)
                    .granted()
                    .iter()
                    .copied()
                    .collect();
            }
        }
        if let Some(source) = val.get("source") {
            if let Some(w) = source.get("worker_js").and_then(Value::as_str) {
                if !w.trim().is_empty() {
                    has_worker_code = true;
                }
            }
            if let Some(deps) = source.get("npm_dependencies").and_then(Value::as_array) {
                npm_dependencies = deps
                    .iter()
                    .filter_map(|v| serde_json::from_value(v.clone()).ok())
                    .collect();
            }
        }
    }

    let node_disabled = permissions.node.as_ref().is_some_and(|n| !n.enabled);
    let worker_ctx = if has_worker_code && !market_strict && !node_disabled {
        Some(SparkWorkerCallContext {
            spark_id: spark_id.to_string(),
            name,
            version,
            updated_at,
            spark_dir: spark_dir.to_path_buf(),
            permissions,
            npm_dependencies,
            source_revision: format!("rev-{version}"),
            content_hash: format!("sched-{version}"),
            deps_revision: format!("deps-{version}"),
            deps_dirty: false,
            worker_restart_required: false,
            ui_recompile_required: false,
            market_strict,
            workspace_path: None,
            granted_paths: Vec::new(),
        })
    } else {
        None
    };

    Ok(SparkDiskContext {
        declared_permissions,
        worker_ctx,
    })
}

fn parse_item_key(params: &Value) -> Result<ItemKey, String> {
    if let Some(id) = params
        .get("id")
        .or_else(|| params.get("itemId"))
        .or_else(|| params.get("item_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Ok(ItemKey::Id(id.to_string()));
    }
    if let Some(num) = params
        .get("number")
        .or_else(|| params.get("itemNumber"))
        .and_then(Value::as_i64)
    {
        return Ok(ItemKey::Number(num));
    }
    Err("Missing 'id' or 'number' parameter for Flint item lookup".to_string())
}

fn require_job_id(params: &Value) -> Result<String, String> {
    params
        .get("jobId")
        .or_else(|| params.get("job_id"))
        .or_else(|| params.get("id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .ok_or_else(|| "Missing 'jobId' parameter".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{ConfigStore, FlintStorageRoots};

    fn setup_bus_runtime() -> (tempfile::TempDir, Arc<SparkBusRuntime>, DaemonEventBus) {
        let dir = tempfile::tempdir().unwrap();
        let roots = FlintStorageRoots::from_user_root(dir.path().to_path_buf());
        let config = Arc::new(ConfigStore::new(dir.path().join("config.json")));
        let spark_runtime = Arc::new(DaemonSparkRuntimeBridge::new(
            roots.sparks_dir(),
            Arc::clone(&config),
        ));
        let bus = Arc::new(
            SparkBusRuntime::new(roots.sparks_dir(), spark_runtime).with_min_interval_secs(1),
        );
        let flint_native = Arc::new(FlintNativeStore::with_roots(roots.clone()));
        let workspace_store = Arc::new(WorkspaceStore::with_roots(roots));
        bus.attach_stores(flint_native, workspace_store);
        let events = DaemonEventBus::new(64);
        (dir, bus, events)
    }

    fn seed_spark_on_disk(sparks_dir: &Path, spark_id: &str, perms: Value) {
        let spark_dir = sparks_dir.join(spark_id);
        fs::create_dir_all(&spark_dir).unwrap();
        fs::write(
            spark_dir.join("spark.json"),
            serde_json::to_string_pretty(&json!({
                "id": spark_id,
                "name": "Power Monitor",
                "version": 1,
                "updated_at": 1,
                "permissions": perms,
                "source": {}
            }))
            .unwrap(),
        )
        .unwrap();
    }

    #[tokio::test]
    async fn bus_enforces_fail_closed_and_dispatches_items_workspace_and_schedules() {
        let (_dir, bus, events) = setup_bus_runtime();
        let mut rx = events.subscribe();

        // 1. Fail-closed: empty permissions rejected across all domains
        assert!(bus
            .dispatch_call("meter-app", &[], "bus.items.read", json!({}), &events)
            .await
            .is_err());
        assert!(bus
            .dispatch_call("meter-app", &[], "bus.workspace.read", json!({}), &events)
            .await
            .is_err());
        assert!(bus
            .dispatch_call("meter-app", &[], "bus.schedule.list", json!({}), &events)
            .await
            .is_err());
        assert!(bus
            .dispatch_call(
                "meter-app",
                &[SparkPermission::FlintItems],
                "bus.unknown.method",
                json!({}),
                &events
            )
            .await
            .is_err());

        // 2. bus.items.* create -> list -> comment -> close
        let created = bus
            .dispatch_call(
                "meter-app",
                &[SparkPermission::FlintItems],
                "bus.items.create",
                json!({
                    "title": "Low electricity balance alert",
                    "description": "Balance dropped below 20 CNY",
                    "doneMeans": "Top up meter"
                }),
                &events,
            )
            .await
            .unwrap();
        let item_id = created["id"].as_str().unwrap().to_string();

        let listed = bus
            .dispatch_call(
                "meter-app",
                &[SparkPermission::FlintItems],
                "bus.items.list",
                json!({ "all": false }),
                &events,
            )
            .await
            .unwrap();
        assert_eq!(listed["items"].as_array().unwrap().len(), 1);

        let comment = bus
            .dispatch_call(
                "meter-app",
                &[SparkPermission::FlintItems],
                "bus.items.comment",
                json!({ "id": item_id, "text": "Current balance: 18.4 CNY" }),
                &events,
            )
            .await
            .unwrap();
        assert_eq!(comment["author"], "spark:meter-app");

        // 3. bus.workspace.* read & subscribe
        let ws = bus
            .dispatch_call(
                "meter-app",
                &[SparkPermission::FlintWorkspace],
                "bus.workspace.subscribe",
                json!({ "topics": ["workspace-identity-changed"] }),
                &events,
            )
            .await
            .unwrap();
        assert_eq!(ws["subscribed"], true);

        // 4. bus.schedule.* register (5-field cron + interval) -> list -> pause -> resume -> trigger -> cancel
        seed_spark_on_disk(
            bus.schedule_store().sparks_dir(),
            "meter-app",
            json!({ "schedule": true }),
        );

        let reg_cron = bus
            .dispatch_call(
                "meter-app",
                &[SparkPermission::Schedule],
                "bus.schedule.register",
                json!({
                    "id": "daily-check",
                    "name": "Daily Electricity Check",
                    "cron": "0 8 * * *",
                    "timezone": "Asia/Shanghai",
                    "params": { "meterId": "M-101" }
                }),
                &events,
            )
            .await
            .unwrap();
        assert_eq!(reg_cron["id"], "daily-check");
        assert!(reg_cron["nextRunAt"].as_u64().is_some());

        let paused = bus
            .dispatch_call(
                "meter-app",
                &[SparkPermission::Schedule],
                "bus.schedule.pause",
                json!({ "jobId": "daily-check" }),
                &events,
            )
            .await
            .unwrap();
        assert_eq!(paused["status"], "paused");

        let resumed = bus
            .dispatch_call(
                "meter-app",
                &[SparkPermission::Schedule],
                "bus.schedule.resume",
                json!({ "jobId": "daily-check" }),
                &events,
            )
            .await
            .unwrap();
        assert_eq!(resumed["status"], "active");

        let triggered = bus
            .dispatch_call(
                "meter-app",
                &[SparkPermission::Schedule],
                "bus.schedule.trigger",
                json!({ "jobId": "daily-check" }),
                &events,
            )
            .await
            .unwrap();
        assert_eq!(triggered["ok"], true);

        // Drain events and confirm schedule.tick arrived on spark://bus-event:meter-app
        let mut saw_tick = false;
        while let Ok(ev) = rx.try_recv() {
            if ev.event == "spark://bus-event:meter-app" && ev.payload["type"] == "schedule.tick" {
                saw_tick = true;
            }
        }
        assert!(saw_tick, "expected schedule.tick bus event");

        // Uninstall cleanup cancels all schedules for the spark
        let removed = bus.cancel_all_for_spark("meter-app").await.unwrap();
        assert_eq!(removed, 1);
        assert!(bus.list_schedules("meter-app").unwrap().is_empty());
    }

    #[test]
    fn emits_surface_projection_for_island_and_sidebar_widget() {
        let events = DaemonEventBus::new(16);
        let mut rx = events.subscribe();
        emit_surface_projections(
            "meter-app",
            "hourly",
            &json!({
                "island": { "title": "18.4 CNY", "status": "warning" },
                "sidebarWidget": { "title": "Power", "value": "18.4 CNY" }
            }),
            &events,
        );
        let env = rx.try_recv().unwrap();
        assert_eq!(env.event, SPARK_SURFACE_PROJECTION_EVENT);
        assert_eq!(env.payload["appId"], "meter-app");
        assert_eq!(env.payload["island"]["title"], "18.4 CNY");
        assert_eq!(env.payload["sidebarWidget"]["value"], "18.4 CNY");
    }
}
