//! Per-Spark isolated schedule persistence for autonomous background execution.
//!
//! Each Spark stores its own `schedules.json` under `<sparks_dir>/<spark_id>/schedules.json`.
//! The runtime kernel owns the persistent model, validation, limits, and atomic disk I/O;
//! the daemon host (`flint-daemon-rpc`) drives the timer loop and invokes Spark workers/callbacks.

use crate::json_file::{read_optional_json_sync, update_locked_json_sync};
use crate::types::{now_ms, validate_spark_id};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

pub const SPARK_SCHEDULE_FILE_VERSION: u32 = 1;
pub const SPARK_SCHEDULE_FILE_NAME: &str = "schedules.json";
pub const MAX_SCHEDULES_PER_SPARK: usize = 16;
pub const MIN_SCHEDULE_INTERVAL_SECS: u64 = 10;
pub const MAX_SCHEDULE_ID_LEN: usize = 64;
pub const MAX_SCHEDULE_METHOD_LEN: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SparkScheduleTrigger {
    Interval {
        #[serde(alias = "everySecs")]
        every_secs: u64,
    },
    Cron {
        expr: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        timezone: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SparkScheduleStatus {
    #[default]
    Active,
    Paused,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkScheduleJob {
    pub id: String,
    pub spark_id: String,
    pub name: String,
    pub trigger: SparkScheduleTrigger,
    #[serde(default = "default_schedule_method")]
    pub method: String,
    #[serde(default)]
    pub params: Value,
    #[serde(default)]
    pub status: SparkScheduleStatus,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default)]
    pub updated_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_run_at: Option<u64>,
    #[serde(default)]
    pub run_count: u64,
    #[serde(default)]
    pub consecutive_failures: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_result_summary: Option<Value>,
}

fn default_schedule_method() -> String {
    "onSchedule".to_string()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkScheduleFile {
    #[serde(default = "default_schedule_file_version")]
    pub version: u32,
    #[serde(default)]
    pub jobs: Vec<SparkScheduleJob>,
}

fn default_schedule_file_version() -> u32 {
    SPARK_SCHEDULE_FILE_VERSION
}

impl Default for SparkScheduleFile {
    fn default() -> Self {
        Self {
            version: SPARK_SCHEDULE_FILE_VERSION,
            jobs: Vec::new(),
        }
    }
}

pub fn validate_schedule_id(id: &str) -> Result<(), String> {
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_SCHEDULE_ID_LEN {
        return Err(format!(
            "Schedule id must be 1..={MAX_SCHEDULE_ID_LEN} characters"
        ));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err(
            "Schedule id may only contain ASCII letters, digits, '-', '_', or '.'".to_string(),
        );
    }
    Ok(())
}

pub fn validate_schedule_method(method: &str) -> Result<(), String> {
    let trimmed = method.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_SCHEDULE_METHOD_LEN {
        return Err(format!(
            "Schedule method must be 1..={MAX_SCHEDULE_METHOD_LEN} characters"
        ));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '$' | '.'))
    {
        return Err(
            "Schedule method may only contain ASCII letters, digits, '_', '$', or '.'".to_string(),
        );
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub struct SparkScheduleStore {
    sparks_dir: PathBuf,
    min_interval_secs: u64,
    max_jobs_per_spark: usize,
}

impl SparkScheduleStore {
    pub fn new(sparks_dir: PathBuf) -> Self {
        Self {
            sparks_dir,
            min_interval_secs: MIN_SCHEDULE_INTERVAL_SECS,
            max_jobs_per_spark: MAX_SCHEDULES_PER_SPARK,
        }
    }

    pub fn with_min_interval_secs(mut self, secs: u64) -> Self {
        self.min_interval_secs = secs.max(1);
        self
    }

    pub fn with_max_jobs_per_spark(mut self, max: usize) -> Self {
        self.max_jobs_per_spark = max.max(1);
        self
    }

    pub fn sparks_dir(&self) -> &Path {
        &self.sparks_dir
    }

    pub fn schedule_file_path(&self, spark_id: &str) -> Result<PathBuf, String> {
        if !validate_spark_id(spark_id) {
            return Err(format!("Invalid spark id '{spark_id}'"));
        }
        Ok(self
            .sparks_dir
            .join(spark_id)
            .join(SPARK_SCHEDULE_FILE_NAME))
    }

    pub fn list_for_spark(&self, spark_id: &str) -> Result<Vec<SparkScheduleJob>, String> {
        let path = self.schedule_file_path(spark_id)?;
        let file = read_optional_json_sync::<SparkScheduleFile>(&path)
            .map_err(|err| format!("Failed to read schedules for spark '{spark_id}': {err}"))?
            .unwrap_or_default();
        Ok(file.jobs)
    }

    /// Scans all `<sparks_dir>/*/schedules.json` files. Unreadable files are skipped
    /// (never deleted or reset) so upgrade compatibility and user data are preserved.
    pub fn load_all_sparks(&self) -> Vec<SparkScheduleJob> {
        let Ok(entries) = fs::read_dir(&self.sparks_dir) else {
            return Vec::new();
        };
        let mut all = Vec::new();
        for entry in entries.flatten() {
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            let Some(spark_id) = dir.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if !validate_spark_id(spark_id) {
                continue;
            }
            let schedule_path = dir.join(SPARK_SCHEDULE_FILE_NAME);
            if !schedule_path.is_file() {
                continue;
            }
            match read_optional_json_sync::<SparkScheduleFile>(&schedule_path) {
                Ok(Some(file)) => {
                    for mut job in file.jobs {
                        job.spark_id = spark_id.to_string();
                        all.push(job);
                    }
                }
                Ok(None) => {}
                Err(err) => {
                    log::warn!(
                        "Skipping unreadable spark schedule file {}: {}",
                        schedule_path.display(),
                        err
                    );
                }
            }
        }
        all
    }

    pub fn upsert_job(
        &self,
        spark_id: &str,
        mut job: SparkScheduleJob,
    ) -> Result<SparkScheduleJob, String> {
        let path = self.schedule_file_path(spark_id)?;
        validate_schedule_id(&job.id)?;
        validate_schedule_method(&job.method)?;
        match &job.trigger {
            SparkScheduleTrigger::Interval { every_secs } => {
                if *every_secs < self.min_interval_secs {
                    return Err(format!(
                        "Schedule interval must be at least {} seconds",
                        self.min_interval_secs
                    ));
                }
            }
            SparkScheduleTrigger::Cron { expr, .. } => {
                if expr.trim().is_empty() {
                    return Err("Cron expression must not be empty".to_string());
                }
            }
        }

        let now = now_ms();
        job.spark_id = spark_id.to_string();
        if job.name.trim().is_empty() {
            job.name = job.id.clone();
        }
        if job.created_at == 0 {
            job.created_at = now;
        }
        job.updated_at = now;

        let max_jobs = self.max_jobs_per_spark;
        let mut error_out: Option<String> = None;
        let mut stored: Option<SparkScheduleJob> = None;
        update_locked_json_sync(&path, SparkScheduleFile::default(), |file| {
            file.version = SPARK_SCHEDULE_FILE_VERSION;
            if let Some(existing) = file.jobs.iter_mut().find(|j| j.id == job.id) {
                job.created_at = existing.created_at;
                job.run_count = existing.run_count;
                job.last_run_at = existing.last_run_at;
                job.last_error = existing.last_error.clone();
                job.last_result_summary = existing.last_result_summary.clone();
                *existing = job.clone();
                stored = Some(job.clone());
            } else if file.jobs.len() >= max_jobs {
                error_out = Some(format!(
                    "Spark '{spark_id}' reached the maximum of {max_jobs} scheduled jobs"
                ));
            } else {
                file.jobs.push(job.clone());
                stored = Some(job.clone());
            }
        })
        .map_err(|err| format!("Failed to persist schedules for spark '{spark_id}': {err}"))?;

        if let Some(err) = error_out {
            return Err(err);
        }
        Ok(stored.unwrap_or(job))
    }

    pub fn set_status(
        &self,
        spark_id: &str,
        job_id: &str,
        status: SparkScheduleStatus,
        next_run_at: Option<u64>,
    ) -> Result<SparkScheduleJob, String> {
        let path = self.schedule_file_path(spark_id)?;
        let now = now_ms();
        let mut updated: Option<SparkScheduleJob> = None;
        update_locked_json_sync(&path, SparkScheduleFile::default(), |file| {
            if let Some(job) = file.jobs.iter_mut().find(|j| j.id == job_id) {
                job.status = status;
                job.updated_at = now;
                job.next_run_at = match status {
                    SparkScheduleStatus::Active => next_run_at,
                    SparkScheduleStatus::Paused => None,
                };
                if status == SparkScheduleStatus::Active {
                    job.consecutive_failures = 0;
                }
                updated = Some(job.clone());
            }
        })
        .map_err(|err| format!("Failed to update schedule '{job_id}': {err}"))?;

        updated.ok_or_else(|| format!("Schedule '{job_id}' not found for spark '{spark_id}'"))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_run(
        &self,
        spark_id: &str,
        job_id: &str,
        ran_at_ms: u64,
        next_run_at: Option<u64>,
        ok: bool,
        error: Option<String>,
        summary: Option<Value>,
    ) -> Result<Option<SparkScheduleJob>, String> {
        let path = self.schedule_file_path(spark_id)?;
        if !path.is_file() {
            return Ok(None);
        }
        let mut updated: Option<SparkScheduleJob> = None;
        update_locked_json_sync(&path, SparkScheduleFile::default(), |file| {
            if let Some(job) = file.jobs.iter_mut().find(|j| j.id == job_id) {
                job.last_run_at = Some(ran_at_ms);
                job.updated_at = ran_at_ms;
                job.run_count = job.run_count.saturating_add(1);
                if ok {
                    job.consecutive_failures = 0;
                    job.last_error = None;
                    job.last_result_summary = summary.clone();
                } else {
                    job.consecutive_failures = job.consecutive_failures.saturating_add(1);
                    job.last_error = error.clone();
                }
                if job.status == SparkScheduleStatus::Active {
                    job.next_run_at = next_run_at;
                } else {
                    job.next_run_at = None;
                }
                updated = Some(job.clone());
            }
        })
        .map_err(|err| format!("Failed to record run for schedule '{job_id}': {err}"))?;
        Ok(updated)
    }

    pub fn remove_job(&self, spark_id: &str, job_id: &str) -> Result<bool, String> {
        let path = self.schedule_file_path(spark_id)?;
        if !path.is_file() {
            return Ok(false);
        }
        let mut removed = false;
        update_locked_json_sync(&path, SparkScheduleFile::default(), |file| {
            let before = file.jobs.len();
            file.jobs.retain(|j| j.id != job_id);
            removed = file.jobs.len() != before;
        })
        .map_err(|err| format!("Failed to remove schedule '{job_id}': {err}"))?;
        Ok(removed)
    }

    pub fn clear_spark(&self, spark_id: &str) -> Result<usize, String> {
        let path = self.schedule_file_path(spark_id)?;
        if !path.is_file() {
            return Ok(0);
        }
        let count = read_optional_json_sync::<SparkScheduleFile>(&path)
            .ok()
            .flatten()
            .map(|f| f.jobs.len())
            .unwrap_or(0);
        if let Err(err) = fs::remove_file(&path) {
            if err.kind() != std::io::ErrorKind::NotFound {
                return Err(format!(
                    "Failed to remove schedule file for spark '{spark_id}': {err}"
                ));
            }
        }
        Ok(count)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample_job(spark_id: &str, id: &str, every_secs: u64) -> SparkScheduleJob {
        SparkScheduleJob {
            id: id.to_string(),
            spark_id: spark_id.to_string(),
            name: format!("Job {id}"),
            trigger: SparkScheduleTrigger::Interval { every_secs },
            method: "onSchedule".to_string(),
            params: json!({ "check": true }),
            status: SparkScheduleStatus::Active,
            created_at: 0,
            updated_at: 0,
            last_run_at: None,
            next_run_at: Some(10_000),
            run_count: 0,
            consecutive_failures: 0,
            last_error: None,
            last_result_summary: None,
        }
    }

    #[test]
    fn per_spark_schedule_persistence_limits_and_cleanup() {
        let dir = tempfile::tempdir().unwrap();
        let store = SparkScheduleStore::new(dir.path().to_path_buf()).with_max_jobs_per_spark(2);

        // Rejects too-short interval
        assert!(store
            .upsert_job("alpha", sample_job("alpha", "fast", 2))
            .is_err());

        // Persists isolated jobs per spark
        let j1 = store
            .upsert_job("alpha", sample_job("alpha", "meter", 60))
            .unwrap();
        assert_eq!(j1.spark_id, "alpha");
        let _j2 = store
            .upsert_job("alpha", sample_job("alpha", "alert", 120))
            .unwrap();
        assert!(store
            .upsert_job("alpha", sample_job("alpha", "overflow", 180))
            .is_err());

        let _b1 = store
            .upsert_job("beta", sample_job("beta", "sync", 300))
            .unwrap();

        assert_eq!(store.list_for_spark("alpha").unwrap().len(), 2);
        assert_eq!(store.list_for_spark("beta").unwrap().len(), 1);
        assert_eq!(store.load_all_sparks().len(), 3);

        // Pause / resume / record_run
        let paused = store
            .set_status("alpha", "meter", SparkScheduleStatus::Paused, None)
            .unwrap();
        assert_eq!(paused.status, SparkScheduleStatus::Paused);
        assert_eq!(paused.next_run_at, None);

        let resumed = store
            .set_status("alpha", "meter", SparkScheduleStatus::Active, Some(20_000))
            .unwrap();
        assert_eq!(resumed.status, SparkScheduleStatus::Active);
        assert_eq!(resumed.next_run_at, Some(20_000));

        let recorded = store
            .record_run(
                "alpha",
                "meter",
                20_001,
                Some(80_001),
                true,
                None,
                Some(json!({"balance": 42.5})),
            )
            .unwrap()
            .unwrap();
        assert_eq!(recorded.run_count, 1);
        assert_eq!(recorded.last_result_summary, Some(json!({"balance": 42.5})));

        // Corrupt file on another spark does not break load_all_sparks or get deleted
        let corrupt_dir = dir.path().join("gamma");
        fs::create_dir_all(&corrupt_dir).unwrap();
        let corrupt_file = corrupt_dir.join(SPARK_SCHEDULE_FILE_NAME);
        fs::write(&corrupt_file, "{not-valid-json").unwrap();
        assert_eq!(store.load_all_sparks().len(), 3);
        assert!(corrupt_file.is_file());

        // Remove and clear
        assert!(store.remove_job("alpha", "alert").unwrap());
        assert_eq!(store.list_for_spark("alpha").unwrap().len(), 1);
        assert_eq!(store.clear_spark("alpha").unwrap(), 1);
        assert!(store.list_for_spark("alpha").unwrap().is_empty());
        assert_eq!(store.list_for_spark("beta").unwrap().len(), 1);
    }
}
