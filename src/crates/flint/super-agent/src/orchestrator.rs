//! Platform-agnostic Super-Agent orchestration engine.
//!
//! Coordinates:
//! - Strict L2 -> L1 -> L0 delegation rules (forbids L1->L1 and L0->L0)
//! - Global concurrent write-worker slot cap and retry circuit breaker
//! - Squad DAG construction, dynamic reinforcement, and downstream unlock
//! - Unified L2 Approval Gate backed by a serial Merge Queue with conflict bounce-back
//! - Crash/restart/quota-outage reconciliation (`Interrupted` + one-click resume/engine swap)
//! - Proactive L2 Chief patrol with cooldown deduplication and side-effect gating

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, LazyLock};

use anyhow::{anyhow, bail, Result};
use async_trait::async_trait;
use chrono::{DateTime, Duration, Utc};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::bg_job_patrol::{
    attach_active_jobs, bg_job_dedup_delegation_id, build_bg_job_alerts,
};
use crate::memory_bridge::ChiefMemoryBridge;
use crate::store::write_scope::{
    audit_workspace_changes, audit_workspace_changes_at_oid, capture_git_tree_snapshot,
    Repository, WriteScope,
};
use crate::store::{
    require_non_empty, ActivityReceipt, AttemptCleanupTarget, SendBackCasGuard,
    SendBackTxOutcome, StallSnapshot,
    SuperAgentStore,
};
use crate::types::{
    build_chief_orchestration_prompt, builtin_subagent_templates, item_claim_key,
    normalize_reasoning_effort, normalize_service_tier, now_rfc3339, parse_review_verdict,
    resolve_effective_fast_mode, resolve_worker_engine, validate_delegation_edge,
    ActiveThreadEntry, ActiveThreadStatus, AgentTier, ApprovalDecision, ApprovalItem, ApprovalKind,
    ApprovalResolutionItem, ApprovalStatus, BatchApprovalResult, BgJobPatrolConfig,
    BgJobPatrolOutcome, CancelMissionDetailedResult, ChiefConfig, ChiefConfigPatch,
    DelegationBgJobPatrolInput, DelegationRecord, DelegationSettlement, DelegationStatus,
    DigestCategory, DismissAlertsResult, DispatchMissionRequest, DispatchMissionResult,
    GitTreeSnapshot, HandoffOutcome, LaunchWorkflowDraftResult, MergeReview, MissionArtifact,
    MissionKind, MissionRecord, MissionStatus, MissionVerifyEvidence, NoSessionWakeJobs,
    ProactiveAlert, ProactiveAlertKind, ProactiveAlertStatus, RecordMissionArtifactRequest,
    RedoMissionRequest, ReinforceSquadRequest, ResumeWorkerRequest, ReviewVerdict,
    SendBackMissionRequest, SendBackMissionResult, SessionReusePolicy, SessionWakeJobProbe,
    SubagentTemplate, SuperAgentOverview, UpsertWorkflowDraftRequest, WorkerHandoff,
    WorkerMandate, WorkerRunRecord, WorkerRunStatus, WorkflowDraftRecord, WorkflowDraftStatus,
    WorkflowDraftStep, WriteScopeAudit, WriteScopeViolation, WriteScopeViolationKind,
    DEFAULT_SEND_BACK_LIMIT, DEFAULT_WORKFLOW_MAX_ROUNDS,
};

#[derive(Debug, Clone)]
pub struct MergeRequest {
    pub approval_id: String,
    pub mission_id: String,
    pub worker_id: String,
    pub lead_assistant_id: String,
    pub item_id: Option<String>,
    pub worktree_id: Option<String>,
    pub worktree_path: Option<String>,
    pub branch: Option<String>,
    pub claim_key: Option<String>,
    pub project_workspace_path: Option<String>,
    pub review: Option<MergeReview>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MergeOutcome {
    Merged {
        note: String,
        git_result: Option<String>,
    },
    /// Git merge conflict detected; must bounce back to owning L1 without blocking the batch.
    Conflict {
        conflicting_files: Vec<String>,
        message: String,
    },
    /// Non-conflict operational failure (e.g. disk/repo inaccessible).
    Failed {
        message: String,
    },
    NeedsReview {
        message: String,
    },
}

/// Host-supplied merge executor plugged into the serial Merge Queue.
#[async_trait]
pub trait MergeExecutor: Send + Sync {
    async fn execute_merge(&self, req: &MergeRequest) -> MergeOutcome;

    async fn capture_review(&self, _req: &MergeRequest) -> Result<MergeReview> {
        bail!("This host cannot capture a Git review snapshot")
    }

    async fn discard_worktree(&self, _req: &MergeRequest) -> Result<()> {
        bail!("This host cannot discard a local worktree")
    }

    async fn release_merged_claim(&self, _req: &MergeRequest) -> Result<()> {
        bail!("This host cannot release a worktree claim")
    }
}

/// Default no-op / ledger-only merge executor used when no git worktree merge
/// is needed (e.g. read-only tasks or pure ledger testing).
#[derive(Debug, Default)]
pub struct LedgerOnlyMergeExecutor;

#[async_trait]
impl MergeExecutor for LedgerOnlyMergeExecutor {
    async fn execute_merge(&self, req: &MergeRequest) -> MergeOutcome {
        MergeOutcome::Failed {
            message: format!(
                "This host cannot merge worktrees for worker {}",
                req.worker_id
            ),
        }
    }
}
pub type WorkerLaunchHook = Arc<dyn Fn(Option<String>, WorkerRunRecord) + Send + Sync>;
pub type DelegationLaunchHook =
    Arc<dyn Fn(DelegationRecord, Option<String>, WorkerMandate) + Send + Sync>;
pub type RepairContinueHook = Arc<dyn Fn(DelegationRecord, String) + Send + Sync>;

/// Optional post-commit cleanup hook invoked by `transition_delegation` when an
/// automatic review send-back or circuit breaker returns old-attempt ownership
/// targets, so old runtimes stop BEFORE rescheduling (N12).
pub type AttemptCleanupHook = Arc<dyn Fn(AttemptCleanupTarget, &str) + Send + Sync>;

/// Outcome returned when the host launches one orchestrator verification command.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MissionCheckLaunchOutcome {
    /// Check finished synchronously with concrete evidence.
    Completed(MissionVerifyEvidence),
    /// Check was dispatched to a non-blocking host background job (`bg_jobs`).
    DeferredToBgJob { job_id: String, command: String },
}

/// Decoupled host runner for mission-level verification gates (`MissionVerifySpec`).
pub trait MissionCheckRunner: Send + Sync {
    fn run_check(
        &self,
        mission: &MissionRecord,
        delegation_id: &str,
        command: &str,
        round: u32,
        run_via_bg_job: bool,
    ) -> Result<MissionCheckLaunchOutcome>;

    /// Extended launch entry point that passes the exact `(attempt_id,
    /// command_index, reserved_job_id)` for this command execution so async
    /// callbacks never capture stale indices or race job registration (P1-09 + P1-10).
    #[allow(clippy::too_many_arguments)]
    fn run_check_with_context(
        &self,
        mission: &MissionRecord,
        delegation_id: &str,
        command: &str,
        round: u32,
        run_via_bg_job: bool,
        _attempt_id: Option<&str>,
        _command_index: usize,
        _reserved_job_id: Option<&str>,
    ) -> Result<MissionCheckLaunchOutcome> {
        self.run_check(mission, delegation_id, command, round, run_via_bg_job)
    }
}

/// Default no-op runner used when the host has not wired a check executor.
#[derive(Debug, Default)]
pub struct NoopMissionCheckRunner;

impl MissionCheckRunner for NoopMissionCheckRunner {
    fn run_check(
        &self,
        _mission: &MissionRecord,
        _delegation_id: &str,
        command: &str,
        round: u32,
        _run_via_bg_job: bool,
    ) -> Result<MissionCheckLaunchOutcome> {
        Ok(MissionCheckLaunchOutcome::Completed(
            MissionVerifyEvidence {
                command: command.to_owned(),
                command_index: None,
                attempt_id: None,
                exit_code: Some(0),
                job_id: None,
                output_tail: Some("NoopMissionCheckRunner: check skipped".to_owned()),
                passed: true,
                round,
                verified_at: now_rfc3339(),
            },
        ))
    }
}

/// Action taken by [`SuperAgentCoordinator::evaluate_mission_verify_gate`] or
/// [`SuperAgentCoordinator::record_mission_verify_result`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VerifyGateAction {
    NotConfigured,
    Passed,
    DeferredToBgJob {
        job_id: String,
        command: String,
        round: u32,
    },
    RepairRequested {
        prompt: String,
        round: u32,
        max_rounds: u32,
    },
    CircuitBroken {
        round: u32,
        max_rounds: u32,
        alert_id: Option<String>,
    },
    /// Active verification job was explicitly cancelled; ownership was cleared
    /// and the delegation landed in recoverable `interrupted` state (P1-10).
    Cancelled,
    /// Late, cancelled, duplicate, or superseded verification callback safely ignored.
    StaleIgnored,
}

static EXECUTION_EPOCH: LazyLock<String> = LazyLock::new(|| Uuid::new_v4().to_string());

#[derive(Clone)]
pub struct SuperAgentCoordinator {
    store: SuperAgentStore,
    memory: ChiefMemoryBridge,
    merger: Arc<dyn MergeExecutor>,
    launch: Option<WorkerLaunchHook>,
    launch_delegation: Option<DelegationLaunchHook>,
    wake_jobs: Arc<dyn SessionWakeJobProbe>,
    check_runner: Arc<dyn MissionCheckRunner>,
    repair_continue: Option<RepairContinueHook>,
    cleanup_hook: Option<AttemptCleanupHook>,
}

impl SuperAgentCoordinator {
    pub fn new(
        store: SuperAgentStore,
        memory: ChiefMemoryBridge,
        merger: Arc<dyn MergeExecutor>,
    ) -> Self {
        Self {
            store,
            memory,
            merger,
            launch: None,
            launch_delegation: None,
            wake_jobs: Arc::new(NoSessionWakeJobs),
            check_runner: Arc::new(NoopMissionCheckRunner),
            repair_continue: None,
            cleanup_hook: None,
        }
    }

    pub fn store(&self) -> &SuperAgentStore {
        &self.store
    }

    pub fn memory(&self) -> &ChiefMemoryBridge {
        &self.memory
    }

    pub fn with_worker_launch_hook(mut self, launch: WorkerLaunchHook) -> Self {
        self.launch = Some(launch);
        self
    }

    pub fn with_delegation_launch_hook(mut self, launch: DelegationLaunchHook) -> Self {
        self.launch_delegation = Some(launch);
        self
    }

    /// Installs the host probe for session-bound `wake_on_complete` background
    /// jobs. Without it, settlement gating is inert (no background jobs).
    pub fn with_session_probe(mut self, probe: Arc<dyn SessionWakeJobProbe>) -> Self {
        self.wake_jobs = probe;
        self
    }

    /// Installs the decoupled check runner for orchestrator-enforced verification gates.
    pub fn with_check_runner(mut self, runner: Arc<dyn MissionCheckRunner>) -> Self {
        self.check_runner = runner;
        self
    }

    /// Installs an optional continuation hook invoked when a verify gate fails
    /// within its repair cap so the host can bounce the prompt back into the
    /// active delegation session.
    pub fn with_repair_continue_hook(mut self, hook: RepairContinueHook) -> Self {
        self.repair_continue = Some(hook);
        self
    }

    pub fn with_attempt_cleanup_hook(mut self, hook: AttemptCleanupHook) -> Self {
        self.cleanup_hook = Some(hook);
        self
    }

    /// Settles a delegation turn outcome, gating `Completed` on the bound
    /// session's `wake_on_complete` background jobs.
    ///
    /// A delegation whose turn ends while such jobs are still running (the
    /// model started a long command, ended its turn, and waits for the job's
    /// wakeup) is parked in `Waiting` with the job IDs in `last_report`:
    /// neither downstream `dependsOnMissionIds` missions nor Chief delivery
    /// may be released from that state. Settlement re-runs through
    /// [`Self::settle_deferred_delegation`] once the jobs and their wakeup
    /// turn have closed. Failed/Cancelled/Interrupted transitions settle
    /// exactly as [`Self::transition_delegation`] does.
    pub fn settle_delegation_turn(
        &self,
        delegation_id: &str,
        status: DelegationStatus,
        report: Option<&str>,
    ) -> Result<DelegationSettlement> {
        self.settle_delegation_turn_with_workspace(delegation_id, status, report, None)
    }

    /// Unified gated delegation settlement entry point accepting the host's
    /// resolved execution workspace root so execution, baseline capture, and
    /// post-run/post-verify write-scope audits always share the exact same root.
    pub fn settle_delegation_turn_with_workspace(
        &self,
        delegation_id: &str,
        status: DelegationStatus,
        report: Option<&str>,
        resolved_workspace: Option<&str>,
    ) -> Result<DelegationSettlement> {
        if status == DelegationStatus::Completed {
            let delegation = self.store.get_delegation(delegation_id)?;
            let session_id = delegation
                .as_ref()
                .and_then(|d| d.session_id.clone())
                .unwrap_or_default();
            let job_ids = if session_id.trim().is_empty() {
                Vec::new()
            } else {
                self.wake_jobs.active_wake_jobs(&session_id)
            };
            if !job_ids.is_empty() {
                let waiting_report =
                    crate::types::deferred_waiting_report(report, &job_ids);
                let deferred = self.store.defer_delegation_to_waiting_with_binding(
                    delegation_id,
                    &waiting_report,
                    Some("wake"),
                    Some(&job_ids),
                    None,
                )?;
                if deferred {
                    log::info!(
                        "Super-Agent deferred settlement of delegation {delegation_id}; \
                         session {session_id} still waits on wake job(s) {job_ids:?}"
                    );
                }
                return Ok(DelegationSettlement::DeferredToBackgroundJobs { job_ids });
            }

            if let Some(d) = delegation.as_ref() {
                // Hard-intercept write-scope violations (fail-closed) before verify gate or downstream release.
                if let Some(audit) =
                    self.audit_delegation_write_scope(&d.mission_id, resolved_workspace)?
                {
                    if !audit.passed {
                        let summary = format_write_scope_rejection(&audit);
                        let _ = self.emit_write_scope_violation_alert(
                            &d.mission_id,
                            &d.target_assistant_id,
                            &summary,
                        );
                        self.transition_delegation(
                            delegation_id,
                            DelegationStatus::Failed,
                            Some(&summary),
                        )?;
                        return Ok(DelegationSettlement::Settled);
                    }
                }

                // Orchestrator-enforced verification gate. Fail closed on read error or missing mission (N11).
                let Some(mission) = self.store.get_mission(&d.mission_id)? else {
                    bail!(
                        "Mission {} not found while settling delegation {delegation_id}",
                        d.mission_id
                    );
                };
                if mission
                    .verify_spec
                    .as_ref()
                    .is_some_and(|s| !s.check_commands.is_empty())
                {
                    match self.evaluate_mission_verify_gate_with_workspace(
                        &mission.id,
                        delegation_id,
                        report,
                        resolved_workspace,
                    )? {
                        VerifyGateAction::DeferredToBgJob { job_id, .. } => {
                            return Ok(DelegationSettlement::DeferredToBackgroundJobs {
                                job_ids: vec![job_id],
                            });
                        }
                        VerifyGateAction::RepairRequested { .. }
                        | VerifyGateAction::CircuitBroken { .. }
                        | VerifyGateAction::Passed
                        | VerifyGateAction::Cancelled
                        | VerifyGateAction::StaleIgnored => {
                            return Ok(DelegationSettlement::Settled);
                        }
                        VerifyGateAction::NotConfigured => {}
                    }
                }
            }
        }
        self.transition_delegation(delegation_id, status, report)?;
        Ok(DelegationSettlement::Settled)
    }

    fn audit_delegation_write_scope(
        &self,
        mission_id: &str,
        resolved_workspace: Option<&str>,
    ) -> Result<Option<WriteScopeAudit>> {
        let Some(mission) = self.store.get_mission(mission_id)? else {
            return Ok(None);
        };
        let Some(mandate) = self.store.delegation_mandate(mission_id)? else {
            return Ok(None);
        };
        if !mandate_requires_scope_audit(&mandate) {
            return Ok(None);
        }
        let fail_closed = |reason: String| -> Result<Option<WriteScopeAudit>> {
            let audit = WriteScopeAudit {
                passed: false,
                changed_paths: Vec::new(),
                violations: vec![WriteScopeViolation {
                    path: "<workspace>".to_owned(),
                    kind: WriteScopeViolationKind::HitForbiddenPath,
                    rule: Some(reason),
                }],
                baseline_head: None,
            };
            let _ = self.store.set_mission_scope_audit(mission_id, &audit);
            Ok(Some(audit))
        };
        let ws = resolved_workspace
            .map(str::trim)
            .filter(|p| !p.is_empty())
            .or_else(|| {
                mission
                    .workspace_path
                    .as_deref()
                    .map(str::trim)
                    .filter(|p| !p.is_empty())
            });
        let Some(ws) = ws else {
            return fail_closed(
                "write_scope_audit_unavailable: restricted delegation has no resolved workspacePath"
                    .to_owned(),
            );
        };
        let ws_path = Path::new(ws);
        if !ws_path.is_dir() {
            return fail_closed(format!(
                "write_scope_audit_unavailable: workspace directory does not exist ({ws})"
            ));
        }
        if let Err(err) = Repository::discover(ws) {
            return fail_closed(format!(
                "write_scope_audit_unavailable: workspace is not a valid Git repository ({err})"
            ));
        }
        let Some(baseline) = mission.baseline_snapshot.as_ref() else {
            return fail_closed(
                "write_scope_audit_unavailable: missing trusted pre-run Git baseline snapshot"
                    .to_owned(),
            );
        };
        match audit_workspace_changes(ws_path, &mandate, Some(baseline)) {
            Ok(audit) => {
                self.store.set_mission_scope_audit(mission_id, &audit)?;
                Ok(Some(audit))
            }
            Err(err) => fail_closed(format!("write_scope_audit_failed: {err}")),
        }
    }

    fn emit_write_scope_violation_alert(
        &self,
        mission_id: &str,
        assistant_id: &str,
        summary: &str,
    ) -> Option<String> {
        let cooldown = self
            .store
            .get_chief_config()
            .map(|c| c.patrol_cooldown_secs)
            .unwrap_or(300);
        let now_dt = Utc::now();
        let alert = ProactiveAlert {
            id: format!("alt_{}", Uuid::new_v4().simple()),
            kind: ProactiveAlertKind::CrossAssistantConflict,
            dedup_key: format!("write_scope_violation:{mission_id}"),
            severity: "error".to_string(),
            title: format!("Write-scope violation blocked for mission {mission_id}"),
            summary: summary.to_string(),
            related_assistant_ids: vec![assistant_id.to_string()],
            related_item_ids: Vec::new(),
            requires_user_approval: true,
            draft_action: Some(json!({
                "action": "inspect_write_scope_violation",
                "missionId": mission_id,
            })),
            status: ProactiveAlertStatus::Active,
            created_at: now_dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            cooldown_until: (now_dt + Duration::seconds(cooldown))
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        };
        self.store
            .upsert_proactive_alert(&alert)
            .ok()
            .flatten()
            .map(|a| a.id)
    }

    /// Evaluates the mission's orchestrator verification gate (`MissionVerifySpec`).
    /// Holds settlement in `Waiting` while commands run (synchronously or via
    /// non-blocking `bg_jobs`), bounces failures back for repair within
    /// `max_repair_rounds`, and trips a circuit-breaker alert once exhausted.
    pub fn evaluate_mission_verify_gate(
        &self,
        mission_id: &str,
        delegation_id: &str,
        report: Option<&str>,
    ) -> Result<VerifyGateAction> {
        self.evaluate_mission_verify_gate_with_workspace(mission_id, delegation_id, report, None)
    }

    pub fn evaluate_mission_verify_gate_with_workspace(
        &self,
        mission_id: &str,
        delegation_id: &str,
        report: Option<&str>,
        resolved_workspace: Option<&str>,
    ) -> Result<VerifyGateAction> {
        let mut mission = self
            .store
            .get_mission(mission_id)?
            .ok_or_else(|| anyhow!("Mission not found: {mission_id}"))?;
        let Some(spec) = mission.verify_spec.clone().and_then(|s| s.normalized()) else {
            return Ok(VerifyGateAction::NotConfigured);
        };
        if let Some(ws) = resolved_workspace
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if mission
                .workspace_path
                .as_deref()
                .map(str::trim)
                .is_none_or(str::is_empty)
            {
                mission.workspace_path = Some(ws.to_owned());
            }
        }
        // Only reuse prior evidence if it belongs to the EXACT current attempt token
        // AND the final command index (send-back / redo always rotate the attempt token
        // and clear `last_verify_evidence`).
        let current_round = mission.verify_rounds_used + 1;
        let final_idx = spec.check_commands.len() - 1;
        if let Some(last) = &mission.last_verify_evidence {
            let same_attempt = mission.verify_attempt_id.is_some()
                && last.attempt_id == mission.verify_attempt_id;
            if last.passed
                && same_attempt
                && last.round >= current_round
                && last.command_index == Some(final_idx)
            {
                let att = mission.verify_attempt_id.clone().unwrap_or_default();
                return self.finalize_verify_gate_pass(
                    mission_id,
                    delegation_id,
                    report,
                    resolved_workspace,
                    Some(att.as_str()),
                    None,
                );
            }
        }
        let attempt_id = format!("att_{}", Uuid::new_v4().simple());
        let waiting_report = format!(
            "{}\n[flint: verify gate pending round {}/{}]",
            report.unwrap_or_default().trim_end(),
            current_round,
            spec.max_repair_rounds + 1
        );
        if !self.store.prepare_verify_attempt(
            mission_id,
            delegation_id,
            &attempt_id,
            waiting_report.trim_start(),
        )? {
            return Ok(VerifyGateAction::StaleIgnored);
        }
        mission.verify_attempt_id = Some(attempt_id.clone());
        self.run_verify_command_from_index(
            mission,
            delegation_id,
            &spec,
            0,
            current_round,
            attempt_id,
            resolved_workspace,
        )
    }

    fn finalize_verify_gate_pass(
        &self,
        mission_id: &str,
        delegation_id: &str,
        report: Option<&str>,
        resolved_workspace: Option<&str>,
        expected_attempt_id: Option<&str>,
        expected_status: Option<DelegationStatus>,
    ) -> Result<VerifyGateAction> {
        // Post-verify write-scope audit (P0-02): catch any out-of-scope or forbidden
        // files written BY the verification commands themselves before releasing Completed.
        if let Some(audit) = self.audit_delegation_write_scope(mission_id, resolved_workspace)? {
            if !audit.passed {
                let summary = format_write_scope_rejection(&audit);
                let assistant_id = self
                    .store
                    .get_delegation(delegation_id)?
                    .map(|d| d.target_assistant_id)
                    .unwrap_or_default();
                let alert_id =
                    self.emit_write_scope_violation_alert(mission_id, &assistant_id, &summary);
                let (transitioned, _cleanup) = self.transition_delegation_cas_with_cleanup(
                    delegation_id,
                    DelegationStatus::Failed,
                    Some(&summary),
                    expected_status,
                    expected_attempt_id,
                )?;
                if !transitioned {
                    return Ok(VerifyGateAction::StaleIgnored);
                }
                return Ok(VerifyGateAction::CircuitBroken {
                    round: 0,
                    max_rounds: 0,
                    alert_id,
                });
            }
        }
        let final_report = match report {
            Some(r) => Some(strip_verify_gate_suffix(r)),
            None => self
                .store
                .get_delegation(delegation_id)?
                .and_then(|d| d.last_report)
                .map(|r| strip_verify_gate_suffix(&r)),
        };
        let (changed, cleanup) = self.transition_delegation_cas_with_cleanup(
            delegation_id,
            DelegationStatus::Completed,
            final_report.as_deref(),
            expected_status,
            expected_attempt_id,
        )?;
        if !changed {
            // Stale attempt after send-back/redo: never publish or schedule (N02).
            return Ok(VerifyGateAction::StaleIgnored);
        }
        if let Some(target) = cleanup {
            // N12: Stop old-attempt runtimes/jobs BEFORE rescheduling the bounced target.
            self.run_post_commit_cleanup_and_schedule(target, "Review auto send-back");
        }
        Ok(VerifyGateAction::Passed)
    }

    #[allow(clippy::too_many_arguments)]
    fn run_verify_command_from_index(
        &self,
        mut mission: MissionRecord,
        delegation_id: &str,
        spec: &crate::types::MissionVerifySpec,
        start_index: usize,
        mut round: u32,
        attempt_id: String,
        resolved_workspace: Option<&str>,
    ) -> Result<VerifyGateAction> {
        let mut idx = start_index;
        let max_iters = spec.check_commands.len();
        let mut iters = 0usize;
        loop {
            if idx >= spec.check_commands.len() {
                return self.finalize_verify_gate_pass(
                    &mission.id,
                    delegation_id,
                    None,
                    resolved_workspace,
                    Some(attempt_id.as_str()),
                    Some(DelegationStatus::Waiting),
                );
            }
            iters += 1;
            if iters > max_iters {
                let err_msg = format!(
                    "Verify gate exceeded bounded command iterations ({max_iters}) for mission {}",
                    mission.id
                );
                let _ = self.transition_delegation_cas_with_cleanup(
                    delegation_id,
                    DelegationStatus::Failed,
                    Some(&err_msg),
                    Some(DelegationStatus::Waiting),
                    Some(attempt_id.as_str()),
                );
                bail!("{err_msg}");
            }
            let command = spec.check_commands[idx].clone();
            // P1-10: Pre-reserve job ID and atomically register ownership BEFORE spawning
            // so early callbacks, redo, and cancel always observe the exact job ID.
            let reserved_job_id = spec
                .run_via_bg_job
                .then(|| format!("job_vg_{}", &Uuid::new_v4().simple().to_string()[..10]));
            if !self.store.register_active_verify_command(
                &mission.id,
                &attempt_id,
                idx,
                reserved_job_id.as_deref(),
            )? {
                return Ok(VerifyGateAction::StaleIgnored);
            }
            // Keep mission projection aligned with the active command index (P1-09).
            mission.verify_attempt_id = Some(attempt_id.clone());
            mission.active_verify_cmd_index = Some(idx);
            mission.active_verify_job_id = reserved_job_id.clone();

            match self.check_runner.run_check_with_context(
                &mission,
                delegation_id,
                &command,
                round,
                spec.run_via_bg_job,
                Some(attempt_id.as_str()),
                idx,
                reserved_job_id.as_deref(),
            ) {
                Ok(MissionCheckLaunchOutcome::DeferredToBgJob { job_id, command }) => {
                    if reserved_job_id.as_deref() != Some(job_id.as_str())
                        && !self.store.register_active_verify_command(
                            &mission.id,
                            &attempt_id,
                            idx,
                            Some(&job_id),
                        )?
                    {
                        return Ok(VerifyGateAction::StaleIgnored);
                    }
                    return Ok(VerifyGateAction::DeferredToBgJob {
                        job_id,
                        command,
                        round,
                    });
                }
                Ok(MissionCheckLaunchOutcome::Completed(mut evidence)) => {
                    evidence.command_index = Some(idx);
                    evidence.attempt_id = Some(attempt_id.clone());
                    let action = self.handle_verify_evidence_inner(
                        &mission.id,
                        delegation_id,
                        Some(&attempt_id),
                        reserved_job_id.as_deref(),
                        Some(idx),
                        false,
                        evidence,
                        resolved_workspace,
                        false,
                    )?;
                    if action == VerifyGateAction::Passed {
                        idx += 1;
                        let latest_rounds = self
                            .store
                            .get_mission(&mission.id)?
                            .map(|m| m.verify_rounds_used)
                            .unwrap_or(0);
                        round = round.max(latest_rounds + 1);
                        continue;
                    }
                    return Ok(action);
                }
                Err(err) => {
                    // Fail loudly instead of stranding the delegation in `waiting` (P1-11 + N03).
                    let msg = format!(
                        "Verify gate failed to start command `{command}`: {err}"
                    );
                    let _ = self.store.consume_verify_result_atomic(
                        &mission.id,
                        delegation_id,
                        Some(&attempt_id),
                        reserved_job_id.as_deref(),
                        Some(idx),
                        &MissionVerifyEvidence {
                            command: command.clone(),
                            command_index: Some(idx),
                            attempt_id: Some(attempt_id.clone()),
                            exit_code: None,
                            job_id: reserved_job_id.clone(),
                            output_tail: Some(msg.clone()),
                            passed: false,
                            round,
                            verified_at: now_rfc3339(),
                        },
                        None,
                    );
                    // N19: Route CAS failure through the coordinator's unified failure
                    // path so downstream Planned missions cascade-cancel only when this
                    // attempt wins the terminal transition.
                    let _ = self.transition_delegation_cas_with_cleanup(
                        delegation_id,
                        DelegationStatus::Failed,
                        Some(&msg),
                        Some(DelegationStatus::Waiting),
                        Some(attempt_id.as_str()),
                    );
                    return Err(err);
                }
            }
        }
    }

    /// Records the outcome of a verification gate command (called either by a
    /// synchronous runner or by the host's `bg_jobs` completion callback).
    pub fn record_mission_verify_result(
        &self,
        mission_id: &str,
        delegation_id: &str,
        evidence: MissionVerifyEvidence,
    ) -> Result<VerifyGateAction> {
        let exp_attempt = evidence.attempt_id.clone();
        let exp_job = evidence.job_id.clone();
        let exp_idx = evidence.command_index;
        self.handle_verify_evidence_inner(
            mission_id,
            delegation_id,
            exp_attempt.as_deref(),
            exp_job.as_deref(),
            exp_idx,
            false,
            evidence,
            None,
            true,
        )
    }

    /// Records a background verification-gate callback with strict ownership
    /// validation (`attempt_id`, `job_id`, `cmd_index`). Cancelled jobs never
    /// trigger repair loops or circuit breakers.
    #[allow(clippy::too_many_arguments)]
    pub fn record_mission_verify_result_owned(
        &self,
        mission_id: &str,
        delegation_id: &str,
        expected_attempt_id: Option<&str>,
        expected_job_id: Option<&str>,
        expected_cmd_index: Option<usize>,
        cancelled: bool,
        evidence: MissionVerifyEvidence,
        resolved_workspace: Option<&str>,
    ) -> Result<VerifyGateAction> {
        self.handle_verify_evidence_inner(
            mission_id,
            delegation_id,
            expected_attempt_id,
            expected_job_id,
            expected_cmd_index,
            cancelled,
            evidence,
            resolved_workspace,
            true,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn handle_verify_evidence_inner(
        &self,
        mission_id: &str,
        delegation_id: &str,
        expected_attempt_id: Option<&str>,
        expected_job_id: Option<&str>,
        expected_cmd_index: Option<usize>,
        cancelled: bool,
        mut evidence: MissionVerifyEvidence,
        resolved_workspace: Option<&str>,
        advance_next_command: bool,
    ) -> Result<VerifyGateAction> {
        if cancelled {
            // Active cancellation clears ownership and lands in recoverable `interrupted`
            // state; stale/wrong-job cancellations remain `StaleIgnored` (P1-10).
            let cleared = self.store.cancel_active_verify_command(
                mission_id,
                delegation_id,
                expected_attempt_id,
                expected_job_id,
                expected_cmd_index,
                "Verify gate background job was cancelled; task interrupted and can be retried or redone.",
            )?;
            return Ok(if cleared {
                VerifyGateAction::Cancelled
            } else {
                VerifyGateAction::StaleIgnored
            });
        }
        let mut mission = self
            .store
            .get_mission(mission_id)?
            .ok_or_else(|| anyhow!("Mission not found: {mission_id}"))?;
        let Some(spec) = mission.verify_spec.clone().and_then(|s| s.normalized()) else {
            return Ok(VerifyGateAction::NotConfigured);
        };
        if let Some(ws) = resolved_workspace
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if mission
                .workspace_path
                .as_deref()
                .map(str::trim)
                .is_none_or(str::is_empty)
            {
                mission.workspace_path = Some(ws.to_owned());
            }
        }
        let resolved_idx = expected_cmd_index
            .or(evidence.command_index)
            .or(mission.active_verify_cmd_index);
        let Some(cmd_idx) = resolved_idx else {
            return Ok(VerifyGateAction::StaleIgnored);
        };
        evidence.command_index = Some(cmd_idx);
        if evidence.attempt_id.is_none() {
            evidence.attempt_id = expected_attempt_id
                .map(str::to_owned)
                .or_else(|| mission.verify_attempt_id.clone());
        }
        let attempt_id = mission
            .verify_attempt_id
            .clone()
            .or_else(|| expected_attempt_id.map(str::to_owned))
            .unwrap_or_default();

        if evidence.passed {
            let consumed = self.store.consume_verify_result_atomic(
                mission_id,
                delegation_id,
                expected_attempt_id,
                expected_job_id,
                Some(cmd_idx),
                &evidence,
                None,
            )?;
            if !consumed {
                return Ok(VerifyGateAction::StaleIgnored);
            }
            if !advance_next_command {
                return Ok(VerifyGateAction::Passed);
            }
            if cmd_idx + 1 < spec.check_commands.len() {
                let next_round = evidence.round.max(mission.verify_rounds_used + 1);
                return self.run_verify_command_from_index(
                    mission,
                    delegation_id,
                    &spec,
                    cmd_idx + 1,
                    next_round,
                    attempt_id,
                    resolved_workspace,
                );
            }
            return self.finalize_verify_gate_pass(
                mission_id,
                delegation_id,
                None,
                resolved_workspace,
                Some(attempt_id.as_str()),
                Some(DelegationStatus::Waiting),
            );
        }

        // Verification failed: either request targeted repair or trip circuit breaker.
        if mission.verify_rounds_used < spec.max_repair_rounds {
            let next_round = mission.verify_rounds_used + 1;
            let consumed = self.store.consume_verify_result_atomic(
                mission_id,
                delegation_id,
                expected_attempt_id,
                expected_job_id,
                Some(cmd_idx),
                &evidence,
                Some(next_round),
            )?;
            if !consumed {
                return Ok(VerifyGateAction::StaleIgnored);
            }
            let exit_display = evidence
                .exit_code
                .map(|c| c.to_string())
                .unwrap_or_else(|| "unknown".to_owned());
            let tail = evidence
                .output_tail
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("(no output captured)");
            let prompt = format!(
                "[SuperAgent VerifyGate FAILED round {next_round}/{}]\nCommand: {}\nExit code: {exit_display}\nOutput tail:\n{tail}\n\nFix the failing check and ensure it passes before completing this turn.",
                spec.max_repair_rounds, evidence.command
            );
            let parked = self.store.defer_delegation_to_waiting_with_binding(
                delegation_id,
                &prompt,
                Some("verify"),
                None,
                Some(attempt_id.as_str()),
            )?;
            if !parked {
                return Ok(VerifyGateAction::StaleIgnored);
            }
            if let Some(hook) = &self.repair_continue {
                if let Some(delegation) = self.store.get_delegation(delegation_id)? {
                    hook(delegation, prompt.clone());
                }
            }
            return Ok(VerifyGateAction::RepairRequested {
                prompt,
                round: next_round,
                max_rounds: spec.max_repair_rounds,
            });
        }

        // Circuit breaker tripped.
        let consumed = self.store.consume_verify_result_atomic(
            mission_id,
            delegation_id,
            expected_attempt_id,
            expected_job_id,
            Some(cmd_idx),
            &evidence,
            None,
        )?;
        if !consumed {
            return Ok(VerifyGateAction::StaleIgnored);
        }
        let cooldown = self
            .store
            .get_chief_config()
            .map(|c| c.patrol_cooldown_secs)
            .unwrap_or(300);
        let now_dt = Utc::now();
        let summary = format!(
            "Verification gate failed after {}/{} repair rounds on mission '{}'. Command `{}` failed (exit {:?}).",
            mission.verify_rounds_used,
            spec.max_repair_rounds,
            mission.title,
            evidence.command,
            evidence.exit_code
        );
        let alert = ProactiveAlert {
            id: format!("alt_{}", Uuid::new_v4().simple()),
            kind: ProactiveAlertKind::StalledWorker,
            dedup_key: format!("verify_gate_failed:{mission_id}"),
            severity: "error".to_string(),
            title: format!("VerifyGate circuit breaker tripped: {}", mission.title),
            summary: summary.clone(),
            related_assistant_ids: vec![mission.lead_assistant_id.clone()],
            related_item_ids: mission.item_id.clone().into_iter().collect(),
            requires_user_approval: true,
            draft_action: Some(json!({
                "action": "inspect_verify_gate_failure",
                "missionId": mission_id,
                "delegationId": delegation_id,
                "command": evidence.command,
            })),
            status: ProactiveAlertStatus::Active,
            created_at: now_dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            cooldown_until: (now_dt + Duration::seconds(cooldown))
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        };
        let alert_id = self
            .store
            .upsert_proactive_alert(&alert)
            .ok()
            .flatten()
            .map(|a| a.id);
        let (transitioned, _cleanup) = self.transition_delegation_cas_with_cleanup(
            delegation_id,
            DelegationStatus::Failed,
            Some(&summary),
            Some(DelegationStatus::Waiting),
            Some(attempt_id.as_str()),
        )?;
        if !transitioned {
            return Ok(VerifyGateAction::StaleIgnored);
        }
        Ok(VerifyGateAction::CircuitBroken {
            round: mission.verify_rounds_used,
            max_rounds: spec.max_repair_rounds,
            alert_id,
        })
    }

    /// Re-runs a previously deferred settlement once the session's background
    /// jobs and their wakeup turn have closed. Returns `true` when the
    /// delegation settled as `Completed` during this call. Safe to call
    /// speculatively: it only touches delegations still parked in `Waiting`,
    /// and defers again when a new wake job is running for the session.
    pub fn settle_deferred_delegation(&self, delegation_id: &str) -> Result<bool> {
        let Some(delegation) = self.store.get_delegation(delegation_id)? else {
            return Ok(false);
        };
        if delegation.status != DelegationStatus::Waiting {
            return Ok(false);
        }
        if delegation
            .last_report
            .as_deref()
            .is_some_and(|r| r.contains("[flint: verify gate pending"))
        {
            return Ok(false);
        }
        if let Some(mission) = self.store.get_mission(&delegation.mission_id)? {
            if mission.active_verify_job_id.is_some() {
                return Ok(false);
            }
        }
        if let Some(binding) = self.store.get_delegation_waiting_binding(delegation_id)? {
            if binding.kind.as_deref() == Some("verify") {
                return Ok(false);
            }
        }
        let session_id = delegation.session_id.clone().unwrap_or_default();
        if !session_id.trim().is_empty()
            && !self.wake_jobs.active_wake_jobs(&session_id).is_empty()
        {
            return Ok(false);
        }
        let report = delegation
            .last_report
            .as_deref()
            .map(crate::types::strip_deferred_waiting_suffix);
        let settled = self.settle_delegation_turn(
            delegation_id,
            DelegationStatus::Completed,
            report.as_deref(),
        )?;
        Ok(settled == DelegationSettlement::Settled
            && self
                .store
                .get_delegation(delegation_id)?
                .is_some_and(|d| d.status == DelegationStatus::Completed))
    }

    pub fn inherited_worker_engine(
        &self,
        assistant_id: &str,
        configured_engine: Option<&str>,
    ) -> Result<String> {
        let chief = self.store.get_chief_config()?;
        let profile = self.store.get_assistant_profile(assistant_id)?;
        let preferred =
            configured_engine.or_else(|| profile.as_ref().map(|profile| profile.engine.as_str()));
        Ok(resolve_worker_engine("readonly", preferred, &chief.engine).to_owned())
    }

    pub fn claim_runnable_workers(&self) -> Result<Vec<(WorkerRunRecord, Option<String>)>> {
        self.store.claim_runnable_workers(&EXECUTION_EPOCH)
    }

    pub fn claim_runnable_delegations(
        &self,
    ) -> Result<Vec<(DelegationRecord, Option<String>, WorkerMandate)>> {
        self.store.claim_runnable_delegations(&EXECUTION_EPOCH)
    }

    pub fn schedule_unlocked(&self) {
        self.schedule();
    }

    fn schedule(&self) {
        if let Some(launch) = &self.launch {
            match self.claim_runnable_workers() {
                Ok(claimed) => {
                    for (worker, workspace) in claimed {
                        launch(workspace, worker);
                    }
                }
                Err(error) => {
                    log::error!("Super-Agent could not claim runnable workers: {error:#}")
                }
            }
        }
        if let Some(launch_delegation) = &self.launch_delegation {
            match self.claim_runnable_delegations() {
                Ok(claimed) => {
                    for (delegation, workspace, mandate) in claimed {
                        launch_delegation(delegation, workspace, mandate);
                    }
                }
                Err(error) => {
                    log::error!("Super-Agent could not claim runnable delegations: {error:#}")
                }
            }
        }
    }

    fn cascade_blocked_downstream(
        &self,
        upstream_mission_id: &str,
        reason: &str,
        expected_upstream_attempt_id: Option<Option<&str>>,
    ) -> Vec<String> {
        let affected = match self.store.cascade_blocked_downstream_missions(
            upstream_mission_id,
            reason,
            expected_upstream_attempt_id,
        ) {
            Ok(list) => list,
            Err(error) => {
                log::warn!(
                    "Super-Agent failed to cascade downstream missions for {upstream_mission_id}: {error:#}"
                );
                return Vec::new();
            }
        };
        if affected.is_empty() {
            return Vec::new();
        }
        let affected_ids: Vec<String> = affected.iter().map(|m| m.id.clone()).collect();
        let upstream_title = self
            .store
            .get_mission(upstream_mission_id)
            .ok()
            .flatten()
            .map(|m| m.title)
            .unwrap_or_else(|| upstream_mission_id.to_string());
        let cooldown = self
            .store
            .get_chief_config()
            .map(|c| c.patrol_cooldown_secs)
            .unwrap_or(300);
        let now_dt = Utc::now();
        let now_str = now_dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let cooldown_until = (now_dt + Duration::seconds(cooldown))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let downstream_titles: Vec<String> = affected.iter().map(|m| m.title.clone()).collect();
        let leads: Vec<String> = affected
            .iter()
            .map(|m| m.lead_assistant_id.clone())
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        let item_ids: Vec<String> = affected.iter().filter_map(|m| m.item_id.clone()).collect();
        let alert = ProactiveAlert {
            id: format!("alt_{}", Uuid::new_v4().simple()),
            kind: ProactiveAlertKind::StalledWorker,
            dedup_key: format!("downstream_cancelled:{upstream_mission_id}"),
            severity: "warning".to_string(),
            title: format!(
                "{} chained downstream task(s) cancelled after upstream stopped",
                affected.len()
            ),
            summary: format!(
                "Upstream mission '{}' did not complete ({}). Auto-cancelled queued downstream task(s): {}.",
                upstream_title,
                reason.trim(),
                downstream_titles.join(", ")
            ),
            related_assistant_ids: leads,
            related_item_ids: item_ids,
            requires_user_approval: false,
            draft_action: Some(json!({
                "action": "inspect_cancelled_chain",
                "upstreamMissionId": upstream_mission_id,
                "cancelledMissionIds": affected_ids,
            })),
            status: ProactiveAlertStatus::Active,
            created_at: now_str,
            cooldown_until,
        };
        if let Err(error) = self.store.upsert_proactive_alert(&alert) {
            log::warn!("Super-Agent failed to emit downstream cancellation alert: {error:#}");
        }
        affected_ids
    }

    fn run_post_commit_cleanup_and_schedule(&self, target: AttemptCleanupTarget, reason: &str) {
        // N12: Run post-commit old-attempt teardown BEFORE rescheduling.
        if let Some(hook) = &self.cleanup_hook {
            hook(target, reason);
        }
        self.schedule();
    }

    pub fn transition_delegation(
        &self,
        delegation_id: &str,
        status: DelegationStatus,
        report: Option<&str>,
    ) -> Result<bool> {
        let (changed, cleanup) =
            self.transition_delegation_with_cleanup(delegation_id, status, report)?;
        if let Some(target) = cleanup {
            self.run_post_commit_cleanup_and_schedule(target, "Review auto send-back");
        }
        Ok(changed)
    }

    /// Transitions a delegation, intercepting review `REQUEST CHANGES` verdicts
    /// BEFORE writing or broadcasting `Completed` (P1-14). When a review bounces
    /// back or trips its circuit breaker, both mission and delegation states are
    /// committed atomically in one `BEGIN IMMEDIATE` transaction and any affected
    /// attempt cleanup targets are returned for post-commit teardown.
    /// Does NOT call `schedule()` when returning cleanup targets so the host can
    /// finish stopping the old attempt BEFORE starting the new one (P1-12 + N12).
    pub fn transition_delegation_with_cleanup(
        &self,
        delegation_id: &str,
        status: DelegationStatus,
        report: Option<&str>,
    ) -> Result<(bool, Option<AttemptCleanupTarget>)> {
        self.transition_delegation_cas_with_cleanup(delegation_id, status, report, None, None)
    }

    pub fn transition_delegation_cas_with_cleanup(
        &self,
        delegation_id: &str,
        status: DelegationStatus,
        report: Option<&str>,
        expected_status: Option<DelegationStatus>,
        expected_verify_attempt_id: Option<&str>,
    ) -> Result<(bool, Option<AttemptCleanupTarget>)> {
        if status == DelegationStatus::Completed {
            // Fail closed on DB read error or missing delegation/mission (N11).
            let Some(delegation) = self.store.get_delegation(delegation_id)? else {
                bail!("Delegation {delegation_id} not found");
            };
            let Some(mission) = self.store.get_mission(&delegation.mission_id)? else {
                bail!(
                    "Mission {} not found while settling delegation {delegation_id}",
                    delegation.mission_id
                );
            };
            if let Some(exp) = expected_status {
                if delegation.status != exp {
                    return Ok((false, None));
                }
            }
            if let Some(exp_attempt) = expected_verify_attempt_id {
                if mission.verify_attempt_id.as_deref() != Some(exp_attempt) {
                    return Ok((false, None));
                }
            }
            let effective_report = report
                .or(delegation.last_report.as_deref())
                .unwrap_or_default();
            let is_reject_review = mission.on_reject_mission_id.is_some()
                && parse_review_verdict(effective_report) == Some(ReviewVerdict::RequestChanges)
                && matches!(
                    delegation.status,
                    DelegationStatus::Starting
                        | DelegationStatus::Running
                        | DelegationStatus::Waiting
                );
            if is_reject_review {
                let reason = extract_review_reason(effective_report);
                // N02: ALWAYS pass exact status, NULL-safe verify_attempt_id, and turn_id
                // into the write transaction — even when `verifySpec` is absent — so a
                // concurrent manual send-back causes a clean stale no-op.
                let cas = SendBackCasGuard {
                    expected_status: Some(expected_status.unwrap_or(delegation.status)),
                    expected_verify_attempt: Some(
                        expected_verify_attempt_id.or(mission.verify_attempt_id.as_deref()),
                    ),
                    expected_turn_id: delegation.turn_id.as_deref(),
                };
                let Some(outcome) = self.store.execute_send_back_atomic(
                    &delegation.mission_id,
                    &reason,
                    Some(effective_report),
                    cas,
                )?
                else {
                    return Ok((false, None));
                };
                let cleanup = self.handle_send_back_outcome(&outcome, &reason);
                if let Err(error) = self.reconcile_stale_alerts_and_conflicts() {
                    log::warn!(
                        "Super-Agent failed to reconcile stale alerts after review send-back on {delegation_id}: {error:#}"
                    );
                }
                return Ok((true, Some(cleanup)));
            }
        }

        // N22: Capture the upstream mission's attempt_id BEFORE committing failure/cancellation
        // so a stale cascade running after profile I/O can never cancel a bounced round.
        let pre_transition_attempt: Option<Option<String>> = if matches!(
            status,
            DelegationStatus::Failed | DelegationStatus::Cancelled
        ) {
            if let Some(exp) = expected_verify_attempt_id {
                Some(Some(exp.to_owned()))
            } else {
                self.store
                    .get_delegation(delegation_id)
                    .ok()
                    .flatten()
                    .and_then(|d| {
                        self.store
                            .get_mission(&d.mission_id)
                            .ok()
                            .flatten()
                            .map(|m| m.verify_attempt_id)
                    })
            }
        } else {
            None
        };

        let changed = self.store.transition_delegation_cas(
            delegation_id,
            status,
            report,
            expected_status,
            expected_verify_attempt_id,
        )?;
        if changed {
            if let Ok(Some(delegation)) = self.store.get_delegation(delegation_id) {
                let mission = self
                    .store
                    .get_mission(&delegation.mission_id)
                    .ok()
                    .flatten();
                if matches!(
                    status,
                    DelegationStatus::Completed | DelegationStatus::Failed
                ) {
                    let workspace_path = mission.as_ref().and_then(|m| m.workspace_path.as_deref());
                    if let Err(error) =
                        self.memory
                            .apply_delegation_to_profile(&delegation, workspace_path, None)
                    {
                        log::warn!(
                            "Super-Agent failed to roll delegation {delegation_id} into profile: {error:#}"
                        );
                    }
                }
                if status == DelegationStatus::Completed {
                    self.schedule();
                } else if matches!(
                    status,
                    DelegationStatus::Failed | DelegationStatus::Cancelled
                ) {
                    let reason = report.unwrap_or(match status {
                        DelegationStatus::Failed => "upstream delegation failed",
                        _ => "upstream delegation cancelled",
                    });
                    let expected_attempt = pre_transition_attempt.as_ref().map(Option::as_deref);
                    let _ = self.cascade_blocked_downstream(
                        &delegation.mission_id,
                        reason,
                        expected_attempt,
                    );
                }
            } else if status == DelegationStatus::Completed {
                self.schedule();
            }
            if matches!(
                status,
                DelegationStatus::Completed
                    | DelegationStatus::Failed
                    | DelegationStatus::Cancelled
                    | DelegationStatus::Interrupted
            ) {
                if let Err(error) = self.reconcile_stale_alerts_and_conflicts() {
                    log::warn!(
                        "Super-Agent failed to reconcile stale alerts after delegation {delegation_id} transitioned to {}: {error:#}",
                        status.as_str()
                    );
                }
            }
        }
        Ok((changed, None))
    }

    fn handle_send_back_outcome(
        &self,
        outcome: &SendBackTxOutcome,
        reason: &str,
    ) -> AttemptCleanupTarget {
        match outcome {
            SendBackTxOutcome::CircuitBroken {
                review_mission,
                target_mission,
                message,
                cleanup,
                ..
            } => {
                let cooldown = self
                    .store
                    .get_chief_config()
                    .map(|c| c.patrol_cooldown_secs)
                    .unwrap_or(300);
                let now_dt = Utc::now();
                let alert = ProactiveAlert {
                    id: format!("alt_{}", Uuid::new_v4().simple()),
                    kind: ProactiveAlertKind::StalledWorker,
                    dedup_key: format!("send_back_circuit_break:{}", review_mission.id),
                    severity: "warning".to_string(),
                    title: format!("Review bounce-back circuit breaker: {}", review_mission.title),
                    summary: message.clone(),
                    related_assistant_ids: vec![
                        review_mission.lead_assistant_id.clone(),
                        target_mission.lead_assistant_id.clone(),
                    ],
                    related_item_ids: review_mission.item_id.clone().into_iter().collect(),
                    requires_user_approval: true,
                    draft_action: Some(json!({
                        "action": "review_circuit_breaker",
                        "missionId": review_mission.id,
                        "targetMissionId": target_mission.id,
                    })),
                    status: ProactiveAlertStatus::Active,
                    created_at: now_dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                    cooldown_until: (now_dt + Duration::seconds(cooldown))
                        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                };
                let _ = self.store.upsert_proactive_alert(&alert);
                cleanup.clone()
            }
            SendBackTxOutcome::Bounced {
                review_mission,
                target_mission,
                next_send_back_count,
                next_workflow_round,
                edge_limit,
                max_rounds,
                cleanup,
                ..
            } => {
                let _ = self.memory.record_structured_event(
                    &review_mission.lead_assistant_id,
                    DigestCategory::Decision,
                    &format!(
                        "Review sent back: {} -> {}",
                        review_mission.title, target_mission.title
                    ),
                    &format!(
                        "Edge bounce {next_send_back_count}/{edge_limit}, workflow round {next_workflow_round}/{max_rounds}. Reason: {reason}"
                    ),
                    vec!["send-back".to_owned(), "review".to_owned()],
                    review_mission.item_id.clone(),
                );
                cleanup.clone()
            }
        }
    }

    /// Builds the live Chief-of-Staff orchestration & dynamic assistant roster prompt
    /// injected into L2 Chief sessions.
    pub fn build_chief_context_prompt(&self) -> Result<String> {
        build_chief_context_prompt_from_store(&self.store)
    }

    pub fn record_mission_artifact(
        &self,
        req: RecordMissionArtifactRequest,
    ) -> Result<MissionRecord> {
        let mission_id = require_non_empty("missionId", &req.mission_id)?;
        let title = require_non_empty("title", &req.title)?;
        let artifact = MissionArtifact {
            id: format!("art_{}", Uuid::new_v4().simple()),
            kind: req.kind,
            title,
            path: req
                .path
                .map(|p| p.trim().to_string())
                .filter(|p| !p.is_empty()),
            url: req
                .url
                .map(|u| u.trim().to_string())
                .filter(|u| !u.is_empty()),
            summary: req
                .summary
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            created_at: now_rfc3339(),
        };
        self.store.append_mission_artifact(&mission_id, artifact)
    }

    // -----------------------------------------------------------------------
    // Workflow Draft Planning & Launch (Mission Canvas)
    // -----------------------------------------------------------------------

    pub fn upsert_workflow_draft(
        &self,
        req: UpsertWorkflowDraftRequest,
    ) -> Result<WorkflowDraftRecord> {
        let title = require_non_empty("title", &req.title)?;
        if req.steps.is_empty() {
            bail!("Workflow draft requires at least one step");
        }
        let normalized_steps = normalize_and_validate_draft_steps(req.steps)?;
        // Topological check rejects cycles before saving.
        let _ = topo_sort_draft_steps(&normalized_steps)?;

        let existing = req
            .id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .and_then(|id| self.store.get_workflow_draft(id).ok().flatten());

        if let Some(ref current) = existing {
            if current.status == WorkflowDraftStatus::Frozen {
                bail!(
                    "Workflow draft {} is frozen (planHash={}); unfreeze it before editing",
                    current.id,
                    current.plan_hash.as_deref().unwrap_or("unknown")
                );
            }
        }

        let max_rounds = req
            .max_rounds
            .or_else(|| existing.as_ref().map(|d| d.max_rounds))
            .unwrap_or(DEFAULT_WORKFLOW_MAX_ROUNDS)
            .clamp(1, 12);

        let now = now_rfc3339();
        let draft_id = req
            .id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(String::from)
            .unwrap_or_else(|| format!("draft_{}", &Uuid::new_v4().simple().to_string()[..12]));

        let source = req
            .source
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| existing.as_ref().map(|d| d.source.clone()))
            .unwrap_or_else(|| "user".to_string());

        let record = WorkflowDraftRecord {
            id: draft_id,
            title,
            summary: req.summary.unwrap_or_default().trim().to_string(),
            source,
            status: WorkflowDraftStatus::Draft,
            workspace_path: req
                .workspace_path
                .map(|p| p.trim().to_string())
                .filter(|p| !p.is_empty()),
            project_workspace_id: req
                .project_workspace_id
                .map(|p| p.trim().to_string())
                .filter(|p| !p.is_empty()),
            steps: normalized_steps,
            launched_workflow_id: None,
            max_rounds,
            frozen_at: None,
            plan_hash: None,
            created_at: existing
                .as_ref()
                .map(|d| d.created_at.clone())
                .unwrap_or_else(|| now.clone()),
            updated_at: now,
        };
        self.store
            .upsert_workflow_draft_with_delivery(&record, req.chief_delivery.as_ref())?;
        Ok(record)
    }

    /// Freezes (`freeze = true`) a workflow draft by locking its deterministic
    /// SHA-256 `plan_hash` and `frozen_at` timestamp, or unfreezes (`freeze = false`)
    /// it back to editable `Draft` state.
    pub fn freeze_workflow_draft(
        &self,
        draft_id: &str,
        freeze: bool,
    ) -> Result<WorkflowDraftRecord> {
        self.freeze_workflow_draft_resolved(draft_id, freeze, None, None, None)
    }

    /// Freezes or unfreezes a workflow draft using the SAME canonicalized execution
    /// snapshot (`steps`, `project_workspace_id`, `workspace_path`) that launch
    /// verifies (P1-02). Optimistically locks on `updated_at` inside SQLite.
    pub fn freeze_workflow_draft_resolved(
        &self,
        draft_id: &str,
        freeze: bool,
        resolved_steps: Option<Vec<WorkflowDraftStep>>,
        resolved_project_workspace_id: Option<String>,
        resolved_workspace_path: Option<String>,
    ) -> Result<WorkflowDraftRecord> {
        self.freeze_workflow_draft_resolved_at_revision(
            draft_id,
            freeze,
            None,
            None,
            resolved_steps,
            resolved_project_workspace_id,
            resolved_workspace_path,
        )
    }

    /// Revision-pinned draft freeze/unfreeze (P1-02): verifies that the draft
    /// has not changed since the host first read it before async resolution.
    #[allow(clippy::too_many_arguments)]
    pub fn freeze_workflow_draft_resolved_at_revision(
        &self,
        draft_id: &str,
        freeze: bool,
        expected_updated_at: Option<&str>,
        expected_revision: Option<i64>,
        resolved_steps: Option<Vec<WorkflowDraftStep>>,
        resolved_project_workspace_id: Option<String>,
        resolved_workspace_path: Option<String>,
    ) -> Result<WorkflowDraftRecord> {
        let id = require_non_empty("draftId", draft_id)?;
        let (draft, current_revision) = self
            .store
            .get_workflow_draft_with_revision(&id)?
            .ok_or_else(|| anyhow!("Workflow draft not found: {id}"))?;
        if let Some(exp_rev) = expected_revision {
            if current_revision != exp_rev {
                bail!("Workflow draft {id} changed concurrently (expected revision {exp_rev}, found {current_revision}); reload and retry");
            }
        }
        if let Some(exp_upd) = expected_updated_at {
            if draft.updated_at != exp_upd {
                bail!("Workflow draft {id} changed concurrently; reload and retry");
            }
        }
        if !matches!(
            draft.status,
            WorkflowDraftStatus::Draft | WorkflowDraftStatus::Frozen
        ) {
            bail!(
                "Workflow draft {} is already {} and cannot be frozen/unfrozen",
                draft.id,
                draft.status.as_str()
            );
        }
        let cas_updated_at = expected_updated_at.unwrap_or(&draft.updated_at);
        let cas_revision = expected_revision.or(Some(current_revision));
        if freeze {
            let steps_in = resolved_steps.unwrap_or_else(|| draft.steps.clone());
            let normalized = normalize_and_validate_draft_steps(steps_in)?;
            let _ = topo_sort_draft_steps(&normalized)?;
            let max_rounds = draft.max_rounds.clamp(1, 12);
            let mut canonical_draft = draft.clone();
            canonical_draft.steps = normalized;
            canonical_draft.max_rounds = max_rounds;
            if let Some(pwid) = resolved_project_workspace_id {
                canonical_draft.project_workspace_id =
                    Some(pwid.trim().to_owned()).filter(|s| !s.is_empty());
            }
            if let Some(ws) = resolved_workspace_path {
                canonical_draft.workspace_path =
                    Some(ws.trim().to_owned()).filter(|s| !s.is_empty());
            }
            let hash = compute_workflow_plan_hash_for_draft(&canonical_draft);
            let frozen_at = now_rfc3339();
            self.store.set_workflow_draft_frozen_with_revision(
                &id,
                Some(cas_updated_at),
                cas_revision,
                WorkflowDraftStatus::Frozen,
                Some(&frozen_at),
                Some(&hash),
            )
        } else {
            self.store.set_workflow_draft_frozen_with_revision(
                &id,
                Some(cas_updated_at),
                cas_revision,
                WorkflowDraftStatus::Draft,
                None,
                None,
            )
        }
    }

    pub fn discard_workflow_draft(&self, draft_id: &str) -> Result<bool> {
        let id = require_non_empty("draftId", draft_id)?;
        self.store.discard_workflow_draft(&id)
    }

    pub fn launch_workflow_draft(&self, draft_id: &str) -> Result<LaunchWorkflowDraftResult> {
        let id = require_non_empty("draftId", draft_id)?;
        let (draft, rev) = self
            .store
            .get_workflow_draft_with_revision(&id)?
            .ok_or_else(|| anyhow!("Workflow draft not found: {id}"))?;
        let steps = draft.steps.clone();
        let project_ws_id = draft.project_workspace_id.clone();
        let ws_path = draft.workspace_path.clone();
        let updated_at = draft.updated_at.clone();
        self.launch_workflow_draft_resolved_at_revision(
            &id,
            Some(&updated_at),
            Some(rev),
            steps,
            project_ws_id,
            ws_path,
        )
    }

    pub fn launch_workflow_draft_resolved(
        &self,
        draft_id: &str,
        steps: Vec<WorkflowDraftStep>,
        project_workspace_id: Option<String>,
        workspace_path: Option<String>,
    ) -> Result<LaunchWorkflowDraftResult> {
        self.launch_workflow_draft_resolved_at_revision(
            draft_id,
            None,
            None,
            steps,
            project_workspace_id,
            workspace_path,
        )
    }

    /// Revision-pinned draft launch (P1-02): verifies the draft revision has
    /// not changed since the host began async workspace/assistant resolution.
    pub fn launch_workflow_draft_resolved_at_revision(
        &self,
        draft_id: &str,
        expected_updated_at: Option<&str>,
        expected_revision: Option<i64>,
        steps: Vec<WorkflowDraftStep>,
        project_workspace_id: Option<String>,
        workspace_path: Option<String>,
    ) -> Result<LaunchWorkflowDraftResult> {
        let id = require_non_empty("draftId", draft_id)?;
        let (draft, current_revision) = self
            .store
            .get_workflow_draft_with_revision(&id)?
            .ok_or_else(|| anyhow!("Workflow draft not found: {id}"))?;
        if let Some(exp_rev) = expected_revision {
            if current_revision != exp_rev {
                bail!("Workflow draft {id} changed concurrently (expected revision {exp_rev}, found {current_revision}); reload and retry");
            }
        }
        if let Some(exp_upd) = expected_updated_at {
            if draft.updated_at != exp_upd {
                bail!("Workflow draft {id} changed concurrently; reload and retry");
            }
        }
        let cas_revision = expected_revision.or(Some(current_revision));
        if !matches!(
            draft.status,
            WorkflowDraftStatus::Draft | WorkflowDraftStatus::Frozen
        ) {
            bail!(
                "Workflow draft {} is already {}",
                draft.id,
                draft.status.as_str()
            );
        }
        let normalized_steps = normalize_and_validate_draft_steps(steps)?;
        let ordered = topo_sort_draft_steps(&normalized_steps)?;
        let max_rounds = draft.max_rounds.clamp(1, 12);
        if draft.status == WorkflowDraftStatus::Frozen {
            let expected_hash = draft
                .plan_hash
                .as_deref()
                .ok_or_else(|| anyhow!("Frozen workflow draft {} is missing plan_hash", draft.id))?;
            let mut candidate = draft.clone();
            candidate.steps = normalized_steps.clone();
            candidate.max_rounds = max_rounds;
            candidate.project_workspace_id = project_workspace_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            candidate.workspace_path = workspace_path
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            let actual_hash = compute_workflow_plan_hash_for_draft(&candidate);
            if expected_hash != actual_hash {
                bail!(
                    "Frozen workflow draft {} plan hash mismatch (expected {expected_hash}, got {actual_hash}); unfreeze before modifying steps or defaults",
                    draft.id
                );
            }
        }
        let workflow_id = format!("wf_plan_{}", &Uuid::new_v4().simple().to_string()[..10]);
        let mut step_to_mission_id: HashMap<String, String> = HashMap::new();
        let mut batch = Vec::with_capacity(ordered.len());

        for step in ordered {
            let depends_on_mission_ids: Vec<String> = step
                .depends_on_step_ids
                .iter()
                .filter_map(|dep_step_id| step_to_mission_id.get(dep_step_id).cloned())
                .collect();
            let review_of_mission_id = step
                .review_of_step_id
                .as_deref()
                .and_then(|sid| step_to_mission_id.get(sid).cloned());
            let on_reject_mission_id = step
                .on_reject_step_id
                .as_deref()
                .and_then(|sid| step_to_mission_id.get(sid).cloned());
            let step_ws = step
                .workspace_path
                .clone()
                .or_else(|| workspace_path.clone());
            let req = DispatchMissionRequest {
                caller_tier: Some(AgentTier::Chief),
                // The store binds the persisted origin atomically with the whole DAG.
                chief_delivery: None,
                lead_assistant_id: step.lead_assistant_id.clone(),
                title: step.title.clone(),
                summary: if step.summary.trim().is_empty() {
                    Some(draft.summary.clone())
                } else {
                    Some(step.summary.clone())
                },
                kind: Some(MissionKind::Solo),
                workflow_id: Some(workflow_id.clone()),
                depends_on_mission_ids,
                artifacts: Vec::new(),
                item_id: None,
                workspace_path: step_ws,
                project_workspace_id: project_workspace_id.clone(),
                template_ids: if step.readonly {
                    vec!["researcher".to_string()]
                } else {
                    Vec::new()
                },
                allowed_paths: step.allowed_paths.clone(),
                forbidden_paths: step.forbidden_paths.clone(),
                done_means: step.done_means.clone(),
                model_id: step.model_id.clone(),
                reasoning_effort: step.reasoning_effort.clone(),
                service_tier: step.service_tier.clone(),
                fast_mode: step.fast_mode,
                preset_id: step.preset_id.clone(),
                target_session_id: step.target_session_id.clone(),
                session_policy: step.session_policy,
                verify_spec: step.verify_spec.clone(),
                review_of_mission_id,
                on_reject_mission_id,
                send_back_limit: Some(step.send_back_limit.min(5)),
                max_rounds: Some(max_rounds),
                discard_reason: None,
                redone_from_mission_id: None,
            };
            let result = self.dispatch_mission_inner(req, Some(&mut batch))?;
            step_to_mission_id.insert(step.id.clone(), result.mission.id);
        }

        // Even a synchronous launch hook must see the entire workflow. Otherwise a
        // fast root could claim success before its siblings have been inserted.
        let updated_draft = self.store.launch_workflow_batch(
            draft,
            cas_revision,
            &workflow_id,
            &mut batch,
            &EXECUTION_EPOCH,
        )?;
        let mut launched_missions = Vec::with_capacity(batch.len());
        for (mission, delegation, mandate) in batch {
            if delegation.status == DelegationStatus::Starting {
                if let Some(launch) = &self.launch_delegation {
                    launch(delegation, mission.workspace_path.clone(), mandate);
                }
            }
            launched_missions.push(mission);
        }

        Ok(LaunchWorkflowDraftResult {
            draft: updated_draft,
            workflow_id,
            missions: launched_missions,
        })
    }

    pub fn begin_worker(&self, worker_id: &str) -> Result<bool> {
        let started = self.store.begin_worker(worker_id, &EXECUTION_EPOCH)?;
        if started {
            if let Ok(Some(worker)) = self.store.get_worker(worker_id) {
                // Only capture baseline here when a non-worktree worker uses the
                // workspace directly, OR when an isolated worktree already exists.
                // Fresh isolated worktrees pin their baseline right after creation (P1-06).
                if worker.uses_worktree {
                    if let Some(wt_path) = worker.worktree_path.as_deref() {
                        if let Some(snap) = capture_baseline_if_git(Some(wt_path)) {
                            let _ = self
                                .store
                                .set_worker_baseline_snapshot_if_empty(worker_id, &snap);
                        }
                    }
                } else if let Ok(Some(mission)) = self.store.get_mission(&worker.mission_id) {
                    if let Some(snap) = capture_baseline_if_git(mission.workspace_path.as_deref()) {
                        let _ = self
                            .store
                            .set_worker_baseline_snapshot_if_empty(worker_id, &snap);
                    }
                }
            }
        }
        Ok(started)
    }

    /// Pins the Git baseline snapshot for a worker attempt once its isolated
    /// worktree is created and before its first turn executes. Never overwrites
    /// an existing snapshot so resumes preserve the original attempt baseline.
    pub fn record_worker_baseline_snapshot(
        &self,
        worker_id: &str,
        checkout_path: &Path,
    ) -> Result<bool> {
        let snap = capture_git_tree_snapshot(checkout_path)?;
        self.store
            .set_worker_baseline_snapshot_if_empty(worker_id, &snap)
    }

    /// Discards an existing mission with a mandatory reason, records a Chief
    /// Decision timeline entry, launches a fresh replacement mission (forcing
    /// `SessionReusePolicy::New`), and atomically rebinds any waiting `planned`
    /// downstream missions to depend on / review / bounce back to the new mission ID.
    pub fn redo_mission(&self, req: RedoMissionRequest) -> Result<DispatchMissionResult> {
        let (result, _cleanup) = self.redo_mission_with_cleanup(req)?;
        self.schedule();
        Ok(result)
    }

    /// Validates the request and atomically claims the redo inside SQLite BEFORE
    /// returning the exact old-attempt cleanup targets for post-commit teardown
    /// (P1-12 + P1-16). Does NOT schedule yet so the host completes old-attempt
    /// teardown before launching the replacement via `schedule_unlocked()`.
    pub fn redo_mission_with_cleanup(
        &self,
        req: RedoMissionRequest,
    ) -> Result<(DispatchMissionResult, AttemptCleanupTarget)> {
        let old_id = require_non_empty("missionId", &req.mission_id)?;
        let discard_reason = require_non_empty("discardReason", &req.discard_reason)?;
        let old_mission = self
            .store
            .get_mission(&old_id)?
            .ok_or_else(|| anyhow!("Mission not found: {old_id}"))?;
        if old_mission.status == MissionStatus::Cancelled {
            bail!("Mission {old_id} is already cancelled and cannot be redone");
        }
        let expected = crate::store::RedoExpectedState {
            expected_updated_at: old_mission.updated_at.clone(),
            expected_status: old_mission.status,
            expected_send_back_count: old_mission.send_back_count,
            expected_workflow_round: old_mission.workflow_round,
            expected_attempt_id: old_mission.verify_attempt_id.clone(),
        };
        let old_delegation = self
            .store
            .list_delegations()?
            .into_iter()
            .find(|d| d.mission_id == old_id);
        let old_mandate = self.store.delegation_mandate(&old_id)?;
        let old_workers = self.store.list_workers_for_mission(&old_id)?;
        let cfg = self.store.get_chief_config()?;
        let now = now_rfc3339();
        let new_mission_id = format!("msn_{}", Uuid::new_v4().simple());

        let base_summary = old_mission.summary.trim();
        let new_summary = if base_summary.is_empty() {
            format!("## Prior Attempt Discarded\nReason: {discard_reason}")
        } else {
            format!("## Prior Attempt Discarded\nReason: {discard_reason}\n\n{base_summary}")
        };

        let inherited_mandate = old_mandate
            .clone()
            .or_else(|| old_workers.first().map(|w| w.mandate.clone()))
            .unwrap_or_else(|| WorkerMandate {
                goal: old_mission.title.clone(),
                summary: old_mission.summary.clone(),
                ..Default::default()
            });

        let model_id = req
            .override_model_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or(inherited_mandate.model_id.clone());
        let reasoning_effort = normalize_reasoning_effort(req.override_reasoning_effort.as_deref())
            .or_else(|| inherited_mandate.reasoning_effort.clone());

        // Do not pre-capture the main checkout HEAD as a worktree worker's baseline (P1-06).
        let baseline_snapshot = if old_mission.delegated_by_chief {
            capture_baseline_if_git(old_mission.workspace_path.as_deref())
        } else {
            None
        };
        let mut new_mission = MissionRecord {
            id: new_mission_id.clone(),
            lead_assistant_id: old_mission.lead_assistant_id.clone(),
            delegated_by_chief: old_mission.delegated_by_chief,
            workflow_id: old_mission.workflow_id.clone(),
            depends_on_mission_ids: old_mission.depends_on_mission_ids.clone(),
            artifacts: Vec::new(),
            item_id: old_mission.item_id.clone(),
            workspace_path: old_mission.workspace_path.clone(),
            title: old_mission.title.clone(),
            summary: new_summary.clone(),
            kind: old_mission.kind,
            // Always inserted as Planned inside redo_mission_atomic; unified scheduler promotes it (P1-16).
            status: MissionStatus::Planned,
            retry_count: 0,
            max_retries: cfg.max_retry_rounds,
            verify_spec: old_mission.verify_spec.clone(),
            verify_rounds_used: if req.reset_verify_rounds {
                0
            } else {
                old_mission.verify_rounds_used
            },
            last_verify_evidence: None,
            review_of_mission_id: old_mission.review_of_mission_id.clone(),
            on_reject_mission_id: old_mission.on_reject_mission_id.clone(),
            send_back_limit: old_mission.send_back_limit,
            send_back_count: old_mission.send_back_count,
            workflow_round: old_mission.workflow_round,
            max_rounds: old_mission.max_rounds,
            last_send_back_reason: old_mission.last_send_back_reason.clone(),
            discard_reason: None,
            redone_from_mission_id: Some(old_id.clone()),
            scope_audit: None,
            baseline_snapshot,
            verify_attempt_id: None,
            active_verify_job_id: None,
            active_verify_cmd_index: None,
            created_at: now.clone(),
            updated_at: now.clone(),
        };

        let new_mandate = WorkerMandate {
            chief_delivery: old_mandate.and_then(|m| m.chief_delivery),
            goal: old_mission.title.clone(),
            summary: new_summary.clone(),
            allowed_paths: inherited_mandate.allowed_paths,
            forbidden_paths: inherited_mandate.forbidden_paths,
            done_means: inherited_mandate.done_means,
            isolate_worktree: inherited_mandate.isolate_worktree,
            readonly: inherited_mandate.readonly,
            model_id,
            reasoning_effort,
            service_tier: inherited_mandate.service_tier,
            fast_mode: inherited_mandate.fast_mode,
            preset_id: inherited_mandate.preset_id,
            // Force a fresh window to avoid inheriting polluted prior context.
            target_session_id: None,
            session_policy: Some(SessionReusePolicy::New),
        };

        let (result, cleanup) = if old_mission.delegated_by_chief {
            let mut delegation = DelegationRecord {
                delegation_id: format!("dlg_{}", Uuid::new_v4().simple()),
                mission_id: new_mission_id.clone(),
                target_assistant_id: new_mission.lead_assistant_id.clone(),
                target_workspace_id: None,
                project_workspace_id: old_delegation
                    .as_ref()
                    .and_then(|d| d.project_workspace_id.clone()),
                session_id: None,
                turn_id: None,
                engine: None,
                reused_session: false,
                status: DelegationStatus::Queued,
                execution: (&new_mandate).into(),
                progress: None,
                active_jobs: Vec::new(),
                title: new_mission.title.clone(),
                summary: new_summary,
                last_report: None,
                created_at: now.clone(),
                updated_at: now,
            };
            let cleanup = self.store.redo_mission_atomic(
                &old_id,
                &discard_reason,
                &expected,
                &mut new_mission,
                &[],
                Some((&mut delegation, &new_mandate, &EXECUTION_EPOCH)),
            )?;
            (
                DispatchMissionResult {
                    mission: new_mission,
                    workers: Vec::new(),
                    delegation: Some(delegation),
                },
                cleanup,
            )
        } else {
            let templates = builtin_subagent_templates();
            let tpl_ids: Vec<String> = old_workers
                .iter()
                .filter(|w| w.superseded_by.is_none())
                .map(|w| w.template_id.clone())
                .collect();
            let selected_tpls = resolve_templates(&templates, old_mission.kind, &tpl_ids);
            let mut workers = Vec::with_capacity(selected_tpls.len());
            let mut layer0_ids = Vec::new();
            for (idx, tpl) in selected_tpls.iter().enumerate() {
                let worker_id = format!("wrk_{}", Uuid::new_v4().simple());
                let layer = if is_second_layer_template(tpl, idx, old_mission.kind) {
                    1
                } else {
                    0
                };
                if layer == 0 {
                    layer0_ids.push(worker_id.clone());
                }
                let claim_key = tpl
                    .uses_worktree
                    .then(|| item_claim_key(new_mission.item_id.as_deref(), &worker_id));
                workers.push(WorkerRunRecord {
                    id: worker_id.clone(),
                    mission_id: new_mission_id.clone(),
                    lead_assistant_id: new_mission.lead_assistant_id.clone(),
                    item_id: new_mission.item_id.clone(),
                    template_id: tpl.id.clone(),
                    role_name: format!("{}-{}", tpl.role_prefix, &worker_id[4..8]),
                    title: if old_mission.kind == MissionKind::Solo {
                        new_mission.title.clone()
                    } else {
                        format!("{} · {}", new_mission.title, tpl.label)
                    },
                    engine: tpl.engine.clone(),
                    layer,
                    status: WorkerRunStatus::Queued,
                    uses_worktree: tpl.uses_worktree,
                    worktree_id: None,
                    worktree_path: None,
                    branch: None,
                    claim_key,
                    depends_on: Vec::new(),
                    retry_round: 0,
                    superseded_by: None,
                    mandate: WorkerMandate {
                        isolate_worktree: tpl.uses_worktree,
                        readonly: tpl.readonly,
                        ..new_mandate.clone()
                    },
                    handoff: None,
                    started_at: now.clone(),
                    updated_at: now.clone(),
                    finished_at: None,
                });
            }
            for worker in workers.iter_mut().filter(|w| w.layer > 0) {
                worker.depends_on.clone_from(&layer0_ids);
            }
            let cleanup = self.store.redo_mission_atomic(
                &old_id,
                &discard_reason,
                &expected,
                &mut new_mission,
                &workers,
                None,
            )?;
            (
                DispatchMissionResult {
                    mission: new_mission,
                    workers,
                    delegation: None,
                },
                cleanup,
            )
        };

        let _ = self.memory.record_structured_event(
            &old_mission.lead_assistant_id,
            DigestCategory::Decision,
            &format!("Mission discarded & redone: {}", old_mission.title),
            &format!(
                "Discarded {old_id} -> new attempt {}. Reason: {discard_reason}",
                result.mission.id
            ),
            vec!["redo".to_owned(), "discarded".to_owned()],
            old_mission.item_id.clone(),
        );
        Ok((result, cleanup))
    }

    /// Explicitly bounces a review/gate mission back to its upstream target
    /// (`on_reject_mission_id`, falling back to `review_of_mission_id`), enforcing
    /// dual circuit breakers, same-workflow ancestry, and intermediate node reset
    /// atomically inside one `BEGIN IMMEDIATE` write transaction (P1-13~P1-17).
    pub fn send_back_mission(&self, req: SendBackMissionRequest) -> Result<SendBackMissionResult> {
        let (result, _cleanup) = self.send_back_mission_with_cleanup(req)?;
        if !result.circuit_broken {
            self.schedule();
        }
        Ok(result)
    }

    /// Does NOT call `schedule()` before returning `cleanup` so the host finishes
    /// stopping old-generation runtimes BEFORE launching the new attempt (P1-12).
    pub fn send_back_mission_with_cleanup(
        &self,
        req: SendBackMissionRequest,
    ) -> Result<(SendBackMissionResult, AttemptCleanupTarget)> {
        let mission_id = require_non_empty("missionId", &req.mission_id)?;
        let reason = require_non_empty("reason", &req.reason)?;
        let outcome = self
            .store
            .execute_send_back_atomic(&mission_id, &reason, None, SendBackCasGuard::default())?
            .ok_or_else(|| anyhow!("Mission {mission_id} changed concurrently during send-back"))?;
        let cleanup = self.handle_send_back_outcome(&outcome, &reason);
        match outcome {
            SendBackTxOutcome::CircuitBroken {
                target_mission,
                edge_count,
                wf_round,
                message,
                ..
            } => Ok((
                SendBackMissionResult {
                    bounced_to_mission_id: target_mission.id,
                    send_back_count: edge_count,
                    workflow_round: wf_round,
                    circuit_broken: true,
                    message,
                },
                cleanup,
            )),
            SendBackTxOutcome::Bounced {
                target_mission,
                next_send_back_count,
                next_workflow_round,
                edge_limit,
                max_rounds,
                ..
            } => Ok((
                SendBackMissionResult {
                    bounced_to_mission_id: target_mission.id.clone(),
                    send_back_count: next_send_back_count,
                    workflow_round: next_workflow_round,
                    circuit_broken: false,
                    message: format!(
                        "Sent back to {} (bounce {next_send_back_count}/{edge_limit}, round {next_workflow_round}/{max_rounds})",
                        target_mission.id
                    ),
                },
                cleanup,
            )),
        }
    }

    /// Persist the time of observed turn activity, never the time of an idle poll.
    /// A throttled, no-longer-running, or foreign-epoch run returns no receipt.
    pub fn record_worker_activity(
        &self,
        worker_id: &str,
        observed_at: DateTime<Utc>,
    ) -> Result<Option<ActivityReceipt>> {
        self.store
            .record_worker_activity(worker_id, &EXECUTION_EPOCH, observed_at)
    }

    pub fn runtime_finished(&self, worker_id: &str) -> Result<()> {
        self.store
            .mark_runtime_finished(worker_id, &EXECUTION_EPOCH)?;
        self.schedule();
        Ok(())
    }

    pub fn cancel_worker(&self, worker_id: &str) -> Result<Vec<String>> {
        let worker = self
            .store
            .get_worker(worker_id)?
            .ok_or_else(|| anyhow!("Worker not found: {worker_id}"))?;
        let cancelled = self.store.cancel(&worker.mission_id, Some(worker_id))?;
        self.schedule();
        if let Err(error) = self.reconcile_stale_alerts_and_conflicts() {
            log::warn!(
                "Super-Agent failed to reconcile stale alerts after cancelling worker {worker_id}: {error:#}"
            );
        }
        Ok(cancelled)
    }

    pub fn cancel_mission(&self, mission_id: &str) -> Result<Vec<String>> {
        Ok(self
            .cancel_mission_detailed(mission_id, None)?
            .cancelled_worker_ids)
    }

    pub fn cancel_mission_detailed(
        &self,
        mission_id: &str,
        reason: Option<&str>,
    ) -> Result<CancelMissionDetailedResult> {
        let (cancelled_worker_ids, cancelled_verify_job_ids) =
            self.store.cancel_with_reason_detailed(mission_id, None, reason)?;
        let cascade_reason = reason
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("upstream mission cancelled");
        let cascaded_downstream_mission_ids =
            self.cascade_blocked_downstream(mission_id, cascade_reason, None);
        self.schedule();
        if let Err(error) = self.reconcile_stale_alerts_and_conflicts() {
            log::warn!(
                "Super-Agent failed to reconcile stale alerts after cancelling mission {mission_id}: {error:#}"
            );
        }
        let mut cancelled_mission_ids =
            Vec::with_capacity(1 + cascaded_downstream_mission_ids.len());
        cancelled_mission_ids.push(mission_id.to_string());
        cancelled_mission_ids.extend(cascaded_downstream_mission_ids.iter().cloned());
        Ok(CancelMissionDetailedResult {
            cancelled_count: cancelled_mission_ids.len(),
            cancelled_mission_ids,
            cascaded_downstream_mission_ids,
            cancelled_worker_ids,
            cancelled_verify_job_ids,
        })
    }

    pub fn update_chief_config(&self, patch: ChiefConfigPatch) -> Result<ChiefConfig> {
        let mut cfg = self.store.get_chief_config()?;
        if let Some(name) = patch.display_name {
            if !name.trim().is_empty() {
                cfg.display_name = name.trim().to_string();
            }
        }
        if let Some(engine) = patch.engine {
            if !engine.trim().is_empty() {
                cfg.engine = engine.trim().to_string();
            }
        }
        if let Some(model_id) = patch.model_id {
            let trimmed = model_id.trim();
            cfg.model_id = (!trimmed.is_empty()).then(|| trimmed.to_string());
        }
        if let Some(proactive) = patch.proactive_enabled {
            cfg.proactive_enabled = proactive;
        }
        if let Some(cooldown) = patch.patrol_cooldown_secs {
            cfg.patrol_cooldown_secs = cooldown.max(30);
        }
        if let Some(stall) = patch.stall_threshold_secs {
            cfg.stall_threshold_secs = stall.max(60);
        }
        if let Some(cap) = patch.max_concurrent_write_workers {
            cfg.max_concurrent_write_workers = cap.clamp(1, 32);
        }
        if let Some(retries) = patch.max_retry_rounds {
            cfg.max_retry_rounds = retries.min(5);
        }
        cfg.updated_at = now_rfc3339();
        self.store.save_chief_config(&cfg)?;
        self.schedule();
        Ok(cfg)
    }

    pub async fn overview(&self) -> Result<SuperAgentOverview> {
        self.overview_for(None).await
    }

    pub async fn overview_for(&self, mission_id: Option<String>) -> Result<SuperAgentOverview> {
        let store = self.store.clone();
        let (
            chief_config,
            pool_stats,
            profiles,
            runs,
            workflow_drafts,
            recent_timeline,
        ) = tokio::task::spawn_blocking(move || -> Result<_> {
            let chief_config = store.get_chief_config()?;
            let pool_stats = store.global_pool_stats()?;
            let profiles = store.list_assistant_profiles()?;
            let runs = store.overview_runs(mission_id.as_deref())?;
            let workflow_drafts: Vec<WorkflowDraftRecord> = store.list_active_workflow_drafts()?;
            let mut recent_timeline = store.list_timeline(false, 20)?;
            for entry in &mut recent_timeline {
                crate::store::preview(&mut entry.summary, 256);
            }
            Ok((
                chief_config,
                pool_stats,
                profiles,
                runs,
                workflow_drafts,
                recent_timeline,
            ))
        })
        .await
        .map_err(|err| anyhow!("super_agent overview task join error: {err}"))??;
        let vector_config = self.memory.get_vector_config().await?;

        Ok(SuperAgentOverview {
            chief_config,
            templates: builtin_subagent_templates(),
            pool_stats,
            profiles,
            missions: runs.missions,
            workers: runs.workers,
            delegations: runs.delegations,
            history_totals: Some(runs.totals),
            workflow_drafts,
            pending_approvals: runs.pending_approvals,
            active_alerts: runs.active_alerts,
            active_threads: runs.active_threads,
            recent_timeline,
            vector_config,
        })
    }

    // -----------------------------------------------------------------------
    // Mission Dispatch (L2->L1 or L1->L0) & Concurrency Cap Enforcement
    // -----------------------------------------------------------------------

    pub fn dispatch_mission(&self, req: DispatchMissionRequest) -> Result<DispatchMissionResult> {
        self.dispatch_mission_inner(req, None)
    }

    fn dispatch_mission_inner(
        &self,
        req: DispatchMissionRequest,
        draft_batch: Option<&mut Vec<(MissionRecord, DelegationRecord, WorkerMandate)>>,
    ) -> Result<DispatchMissionResult> {
        let caller = req.caller_tier.unwrap_or(AgentTier::Assistant);
        match caller {
            AgentTier::Chief => {
                validate_delegation_edge(AgentTier::Chief, AgentTier::Assistant)
                    .map_err(|e| anyhow!(e))?;
            }
            AgentTier::Assistant => {
                validate_delegation_edge(AgentTier::Assistant, AgentTier::Worker)
                    .map_err(|e| anyhow!(e))?;
            }
            AgentTier::Worker => {
                validate_delegation_edge(AgentTier::Worker, AgentTier::Worker)
                    .map_err(|e| anyhow!(e))?;
            }
        }

        let lead_assistant_id = require_non_empty("leadAssistantId", &req.lead_assistant_id)?;
        let title = require_non_empty("title", &req.title)?;
        let cfg = self.store.get_chief_config()?;
        let templates = builtin_subagent_templates();
        let kind = req.kind.unwrap_or_else(|| {
            if req.template_ids.len() > 1 {
                MissionKind::Squad
            } else {
                MissionKind::Solo
            }
        });

        let selected_tpls = resolve_templates(&templates, kind, &req.template_ids);
        if caller != AgentTier::Chief && selected_tpls.iter().any(|tpl| tpl.uses_worktree) {
            require_git_workspace(req.workspace_path.as_deref())?
                .paths(&req.allowed_paths, &req.forbidden_paths)?;
        }

        let now = now_rfc3339();
        let mission_id = format!("msn_{}", Uuid::new_v4().simple());

        // Validate cross-assistant upstream mission dependencies (DAG)
        let mut depends_on_mission_ids = Vec::new();
        let mut seen_deps = HashSet::new();
        let mut upstream_blocked = false;
        let mut inherited_workflow_id: Option<String> = None;
        for raw_dep in &req.depends_on_mission_ids {
            let dep_id = raw_dep.trim();
            if dep_id.is_empty() || !seen_deps.insert(dep_id.to_string()) {
                continue;
            }
            // Draft dependencies are already topologically validated and all new.
            if draft_batch.is_some() {
                upstream_blocked = true;
                depends_on_mission_ids.push(dep_id.to_string());
                continue;
            }
            let upstream = self
                .store
                .get_mission(dep_id)?
                .ok_or_else(|| anyhow!("Upstream mission not found: {dep_id}"))?;
            if matches!(
                upstream.status,
                MissionStatus::Failed | MissionStatus::Cancelled
            ) {
                bail!(
                    "Cannot depend on upstream mission {dep_id} in terminal state {}",
                    upstream.status.as_str()
                );
            }
            if inherited_workflow_id.is_none() {
                inherited_workflow_id = upstream
                    .workflow_id
                    .clone()
                    .or_else(|| Some(upstream.id.clone()));
            }
            if upstream.status != MissionStatus::Completed {
                upstream_blocked = true;
            }
            depends_on_mission_ids.push(dep_id.to_string());
        }

        let workflow_id = req
            .workflow_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or(inherited_workflow_id);

        let initial_artifacts: Vec<MissionArtifact> = req
            .artifacts
            .into_iter()
            .map(|mut artifact| {
                if artifact.id.trim().is_empty() {
                    artifact.id = format!("art_{}", Uuid::new_v4().simple());
                }
                if artifact.created_at.trim().is_empty() {
                    artifact.created_at = now.clone();
                }
                artifact
            })
            .collect();

        // Do not pre-capture the main checkout HEAD as a worktree worker's baseline (P1-06).
        let is_worktree_worker =
            caller != AgentTier::Chief && selected_tpls.iter().any(|tpl| tpl.uses_worktree);
        let baseline_snapshot = if is_worktree_worker {
            None
        } else {
            capture_baseline_if_git(req.workspace_path.as_deref())
        };
        let verify_spec = req.verify_spec.and_then(|s| s.normalized());
        let review_of_mission_id = req
            .review_of_mission_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let on_reject_mission_id = req
            .on_reject_mission_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        // N09: Authoritative replacement links are created exclusively by `redo_mission_atomic`.
        if req
            .redone_from_mission_id
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
        {
            bail!("redoneFromMissionId is managed exclusively by redo_mission and cannot be supplied on dispatch");
        }

        // N15: If direct dispatch sets `reviewOfMissionId` without explicit `workflowId`
        // or `dependsOnMissionIds`, inherit the target's stable workflow identity first.
        let mut effective_workflow_id = workflow_id;
        if draft_batch.is_none() && effective_workflow_id.is_none() {
            if let Some(tid) = review_of_mission_id.as_deref() {
                if let Some(target) = self.store.get_mission(tid)? {
                    effective_workflow_id = target
                        .workflow_id
                        .clone()
                        .or_else(|| Some(target.id.clone()));
                }
            }
        }
        let workflow_id = effective_workflow_id;

        // Validate review/bounce-back target bindings on direct dispatches (P1-17 + N15).
        if draft_batch.is_none()
            && (review_of_mission_id.is_some() || on_reject_mission_id.is_some())
        {
            let wf_id_ref = workflow_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    anyhow!("reviewOfMissionId / onRejectMissionId requires a workflowId or upstream dependency in the same workflow")
                })?;
            let wf_missions = self.store.list_missions(true)?;
            let mut wf_by_id: HashMap<String, &MissionRecord> = HashMap::new();
            for m in &wf_missions {
                if m.workflow_id.as_deref() == Some(wf_id_ref)
                    || (m.workflow_id.is_none() && m.id == wf_id_ref)
                {
                    wf_by_id.insert(m.id.clone(), m);
                }
            }
            let delegations = self.store.list_delegations()?;
            let dlg_missions: HashSet<String> =
                delegations.into_iter().map(|d| d.mission_id).collect();
            for (label, target_opt) in [
                ("reviewOfMissionId", review_of_mission_id.as_deref()),
                ("onRejectMissionId", on_reject_mission_id.as_deref()),
            ] {
                let Some(tid) = target_opt else { continue };
                if tid == mission_id {
                    bail!("{label} cannot reference the mission itself");
                }
                let target = self
                    .store
                    .get_mission(tid)?
                    .ok_or_else(|| anyhow!("{label} target mission not found: {tid}"))?;
                if matches!(
                    target.status,
                    MissionStatus::Cancelled | MissionStatus::Failed
                ) {
                    bail!(
                        "{label} target mission {tid} is in terminal state {}",
                        target.status.as_str()
                    );
                }
                if target.workflow_id.as_deref() != Some(wf_id_ref)
                    && !(target.workflow_id.is_none() && target.id == wf_id_ref)
                {
                    bail!(
                        "{label} target mission '{tid}' belongs to workflow {:?}, not '{wf_id_ref}'",
                        target.workflow_id
                    );
                }
                if label == "reviewOfMissionId" {
                    // N15: Automatically add the reviewed target as a forward dependency
                    // (matching workflow draft normalization) so a review never runs before its target.
                    if !depends_on_mission_ids.iter().any(|d| d == tid) {
                        depends_on_mission_ids.push(tid.to_string());
                    }
                    if target.status != MissionStatus::Completed {
                        upstream_blocked = true;
                    }
                }
                if !dlg_missions.contains(tid) {
                    bail!(
                        "{label} target mission '{tid}' has no delegation execution unit to restart on send-back"
                    );
                }
            }
            // Recompute upstream ancestors AFTER auto-adding `reviewOfMissionId` (N15)
            // and reject any cycle or non-ancestor `onRejectMissionId`.
            let mut all_ancestors: HashSet<String> = HashSet::new();
            let mut stack: Vec<String> = depends_on_mission_ids.clone();
            while let Some(node) = stack.pop() {
                if node == mission_id {
                    bail!("Forward dependency cycle detected while validating reviewOfMissionId/onRejectMissionId");
                }
                if all_ancestors.insert(node.clone()) {
                    if let Some(m) = wf_by_id.get(&node) {
                        for dep in &m.depends_on_mission_ids {
                            stack.push(dep.clone());
                        }
                    }
                }
            }
            if let Some(tid) = on_reject_mission_id.as_deref() {
                if !all_ancestors.contains(tid) {
                    bail!(
                        "onRejectMissionId target '{tid}' must be an upstream ancestor in dependsOnMissionIds within workflow '{wf_id_ref}'"
                    );
                }
            }
        }
        let initial_mission_status = if upstream_blocked {
            MissionStatus::Planned
        } else {
            MissionStatus::Running
        };
        let send_back_limit = req
            .send_back_limit
            .unwrap_or(DEFAULT_SEND_BACK_LIMIT)
            .min(5);
        // N07: Inherit workflow's authoritative persisted `max_rounds` cap and reject conflicting overrides.
        let max_rounds = if let (None, Some(wf_id)) = (&draft_batch, workflow_id.as_deref()) {
            if let Some(existing_cap) = self.store.get_workflow_max_rounds(wf_id)? {
                if let Some(explicit) = req.max_rounds {
                    let normalized_explicit = explicit.clamp(1, 12);
                    if normalized_explicit != existing_cap {
                        bail!(
                            "Conflicting maxRounds ({normalized_explicit}) for workflow '{wf_id}' (authoritative cap is {existing_cap})"
                        );
                    }
                }
                existing_cap
            } else {
                req.max_rounds
                    .unwrap_or(DEFAULT_WORKFLOW_MAX_ROUNDS)
                    .clamp(1, 12)
            }
        } else {
            req.max_rounds
                .unwrap_or(DEFAULT_WORKFLOW_MAX_ROUNDS)
                .clamp(1, 12)
        };

        let mission = MissionRecord {
            id: mission_id.clone(),
            lead_assistant_id: lead_assistant_id.clone(),
            delegated_by_chief: caller == AgentTier::Chief,
            workflow_id,
            depends_on_mission_ids,
            artifacts: initial_artifacts,
            item_id: req.item_id.clone(),
            workspace_path: req.workspace_path.clone(),
            title: title.clone(),
            summary: req.summary.unwrap_or_default(),
            kind,
            status: initial_mission_status,
            retry_count: 0,
            max_retries: cfg.max_retry_rounds,
            verify_spec,
            verify_rounds_used: 0,
            last_verify_evidence: None,
            review_of_mission_id,
            on_reject_mission_id,
            send_back_limit,
            send_back_count: 0,
            workflow_round: 0,
            max_rounds,
            last_send_back_reason: None,
            discard_reason: req
                .discard_reason
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            redone_from_mission_id: None,
            scope_audit: None,
            baseline_snapshot,
            verify_attempt_id: None,
            active_verify_job_id: None,
            active_verify_cmd_index: None,
            created_at: now.clone(),
            updated_at: now.clone(),
        };

        let mandate = WorkerMandate {
            goal: title.clone(),
            summary: mission.summary.clone(),
            allowed_paths: req.allowed_paths,
            forbidden_paths: req.forbidden_paths,
            done_means: req.done_means.unwrap_or_else(|| {
                "Verify the result against the mission and report the evidence".to_owned()
            }),
            model_id: req.model_id.and_then(|m| {
                let trimmed = m.trim();
                (!trimmed.is_empty()).then(|| trimmed.to_owned())
            }),
            reasoning_effort: normalize_reasoning_effort(req.reasoning_effort.as_deref()),
            service_tier: normalize_service_tier(req.service_tier.as_deref(), req.fast_mode),
            fast_mode: resolve_effective_fast_mode(req.service_tier.as_deref(), req.fast_mode),
            preset_id: req.preset_id.and_then(|p| {
                let trimmed = p.trim();
                (!trimmed.is_empty()).then(|| trimmed.to_owned())
            }),
            target_session_id: req.target_session_id.and_then(|sid| {
                let trimmed = sid.trim();
                (!trimmed.is_empty()).then(|| trimmed.to_owned())
            }),
            session_policy: req.session_policy,
            ..Default::default()
        };
        if caller == AgentTier::Chief {
            let launch = self
                .launch_delegation
                .as_ref()
                .ok_or_else(|| anyhow!("This host does not support receiving delegated turns"))?;
            let readonly = !req.template_ids.is_empty()
                && selected_tpls.iter().all(|template| template.readonly);
            let mandate = WorkerMandate {
                chief_delivery: req.chief_delivery,
                readonly,
                ..mandate
            };
            let initial_delegation_status = if upstream_blocked {
                DelegationStatus::Queued
            } else {
                DelegationStatus::Starting
            };
            let delegation = DelegationRecord {
                delegation_id: format!("dlg_{}", Uuid::new_v4().simple()),
                mission_id,
                target_assistant_id: lead_assistant_id,
                target_workspace_id: None,
                project_workspace_id: req.project_workspace_id,
                session_id: None,
                turn_id: None,
                engine: None,
                reused_session: false,
                status: initial_delegation_status,
                execution: (&mandate).into(),
                progress: None,
                active_jobs: Vec::new(),
                title,
                summary: mission.summary.clone(),
                last_report: None,
                created_at: now.clone(),
                updated_at: now,
            };
            if let Some(batch) = draft_batch {
                batch.push((mission.clone(), delegation.clone(), mandate));
            } else {
                self.store.insert_mission_with_delegation(
                    &mission,
                    &delegation,
                    &mandate,
                    &EXECUTION_EPOCH,
                )?;
                if !upstream_blocked {
                    launch(delegation.clone(), mission.workspace_path.clone(), mandate);
                } else {
                    // Re-check in case upstream completed concurrently during insert
                    self.schedule();
                }
            }
            return Ok(DispatchMissionResult {
                mission,
                workers: Vec::new(),
                delegation: Some(delegation),
            });
        }
        let mut workers = Vec::with_capacity(selected_tpls.len());
        let mut layer0_ids = Vec::new();
        for (idx, tpl) in selected_tpls.iter().enumerate() {
            let worker_id = format!("wrk_{}", Uuid::new_v4().simple());
            let layer = if is_second_layer_template(tpl, idx, kind) {
                1
            } else {
                0
            };
            if layer == 0 {
                layer0_ids.push(worker_id.clone());
            }
            let depends_on = Vec::new();
            let claim_key = tpl
                .uses_worktree
                .then(|| item_claim_key(req.item_id.as_deref(), &worker_id));
            let branch = None;

            workers.push(WorkerRunRecord {
                id: worker_id.clone(),
                mission_id: mission_id.clone(),
                lead_assistant_id: lead_assistant_id.clone(),
                item_id: req.item_id.clone(),
                template_id: tpl.id.clone(),
                role_name: format!("{}-{}", tpl.role_prefix, &worker_id[4..8]),
                title: if kind == MissionKind::Solo {
                    title.clone()
                } else {
                    format!("{title} · {}", tpl.label)
                },
                engine: tpl.engine.clone(),
                layer,
                status: WorkerRunStatus::Queued,
                uses_worktree: tpl.uses_worktree,
                worktree_id: None,
                worktree_path: None,
                branch,
                claim_key,
                depends_on,
                retry_round: 0,
                superseded_by: None,
                mandate: WorkerMandate {
                    isolate_worktree: tpl.uses_worktree,
                    readonly: tpl.readonly,
                    ..mandate.clone()
                },
                handoff: None,
                started_at: now.clone(),
                updated_at: now.clone(),
                finished_at: None,
            });
        }

        for worker in workers.iter_mut().filter(|w| w.layer > 0) {
            worker.depends_on.clone_from(&layer0_ids);
        }
        self.store.insert_mission_with_workers(&mission, &workers)?;
        self.schedule();
        log::info!(
            "super_agent: dispatched {:?} mission {} for lead {} with {} workers",
            kind,
            mission.id,
            lead_assistant_id,
            workers.len()
        );
        Ok(DispatchMissionResult {
            mission,
            workers,
            delegation: None,
        })
    }

    /// Dynamically pulls a new temporary L0 subagent into an existing Squad mission.
    pub fn reinforce_squad(&self, req: ReinforceSquadRequest) -> Result<WorkerRunRecord> {
        let mission = self
            .store
            .get_mission(&req.mission_id)?
            .ok_or_else(|| anyhow!("Mission not found: {}", req.mission_id))?;
        if mission.status.is_terminal() {
            bail!("Cannot reinforce a terminal mission: {}", mission.id);
        }

        let templates = builtin_subagent_templates();
        let tpl = templates
            .iter()
            .find(|t| t.id == req.template_id)
            .cloned()
            .ok_or_else(|| anyhow!("Unknown subagent template: {}", req.template_id))?;

        let is_verify_layer = tpl.id == "verifier" || tpl.id == "researcher";
        let layer = u32::from(is_verify_layer);
        let now = now_rfc3339();
        let worker_id = format!("wrk_{}", Uuid::new_v4().simple());
        let claim_key = tpl
            .uses_worktree
            .then(|| item_claim_key(mission.item_id.as_deref(), &worker_id));
        let branch = None;
        let inherited = match self.store.delegation_mandate(&mission.id)? {
            Some(mandate) => mandate,
            None => self
                .store
                .list_workers_for_mission(&mission.id)?
                .into_iter()
                .next()
                .map(|worker| worker.mandate)
                .unwrap_or_else(|| WorkerMandate {
                    goal: mission.title.clone(),
                    summary: mission.summary.clone(),
                    ..Default::default()
                }),
        };
        if tpl.uses_worktree {
            require_git_workspace(mission.workspace_path.as_deref())?
                .scope(&inherited)?;
        }
        if inherited.readonly && !tpl.readonly && mission.delegated_by_chief {
            bail!("Cannot add a write worker to a read-only delegation");
        }

        let mut worker = WorkerRunRecord {
            id: worker_id.clone(),
            mission_id: mission.id.clone(),
            lead_assistant_id: mission.lead_assistant_id.clone(),
            item_id: mission.item_id.clone(),
            template_id: tpl.id.clone(),
            role_name: format!("{}-{}", tpl.role_prefix, &worker_id[4..8]),
            title: req
                .title
                .filter(|t| !t.trim().is_empty())
                .unwrap_or_else(|| format!("{} · {}", mission.title, tpl.label)),
            engine: tpl.engine.clone(),
            layer,
            status: WorkerRunStatus::Queued,
            uses_worktree: tpl.uses_worktree,
            worktree_id: None,
            worktree_path: None,
            branch,
            claim_key,
            depends_on: Vec::new(),
            retry_round: 0,
            superseded_by: None,
            mandate: WorkerMandate {
                // A reinforced L0 worker must not inherit the Chief's return address.
                chief_delivery: None,
                done_means: req.done_means.unwrap_or(inherited.done_means.clone()),
                isolate_worktree: tpl.uses_worktree,
                readonly: tpl.readonly,
                ..inherited
            },
            handoff: None,
            started_at: now.clone(),
            updated_at: now,
            finished_at: None,
        };
        self.store.reinforce_mission(&mut worker)?;
        self.schedule();
        Ok(worker)
    }

    // -----------------------------------------------------------------------
    // L0 Handoff -> L1 Private Memory + Track 1 Roll-up + Unified Approval Gate
    // -----------------------------------------------------------------------

    pub fn settle_worker_exit(
        &self,
        worker_id: &str,
        status: WorkerRunStatus,
        reason: String,
    ) -> Result<()> {
        assert!(matches!(
            status,
            WorkerRunStatus::Failed | WorkerRunStatus::Stopped | WorkerRunStatus::Interrupted
        ));
        let Some(mut worker) = self.store.get_worker(worker_id)? else {
            bail!("Worker not found: {worker_id}");
        };
        worker.handoff = Some(WorkerHandoff {
            worker_id: worker.id.clone(),
            mission_id: worker.mission_id.clone(),
            lead_assistant_id: worker.lead_assistant_id.clone(),
            engine: worker.engine.clone(),
            outcome: Some(if status == WorkerRunStatus::Stopped {
                HandoffOutcome::Rejected
            } else {
                HandoffOutcome::Failed
            }),
            summary: reason,
            ..Default::default()
        });
        worker.status = status;
        worker.updated_at = now_rfc3339();
        worker.finished_at = status.is_terminal().then(|| worker.updated_at.clone());
        self.store.settle_active_worker(&worker, None)?;
        self.schedule();
        if let Err(error) = self.reconcile_stale_alerts_and_conflicts() {
            log::warn!(
                "Super-Agent failed to reconcile stale alerts after worker {worker_id} exit: {error:#}"
            );
        }
        Ok(())
    }

    // Only owned data crosses a synchronous ledger phase. No SQLite connection
    // or blocking thread is held across host merge or async memory calls.
    async fn ledger_phase<T: Send + 'static>(
        &self,
        job: impl FnOnce(&Self) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let coordinator = self.clone();
        crate::store::run_blocking(move || job(&coordinator)).await
    }

    pub async fn record_worker_handoff(
        &self,
        mut handoff: WorkerHandoff,
        assistant_workspace: Option<&Path>,
    ) -> Result<ApprovalItem> {
        let worker_id = handoff.worker_id.clone();
        let (mut worker, mission) = self
            .ledger_phase(move |coord| {
                let worker = coord
                    .store
                    .get_worker(&worker_id)?
                    .ok_or_else(|| anyhow!("Worker not found: {worker_id}"))?;
                if !worker.status.is_active_execution() {
                    bail!(
                        "Worker {} cannot deliver a handoff in state {}",
                        worker.id,
                        worker.status.as_str()
                    );
                }
                let mission = coord
                    .store
                    .get_mission(&worker.mission_id)?
                    .ok_or_else(|| anyhow!("Mission not found: {}", worker.mission_id))?;
                Ok((worker, mission))
            })
            .await?;

        handoff.mission_id = mission.id.clone();
        handoff.lead_assistant_id = worker.lead_assistant_id.clone();
        if handoff.engine.trim().is_empty() {
            handoff.engine = worker.engine.clone();
        }
        let mut outcome = handoff.outcome.unwrap_or(HandoffOutcome::Succeeded);
        if outcome == HandoffOutcome::Succeeded {
            if let Some(reason) = crate::types::detect_terminal_provider_error(&handoff.summary) {
                log::warn!(
                    "super_agent: downgrading worker {} handoff outcome from succeeded to failed ({reason})",
                    worker.id
                );
                outcome = HandoffOutcome::Failed;
                if !handoff.pitfalls.iter().any(|p| p.contains(reason)) {
                    handoff.pitfalls.push(format!(
                        "Terminal provider/quota error detected in worker output ({reason})"
                    ));
                }
            }
        }
        // Pin the candidate merge commit OID FIRST so write-scope auditing and
        // approval creation bind the exact same commit (P1-08 + N04).
        // Never allow a `uses_worktree` worker to fall back to the main checkout!
        let mut merge_review = None;
        let mut review_error = None;
        if outcome == HandoffOutcome::Succeeded && worker.uses_worktree {
            let wt_ok = worker
                .worktree_path
                .as_deref()
                .map(str::trim)
                .is_some_and(|p| !p.is_empty() && Path::new(p).is_dir());
            if !wt_ok {
                let err_msg = format!(
                    "Worktree checkout missing or not attached for worker {}; refusing handoff without isolated worktree",
                    worker.id
                );
                review_error = Some(err_msg.clone());
                outcome = HandoffOutcome::Rejected;
                handoff.summary = if handoff.summary.trim().is_empty() {
                    err_msg.clone()
                } else {
                    format!("{err_msg}\n\n{}", handoff.summary)
                };
                handoff.pitfalls.push(err_msg);
            } else {
                match self
                    .merger
                    .capture_review(&merge_request(
                        &worker,
                        mission.workspace_path.clone(),
                        String::new(),
                        None,
                    ))
                    .await
                {
                    Ok(review) => merge_review = Some(review),
                    Err(error) => {
                        let err_msg = format!("Cannot capture review snapshot: {error:#}");
                        review_error = Some(err_msg.clone());
                        outcome = HandoffOutcome::Rejected;
                        handoff.summary = if handoff.summary.trim().is_empty() {
                            err_msg.clone()
                        } else {
                            format!("{err_msg}\n\n{}", handoff.summary)
                        };
                        handoff.pitfalls.push(err_msg);
                    }
                }
            }
        }

        // Enforce mission verify_spec on worker handoff path (P1-04 + N04 + N13) so non-Chief
        // workers can never bypass configured verification gates or run verify on main checkout.
        if outcome == HandoffOutcome::Succeeded {
            if let Some(spec) = mission.verify_spec.clone().and_then(|s| s.normalized()) {
                let verify_dir = if worker.uses_worktree {
                    worker.worktree_path.clone()
                } else {
                    worker
                        .worktree_path
                        .clone()
                        .or_else(|| mission.workspace_path.clone())
                };
                let mut verify_mission = mission.clone();
                verify_mission.workspace_path = verify_dir;
                let worker_id_for_check = worker.id.clone();
                let runner = Arc::clone(&self.check_runner);
                let round = mission.verify_rounds_used + 1;
                let mission_id_for_ev = mission.id.clone();
                let verify_res = self
                    .ledger_phase(move |coord| {
                        // N13: Reject unsupported async bg_job policy BEFORE invoking the
                        // runner so zero background processes are ever spawned and leaked.
                        if spec.run_via_bg_job {
                            let cmds = spec.check_commands.join(", ");
                            return Ok(Some(format!(
                                "[VerifyGate REJECTED] Worker verify gate does not support async bg_job policy (`runViaBgJob: true`) for `{cmds}`; set `runViaBgJob: false` explicitly"
                            )));
                        }
                        let worker_attempt_id = format!("worker:{worker_id_for_check}");
                        let mut failed_msg: Option<String> = None;
                        for (idx, cmd) in spec.check_commands.iter().enumerate() {
                            match runner.run_check_with_context(
                                &verify_mission,
                                &worker_id_for_check,
                                cmd,
                                round,
                                false,
                                Some(worker_attempt_id.as_str()),
                                idx,
                                None,
                            ) {
                                Ok(MissionCheckLaunchOutcome::Completed(mut ev)) => {
                                    ev.command_index = Some(idx);
                                    ev.attempt_id.get_or_insert_with(|| worker_attempt_id.clone());
                                    let passed = ev.passed;
                                    let _ = coord.store.set_mission_verify_evidence(
                                        &mission_id_for_ev,
                                        &ev,
                                        if passed { None } else { Some(round) },
                                    );
                                    if !passed {
                                        failed_msg = Some(format!(
                                            "[VerifyGate REJECTED] Command `{cmd}` failed (exit {:?}): {}",
                                            ev.exit_code,
                                            ev.output_tail.as_deref().unwrap_or("(no output)").trim()
                                        ));
                                        break;
                                    }
                                }
                                Ok(MissionCheckLaunchOutcome::DeferredToBgJob { .. }) => {
                                    failed_msg = Some(format!(
                                        "[VerifyGate REJECTED] Worker verify gate does not support async bg_job policy (`runViaBgJob: true`) for `{cmd}`; set `runViaBgJob: false` explicitly"
                                    ));
                                    break;
                                }
                                Err(err) => {
                                    failed_msg = Some(format!(
                                        "[VerifyGate REJECTED] Command `{cmd}` failed to run: {err}"
                                    ));
                                    break;
                                }
                            }
                        }
                        Ok(failed_msg)
                    })
                    .await?;
                if let Some(rejection) = verify_res {
                    log::warn!(
                        "super_agent: rejecting worker {} handoff due to verify gate failure: {rejection}",
                        worker.id
                    );
                    outcome = HandoffOutcome::Rejected;
                    merge_review = None;
                    handoff.summary = if handoff.summary.trim().is_empty() {
                        rejection.clone()
                    } else {
                        format!("{rejection}\n\n{}", handoff.summary)
                    };
                    handoff.pitfalls.push(rejection);
                }
            }
        }

        // Hard-intercept write-scope violations via real Git tree audit (P1-06 + P1-08 + P0-02).
        // Runs AFTER verify commands so any forbidden write emitted by verify commands is caught too.
        if outcome == HandoffOutcome::Succeeded && mandate_requires_scope_audit(&worker.mandate) {
            let audit_dir = if worker.uses_worktree {
                worker.worktree_path.clone()
            } else {
                worker
                    .worktree_path
                    .clone()
                    .or_else(|| mission.workspace_path.clone())
                    .or_else(|| assistant_workspace.map(|p| p.to_string_lossy().into_owned()))
            };
            let dir_opt = audit_dir
                .as_deref()
                .map(str::trim)
                .filter(|p| !p.is_empty())
                .map(str::to_owned);
            let has_explicit_path_rules = !worker.mandate.allowed_paths.is_empty()
                || !worker.mandate.forbidden_paths.is_empty();
            // A pure non-worktree readonly worker with NO workspace and NO path rules
            // cannot touch a Git repo; allow it to complete read-only analysis.
            if !worker.uses_worktree && !has_explicit_path_rules && dir_opt.is_none() {
                // Skip Git audit intentionally.
            } else if dir_opt.is_none() {
                let reason = "write_scope_audit_unavailable: restricted worker has no resolved checkout path".to_owned();
                let audit = WriteScopeAudit {
                    passed: false,
                    changed_paths: Vec::new(),
                    violations: vec![WriteScopeViolation {
                        path: "<workspace>".to_owned(),
                        kind: WriteScopeViolationKind::HitForbiddenPath,
                        rule: Some(reason.clone()),
                    }],
                    baseline_head: None,
                };
                let mission_id_for_audit = mission.id.clone();
                let _ = self
                    .ledger_phase(move |coord| {
                        coord
                            .store
                            .set_mission_scope_audit(&mission_id_for_audit, &audit)
                    })
                    .await;
                outcome = HandoffOutcome::Rejected;
                merge_review = None;
                handoff.summary = if handoff.summary.trim().is_empty() {
                    reason.clone()
                } else {
                    format!("{reason}\n\n{}", handoff.summary)
                };
                handoff.pitfalls.push(reason);
            } else if let Some(dir) = dir_opt {
                let dir_path = Path::new(&dir);
                if !dir_path.is_dir() || Repository::discover(&dir).is_err() {
                    let reason = format!(
                        "write_scope_audit_unavailable: checkout directory is not a valid Git repository ({dir})"
                    );
                    outcome = HandoffOutcome::Rejected;
                    merge_review = None;
                    handoff.summary = if handoff.summary.trim().is_empty() {
                        reason.clone()
                    } else {
                        format!("{reason}\n\n{}", handoff.summary)
                    };
                    handoff.pitfalls.push(reason);
                } else {
                    let mandate_for_audit = worker.mandate.clone();
                    let worker_id_for_base = worker.id.clone();
                    let fallback_mission_baseline = if worker.uses_worktree {
                        None
                    } else {
                        mission.baseline_snapshot.clone()
                    };
                    let pinned_oid = merge_review.as_ref().map(|r| r.source_oid.clone());
                    let mission_id_for_audit = mission.id.clone();
                    let audit_res = self
                        .ledger_phase(move |coord| {
                            let baseline = coord
                                .store
                                .get_worker_baseline_snapshot(&worker_id_for_base)?
                                .or(fallback_mission_baseline);
                            let Some(base) = baseline.as_ref() else {
                                return Ok(Err(
                                    "write_scope_audit_unavailable: missing per-worker attempt baseline snapshot"
                                        .to_owned(),
                                ));
                            };
                            let audit = match pinned_oid.as_deref() {
                                Some(oid) => audit_workspace_changes_at_oid(
                                    Path::new(&dir),
                                    &mandate_for_audit,
                                    Some(base),
                                    oid,
                                ),
                                None => audit_workspace_changes(
                                    Path::new(&dir),
                                    &mandate_for_audit,
                                    Some(base),
                                ),
                            };
                            match audit {
                                Ok(a) => {
                                    coord
                                        .store
                                        .set_mission_scope_audit(&mission_id_for_audit, &a)?;
                                    Ok(Ok(a))
                                }
                                Err(err) => Ok(Err(format!("write_scope_audit_failed: {err}"))),
                            }
                        })
                        .await?;
                    match audit_res {
                        Ok(audit) if !audit.passed => {
                            let rejection = format_write_scope_rejection(&audit);
                            log::warn!(
                                "super_agent: rejecting worker {} handoff due to write-scope violations: {rejection}",
                                worker.id
                            );
                            outcome = HandoffOutcome::Rejected;
                            merge_review = None;
                            handoff.summary = if handoff.summary.trim().is_empty() {
                                rejection.clone()
                            } else {
                                format!("{rejection}\n\n{}", handoff.summary)
                            };
                            for v in &audit.violations {
                                handoff.pitfalls.push(format!(
                                    "WriteScope {:?}: {} (rule: {})",
                                    v.kind,
                                    v.path,
                                    v.rule.as_deref().unwrap_or("-")
                                ));
                            }
                        }
                        Err(reason) => {
                            outcome = HandoffOutcome::Rejected;
                            merge_review = None;
                            handoff.summary = if handoff.summary.trim().is_empty() {
                                reason.clone()
                            } else {
                                format!("{reason}\n\n{}", handoff.summary)
                            };
                            handoff.pitfalls.push(reason);
                        }
                        Ok(_) if worker.uses_worktree && merge_review.is_none() => {
                            let reason = review_error.clone().unwrap_or_else(|| {
                                "write_scope_audit_unavailable: could not pin merge source_oid"
                                    .to_owned()
                            });
                            outcome = HandoffOutcome::Rejected;
                            handoff.summary = if handoff.summary.trim().is_empty() {
                                reason.clone()
                            } else {
                                format!("{reason}\n\n{}", handoff.summary)
                            };
                            handoff.pitfalls.push(reason);
                        }
                        Ok(_) => {}
                    }
                }
            }
        }
        handoff.outcome = Some(outcome);

        worker.updated_at = now_rfc3339();
        let (approval, handoff) = self
            .ledger_phase(move |coord| {
                let approval =
                    coord.settle_handoff(worker, &handoff, outcome, merge_review, review_error)?;
                Ok((approval, handoff))
            })
            .await?;
        if let Some(ws) = assistant_workspace {
            if let Err(error) = self.memory.persist_handoff_to_assistant(ws, &handoff).await {
                log::warn!(
                    "super_agent: failed to write L0 handoff {} to L1 memory: {error}",
                    handoff.worker_id
                );
            }
        }

        if let Some(suggestion) = handoff
            .suggest_cross_assistant
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
        {
            let item_id = approval.item_id.clone();
            self.ledger_phase(move |coord| {
                coord.record_handoff_suggestion(&handoff, item_id, &suggestion)
            })
            .await?;
        }
        Ok(approval)
    }

    fn settle_handoff(
        &self,
        mut worker: WorkerRunRecord,
        handoff: &WorkerHandoff,
        outcome: HandoffOutcome,
        merge_review: Option<MergeReview>,
        review_error: Option<String>,
    ) -> Result<ApprovalItem> {
        let now = worker.updated_at.clone();
        worker.handoff = Some(handoff.clone());
        let approval = match outcome {
            HandoffOutcome::Succeeded => {
                worker.status = WorkerRunStatus::ReadyForApproval;

                let kind = if worker.uses_worktree {
                    ApprovalKind::MergeWorktree
                } else {
                    ApprovalKind::AcceptReadonly
                };
                ApprovalItem {
                    id: format!("apr_{}", Uuid::new_v4().simple()),
                    item_id: worker.item_id.clone(),
                    mission_id: handoff.mission_id.clone(),
                    worker_id: Some(worker.id.clone()),
                    lead_assistant_id: worker.lead_assistant_id.clone(),
                    kind,
                    title: worker.title.clone(),
                    summary: handoff.summary.clone(),
                    diff_stats: handoff.diff_stats.clone(),
                    branch: worker.branch.clone(),
                    worktree_path: worker.worktree_path.clone(),
                    options: Vec::new(),
                    status: if review_error.is_some() {
                        ApprovalStatus::NeedsReview
                    } else {
                        ApprovalStatus::Pending
                    },
                    merge_review,
                    git_result: None,
                    claim_cleanup: None,
                    decision_note: review_error,
                    created_at: now,
                    resolved_at: None,
                }
            }
            HandoffOutcome::Failed | HandoffOutcome::Rejected => {
                worker.retry_round += 1;
                worker.finished_at = Some(now.clone());
                worker.status = WorkerRunStatus::Failed;
                let cfg = self.store.get_chief_config()?;
                let exceeded = worker.retry_round > cfg.max_retry_rounds;

                ApprovalItem {
                    id: format!("apr_{}", Uuid::new_v4().simple()),
                    item_id: worker.item_id.clone(),
                    mission_id: handoff.mission_id.clone(),
                    worker_id: Some(worker.id.clone()),
                    lead_assistant_id: worker.lead_assistant_id.clone(),
                    kind: ApprovalKind::Escalation,
                    title: if exceeded {
                        format!(
                            "Circuit breaker triggered ({}/{} retries): {}",
                            worker.retry_round, cfg.max_retry_rounds, worker.title
                        )
                    } else {
                        format!("Worker failed: {}", worker.title)
                    },
                    summary: handoff.summary.clone(),
                    diff_stats: handoff.diff_stats.clone(),
                    branch: worker.branch.clone(),
                    worktree_path: worker.worktree_path.clone(),
                    options: vec![
                        "Retry with alternate engine".to_string(),
                        "Stop and discard worktree".to_string(),
                    ],
                    status: ApprovalStatus::Pending,
                    merge_review: None,
                    git_result: None,
                    claim_cleanup: None,
                    decision_note: None,
                    created_at: now,
                    resolved_at: None,
                }
            }
        };
        if !self.store.settle_active_worker(&worker, Some(&approval))? {
            bail!("Worker {} already settled its handoff", worker.id);
        }
        if outcome != HandoffOutcome::Succeeded {
            if let Ok(Some(updated_mission)) = self.store.get_mission(&handoff.mission_id) {
                if matches!(
                    updated_mission.status,
                    MissionStatus::Failed | MissionStatus::Cancelled
                ) {
                    self.cascade_blocked_downstream(
                        &handoff.mission_id,
                        &handoff.summary,
                        Some(updated_mission.verify_attempt_id.as_deref()),
                    );
                }
            }
        }
        self.schedule();
        if let Err(error) = self.reconcile_stale_alerts_and_conflicts() {
            log::warn!(
                "Super-Agent failed to reconcile stale alerts after worker {} handoff: {error:#}",
                worker.id
            );
        }
        if outcome != HandoffOutcome::Succeeded {
            if let Err(error) = self.memory.apply_handoff_to_profile(handoff) {
                log::warn!(
                    "super_agent: failed to update profile for worker {}: {error}",
                    worker.id
                );
            }
            let _ = self.memory.record_structured_event(
                &worker.lead_assistant_id,
                DigestCategory::MissionOutcome,
                &format!("Worker {} failed: {}", worker.role_name, worker.title),
                &handoff.summary,
                vec!["worker-failed".to_string(), worker.engine.clone()],
                worker.item_id.clone(),
            );
        }
        Ok(approval)
    }

    // Surface the follow-up as a Chief alert, never a direct L1 -> L1 delegation.
    fn record_handoff_suggestion(
        &self,
        handoff: &WorkerHandoff,
        item_id: Option<String>,
        suggestion: &str,
    ) -> Result<()> {
        let cfg = self.store.get_chief_config()?;
        let now_dt = Utc::now();
        let alert = ProactiveAlert {
            id: format!("alt_{}", Uuid::new_v4().simple()),
            kind: ProactiveAlertKind::CrossDomainSuggestion,
            dedup_key: format!("suggest:{}:{}", handoff.worker_id, suggestion),
            severity: "info".to_string(),
            title: format!(
                "Cross-assistant follow-up suggested by {}",
                handoff.lead_assistant_id
            ),
            summary: suggestion.to_string(),
            related_assistant_ids: vec![handoff.lead_assistant_id.clone()],
            related_item_ids: item_id.into_iter().collect(),
            requires_user_approval: true,
            draft_action: Some(json!({
                "action": "delegate_followup",
                "fromAssistantId": handoff.lead_assistant_id,
                "suggestion": suggestion,
            })),
            status: ProactiveAlertStatus::Active,
            created_at: now_dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            cooldown_until: (now_dt + Duration::seconds(cfg.patrol_cooldown_secs))
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        };
        self.store.upsert_proactive_alert(&alert)?;
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Unified L2 Approval Gate + Serial Merge Queue (Conflict Bounce-Back)
    // -----------------------------------------------------------------------

    /// Resolves one or more pending approvals serially.
    /// When a Git merge conflict happens on one item, that item bounces back to
    /// its owning L1 assistant (spawning a rebase retry worker within the retry cap)
    /// while the rest of the batch continues cleanly.
    pub async fn resolve_approvals(
        &self,
        approval_ids: &[String],
        decision: ApprovalDecision,
        note: Option<&str>,
    ) -> Result<BatchApprovalResult> {
        let mut batch = BatchApprovalResult::default();
        let cfg = self
            .ledger_phase(|coord| coord.store.get_chief_config())
            .await?;

        for approval_id in approval_ids {
            let id = approval_id.clone();
            let claim = self
                .ledger_phase(move |coord| {
                    let Some(approval) = coord.store.get_approval(&id)? else {
                        return Ok(Err(ApprovalResolutionItem {
                            message: format!("Approval not found: {id}"),
                            approval_id: id,
                            status: ApprovalStatus::Pending,
                            conflicting_files: Vec::new(),
                            rebase_worker_id: None,
                        }));
                    };

                    let worker = match approval.worker_id.as_deref() {
                        Some(id) => coord.store.get_worker(id)?,
                        None => None,
                    };
                    let request = if let Some(w) = worker.as_ref().filter(|w| w.uses_worktree) {
                        Some(merge_request(
                            w,
                            coord.store
                                .get_mission(&w.mission_id)?
                                .and_then(|m| m.workspace_path),
                            approval.id.clone(),
                            approval.merge_review.clone(),
                        ))
                    } else {
                        None
                    };
                    if !coord.store.claim_approval(&id, &EXECUTION_EPOCH)? {
                        return Ok(Err(ApprovalResolutionItem {
                            status: coord
                                .store
                                .get_approval(&id)?
                                .map_or(approval.status, |a| a.status),
                            approval_id: approval.id,
                            message: "Approval is not available: already claimed, resolved, or the worker has not exited".into(),
                            conflicting_files: Vec::new(),
                            rebase_worker_id: None,
                        }));
                    }
                    Ok(Ok((approval, worker, request)))
                })
                .await?;
            let (mut approval, worker, request) = match claim {
                Ok(claimed) => claimed,
                Err(unavailable) => {
                    batch.failed_count += 1;
                    batch.results.push(unavailable);
                    continue;
                }
            };
            let mut worker_status = None;
            let mut retry = None;
            let mut escalation = None;
            let mut files = Vec::new();
            let message;
            match decision {
                ApprovalDecision::Reject => {
                    let discard = match request.as_ref().filter(|r| {
                        r.worktree_id.is_some() || r.worktree_path.is_some() || r.branch.is_some()
                    }) {
                        Some(req) => self.merger.discard_worktree(req).await,
                        None => Ok(()),
                    };
                    match discard {
                        Ok(()) => {
                            approval.status = ApprovalStatus::Rejected;
                            worker_status = Some(WorkerRunStatus::Stopped);
                            message = note
                                .unwrap_or("Rejected and returned to lead assistant")
                                .to_owned();
                            if request.as_ref().is_some_and(|r| r.worktree_id.is_some()) {
                                approval.git_result = Some("Branch discarded".into());
                                approval.claim_cleanup = Some("Worktree removed".into());
                            }
                            batch.rejected_count += 1;
                        }
                        Err(error) => {
                            approval.status = ApprovalStatus::NeedsReview;
                            message = format!("Discard did not complete; inspect the worktree and branch: {error:#}");
                            batch.failed_count += 1;
                        }
                    }
                }
                ApprovalDecision::Approve => {
                    let ready = worker
                        .as_ref()
                        .is_some_and(|w| w.status == WorkerRunStatus::ReadyForApproval);
                    let outcome = match (approval.kind, ready, request.as_ref()) {
                        (ApprovalKind::MergeWorktree, true, Some(req)) if req.review.is_some() => {
                            self.merger.execute_merge(req).await
                        }
                        (ApprovalKind::MergeWorktree, true, Some(_)) => MergeOutcome::NeedsReview {
                            message: "Approval has no recorded Git review snapshot".into(),
                        },
                        (ApprovalKind::AcceptReadonly, true, None) => MergeOutcome::Merged {
                            note: "Accepted read-only deliverable".into(),
                            git_result: None,
                        },
                        _ => MergeOutcome::Failed {
                            message:
                                "This approval does not authorize a merge or read-only acceptance"
                                    .into(),
                        },
                    };
                    match outcome {
                        MergeOutcome::Merged {
                            note: merge_note,
                            git_result,
                        } => {
                            approval.status = ApprovalStatus::Approved;
                            approval.git_result = git_result;
                            if let Some(req) = request.as_ref() {
                                let id = approval.id.clone();
                                let oid = approval.git_result.clone();
                                self.ledger_phase(move |coord| {
                                    coord.store.checkpoint_merge(
                                        &id,
                                        &EXECUTION_EPOCH,
                                        oid.as_deref(),
                                    )
                                })
                                .await?;
                                approval.claim_cleanup = Some(if req.claim_key.is_some() {
                                    match self.merger.release_merged_claim(req).await {
                                        Ok(()) => "Released".into(),
                                        Err(error) => {
                                            approval.status = ApprovalStatus::NeedsReview;
                                            format!("Worktree claim release failed: {error:#}")
                                        }
                                    }
                                } else {
                                    "No claim to release".into()
                                });
                            }
                            worker_status = Some(if request.is_some() {
                                WorkerRunStatus::Merged
                            } else {
                                WorkerRunStatus::Completed
                            });
                            if approval.status == ApprovalStatus::NeedsReview {
                                batch.failed_count += 1;
                                message = format!(
                                    "{merge_note}; {}",
                                    approval.claim_cleanup.as_deref().unwrap_or_default()
                                );
                            } else {
                                batch.approved_count += 1;
                                message = merge_note;
                            }
                        }
                        MergeOutcome::Conflict {
                            conflicting_files,
                            message: conflict,
                        } => {
                            approval.status = ApprovalStatus::ConflictReturned;
                            approval.git_result = Some("Merge conflicted and was aborted".into());
                            worker_status = Some(WorkerRunStatus::Stopped);
                            message = conflict;
                            files = conflicting_files;
                            if let Some(w) = &worker {
                                let round = w.retry_round.saturating_add(1);
                                if round <= cfg.max_retry_rounds {
                                    let mut next = w.clone();
                                    next.id = format!("wrk_{}", Uuid::new_v4().simple());
                                    next.title = format!("Rebase & resolve conflict: {}", w.title);
                                    next.status = WorkerRunStatus::Queued;
                                    next.retry_round = round;
                                    next.handoff = None;
                                    next.superseded_by = None;
                                    next.started_at = now_rfc3339();
                                    next.updated_at.clone_from(&next.started_at);
                                    next.finished_at = None;
                                    next.mandate.goal = format!(
                                        "Rebase onto latest base and resolve conflicts in: {}",
                                        files.join(", ")
                                    );
                                    next.mandate.allowed_paths.clone_from(&files);
                                    next.mandate.done_means =
                                        "Conflict resolved cleanly and tests pass".into();
                                    retry = Some(next);
                                } else {
                                    let mut item = approval.clone();
                                    item.id = format!("apr_{}", Uuid::new_v4().simple());
                                    item.kind = ApprovalKind::Escalation;
                                    item.title = format!(
                                        "Manual conflict resolution needed ({round}/{}): {}",
                                        cfg.max_retry_rounds, w.title
                                    );
                                    item.summary =
                                        format!("{message} (files: {})", files.join(", "));
                                    item.options = vec![
                                        "Open worktree to resolve manually".into(),
                                        "Discard branch".into(),
                                    ];
                                    item.status = ApprovalStatus::Pending;
                                    item.decision_note = None;
                                    item.git_result = None;
                                    item.created_at = now_rfc3339();
                                    item.resolved_at = None;
                                    escalation = Some(item);
                                }
                            }
                            batch.conflict_count += 1;
                        }
                        MergeOutcome::Failed { message: failure } => {
                            approval.status = ApprovalStatus::Pending;
                            message = failure;
                            batch.failed_count += 1;
                        }
                        MergeOutcome::NeedsReview { message: failure } => {
                            approval.status = ApprovalStatus::NeedsReview;
                            message = failure;
                            batch.failed_count += 1;
                        }
                    }
                }
            }
            approval.decision_note = Some(match (approval.status, note) {
                (ApprovalStatus::Approved, Some(note)) => format!("{note}\n{message}"),
                _ => message.clone(),
            });
            let note = note.map(str::to_owned);
            let result = self
                .ledger_phase(move |coord| {
                    coord.store.finish_approval(
                        &approval,
                        worker_status,
                        retry.as_ref(),
                        escalation.as_ref(),
                    )?;
                    if approval.status == ApprovalStatus::Rejected {
                        if let Ok(Some(updated_mission)) =
                            coord.store.get_mission(&approval.mission_id)
                        {
                            if matches!(
                                updated_mission.status,
                                MissionStatus::Failed | MissionStatus::Cancelled
                            ) {
                                coord.cascade_blocked_downstream(
                                    &approval.mission_id,
                                    &message,
                                    Some(updated_mission.verify_attempt_id.as_deref()),
                                );
                            }
                        }
                    }
                    coord.schedule();
                    if let Some(w) = &worker {
                        coord.record_approval_outcome(
                            w,
                            &approval,
                            &message,
                            note.as_deref(),
                            &files,
                        );
                    }
                    Ok(ApprovalResolutionItem {
                        approval_id: approval.id,
                        status: approval.status,
                        message,
                        conflicting_files: files,
                        rebase_worker_id: retry.map(|w| w.id),
                    })
                })
                .await?;
            batch.results.push(result);
        }

        Ok(batch)
    }

    fn record_approval_outcome(
        &self,
        w: &WorkerRunRecord,
        approval: &ApprovalItem,
        message: &str,
        note: Option<&str>,
        files: &[String],
    ) {
        match approval.status {
            ApprovalStatus::Approved => {
                if let Some(handoff) = &w.handoff {
                    let _ = self.memory.apply_handoff_to_profile(handoff);
                }
                let _ = self.memory.record_structured_event(
                    &w.lead_assistant_id,
                    DigestCategory::MissionOutcome,
                    &format!("Approved: {}", w.title),
                    approval.decision_note.as_deref().unwrap_or(message),
                    vec!["approved".into(), w.engine.clone(), w.template_id.clone()],
                    w.item_id.clone(),
                );
            }
            ApprovalStatus::Rejected => {
                let _ = self.memory.apply_handoff_to_profile(&WorkerHandoff {
                    worker_id: w.id.clone(),
                    mission_id: w.mission_id.clone(),
                    lead_assistant_id: w.lead_assistant_id.clone(),
                    engine: w.engine.clone(),
                    outcome: Some(HandoffOutcome::Rejected),
                    summary: message.to_owned(),
                    diff_stats: approval.diff_stats.clone(),
                    pitfalls: note
                        .map(|n| vec![format!("Rejected: {n}")])
                        .unwrap_or_default(),
                    ..Default::default()
                });
            }
            ApprovalStatus::ConflictReturned => {
                let _ = self.memory.record_structured_event(
                    &w.lead_assistant_id,
                    DigestCategory::Conflict,
                    &format!("Merge conflict returned: {}", approval.title),
                    &format!("{message} [files: {}]", files.join(", ")),
                    vec!["merge-conflict".into()],
                    w.item_id.clone(),
                );
            }
            _ => {}
        }
    }

    // -----------------------------------------------------------------------
    // Crash / Restart / Quota-Outage Reconciliation & Engine-Switch Resume
    // -----------------------------------------------------------------------

    /// Previous host epochs may have left live workers or approvals in flight.
    pub fn reconcile_on_startup(&self) -> Result<Vec<WorkerRunRecord>> {
        let (interrupted, reviews) = self.store.reconcile_startup(&EXECUTION_EPOCH)?;
        self.schedule();
        if reviews > 0 {
            log::warn!("Super-Agent marked {reviews} incomplete approval(s) for manual review");
        }

        if !interrupted.is_empty() {
            let cfg = self.store.get_chief_config()?;
            let now_dt = Utc::now();
            let ids: Vec<String> = interrupted.iter().map(|w| w.id.clone()).collect();
            let leads: Vec<String> = interrupted
                .iter()
                .map(|w| w.lead_assistant_id.clone())
                .collect::<HashSet<_>>()
                .into_iter()
                .collect();
            let alert = ProactiveAlert {
                id: format!("alt_{}", Uuid::new_v4().simple()),
                kind: ProactiveAlertKind::InterruptedRecovery,
                dedup_key: format!("recovery:{}", ids.join(",")),
                severity: "warning".to_string(),
                title: format!(
                    "{} interrupted worker(s) preserved for recovery",
                    interrupted.len()
                ),
                summary: "Worktrees and claims were kept intact. Resume in-place or switch engine."
                    .to_string(),
                related_assistant_ids: leads,
                related_item_ids: interrupted
                    .iter()
                    .filter_map(|w| w.item_id.clone())
                    .collect(),
                requires_user_approval: true,
                draft_action: Some(json!({
                    "action": "resume_interrupted",
                    "workerIds": ids,
                })),
                status: ProactiveAlertStatus::Active,
                created_at: now_dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                cooldown_until: (now_dt + Duration::seconds(cfg.patrol_cooldown_secs))
                    .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            };
            let _ = self.store.upsert_proactive_alert(&alert)?;
        }

        Ok(interrupted)
    }

    /// Queue a fresh attempt, preserving the original worktree and claim.
    pub fn resume_interrupted_worker(&self, req: ResumeWorkerRequest) -> Result<WorkerRunRecord> {
        let mut worker = self
            .store
            .get_worker(&req.worker_id)?
            .ok_or_else(|| anyhow!("Worker not found: {}", req.worker_id))?;
        let old_id = std::mem::replace(&mut worker.id, format!("wrk_{}", Uuid::new_v4().simple()));
        if let Some(engine) = req.override_engine.filter(|e| !e.trim().is_empty()) {
            worker.engine = engine.trim().to_string();
        }
        worker.status = WorkerRunStatus::Queued;
        worker.retry_round += 1;
        worker.superseded_by = None;
        worker.handoff = None;
        worker.finished_at = None;
        worker.updated_at = now_rfc3339();
        self.store.resume_attempt(&old_id, &worker)?;
        self.schedule();
        Ok(worker)
    }

    // -----------------------------------------------------------------------
    // Proactive Chief Patrol (Side-effect-free inspection + cooldown dedup)
    // -----------------------------------------------------------------------

    /// Runs a side-effect-free proactive patrol across all L1 assistants and L0 workers.
    /// Surfaces deduplicated alerts for:
    /// 1. Overlapping write scopes of workers eligible to run together
    /// 2. Stalled workers past `stall_threshold_secs`
    /// 3. Multiple pending approvals ready for one-shot batch review
    pub fn run_chief_patrol(&self) -> Result<Vec<ProactiveAlert>> {
        Ok(self.run_chief_patrol_with_cleanup()?.0)
    }

    /// Runs proactive patrol and also auto-closes any stale alerts/conflict threads
    /// whose underlying delegation, worker, or concurrent conflict has already settled.
    /// Returns `(surfaced_alerts, auto_resolved_count)`.
    pub fn run_chief_patrol_with_cleanup(&self) -> Result<(Vec<ProactiveAlert>, usize)> {
        let cfg = self.store.get_chief_config()?;
        if !cfg.proactive_enabled {
            return Ok((Vec::new(), 0));
        }

        let now_dt = Utc::now();
        let now_str = now_dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let cooldown_until = (now_dt + Duration::seconds(cfg.patrol_cooldown_secs))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);

        let workers = self.store.list_workers(false)?;
        let delegations = self.store.list_delegations()?;
        let mut surfaced = Vec::new();

        // 0. Self-heal any zombie running missions whose workers and delegations already settled
        let active_missions_snapshot = self.store.list_missions(false)?;
        for m in &active_missions_snapshot {
            if m.status != MissionStatus::Running {
                continue;
            }
            let has_live_worker = workers.iter().any(|w| {
                w.mission_id == m.id && w.superseded_by.is_none() && !w.status.is_terminal()
            });
            let has_live_delegation = delegations
                .iter()
                .any(|d| d.mission_id == m.id && d.status.is_active());
            if !has_live_worker && !has_live_delegation {
                if let Err(error) = self.store.refresh_mission(&m.id) {
                    log::debug!(
                        "Super-Agent patrol skipped refresh for mission {}: {error:#}",
                        m.id
                    );
                }
            }
        }

        let active_missions = self.store.list_missions(false)?;
        let write_conflicts = self.store.write_conflicts()?;
        // Reconcile and surface against the same preflight, including when the
        // new conflict set is empty. Do not run Git a second time during patrol.
        let auto_resolved =
            self.reconcile_with_write_conflicts(Some(write_conflicts.keys().cloned().collect()))?;

        // 1. Write reservations contend by repository, even under the same lead.
        let active_mission_map: HashMap<&str, &MissionRecord> =
            active_missions.iter().map(|m| (m.id.as_str(), m)).collect();
        for (key, conflict) in write_conflicts {
            let [a, b] = &conflict.workers;
            let path = conflict.path;
            let mut leads = vec![a.lead_assistant_id.clone(), b.lead_assistant_id.clone()];
            leads.sort();
            leads.dedup();
            let mut items: Vec<_> = [a, b].iter().filter_map(|w| w.item_id.clone()).collect();
            items.sort();
            items.dedup();
            let reason = format!(
                "Workers {} ({}) and {} ({}) both request write access to {path} in repository {}. Their write scopes cannot be reserved together.",
                a.id, a.lead_assistant_id, b.id, b.lead_assistant_id, conflict.repository.display()
            );
            self.store.upsert_active_thread(&ActiveThreadEntry {
                id: write_conflict_thread_id(&key),
                title: format!("Overlapping write scope on {path}"),
                assistant_ids: leads.clone(),
                item_ids: items.clone(),
                status: ActiveThreadStatus::Conflict,
                conflict_note: Some(reason.clone()),
                updated_at: now_str.clone(),
            })?;
            let alert = ProactiveAlert {
                id: format!("alt_{}", Uuid::new_v4().simple()),
                kind: ProactiveAlertKind::CrossAssistantConflict,
                dedup_key: format!("conflict:{key}"),
                severity: "warning".into(),
                title: format!("Worker write overlap on {path}"),
                summary: reason,
                related_assistant_ids: leads,
                related_item_ids: items,
                requires_user_approval: true,
                draft_action: Some(json!({
                    "action": "align_scope",
                    "path": path,
                    "repository": conflict.repository.display().to_string(),
                    "workerIds": [a.id, b.id],
                })),
                status: ProactiveAlertStatus::Active,
                created_at: now_str.clone(),
                cooldown_until: cooldown_until.clone(),
            };
            if let Some(created) = self.store.upsert_proactive_alert(&alert)? {
                surfaced.push(created);
            }
        }

        // 1b. Cross-assistant overlapping workspace directory detection for active delegations
        // (ignores intentional same-workflow parallel races so playbooks do not trigger false alarms)
        let mut dir_delegations: HashMap<String, Vec<(&DelegationRecord, &MissionRecord)>> =
            HashMap::new();
        for d in &delegations {
            if !matches!(
                d.status,
                DelegationStatus::Starting | DelegationStatus::Running | DelegationStatus::Waiting
            ) {
                continue;
            }
            let Some(mission) = active_mission_map.get(d.mission_id.as_str()).copied() else {
                continue;
            };
            let Some(raw_path) = mission
                .workspace_path
                .as_deref()
                .map(str::trim)
                .filter(|p| !p.is_empty())
            else {
                continue;
            };
            let key = normalize_dir_key(raw_path);
            if !key.is_empty() {
                dir_delegations.entry(key).or_default().push((d, mission));
            }
        }
        for (dir_key, group) in dir_delegations {
            let distinct_assistants: HashSet<&str> = group
                .iter()
                .map(|(d, _)| d.target_assistant_id.as_str())
                .collect();
            if distinct_assistants.len() <= 1 {
                continue;
            }
            let distinct_workflows: HashSet<Option<&str>> = group
                .iter()
                .map(|(_, m)| m.workflow_id.as_deref())
                .collect();
            if distinct_workflows.len() == 1
                && distinct_workflows
                    .iter()
                    .next()
                    .is_some_and(|w| w.is_some())
            {
                continue;
            }
            let mut assistant_list: Vec<String> =
                distinct_assistants.into_iter().map(String::from).collect();
            assistant_list.sort();
            let display_dir = group
                .first()
                .and_then(|(_, m)| m.workspace_path.as_deref())
                .unwrap_or(&dir_key);
            let item_ids: Vec<String> = group
                .iter()
                .filter_map(|(_, m)| m.item_id.clone())
                .collect();
            let thread = ActiveThreadEntry {
                id: dir_conflict_thread_id(&dir_key),
                title: format!("Concurrent delegations in {display_dir}"),
                assistant_ids: assistant_list.clone(),
                item_ids: item_ids.clone(),
                status: ActiveThreadStatus::Conflict,
                conflict_note: Some(format!(
                    "Assistants ({}) are concurrently working on {display_dir}",
                    assistant_list.join(", ")
                )),
                updated_at: now_str.clone(),
            };
            self.store.upsert_active_thread(&thread)?;
            let alert = ProactiveAlert {
                id: format!("alt_{}", Uuid::new_v4().simple()),
                kind: ProactiveAlertKind::CrossAssistantConflict,
                dedup_key: format!("dir_conflict:{dir_key}:{}", assistant_list.join("+")),
                severity: "warning".to_string(),
                title: format!("Cross-assistant workspace overlap on {display_dir}"),
                summary: format!(
                    "Assistants {} are running independent delegations in the same directory ({display_dir}). Coordinate file ownership to avoid overwrites.",
                    assistant_list.join(" & ")
                ),
                related_assistant_ids: assistant_list,
                related_item_ids: item_ids,
                requires_user_approval: false,
                draft_action: Some(json!({
                    "action": "align_scope",
                    "path": display_dir,
                })),
                status: ProactiveAlertStatus::Active,
                created_at: now_str.clone(),
                cooldown_until: cooldown_until.clone(),
            };
            if let Some(created) = self.store.upsert_proactive_alert(&alert)? {
                surfaced.push(created);
            }
        }

        // 2. Stalled workers & delegations detection
        let stall_cutoff = now_dt - Duration::seconds(cfg.stall_threshold_secs);
        for w in &workers {
            if w.status != WorkerRunStatus::Running {
                continue;
            }
            if let Ok(updated) = DateTime::parse_from_rfc3339(&w.updated_at) {
                if updated.with_timezone(&Utc) < stall_cutoff {
                    let alert = ProactiveAlert {
                        id: format!("alt_{}", Uuid::new_v4().simple()),
                        kind: ProactiveAlertKind::StalledWorker,
                        dedup_key: format!("stalled:{}", w.id),
                        severity: "warning".to_string(),
                        title: format!("Worker {} appears stalled", w.role_name),
                        summary: format!(
                            "Task '{}' under {} has had no progress since {}.",
                            w.title, w.lead_assistant_id, w.updated_at
                        ),
                        related_assistant_ids: vec![w.lead_assistant_id.clone()],
                        related_item_ids: w.item_id.clone().into_iter().collect(),
                        requires_user_approval: true,
                        draft_action: Some(json!({
                            "action": "steer_or_restart",
                            "workerId": w.id,
                        })),
                        status: ProactiveAlertStatus::Active,
                        created_at: now_str.clone(),
                        cooldown_until: cooldown_until.clone(),
                    };
                    if let Some(created) = self
                        .store
                        .upsert_alert_if_current(&alert, Some(StallSnapshot::Worker(w)))?
                    {
                        surfaced.push(created);
                    }
                }
            }
        }
        for d in &delegations {
            if !matches!(
                d.status,
                DelegationStatus::Starting | DelegationStatus::Running
            ) {
                continue;
            }
            if let Ok(updated) = DateTime::parse_from_rfc3339(&d.updated_at) {
                if updated.with_timezone(&Utc) < stall_cutoff {
                    let alert = ProactiveAlert {
                        id: format!("alt_{}", Uuid::new_v4().simple()),
                        kind: ProactiveAlertKind::StalledWorker,
                        dedup_key: format!("stalled_delegation:{}", d.delegation_id),
                        severity: "warning".to_string(),
                        title: format!("Delegation '{}' appears stalled", d.title),
                        summary: format!(
                            "Delegation to {} has had no update since {}. Inspect the live session or cancel/retry.",
                            d.target_assistant_id, d.updated_at
                        ),
                        related_assistant_ids: vec![d.target_assistant_id.clone()],
                        related_item_ids: active_mission_map
                            .get(d.mission_id.as_str())
                            .and_then(|m| m.item_id.clone())
                            .into_iter()
                            .collect(),
                        requires_user_approval: false,
                        draft_action: Some(json!({
                            "action": "inspect_delegation",
                            "missionId": d.mission_id,
                            "delegationId": d.delegation_id,
                        })),
                        status: ProactiveAlertStatus::Active,
                        created_at: now_str.clone(),
                        cooldown_until: cooldown_until.clone(),
                    };
                    if let Some(created) = self
                        .store
                        .upsert_alert_if_current(&alert, Some(StallSnapshot::Delegation(d)))?
                    {
                        surfaced.push(created);
                    }
                }
            }
        }

        // 3. Batch approval bundle notification (side-effect-free nudge)
        let pending = self.store.list_approvals(Some(ApprovalStatus::Pending))?;
        if pending.len() >= 2 {
            let mut ids: Vec<String> = pending.iter().map(|a| a.id.clone()).collect();
            ids.sort();
            let leads: Vec<String> = pending
                .iter()
                .map(|a| a.lead_assistant_id.clone())
                .collect::<HashSet<_>>()
                .into_iter()
                .collect();
            let alert = ProactiveAlert {
                id: format!("alt_{}", Uuid::new_v4().simple()),
                kind: ProactiveAlertKind::BatchReadyForApproval,
                dedup_key: format!("batch_ready:{}", ids.join(",")),
                severity: "info".to_string(),
                title: format!(
                    "{} deliverable(s) ready for unified Chief review",
                    pending.len()
                ),
                summary: format!(
                    "Consolidated across {} assistant(s). Review and approve in one batch or drill down individually.",
                    leads.len()
                ),
                related_assistant_ids: leads,
                related_item_ids: pending.iter().filter_map(|a| a.item_id.clone()).collect(),
                requires_user_approval: false,
                draft_action: Some(json!({
                    "action": "open_unified_approval_inbox",
                    "approvalIds": ids,
                })),
                status: ProactiveAlertStatus::Active,
                created_at: now_str.clone(),
                cooldown_until: cooldown_until.clone(),
            };
            if let Some(created) = self.store.upsert_proactive_alert(&alert)? {
                surfaced.push(created);
            }
        }

        // 4. Safety net: detect any planned downstream mission blocked by a failed/cancelled/missing upstream
        let all_missions = self.store.list_missions(true)?;
        let mission_map: HashMap<&str, &MissionRecord> =
            all_missions.iter().map(|m| (m.id.as_str(), m)).collect();
        for m in &all_missions {
            if m.status != MissionStatus::Planned || m.depends_on_mission_ids.is_empty() {
                continue;
            }
            let broken_upstreams: Vec<&str> = m
                .depends_on_mission_ids
                .iter()
                .filter(|dep_id| {
                    mission_map.get(dep_id.as_str()).is_none_or(|up| {
                        matches!(up.status, MissionStatus::Failed | MissionStatus::Cancelled)
                    })
                })
                .map(String::as_str)
                .collect();
            if !broken_upstreams.is_empty() {
                let alert = ProactiveAlert {
                    id: format!("alt_{}", Uuid::new_v4().simple()),
                    kind: ProactiveAlertKind::StalledWorker,
                    dedup_key: format!("blocked_downstream:{}", m.id),
                    severity: "warning".to_string(),
                    title: format!("Queued mission '{}' is blocked by stopped upstream", m.title),
                    summary: format!(
                        "Mission '{}' is still planned, but upstream dependency ({}) failed, was cancelled, or no longer exists.",
                        m.title,
                        broken_upstreams.join(", ")
                    ),
                    related_assistant_ids: vec![m.lead_assistant_id.clone()],
                    related_item_ids: m.item_id.clone().into_iter().collect(),
                    requires_user_approval: true,
                    draft_action: Some(json!({
                        "action": "cancel_blocked_downstream",
                        "missionId": m.id,
                        "upstreamMissionIds": broken_upstreams,
                    })),
                    status: ProactiveAlertStatus::Active,
                    created_at: now_str.clone(),
                    cooldown_until: cooldown_until.clone(),
                };
                if let Some(created) = self.store.upsert_proactive_alert(&alert)? {
                    surfaced.push(created);
                }
            }
        }

        Ok((surfaced, auto_resolved))
    }

    /// Syncs `stalled_bg_job` alerts against the host-injected background-job
    /// snapshot (Lane 1 contract; daemon-rpc owns the job registry). Idempotent
    /// for unchanged snapshots, and auto-resolves active alerts whose job
    /// resumed output, exited, or disappeared from the snapshot, so no zombie
    /// red dot survives. Not gated on `proactive_enabled`: the host explicitly
    /// requests this sync.
    pub fn patrol_active_bg_jobs(
        &self,
        inputs: &[DelegationBgJobPatrolInput],
    ) -> Result<BgJobPatrolOutcome> {
        self.patrol_active_bg_jobs_with_config(inputs, BgJobPatrolConfig::default())
    }

    /// Like [`Self::patrol_active_bg_jobs`] with explicit thresholds.
    pub fn patrol_active_bg_jobs_with_config(
        &self,
        inputs: &[DelegationBgJobPatrolInput],
        cfg: BgJobPatrolConfig,
    ) -> Result<BgJobPatrolOutcome> {
        let now_dt = Utc::now();
        let now_str = now_dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let cooldown_secs = self
            .store
            .get_chief_config()
            .map(|c| c.patrol_cooldown_secs)
            .unwrap_or(300);
        let cooldown_until = (now_dt + Duration::seconds(cooldown_secs))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);

        let desired = build_bg_job_alerts(inputs, &cfg, &now_str, &cooldown_until);
        let desired_keys: HashSet<String> =
            desired.iter().map(|a| a.dedup_key.clone()).collect();

        // Route alerts to the delegation's target assistant for the dashboard.
        let mut surfaced = Vec::with_capacity(desired.len());
        for mut alert in desired {
            if let Some(delegation_id) = alert
                .draft_action
                .as_ref()
                .and_then(|v| v.get("delegationId"))
                .and_then(Value::as_str)
            {
                if let Ok(Some(d)) = self.store.get_delegation(delegation_id) {
                    alert.related_assistant_ids = vec![d.target_assistant_id];
                }
            }
            if let Some(created) = self.store.upsert_proactive_alert(&alert)? {
                surfaced.push(created);
            }
        }

        // Auto-resolve every still-active background-job alert that this
        // snapshot no longer demands (job resumed output, exited, or the
        // failing session recovered). A past cooldown lets a genuinely new
        // stall surface again immediately.
        let expired_cooldown = (now_dt - Duration::seconds(1))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let mut auto_resolved = 0usize;
        for alert in self.store.list_alerts(Some(ProactiveAlertStatus::Active))? {
            if alert.kind != ProactiveAlertKind::StalledBgJob
                || desired_keys.contains(&alert.dedup_key)
            {
                continue;
            }
            if self.store.set_alert_status(
                &alert.id,
                ProactiveAlertStatus::Dismissed,
                Some(&expired_cooldown),
            )? {
                auto_resolved += 1;
            }
        }
        Ok(BgJobPatrolOutcome {
            surfaced_alerts: surfaced,
            auto_resolved,
        })
    }

    /// Overview projection with the host's background jobs attached to their
    /// delegations (`DelegationRecord::active_jobs`).
    pub async fn overview_with_bg_jobs(
        &self,
        mission_id: Option<String>,
        bg_jobs: &[DelegationBgJobPatrolInput],
    ) -> Result<SuperAgentOverview> {
        let mut overview = self.overview_for(mission_id).await?;
        attach_active_jobs(&mut overview.delegations, bg_jobs);
        Ok(overview)
    }

    /// Auto-closes stale active alerts (`stalled_worker`, `cross_assistant_conflict`)
    /// and resolves `conflict` threads in `active_threads` once their underlying
    /// delegation/worker settled or directory concurrency dropped back to `<= 1`.
    pub fn reconcile_stale_alerts_and_conflicts(&self) -> Result<usize> {
        self.reconcile_with_write_conflicts(None)
    }

    fn reconcile_with_write_conflicts(&self, write_keys: Option<HashSet<String>>) -> Result<usize> {
        let active_alerts = self.store.list_alerts(Some(ProactiveAlertStatus::Active))?;
        let active_threads = self.store.list_active_threads(false)?;

        let has_candidate_alerts = active_alerts.iter().any(|a| {
            matches!(
                a.kind,
                ProactiveAlertKind::StalledWorker
                    | ProactiveAlertKind::StalledBgJob
                    | ProactiveAlertKind::CrossAssistantConflict
            )
        });
        let has_conflict_threads = active_threads
            .iter()
            .any(|t| t.status == ActiveThreadStatus::Conflict);
        if !has_candidate_alerts && !has_conflict_threads {
            return Ok(0);
        }

        let active_missions = self.store.list_missions(false)?;
        let delegations = self.store.list_delegations()?;
        let workers = self.store.list_workers(false)?;

        let active_dir_conflicts = self.active_dir_conflict_keys(&active_missions, &delegations);
        let active_dir_thread_ids: HashSet<String> = active_dir_conflicts
            .iter()
            .map(|dir_key| dir_conflict_thread_id(dir_key))
            .collect();

        let needs_write_conflicts = active_alerts.iter().any(|a| {
            a.kind == ProactiveAlertKind::CrossAssistantConflict
                && a.dedup_key.starts_with("conflict:")
        }) || active_threads
            .iter()
            .any(|t| t.status == ActiveThreadStatus::Conflict && t.id.starts_with("thr_conflict_"));
        let active_write_conflicts = match write_keys {
            Some(keys) => keys,
            None if needs_write_conflicts => self.store.write_conflicts()?
                .into_keys()
                .collect(),
            None => HashSet::new(),
        };
        let active_write_thread_ids: HashSet<String> = active_write_conflicts
            .iter()
            .map(|key| write_conflict_thread_id(key))
            .collect();

        // Use a past cooldown timestamp so a genuinely new conflict/stall later can surface again.
        let expired_cooldown = (Utc::now() - Duration::seconds(1))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let mut closed = 0usize;

        for alert in &active_alerts {
            match alert.kind {
                ProactiveAlertKind::StalledWorker => {
                    // Circuit-breaker and cascade alerts are terminal audit notices
                    // that require user attention; never auto-dismiss them just
                    // because their originating mission/delegation exited.
                    if alert.dedup_key.starts_with("verify_gate_failed:")
                        || alert.dedup_key.starts_with("send_back_circuit_break:")
                        || alert.dedup_key.starts_with("downstream_cancelled:")
                    {
                        continue;
                    }
                    let should_close = if let Some(delegation_id) = alert
                        .dedup_key
                        .strip_prefix("stalled_delegation:")
                        .or_else(|| {
                            alert
                                .draft_action
                                .as_ref()
                                .and_then(|v| v.get("delegationId"))
                                .and_then(Value::as_str)
                        }) {
                        !delegations.iter().any(|d| {
                            d.delegation_id == delegation_id
                                && matches!(
                                    d.status,
                                    DelegationStatus::Starting | DelegationStatus::Running
                                )
                        })
                    } else if let Some(worker_id) =
                        alert.dedup_key.strip_prefix("stalled:").or_else(|| {
                            alert
                                .draft_action
                                .as_ref()
                                .and_then(|v| v.get("workerId"))
                                .and_then(Value::as_str)
                        })
                    {
                        !workers
                            .iter()
                            .any(|w| w.id == worker_id && w.status == WorkerRunStatus::Running)
                    } else if let Some(mission_id) =
                        alert.dedup_key.strip_prefix("blocked_downstream:")
                    {
                        !active_missions
                            .iter()
                            .any(|m| m.id == mission_id && m.status == MissionStatus::Planned)
                    } else {
                        false
                    };
                    if should_close
                        && self.store.set_alert_status(
                            &alert.id,
                            ProactiveAlertStatus::Dismissed,
                            Some(&expired_cooldown),
                        )?
                    {
                        closed += 1;
                    }
                }
                ProactiveAlertKind::StalledBgJob => {
                    // Background-job alerts stay open while the bound
                    // delegation is still live (Starting/Running/Waiting — a
                    // Waiting delegation may still be parked on the very job
                    // that raised the alert) and close once it settles, even
                    // if the host never reported the job snapshot again.
                    let should_close = match alert
                        .dedup_key
                        .strip_prefix("stalled_bg_job:")
                        .and_then(bg_job_dedup_delegation_id)
                        .or_else(|| {
                            alert
                                .draft_action
                                .as_ref()
                                .and_then(|v| v.get("delegationId"))
                                .and_then(Value::as_str)
                        }) {
                        Some(delegation_id) => !delegations.iter().any(|d| {
                            d.delegation_id == delegation_id && d.status.is_active()
                        }),
                        None => true,
                    };
                    if should_close
                        && self.store.set_alert_status(
                            &alert.id,
                            ProactiveAlertStatus::Dismissed,
                            Some(&expired_cooldown),
                        )?
                    {
                        closed += 1;
                    }
                }
                ProactiveAlertKind::CrossAssistantConflict => {
                    if let Some(dir_key) = extract_dir_conflict_key(alert) {
                        if !active_dir_conflicts.contains(&dir_key) {
                            if self.store.set_alert_status(
                                &alert.id,
                                ProactiveAlertStatus::Dismissed,
                                Some(&expired_cooldown),
                            )? {
                                closed += 1;
                            }
                            let _ = self
                                .store
                                .resolve_active_thread(&dir_conflict_thread_id(&dir_key))?;
                        }
                    } else if let Some(write_key) = extract_write_conflict_key(alert) {
                        if !active_write_conflicts.contains(&write_key) {
                            if self.store.set_alert_status(
                                &alert.id,
                                ProactiveAlertStatus::Dismissed,
                                Some(&expired_cooldown),
                            )? {
                                closed += 1;
                            }
                            let _ = self
                                .store
                                .resolve_active_thread(&write_conflict_thread_id(&write_key))?;
                        }
                    }
                }
                _ => {}
            }
        }

        for thread in &active_threads {
            if thread.status != ActiveThreadStatus::Conflict {
                continue;
            }
            if thread.id.starts_with("thr_dir_conflict_")
                && !active_dir_thread_ids.contains(&thread.id)
            {
                if self.store.resolve_active_thread(&thread.id)? {
                    closed += 1;
                }
            } else if thread.id.starts_with("thr_conflict_")
                && !active_write_thread_ids.contains(&thread.id)
            {
                if self.store.resolve_active_thread(&thread.id)? {
                    closed += 1;
                }
            }
        }

        Ok(closed)
    }

    fn active_dir_conflict_keys(
        &self,
        active_missions: &[MissionRecord],
        delegations: &[DelegationRecord],
    ) -> HashSet<String> {
        let active_mission_map: HashMap<&str, &MissionRecord> =
            active_missions.iter().map(|m| (m.id.as_str(), m)).collect();
        let mut dir_delegations: HashMap<String, Vec<(&DelegationRecord, &MissionRecord)>> =
            HashMap::new();
        for d in delegations {
            if !matches!(
                d.status,
                DelegationStatus::Starting | DelegationStatus::Running | DelegationStatus::Waiting
            ) {
                continue;
            }
            let Some(mission) = active_mission_map.get(d.mission_id.as_str()).copied() else {
                continue;
            };
            let Some(raw_path) = mission
                .workspace_path
                .as_deref()
                .map(str::trim)
                .filter(|p| !p.is_empty())
            else {
                continue;
            };
            let key = normalize_dir_key(raw_path);
            if !key.is_empty() {
                dir_delegations.entry(key).or_default().push((d, mission));
            }
        }

        let mut conflicts = HashSet::new();
        for (dir_key, group) in dir_delegations {
            if group.len() <= 1 {
                continue;
            }
            let distinct_assistants: HashSet<&str> = group
                .iter()
                .map(|(d, _)| d.target_assistant_id.as_str())
                .collect();
            if distinct_assistants.len() <= 1 {
                continue;
            }
            let distinct_workflows: HashSet<Option<&str>> = group
                .iter()
                .map(|(_, m)| m.workflow_id.as_deref())
                .collect();
            if distinct_workflows.len() == 1
                && distinct_workflows
                    .iter()
                    .next()
                    .is_some_and(|w| w.is_some())
            {
                continue;
            }
            conflicts.insert(dir_key);
        }
        conflicts
    }

    fn resolve_conflict_thread_for_alert_if_idle(&self, alert: &ProactiveAlert) -> Result<usize> {
        if alert.kind != ProactiveAlertKind::CrossAssistantConflict {
            return Ok(0);
        }
        let active_missions = self.store.list_missions(false)?;
        if let Some(dir_key) = extract_dir_conflict_key(alert) {
            let delegations = self.store.list_delegations()?;
            let active_dir_conflicts =
                self.active_dir_conflict_keys(&active_missions, &delegations);
            if !active_dir_conflicts.contains(&dir_key)
                && self
                    .store
                    .resolve_active_thread(&dir_conflict_thread_id(&dir_key))?
            {
                return Ok(1);
            }
        } else if let Some(write_key) = extract_write_conflict_key(alert) {
            let active_write_conflicts = self.store.write_conflicts()?;
            if !active_write_conflicts.contains_key(&write_key)
                && self
                    .store
                    .resolve_active_thread(&write_conflict_thread_id(&write_key))?
            {
                return Ok(1);
            }
        }
        Ok(0)
    }

    pub fn dismiss_alert(&self, alert_id: &str, snooze_secs: Option<i64>) -> Result<bool> {
        Ok(self.dismiss_alert_with_cleanup(alert_id, snooze_secs)?.0)
    }

    /// Dismisses or snoozes one alert and, when it is a conflict alert with no remaining
    /// actual concurrency, resolves the corresponding `conflict` thread in `active_threads`.
    pub fn dismiss_alert_with_cleanup(
        &self,
        alert_id: &str,
        snooze_secs: Option<i64>,
    ) -> Result<(bool, usize)> {
        let existing = self.store.get_alert(alert_id)?;
        let cfg = self.store.get_chief_config()?;
        let cooldown = snooze_secs.unwrap_or(cfg.patrol_cooldown_secs).max(60);
        let until = (Utc::now() + Duration::seconds(cooldown))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let status = if snooze_secs.is_some() {
            ProactiveAlertStatus::Snoozed
        } else {
            ProactiveAlertStatus::Dismissed
        };
        let updated = self
            .store
            .set_alert_status(alert_id, status, Some(&until))?;
        let mut resolved_threads = 0usize;
        if updated {
            if let Some(alert) = existing {
                resolved_threads = self.resolve_conflict_thread_for_alert_if_idle(&alert)?;
            }
        }
        Ok((updated, resolved_threads))
    }

    /// Batch-dismisses all currently active alerts (optionally filtered by `kind`) and
    /// cleans up any idle conflict threads associated with dismissed conflict alerts.
    pub fn dismiss_active_alerts(
        &self,
        kind: Option<ProactiveAlertKind>,
        snooze_secs: Option<i64>,
    ) -> Result<DismissAlertsResult> {
        let active = self.store.list_alerts(Some(ProactiveAlertStatus::Active))?;
        let mut dismissed_alert_ids = Vec::new();
        let mut resolved_conflict_threads = 0usize;

        for alert in active {
            if let Some(expected_kind) = kind {
                if alert.kind != expected_kind {
                    continue;
                }
            }
            let (updated, resolved) = self.dismiss_alert_with_cleanup(&alert.id, snooze_secs)?;
            if updated {
                dismissed_alert_ids.push(alert.id);
            }
            resolved_conflict_threads += resolved;
        }

        let remaining = self.store.list_alerts(Some(ProactiveAlertStatus::Active))?;
        Ok(DismissAlertsResult {
            dismissed_count: dismissed_alert_ids.len(),
            dismissed_alert_ids,
            resolved_conflict_threads,
            active_alert_count: remaining.len(),
            active_alerts: remaining,
        })
    }
}

fn normalize_dir_key(raw_path: &str) -> String {
    let norm = raw_path
        .trim()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_string();
    if cfg!(windows) {
        norm.to_ascii_lowercase()
    } else {
        norm
    }
}

fn dir_conflict_thread_id(dir_key: &str) -> String {
    format!(
        "thr_dir_conflict_{}",
        flint_memory2::text::short_hash(dir_key, 12)
    )
}

fn write_conflict_thread_id(key: &str) -> String {
    format!("thr_conflict_{}", flint_memory2::text::short_hash(key, 12))
}

fn extract_dir_conflict_key(alert: &ProactiveAlert) -> Option<String> {
    if !alert.dedup_key.starts_with("dir_conflict:") {
        return None;
    }
    if let Some(path) = alert
        .draft_action
        .as_ref()
        .and_then(|v| v.get("path"))
        .and_then(Value::as_str)
    {
        let key = normalize_dir_key(path);
        if !key.is_empty() {
            return Some(key);
        }
    }
    alert
        .dedup_key
        .strip_prefix("dir_conflict:")
        .and_then(|rest| rest.rsplit_once(':'))
        .map(|(dir_key, _)| normalize_dir_key(dir_key))
        .filter(|k| !k.is_empty())
}

fn extract_write_conflict_key(alert: &ProactiveAlert) -> Option<String> {
    let rest = alert.dedup_key.strip_prefix("conflict:")?;
    if rest.starts_with("scope:") {
        return Some(rest.to_owned());
    }
    // Legacy alerts ended with a lead list; keep their threads resolvable.
    rest.rsplit_once(':')
        .map(|(key, _)| key.to_owned())
        .filter(|key| !key.is_empty())
}

fn merge_request(
    worker: &WorkerRunRecord,
    workspace: Option<String>,
    approval_id: String,
    review: Option<MergeReview>,
) -> MergeRequest {
    MergeRequest {
        approval_id,
        mission_id: worker.mission_id.clone(),
        worker_id: worker.id.clone(),
        lead_assistant_id: worker.lead_assistant_id.clone(),
        item_id: worker.item_id.clone(),
        worktree_id: worker.worktree_id.clone(),
        worktree_path: worker.worktree_path.clone(),
        branch: worker.branch.clone(),
        claim_key: worker.claim_key.clone(),
        project_workspace_path: workspace,
        review,
    }
}

fn resolve_templates(
    catalog: &[SubagentTemplate],
    kind: MissionKind,
    requested: &[String],
) -> Vec<SubagentTemplate> {
    let mut picked: Vec<SubagentTemplate> = requested
        .iter()
        .filter_map(|id| catalog.iter().find(|t| t.id == *id).cloned())
        .collect();
    if picked.is_empty() {
        if kind == MissionKind::Squad {
            picked = catalog
                .iter()
                .filter(|t| matches!(t.id.as_str(), "coder" | "verifier"))
                .cloned()
                .collect();
        } else if let Some(first) = catalog.first() {
            picked.push(first.clone());
        }
    }
    if kind == MissionKind::Solo {
        picked.truncate(1);
    } else if picked.len() == 1 {
        if let Some(verifier) = catalog.iter().find(|t| t.id == "verifier") {
            if picked[0].id != verifier.id {
                picked.push(verifier.clone());
            } else if let Some(coder) = catalog.iter().find(|t| t.id == "coder") {
                picked.insert(0, coder.clone());
            }
        }
    }
    picked
}

fn is_second_layer_template(tpl: &SubagentTemplate, idx: usize, kind: MissionKind) -> bool {
    kind == MissionKind::Squad && idx > 0 && (tpl.id == "verifier" || tpl.id == "researcher")
}

fn require_git_workspace(workspace_path: Option<&str>) -> Result<Repository> {
    let Some(path) = workspace_path.map(str::trim).filter(|p| !p.is_empty()) else {
        bail!("写任务需要明确的项目路径，请先打开并选择 Git 项目 / Select a Git project before dispatching a write task");
    };
    let root = Path::new(path);
    if !root.is_absolute() || !root.is_dir() {
        bail!("写任务的项目目录不存在 / Write-task project directory does not exist: {path}");
    }
    Repository::discover(path)
}

fn mandate_requires_scope_audit(mandate: &WorkerMandate) -> bool {
    mandate.readonly || !mandate.allowed_paths.is_empty() || !mandate.forbidden_paths.is_empty()
}

fn capture_baseline_if_git(workspace_path: Option<&str>) -> Option<GitTreeSnapshot> {
    let raw = workspace_path.map(str::trim).filter(|p| !p.is_empty())?;
    let path = Path::new(raw);
    if !path.is_dir() || Repository::discover(raw).is_err() {
        return None;
    }
    capture_git_tree_snapshot(path).ok()
}

fn format_write_scope_rejection(audit: &WriteScopeAudit) -> String {
    let items: Vec<String> = audit
        .violations
        .iter()
        .map(|v| {
            let kind = match v.kind {
                crate::types::WriteScopeViolationKind::OutOfAllowedScope => "out_of_allowed_scope",
                crate::types::WriteScopeViolationKind::HitForbiddenPath => "hit_forbidden_path",
            };
            format!(
                "{} [{kind}, rule={}]",
                v.path,
                v.rule.as_deref().unwrap_or("-")
            )
        })
        .collect();
    format!(
        "[WriteScope REJECTED] {} violation(s): {}",
        audit.violations.len(),
        items.join("; ")
    )
}

fn strip_verify_gate_suffix(report: &str) -> String {
    const MARKER: &str = "\n[flint: verify gate pending";
    let base = match report.find(MARKER) {
        Some(idx) => report[..idx].trim_end(),
        None if report.starts_with("[flint: verify gate pending") => "",
        None => report.trim_end(),
    };
    base.to_owned()
}

fn extract_review_reason(report: &str) -> String {
    let trimmed = report.trim();
    if trimmed.is_empty() {
        "Reviewer requested changes".to_owned()
    } else if trimmed.chars().count() > 800 {
        trimmed.chars().take(800).collect()
    } else {
        trimmed.to_owned()
    }
}

/// Computes a deterministic SHA-256 hex digest over normalized workflow steps
/// and `max_rounds` (legacy helper kept for compatibility).
pub fn compute_workflow_plan_hash(steps: &[WorkflowDraftStep], max_rounds: u32) -> String {
    let payload = json!({
        "maxRounds": max_rounds.clamp(1, 12),
        "steps": steps,
    });
    let serialized = serde_json::to_string(&payload).unwrap_or_default();
    flint_memory2::text::sha256_hex(serialized.as_bytes())
}

/// Computes a deterministic SHA-256 hex digest over the FULL canonicalized
/// workflow execution snapshot (including top-level `title`, `summary`,
/// `workspacePath`, `projectWorkspaceId`, `maxRounds`, and normalized `steps`)
/// so freezing and launching always compare the exact same contract (P1-02).
pub fn compute_workflow_plan_hash_for_draft(draft: &WorkflowDraftRecord) -> String {
    let payload = json!({
        "title": draft.title.trim(),
        "summary": draft.summary.trim(),
        "workspacePath": draft.workspace_path.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        "projectWorkspaceId": draft.project_workspace_id.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        "maxRounds": draft.max_rounds.clamp(1, 12),
        "steps": draft.steps,
    });
    let serialized = serde_json::to_string(&payload).unwrap_or_default();
    flint_memory2::text::sha256_hex(serialized.as_bytes())
}

fn normalize_and_validate_draft_steps(
    raw_steps: Vec<WorkflowDraftStep>,
) -> Result<Vec<WorkflowDraftStep>> {
    let mut seen_ids = HashSet::new();
    let mut normalized = Vec::with_capacity(raw_steps.len());
    for (idx, step) in raw_steps.into_iter().enumerate() {
        let id = {
            let trimmed = step.id.trim();
            if trimmed.is_empty() {
                format!("step_{}", idx + 1)
            } else {
                trimmed.to_string()
            }
        };
        if !seen_ids.insert(id.clone()) {
            bail!("Duplicate workflow draft step id: {id}");
        }
        let title = require_non_empty("step.title", &step.title)?;
        let lead_assistant_id = require_non_empty("step.leadAssistantId", &step.lead_assistant_id)?;
        let allowed_paths: Vec<String> = step
            .allowed_paths
            .into_iter()
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty())
            .collect();
        let forbidden_paths: Vec<String> = step
            .forbidden_paths
            .into_iter()
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty())
            .collect();
        // Validate path rules eagerly so escapes, absolute paths, unsupported
        // globs, and wholly-denied scopes are rejected before persisting.
        WriteScope::validate_paths(&allowed_paths, &forbidden_paths)
            .map_err(|err| anyhow!("Invalid write scope on workflow step '{id}': {err}"))?;

        let deps: Vec<String> = step
            .depends_on_step_ids
            .into_iter()
            .map(|d| d.trim().to_string())
            .filter(|d| !d.is_empty() && d != &id)
            .collect();
        let review_of_step_id = step
            .review_of_step_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let on_reject_step_id = step
            .on_reject_step_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let verify_spec = step.verify_spec.and_then(|s| s.normalized());
        let send_back_limit = step.send_back_limit.min(5);

        normalized.push(WorkflowDraftStep {
            id,
            title,
            summary: step.summary.trim().to_string(),
            lead_assistant_id,
            depends_on_step_ids: deps,
            done_means: step
                .done_means
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            readonly: step.readonly,
            workspace_path: step
                .workspace_path
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            model_id: step
                .model_id
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            reasoning_effort: normalize_reasoning_effort(step.reasoning_effort.as_deref()),
            // A draft is still editable. Derive one speed control from the other only
            // at dispatch; otherwise autosave turns an inherited value into an override.
            service_tier: normalize_service_tier(step.service_tier.as_deref(), None),
            fast_mode: step.fast_mode,
            preset_id: step
                .preset_id
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            target_session_id: step
                .target_session_id
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            session_policy: step.session_policy,
            allowed_paths,
            forbidden_paths,
            verify_spec,
            review_of_step_id,
            on_reject_step_id,
            send_back_limit,
        });
    }

    for step in &mut normalized {
        for dep in &step.depends_on_step_ids {
            if !seen_ids.contains(dep) {
                bail!(
                    "Workflow draft step '{}' depends on unknown step '{}'",
                    step.id,
                    dep
                );
            }
        }
        if let Some(target) = step.review_of_step_id.clone() {
            if target == step.id {
                bail!("Workflow draft step '{}' cannot review itself", step.id);
            }
            if !seen_ids.contains(&target) {
                bail!(
                    "Workflow draft step '{}' reviews unknown step '{}'",
                    step.id,
                    target
                );
            }
            if !step.depends_on_step_ids.contains(&target) {
                step.depends_on_step_ids.push(target);
            }
        }
        if let Some(target) = step.on_reject_step_id.as_deref() {
            if target == step.id {
                bail!(
                    "Workflow draft step '{}' cannot set onRejectStepId to itself",
                    step.id
                );
            }
            if !seen_ids.contains(target) {
                bail!(
                    "Workflow draft step '{}' has unknown onRejectStepId '{}'",
                    step.id,
                    target
                );
            }
        }
    }

    // Validate forward DAG acyclicity and compute upstream ancestors so every
    // back-edge (`on_reject_step_id`) is proven to target an upstream ancestor.
    let ordered = topo_sort_draft_steps(&normalized)?;
    let mut ancestors: HashMap<String, HashSet<String>> = HashMap::new();
    for step in &ordered {
        let mut set = HashSet::new();
        for dep in &step.depends_on_step_ids {
            set.insert(dep.clone());
            if let Some(dep_anc) = ancestors.get(dep) {
                set.extend(dep_anc.iter().cloned());
            }
        }
        ancestors.insert(step.id.clone(), set);
    }
    for step in &normalized {
        if let Some(target) = step.on_reject_step_id.as_deref() {
            let is_ancestor = ancestors
                .get(&step.id)
                .is_some_and(|set| set.contains(target));
            if !is_ancestor {
                bail!(
                    "Workflow draft step '{}' has invalid onRejectStepId '{}': target must be an upstream ancestor in the dependency DAG",
                    step.id,
                    target
                );
            }
        }
    }

    Ok(normalized)
}

fn topo_sort_draft_steps(steps: &[WorkflowDraftStep]) -> Result<Vec<WorkflowDraftStep>> {
    let mut indegree: HashMap<&str, usize> = HashMap::new();
    let mut dependents: HashMap<&str, Vec<&str>> = HashMap::new();
    let mut by_id: HashMap<&str, &WorkflowDraftStep> = HashMap::new();
    for step in steps {
        by_id.insert(step.id.as_str(), step);
        indegree.insert(step.id.as_str(), 0);
    }
    for step in steps {
        let mut unique_deps = HashSet::new();
        for dep in &step.depends_on_step_ids {
            if unique_deps.insert(dep.as_str()) {
                *indegree.entry(step.id.as_str()).or_insert(0) += 1;
                dependents
                    .entry(dep.as_str())
                    .or_default()
                    .push(step.id.as_str());
            }
        }
    }
    let mut queue: Vec<&str> = steps
        .iter()
        .filter(|s| indegree.get(s.id.as_str()).copied().unwrap_or(0) == 0)
        .map(|s| s.id.as_str())
        .collect();
    let mut ordered = Vec::with_capacity(steps.len());
    let mut cursor = 0;
    while cursor < queue.len() {
        let id = queue[cursor];
        cursor += 1;
        if let Some(step) = by_id.get(id) {
            ordered.push((*step).clone());
        }
        if let Some(children) = dependents.get(id) {
            for child in children {
                if let Some(deg) = indegree.get_mut(child) {
                    *deg = deg.saturating_sub(1);
                    if *deg == 0 {
                        queue.push(child);
                    }
                }
            }
        }
    }
    if ordered.len() != steps.len() {
        bail!("Workflow draft contains a dependency cycle");
    }
    Ok(ordered)
}

fn build_chief_context_prompt_from_store(store: &SuperAgentStore) -> Result<String> {
    let profiles = store.list_assistant_profiles()?;
    let pool_stats = store.global_pool_stats()?;
    let active_missions = store.list_missions(false)?;
    let pending_approvals = store.list_approvals(Some(ApprovalStatus::Pending))?;
    let active_alerts = store.list_alerts(Some(ProactiveAlertStatus::Active))?;
    Ok(build_chief_orchestration_prompt(
        &profiles,
        &pool_stats,
        &active_missions,
        &pending_approvals,
        &active_alerts,
    ))
}

/// Convenience helper for host prompt builders to inject L2 Chief-of-Staff
/// live roster & orchestration context directly from the product ledger.
pub fn build_live_chief_context_prompt() -> Option<String> {
    let store = SuperAgentStore::product().ok()?;
    let prompt = build_chief_context_prompt_from_store(&store).ok()?;
    let trimmed = prompt.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(prompt)
    }
}

#[cfg(test)]
mod async_db_tests;
