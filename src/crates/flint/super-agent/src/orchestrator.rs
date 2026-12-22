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
use crate::store::write_scope::Repository;
use crate::store::{require_non_empty, ActivityReceipt, StallSnapshot, SuperAgentStore};
use crate::types::{
    build_chief_orchestration_prompt, builtin_subagent_templates, item_claim_key,
    normalize_reasoning_effort, normalize_service_tier, now_rfc3339, resolve_effective_fast_mode,
    resolve_worker_engine, validate_delegation_edge, ActiveThreadEntry, ActiveThreadStatus,
    AgentTier, ApprovalDecision, ApprovalItem, ApprovalKind, ApprovalResolutionItem,
    ApprovalStatus, BatchApprovalResult, BgJobPatrolConfig, BgJobPatrolOutcome,
    CancelMissionDetailedResult, ChiefConfig, ChiefConfigPatch, DelegationBgJobPatrolInput,
    DelegationRecord, DelegationSettlement, DelegationStatus, DigestCategory,
    DismissAlertsResult, DispatchMissionRequest, DispatchMissionResult, HandoffOutcome,
    LaunchWorkflowDraftResult, MergeReview, MissionArtifact, MissionKind, MissionRecord,
    MissionStatus, NoSessionWakeJobs, ProactiveAlert, ProactiveAlertKind, ProactiveAlertStatus,
    RecordMissionArtifactRequest, ReinforceSquadRequest, ResumeWorkerRequest, SessionWakeJobProbe,
    SubagentTemplate, SuperAgentOverview, UpsertWorkflowDraftRequest, WorkerHandoff,
    WorkerMandate, WorkerRunRecord, WorkerRunStatus, WorkflowDraftRecord, WorkflowDraftStatus,
    WorkflowDraftStep,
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

static EXECUTION_EPOCH: LazyLock<String> = LazyLock::new(|| Uuid::new_v4().to_string());

#[derive(Clone)]
pub struct SuperAgentCoordinator {
    store: SuperAgentStore,
    memory: ChiefMemoryBridge,
    merger: Arc<dyn MergeExecutor>,
    launch: Option<WorkerLaunchHook>,
    launch_delegation: Option<DelegationLaunchHook>,
    wake_jobs: Arc<dyn SessionWakeJobProbe>,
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
        if status == DelegationStatus::Completed {
            let session_id = self
                .store
                .get_delegation(delegation_id)?
                .and_then(|delegation| delegation.session_id)
                .unwrap_or_default();
            let job_ids = if session_id.trim().is_empty() {
                Vec::new()
            } else {
                self.wake_jobs.active_wake_jobs(&session_id)
            };
            if !job_ids.is_empty() {
                let waiting_report =
                    crate::types::deferred_waiting_report(report, &job_ids);
                let deferred = self
                    .store
                    .defer_delegation_to_waiting(delegation_id, &waiting_report)?;
                if deferred {
                    log::info!(
                        "Super-Agent deferred settlement of delegation {delegation_id}; \
                         session {session_id} still waits on wake job(s) {job_ids:?}"
                    );
                }
                return Ok(DelegationSettlement::DeferredToBackgroundJobs { job_ids });
            }
        }
        self.transition_delegation(delegation_id, status, report)?;
        Ok(DelegationSettlement::Settled)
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
        self.transition_delegation(
            delegation_id,
            DelegationStatus::Completed,
            report.as_deref(),
        )?;
        Ok(true)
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

    fn cascade_blocked_downstream(&self, upstream_mission_id: &str, reason: &str) -> Vec<String> {
        let affected = match self
            .store
            .cascade_blocked_downstream_missions(upstream_mission_id, reason)
        {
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

    pub fn transition_delegation(
        &self,
        delegation_id: &str,
        status: DelegationStatus,
        report: Option<&str>,
    ) -> Result<bool> {
        let changed = self
            .store
            .transition_delegation(delegation_id, status, report)?;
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
                    let _ = self.cascade_blocked_downstream(&delegation.mission_id, reason);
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
        Ok(changed)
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

    pub fn discard_workflow_draft(&self, draft_id: &str) -> Result<bool> {
        let id = require_non_empty("draftId", draft_id)?;
        self.store.discard_workflow_draft(&id)
    }

    pub fn launch_workflow_draft(&self, draft_id: &str) -> Result<LaunchWorkflowDraftResult> {
        let id = require_non_empty("draftId", draft_id)?;
        let draft = self
            .store
            .get_workflow_draft(&id)?
            .ok_or_else(|| anyhow!("Workflow draft not found: {id}"))?;
        let steps = draft.steps.clone();
        let project_ws_id = draft.project_workspace_id.clone();
        let ws_path = draft.workspace_path.clone();
        self.launch_workflow_draft_resolved(&id, steps, project_ws_id, ws_path)
    }

    pub fn launch_workflow_draft_resolved(
        &self,
        draft_id: &str,
        steps: Vec<WorkflowDraftStep>,
        project_workspace_id: Option<String>,
        workspace_path: Option<String>,
    ) -> Result<LaunchWorkflowDraftResult> {
        let id = require_non_empty("draftId", draft_id)?;
        let draft = self
            .store
            .get_workflow_draft(&id)?
            .ok_or_else(|| anyhow!("Workflow draft not found: {id}"))?;
        if draft.status != WorkflowDraftStatus::Draft {
            bail!(
                "Workflow draft {} is already {}",
                draft.id,
                draft.status.as_str()
            );
        }
        let normalized_steps = normalize_and_validate_draft_steps(steps)?;
        let ordered = topo_sort_draft_steps(&normalized_steps)?;
        let workflow_id = format!("wf_plan_{}", &Uuid::new_v4().simple().to_string()[..10]);
        let mut step_to_mission_id: HashMap<String, String> = HashMap::new();
        let mut batch = Vec::with_capacity(ordered.len());

        for step in ordered {
            let depends_on_mission_ids: Vec<String> = step
                .depends_on_step_ids
                .iter()
                .filter_map(|dep_step_id| step_to_mission_id.get(dep_step_id).cloned())
                .collect();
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
                allowed_paths: Vec::new(),
                forbidden_paths: Vec::new(),
                done_means: step.done_means.clone(),
                model_id: step.model_id.clone(),
                reasoning_effort: step.reasoning_effort.clone(),
                service_tier: step.service_tier.clone(),
                fast_mode: step.fast_mode,
                preset_id: step.preset_id.clone(),
                target_session_id: step.target_session_id.clone(),
                session_policy: step.session_policy,
            };
            let result = self.dispatch_mission_inner(req, Some(&mut batch))?;
            step_to_mission_id.insert(step.id.clone(), result.mission.id);
        }

        // Even a synchronous launch hook must see the entire workflow. Otherwise a
        // fast root could claim success before its siblings have been inserted.
        let updated_draft = self.store.launch_workflow_batch(
            draft,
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
        self.store.begin_worker(worker_id, &EXECUTION_EPOCH)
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
        let cancelled_worker_ids = self.store.cancel_with_reason(mission_id, None, reason)?;
        let cascade_reason = reason
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("upstream mission cancelled");
        let cascaded_downstream_mission_ids =
            self.cascade_blocked_downstream(mission_id, cascade_reason);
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
            let workflow_drafts = store.list_workflow_drafts(Some(WorkflowDraftStatus::Draft))?;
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

        let initial_mission_status = if upstream_blocked {
            MissionStatus::Planned
        } else {
            MissionStatus::Running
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

        handoff.mission_id = mission.id;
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
        handoff.outcome = Some(outcome);

        worker.updated_at = now_rfc3339();

        let mut merge_review = None;
        let mut review_error = None;
        if outcome == HandoffOutcome::Succeeded && worker.uses_worktree {
            match self
                .merger
                .capture_review(&merge_request(
                    &worker,
                    mission.workspace_path,
                    String::new(),
                    None,
                ))
                .await
            {
                Ok(review) => merge_review = Some(review),
                Err(error) => {
                    review_error = Some(format!("Cannot capture review snapshot: {error:#}"))
                }
            }
        }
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
                    self.cascade_blocked_downstream(&handoff.mission_id, &handoff.summary);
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
                                coord.cascade_blocked_downstream(&approval.mission_id, &message);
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
        let deps: Vec<String> = step
            .depends_on_step_ids
            .into_iter()
            .map(|d| d.trim().to_string())
            .filter(|d| !d.is_empty() && d != &id)
            .collect();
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
        });
    }
    for step in &normalized {
        for dep in &step.depends_on_step_ids {
            if !seen_ids.contains(dep) {
                bail!(
                    "Workflow draft step '{}' depends on unknown step '{}'",
                    step.id,
                    dep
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
