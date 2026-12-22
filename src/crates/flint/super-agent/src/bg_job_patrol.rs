//! Pure projection and alert-shaping logic for host-managed background jobs
//! bound to delegation sessions.
//!
//! Lane 1 contract: the daemon runtime (Lane 2, `daemon-rpc`) owns the
//! background job registry, builds [`DelegationBgJobPatrolInput`] snapshots,
//! and feeds them to `SuperAgentCoordinator::patrol_active_bg_jobs` (sync +
//! alerts) and `attach_active_jobs` (overview projection). Everything here is
//! a pure function of its inputs so boundary behavior is unit-testable
//! without a database.
use std::collections::HashMap;

use serde_json::json;

use crate::types::{
    clamp_single_line, BgJobPatrolConfig, DelegationActiveJobView, DelegationBgJobPatrolInput,
    DelegationRecord, ProactiveAlert, ProactiveAlertKind, ProactiveAlertStatus,
    BG_JOB_OUTPUT_LINE_MAX_CHARS,
};

/// Dedup-key prefix shared by every background-job alert.
pub const BG_JOB_ALERT_DEDUP_PREFIX: &str = "stalled_bg_job:";
/// Dedup tag for the per-delegation consecutive-failure alert.
pub const BG_JOB_FAILURES_DEDUP_TAG: &str = "failures:";

/// Dedup key of the per-job stall alert for one delegation session.
pub fn bg_job_stalled_dedup_key(delegation_id: &str, job_id: &str) -> String {
    format!("{BG_JOB_ALERT_DEDUP_PREFIX}{delegation_id}:{job_id}")
}

/// Dedup key of the per-delegation consecutive-failure alert.
pub fn bg_job_failures_dedup_key(delegation_id: &str) -> String {
    format!("{BG_JOB_ALERT_DEDUP_PREFIX}{BG_JOB_FAILURES_DEDUP_TAG}{delegation_id}")
}

/// Extracts the delegation id from a background-job alert dedup suffix
/// (everything after [`BG_JOB_ALERT_DEDUP_PREFIX`]). Delegation ids never
/// contain `:`, so the first segment of a per-job key is the delegation.
pub fn bg_job_dedup_delegation_id(suffix: &str) -> Option<&str> {
    if let Some(rest) = suffix.strip_prefix(BG_JOB_FAILURES_DEDUP_TAG) {
        return Some(rest);
    }
    suffix.split(':').next().filter(|s| !s.is_empty())
}

fn job_display_title(job: &DelegationActiveJobView) -> &str {
    if job.title.trim().is_empty() {
        &job.job_id
    } else {
        &job.title
    }
}

fn cwd_hint_suffix(input: &DelegationBgJobPatrolInput) -> String {
    match input.cwd_mismatch_hint.as_deref() {
        Some(hint) if !hint.trim().is_empty() => format!(" Cwd hint: {hint}."),
        _ => String::new(),
    }
}

fn push_optional_field(action: &mut serde_json::Value, key: &str, value: &Option<String>) {
    if let Some(v) = value.as_deref() {
        if !v.trim().is_empty() {
            action[key] = json!(v);
        }
    }
}

/// Desired `stalled_bg_job` alert set for the current host snapshot:
/// one warning per running-but-silent job (dedup key embeds the job id) plus
/// at most one consecutive-failure alert per delegation session. Identical
/// snapshots yield identical dedup keys, so the store's dedup-key upsert keeps
/// repeated patrol rounds idempotent. Terminal or healthy jobs contribute no
/// alert, which is exactly what lets stale alerts auto-resolve.
pub fn build_bg_job_alerts(
    inputs: &[DelegationBgJobPatrolInput],
    cfg: &BgJobPatrolConfig,
    created_at: &str,
    cooldown_until: &str,
) -> Vec<ProactiveAlert> {
    let mut alerts = Vec::new();
    for input in inputs {
        if input.delegation_id.is_empty() {
            continue;
        }
        for job in &input.jobs {
            let job = job.clone().sanitized();
            let running = job.status.eq_ignore_ascii_case("running");
            let silent = job.silent_secs >= cfg.stalled_silent_threshold_secs;
            if !running || !(job.stalled || silent) || job.job_id.is_empty() {
                continue;
            }
            let display = job_display_title(&job).to_string();
            let mut action = json!({
                "action": "inspect_bg_job",
                "delegationId": input.delegation_id,
                "jobId": job.job_id,
                "jobTitle": display,
                "silentSecs": job.silent_secs,
            });
            push_optional_field(&mut action, "missionId", &input.mission_id);
            push_optional_field(&mut action, "cwdMismatchHint", &input.cwd_mismatch_hint);
            alerts.push(ProactiveAlert {
                id: format!("alt_bg_{}_{})", input.delegation_id, job.job_id),
                kind: ProactiveAlertKind::StalledBgJob,
                dedup_key: bg_job_stalled_dedup_key(&input.delegation_id, &job.job_id),
                severity: "warning".to_string(),
                title: format!("Background job stalled: {display}"),
                summary: format!(
                    "Delegation {} background job {} ('{}') has had no output for {}s (threshold {}s). Status: {}. Latest output: {}.{}",
                    input.delegation_id,
                    job.job_id,
                    display,
                    job.silent_secs,
                    cfg.stalled_silent_threshold_secs,
                    job.status,
                    job.last_output_line.as_deref().unwrap_or("(no output yet)"),
                    cwd_hint_suffix(input),
                ),
                related_assistant_ids: Vec::new(),
                related_item_ids: Vec::new(),
                requires_user_approval: false,
                draft_action: Some(action),
                status: ProactiveAlertStatus::Active,
                created_at: created_at.to_string(),
                cooldown_until: cooldown_until.to_string(),
            });
        }
        if input.recent_consecutive_failures >= cfg.consecutive_failures_threshold {
            // The host appends finished jobs, so the list tail is the most
            // recent finish; the summary degrades gracefully when absent.
            let most_recent = input.jobs.last().map(|job| {
                let job = job.clone().sanitized();
                format!(
                    "{} (status {})",
                    job_display_title(&job),
                    if job.status.is_empty() { "unknown" } else { &job.status }
                )
            }).unwrap_or_else(|| "unknown job".to_string());
            let mut action = json!({
                "action": "inspect_bg_job_failures",
                "delegationId": input.delegation_id,
                "consecutiveFailures": input.recent_consecutive_failures,
            });
            push_optional_field(&mut action, "missionId", &input.mission_id);
            push_optional_field(&mut action, "cwdMismatchHint", &input.cwd_mismatch_hint);
            alerts.push(ProactiveAlert {
                id: format!("alt_bg_fail_{}", input.delegation_id),
                kind: ProactiveAlertKind::StalledBgJob,
                dedup_key: bg_job_failures_dedup_key(&input.delegation_id),
                severity: "warning".to_string(),
                title: format!(
                    "Background jobs failed {} time(s) in a row",
                    input.recent_consecutive_failures
                ),
                summary: format!(
                    "Delegation {} background jobs failed {} consecutive time(s) (threshold {}). Most recent finish: {}.{}",
                    input.delegation_id,
                    input.recent_consecutive_failures,
                    cfg.consecutive_failures_threshold,
                    most_recent,
                    cwd_hint_suffix(input),
                ),
                related_assistant_ids: Vec::new(),
                related_item_ids: Vec::new(),
                requires_user_approval: false,
                draft_action: Some(action),
                status: ProactiveAlertStatus::Active,
                created_at: created_at.to_string(),
                cooldown_until: cooldown_until.to_string(),
            });
        }
    }
    alerts
}

/// Attaches the host's background-job snapshot to the matching delegation
/// records of any projection (typically `SuperAgentOverview::delegations`).
/// Output lines are sanitized here so the wire view never carries unbounded
/// job text. Inputs whose delegation is absent are ignored.
pub fn attach_active_jobs(
    delegations: &mut [DelegationRecord],
    inputs: &[DelegationBgJobPatrolInput],
) {
    if inputs.is_empty() || delegations.is_empty() {
        return;
    }
    let mut by_delegation: HashMap<&str, Vec<DelegationActiveJobView>> =
        HashMap::with_capacity(inputs.len());
    for input in inputs {
        if input.delegation_id.is_empty() || input.jobs.is_empty() {
            continue;
        }
        by_delegation
            .entry(input.delegation_id.as_str())
            .or_default()
            .extend(input.jobs.iter().cloned().map(DelegationActiveJobView::sanitized));
    }
    for delegation in delegations.iter_mut() {
        if let Some(jobs) = by_delegation.remove(delegation.delegation_id.as_str()) {
            delegation.active_jobs = jobs;
        }
    }
}

/// Convenience alias so callers express the guard rail without importing the
/// raw constant.
pub fn clamp_job_output_line(raw: &str) -> String {
    clamp_single_line(raw, BG_JOB_OUTPUT_LINE_MAX_CHARS)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{
        now_rfc3339, DelegationStatus, DEFAULT_BG_JOB_CONSECUTIVE_FAILURES,
    };

    fn input(
        delegation_id: &str,
        jobs: Vec<DelegationActiveJobView>,
    ) -> DelegationBgJobPatrolInput {
        DelegationBgJobPatrolInput {
            delegation_id: delegation_id.to_string(),
            jobs,
            ..Default::default()
        }
    }

    fn running_job(job_id: &str, silent_secs: u64) -> DelegationActiveJobView {
        DelegationActiveJobView {
            job_id: job_id.to_string(),
            title: format!("job {job_id}"),
            status: "running".to_string(),
            started_at: "2026-01-01T00:00:00Z".to_string(),
            silent_secs,
            ..Default::default()
        }
    }

    fn delegation_record(delegation_id: &str) -> DelegationRecord {
        DelegationRecord {
            delegation_id: delegation_id.to_string(),
            mission_id: "mission".to_string(),
            target_assistant_id: "lead".to_string(),
            target_workspace_id: None,
            project_workspace_id: None,
            session_id: None,
            turn_id: None,
            engine: None,
            reused_session: false,
            status: DelegationStatus::Running,
            title: "release".to_string(),
            summary: String::new(),
            last_report: None,
            execution: Default::default(),
            progress: None,
            active_jobs: Vec::new(),
            created_at: now_rfc3339(),
            updated_at: now_rfc3339(),
        }
    }

    #[test]
    fn dedup_keys_round_trip_through_the_parser() {
        assert_eq!(
            bg_job_dedup_delegation_id("dlg_x:job_y"),
            Some("dlg_x"),
            "per-job keys expose the delegation as the first segment"
        );
        assert_eq!(
            bg_job_dedup_delegation_id("failures:dlg_x"),
            Some("dlg_x"),
            "failure keys tag the delegation explicitly"
        );
        assert_eq!(bg_job_dedup_delegation_id(""), None);
        assert_eq!(
            bg_job_stalled_dedup_key("dlg_x", "job_y"),
            "stalled_bg_job:dlg_x:job_y"
        );
        assert_eq!(
            bg_job_failures_dedup_key("dlg_x"),
            "stalled_bg_job:failures:dlg_x"
        );
    }

    #[test]
    fn silent_running_jobs_surface_one_alert_each_and_terminals_do_not() {
        let cfg = BgJobPatrolConfig::default();
        let mut terminal = running_job("job_2", u64::MAX);
        terminal.stalled = true;
        terminal.status = "completed".to_string();
        let alerts = build_bg_job_alerts(
            &[
                input(
                    "dlg_a",
                    vec![
                        running_job("job_1", cfg.stalled_silent_threshold_secs),
                        terminal,
                        running_job("job_3", 3),
                    ],
                ),
                input("", vec![running_job("job_4", u64::MAX)]),
            ],
            &cfg,
            "2026-01-01T00:00:00Z",
            "2026-01-01T00:05:00Z",
        );
        assert_eq!(alerts.len(), 1, "only the silent running job alerts");
        assert_eq!(alerts[0].kind, ProactiveAlertKind::StalledBgJob);
        assert_eq!(alerts[0].dedup_key, "stalled_bg_job:dlg_a:job_1");
        assert_eq!(alerts[0].severity, "warning");
        assert!(!alerts[0].requires_user_approval);
        assert_eq!(
            alerts[0].summary,
            "Delegation dlg_a background job job_1 ('job job_1') has had no output for 180s (threshold 180s). Status: running. Latest output: (no output yet).",
            "the silent_secs == threshold boundary must trigger"
        );
    }

    #[test]
    fn stalled_flag_alerts_even_below_the_silence_threshold() {
        let cfg = BgJobPatrolConfig::default();
        let mut job = running_job("job_1", 3);
        job.stalled = true;
        let alerts = build_bg_job_alerts(&[input("dlg_a", vec![job])], &cfg, "t", "c");
        assert_eq!(alerts.len(), 1);
        assert_eq!(alerts[0].dedup_key, "stalled_bg_job:dlg_a:job_1");
    }

    #[test]
    fn failure_alerts_respect_the_threshold_and_summarize_the_last_finish() {
        let cfg = BgJobPatrolConfig::default();
        let mut below = input(
            "dlg_a",
            vec![DelegationActiveJobView {
                status: "failed".to_string(),
                ..running_job("job_1", 0)
            }],
        );
        below.recent_consecutive_failures = DEFAULT_BG_JOB_CONSECUTIVE_FAILURES.saturating_sub(1);
        assert!(
            build_bg_job_alerts(&[below], &cfg, "t", "c").is_empty(),
            "failures below the threshold must stay silent"
        );

        let mut failing = input(
            "dlg_a",
            vec![DelegationActiveJobView {
                status: "failed".to_string(),
                ..running_job("job_9", 0)
            }],
        );
        failing.recent_consecutive_failures = 2;
        failing.cwd_mismatch_hint = Some("cwd outside workspace".to_string());
        let alerts = build_bg_job_alerts(&[failing], &cfg, "t", "c");
        assert_eq!(alerts.len(), 1);
        assert_eq!(alerts[0].dedup_key, "stalled_bg_job:failures:dlg_a");
        assert!(
            alerts[0].summary.contains("2 consecutive time(s)")
                && alerts[0].summary.contains("job job_9 (status failed)")
                && alerts[0].summary.contains("Cwd hint: cwd outside workspace."),
            "failure alert should name the latest finish and the cwd hint: {}",
            alerts[0].summary
        );
    }

    #[test]
    fn tail_lines_are_clamped_before_they_reach_alerts_or_the_wire() {
        let long = "长".repeat(BG_JOB_OUTPUT_LINE_MAX_CHARS + 40);
        let mut job = running_job("job_1", u64::MAX);
        job.last_output_line = Some(format!("{long}\nsecond line"));
        let cfg = BgJobPatrolConfig::default();
        let alerts = build_bg_job_alerts(&[input("dlg_a", vec![job.clone()])], &cfg, "t", "c");
        let clamped = clamp_single_line(&format!("{long}\nsecond line"), BG_JOB_OUTPUT_LINE_MAX_CHARS);
        assert_eq!(
            clamped.chars().count(),
            BG_JOB_OUTPUT_LINE_MAX_CHARS + 1,
            "240 chars plus the ellipsis"
        );
        assert!(clamped.ends_with('…'));
        assert!(!clamped.contains("second line"), "only the first line survives");
        assert!(
            alerts[0].summary.contains(&clamped),
            "the summary embeds the clamped tail line"
        );
        let sanitized = job.clone().sanitized().last_output_line.unwrap();
        assert_eq!(sanitized, clamped, "sanitized() matches the clamp helper");
        let resanitized = job.sanitized().sanitized().last_output_line.unwrap();
        assert_eq!(resanitized, sanitized, "the clamp must be idempotent");
    }

    #[test]
    fn attach_active_jobs_projects_snapshots_onto_matching_delegations() {
        let long = "x".repeat(BG_JOB_OUTPUT_LINE_MAX_CHARS * 2);
        let mut job = running_job("job_1", 1);
        job.last_output_line = Some(long.clone());
        let mut delegations = vec![
            delegation_record("dlg_a"),
            delegation_record("dlg_b"),
        ];
        attach_active_jobs(
            &mut delegations,
            &[
                input("dlg_a", vec![job, running_job("job_2", 2)]),
                input("dlg_missing", vec![running_job("job_3", 3)]),
                input("dlg_b", vec![]),
            ],
        );
        let attached = &delegations[0].active_jobs;
        assert_eq!(attached.len(), 2, "both jobs of dlg_a are projected");
        assert_eq!(attached[0].job_id, "job_1");
        let line = attached[0].last_output_line.as_deref().unwrap();
        assert_eq!(
            line.chars().count(),
            BG_JOB_OUTPUT_LINE_MAX_CHARS + 1,
            "wire projection carries the sanitized 240-char tail line plus ellipsis"
        );
        assert!(line.ends_with('…'));
        assert!(
            delegations[1].active_jobs.is_empty(),
            "empty job lists must not project"
        );
    }
}
