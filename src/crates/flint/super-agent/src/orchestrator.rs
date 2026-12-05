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
use serde_json::json;
use uuid::Uuid;

use crate::memory_bridge::ChiefMemoryBridge;
use crate::store::{require_non_empty, SuperAgentStore};
use crate::types::{
    build_chief_orchestration_prompt, builtin_subagent_templates, item_claim_key, now_rfc3339,
    resolve_worker_engine, validate_delegation_edge, ActiveThreadEntry, ActiveThreadStatus,
    AgentTier, ApprovalDecision, ApprovalItem, ApprovalKind, ApprovalResolutionItem,
    ApprovalStatus, BatchApprovalResult, ChiefConfig, ChiefConfigPatch, DelegationRecord,
    DelegationStatus, DigestCategory, DispatchMissionRequest, DispatchMissionResult,
    HandoffOutcome, MergeReview, MissionArtifact, MissionKind, MissionRecord, MissionStatus,
    ProactiveAlert, ProactiveAlertKind, ProactiveAlertStatus, RecordMissionArtifactRequest,
    ReinforceSquadRequest, ResumeWorkerRequest, SubagentTemplate, SuperAgentOverview,
    WorkerHandoff, WorkerMandate, WorkerRunRecord, WorkerRunStatus,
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

    fn cascade_blocked_downstream(&self, upstream_mission_id: &str, reason: &str) {
        let affected = match self
            .store
            .cascade_blocked_downstream_missions(upstream_mission_id, reason)
        {
            Ok(list) => list,
            Err(error) => {
                log::warn!(
                    "Super-Agent failed to cascade downstream missions for {upstream_mission_id}: {error:#}"
                );
                return;
            }
        };
        if affected.is_empty() {
            return;
        }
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
        let item_ids: Vec<String> = affected
            .iter()
            .filter_map(|m| m.item_id.clone())
            .collect();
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
                "cancelledMissionIds": affected.iter().map(|m| &m.id).collect::<Vec<_>>(),
            })),
            status: ProactiveAlertStatus::Active,
            created_at: now_str,
            cooldown_until,
        };
        if let Err(error) = self.store.upsert_proactive_alert(&alert) {
            log::warn!("Super-Agent failed to emit downstream cancellation alert: {error:#}");
        }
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
                let mission = self.store.get_mission(&delegation.mission_id).ok().flatten();
                if matches!(status, DelegationStatus::Completed | DelegationStatus::Failed) {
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
                } else if matches!(status, DelegationStatus::Failed | DelegationStatus::Cancelled) {
                    let reason = report.unwrap_or(match status {
                        DelegationStatus::Failed => "upstream delegation failed",
                        _ => "upstream delegation cancelled",
                    });
                    self.cascade_blocked_downstream(&delegation.mission_id, reason);
                }
            } else if status == DelegationStatus::Completed {
                self.schedule();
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

    pub fn begin_worker(&self, worker_id: &str) -> Result<bool> {
        self.store.begin_worker(worker_id, &EXECUTION_EPOCH)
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
        Ok(cancelled)
    }

    pub fn cancel_mission(&self, mission_id: &str) -> Result<Vec<String>> {
        let cancelled = self.store.cancel(mission_id, None)?;
        self.cascade_blocked_downstream(mission_id, "upstream mission cancelled");
        self.schedule();
        Ok(cancelled)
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
        let chief_config = self.store.get_chief_config()?;
        let pool_stats = self.store.global_pool_stats()?;
        let profiles = self.store.list_assistant_profiles()?;
        // The ledger has no archive state: retain terminal runs for diagnosis.
        let missions = self.store.list_missions(true)?;
        let workers = self.store.list_workers(true)?;
        let pending_approvals = self.store.list_approvals(Some(ApprovalStatus::Pending))?;
        let mut pending_approvals = pending_approvals;
        pending_approvals.extend(self.store.list_approvals(Some(ApprovalStatus::Applying))?);
        pending_approvals.extend(
            self.store
                .list_approvals(Some(ApprovalStatus::NeedsReview))?,
        );
        let active_alerts = self.store.list_alerts(Some(ProactiveAlertStatus::Active))?;
        let active_threads = self.store.list_active_threads(false)?;
        let recent_timeline = self.store.list_timeline(false, 40)?;
        let vector_config = self.memory.get_vector_config().await?;

        Ok(SuperAgentOverview {
            chief_config,
            templates: builtin_subagent_templates(),
            pool_stats,
            profiles,
            missions,
            workers,
            delegations: self.store.list_delegations()?,
            pending_approvals,
            active_alerts,
            active_threads,
            recent_timeline,
            vector_config,
        })
    }

    // -----------------------------------------------------------------------
    // Mission Dispatch (L2->L1 or L1->L0) & Concurrency Cap Enforcement
    // -----------------------------------------------------------------------

    pub fn dispatch_mission(&self, req: DispatchMissionRequest) -> Result<DispatchMissionResult> {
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
            require_git_workspace(req.workspace_path.as_deref())?;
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
                status: initial_delegation_status,
                title,
                summary: mission.summary.clone(),
                last_report: None,
                created_at: now.clone(),
                updated_at: now,
            };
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

        if tpl.uses_worktree {
            require_git_workspace(mission.workspace_path.as_deref())?;
        }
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
        Ok(())
    }

    pub async fn record_worker_handoff(
        &self,
        mut handoff: WorkerHandoff,
        assistant_workspace: Option<&Path>,
    ) -> Result<ApprovalItem> {
        let mut worker = self
            .store
            .get_worker(&handoff.worker_id)?
            .ok_or_else(|| anyhow!("Worker not found: {}", handoff.worker_id))?;
        if !worker.status.is_active_execution() {
            bail!(
                "Worker {} cannot deliver a handoff in state {}",
                worker.id,
                worker.status.as_str()
            );
        }
        let mission = self
            .store
            .get_mission(&worker.mission_id)?
            .ok_or_else(|| anyhow!("Mission not found: {}", worker.mission_id))?;

        handoff.mission_id = mission.id.clone();
        handoff.lead_assistant_id = worker.lead_assistant_id.clone();
        if handoff.engine.trim().is_empty() {
            handoff.engine = worker.engine.clone();
        }
        let outcome = handoff.outcome.unwrap_or(HandoffOutcome::Succeeded);
        handoff.outcome = Some(outcome);

        let now = now_rfc3339();
        worker.handoff = Some(handoff.clone());
        worker.updated_at = now.clone();

        let mut merge_review = None;
        let mut review_error = None;
        if outcome == HandoffOutcome::Succeeded && worker.uses_worktree {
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
                    review_error = Some(format!("Cannot capture review snapshot: {error:#}"))
                }
            }
        }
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
                    mission_id: mission.id.clone(),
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
                    mission_id: mission.id.clone(),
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
            if let Ok(Some(updated_mission)) = self.store.get_mission(&mission.id) {
                if matches!(
                    updated_mission.status,
                    MissionStatus::Failed | MissionStatus::Cancelled
                ) {
                    self.cascade_blocked_downstream(&mission.id, &handoff.summary);
                }
            }
        }
        self.schedule();
        if outcome != HandoffOutcome::Succeeded {
            if let Err(error) = self.memory.apply_handoff_to_profile(&handoff) {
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
        if let Some(ws) = assistant_workspace {
            if let Err(error) = self.memory.persist_handoff_to_assistant(ws, &handoff).await {
                log::warn!(
                    "super_agent: failed to write L0 handoff {} to L1 memory: {error}",
                    worker.id
                );
            }
        }

        // If an L1 assistant emitted a cross-assistant follow-up hint, surface it as a
        // Chief proactive alert (never allow L1 -> L1 direct delegation).
        if let Some(suggestion) = handoff
            .suggest_cross_assistant
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let cfg = self.store.get_chief_config()?;
            let now_dt = Utc::now();
            let alert = ProactiveAlert {
                id: format!("alt_{}", Uuid::new_v4().simple()),
                kind: ProactiveAlertKind::CrossDomainSuggestion,
                dedup_key: format!("suggest:{}:{}", worker.id, suggestion),
                severity: "info".to_string(),
                title: format!(
                    "Cross-assistant follow-up suggested by {}",
                    worker.lead_assistant_id
                ),
                summary: suggestion.to_string(),
                related_assistant_ids: vec![worker.lead_assistant_id.clone()],
                related_item_ids: worker.item_id.clone().into_iter().collect(),
                requires_user_approval: true,
                draft_action: Some(json!({
                    "action": "delegate_followup",
                    "fromAssistantId": worker.lead_assistant_id,
                    "suggestion": suggestion,
                })),
                status: ProactiveAlertStatus::Active,
                created_at: now_dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                cooldown_until: (now_dt + Duration::seconds(cfg.patrol_cooldown_secs))
                    .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            };
            let _ = self.store.upsert_proactive_alert(&alert)?;
        }

        Ok(approval)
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
        let cfg = self.store.get_chief_config()?;

        for approval_id in approval_ids {
            let Some(mut approval) = self.store.get_approval(approval_id)? else {
                batch.failed_count += 1;
                batch.results.push(ApprovalResolutionItem {
                    approval_id: approval_id.clone(),
                    status: ApprovalStatus::Pending,
                    message: format!("Approval not found: {approval_id}"),
                    conflicting_files: Vec::new(),
                    rebase_worker_id: None,
                });
                continue;
            };

            let worker = match approval.worker_id.as_deref() {
                Some(id) => self.store.get_worker(id)?,
                None => None,
            };
            let request = if let Some(w) = worker.as_ref().filter(|w| w.uses_worktree) {
                Some(merge_request(
                    w,
                    self.store
                        .get_mission(&w.mission_id)?
                        .and_then(|m| m.workspace_path),
                    approval.id.clone(),
                    approval.merge_review.clone(),
                ))
            } else {
                None
            };
            if !self.store.claim_approval(approval_id, &EXECUTION_EPOCH)? {
                batch.failed_count += 1;
                batch.results.push(ApprovalResolutionItem {
                    status: self.store.get_approval(approval_id)?.map_or(approval.status, |a| a.status),
                    approval_id: approval.id,
                    message: "Approval is not available: already claimed, resolved, or the worker has not exited".into(),
                    conflicting_files: Vec::new(), rebase_worker_id: None,
                });
                continue;
            }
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
                                self.store.checkpoint_merge(
                                    &approval.id,
                                    &EXECUTION_EPOCH,
                                    approval.git_result.as_deref(),
                                )?;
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
            self.store.finish_approval(
                &approval,
                worker_status,
                retry.as_ref(),
                escalation.as_ref(),
            )?;
            if approval.status == ApprovalStatus::Rejected {
                if let Ok(Some(updated_mission)) = self.store.get_mission(&approval.mission_id) {
                    if matches!(
                        updated_mission.status,
                        MissionStatus::Failed | MissionStatus::Cancelled
                    ) {
                        self.cascade_blocked_downstream(&approval.mission_id, &message);
                    }
                }
            }
            self.schedule();
            if let Some(w) = &worker {
                match approval.status {
                    ApprovalStatus::Approved => {
                        if let Some(handoff) = &w.handoff {
                            let _ = self.memory.apply_handoff_to_profile(handoff);
                        }
                        let _ = self.memory.record_structured_event(
                            &w.lead_assistant_id,
                            DigestCategory::MissionOutcome,
                            &format!("Approved: {}", w.title),
                            approval.decision_note.as_deref().unwrap_or(&message),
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
                            summary: message.clone(),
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
            batch.results.push(ApprovalResolutionItem {
                approval_id: approval.id,
                status: approval.status,
                message,
                conflicting_files: files,
                rebase_worker_id: retry.map(|w| w.id),
            });
        }

        Ok(batch)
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
    /// 1. Cross-assistant overlapping file/path scopes
    /// 2. Stalled workers past `stall_threshold_secs`
    /// 3. Multiple pending approvals ready for one-shot batch review
    pub fn run_chief_patrol(&self) -> Result<Vec<ProactiveAlert>> {
        let cfg = self.store.get_chief_config()?;
        if !cfg.proactive_enabled {
            return Ok(Vec::new());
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
                    log::debug!("Super-Agent patrol skipped refresh for mission {}: {error:#}", m.id);
                }
            }
        }

        // 1. Cross-assistant overlapping file scope detection
        let mut path_owners: HashMap<_, Vec<&WorkerRunRecord>> = HashMap::new();
        let mut roots = HashMap::new();
        let active_missions = self.store.list_missions(false)?;
        let active_mission_map: HashMap<&str, &MissionRecord> =
            active_missions.iter().map(|m| (m.id.as_str(), m)).collect();
        for mission in &active_missions {
            if let Some(path) = &mission.workspace_path {
                if let Ok(root) = repository_root(Path::new(path)) {
                    roots.insert(mission.id.clone(), root);
                }
            }
        }
        for w in &workers {
            if !w.uses_worktree || w.status.is_terminal() {
                continue;
            }
            let Some(root) = roots.get(&w.mission_id) else {
                continue;
            };
            for path in &w.mandate.allowed_paths {
                let norm = path.trim().replace('\\', "/");
                let norm = if cfg!(windows) {
                    norm.to_ascii_lowercase()
                } else {
                    norm
                };
                if !norm.is_empty() {
                    path_owners.entry((root, norm)).or_default().push(w);
                }
            }
        }
        for ((root, path), group) in path_owners {
            let key = format!("{root:?}:{path}");
            let distinct_leads: HashSet<&str> =
                group.iter().map(|w| w.lead_assistant_id.as_str()).collect();
            if distinct_leads.len() > 1 {
                let mut lead_list: Vec<String> =
                    distinct_leads.into_iter().map(String::from).collect();
                lead_list.sort();
                let item_ids: Vec<String> =
                    group.iter().filter_map(|w| w.item_id.clone()).collect();

                let thread = ActiveThreadEntry {
                    id: format!(
                        "thr_conflict_{}",
                        flint_memory2::text::short_hash(&key, 12)
                    ),
                    title: format!("Overlapping write scope on {path}"),
                    assistant_ids: lead_list.clone(),
                    item_ids: item_ids.clone(),
                    status: ActiveThreadStatus::Conflict,
                    conflict_note: Some(format!(
                        "Multiple lead assistants ({}) have active write workers targeting {path}",
                        lead_list.join(", ")
                    )),
                    updated_at: now_str.clone(),
                };
                self.store.upsert_active_thread(&thread)?;

                let alert = ProactiveAlert {
                    id: format!("alt_{}", Uuid::new_v4().simple()),
                    kind: ProactiveAlertKind::CrossAssistantConflict,
                    dedup_key: format!("conflict:{key}:{}", lead_list.join("+")),
                    severity: "warning".to_string(),
                    title: format!("Cross-assistant write overlap on {path}"),
                    summary: format!(
                        "Assistants {} both have active worktree workers modifying {path}. Align scopes or let the serial Merge Queue handle rebase.",
                        lead_list.join(" & ")
                    ),
                    related_assistant_ids: lead_list,
                    related_item_ids: item_ids,
                    requires_user_approval: true,
                    draft_action: Some(json!({
                        "action": "align_scope",
                        "path": path,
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
            let norm = raw_path
                .replace('\\', "/")
                .trim_end_matches('/')
                .to_string();
            let key = if cfg!(windows) {
                norm.to_ascii_lowercase()
            } else {
                norm
            };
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
                && distinct_workflows.iter().next().is_some_and(|w| w.is_some())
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
                id: format!(
                    "thr_dir_conflict_{}",
                    flint_memory2::text::short_hash(&dir_key, 12)
                ),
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
                    if let Some(created) = self.store.upsert_proactive_alert(&alert)? {
                        surfaced.push(created);
                    }
                }
            }
        }
        for d in &delegations {
            if !matches!(d.status, DelegationStatus::Starting | DelegationStatus::Running) {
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
                    if let Some(created) = self.store.upsert_proactive_alert(&alert)? {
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

        Ok(surfaced)
    }

    pub fn dismiss_alert(&self, alert_id: &str, snooze_secs: Option<i64>) -> Result<bool> {
        let cfg = self.store.get_chief_config()?;
        let cooldown = snooze_secs.unwrap_or(cfg.patrol_cooldown_secs).max(60);
        let until = (Utc::now() + Duration::seconds(cooldown))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let status = if snooze_secs.is_some() {
            ProactiveAlertStatus::Snoozed
        } else {
            ProactiveAlertStatus::Dismissed
        };
        self.store.set_alert_status(alert_id, status, Some(&until))
    }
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

fn repository_root(path: &Path) -> Result<std::path::PathBuf> {
    let output = openbitfun_services_core::process_manager::create_command("git")
        .args(["rev-parse", "--path-format=absolute", "--git-common-dir"])
        .current_dir(path)
        .output()?;
    if !output.status.success() {
        bail!("Cannot resolve Git repository for {}", path.display());
    }
    Ok(
        Path::new(std::str::from_utf8(&output.stdout)?.trim_end_matches(['\r', '\n']))
            .canonicalize()?,
    )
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

fn require_git_workspace(workspace_path: Option<&str>) -> Result<()> {
    let Some(path) = workspace_path.map(str::trim).filter(|p| !p.is_empty()) else {
        bail!("写任务需要明确的项目路径，请先打开并选择 Git 项目 / Select a Git project before dispatching a write task");
    };
    let root = Path::new(path);
    if !root.is_absolute() || !root.is_dir() {
        bail!("写任务的项目目录不存在 / Write-task project directory does not exist: {path}");
    }
    let result = openbitfun_services_core::process_manager::create_command("git")
        .args(["rev-parse", "--is-inside-work-tree"])
        .current_dir(root)
        .output()?;
    if !result.status.success() || String::from_utf8_lossy(&result.stdout).trim() != "true" {
        bail!("写任务需要有效的 Git 工作区 / Write tasks require a valid Git worktree: {path}");
    }
    Ok(())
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
