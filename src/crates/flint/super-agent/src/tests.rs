use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use tempfile::TempDir;

use crate::memory_bridge::ChiefMemoryBridge;
use crate::orchestrator::{
    LedgerOnlyMergeExecutor, MergeExecutor, MergeOutcome, MergeRequest, SuperAgentCoordinator,
};
use crate::store::{StallSnapshot, SuperAgentStore};
use crate::types::{
    detect_terminal_provider_error, item_claim_key, now_rfc3339, select_reusable_assistant_session,
    validate_delegation_edge,
    ActiveThreadEntry, ActiveThreadStatus, AgentTier, ApprovalDecision, ApprovalItem, ApprovalKind,
    ApprovalStatus, AssistantProfileCard, AssistantSessionSummary, BgJobPatrolConfig, ChiefConfig,
    ChiefConfigPatch, CooldownSignal, DelegationActiveJobView, DelegationBinding,
    DelegationBgJobPatrolInput, DelegationRecord, DelegationStatus, DigestCategory,
    DispatchMissionRequest, DistillCooldownRequest, HandoffOutcome, MergeReview,
    MissionArtifactKind, MissionKind, MissionStatus, ProactiveAlert, ProactiveAlertKind,
    ProactiveAlertStatus, RecordMissionArtifactRequest, ReinforceSquadRequest, ResumeWorkerRequest,
    SessionReusePolicy, SessionWakeJobProbe, UpdateAssistantProfileRequest,
    UpsertWorkflowDraftRequest,
    VectorModelConfig, VectorModelConfigWrite, VectorProviderKind, WorkerHandoff, WorkerMandate,
    WorkerRunRecord, WorkerRunStatus, WorkflowDraftStatus, WorkflowDraftStep, AUTO_REUSE_MAX_TURNS,
};
use flint_memory2::embedding::{HashEmbeddingProvider, OpenAiEmbeddingClient};
use flint_memory2::engine::InMemorySecretStore;
use flint_memory2::types::CloudEmbeddingSettings;

fn init_git(dir: &std::path::Path) -> String {
    let output = flint_host_paths::create_command("git")
        .args(["init", "--quiet"])
        .current_dir(dir)
        .output()
        .expect("run git init");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    dir.to_string_lossy().into_owned()
}

struct Sandbox {
    _dir: TempDir,
    store: SuperAgentStore,
    memory: ChiefMemoryBridge,
    coord: SuperAgentCoordinator,
    root: std::path::PathBuf,
}

impl Sandbox {
    fn new(merger: Arc<dyn MergeExecutor>) -> Self {
        let dir = TempDir::new().expect("create temp dir");
        let root = dir.path().to_path_buf();
        let store = SuperAgentStore::at(root.join("flint_super_agent.db"));
        let secrets = Arc::new(InMemorySecretStore::new());
        let memory =
            ChiefMemoryBridge::new(store.clone(), root.join("memory").join("chief"), secrets);
        let coord = SuperAgentCoordinator::new(store.clone(), memory.clone(), merger);
        Self {
            _dir: dir,
            store,
            memory,
            coord,
            root,
        }
    }

    fn readonly_worker(&self, title: &str) -> String {
        self.coord
            .dispatch_mission(DispatchMissionRequest {
                lead_assistant_id: "lead".into(),
                title: title.into(),
                template_ids: vec!["researcher".into()],
                ..Default::default()
            })
            .unwrap()
            .workers
            .remove(0)
            .id
    }

    fn start(&self, worker_id: &str) {
        let claimed = self.coord.claim_runnable_workers().unwrap();
        assert!(claimed.iter().any(|(worker, _)| worker.id == worker_id));
        assert!(self.coord.begin_worker(worker_id).unwrap());
        if let Ok(Some(w)) = self.store.get_worker(worker_id) {
            if w.uses_worktree && w.worktree_path.is_none() {
                if let Ok(Some(m)) = self.store.get_mission(&w.mission_id) {
                    if let Some(ws) = m.workspace_path {
                        let _ = self.store.attach_worker_worktree(
                            worker_id,
                            &format!("wt-{worker_id}"),
                            &ws,
                            Some("feat/test"),
                        );
                    }
                }
            }
        }
    }

    async fn handoff_and_exit(&self, worker_id: &str) -> String {
        let approval = self
            .coord
            .record_worker_handoff(
                WorkerHandoff {
                    worker_id: worker_id.into(),
                    summary: "Work complete".into(),
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(approval.status, ApprovalStatus::Pending);
        self.coord.runtime_finished(worker_id).unwrap();
        approval.id
    }
}

struct SelectiveConflictMerger {
    conflict_worker_id: Mutex<Option<String>>,
}

#[async_trait]
impl MergeExecutor for SelectiveConflictMerger {
    async fn capture_review(&self, req: &MergeRequest) -> anyhow::Result<MergeReview> {
        if let Some(dir) = req
            .worktree_path
            .as_deref()
            .or(req.project_workspace_path.as_deref())
        {
            if let Ok(snap) = crate::capture_git_tree_snapshot(std::path::Path::new(dir)) {
                if let Some(head) = snap.head {
                    return Ok(MergeReview {
                        source_oid: head,
                        target_ref: "refs/heads/main".into(),
                    });
                }
            }
        }
        Ok(test_review())
    }

    async fn release_merged_claim(&self, _req: &MergeRequest) -> anyhow::Result<()> {
        Ok(())
    }

    async fn execute_merge(&self, req: &MergeRequest) -> MergeOutcome {
        if self.conflict_worker_id.lock().unwrap().as_deref() == Some(req.worker_id.as_str()) {
            MergeOutcome::Conflict {
                conflicting_files: vec!["src/shared/config.rs".to_string()],
                message: "Merge conflict in src/shared/config.rs".to_string(),
            }
        } else {
            MergeOutcome::Merged {
                note: format!("Cleanly merged {}", req.worker_id),
                git_result: Some("Test merge result".into()),
            }
        }
    }
}

fn test_review() -> MergeReview {
    MergeReview {
        source_oid: "0123456789abcdef0123456789abcdef01234567".into(),
        target_ref: "refs/heads/main".into(),
    }
}

#[tokio::test]
async fn overview_windows_terminal_history_without_hiding_actionable_runs_or_mutating_detail() {
    use rusqlite::params;
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    sb.store.get_chief_config().unwrap(); // initialize schema
    let long = format!("HEAD{}TAIL", "核对记录🦀".repeat(300));
    let mut db = rusqlite::Connection::open(sb.store.path()).unwrap();
    let tx = db.transaction().unwrap();
    for i in 0..256 {
        let m = format!("m{i:03}");
        let w = format!("w{i:03}");
        let d = format!("d{i:03}");
        let stamp = format!("{i:04}");
        // Active rows are the *oldest*. Sorting all rows then taking N loses them.
        let (ms, ws, ds) = match i {
            0 => ("running", "starting", "starting"),
            1 => ("planned", "queued", "queued"),
            2 => ("needs_approval", "ready_for_approval", "waiting"),
            3 => ("interrupted", "interrupted", "interrupted"),
            4 => ("running", "running", "running"),
            5 => ("running", "waiting", "waiting"),
            i => (
                ["completed", "cancelled", "failed"][i % 3],
                ["merged", "stopped", "completed", "failed"][i % 4],
                ["failed", "completed", "cancelled"][i % 3],
            ),
        };
        tx.execute("INSERT INTO missions(id,lead_assistant_id,title,summary,kind,status,created_at,updated_at)
            VALUES (?1,'lead','task',?2,'solo',?3,?4,?4)", params![m,long,ms,stamp]).unwrap();
        tx.execute("INSERT INTO worker_runs(id,mission_id,lead_assistant_id,template_id,role_name,title,engine,
            status,started_at,updated_at) VALUES (?1,?2,'lead','readonly','worker','task','standard',?3,?4,?5)",
            params![w,m,ws,format!("{:04}",256-i),stamp]).unwrap();
        tx.execute("INSERT INTO delegations(delegation_id,mission_id,target_assistant_id,status,title,summary,
            last_report,created_at,updated_at,execution_epoch,mandate_json) VALUES (?1,?2,'lead',?3,'task',?4,?4,?5,?5,'x','{}')",
            params![d,m,ds,long,stamp]).unwrap();
    }
    // Do not strand review/alert actions on an old, already-terminal row.
    tx.execute_batch("INSERT INTO approval_queue(id,mission_id,worker_id,lead_assistant_id,kind,title,summary,status,created_at)
        VALUES ('a','m010','w010','lead','decision','review','decision','needs_review','1');
        INSERT INTO proactive_alerts(id,kind,dedup_key,severity,title,summary,related_item_ids_json,status,created_at,cooldown_until)
        VALUES ('z','worker_stalled','dedup','high','alert','alert','[\"w011\"]','active','1','2');").unwrap();
    tx.commit().unwrap();
    let view = sb.coord.overview().await.unwrap();
    let totals = view.history_totals.as_ref().unwrap();
    assert_eq!(
        (totals.missions, totals.delegations, totals.workers),
        (256, 256, 256)
    );
    assert_eq!(view.pending_approvals.len(), 1);
    assert_eq!(view.active_alerts.len(), 1);
    for i in (0..6).chain(236..256) {
        assert!(view.missions.iter().any(|m| m.id == format!("m{i:03}")));
        assert!(view.workers.iter().any(|w| w.id == format!("w{i:03}")));
        assert!(view
            .delegations
            .iter()
            .any(|d| d.delegation_id == format!("d{i:03}")));
    }
    assert_eq!(view.workers.len(), 6 + 20 + 2);
    assert_eq!(view.delegations.len(), 6 + 20 + 1);
    assert_eq!(view.missions.len(), 6 + 20 + 2);
    assert!(
        view.workers.iter().any(|w| w.id == "w010") && view.workers.iter().any(|w| w.id == "w011")
    );
    assert!(!view.missions.iter().any(|m| m.id == "m235"));
    let report = view.delegations[0].last_report.as_deref().unwrap();
    assert!(report.starts_with("HEAD") && report.ends_with("TAIL") && report.len() <= 256);
    let wire = serde_json::to_vec(&view).unwrap();
    assert!(wire.len() < 96 * 1024, "overview is {} bytes", wire.len());
    eprintln!(
        "overview: 768 runs, {} bytes; old terminal summary {} bytes",
        wire.len(),
        long.len()
    );

    // Read the original data, including outside the window, for detail and redispatch.
    let detail = sb.coord.overview_for(Some("m090".into())).await.unwrap();
    assert_eq!(detail.missions.len(), 1);
    assert_eq!(detail.missions[0].summary, long);
    assert_eq!(
        detail.delegations[0].last_report.as_deref(),
        Some(long.as_str())
    );
    assert_eq!(detail.workers[0].id, "w090");
    assert_eq!(sb.store.list_missions(true).unwrap().len(), 256);
    assert_eq!(sb.store.list_delegations().unwrap().len(), 256);
    assert_eq!(totals.recent_terminal_window, Some(20));

    // Budget pressure shrinks only the optional history, never a blocked DAG,
    // review item or alert (including IDs nested in an action without item links).
    db.execute(
        "UPDATE missions SET title=?1 WHERE id >= 'm236'",
        ["x".repeat(8192)],
    )
    .unwrap();
    db.execute(
        "UPDATE proactive_alerts SET related_item_ids_json='[]', draft_action_json=?1",
        [r#"{"action":"resume_interrupted","workerIds":["w011"]}"#],
    )
    .unwrap();
    let pressured = sb.coord.overview().await.unwrap();
    let depth = pressured
        .history_totals
        .unwrap()
        .recent_terminal_window
        .unwrap();
    assert!((1..20).contains(&depth));
    assert_eq!(pressured.workers.len(), 6 + depth + 2);
    assert!(pressured.workers.iter().any(|w| w.id == "w011"));
    assert!(pressured.missions.iter().any(|m| m.id == "m011"));
    assert!(pressured.missions.iter().any(|m| m.id == "m255"));
    db.execute(
        "UPDATE missions SET title=?1 WHERE id='m003'",
        ["x".repeat(100 * 1024)],
    )
    .unwrap();
    // The alert's terminal worker still depends on other archived runs. Follow
    // their parents and the whole upstream mission chain, even with a legacy cycle.
    db.execute_batch(
        r#"UPDATE worker_runs SET depends_on_json='["w021"]' WHERE id='w011';
        UPDATE worker_runs SET depends_on_json='["w022"]' WHERE id='w021';
        UPDATE missions SET depends_on_json='["m023"]' WHERE id='m022';
        UPDATE missions SET depends_on_json='["m024"]' WHERE id='m023';
        UPDATE missions SET depends_on_json='["m023"]' WHERE id='m024';"#,
    )
    .unwrap();
    let mandatory = sb.coord.overview().await.unwrap();
    assert_eq!(
        mandatory.history_totals.unwrap().recent_terminal_window,
        Some(0)
    );
    assert_eq!(mandatory.missions.len(), 12);
    // The inbox may settle before its active notification is dismissed.
    // Keep its target/context, but don't advertise an already settled approval.
    db.execute_batch(r#"UPDATE approval_queue SET status='approved' WHERE id='a';
        UPDATE proactive_alerts SET draft_action_json='{"action":"open_unified_approval_inbox","approvalIds":["a"]}'
        WHERE id='z';"#).unwrap();
    let after_resolution = sb.coord.overview().await.unwrap();
    assert!(after_resolution.pending_approvals.is_empty());
    assert_eq!(after_resolution.active_alerts.len(), 1);
    assert!(after_resolution.workers.iter().any(|w| w.id == "w010"));
    assert!(after_resolution.missions.iter().any(|m| m.id == "m010"));
    for id in ["m021", "m022", "m023", "m024"] {
        assert!(mandatory.missions.iter().any(|m| m.id == id));
    }
    for id in ["w021", "w022"] {
        assert!(mandatory.workers.iter().any(|w| w.id == id));
    }
    assert!(mandatory
        .missions
        .iter()
        .any(|m| m.id == "m003" && m.title.len() == 100 * 1024));
}

#[tokio::test]
async fn rejects_invalid_write_workspaces_before_creating_ledger_rows() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    for path in [None, Some(sb.root.to_string_lossy().into_owned())] {
        assert!(sb
            .coord
            .dispatch_mission(DispatchMissionRequest {
                lead_assistant_id: "lead".into(),
                title: "Edit files".into(),
                workspace_path: path,
                template_ids: vec!["coder".into()],
                ..Default::default()
            })
            .unwrap_err()
            .to_string()
            .contains("Git"));
    }
    let overview = sb.coord.overview().await.unwrap();
    assert!(overview.missions.is_empty());
    assert!(overview.workers.is_empty());
}

#[tokio::test]
async fn failed_worker_settles_mission_and_blocks_queued_dependents() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let mission = sb
        .coord
        .dispatch_mission(DispatchMissionRequest {
            lead_assistant_id: "lead".into(),
            title: "Edit and verify files".into(),
            workspace_path: Some(init_git(&sb.root)),
            template_ids: vec!["coder".into(), "verifier".into()],
            ..Default::default()
        })
        .unwrap();
    let failed_id = &mission.workers[0].id;
    sb.start(failed_id);
    sb.coord
        .settle_worker_exit(
            failed_id,
            WorkerRunStatus::Failed,
            "Engine unavailable".into(),
        )
        .unwrap();
    sb.coord.runtime_finished(failed_id).unwrap();
    assert!(sb
        .coord
        .record_worker_handoff(
            WorkerHandoff {
                worker_id: failed_id.clone(),
                ..Default::default()
            },
            None
        )
        .await
        .is_err());
    let overview = sb.coord.overview().await.unwrap();
    assert_eq!(overview.missions[0].status, MissionStatus::Failed);
    assert_eq!(
        overview.pool_stats.active_write_workers + overview.pool_stats.active_readonly_workers,
        0
    );
    let failed = overview
        .workers
        .iter()
        .find(|w| &w.id == failed_id)
        .unwrap();
    assert_eq!(
        failed.handoff.as_ref().unwrap().summary,
        "Engine unavailable"
    );
    let blocked = overview
        .workers
        .iter()
        .find(|w| w.id == mission.workers[1].id)
        .unwrap();
    assert_eq!(blocked.status, WorkerRunStatus::Stopped);
}

#[tokio::test]
async fn successful_completion_creates_one_approval_and_replays_cannot_replace_it() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let mission = sb
        .coord
        .dispatch_mission(DispatchMissionRequest {
            lead_assistant_id: "lead".into(),
            title: "Inspect project".into(),
            template_ids: vec!["researcher".into()],
            ..Default::default()
        })
        .unwrap();
    sb.start(&mission.workers[0].id);
    let handoff = WorkerHandoff {
        worker_id: mission.workers[0].id.clone(),
        mission_id: "wrong-mission".into(),
        lead_assistant_id: "wrong-owner".into(),
        summary: "Inspection complete".into(),
        ..Default::default()
    };
    let approval = sb
        .coord
        .record_worker_handoff(handoff.clone(), None)
        .await
        .unwrap();
    assert_eq!(approval.kind, ApprovalKind::AcceptReadonly);
    assert_eq!(approval.lead_assistant_id, "lead");
    assert_eq!(approval.mission_id, mission.mission.id);
    assert!(sb
        .coord
        .record_worker_handoff(handoff.clone(), None)
        .await
        .is_err());
    assert_eq!(
        sb.store
            .list_approvals(Some(ApprovalStatus::Pending))
            .unwrap()
            .len(),
        1
    );
    let denied = sb
        .coord
        .resolve_approvals(&[approval.id.clone()], ApprovalDecision::Approve, None)
        .await
        .unwrap();
    assert_eq!(denied.failed_count, 1);
    assert_eq!(denied.results[0].status, ApprovalStatus::Pending);
    sb.coord.runtime_finished(&mission.workers[0].id).unwrap();
    let result = sb
        .coord
        .resolve_approvals(&[approval.id], ApprovalDecision::Approve, None)
        .await
        .unwrap();
    assert_eq!(result.approved_count, 1);
    let replay = WorkerHandoff {
        summary: "Overwrite".into(),
        ..handoff
    };
    assert!(sb.coord.record_worker_handoff(replay, None).await.is_err());
    let overview = sb.coord.overview().await.unwrap();
    assert_eq!(overview.missions[0].status, MissionStatus::Completed);
    assert_eq!(
        overview.workers[0].handoff.as_ref().unwrap().summary,
        "Inspection complete"
    );
}

#[test]
fn enforces_strict_l2_l1_l0_delegation_hierarchy() {
    assert!(validate_delegation_edge(AgentTier::Chief, AgentTier::Assistant).is_ok());
    assert!(validate_delegation_edge(AgentTier::Assistant, AgentTier::Worker).is_ok());
    assert!(validate_delegation_edge(AgentTier::Assistant, AgentTier::Assistant).is_err());
    assert!(validate_delegation_edge(AgentTier::Worker, AgentTier::Worker).is_err());
    assert!(validate_delegation_edge(AgentTier::Chief, AgentTier::Worker).is_err());
    assert!(validate_delegation_edge(AgentTier::Assistant, AgentTier::Chief).is_err());
}

#[test]
fn binds_worktree_claim_key_to_item_id_when_present() {
    assert_eq!(item_claim_key(Some("item-42"), "wrk-1"), "item:item-42");
    assert_eq!(item_claim_key(Some("  "), "wrk-1"), "worker:wrk-1");
    assert_eq!(item_claim_key(None, "wrk-1"), "worker:wrk-1");
}

#[tokio::test]
async fn enforces_global_write_concurrency_cap_and_fills_on_runtime_exit() {
    let mut sb = Sandbox::new(Arc::new(SelectiveConflictMerger {
        conflict_worker_id: Mutex::new(None),
    }));
    let workspace_path = init_git(&sb.root);
    sb.coord
        .update_chief_config(ChiefConfigPatch {
            max_concurrent_write_workers: Some(2),
            ..Default::default()
        })
        .unwrap();
    let started = Arc::new(Mutex::new(Vec::<WorkerRunRecord>::new()));
    let hook = Arc::clone(&started);
    sb.coord = sb.coord.with_worker_launch_hook(Arc::new(move |_, worker| {
        assert_eq!(worker.status, WorkerRunStatus::Starting);
        hook.lock().unwrap().push(worker);
    }));
    let dispatch = |lead: &str, template: &str| {
        sb.coord
            .dispatch_mission(DispatchMissionRequest {
                lead_assistant_id: lead.into(),
                title: format!("Mission for {lead}"),
                allowed_paths: vec![format!("src/{lead}")],
                template_ids: vec![template.into()],
                workspace_path: Some(workspace_path.clone()),
                ..Default::default()
            })
            .unwrap()
            .workers[0]
            .id
            .clone()
    };
    let first = dispatch("hakimi", "coder");
    let second = dispatch("xiaopai", "frontend");
    let third = dispatch("ashi", "coder");
    let readonly = dispatch("ashi", "researcher");
    let launched = || {
        started
            .lock()
            .unwrap()
            .iter()
            .map(|worker| worker.id.clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(
        launched(),
        vec![first.clone(), second.clone(), readonly.clone()]
    );
    assert_eq!(
        sb.store.get_worker(&third).unwrap().unwrap().status,
        WorkerRunStatus::Queued
    );
    for id in [&first, &second, &readonly] {
        assert!(sb.coord.begin_worker(id).unwrap());
    }
    assert!(!sb.coord.begin_worker(&first).unwrap());
    let approval = sb
        .coord
        .record_worker_handoff(
            WorkerHandoff {
                worker_id: first.clone(),
                ..Default::default()
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(approval.status, ApprovalStatus::Pending);
    assert_eq!(
        launched().len(),
        3,
        "handoff does not release the live write lease"
    );
    let first_worker = sb.store.get_worker(&first).unwrap().unwrap();
    let cancelled = sb.coord.cancel_mission(&first_worker.mission_id).unwrap();
    assert_eq!(cancelled, vec![first.clone()]);
    assert_eq!(
        sb.store.get_approval(&approval.id).unwrap().unwrap().status,
        ApprovalStatus::Superseded
    );
    assert_eq!(
        sb.store
            .get_mission(&first_worker.mission_id)
            .unwrap()
            .unwrap()
            .status,
        MissionStatus::Cancelled
    );
    assert_eq!(
        launched().len(),
        3,
        "cancellation cannot release a physical runtime lease"
    );
    sb.coord.runtime_finished(&first).unwrap();
    sb.coord.runtime_finished(&first).unwrap();
    assert_eq!(launched(), vec![first, second, readonly, third.clone()]);
    assert!(sb.coord.begin_worker(&third).unwrap());
}

#[test]
fn concurrent_claimers_cannot_overbook_write_slots() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let path = init_git(&sb.root);
    sb.coord
        .update_chief_config(ChiefConfigPatch {
            max_concurrent_write_workers: Some(1),
            ..Default::default()
        })
        .unwrap();
    for lead in ["first", "second"] {
        sb.coord
            .dispatch_mission(DispatchMissionRequest {
                lead_assistant_id: lead.into(),
                title: format!("Write for {lead}"),
                allowed_paths: vec![format!("src/{lead}")],
                template_ids: vec!["coder".into()],
                workspace_path: Some(path.clone()),
                ..Default::default()
            })
            .unwrap();
    }
    let barrier = std::sync::Barrier::new(2);
    let claim = || {
        barrier.wait();
        sb.coord.claim_runnable_workers().unwrap().len()
    };
    let (first, second) = std::thread::scope(|scope| {
        let first = scope.spawn(&claim);
        let second = claim();
        (first.join().unwrap(), second)
    });
    assert_eq!(first + second, 1);
    assert_eq!(sb.store.count_active_write_workers().unwrap(), 1);
}

#[tokio::test]
async fn squad_dag_unlocks_downstream_and_supports_dynamic_reinforcement() {
    let sb = Sandbox::new(Arc::new(SelectiveConflictMerger {
        conflict_worker_id: Mutex::new(None),
    }));
    let dispatched = sb
        .coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Assistant),
            lead_assistant_id: "hakimi".into(),
            title: "Refactor orchestration core".into(),
            kind: Some(MissionKind::Squad),
            template_ids: vec!["coder".into(), "verifier".into()],
            workspace_path: Some(init_git(&sb.root)),
            ..Default::default()
        })
        .expect("dispatch squad");
    assert!(!dispatched.mission.delegated_by_chief);
    assert_eq!(dispatched.workers.len(), 2);
    assert_eq!(dispatched.workers[0].status, WorkerRunStatus::Queued);
    assert_eq!(dispatched.workers[1].status, WorkerRunStatus::Queued);
    assert_eq!(
        dispatched.workers[1].depends_on,
        vec![dispatched.workers[0].id.clone()]
    );

    // Dynamically reinforce with an extra read-only researcher
    let extra = sb
        .coord
        .reinforce_squad(ReinforceSquadRequest {
            mission_id: dispatched.mission.id.clone(),
            template_id: "researcher".into(),
            title: Some("Audit diff boundaries".into()),
            done_means: None,
        })
        .expect("reinforce squad");
    assert_eq!(extra.layer, 1);
    assert_eq!(extra.status, WorkerRunStatus::Queued);

    // Pending review alone must not unblock downstream workers.
    let coder_id = dispatched.workers[0].id.clone();
    sb.start(&coder_id);
    let approval = sb
        .coord
        .record_worker_handoff(
            WorkerHandoff {
                worker_id: coder_id,
                summary: "Implemented schema v4 and passed unit tests".into(),
                files_changed: vec!["src/flint_super_agent.rs".into()],
                diff_stats: Some("+120 -8".into()),
                suggest_cross_assistant: Some("Ask xiaopai to update docs".into()),
                ..Default::default()
            },
            None,
        )
        .await
        .expect("handoff");
    assert_eq!(approval.kind, ApprovalKind::MergeWorktree);
    assert_eq!(approval.status, ApprovalStatus::Pending);
    assert!(sb.coord.claim_runnable_workers().unwrap().is_empty());
    sb.coord
        .runtime_finished(&dispatched.workers[0].id)
        .unwrap();
    assert!(sb.coord.claim_runnable_workers().unwrap().is_empty());
    let batch = sb
        .coord
        .resolve_approvals(&[approval.id], ApprovalDecision::Approve, None)
        .await
        .unwrap();
    assert_eq!(batch.approved_count, 1);
    let claimed = sb.coord.claim_runnable_workers().unwrap();
    assert_eq!(claimed.len(), 2);
    assert!(claimed.iter().any(|(worker, _)| worker.id == extra.id));

    let workers_after = sb
        .store
        .list_workers_for_mission(&dispatched.mission.id)
        .expect("list workers");
    let verifier = workers_after
        .iter()
        .find(|w| w.id == dispatched.workers[1].id)
        .expect("verifier");
    assert_eq!(verifier.status, WorkerRunStatus::Starting);

    // Cross-assistant suggestion became a Chief proactive alert
    let alerts = sb.store.list_alerts(None).expect("list alerts");
    assert!(alerts
        .iter()
        .any(|a| a.kind == ProactiveAlertKind::CrossDomainSuggestion));
}

#[tokio::test]
async fn serial_merge_queue_bounces_conflict_without_blocking_batch() {
    let merger = Arc::new(SelectiveConflictMerger {
        conflict_worker_id: Mutex::new(None),
    });
    let sb = Sandbox::new(merger.clone());
    let repo_dir = sb.root.join("repo");
    std::fs::create_dir_all(&repo_dir).unwrap();
    let workspace_path = init_git(&repo_dir);
    for args in [
        &["config", "user.email", "test@example.com"][..],
        &["config", "user.name", "Test"][..],
        &["commit", "--allow-empty", "-m", "init"][..],
    ] {
        let out = flint_host_paths::create_command("git")
            .args(args)
            .current_dir(&repo_dir)
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }
    let m1 = sb
        .coord
        .dispatch_mission(DispatchMissionRequest {
            lead_assistant_id: "hakimi".into(),
            title: "Change shared config A".into(),
            allowed_paths: vec!["src/shared/config.rs".into()],
            item_id: Some("item-1".into()),
            template_ids: vec!["coder".into(), "verifier".into()],
            workspace_path: Some(workspace_path.clone()),
            ..Default::default()
        })
        .expect("m1");
    let m2 = sb
        .coord
        .dispatch_mission(DispatchMissionRequest {
            lead_assistant_id: "xiaopai".into(),
            title: "Update docs theme".into(),
            allowed_paths: vec!["docs/theme".into()],
            item_id: Some("item-2".into()),
            template_ids: vec!["frontend".into()],
            workspace_path: Some(workspace_path.clone()),
            ..Default::default()
        })
        .expect("m2");

    let first_id = &m1.workers[0].id;
    let verifier_id = &m1.workers[1].id;
    let second_id = &m2.workers[0].id;
    *merger.conflict_worker_id.lock().unwrap() = Some(first_id.clone());
    let claimed = sb.coord.claim_runnable_workers().unwrap();
    assert_eq!(claimed.len(), 2);
    assert!(sb.coord.begin_worker(first_id).unwrap());
    assert!(sb.coord.begin_worker(second_id).unwrap());
    sb.store
        .attach_worker_worktree(first_id, "wt-first", &workspace_path, Some("feat/first"))
        .unwrap();
    sb.store
        .attach_worker_worktree(second_id, "wt-second", &workspace_path, Some("feat/second"))
        .unwrap();
    sb.coord
        .record_worker_baseline_snapshot(first_id, std::path::Path::new(&workspace_path))
        .unwrap();
    sb.coord
        .record_worker_baseline_snapshot(second_id, std::path::Path::new(&workspace_path))
        .unwrap();
    let a1 = sb.handoff_and_exit(first_id).await;
    let a2 = sb.handoff_and_exit(second_id).await;
    let batch = sb
        .coord
        .resolve_approvals(&[a1, a2], ApprovalDecision::Approve, None)
        .await
        .expect("batch resolve");

    assert_eq!(batch.conflict_count, 1);
    assert_eq!(batch.approved_count, 1);
    assert_eq!(batch.results[0].status, ApprovalStatus::ConflictReturned);
    let retry_id = batch.results[0].rebase_worker_id.as_deref().unwrap();
    assert_eq!(batch.results[1].status, ApprovalStatus::Approved);

    let mission_status = |id: &str| sb.store.get_mission(id).unwrap().unwrap().status;
    assert_eq!(mission_status(&m2.mission.id), MissionStatus::Completed);
    assert_eq!(mission_status(&m1.mission.id), MissionStatus::Running);
    let worker = |id: &str| sb.store.get_worker(id).unwrap().unwrap();
    assert_ne!(retry_id, first_id.as_str());
    assert_eq!(worker(first_id).superseded_by.as_deref(), Some(retry_id));
    assert_eq!(worker(retry_id).retry_round, 1);
    assert_eq!(worker(verifier_id).depends_on, vec![retry_id.to_owned()]);
    sb.start(retry_id);
    sb.coord
        .record_worker_baseline_snapshot(retry_id, std::path::Path::new(&workspace_path))
        .unwrap();
    let retry_approval = sb.handoff_and_exit(retry_id).await;
    assert!(sb.coord.claim_runnable_workers().unwrap().is_empty());
    let merged = sb
        .coord
        .resolve_approvals(&[retry_approval], ApprovalDecision::Approve, None)
        .await
        .unwrap();
    assert_eq!(merged.approved_count, 1);
    sb.start(verifier_id);
    sb.coord
        .record_worker_baseline_snapshot(verifier_id, std::path::Path::new(&workspace_path))
        .unwrap();
    let verified = sb.handoff_and_exit(verifier_id).await;
    let accepted = sb
        .coord
        .resolve_approvals(&[verified], ApprovalDecision::Approve, None)
        .await
        .unwrap();
    assert_eq!(accepted.approved_count, 1);
    assert_eq!(mission_status(&m1.mission.id), MissionStatus::Completed);
}

#[tokio::test]
async fn overlapping_approval_resolution_only_applies_once() {
    #[derive(Default)]
    struct BlockingMerger {
        entered: tokio::sync::Notify,
        proceed: tokio::sync::Notify,
        calls: std::sync::atomic::AtomicUsize,
    }

    #[async_trait]
    impl MergeExecutor for BlockingMerger {
        async fn capture_review(&self, _req: &MergeRequest) -> anyhow::Result<MergeReview> {
            Ok(test_review())
        }

        async fn release_merged_claim(&self, _req: &MergeRequest) -> anyhow::Result<()> {
            Ok(())
        }

        async fn execute_merge(&self, _req: &MergeRequest) -> MergeOutcome {
            use std::sync::atomic::Ordering::SeqCst;
            assert_eq!(self.calls.fetch_add(1, SeqCst), 0);
            self.entered.notify_one();
            self.proceed.notified().await;
            MergeOutcome::Merged {
                note: "merged".into(),
                git_result: Some("merge result".into()),
            }
        }
    }

    let merger = Arc::new(BlockingMerger::default());
    let sb = Sandbox::new(merger.clone());
    let dispatched = sb
        .coord
        .dispatch_mission(DispatchMissionRequest {
            lead_assistant_id: "lead".into(),
            title: "Edit once".into(),
            template_ids: vec!["coder".into()],
            workspace_path: Some(init_git(&sb.root)),
            ..Default::default()
        })
        .unwrap();
    let worker_id = &dispatched.workers[0].id;
    sb.start(worker_id);
    let ids = [sb.handoff_and_exit(worker_id).await];
    let competing_coord =
        SuperAgentCoordinator::new(sb.store.clone(), sb.memory.clone(), merger.clone());
    let winner = sb
        .coord
        .resolve_approvals(&ids, ApprovalDecision::Approve, None);
    let competing = async {
        merger.entered.notified().await;
        assert!(competing_coord.reconcile_on_startup().unwrap().is_empty());
        let lost = competing_coord
            .resolve_approvals(&ids, ApprovalDecision::Approve, None)
            .await
            .unwrap();
        assert_eq!(lost.failed_count, 1);
        assert_eq!(lost.approved_count, 0);
        assert_eq!(lost.results[0].status, ApprovalStatus::Applying);
        merger.proceed.notify_one();
    };
    let (won, ()) = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        tokio::join!(winner, competing)
    })
    .await
    .expect("approval overlap did not finish");
    assert_eq!(won.unwrap().approved_count, 1);
    assert_eq!(
        sb.store.get_approval(&ids[0]).unwrap().unwrap().status,
        ApprovalStatus::Approved
    );
}

#[test]
fn reactivated_alert_returns_the_persisted_id() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let first = ProactiveAlert {
        id: "existing-alert".into(),
        kind: ProactiveAlertKind::CrossDomainSuggestion,
        dedup_key: "stable-key".into(),
        severity: "info".into(),
        title: "Original".into(),
        summary: "Original summary".into(),
        related_assistant_ids: Vec::new(),
        related_item_ids: Vec::new(),
        requires_user_approval: true,
        draft_action: None,
        status: ProactiveAlertStatus::Dismissed,
        created_at: "2026-01-01T00:00:00.000Z".into(),
        cooldown_until: "2026-01-01T01:00:00.000Z".into(),
    };
    sb.store.upsert_proactive_alert(&first).unwrap().unwrap();
    let replacement = ProactiveAlert {
        id: "new-candidate-id".into(),
        summary: "Updated summary".into(),
        status: ProactiveAlertStatus::Active,
        created_at: "2026-01-02T00:00:00.000Z".into(),
        cooldown_until: "2026-01-02T01:00:00.000Z".into(),
        ..first.clone()
    };
    let surfaced = sb
        .store
        .upsert_proactive_alert(&replacement)
        .unwrap()
        .unwrap();
    assert_eq!(surfaced.id, first.id);
    assert_eq!(surfaced.summary, replacement.summary);
    let active = sb
        .store
        .list_alerts(Some(ProactiveAlertStatus::Active))
        .unwrap();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0].id, surfaced.id);
}

#[tokio::test]
async fn startup_reconciliation_distinguishes_epochs_and_marks_applying_for_review() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let dispatched = sb
        .coord
        .dispatch_mission(DispatchMissionRequest {
            lead_assistant_id: "hakimi".into(),
            title: "Research migration v4".into(),
            item_id: Some("item-99".into()),
            template_ids: vec!["researcher".into()],
            ..Default::default()
        })
        .expect("dispatch");
    let worker_id = dispatched.workers[0].id.clone();

    let old = sb.store.claim_runnable_workers("old-host").unwrap();
    assert_eq!(old.len(), 1);
    assert_eq!(old[0].0.id, worker_id);
    assert!(sb.store.begin_worker(&worker_id, "old-host").unwrap());
    let dispatch_current = |title: &str| {
        sb.coord
            .dispatch_mission(DispatchMissionRequest {
                lead_assistant_id: "hakimi".into(),
                title: title.into(),
                template_ids: vec!["researcher".into()],
                ..Default::default()
            })
            .unwrap()
            .workers[0]
            .id
            .clone()
    };
    let applying_id = dispatch_current("Unfinished approval");
    sb.start(&applying_id);
    let approval_id = sb.handoff_and_exit(&applying_id).await;
    assert!(sb.store.claim_approval(&approval_id, "old-host").unwrap());
    let current_id = dispatch_current("Live worker");
    sb.start(&current_id);

    let interrupted = sb.coord.reconcile_on_startup().expect("reconcile");
    assert_eq!(interrupted.len(), 1);
    assert_eq!(interrupted[0].id, worker_id);
    assert_eq!(interrupted[0].status, WorkerRunStatus::Interrupted);
    assert!(interrupted[0].claim_key.is_none());
    assert_eq!(
        sb.store.get_worker(&current_id).unwrap().unwrap().status,
        WorkerRunStatus::Running
    );
    assert_eq!(
        sb.store.get_approval(&approval_id).unwrap().unwrap().status,
        ApprovalStatus::NeedsReview
    );
    assert!(!sb.store.claim_approval(&approval_id, "old-host").unwrap());
    assert!(sb.coord.reconcile_on_startup().unwrap().is_empty());

    let alerts = sb.store.list_alerts(None).expect("alerts");
    assert!(alerts
        .iter()
        .any(|a| a.kind == ProactiveAlertKind::InterruptedRecovery && a.requires_user_approval));

    // Resume on an alternate engine (e.g. after quota exhaustion on acp:agy)
    let resumed = sb
        .coord
        .resume_interrupted_worker(ResumeWorkerRequest {
            worker_id: worker_id.clone(),
            override_engine: Some("acp:codex".into()),
        })
        .expect("resume");
    assert_ne!(resumed.id, worker_id);
    assert_eq!(resumed.status, WorkerRunStatus::Queued);
    assert_eq!(
        sb.store
            .get_worker(&worker_id)
            .unwrap()
            .unwrap()
            .superseded_by
            .as_deref(),
        Some(resumed.id.as_str())
    );
    assert_eq!(resumed.engine, "acp:codex");
    assert!(resumed.claim_key.is_none());
    sb.start(&resumed.id);
}

fn scoped_writer(
    sb: &Sandbox,
    workspace: &str,
    lead: &str,
    allowed: &[&str],
    forbidden: &[&str],
) -> WorkerRunRecord {
    sb.coord
        .dispatch_mission(DispatchMissionRequest {
            lead_assistant_id: lead.into(),
            title: format!("Write for {lead}"),
            template_ids: vec!["coder".into()],
            workspace_path: Some(workspace.into()),
            allowed_paths: allowed.iter().map(|p| (*p).to_owned()).collect(),
            forbidden_paths: forbidden.iter().map(|p| (*p).to_owned()).collect(),
            ..Default::default()
        })
        .unwrap()
        .workers
        .remove(0)
}

#[test]
fn proactive_patrol_detects_cross_assistant_overlap_and_deduplicates_alerts() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let main = init_git(&sb.root);
    let other_repo = TempDir::new().unwrap();
    let other = scoped_writer(
        &sb,
        &init_git(other_repo.path()),
        "other",
        &["src/auth"],
        &[],
    );
    let parent = scoped_writer(&sb, &main, "hakimi", &["src/./auth/**"], &[]);
    assert!(sb.coord.run_chief_patrol().unwrap().is_empty());

    // An unborn linked checkout: use the worktree gitfile layout so this
    // fixture needs neither a commit nor a Git version with worktree --orphan.
    let linked = sb.root.join("linked");
    let admin = sb.root.join(".git/worktrees/linked");
    std::fs::create_dir(&linked).unwrap();
    std::fs::create_dir_all(&admin).unwrap();
    std::fs::write(linked.join(".git"), "gitdir: ../.git/worktrees/linked\n").unwrap();
    std::fs::write(admin.join("commondir"), "../..\n").unwrap();
    std::fs::write(admin.join("HEAD"), "ref: refs/heads/linked\n").unwrap();
    std::fs::write(admin.join("gitdir"), linked.join(".git").to_str().unwrap()).unwrap();
    let child = scoped_writer(
        &sb,
        linked.to_str().unwrap(),
        "xiaopai",
        &[r"src\auth\types.rs"],
        &[],
    );

    let alerts = sb.coord.run_chief_patrol().unwrap();
    assert_eq!(alerts.len(), 1);
    let alert = &alerts[0];
    assert_eq!(alert.kind, ProactiveAlertKind::CrossAssistantConflict);
    assert_eq!(alert.related_assistant_ids, ["hakimi", "xiaopai"]);
    assert_eq!(
        alert.draft_action.as_ref().unwrap()["path"],
        "src/auth/types.rs"
    );
    assert!(alert.summary.contains(&parent.id) && alert.summary.contains(&child.id));

    let claimed = sb.coord.claim_runnable_workers().unwrap();
    assert_eq!(claimed.len(), 2);
    assert!(claimed.iter().any(|(w, _)| w.id == other.id));
    assert!(sb.coord.run_chief_patrol().unwrap().is_empty());
    let threads = sb.store.list_active_threads(false).unwrap();
    assert_eq!(threads.len(), 1);
    assert_eq!(threads[0].conflict_note.as_ref(), Some(&alert.summary));

    sb.coord.cancel_mission(&parent.mission_id).unwrap();
    sb.coord.run_chief_patrol_with_cleanup().unwrap();
    assert!(sb
        .store
        .list_alerts(Some(ProactiveAlertStatus::Active))
        .unwrap()
        .is_empty());
    assert!(sb.store.list_active_threads(false).unwrap().is_empty());
}

#[test]
fn same_lead_unrestricted_writers_contend_but_readers_and_ordered_steps_do_not() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let workspace = init_git(&sb.root);
    let squad = sb
        .coord
        .dispatch_mission(DispatchMissionRequest {
            lead_assistant_id: "lead".into(),
            title: "Parallel implementation then verification".into(),
            workspace_path: Some(workspace.clone()),
            template_ids: vec!["coder".into(), "frontend".into(), "verifier".into()],
            ..Default::default()
        })
        .unwrap();
    let downstream = sb
        .coord
        .dispatch_mission(DispatchMissionRequest {
            lead_assistant_id: "downstream".into(),
            title: "Write only after squad completes".into(),
            workspace_path: Some(workspace.clone()),
            template_ids: vec!["coder".into()],
            depends_on_mission_ids: vec![squad.mission.id.clone()],
            ..Default::default()
        })
        .unwrap();
    let reader = sb
        .coord
        .dispatch_mission(DispatchMissionRequest {
            lead_assistant_id: "reader".into(),
            title: "Read the same repository".into(),
            workspace_path: Some(workspace),
            template_ids: vec!["researcher".into()],
            ..Default::default()
        })
        .unwrap();

    let alerts = sb.coord.run_chief_patrol().unwrap();
    assert_eq!(alerts.len(), 1);
    let alert = &alerts[0];
    assert_eq!(alert.related_assistant_ids, ["lead"]);
    let action = alert.draft_action.as_ref().unwrap();
    assert_eq!(action["path"], ".");
    let mut contenders = [&squad.workers[0].id, &squad.workers[1].id];
    contenders.sort();
    assert_eq!(action["workerIds"], serde_json::json!(contenders));
    let claimed = sb.coord.claim_runnable_workers().unwrap();
    assert_eq!(claimed.len(), 2);
    assert!(claimed.iter().any(|(w, _)| w.id == reader.workers[0].id));
    assert!(claimed.iter().any(|(w, _)| contenders.contains(&&w.id)));
    for w in [&squad.workers[2], &downstream.workers[0]] {
        assert_eq!(
            sb.store.get_worker(&w.id).unwrap().unwrap().status,
            WorkerRunStatus::Queued
        );
    }
}

#[test]
fn forbidden_paths_take_precedence_and_allow_four_disjoint_writers() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let workspace = init_git(&sb.root);
    // An explicit child allow cannot override the forbidden subtree. The
    // unrestricted last worker can write only outside the first three scopes.
    for (lead, allowed, forbidden) in [
        (
            "code",
            &["src/**", "src/private/file"][..],
            &["src/private"][..],
        ),
        ("private", &["src/private"][..], &[][..]),
        ("sibling", &["src-extra"][..], &[][..]),
        ("rest", &[][..], &["src", "src-extra"][..]),
    ] {
        scoped_writer(&sb, &workspace, lead, allowed, forbidden);
    }
    assert!(sb.coord.run_chief_patrol().unwrap().is_empty());
    assert_eq!(sb.coord.claim_runnable_workers().unwrap().len(), 4);
    assert_eq!(sb.store.count_active_write_workers().unwrap(), 4);
}

#[test]
fn invalid_write_mandates_do_not_broaden_permissions_or_block_healthy_repos() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let workspace = init_git(&sb.root);
    let err = sb.coord.dispatch_mission(DispatchMissionRequest {
        lead_assistant_id: "lead".into(), title: "Outside root".into(),
        workspace_path: Some(workspace.clone()), template_ids: vec!["coder".into()],
        allowed_paths: vec!["../outside".into()], ..Default::default()
    }).unwrap_err();
    assert!(err.to_string().contains("escapes"));
    assert!(sb.store.list_missions(true).unwrap().is_empty());

    let bad = scoped_writer(&sb, &workspace, "bad", &["src/bad"], &[]);
    let good = scoped_writer(&sb, &workspace, "good", &["src/good"], &[]);
    let db = rusqlite::Connection::open(sb.store.path()).unwrap();
    db.execute("UPDATE worker_runs SET mandate_json = '[]' WHERE id = ?1", [&bad.id]).unwrap();
    let claimed = sb.coord.claim_runnable_workers().unwrap();
    assert_eq!(claimed.len(), 1);
    assert_eq!(claimed[0].0.id, good.id);

    // An invalid *live* reservation is conservative for its repository, not
    // a reason to give a conflicting writer permission or stop unrelated work.
    db.execute("UPDATE worker_runs SET mandate_json = 'broken' WHERE id = ?1", [&good.id]).unwrap();
    let pending = scoped_writer(&sb, &workspace, "next", &["other"], &[]);
    let other_dir = TempDir::new().unwrap();
    let other = scoped_writer(&sb, &init_git(other_dir.path()), "other", &["other"], &[]);
    let claimed = sb.coord.claim_runnable_workers().unwrap();
    assert_eq!(claimed.len(), 1);
    assert_eq!(claimed[0].0.id, other.id);
    assert_eq!(sb.store.get_worker(&pending.id).unwrap().unwrap().status, WorkerRunStatus::Queued);
}

#[test]
fn racing_claimers_serialize_overlapping_scopes_even_with_spare_slots() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let workspace = init_git(&sb.root);
    let parent = scoped_writer(&sb, &workspace, "a", &["src"], &[]);
    let child = scoped_writer(&sb, &workspace, "b", &["src/file"], &[]);
    let peer = SuperAgentCoordinator::new(
        SuperAgentStore::at(sb.store.path()),
        sb.memory.clone(),
        Arc::new(LedgerOnlyMergeExecutor),
    );
    assert!(
        sb.store
            .get_chief_config()
            .unwrap()
            .max_concurrent_write_workers
            >= 2
    );
    let barrier = std::sync::Barrier::new(2);
    let claim = |coord: &SuperAgentCoordinator| {
        barrier.wait();
        coord.claim_runnable_workers().unwrap()
    };
    let mut claimed = std::thread::scope(|scope| {
        let first = scope.spawn(|| claim(&sb.coord));
        let mut both = claim(&peer);
        both.extend(first.join().unwrap());
        both
    });
    assert_eq!(claimed.len(), 1);
    let (winner, _) = claimed.pop().unwrap();
    let loser = if winner.id == parent.id {
        child
    } else {
        parent
    };
    assert_eq!(
        sb.store.get_worker(&loser.id).unwrap().unwrap().status,
        WorkerRunStatus::Queued
    );
    assert!(sb.coord.begin_worker(&winner.id).unwrap());
    sb.coord.cancel_mission(&winner.mission_id).unwrap();
    assert!(
        peer.claim_runnable_workers().unwrap().is_empty(),
        "runtime still owns the scope"
    );
    let alerts = peer.run_chief_patrol().unwrap();
    assert!(alerts.iter().any(|a| a.kind == ProactiveAlertKind::CrossAssistantConflict
        && a.summary.contains(&winner.id) && a.summary.contains(&loser.id)));
    sb.coord.runtime_finished(&winner.id).unwrap();
    let next = peer.claim_runnable_workers().unwrap();
    assert_eq!(next.len(), 1);
    assert_eq!(next[0].0.id, loser.id);
}

#[test]
fn delegation_heartbeat_distinguishes_activity_from_a_genuine_stall() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));
    let start = |sid: &str| {
        let d = coord
            .dispatch_mission(DispatchMissionRequest {
                caller_tier: Some(AgentTier::Chief),
                lead_assistant_id: "lead".into(),
                title: sid.into(),
                reasoning_effort: Some("MAX".into()),
                service_tier: Some("flex".into()),
                fast_mode: Some(false),
                preset_id: Some("code".into()),
                ..Default::default()
            })
            .unwrap()
            .delegation
            .unwrap();
        assert!(sb
            .store
            .bind_delegation(
                &d.delegation_id,
                DelegationBinding {
                    target_workspace_id: "workspace",
                    project_workspace_id: None,
                    session_id: sid,
                    turn_id: "bound",
                    engine: "Standard",
                    reused_session: true,
                }
            )
            .unwrap());
        assert!(coord
            .transition_delegation(&d.delegation_id, DelegationStatus::Running, None)
            .unwrap());
        d.delegation_id
    };
    let active = start("active");
    let idle = start("idle");
    let db = rusqlite::Connection::open(sb.store.path()).unwrap();
    db.execute(
        "UPDATE delegations SET updated_at = '2000-01-01T00:00:00.000Z'",
        [],
    )
    .unwrap();
    let stale_snapshot = sb.store.get_delegation(&active).unwrap().unwrap();
    let progress = crate::DelegationProgress {
        round_index: Some(124),
        input_tokens: Some(800),
        cached_tokens: Some(600),
        last_tool_name: Some("Grep".into()),
        phase: Some(crate::DelegationPhase::Tool),
        ..Default::default()
    };
    let beat = |id: &str, sid: &str, turn: &str| {
        sb.store
            .record_delegation_activity(id, sid, turn, &progress)
            .unwrap()
            .is_some()
    };
    assert!(beat(&active, "active", "bound"));
    assert!(!beat(&idle, "active", "bound"));
    assert!(!beat(&idle, "idle", "previous"));
    let alerts = coord.run_chief_patrol().unwrap();
    assert_eq!(alerts.len(), 1);
    assert_eq!(alerts[0].kind, ProactiveAlertKind::StalledWorker);
    assert_eq!(alerts[0].dedup_key, format!("stalled_delegation:{idle}"));
    // A scan started before the active heartbeat cannot surface a late warning.
    let mut raced_alert = alerts[0].clone();
    raced_alert.dedup_key = format!("stalled_delegation:{active}");
    assert!(sb
        .store
        .upsert_alert_if_current(
            &raced_alert,
            Some(StallSnapshot::Delegation(&stale_snapshot))
        )
        .unwrap()
        .is_none());

    assert!(beat(&idle, "idle", "bound"));
    assert!(sb
        .store
        .list_alerts(Some(ProactiveAlertStatus::Active))
        .unwrap()
        .is_empty());
    assert!(coord.run_chief_patrol().unwrap().is_empty());
    let row = sb.store.get_delegation(&active).unwrap().unwrap();
    assert_eq!(row.progress.as_ref(), Some(&progress));
    let wire = serde_json::to_value(row).unwrap();
    assert_eq!(wire["reasoningEffort"], "max");
    assert_eq!(wire["serviceTier"], "flex");
    assert_eq!(wire["fastMode"], false);
    assert_eq!(wire["presetId"], "code");
    assert_eq!(wire["progress"]["roundIndex"], 124);
    assert_eq!(wire["progress"]["cachedTokens"], 600);
    assert_eq!(wire["progress"]["lastToolName"], "Grep");
    assert_eq!(
        serde_json::from_value::<DelegationRecord>(wire)
            .unwrap()
            .progress,
        Some(progress.clone())
    );

    assert!(coord
        .transition_delegation(&active, DelegationStatus::Completed, Some("finished"))
        .unwrap());
    assert!(!beat(&active, "active", "bound"));
    assert_eq!(
        sb.store
            .get_delegation(&active)
            .unwrap()
            .unwrap()
            .last_report
            .as_deref(),
        Some("finished")
    );
}

#[test]
fn queued_execution_edits_are_guarded_and_reach_the_claimed_mandate() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let received = Arc::new(Mutex::new(Vec::new()));
    let capture = Arc::clone(&received);
    let coord =
        sb.coord
            .clone()
            .with_delegation_launch_hook(Arc::new(move |record, _, mandate| {
                capture.lock().unwrap().push((record, mandate));
            }));
    let upstream = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "a".into(),
            title: "Prepare".into(),
            ..Default::default()
        })
        .unwrap()
        .delegation
        .unwrap();
    let queued = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "b".into(),
            title: "Review".into(),
            depends_on_mission_ids: vec![upstream.mission_id.clone()],
            template_ids: vec!["researcher".into()],
            allowed_paths: vec!["src".into()],
            done_means: Some("Verify".into()),
            preset_id: Some("initial".into()),
            ..Default::default()
        })
        .unwrap()
        .delegation
        .unwrap();
    assert_eq!(queued.status, DelegationStatus::Queued);
    let db = rusqlite::Connection::open(sb.store.path()).unwrap();
    db.execute(
        "UPDATE delegations SET mandate_json = json_set(mandate_json, '$.futureField', 42)
                WHERE delegation_id = ?1",
        [&queued.delegation_id],
    )
    .unwrap();
    let req = crate::UpdateQueuedExecutionRequest {
        delegation_id: queued.delegation_id.clone(),
        expected: queued.execution.clone(),
        execution: crate::DelegationExecutionOptions {
            reasoning_effort: Some("MAX".into()),
            service_tier: Some("fast".into()),
            fast_mode: Some(false),
            preset_id: None,
        },
    };
    assert!(sb.store.update_queued_execution(&req).unwrap());
    assert!(!sb.store.update_queued_execution(&req).unwrap()); // stale editor
    let preserved: i64 = db
        .query_row(
            "SELECT json_extract(mandate_json, '$.futureField')
        FROM delegations WHERE delegation_id = ?1",
            [&queued.delegation_id],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(preserved, 42);

    assert!(sb
        .store
        .bind_delegation(
            &upstream.delegation_id,
            DelegationBinding {
                session_id: "s",
                turn_id: "t",
                target_workspace_id: "ws",
                project_workspace_id: None,
                engine: "Standard",
                reused_session: false,
            }
        )
        .unwrap());
    coord
        .transition_delegation(&upstream.delegation_id, DelegationStatus::Completed, None)
        .unwrap();
    let (claimed, mandate) = received.lock().unwrap().pop().unwrap();
    assert_eq!(claimed.delegation_id, queued.delegation_id);
    assert_eq!(claimed.status, DelegationStatus::Starting);
    assert_eq!(claimed.execution, (&mandate).into());
    assert_eq!(claimed.execution.reasoning_effort.as_deref(), Some("max"));
    assert_eq!(claimed.execution.service_tier.as_deref(), Some("priority"));
    assert_eq!(claimed.execution.fast_mode, Some(false));
    assert!(claimed.execution.preset_id.is_none());
    assert!(mandate.readonly);
    assert_eq!(mandate.allowed_paths, ["src"]);
    assert_eq!(mandate.done_means, "Verify");
    assert!(!sb
        .store
        .update_queued_execution(&crate::UpdateQueuedExecutionRequest {
            expected: claimed.execution,
            ..req
        })
        .unwrap());
}

#[test]
fn editable_drafts_preserve_inherited_speed_controls_until_dispatch() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));
    let draft = coord
        .upsert_workflow_draft(UpsertWorkflowDraftRequest {
            title: "Independent overrides".into(),
            steps: vec![
                WorkflowDraftStep {
                    id: "s1".into(),
                    lead_assistant_id: "a".into(),
                    title: "First".into(),
                    service_tier: Some("fast".into()),
                    ..Default::default()
                },
                WorkflowDraftStep {
                    id: "s2".into(),
                    lead_assistant_id: "b".into(),
                    title: "Second".into(),
                    fast_mode: Some(true),
                    depends_on_step_ids: vec!["s1".into()],
                    ..Default::default()
                },
            ],
            ..Default::default()
        })
        .unwrap();
    assert_eq!(draft.steps[0].service_tier.as_deref(), Some("priority"));
    assert_eq!(draft.steps[0].fast_mode, None);
    assert_eq!(draft.steps[1].service_tier, None);
    coord.launch_workflow_draft(&draft.id).unwrap();
    for d in sb.store.list_delegations().unwrap() {
        assert_eq!(d.execution.service_tier.as_deref(), Some("priority"));
        assert_eq!(d.execution.fast_mode, Some(true));
    }
}

#[test]
fn chief_delivery_elects_one_winner_and_isolates_origins_and_cancelled_work() {
    use crate::ChiefDeliveryTarget;
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb.coord.clone().with_delegation_launch_hook(Arc::new(|_, _, _| {}));
    let start = |title: &str, workflow: Option<&str>, sid: Option<&str>| {
        let d = coord.dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            chief_delivery: sid.map(|sid| ChiefDeliveryTarget {
                session_id: sid.into(), workspace_id: "chief".into(),
            }),
            title: title.into(), lead_assistant_id: "lead".into(),
            workflow_id: workflow.map(str::to_owned), ..Default::default()
        }).unwrap().delegation.unwrap();
        sb.store.bind_delegation(&d.delegation_id, DelegationBinding {
            target_workspace_id: "child", project_workspace_id: None, session_id: title,
            turn_id: "turn", engine: "standard", reused_session: false,
        }).unwrap();
        d.delegation_id
    };
    let settle = |id: &str, status| {
        assert!(sb.store.transition_delegation(id, status, Some("report")).unwrap());
        assert!(!sb.store.transition_delegation(id, status, Some("duplicate")).unwrap());
    };
    let claim = |id: &str| sb.store.claim_chief_delivery(id).unwrap();
    let a = start("a", Some("group"), Some("one"));
    let b = start("b", Some("group"), Some("one"));
    let other = start("other", Some("group"), Some("two"));
    settle(&a, DelegationStatus::Completed);
    assert!(claim(&a).is_none());
    settle(&b, DelegationStatus::Completed);
    let (left, right) = std::thread::scope(|scope| {
        let l = scope.spawn(|| claim(&a));
        let r = scope.spawn(|| claim(&b));
        (l.join().unwrap(), r.join().unwrap())
    });
    assert_ne!(left.is_some(), right.is_some());
    let winner = if left.is_some() { &a } else { &b };
    let target = left.or(right).unwrap();
    assert_eq!(target.session_id, "one");
    let steps = sb.store.chief_delivery_group(winner, &target).unwrap();
    assert_eq!(steps.iter().map(|d| d.title.as_str()).collect::<Vec<_>>(), ["a", "b"]);
    assert!(claim(&a).is_none() && claim(&b).is_none());
    settle(&other, DelegationStatus::Completed);
    let second = claim(&other).unwrap();
    assert_eq!(second.session_id, "two");
    assert!(sb.store.chief_delivery_group(winner, &second).unwrap().is_empty());
    let fail = start("fail", Some("race"), Some("one"));
    let late = start("late", Some("race"), Some("one"));
    settle(&fail, DelegationStatus::Failed);
    assert!(claim(&fail).is_some());
    settle(&late, DelegationStatus::Failed);
    assert!(claim(&late).is_none());
    let cancelled = start("cancel", None, Some("one"));
    settle(&cancelled, DelegationStatus::Cancelled);
    assert!(claim(&cancelled).is_none());
    let legacy = start("legacy", None, None);
    settle(&legacy, DelegationStatus::Completed);
    assert!(claim(&legacy).is_none());
}

#[test]
fn chief_delivery_isolates_replacement_batch_after_failure_on_same_workflow() {
    use crate::ChiefDeliveryTarget;
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb.coord.clone().with_delegation_launch_hook(Arc::new(|_, _, _| {}));
    let dispatch = |title: &str, workflow: &str, sid: &str| {
        coord
            .dispatch_mission(DispatchMissionRequest {
                caller_tier: Some(AgentTier::Chief),
                chief_delivery: Some(ChiefDeliveryTarget {
                    session_id: sid.into(),
                    workspace_id: "chief".into(),
                }),
                title: title.into(),
                lead_assistant_id: "lead".into(),
                workflow_id: Some(workflow.into()),
                ..Default::default()
            })
            .unwrap()
            .delegation
            .unwrap()
            .delegation_id
    };
    let bind = |id: &str, session: &str| {
        sb.store
            .bind_delegation(
                id,
                DelegationBinding {
                    target_workspace_id: "child",
                    project_workspace_id: None,
                    session_id: session,
                    turn_id: "turn",
                    engine: "standard",
                    reused_session: false,
                },
            )
            .unwrap();
    };
    let settle = |id: &str, status| {
        assert!(sb
            .store
            .transition_delegation(id, status, Some("report"))
            .unwrap());
    };
    let titles = |id: &str, target: &ChiefDeliveryTarget| {
        sb.store
            .chief_delivery_group(id, target)
            .unwrap()
            .into_iter()
            .map(|d| d.title)
            .collect::<Vec<_>>()
    };

    // 第 1 批：a 失败并唤醒 Chief；b 尚在运行被封存，迟到完成也不再重复唤醒。
    let a = dispatch("a", "wf-retry", "one");
    let b = dispatch("b", "wf-retry", "one");
    bind(&a, "s-a");
    bind(&b, "s-b");
    settle(&a, DelegationStatus::Failed);
    let db = rusqlite::Connection::open(sb.store.path()).unwrap();
    db.execute(
        "UPDATE delegations SET mandate_json = json_set(mandate_json, '$.futureField', 42),
            updated_at = '2026-01-01T00:00:00Z' WHERE delegation_id IN (?1, ?2)",
        rusqlite::params![&a, &b],
    )
    .unwrap();
    let first_target = sb.store.claim_chief_delivery(&a).unwrap().unwrap();
    assert_eq!(titles(&a, &first_target), vec!["a"]);
    // 校验未知字段与 updated_at 未被 claim 覆盖。
    for id in [&a, &b] {
        let (future, updated): (i64, String) = db
            .query_row(
                "SELECT json_extract(mandate_json, '$.futureField'), updated_at
                 FROM delegations WHERE delegation_id = ?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(future, 42);
        assert_eq!(updated, "2026-01-01T00:00:00Z");
    }

    // 同 workflowId 补派第 2 批（a2, b2），其中 b2 暂保持 queued/planned。
    let a2 = dispatch("a2", "wf-retry", "one");
    let b2 = dispatch("b2", "wf-retry", "one");
    bind(&a2, "s-a2");
    settle(&a2, DelegationStatus::Completed);
    // b2 仍处于 queued，新批次必须继续等待。
    assert!(sb.store.claim_chief_delivery(&a2).unwrap().is_none());

    // b2 绑定运行中仍需等待。
    bind(&b2, "s-b2");
    assert!(sb.store.claim_chief_delivery(&a2).unwrap().is_none());

    // 旧批次迟到的 b 完成时，既不会唤醒 Chief，也不会影响新批次。
    settle(&b, DelegationStatus::Completed);
    assert!(sb.store.claim_chief_delivery(&b).unwrap().is_none());
    assert!(sb.store.claim_chief_delivery(&a2).unwrap().is_none());

    // b2 完成后并发抢占，新批次严格只唤醒 1 次，且不包含旧批次的 a / b。
    settle(&b2, DelegationStatus::Completed);
    let (left, right) = std::thread::scope(|scope| {
        let l = scope.spawn(|| sb.store.claim_chief_delivery(&a2).unwrap());
        let r = scope.spawn(|| sb.store.claim_chief_delivery(&b2).unwrap());
        (l.join().unwrap(), r.join().unwrap())
    });
    assert_ne!(left.is_some(), right.is_some());
    let (winner, loser) = if left.is_some() { (&a2, &b2) } else { (&b2, &a2) };
    let second_target = left.or(right).unwrap();
    assert_eq!(titles(winner, &second_target), vec!["a2", "b2"]);
    assert!(titles(loser, &second_target).is_empty());
    assert_eq!(titles(&a, &first_target), vec!["a"]);
    for id in [&a, &b, &a2, &b2] {
        assert!(sb.store.claim_chief_delivery(id).unwrap().is_none());
    }
}

#[test]
fn chief_delivery_supports_multiple_retry_rounds_without_in_flight_old_sibling_blocking() {
    use crate::ChiefDeliveryTarget;
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb.coord.clone().with_delegation_launch_hook(Arc::new(|_, _, _| {}));
    let dispatch = |title: &str| {
        let d = coord
            .dispatch_mission(DispatchMissionRequest {
                caller_tier: Some(AgentTier::Chief),
                chief_delivery: Some(ChiefDeliveryTarget {
                    session_id: "chief-1".into(),
                    workspace_id: "chief".into(),
                }),
                title: title.into(),
                lead_assistant_id: "lead".into(),
                workflow_id: Some("wf-multi".into()),
                ..Default::default()
            })
            .unwrap()
            .delegation
            .unwrap();
        sb.store
            .bind_delegation(
                &d.delegation_id,
                DelegationBinding {
                    target_workspace_id: "child",
                    project_workspace_id: None,
                    session_id: title,
                    turn_id: "turn",
                    engine: "standard",
                    reused_session: false,
                },
            )
            .unwrap();
        d.delegation_id
    };

    let g0_fail = dispatch("g0-fail");
    let g0_slow = dispatch("g0-slow");
    assert!(sb
        .store
        .transition_delegation(&g0_fail, DelegationStatus::Failed, Some("err0"))
        .unwrap());
    let t0 = sb.store.claim_chief_delivery(&g0_fail).unwrap().unwrap();
    assert_eq!(
        sb.store
            .chief_delivery_group(&g0_fail, &t0)
            .unwrap()
            .into_iter()
            .map(|d| d.title)
            .collect::<Vec<_>>(),
        vec!["g0-fail"]
    );

    // g0-slow 仍在运行，第 1 轮补派失败依然能正常独立结算唤醒。
    let g1_fail = dispatch("g1-fail");
    assert!(sb
        .store
        .transition_delegation(&g1_fail, DelegationStatus::Failed, Some("err1"))
        .unwrap());
    let t1 = sb.store.claim_chief_delivery(&g1_fail).unwrap().unwrap();
    assert_eq!(
        sb.store
            .chief_delivery_group(&g1_fail, &t1)
            .unwrap()
            .into_iter()
            .map(|d| d.title)
            .collect::<Vec<_>>(),
        vec!["g1-fail"]
    );

    // 第 2 轮补派成功时不会被旧批次仍 running 的 g0-slow 或历史失败卡死。
    let g2_ok = dispatch("g2-ok");
    assert!(sb
        .store
        .transition_delegation(&g2_ok, DelegationStatus::Completed, Some("ok2"))
        .unwrap());
    let t2 = sb.store.claim_chief_delivery(&g2_ok).unwrap().unwrap();
    assert_eq!(
        sb.store
            .chief_delivery_group(&g2_ok, &t2)
            .unwrap()
            .into_iter()
            .map(|d| d.title)
            .collect::<Vec<_>>(),
        vec!["g2-ok"]
    );

    // 旧批次 g0-slow 最终完成也不会补发通知。
    assert!(sb
        .store
        .transition_delegation(&g0_slow, DelegationStatus::Completed, Some("late"))
        .unwrap());
    assert!(sb.store.claim_chief_delivery(&g0_slow).unwrap().is_none());
}

#[test]
fn chief_delivery_handles_legacy_claimed_rows_with_unconsumed_failed_sibling() {
    use crate::ChiefDeliveryTarget;
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb.coord.clone().with_delegation_launch_hook(Arc::new(|_, _, _| {}));
    let dispatch = |title: &str| {
        let d = coord
            .dispatch_mission(DispatchMissionRequest {
                caller_tier: Some(AgentTier::Chief),
                chief_delivery: Some(ChiefDeliveryTarget {
                    session_id: "chief-legacy".into(),
                    workspace_id: "chief".into(),
                }),
                title: title.into(),
                lead_assistant_id: "lead".into(),
                workflow_id: Some("wf-legacy".into()),
                ..Default::default()
            })
            .unwrap()
            .delegation
            .unwrap();
        sb.store
            .bind_delegation(
                &d.delegation_id,
                DelegationBinding {
                    target_workspace_id: "child",
                    project_workspace_id: None,
                    session_id: title,
                    turn_id: "turn",
                    engine: "standard",
                    reused_session: false,
                },
            )
            .unwrap();
        d.delegation_id
    };

    let old_win = dispatch("old-win");
    let old_fail = dispatch("old-fail");
    let old_ok = dispatch("old-ok");
    sb.store
        .transition_delegation(&old_win, DelegationStatus::Failed, Some("legacy-err"))
        .unwrap();
    sb.store
        .transition_delegation(&old_fail, DelegationStatus::Failed, Some("legacy-err-2"))
        .unwrap();
    sb.store
        .transition_delegation(&old_ok, DelegationStatus::Completed, Some("legacy-ok"))
        .unwrap();
    // 模拟升级前 SQLite 记录：仅 old_win 写了 $.chiefDeliveryClaimed = true，无 batch/sealed/generation。
    let db = rusqlite::Connection::open(sb.store.path()).unwrap();
    db.execute(
        "UPDATE delegations SET mandate_json = json_set(mandate_json, '$.chiefDeliveryClaimed', json('true'))
         WHERE delegation_id = ?1",
        [&old_win],
    )
    .unwrap();
    assert!(sb.store.claim_chief_delivery(&old_win).unwrap().is_none());
    assert!(sb.store.claim_chief_delivery(&old_fail).unwrap().is_none());
    assert!(sb.store.claim_chief_delivery(&old_ok).unwrap().is_none());
    let target = ChiefDeliveryTarget {
        session_id: "chief-legacy".into(),
        workspace_id: "chief".into(),
    };
    assert_eq!(
        sb.store
            .chief_delivery_group(&old_win, &target)
            .unwrap()
            .into_iter()
            .map(|d| d.title)
            .collect::<Vec<_>>(),
        vec!["old-win", "old-fail", "old-ok"]
    );

    // 升级后在同一 workflowId 补派新批次：不被旧的未消费 failed 卡死，但仍需等待本批次全部完成。
    let new_a = dispatch("new-a");
    let new_b = dispatch("new-b");
    sb.store
        .transition_delegation(&new_a, DelegationStatus::Completed, Some("ok-a"))
        .unwrap();
    assert!(sb.store.claim_chief_delivery(&new_a).unwrap().is_none());
    sb.store
        .transition_delegation(&new_b, DelegationStatus::Completed, Some("ok-b"))
        .unwrap();
    let new_target = sb.store.claim_chief_delivery(&new_b).unwrap().unwrap();
    assert_eq!(
        sb.store
            .chief_delivery_group(&new_b, &new_target)
            .unwrap()
            .into_iter()
            .map(|d| d.title)
            .collect::<Vec<_>>(),
        vec!["new-a", "new-b"]
    );
    // 旧版胜出记录的分组查询不会混入新批次记录。
    assert_eq!(
        sb.store
            .chief_delivery_group(&old_win, &target)
            .unwrap()
            .into_iter()
            .map(|d| d.title)
            .collect::<Vec<_>>(),
        vec!["old-win", "old-fail", "old-ok"]
    );
}

#[test]
fn chief_delivery_unclaimed_failure_blocks_green_sibling_in_same_batch_and_isolates_followups() {
    use crate::ChiefDeliveryTarget;
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb.coord.clone().with_delegation_launch_hook(Arc::new(|_, _, _| {}));
    let dispatch = |title: &str, workflow: &str, sid: &str| {
        let d = coord
            .dispatch_mission(DispatchMissionRequest {
                caller_tier: Some(AgentTier::Chief),
                chief_delivery: Some(ChiefDeliveryTarget {
                    session_id: sid.into(),
                    workspace_id: "chief".into(),
                }),
                title: title.into(),
                lead_assistant_id: "lead".into(),
                workflow_id: Some(workflow.into()),
                ..Default::default()
            })
            .unwrap()
            .delegation
            .unwrap();
        sb.store
            .bind_delegation(
                &d.delegation_id,
                DelegationBinding {
                    target_workspace_id: "child",
                    project_workspace_id: None,
                    session_id: title,
                    turn_id: "turn",
                    engine: "standard",
                    reused_session: false,
                },
            )
            .unwrap();
        d.delegation_id
    };

    // 同一批次内 s1 失败尚未 claim 时，s2（completed）不得抢先报绿。
    let s1 = dispatch("s1", "wf-same-fail", "one");
    let s2 = dispatch("s2", "wf-same-fail", "one");
    let other = dispatch("other", "wf-same-fail", "two");
    sb.store
        .transition_delegation(&s1, DelegationStatus::Failed, Some("boom"))
        .unwrap();
    sb.store
        .transition_delegation(&s2, DelegationStatus::Completed, Some("ok"))
        .unwrap();
    assert!(sb.store.claim_chief_delivery(&s2).unwrap().is_none());
    let t1 = sb.store.claim_chief_delivery(&s1).unwrap().unwrap();
    assert_eq!(
        sb.store
            .chief_delivery_group(&s1, &t1)
            .unwrap()
            .into_iter()
            .map(|d| d.title)
            .collect::<Vec<_>>(),
        vec!["s1", "s2"]
    );
    assert!(sb.store.claim_chief_delivery(&s2).unwrap().is_none());
    assert!(sb.store.chief_delivery_group(&s2, &t1).unwrap().is_empty());

    // 不同来源独立结算。
    sb.store
        .transition_delegation(&other, DelegationStatus::Completed, Some("other-ok"))
        .unwrap();
    let t_other = sb.store.claim_chief_delivery(&other).unwrap().unwrap();
    assert_eq!(t_other.session_id, "two");
    assert_eq!(
        sb.store
            .chief_delivery_group(&other, &t_other)
            .unwrap()
            .into_iter()
            .map(|d| d.title)
            .collect::<Vec<_>>(),
        vec!["other"]
    );

    // 同来源在完成后继续派发 follow-up，同样形成独立批次且不重复带上旧批次。
    let follow = dispatch("follow", "wf-same-fail", "one");
    sb.store
        .transition_delegation(&follow, DelegationStatus::Completed, Some("follow-ok"))
        .unwrap();
    let t_follow = sb.store.claim_chief_delivery(&follow).unwrap().unwrap();
    assert_eq!(
        sb.store
            .chief_delivery_group(&follow, &t_follow)
            .unwrap()
            .into_iter()
            .map(|d| d.title)
            .collect::<Vec<_>>(),
        vec!["follow"]
    );
}

#[test]
fn draft_delivery_is_bound_before_even_a_synchronous_first_completion() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let store = sb.store.clone();
    let coord = sb.coord.clone().with_delegation_launch_hook(Arc::new(move |d, _, mandate| {
        assert_eq!(store.list_delegations().unwrap().len(), 2);
        assert_eq!(mandate.chief_delivery.unwrap().session_id, "origin");
        assert!(store.transition_delegation(&d.delegation_id, DelegationStatus::Failed, Some("failed")).unwrap());
    }));
    let draft = coord.upsert_workflow_draft(UpsertWorkflowDraftRequest {
        title: "draft".into(), source: Some("chief".into()),
        chief_delivery: Some(crate::ChiefDeliveryTarget { session_id: "origin".into(), workspace_id: "owner".into() }),
        steps: ["a", "b"].into_iter().map(|id| WorkflowDraftStep {
            id: id.into(), title: id.into(), lead_assistant_id: "lead".into(), ..Default::default()
        }).collect(), ..Default::default()
    }).unwrap();
    sb.store.upsert_workflow_draft(&draft).unwrap();
    coord.launch_workflow_draft(&draft.id).unwrap();
    assert!(coord.launch_workflow_draft(&draft.id).is_err());
    assert_eq!(sb.store.list_delegations().unwrap().iter().filter(|d|
        sb.store.claim_chief_delivery(&d.delegation_id).unwrap().is_some()).count(), 1);
}

#[test]
fn legacy_delegation_json_and_v8_rows_need_no_progress_or_execution_overrides() {
    let legacy: DelegationRecord = serde_json::from_value(serde_json::json!({
        "delegationId": "d", "missionId": "m", "targetAssistantId": "lead",
        "status": "completed", "title": "legacy", "summary": "", "createdAt": "", "updatedAt": ""
    }))
    .unwrap();
    assert_eq!(legacy.execution, Default::default());
    assert_eq!(legacy.progress, None);
    assert!(serde_json::to_value(&legacy)
        .unwrap()
        .get("progress")
        .is_none());

    // Reopen an actual v8 row through the lazy migration, including a mandate
    // written before execution controls existed.
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));
    let id = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "lead".into(),
            title: "legacy".into(),
            ..Default::default()
        })
        .unwrap()
        .delegation
        .unwrap()
        .delegation_id;
    let db = rusqlite::Connection::open(sb.store.path()).unwrap();
    db.execute_batch(
        "ALTER TABLE missions DROP COLUMN verify_spec_json;
                      ALTER TABLE missions DROP COLUMN verify_rounds_used;
                      ALTER TABLE missions DROP COLUMN last_verify_evidence_json;
                      ALTER TABLE missions DROP COLUMN review_of_mission_id;
                      ALTER TABLE missions DROP COLUMN on_reject_mission_id;
                      ALTER TABLE missions DROP COLUMN send_back_limit;
                      ALTER TABLE missions DROP COLUMN send_back_count;
                      ALTER TABLE missions DROP COLUMN workflow_round;
                      ALTER TABLE missions DROP COLUMN max_rounds;
                      ALTER TABLE missions DROP COLUMN last_send_back_reason;
                      ALTER TABLE missions DROP COLUMN discard_reason;
                      ALTER TABLE missions DROP COLUMN redone_from_mission_id;
                      ALTER TABLE missions DROP COLUMN scope_audit_json;
                      ALTER TABLE missions DROP COLUMN baseline_snapshot_json;
                      ALTER TABLE missions DROP COLUMN verify_attempt_id;
                      ALTER TABLE missions DROP COLUMN active_verify_job_id;
                      ALTER TABLE missions DROP COLUMN active_verify_cmd_index;
                      ALTER TABLE missions DROP COLUMN manual_blocked;
                      ALTER TABLE missions DROP COLUMN redone_by_mission_id;
                      ALTER TABLE worker_runs DROP COLUMN baseline_snapshot_json;
                      ALTER TABLE workflow_drafts DROP COLUMN max_rounds;
                      ALTER TABLE workflow_drafts DROP COLUMN frozen_at;
                      ALTER TABLE workflow_drafts DROP COLUMN plan_hash;
                      ALTER TABLE workflow_drafts DROP COLUMN chief_delivery_json;
                      ALTER TABLE workflow_drafts DROP COLUMN revision;
                      ALTER TABLE delegations DROP COLUMN progress_json;
                      ALTER TABLE delegations DROP COLUMN waiting_kind;
                      ALTER TABLE delegations DROP COLUMN waiting_job_id;
                      ALTER TABLE delegations DROP COLUMN waiting_turn_id;
                      ALTER TABLE delegations DROP COLUMN waiting_attempt_id;
                      DROP TABLE IF EXISTS workflow_meta;
                      UPDATE delegations SET mandate_json = '{}';
                      PRAGMA user_version = 8;",
    )
    .unwrap();
    let reopened = SuperAgentStore::at(sb.store.path());
    let row = reopened.get_delegation(&id).unwrap().unwrap();
    assert_eq!(row.progress, None);
    assert_eq!(row.execution, legacy.execution);
    assert_eq!(row.title, "legacy");
}

#[test]
fn worker_activity_advances_across_stall_windows_without_masking_silence() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let active = sb.readonly_worker("Making progress");
    let silent = sb.readonly_worker("Silent");
    assert_eq!(sb.coord.claim_runnable_workers().unwrap().len(), 2);
    for id in [&active, &silent] {
        assert!(sb.coord.begin_worker(id).unwrap());
    }

    let threshold = sb.store.get_chief_config().unwrap().stall_threshold_secs;
    let now = chrono::Utc::now();
    let start = now - chrono::Duration::seconds(2 * threshold);
    let db = rusqlite::Connection::open(sb.store.path()).unwrap();
    db.execute(
        "UPDATE worker_runs SET started_at = ?1, updated_at = ?1",
        [start.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)],
    )
    .unwrap();
    let stale = sb.store.get_worker(&active).unwrap().unwrap();
    for n in 1..=4 {
        let observed = start + chrono::Duration::seconds(n * threshold / 2);
        let receipt = sb
            .coord
            .record_worker_activity(&active, observed)
            .unwrap()
            .unwrap();
        assert_eq!(
            receipt.updated_at,
            observed.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        );
        assert!(sb
            .coord
            .record_worker_activity(&active, observed)
            .unwrap()
            .is_none());
    }
    // A burst must not write once per delta or rewind the durable stamp.
    for delta_ms in [1, -1] {
        assert!(sb
            .coord
            .record_worker_activity(&active, now + chrono::Duration::milliseconds(delta_ms))
            .unwrap()
            .is_none());
    }
    let row = sb.store.get_worker(&active).unwrap().unwrap();
    assert_eq!(row.started_at, stale.started_at);
    assert_eq!(row.status, WorkerRunStatus::Running);
    assert_eq!(
        row.updated_at,
        now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    );

    let alerts = sb.coord.run_chief_patrol().unwrap();
    assert_eq!(alerts.len(), 1);
    assert_eq!(alerts[0].kind, ProactiveAlertKind::StalledWorker);
    assert_eq!(alerts[0].dedup_key, format!("stalled:{silent}"));
    let mut raced = alerts[0].clone();
    raced.dedup_key = format!("stalled:{active}");
    assert!(sb
        .store
        .upsert_alert_if_current(&raced, Some(StallSnapshot::Worker(&stale)))
        .unwrap()
        .is_none());

    // A delayed batch can advance the ledger without concealing genuine silence.
    let late = chrono::Utc::now() - chrono::Duration::seconds(threshold + 1);
    assert!(
        !sb.coord
            .record_worker_activity(&silent, late)
            .unwrap()
            .unwrap()
            .cleared_stall
    );
    assert_eq!(
        sb.store
            .list_alerts(Some(ProactiveAlertStatus::Active))
            .unwrap()
            .len(),
        1
    );
    // Even samples from the same burst may straddle the patrol cutoff. Once the
    // write window is over, preserve the last actual sample, not the flush time.
    let tail = late + chrono::Duration::seconds(9);
    let receipt = sb
        .coord
        .record_worker_activity(&silent, tail)
        .unwrap()
        .unwrap();
    assert!(receipt.cleared_stall);
    assert_eq!(
        receipt.updated_at,
        tail.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    );

    // Later silence can reopen just this warning.
    assert!(sb
        .store
        .list_alerts(Some(ProactiveAlertStatus::Active))
        .unwrap()
        .is_empty());
    db.execute(
        "UPDATE worker_runs SET updated_at = started_at WHERE id = ?1",
        [&silent],
    )
    .unwrap();
    let again = sb.coord.run_chief_patrol().unwrap();
    assert_eq!(again.len(), 1);
    assert_eq!(again[0].id, alerts[0].id);
}

#[test]
fn worker_activity_cannot_touch_waiting_finished_or_unowned_runs() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let id = sb.readonly_worker("Guarded run");
    sb.start(&id);
    let db = rusqlite::Connection::open(sb.store.path()).unwrap();
    let old = "2000-01-01T00:00:00.000Z";
    db.execute(
        "UPDATE worker_runs SET updated_at = ?1 WHERE id = ?2",
        [old, &id],
    )
    .unwrap();
    let at = chrono::Utc::now();
    assert!(sb
        .store
        .record_worker_activity(&id, "foreign-epoch", at)
        .unwrap()
        .is_none());
    for (status, live, replacement) in [
        (WorkerRunStatus::Starting, true, None),
        (WorkerRunStatus::Waiting, true, None),
        (WorkerRunStatus::Completed, true, None),
        (WorkerRunStatus::Stopped, true, None),
        (WorkerRunStatus::Interrupted, false, None),
        (WorkerRunStatus::Running, false, None),
        (WorkerRunStatus::Running, true, Some("replacement")),
    ] {
        db.execute(
            "UPDATE worker_runs SET status = ?1, runtime_live = ?2, superseded_by = ?3 WHERE id = ?4",
            rusqlite::params![status.as_str(), live, replacement, id],
        ).unwrap();
        assert!(sb.coord.record_worker_activity(&id, at).unwrap().is_none());
        let row = sb.store.get_worker(&id).unwrap().unwrap();
        assert_eq!(row.updated_at, old);
        assert_eq!(row.status, status);
    }
}

#[test]
fn patrol_distinguishes_permission_wait_from_stalled_execution() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let waiting = sb.readonly_worker("Await permission");
    let stalled = sb.readonly_worker("Stalled execution");
    assert_eq!(sb.coord.claim_runnable_workers().unwrap().len(), 2);
    assert!(sb.coord.begin_worker(&waiting).unwrap());
    assert!(sb.coord.begin_worker(&stalled).unwrap());
    sb.store.set_permission_wait(&waiting, true).unwrap();
    assert_eq!(
        sb.store.get_worker(&waiting).unwrap().unwrap().status,
        WorkerRunStatus::Waiting
    );
    let db = rusqlite::Connection::open(sb.root.join("flint_super_agent.db")).unwrap();
    db.execute(
        "UPDATE worker_runs SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id IN (?1, ?2)",
        [&waiting, &stalled],
    )
    .unwrap();
    let alerts = sb.coord.run_chief_patrol().unwrap();
    assert_eq!(alerts.len(), 1);
    assert_eq!(alerts[0].kind, ProactiveAlertKind::StalledWorker);
    assert_eq!(alerts[0].dedup_key, format!("stalled:{stalled}"));
}

#[tokio::test]
async fn three_tier_memory_distillation_superseding_and_vector_switch_work_end_to_end() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let hakimi_ws = sb.root.join("assistant-hakimi");
    std::fs::create_dir_all(&hakimi_ws).unwrap();

    // 1. L0 -> L1 isolated handoff + pull-on-demand read-only peek
    sb.memory
        .persist_handoff_to_assistant(
            &hakimi_ws,
            &WorkerHandoff {
                worker_id: "wrk-1".into(),
                mission_id: "msn-1".into(),
                lead_assistant_id: "hakimi".into(),
                engine: "acp:agy".into(),
                outcome: Some(HandoffOutcome::Succeeded),
                summary: "Migrated worktree locks to item claim keys".into(),
                files_changed: vec!["workers.rs".into()],
                pitfalls: vec!["Must release claim on cancel".into()],
                ..Default::default()
            },
        )
        .await
        .expect("persist L1 handoff");

    let peeked = sb
        .memory
        .peek_recent_assistant_context(&hakimi_ws, "worktree", 5)
        .await
        .expect("peek L1");
    assert!(!peeked.is_empty());

    // 2. Track 2 cooldown distillation: empty signals = NO-OP
    let noop = sb
        .memory
        .distill_session_cooldown(DistillCooldownRequest {
            assistant_id: "hakimi".into(),
            session_id: "sess-1".into(),
            watermark_seq: 10,
            signals: Vec::new(),
        })
        .expect("noop distill");
    assert!(noop.skipped_noop);
    assert_eq!(
        sb.store.get_distill_watermark("hakimi", "sess-1").unwrap(),
        0
    );

    // 3. Track 2 records decision A, then supersedes it with decision B
    let first = sb
        .memory
        .distill_session_cooldown(DistillCooldownRequest {
            assistant_id: "hakimi".into(),
            session_id: "sess-1".into(),
            watermark_seq: 10,
            signals: vec![CooldownSignal {
                category: DigestCategory::Decision,
                title: "Icon policy v1".into(),
                summary: "Use unicode emoji icons in status bar".into(),
                tags: vec!["ui".into(), "icons".into()],
                supersedes_entry_id: None,
            }],
        })
        .expect("decision A");
    assert_eq!(
        sb.store.get_distill_watermark("hakimi", "sess-1").unwrap(),
        10
    );
    let old_id = first.written_entries[0].id.clone();

    let second = sb
        .memory
        .distill_session_cooldown(DistillCooldownRequest {
            assistant_id: "hakimi".into(),
            session_id: "sess-1".into(),
            watermark_seq: 30,
            signals: vec![CooldownSignal {
                category: DigestCategory::Decision,
                title: "Icon policy v2".into(),
                summary: "Replace all unicode emoji with 1.85px Lucide SVG icons".into(),
                tags: vec!["ui".into(), "svg".into()],
                supersedes_entry_id: Some(old_id),
            }],
        })
        .expect("decision B");
    assert_eq!(second.superseded_count, 1);

    // Markdown mirror exists and is human-readable
    let timeline_md = std::fs::read_to_string(sb.memory.chief_root().join("timeline.md"))
        .expect("timeline markdown");
    assert!(timeline_md.contains("[SUPERSEDED]"));
    assert!(timeline_md.contains("Lucide SVG"));

    // 4. Vector switch OFF: FTS5/keyword search only returns active v2, not superseded v1
    let kw_res = sb
        .memory
        .search_chief_memory("Icon policy", false, 10)
        .await
        .expect("keyword search");
    assert!(!kw_res.vector_enabled);
    assert_eq!(kw_res.hits.len(), 1);
    assert_eq!(kw_res.hits[0].entry.title, "Icon policy v2");
    assert_eq!(kw_res.hits[0].matched_by, "keyword");

    // 5. Turn Vector switch ON with deterministic local provider -> hybrid recall works!
    let vec_memory = sb
        .memory
        .clone()
        .with_embedding_provider(Arc::new(HashEmbeddingProvider::new(32)));
    let cfg = vec_memory
        .set_vector_config(VectorModelConfigWrite {
            enabled: true,
            provider_kind: VectorProviderKind::LocalOllama,
            endpoint: "http://127.0.0.1:11434/v1".into(),
            model: "local-bge-test".into(),
            dimensions: Some(32),
            api_key: None,
        })
        .await
        .expect("enable vector");
    assert!(cfg.enabled);

    let hyb_res = vec_memory
        .search_chief_memory("Lucide SVG", false, 10)
        .await
        .expect("hybrid search");
    assert!(hyb_res.vector_enabled);
    assert!(hyb_res.degraded.is_none());
    assert_eq!(hyb_res.hits.len(), 1);
    assert_eq!(hyb_res.hits[0].matched_by, "hybrid");

    // 6. Toggle Vector switch OFF -> instant zero-loss fallback to keyword search
    vec_memory
        .set_vector_config(VectorModelConfigWrite {
            enabled: false,
            provider_kind: VectorProviderKind::LocalOllama,
            endpoint: "http://127.0.0.1:11434/v1".into(),
            model: "local-bge-test".into(),
            dimensions: Some(32),
            api_key: None,
        })
        .await
        .expect("disable vector");
    let off_again = vec_memory
        .search_chief_memory("Lucide SVG", false, 10)
        .await
        .expect("off search");
    assert!(!off_again.vector_enabled);
    assert_eq!(off_again.hits.len(), 1);
    assert_eq!(off_again.hits[0].matched_by, "keyword");

    // 7. Manual profile update writes both SQLite and Markdown mirror
    let profile = sb
        .memory
        .update_assistant_profile(UpdateAssistantProfileRequest {
            assistant_id: "hakimi".into(),
            display_name: Some("Hakimi".into()),
            engine: Some("Antigravity".into()),
            specialties: Some(vec!["Rust backend".into(), "Architecture".into()]),
            preferred_worker_engines: None,
            notes: Some("Always prefers strict tests before merge".into()),
            ..Default::default()
        })
        .expect("update profile");
    assert_eq!(profile.display_name, "Hakimi");
    let profile_md =
        std::fs::read_to_string(sb.memory.chief_root().join("profiles").join("hakimi.md"))
            .expect("profile markdown");
    assert!(profile_md.contains("Always prefers strict tests before merge"));
}

#[test]
fn local_loopback_embedding_endpoint_does_not_require_api_key_while_cloud_does() {
    let local = CloudEmbeddingSettings {
        enabled: true,
        endpoint: "http://127.0.0.1:11434/v1".into(),
        model: "nomic-embed-text".into(),
        ..Default::default()
    };
    assert!(OpenAiEmbeddingClient::from_settings(&local, "").is_ok());

    let cloud = CloudEmbeddingSettings {
        enabled: true,
        endpoint: "https://api.openai.com/v1".into(),
        model: "text-embedding-3-small".into(),
        ..Default::default()
    };
    assert!(OpenAiEmbeddingClient::from_settings(&cloud, "").is_err());
}

#[test]
fn upgrade_compatibility_deserializes_minimal_legacy_payloads() {
    let cfg: ChiefConfig = serde_json::from_str("{}").expect("empty ChiefConfig");
    assert_eq!(cfg.max_concurrent_write_workers, 4);
    assert_eq!(cfg.max_retry_rounds, 2);

    let mandate: WorkerMandate =
        serde_json::from_str(r#"{"goal":"fix bug"}"#).expect("minimal WorkerMandate");
    assert_eq!(mandate.goal, "fix bug");
    assert!(mandate.allowed_paths.is_empty());

    let profile: AssistantProfileCard =
        serde_json::from_str(r#"{"assistantId":"hakimi"}"#).expect("minimal profile");
    assert_eq!(profile.assistant_id, "hakimi");
    assert_eq!(profile.total_completed, 0);

    let vec_cfg: VectorModelConfig =
        serde_json::from_str(r#"{"enabled":false}"#).expect("minimal VectorModelConfig");
    assert!(!vec_cfg.enabled);

    let old_approval = serde_json::json!({
        "id": "old-approval",
        "missionId": "old-mission",
        "leadAssistantId": "hakimi",
        "kind": "merge_worktree",
        "title": "Review old worktree",
        "summary": "Missing newer Git review fields",
        "status": "pending",
        "createdAt": "2026-01-01T00:00:00.000Z"
    });
    let approval: ApprovalItem = serde_json::from_value(old_approval).unwrap();
    let encoded = serde_json::to_value(approval).unwrap();
    assert!(encoded.get("mergeReview").is_none());
    assert!(encoded.get("gitResult").is_none());
    assert!(encoded.get("claimCleanup").is_none());
    let decoded: ApprovalItem = serde_json::from_value(encoded).unwrap();
    assert_eq!(decoded.id, "old-approval");
    assert_eq!(decoded.kind, ApprovalKind::MergeWorktree);
    assert_eq!(decoded.status, ApprovalStatus::Pending);
}

#[test]
fn chief_engine_hot_swaps_to_antigravity_and_persists_across_reopen() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let updated = sb
        .coord
        .update_chief_config(ChiefConfigPatch {
            display_name: Some("Flint Chief".into()),
            engine: Some("acp:antigravity".into()),
            model_id: Some("gemini-4-neon".into()),
            ..Default::default()
        })
        .expect("update chief engine");
    assert_eq!(updated.engine, "acp:antigravity");
    assert_eq!(updated.model_id.as_deref(), Some("gemini-4-neon"));

    let reloaded = sb.store.get_chief_config().expect("reload config");
    assert_eq!(reloaded.engine, "acp:antigravity");
    assert_eq!(reloaded.model_id.as_deref(), Some("gemini-4-neon"));
}

#[tokio::test]
async fn chief_delegation_persists_the_receiving_turn_and_its_lifecycle() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let launched = Arc::new(Mutex::new(None));
    let capture = Arc::clone(&launched);
    let coord =
        sb.coord
            .clone()
            .with_delegation_launch_hook(Arc::new(move |record, _, mandate| {
                *capture.lock().unwrap() = Some((record, mandate));
            }));
    let result = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "xiaopai".into(),
            title: "Review project boundaries".into(),
            summary: Some("Inspect the workspace ownership logic".into()),
            project_workspace_id: Some("project".into()),
            template_ids: vec!["researcher".into()],
            allowed_paths: vec!["src".into()],
            forbidden_paths: vec!["src/secrets".into()],
            done_means: Some("Report two concrete findings".into()),
            ..Default::default()
        })
        .unwrap();
    assert!(result.mission.delegated_by_chief);
    assert!(result.workers.is_empty());
    let delegation = result.delegation.unwrap();
    let (received, mandate) = launched.lock().unwrap().take().unwrap();
    assert_eq!(received.delegation_id, delegation.delegation_id);
    assert!(mandate.readonly);
    let prompt = mandate.execution_prompt();
    for text in [
        "Review project boundaries",
        "Summary: Inspect the workspace ownership logic",
        "Done means: Report two concrete findings",
        "Read-only: do not modify files",
        "Allowed paths: src",
        "Forbidden paths (take precedence): src/secrets",
    ] {
        assert!(prompt.contains(text), "missing mandate clause: {text}");
    }

    let id = &delegation.delegation_id;
    assert!(!sb
        .store
        .transition_delegation(id, DelegationStatus::Running, None)
        .unwrap());
    let bind = || {
        sb.store
            .bind_delegation(
                id,
                DelegationBinding {
                    target_workspace_id: "assistant-workspace",
                    project_workspace_id: Some("project"),
                    session_id: "receiving-session",
                    turn_id: "receiving-turn",
                    engine: "acp:omp",
                    reused_session: false,
                },
            )
            .unwrap()
    };
    assert!(bind());
    assert!(!bind());
    for status in [
        DelegationStatus::Running,
        DelegationStatus::Waiting,
        DelegationStatus::Running,
    ] {
        assert!(sb.store.transition_delegation(id, status, None).unwrap());
    }
    assert!(sb
        .store
        .transition_delegation(id, DelegationStatus::Completed, Some("Two findings"))
        .unwrap());
    assert!(!sb
        .store
        .transition_delegation(id, DelegationStatus::Running, None)
        .unwrap());

    let overview = coord.overview().await.unwrap();
    let durable = overview
        .delegations
        .iter()
        .find(|row| row.delegation_id == *id)
        .unwrap();
    assert_eq!(durable.target_assistant_id, "xiaopai");
    assert_eq!(
        durable.target_workspace_id.as_deref(),
        Some("assistant-workspace")
    );
    assert_eq!(durable.project_workspace_id.as_deref(), Some("project"));
    assert_eq!(durable.session_id.as_deref(), Some("receiving-session"));
    assert_eq!(durable.turn_id.as_deref(), Some("receiving-turn"));
    assert_eq!(durable.engine.as_deref(), Some("acp:omp"));
    assert_eq!(durable.status, DelegationStatus::Completed);
    assert_eq!(durable.last_report.as_deref(), Some("Two findings"));
    assert_eq!(
        sb.store
            .get_mission(&result.mission.id)
            .unwrap()
            .unwrap()
            .status,
        MissionStatus::Completed
    );
}

#[test]
fn readonly_engine_inherits_assistant_before_chief() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    sb.coord
        .update_chief_config(ChiefConfigPatch {
            engine: Some("acp:antigravity".into()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(
        sb.coord
            .inherited_worker_engine("xiaopai", Some("acp:omp"))
            .unwrap(),
        "acp:omp"
    );
    assert_eq!(
        sb.coord.inherited_worker_engine("xiaopai", None).unwrap(),
        "acp:antigravity"
    );
}

#[tokio::test]
async fn track2_distills_assistant_memory_entries_and_syncs_identity_idempotently() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let assistant_ws = sb._dir.path().join("assistant-hakimi");
    let global_root = sb.memory.chief_root().parent().unwrap().to_path_buf();
    let roots =
        flint_memory2::types::MemoryRoots::new(global_root).with_assistant(assistant_ws.clone());
    let engine = flint_memory2::engine::MemoryEngine::open_with_secrets(
        roots,
        Arc::new(InMemorySecretStore::new()),
    )
    .expect("open assistant memory engine");

    engine
        .remember(flint_memory2::types::MemoryRememberRequest {
            text: "User prefers concise Rust patches with unit tests.".into(),
            title: Some("Concise Rust patches".into()),
            scope: Some(flint_memory2::types::MemoryScope::Assistant),
            durability: Some(flint_memory2::types::MemoryDurability::Evergreen),
            tags: vec!["rust".into()],
            ..Default::default()
        })
        .await
        .expect("remember assistant entry");

    assert!(sb
        .memory
        .sync_assistant_workspace_identity("assistant-01", "Alpha", Some("acp:antigravity"))
        .expect("initial identity sync"));
    assert!(!sb
        .memory
        .sync_assistant_workspace_identity("assistant-01", "Alpha", Some("acp:antigravity"))
        .expect("idempotent identity sync"));
    let profile = sb
        .store
        .get_assistant_profile("assistant-01")
        .unwrap()
        .expect("profile");
    assert_eq!(profile.display_name, "Alpha");
    assert_eq!(profile.engine, "acp:antigravity");

    let first = sb
        .memory
        .distill_assistant_memory_entries("assistant-01", &assistant_ws)
        .expect("first distill");
    assert!(!first.skipped_noop);
    assert_eq!(first.written_entries.len(), 1);
    assert_eq!(first.written_entries[0].title, "Concise Rust patches");

    let second = sb
        .memory
        .distill_assistant_memory_entries("assistant-01", &assistant_ws)
        .expect("second distill");
    assert!(
        second.skipped_noop,
        "unchanged assistant memory must be NO-OP"
    );
}

#[test]
fn chief_delegation_does_not_require_git_workspace_or_force_readonly() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let launched = Arc::new(Mutex::new(None));
    let capture = Arc::clone(&launched);
    let coord =
        sb.coord
            .clone()
            .with_delegation_launch_hook(Arc::new(move |record, path, mandate| {
                *capture.lock().unwrap() = Some((record, path, mandate));
            }));

    // 1. Plain delegation without workspace_path or template_ids succeeds and is writable by default.
    let plain = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "hakimi".into(),
            title: "Polish prototype directory".into(),
            summary: Some("Update non-git prototype files".into()),
            workspace_path: Some(sb.root.to_string_lossy().into_owned()),
            ..Default::default()
        })
        .expect("chief delegation should work without a git repository");
    assert!(plain.mission.delegated_by_chief);
    let (_, path, mandate) = launched.lock().unwrap().take().unwrap();
    assert_eq!(path.as_deref(), Some(sb.root.to_string_lossy().as_ref()));
    assert!(!mandate.readonly);

    // 2. Explicit assistant-tier coder worker still requires a valid Git worktree.
    let err = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Assistant),
            lead_assistant_id: "hakimi".into(),
            title: "Edit repo in isolated worktree".into(),
            workspace_path: Some(sb.root.to_string_lossy().into_owned()),
            template_ids: vec!["coder".into()],
            ..Default::default()
        })
        .expect_err("L1->L0 write worker must still require a git repository");
    assert!(err.to_string().contains("Git"));
}

#[test]
fn l1_subagent_delegation_prompt_guides_proactive_dispatch_without_breaking_topology() {
    let with_id = crate::types::build_l1_subagent_delegation_prompt(Some("assistant-hakimi"));
    assert!(with_id.contains("super_agent_dispatch"));
    assert!(with_id.contains("super_agent_reinforce"));
    assert!(with_id.contains("worker_start"));
    assert!(with_id.contains("callerTier=\"assistant\""));
    assert!(with_id.contains("leadAssistantId=\"assistant-hakimi\""));
    assert!(with_id.contains("researcher"));
    assert!(with_id.contains("L1->L1 is forbidden"));

    let without_id = crate::types::build_l1_subagent_delegation_prompt(Some("   "));
    assert!(without_id.contains("your own `leadAssistantId`"));
}

#[tokio::test]
async fn cross_assistant_mission_dag_auto_unlocks_and_records_artifacts() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let launched: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let capture = Arc::clone(&launched);
    let coord =
        sb.coord
            .clone()
            .with_delegation_launch_hook(Arc::new(move |record, _path, _mandate| {
                capture.lock().unwrap().push(record.mission_id);
            }));

    let upstream = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "assistant-a".into(),
            title: "Build dashboard prototype".into(),
            summary: Some("Create initial web page".into()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(upstream.mission.status, MissionStatus::Running);
    let upstream_del = upstream.delegation.unwrap();
    assert_eq!(upstream_del.status, DelegationStatus::Starting);
    assert_eq!(
        launched.lock().unwrap().as_slice(),
        std::slice::from_ref(&upstream.mission.id)
    );

    let downstream = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "assistant-b".into(),
            title: "Run QA & preview verification".into(),
            summary: Some("Verify UI after assistant A completes".into()),
            depends_on_mission_ids: vec![upstream.mission.id.clone()],
            ..Default::default()
        })
        .unwrap();
    assert_eq!(downstream.mission.status, MissionStatus::Planned);
    assert_eq!(
        downstream.mission.workflow_id.as_deref(),
        Some(upstream.mission.id.as_str())
    );
    assert_eq!(
        downstream.mission.depends_on_mission_ids,
        vec![upstream.mission.id.clone()]
    );
    let downstream_del = downstream.delegation.unwrap();
    assert_eq!(downstream_del.status, DelegationStatus::Queued);
    assert_eq!(launched.lock().unwrap().len(), 1);

    let updated = coord
        .record_mission_artifact(RecordMissionArtifactRequest {
            mission_id: upstream.mission.id.clone(),
            kind: MissionArtifactKind::Web,
            title: "Live Prototype".into(),
            url: Some("http://localhost:5173/demo".into()),
            summary: Some("Interactive prototype preview".into()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(updated.artifacts.len(), 1);
    let deduped = coord
        .record_mission_artifact(RecordMissionArtifactRequest {
            mission_id: upstream.mission.id.clone(),
            kind: MissionArtifactKind::Web,
            title: "Duplicate URL".into(),
            url: Some("http://localhost:5173/demo".into()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(deduped.artifacts.len(), 1);

    assert!(sb
        .store
        .bind_delegation(
            &upstream_del.delegation_id,
            DelegationBinding {
                target_workspace_id: "ws-a",
                project_workspace_id: None,
                session_id: "sess-a",
                turn_id: "turn-a",
                engine: "acp:antigravity",
                reused_session: false,
            },
        )
        .unwrap());
    assert!(coord
        .transition_delegation(
            &upstream_del.delegation_id,
            DelegationStatus::Completed,
            Some("Prototype ready"),
        )
        .unwrap());

    assert_eq!(
        launched.lock().unwrap().as_slice(),
        &[upstream.mission.id.clone(), downstream.mission.id.clone()]
    );
    let unlocked_mission = sb
        .store
        .get_mission(&downstream.mission.id)
        .unwrap()
        .unwrap();
    assert_eq!(unlocked_mission.status, MissionStatus::Running);
    let unlocked_del = sb
        .store
        .get_delegation(&downstream_del.delegation_id)
        .unwrap()
        .unwrap();
    assert_eq!(unlocked_del.status, DelegationStatus::Starting);
}

#[tokio::test]
async fn upstream_failure_and_cancellation_cascades_queued_downstream_chain_and_alerts() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let launched: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let capture = Arc::clone(&launched);
    let coord =
        sb.coord
            .clone()
            .with_delegation_launch_hook(Arc::new(move |record, _path, _mandate| {
                capture.lock().unwrap().push(record.mission_id);
            }));

    // Chain 1: A -> B -> C, then A fails while running.
    let step_a = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "assistant-a".into(),
            title: "Step A: Fetch dataset".into(),
            ..Default::default()
        })
        .unwrap();
    let del_a = step_a.delegation.unwrap();
    let step_b = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "assistant-b".into(),
            title: "Step B: Analyze dataset".into(),
            depends_on_mission_ids: vec![step_a.mission.id.clone()],
            ..Default::default()
        })
        .unwrap();
    let del_b = step_b.delegation.unwrap();
    let step_c = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "assistant-c".into(),
            title: "Step C: Publish summary".into(),
            depends_on_mission_ids: vec![step_b.mission.id.clone()],
            ..Default::default()
        })
        .unwrap();
    let del_c = step_c.delegation.unwrap();

    assert!(coord
        .transition_delegation(
            &del_a.delegation_id,
            DelegationStatus::Failed,
            Some("API timeout"),
        )
        .unwrap());

    // B and C must both be auto-cancelled rather than hanging in planned/queued.
    assert_eq!(
        sb.store
            .get_mission(&step_b.mission.id)
            .unwrap()
            .unwrap()
            .status,
        MissionStatus::Cancelled
    );
    assert_eq!(
        sb.store
            .get_mission(&step_c.mission.id)
            .unwrap()
            .unwrap()
            .status,
        MissionStatus::Cancelled
    );
    assert_eq!(
        sb.store
            .get_delegation(&del_b.delegation_id)
            .unwrap()
            .unwrap()
            .status,
        DelegationStatus::Cancelled
    );
    assert_eq!(
        sb.store
            .get_delegation(&del_c.delegation_id)
            .unwrap()
            .unwrap()
            .status,
        DelegationStatus::Cancelled
    );
    assert_eq!(
        launched.lock().unwrap().as_slice(),
        &[step_a.mission.id.clone()]
    );

    let alerts = sb
        .store
        .list_alerts(Some(ProactiveAlertStatus::Active))
        .unwrap();
    assert!(
        alerts
            .iter()
            .any(|a| a.dedup_key == format!("downstream_cancelled:{}", step_a.mission.id)),
        "expected proactive alert for cascaded downstream cancellation"
    );

    // Chain 2: X -> Y, then X is cancelled manually via cancel_mission.
    let step_x = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "assistant-a".into(),
            title: "Step X".into(),
            ..Default::default()
        })
        .unwrap();
    let step_y = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "assistant-b".into(),
            title: "Step Y".into(),
            depends_on_mission_ids: vec![step_x.mission.id.clone()],
            ..Default::default()
        })
        .unwrap();
    let del_y = step_y.delegation.unwrap();

    coord.cancel_mission(&step_x.mission.id).unwrap();
    assert_eq!(
        sb.store
            .get_mission(&step_y.mission.id)
            .unwrap()
            .unwrap()
            .status,
        MissionStatus::Cancelled
    );
    assert_eq!(
        sb.store
            .get_delegation(&del_y.delegation_id)
            .unwrap()
            .unwrap()
            .status,
        DelegationStatus::Cancelled
    );
}

#[test]
fn patrol_detects_cross_assistant_delegation_dir_conflict_without_flagging_same_workflow_race() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));
    let shared_dir = sb._dir.path().join("shared-project");
    std::fs::create_dir_all(&shared_dir).unwrap();
    let shared_dir_str = shared_dir.to_string_lossy().into_owned();

    // 1. Intentional parallel race (same workflow_id) should NOT trigger conflict alert
    let race_a = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "assistant-race-1".into(),
            title: "Race A".into(),
            workflow_id: Some("wf_race_001".into()),
            workspace_path: Some(shared_dir_str.clone()),
            ..Default::default()
        })
        .unwrap();
    let race_b = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "assistant-race-2".into(),
            title: "Race B".into(),
            workflow_id: Some("wf_race_001".into()),
            workspace_path: Some(shared_dir_str.clone()),
            ..Default::default()
        })
        .unwrap();
    let del_a = race_a.delegation.unwrap();
    let del_b = race_b.delegation.unwrap();
    coord
        .transition_delegation(&del_a.delegation_id, DelegationStatus::Running, None)
        .unwrap();
    coord
        .transition_delegation(&del_b.delegation_id, DelegationStatus::Running, None)
        .unwrap();

    let race_alerts = coord.run_chief_patrol().unwrap();
    assert!(
        !race_alerts
            .iter()
            .any(|a| a.kind == ProactiveAlertKind::CrossAssistantConflict),
        "same-workflow parallel race must not trigger false conflict alerts"
    );

    // Finish the race
    coord
        .transition_delegation(
            &del_a.delegation_id,
            DelegationStatus::Completed,
            Some("done"),
        )
        .unwrap();
    coord
        .transition_delegation(
            &del_b.delegation_id,
            DelegationStatus::Completed,
            Some("done"),
        )
        .unwrap();

    // 2. Two independent delegations on the same directory MUST trigger a conflict alert
    let ind_a = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "assistant-ind-1".into(),
            title: "Edit header".into(),
            workspace_path: Some(shared_dir_str.clone()),
            ..Default::default()
        })
        .unwrap();
    let ind_b = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "assistant-ind-2".into(),
            title: "Edit sidebar".into(),
            workspace_path: Some(shared_dir_str),
            ..Default::default()
        })
        .unwrap();
    let del_ind_a = ind_a.delegation.unwrap();
    let del_ind_b = ind_b.delegation.unwrap();
    coord
        .transition_delegation(&del_ind_a.delegation_id, DelegationStatus::Running, None)
        .unwrap();
    coord
        .transition_delegation(&del_ind_b.delegation_id, DelegationStatus::Running, None)
        .unwrap();

    let conflict_alerts = coord.run_chief_patrol().unwrap();
    assert!(
        conflict_alerts
            .iter()
            .any(|a| a.kind == ProactiveAlertKind::CrossAssistantConflict),
        "expected cross-assistant workspace overlap alert"
    );
}

#[tokio::test]
async fn cancel_mission_cleanly_closes_interrupted_delegations_and_workers() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));

    // 1. Interrupted Chief delegation with a queued downstream relay mission
    let upstream = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "assistant-a".into(),
            title: "Interrupted delegation".into(),
            ..Default::default()
        })
        .unwrap();
    let upstream_del = upstream.delegation.unwrap();
    let downstream = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "assistant-b".into(),
            title: "Queued downstream".into(),
            depends_on_mission_ids: vec![upstream.mission.id.clone()],
            ..Default::default()
        })
        .unwrap();
    let downstream_del = downstream.delegation.unwrap();

    // Simulate a host restart from a new execution epoch that marks the in-flight delegation interrupted
    sb.store
        .reconcile_startup("next-host-epoch-delegation")
        .unwrap();
    assert_eq!(
        sb.store
            .get_mission(&upstream.mission.id)
            .unwrap()
            .unwrap()
            .status,
        MissionStatus::Interrupted
    );
    assert_eq!(
        sb.store
            .get_delegation(&upstream_del.delegation_id)
            .unwrap()
            .unwrap()
            .status,
        DelegationStatus::Interrupted
    );

    // Cancelling the interrupted mission must settle mission + delegation to Cancelled and cascade downstream
    let cancelled_ids = coord.cancel_mission(&upstream.mission.id).unwrap();
    assert!(cancelled_ids.contains(&upstream_del.delegation_id));
    assert_eq!(
        sb.store
            .get_mission(&upstream.mission.id)
            .unwrap()
            .unwrap()
            .status,
        MissionStatus::Cancelled
    );
    let settled_del = sb
        .store
        .get_delegation(&upstream_del.delegation_id)
        .unwrap()
        .unwrap();
    assert_eq!(settled_del.status, DelegationStatus::Cancelled);
    assert_eq!(
        settled_del.last_report.as_deref(),
        Some("Mission cancelled")
    );
    assert_eq!(
        sb.store
            .get_mission(&downstream.mission.id)
            .unwrap()
            .unwrap()
            .status,
        MissionStatus::Cancelled
    );
    assert_eq!(
        sb.store
            .get_delegation(&downstream_del.delegation_id)
            .unwrap()
            .unwrap()
            .status,
        DelegationStatus::Cancelled
    );
    // Must no longer linger in active (non-terminal) mission listing
    assert!(sb
        .store
        .list_missions(false)
        .unwrap()
        .iter()
        .all(|m| m.id != upstream.mission.id && m.id != downstream.mission.id));

    // 2. Interrupted L0 worker mission
    let worker_mission = coord
        .dispatch_mission(DispatchMissionRequest {
            lead_assistant_id: "assistant-a".into(),
            title: "Interrupted worker mission".into(),
            template_ids: vec!["researcher".into()],
            ..Default::default()
        })
        .unwrap();
    let worker_id = worker_mission.workers[0].id.clone();
    assert_eq!(
        sb.store
            .claim_runnable_workers("old-host-epoch")
            .unwrap()
            .len(),
        1
    );
    assert!(sb.store.begin_worker(&worker_id, "old-host-epoch").unwrap());

    let interrupted = coord.reconcile_on_startup().unwrap();
    assert_eq!(interrupted.len(), 1);
    assert_eq!(sb.store.global_pool_stats().unwrap().interrupted_workers, 1);
    assert_eq!(
        sb.store
            .get_mission(&worker_mission.mission.id)
            .unwrap()
            .unwrap()
            .status,
        MissionStatus::Interrupted
    );

    let cancelled_workers = coord.cancel_mission(&worker_mission.mission.id).unwrap();
    assert_eq!(cancelled_workers, vec![worker_id.clone()]);
    assert_eq!(
        sb.store
            .get_mission(&worker_mission.mission.id)
            .unwrap()
            .unwrap()
            .status,
        MissionStatus::Cancelled
    );
    assert_eq!(
        sb.store.get_worker(&worker_id).unwrap().unwrap().status,
        WorkerRunStatus::Stopped
    );
    let ov = coord.overview().await.unwrap();
    assert_eq!(ov.pool_stats.interrupted_workers, 0);
    assert!(sb
        .store
        .list_missions(false)
        .unwrap()
        .iter()
        .all(|m| m.id != worker_mission.mission.id));
}

#[tokio::test]
async fn delegation_completion_auto_closes_stalled_alert_and_directory_conflict_thread() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));

    let shared_dir = sb.root.join("shared-dir-auto-close");
    std::fs::create_dir_all(&shared_dir).unwrap();
    let shared_dir_str = shared_dir.to_string_lossy().into_owned();

    let m_a = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "assistant-a".into(),
            title: "Task A".into(),
            workspace_path: Some(shared_dir_str.clone()),
            ..Default::default()
        })
        .unwrap();
    let m_b = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "assistant-b".into(),
            title: "Task B".into(),
            workspace_path: Some(shared_dir_str.clone()),
            ..Default::default()
        })
        .unwrap();
    let del_a = m_a.delegation.unwrap();
    let del_b = m_b.delegation.unwrap();

    for (del, ws, sess) in [(&del_a, "ws-a", "sess-a"), (&del_b, "ws-b", "sess-b")] {
        assert!(sb
            .store
            .bind_delegation(
                &del.delegation_id,
                DelegationBinding {
                    target_workspace_id: ws,
                    project_workspace_id: None,
                    session_id: sess,
                    turn_id: "turn-1",
                    engine: "Standard",
                    reused_session: false,
                },
            )
            .unwrap());
    }

    assert!(coord
        .transition_delegation(&del_a.delegation_id, DelegationStatus::Running, None)
        .unwrap());
    assert!(coord
        .transition_delegation(&del_b.delegation_id, DelegationStatus::Running, None)
        .unwrap());

    // Age delegation A so patrol also surfaces a stalled_worker alert for del_a.
    let db = rusqlite::Connection::open(sb.root.join("flint_super_agent.db")).unwrap();
    db.execute(
        "UPDATE delegations SET updated_at = '2000-01-01T00:00:00.000Z' WHERE delegation_id = ?1",
        [&del_a.delegation_id],
    )
    .unwrap();

    let surfaced = coord.run_chief_patrol().unwrap();
    assert!(
        surfaced
            .iter()
            .any(|a| a.kind == ProactiveAlertKind::StalledWorker
                && a.dedup_key == format!("stalled_delegation:{}", del_a.delegation_id)),
        "expected stalled_delegation alert"
    );
    assert!(
        surfaced
            .iter()
            .any(|a| a.kind == ProactiveAlertKind::CrossAssistantConflict),
        "expected cross_assistant_conflict alert"
    );
    assert!(
        sb.store
            .list_active_threads(false)
            .unwrap()
            .iter()
            .any(|t| t.status == ActiveThreadStatus::Conflict),
        "expected conflict thread in active_threads"
    );

    // Completing del_a settles the stalled delegation AND drops directory concurrency from 2 -> 1.
    assert!(coord
        .transition_delegation(
            &del_a.delegation_id,
            DelegationStatus::Completed,
            Some("Task A finished"),
        )
        .unwrap());

    let active_alerts = sb
        .store
        .list_alerts(Some(ProactiveAlertStatus::Active))
        .unwrap();
    assert!(
        active_alerts.is_empty(),
        "expected both stalled and dir conflict alerts to auto-close, still active: {active_alerts:?}"
    );
    let unresolved_threads = sb.store.list_active_threads(false).unwrap();
    assert!(
        unresolved_threads
            .iter()
            .all(|t| t.status != ActiveThreadStatus::Conflict),
        "expected conflict thread to be resolved when directory concurrency <= 1: {unresolved_threads:?}"
    );

    // Starting a genuinely new concurrent delegation later must still be able to surface a fresh conflict alert.
    let m_c = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "assistant-a".into(),
            title: "Task C".into(),
            workspace_path: Some(shared_dir_str),
            ..Default::default()
        })
        .unwrap();
    let del_c = m_c.delegation.unwrap();
    assert!(sb
        .store
        .bind_delegation(
            &del_c.delegation_id,
            DelegationBinding {
                target_workspace_id: "ws-c",
                project_workspace_id: None,
                session_id: "sess-c",
                turn_id: "turn-c",
                engine: "Standard",
                reused_session: false,
            },
        )
        .unwrap());
    assert!(coord
        .transition_delegation(&del_c.delegation_id, DelegationStatus::Running, None)
        .unwrap());
    let re_surfaced = coord.run_chief_patrol().unwrap();
    assert!(
        re_surfaced
            .iter()
            .any(|a| a.kind == ProactiveAlertKind::CrossAssistantConflict),
        "a fresh conflict after auto-resolution must not be suppressed by stale cooldown"
    );

    // Cancelling del_c's mission also auto-closes the fresh conflict alert & thread.
    coord.cancel_mission(&m_c.mission.id).unwrap();
    assert!(sb
        .store
        .list_alerts(Some(ProactiveAlertStatus::Active))
        .unwrap()
        .is_empty());
    assert!(sb
        .store
        .list_active_threads(false)
        .unwrap()
        .iter()
        .all(|t| t.status != ActiveThreadStatus::Conflict));
}

#[test]
fn patrol_auto_closes_preexisting_stale_alerts_and_dismiss_cleans_idle_conflict_thread() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));

    let shared_dir = sb.root.join("legacy-stale-dir");
    std::fs::create_dir_all(&shared_dir).unwrap();
    let shared_dir_str = shared_dir.to_string_lossy().into_owned();
    let norm_dir = shared_dir_str
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_string();
    let dir_key = if cfg!(windows) {
        norm_dir.to_ascii_lowercase()
    } else {
        norm_dir
    };
    let thread_id = format!(
        "thr_dir_conflict_{}",
        flint_memory2::text::short_hash(&dir_key, 12)
    );

    // Seed a legacy conflict alert & conflict thread with zero active delegations.
    sb.store
        .upsert_active_thread(&ActiveThreadEntry {
            id: thread_id.clone(),
            title: format!("Concurrent delegations in {shared_dir_str}"),
            assistant_ids: vec!["a".into(), "b".into()],
            item_ids: vec![],
            status: ActiveThreadStatus::Conflict,
            conflict_note: Some("Legacy conflict".into()),
            updated_at: now_rfc3339(),
        })
        .unwrap();
    let legacy_conflict = ProactiveAlert {
        id: "alt_legacy_conflict".into(),
        kind: ProactiveAlertKind::CrossAssistantConflict,
        dedup_key: format!("dir_conflict:{dir_key}:a+b"),
        severity: "warning".into(),
        title: "Legacy conflict".into(),
        summary: "No longer active".into(),
        related_assistant_ids: vec!["a".into(), "b".into()],
        related_item_ids: vec![],
        requires_user_approval: false,
        draft_action: Some(serde_json::json!({
            "action": "align_scope",
            "path": shared_dir_str,
        })),
        status: ProactiveAlertStatus::Active,
        created_at: now_rfc3339(),
        cooldown_until: "2099-01-01T00:00:00.000Z".into(),
    };
    sb.store.upsert_proactive_alert(&legacy_conflict).unwrap();

    // Explicit dismiss on an idle conflict alert resolves its conflict thread too.
    let (updated, resolved_threads) = coord
        .dismiss_alert_with_cleanup("alt_legacy_conflict", None)
        .unwrap();
    assert!(updated);
    assert_eq!(resolved_threads, 1);
    assert!(sb
        .store
        .list_active_threads(false)
        .unwrap()
        .iter()
        .all(|t| t.id != thread_id));

    // Seed a legacy stalled_delegation alert pointing at a non-existent/settled delegation;
    // run_chief_patrol_with_cleanup must auto-close it.
    let legacy_stalled = ProactiveAlert {
        id: "alt_legacy_stalled".into(),
        kind: ProactiveAlertKind::StalledWorker,
        dedup_key: "stalled_delegation:del_finished_yesterday".into(),
        severity: "warning".into(),
        title: "Old stalled delegation".into(),
        summary: "Already done".into(),
        related_assistant_ids: vec!["a".into()],
        related_item_ids: vec![],
        requires_user_approval: false,
        draft_action: Some(serde_json::json!({
            "action": "inspect_delegation",
            "delegationId": "del_finished_yesterday",
        })),
        status: ProactiveAlertStatus::Active,
        created_at: now_rfc3339(),
        cooldown_until: "2099-01-01T00:00:00.000Z".into(),
    };
    sb.store.upsert_proactive_alert(&legacy_stalled).unwrap();

    let (surfaced, auto_resolved) = coord.run_chief_patrol_with_cleanup().unwrap();
    assert!(surfaced.is_empty());
    assert_eq!(auto_resolved, 1);
    assert!(sb
        .store
        .list_alerts(Some(ProactiveAlertStatus::Active))
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn workflow_draft_validates_cycles_persists_and_launches_topologically() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let launched: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let capture = Arc::clone(&launched);
    let coord =
        sb.coord
            .clone()
            .with_delegation_launch_hook(Arc::new(move |record, _path, _mandate| {
                capture.lock().unwrap().push(record.title);
            }));

    // Reject dependency cycles before persisting.
    let cyclic = coord.upsert_workflow_draft(UpsertWorkflowDraftRequest {
        title: "Cyclic plan".into(),
        steps: vec![
            WorkflowDraftStep {
                id: "s1".into(),
                title: "Step 1".into(),
                lead_assistant_id: "assistant-a".into(),
                depends_on_step_ids: vec!["s2".into()],
                ..Default::default()
            },
            WorkflowDraftStep {
                id: "s2".into(),
                title: "Step 2".into(),
                lead_assistant_id: "assistant-b".into(),
                depends_on_step_ids: vec!["s1".into()],
                ..Default::default()
            },
        ],
        ..Default::default()
    });
    assert!(cyclic.is_err());

    // Persist a fork-join DAG where steps are provided out of topological order.
    let draft = coord
        .upsert_workflow_draft(UpsertWorkflowDraftRequest {
            title: "Refactor & verify".into(),
            summary: Some("Research first, then parallel impl, then review".into()),
            source: Some("chief".into()),
            steps: vec![
                WorkflowDraftStep {
                    id: "join".into(),
                    title: "Final verification".into(),
                    lead_assistant_id: "assistant-b".into(),
                    depends_on_step_ids: vec!["branch_a".into(), "branch_b".into()],
                    readonly: true,
                    ..Default::default()
                },
                WorkflowDraftStep {
                    id: "branch_a".into(),
                    title: "Backend change".into(),
                    lead_assistant_id: "assistant-a".into(),
                    depends_on_step_ids: vec!["root".into()],
                    ..Default::default()
                },
                WorkflowDraftStep {
                    id: "branch_b".into(),
                    title: "Frontend change".into(),
                    lead_assistant_id: "assistant-b".into(),
                    depends_on_step_ids: vec!["root".into()],
                    ..Default::default()
                },
                WorkflowDraftStep {
                    id: "root".into(),
                    title: "Initial audit".into(),
                    lead_assistant_id: "assistant-a".into(),
                    depends_on_step_ids: vec![],
                    readonly: true,
                    ..Default::default()
                },
            ],
            ..Default::default()
        })
        .unwrap();

    let overview = coord.overview().await.unwrap();
    assert_eq!(overview.workflow_drafts.len(), 1);
    assert_eq!(overview.workflow_drafts[0].id, draft.id);
    assert_eq!(overview.workflow_drafts[0].source, "chief");

    // Launch topologically: only the root starts immediately; downstream steps stay planned.
    let result = coord.launch_workflow_draft(&draft.id).unwrap();
    assert_eq!(result.draft.status, WorkflowDraftStatus::Launched);
    assert_eq!(result.missions.len(), 4);
    assert!(result
        .missions
        .iter()
        .all(|m| m.workflow_id.as_deref() == Some(result.workflow_id.as_str())));
    assert_eq!(result.missions[0].title, "Initial audit");
    assert_eq!(result.missions[0].status, MissionStatus::Running);
    assert_eq!(result.missions[3].title, "Final verification");
    assert_eq!(result.missions[3].status, MissionStatus::Planned);
    assert_eq!(result.missions[3].depends_on_mission_ids.len(), 2);
    assert_eq!(launched.lock().unwrap().as_slice(), &["Initial audit"]);

    // Once launched, draft disappears from active draft list in overview.
    let after = coord.overview().await.unwrap();
    assert!(after.workflow_drafts.is_empty());

    // Discard test on a fresh draft.
    let temp_draft = coord
        .upsert_workflow_draft(UpsertWorkflowDraftRequest {
            title: "Discardable".into(),
            steps: vec![WorkflowDraftStep {
                id: "only".into(),
                title: "One step".into(),
                lead_assistant_id: "assistant-a".into(),
                ..Default::default()
            }],
            ..Default::default()
        })
        .unwrap();
    assert!(coord.discard_workflow_draft(&temp_draft.id).unwrap());
    assert!(!coord.discard_workflow_draft(&temp_draft.id).unwrap());
}

#[test]
fn select_reusable_assistant_session_matches_cjk_and_english_and_skips_archived_or_oversized() {
    let sessions = vec![
        AssistantSessionSummary {
            session_id: "sess-archived".into(),
            title: "更新中转站配置".into(),
            status: "archived".into(),
            turn_count: 8,
            last_active_at: 900,
            ..Default::default()
        },
        AssistantSessionSummary {
            session_id: "sess-giant".into(),
            title: "中转站长期维护".into(),
            status: "active".into(),
            turn_count: AUTO_REUSE_MAX_TURNS + 20,
            last_active_at: 850,
            ..Default::default()
        },
        AssistantSessionSummary {
            session_id: "sess-relay".into(),
            title: "清理多余镜像和备份并保留中转站".into(),
            status: "active".into(),
            turn_count: 18,
            last_active_at: 800,
            ..Default::default()
        },
        AssistantSessionSummary {
            session_id: "sess-seo".into(),
            title: "acme-shop website SEO audit".into(),
            status: "active".into(),
            turn_count: 12,
            last_active_at: 700,
            ..Default::default()
        },
    ];

    let matched_cjk = select_reusable_assistant_session(
        &sessions,
        "更新中转站",
        "继续在原有中转站窗口拉取最新镜像并重启服务",
    )
    .expect("should match active relay session");
    assert_eq!(matched_cjk.session_id, "sess-relay");

    let matched_en =
        select_reusable_assistant_session(&sessions, "Check acme-shop rankings", "review sitemap")
            .expect("should match English keyword session");
    assert_eq!(matched_en.session_id, "sess-seo");

    assert!(
        select_reusable_assistant_session(&sessions, "写一篇旅行游记", "周末去海边拍照").is_none(),
        "unrelated mission must not reuse an existing session"
    );

    let generic_and_stopword_sessions = vec![
        AssistantSessionSummary {
            session_id: "sess-generic-zh".into(),
            title: "新建对话".into(),
            status: "active".into(),
            turn_count: 3,
            last_active_at: 950,
            ..Default::default()
        },
        AssistantSessionSummary {
            session_id: "sess-short-verb".into(),
            title: "更新".into(),
            status: "active".into(),
            turn_count: 4,
            last_active_at: 940,
            ..Default::default()
        },
        AssistantSessionSummary {
            session_id: "sess-stopword-en".into(),
            title: "check weather forecast".into(),
            status: "active".into(),
            turn_count: 5,
            last_active_at: 930,
            ..Default::default()
        },
    ];
    assert!(
        select_reusable_assistant_session(
            &generic_and_stopword_sessions,
            "Check deployment logs",
            "review server status"
        )
        .is_none(),
        "generic English stopwords like check/review/server must not trigger false reuse"
    );
    assert!(
        select_reusable_assistant_session(
            &generic_and_stopword_sessions,
            "更新账单并修复排版",
            "在新建对话里检查一下任务问题"
        )
        .is_none(),
        "generic titles and filler CJK action words must not trigger false reuse"
    );
}

#[test]
fn delegation_and_workflow_draft_preserve_session_reuse_intent_and_binding() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let launched: Arc<Mutex<Vec<(DelegationRecord, WorkerMandate)>>> =
        Arc::new(Mutex::new(Vec::new()));
    let captured = Arc::clone(&launched);
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(move |delegation, _path, mandate| {
            captured.lock().unwrap().push((delegation, mandate));
        }));

    let direct = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "assistant-relay".into(),
            title: "更新中转站".into(),
            summary: Some("沿用历史中转站窗口完成镜像升级".into()),
            target_session_id: Some("  sess-relay-001  ".into()),
            session_policy: Some(SessionReusePolicy::Reuse),
            ..Default::default()
        })
        .unwrap();
    let del = direct.delegation.expect("delegation created");
    {
        let items = launched.lock().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].1.target_session_id.as_deref(), Some("sess-relay-001"));
        assert_eq!(items[0].1.session_policy, Some(SessionReusePolicy::Reuse));
    }

    assert!(coord
        .store()
        .bind_delegation(
            &del.delegation_id,
            DelegationBinding {
                target_workspace_id: "ws-relay",
                project_workspace_id: None,
                session_id: "sess-relay-001",
                turn_id: "turn-reused-1",
                engine: "Standard",
                reused_session: true,
            },
        )
        .unwrap());
    let reloaded = coord
        .store()
        .get_delegation(&del.delegation_id)
        .unwrap()
        .unwrap();
    assert!(reloaded.reused_session);
    assert_eq!(reloaded.session_id.as_deref(), Some("sess-relay-001"));

    // Workflow draft step should also round-trip targetSessionId & sessionPolicy through launch.
    let draft = coord
        .upsert_workflow_draft(UpsertWorkflowDraftRequest {
            title: "中转站例行更新".into(),
            steps: vec![WorkflowDraftStep {
                id: "update".into(),
                title: "拉取镜像并验证".into(),
                lead_assistant_id: "assistant-relay".into(),
                target_session_id: Some("sess-relay-001".into()),
                session_policy: Some(SessionReusePolicy::Auto),
                ..Default::default()
            }],
            ..Default::default()
        })
        .unwrap();
    assert_eq!(
        draft.steps[0].target_session_id.as_deref(),
        Some("sess-relay-001")
    );
    assert_eq!(draft.steps[0].session_policy, Some(SessionReusePolicy::Auto));

    coord.launch_workflow_draft(&draft.id).unwrap();
    let items = launched.lock().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[1].1.target_session_id.as_deref(), Some("sess-relay-001"));
    assert_eq!(items[1].1.session_policy, Some(SessionReusePolicy::Auto));
}

#[test]
fn detects_terminal_provider_and_quota_errors_without_false_positives() {
    assert_eq!(
        detect_terminal_provider_error(
            "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 167h58m43s."
        ),
        Some("provider_quota_reached")
    );
    assert_eq!(
        detect_terminal_provider_error("Individual quota reached. Resets in 3h16m."),
        Some("provider_quota_reached")
    );
    assert_eq!(
        detect_terminal_provider_error(
            "You have exceeded your current quota, please check your plan and billing details."
        ),
        Some("provider_quota_reached")
    );
    assert_eq!(
        detect_terminal_provider_error("Error: HTTP 429 rate limit exceeded"),
        Some("provider_quota_reached")
    );
    assert_eq!(
        detect_terminal_provider_error("❌ Authentication failed: invalid API key"),
        Some("provider_error_banner")
    );

    // Legitimate reports that mention quota strings must NOT be false-positived.
    assert_eq!(
        detect_terminal_provider_error(
            "## Audit Summary\nWe inspected the codebase and found that Individual quota reached is handled in history_seed.rs."
        ),
        None
    );
    assert_eq!(
        detect_terminal_provider_error(
            "Found 3 occurrences of 'Individual quota reached' in unit tests."
        ),
        None
    );
    assert_eq!(
        detect_terminal_provider_error(
            "Completed read-only audit of host lifecycle and release scripts."
        ),
        None
    );
}

#[tokio::test]
async fn record_worker_handoff_downgrades_quota_exhaustion_response_to_failed() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let dispatched = sb
        .coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Assistant),
            lead_assistant_id: "research-lead".into(),
            title: "Audit host lifecycle".into(),
            summary: Some("Read-only audit".into()),
            kind: Some(MissionKind::Solo),
            template_ids: vec!["researcher".into()],
            ..Default::default()
        })
        .unwrap();
    let worker_id = dispatched.workers[0].id.clone();
    sb.start(&worker_id);

    let approval = sb
        .coord
        .record_worker_handoff(
            WorkerHandoff {
                worker_id: worker_id.clone(),
                summary: "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 167h58m43s.".into(),
                outcome: None,
                ..Default::default()
            },
            None,
        )
        .await
        .expect("handoff recorded");

    assert_eq!(approval.kind, ApprovalKind::Escalation);
    assert!(approval.title.contains("Worker failed"));
    let settled = sb.coord.store().get_worker(&worker_id).unwrap().unwrap();
    assert_eq!(settled.status, WorkerRunStatus::Failed);
    let handoff = settled.handoff.expect("handoff persisted");
    assert_eq!(handoff.outcome, Some(HandoffOutcome::Failed));
    assert!(handoff
        .pitfalls
        .iter()
        .any(|p| p.contains("provider_quota_reached")));
}

#[test]
fn dispatch_and_workflow_draft_propagate_reasoning_effort_service_tier_fast_mode_and_preset() {
    use crate::{
        normalize_reasoning_effort, normalize_service_tier, resolve_effective_fast_mode,
    };
    assert_eq!(normalize_reasoning_effort(Some("  MAX ")), Some("max".into()));
    assert_eq!(
        normalize_service_tier(Some("ultra fast"), None),
        Some("priority".into())
    );
    assert_eq!(
        normalize_service_tier(Some("ultra_fast"), None),
        Some("priority".into())
    );
    assert_eq!(normalize_service_tier(None, Some(true)), Some("priority".into()));
    assert_eq!(
        resolve_effective_fast_mode(Some("ultra-fast"), None),
        Some(true)
    );
    assert_eq!(
        resolve_effective_fast_mode(Some("default"), None),
        Some(false)
    );

    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let dispatched = sb
        .coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Assistant),
            lead_assistant_id: "coder-lead".into(),
            title: "Fix compaction with max reasoning and ultra fast".into(),
            summary: Some("Verify native dispatch execution controls".into()),
            kind: Some(MissionKind::Solo),
            template_ids: vec!["researcher".into()],
            model_id: Some("gpt-6.2-astra-2".into()),
            reasoning_effort: Some("MAX".into()),
            service_tier: Some("ultra_fast".into()),
            fast_mode: None,
            preset_id: Some("freehand".into()),
            ..Default::default()
        })
        .unwrap();

    let mandate = &dispatched.workers[0].mandate;
    assert_eq!(mandate.model_id.as_deref(), Some("gpt-6.2-astra-2"));
    assert_eq!(mandate.reasoning_effort.as_deref(), Some("max"));
    assert_eq!(mandate.service_tier.as_deref(), Some("priority"));
    assert_eq!(mandate.fast_mode, Some(true));
    assert_eq!(mandate.preset_id.as_deref(), Some("freehand"));

    // Verify WorkflowDraftStep preserves and normalizes the same fields.
    let draft = sb
        .coord
        .upsert_workflow_draft(UpsertWorkflowDraftRequest {
            title: "Max reasoning workflow".into(),
            steps: vec![WorkflowDraftStep {
                id: "s1".into(),
                title: "Deep fix".into(),
                lead_assistant_id: "coder-lead".into(),
                model_id: Some("gpt-6.2-astra-2".into()),
                reasoning_effort: Some("Max".into()),
                service_tier: Some("ultra fast".into()),
                fast_mode: Some(true),
                preset_id: Some("code".into()),
                ..Default::default()
            }],
            ..Default::default()
        })
        .unwrap();
    assert_eq!(draft.steps[0].reasoning_effort.as_deref(), Some("max"));
    assert_eq!(draft.steps[0].service_tier.as_deref(), Some("priority"));
    assert_eq!(draft.steps[0].fast_mode, Some(true));
    assert_eq!(draft.steps[0].preset_id.as_deref(), Some("code"));
}

// ---------------------------------------------------------------------------
// Wake-job settlement gating: a delegation whose turn ends while its session
// still runs wake_on_complete background jobs must park in Waiting instead of
// settling Completed, and must only release downstream after the wakeup turn.
// ---------------------------------------------------------------------------

struct FakeWakeProbe {
    jobs: std::sync::Mutex<std::collections::HashMap<String, Vec<String>>>,
    cancelled: std::sync::Mutex<Vec<String>>,
}

impl FakeWakeProbe {
    fn with_jobs(jobs: &[(&str, &[&str])]) -> Arc<Self> {
        Arc::new(Self {
            jobs: std::sync::Mutex::new(
                jobs.iter()
                    .map(|(session, ids)| {
                        (
                            session.to_string(),
                            ids.iter().map(|id| id.to_string()).collect::<Vec<_>>(),
                        )
                    })
                    .collect(),
            ),
            cancelled: std::sync::Mutex::new(Vec::new()),
        })
    }

    fn clear_session(&self, session: &str) {
        self.jobs.lock().unwrap().remove(session);
    }

    fn cancelled(&self) -> Vec<String> {
        self.cancelled.lock().unwrap().clone()
    }
}

impl SessionWakeJobProbe for FakeWakeProbe {
    fn active_wake_jobs(&self, session_id: &str) -> Vec<String> {
        self.jobs
            .lock()
            .unwrap()
            .get(session_id)
            .cloned()
            .unwrap_or_default()
    }

    fn cancel_session_jobs(&self, session_id: &str) {
        self.cancelled.lock().unwrap().push(session_id.to_string());
        self.jobs.lock().unwrap().remove(session_id);
    }
}

fn dispatch_upstream_downstream(
    coord: &SuperAgentCoordinator,
    launched: &Mutex<Vec<String>>,
) -> (DelegationRecord, DelegationRecord) {
    let upstream = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "assistant-a".into(),
            title: "Build prototype".into(),
            ..Default::default()
        })
        .unwrap();
    let downstream = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "assistant-b".into(),
            title: "Review prototype".into(),
            depends_on_mission_ids: vec![upstream.mission.id.clone()],
            ..Default::default()
        })
        .unwrap();
    assert_eq!(launched.lock().unwrap().len(), 1);
    (upstream.delegation.unwrap(), downstream.delegation.unwrap())
}

fn bind_session(store: &SuperAgentStore, delegation_id: &str, session: &str) {
    assert!(store
        .bind_delegation(
            delegation_id,
            DelegationBinding {
                target_workspace_id: "ws",
                project_workspace_id: None,
                session_id: session,
                turn_id: "turn",
                engine: "standard",
                reused_session: false,
            },
        )
        .unwrap());
}

#[test]
fn turn_end_with_active_wake_job_defers_settlement_and_holds_downstream() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let launched = Arc::new(Mutex::new(Vec::new()));
    let probe = FakeWakeProbe::with_jobs(&[("sess-a", &["job_1", "job_2"])]);
    let coord = sb
        .coord
        .clone()
        .with_session_probe(probe.clone())
        .with_delegation_launch_hook({
            let launched = Arc::clone(&launched);
            Arc::new(move |record, _path, _mandate| {
                launched.lock().unwrap().push(record.mission_id);
            })
        });
    let (upstream_del, _down_del) = dispatch_upstream_downstream(&coord, &launched);
    bind_session(&sb.store, &upstream_del.delegation_id, "sess-a");

    let settlement = coord
        .settle_delegation_turn(
            &upstream_del.delegation_id,
            DelegationStatus::Completed,
            Some("Turn one report"),
        )
        .unwrap();
    assert_eq!(
        settlement,
        crate::DelegationSettlement::DeferredToBackgroundJobs {
            job_ids: vec!["job_1".into(), "job_2".into()]
        }
    );

    let deferred = sb
        .store
        .get_delegation(&upstream_del.delegation_id)
        .unwrap()
        .unwrap();
    assert_eq!(deferred.status, DelegationStatus::Waiting);
    let report = deferred.last_report.as_deref().unwrap();
    assert!(report.starts_with("Turn one report"), "report: {report}");
    assert!(report.contains("job_1") && report.contains("job_2"));

    // Mission stays active and downstream stays queued: no early release.
    let mission = sb.store.get_mission(&deferred.mission_id).unwrap().unwrap();
    assert_eq!(mission.status, MissionStatus::Running);
    assert_eq!(launched.lock().unwrap().len(), 1);
    let downstream_rows = sb.store.claim_runnable_delegations("test-epoch").unwrap();
    assert!(downstream_rows.is_empty(), "downstream must stay queued");
}

#[test]
fn deferred_delegation_settles_and_releases_downstream_after_wake_jobs_close() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let launched = Arc::new(Mutex::new(Vec::new()));
    let probe = FakeWakeProbe::with_jobs(&[("sess-a", &["job_1"])]);
    let coord = sb
        .coord
        .clone()
        .with_session_probe(probe.clone())
        .with_delegation_launch_hook({
            let launched = Arc::clone(&launched);
            Arc::new(move |record, _path, _mandate| {
                launched.lock().unwrap().push(record.mission_id);
            })
        });
    let (upstream_del, down_del) = dispatch_upstream_downstream(&coord, &launched);
    bind_session(&sb.store, &upstream_del.delegation_id, "sess-a");
    assert_eq!(
        coord
            .settle_delegation_turn(
                &upstream_del.delegation_id,
                DelegationStatus::Completed,
                Some("Turn one report"),
            )
            .unwrap(),
        crate::DelegationSettlement::DeferredToBackgroundJobs {
            job_ids: vec!["job_1".into()]
        }
    );

    // A new wake job appearing during the wakeup turn re-defers.
    probe.clear_session("sess-a");
    probe
        .jobs
        .lock()
        .unwrap()
        .insert("sess-a".into(), vec!["job_2".into()]);
    assert!(!coord
        .settle_deferred_delegation(&upstream_del.delegation_id)
        .unwrap());
    assert_eq!(
        sb.store
            .get_delegation(&upstream_del.delegation_id)
            .unwrap()
            .unwrap()
            .status,
        DelegationStatus::Waiting
    );

    // Wake jobs closed (and the wakeup turn settled): settlement releases the
    // downstream mission (schedule() claims and launches it).
    probe.clear_session("sess-a");
    assert!(coord
        .settle_deferred_delegation(&upstream_del.delegation_id)
        .unwrap());
    let settled = sb
        .store
        .get_delegation(&upstream_del.delegation_id)
        .unwrap()
        .unwrap();
    assert_eq!(settled.status, DelegationStatus::Completed);
    // The waiting marker is stripped: the final report is the turn report.
    assert_eq!(settled.last_report.as_deref(), Some("Turn one report"));
    assert_eq!(launched.lock().unwrap().as_slice(), &[
        upstream_del.mission_id.clone(),
        down_del.mission_id.clone()
    ]);
    let unlocked = sb
        .store
        .get_delegation(&down_del.delegation_id)
        .unwrap()
        .unwrap();
    assert_eq!(unlocked.status, DelegationStatus::Starting);
}

#[test]
fn deferred_settlement_ignores_non_waiting_delegations_and_unknown_ids() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let launched = Arc::new(Mutex::new(Vec::new()));
    let probe = FakeWakeProbe::with_jobs(&[]);
    let coord = sb
        .coord
        .clone()
        .with_session_probe(probe.clone())
        .with_delegation_launch_hook({
            let launched = Arc::clone(&launched);
            Arc::new(move |record, _path, _mandate| {
                launched.lock().unwrap().push(record.mission_id);
            })
        });
    let (upstream_del, _down_del) = dispatch_upstream_downstream(&coord, &launched);
    // No wake jobs at all: Completed settles immediately (non-wake jobs never
    // block settlement, mirrored daemon-side by the probe's filter).
    bind_session(&sb.store, &upstream_del.delegation_id, "sess-a");
    assert_eq!(
        coord
            .settle_delegation_turn(
                &upstream_del.delegation_id,
                DelegationStatus::Completed,
                Some("Done"),
            )
            .unwrap(),
        crate::DelegationSettlement::Settled
    );
    // Settled delegations and unknown ids are untouched by the re-settlement.
    assert!(!coord
        .settle_deferred_delegation(&upstream_del.delegation_id)
        .unwrap());
    assert!(!coord.settle_deferred_delegation("dlg_missing").unwrap());
}

#[test]
fn unbound_delegation_settles_without_gating_and_cancel_releases_waiting() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let launched = Arc::new(Mutex::new(Vec::new()));
    let probe = FakeWakeProbe::with_jobs(&[("sess-x", &["job_1"])]);
    let coord = sb
        .coord
        .clone()
        .with_session_probe(probe.clone())
        .with_delegation_launch_hook({
            let launched = Arc::clone(&launched);
            Arc::new(move |record, _path, _mandate| {
                launched.lock().unwrap().push(record.mission_id);
            })
        });
    let (upstream_del, _down_del) = dispatch_upstream_downstream(&coord, &launched);
    // Session not bound yet (spawn failure path): no gating is possible.
    assert_eq!(
        coord
            .settle_delegation_turn(
                &upstream_del.delegation_id,
                DelegationStatus::Completed,
                Some("Turn report"),
            )
            .unwrap(),
        crate::DelegationSettlement::Settled
    );

    // A waiting delegation is cancellable: no deadlock, jobs torn down.
    let waiting = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "assistant-c".into(),
            title: "Deferred task".into(),
            ..Default::default()
        })
        .unwrap()
        .delegation
        .unwrap();
    bind_session(&sb.store, &waiting.delegation_id, "sess-x");
    assert!(sb
        .store
        .defer_delegation_to_waiting(&waiting.delegation_id, "waiting on job_1")
        .unwrap());
    assert!(coord
        .transition_delegation(
            &waiting.delegation_id,
            DelegationStatus::Cancelled,
            Some("user cancelled"),
        )
        .unwrap());
    assert_eq!(
        sb.store
            .get_delegation(&waiting.delegation_id)
            .unwrap()
            .unwrap()
            .status,
        DelegationStatus::Cancelled
    );
    // The probe's cancel contract: dropping the session's jobs unblocks the
    // wait (the daemon cascade is wired in the flint_native stop handler).
    probe.cancel_session_jobs("sess-x");
    assert!(probe.active_wake_jobs("sess-x").is_empty());
    assert_eq!(probe.cancelled(), vec!["sess-x".to_string()]);
}

#[test]
fn bg_job_projection_stays_backward_compatible_with_old_json() {
    let old = serde_json::json!({
        "delegationId": "dlg_old",
        "missionId": "m0",
        "targetAssistantId": "lead",
        "status": "running",
        "title": "legacy row",
        "summary": "s",
        "createdAt": "2026-01-01T00:00:00Z",
        "updatedAt": "2026-01-01T00:00:00Z"
    });
    let record: DelegationRecord = serde_json::from_value(old)
        .expect("stored JSON without activeJobs must still deserialize");
    assert!(record.active_jobs.is_empty(), "missing projection defaults to empty");

    let progress: crate::DelegationProgress =
        serde_json::from_value(serde_json::json!({ "roundIndex": 3 })).unwrap();
    assert_eq!(progress.wake_count, 0, "missing wakeCount defaults to 0");

    let progress: crate::DelegationProgress =
        serde_json::from_value(serde_json::json!({ "wakeCount": 4 })).unwrap();
    assert_eq!(progress.wake_count, 4);

    // Empty active_jobs is omitted from the wire view to keep payloads tight.
    let wire = serde_json::to_value(&record).unwrap();
    assert!(wire.get("activeJobs").is_none());
}

fn bg_job_sandbox() -> (Sandbox, SuperAgentCoordinator, String) {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));
    let d = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "lead".into(),
            title: "bg job lane".into(),
            ..Default::default()
        })
        .unwrap()
        .delegation
        .unwrap();
    // Running/completed transitions require a bound session (store gate).
    assert!(sb
        .store
        .bind_delegation(
            &d.delegation_id,
            DelegationBinding {
                target_workspace_id: "workspace",
                project_workspace_id: None,
                session_id: "bg-job-session",
                turn_id: "bound",
                engine: "Standard",
                reused_session: true,
            }
        )
        .unwrap());
    assert!(coord
        .transition_delegation(&d.delegation_id, DelegationStatus::Running, None)
        .unwrap());
    (sb, coord, d.delegation_id)
}

fn bg_job_input(delegation_id: &str, job: DelegationActiveJobView) -> DelegationBgJobPatrolInput {
    DelegationBgJobPatrolInput {
        delegation_id: delegation_id.to_string(),
        jobs: vec![job],
        ..Default::default()
    }
}

fn running_bg_job(job_id: &str, silent_secs: u64) -> DelegationActiveJobView {
    DelegationActiveJobView {
        job_id: job_id.to_string(),
        title: "cargo test".into(),
        status: "running".into(),
        last_output_line: Some("Compiling flint-super-agent v1.2.1".into()),
        started_at: "2026-01-01T00:00:00Z".into(),
        silent_secs,
        ..Default::default()
    }
}

#[test]
fn bg_job_patrol_surfaces_idempotently_and_auto_resolves_on_resume_or_exit() {
    let (sb, coord, delegation_id) = bg_job_sandbox();
    let stalled = bg_job_input(&delegation_id, running_bg_job("job_long", 200));

    let first = coord.patrol_active_bg_jobs(&[stalled.clone()]).unwrap();
    assert_eq!(first.surfaced_alerts.len(), 1);
    let alert = &first.surfaced_alerts[0];
    assert_eq!(alert.kind, ProactiveAlertKind::StalledBgJob);
    assert_eq!(
        alert.dedup_key,
        format!("stalled_bg_job:{delegation_id}:job_long")
    );
    assert_eq!(alert.related_assistant_ids, vec!["lead".to_string()]);
    assert!(
        alert.summary.contains("no output for 200s")
            && alert.summary.contains("Compiling flint-super-agent"),
        "summary must carry the silence duration and tail line: {}",
        alert.summary
    );

    let again = coord.patrol_active_bg_jobs(&[stalled.clone()]).unwrap();
    assert!(again.surfaced_alerts.is_empty(), "unchanged snapshots dedupe");
    assert_eq!(again.auto_resolved, 0);

    let mut resumed = stalled.clone();
    resumed.jobs[0].silent_secs = 0;
    let resumed = coord.patrol_active_bg_jobs(&[resumed]).unwrap();
    assert_eq!(resumed.auto_resolved, 1, "fresh output closes the stale alert");
    assert_eq!(resumed.surfaced_alerts.len(), 0);
    assert!(sb
        .store
        .list_alerts(Some(ProactiveAlertStatus::Active))
        .unwrap()
        .is_empty());

    // A genuinely new stall after auto-resolution surfaces again immediately.
    let resurfaced = coord.patrol_active_bg_jobs(&[stalled]).unwrap();
    assert_eq!(resurfaced.surfaced_alerts.len(), 1);

    // Once the job exits, the snapshot no longer demands the alert.
    let mut exited = bg_job_input(&delegation_id, running_bg_job("job_long", 0));
    exited.jobs[0].status = "completed".into();
    let closed = coord.patrol_active_bg_jobs(&[exited]).unwrap();
    assert_eq!(closed.auto_resolved, 1);
    assert!(sb
        .store
        .list_alerts(Some(ProactiveAlertStatus::Active))
        .unwrap()
        .is_empty());
}

#[test]
fn bg_job_patrol_failure_alerts_are_idempotent_and_clear_on_recovery() {
    let (sb, coord, delegation_id) = bg_job_sandbox();
    let mut failing = bg_job_input(
        &delegation_id,
        DelegationActiveJobView {
            job_id: "job_f".into(),
            title: "unit tests".into(),
            status: "failed".into(),
            ..Default::default()
        },
    );
    failing.recent_consecutive_failures = 2;

    let first = coord.patrol_active_bg_jobs(&[failing.clone()]).unwrap();
    assert_eq!(first.surfaced_alerts.len(), 1);
    assert_eq!(
        first.surfaced_alerts[0].dedup_key,
        format!("stalled_bg_job:failures:{delegation_id}")
    );
    assert!(first.surfaced_alerts[0].summary.contains("unit tests"));

    let again = coord.patrol_active_bg_jobs(&[failing.clone()]).unwrap();
    assert!(again.surfaced_alerts.is_empty(), "failure alerts dedupe");

    failing.recent_consecutive_failures = 0;
    let recovered = coord.patrol_active_bg_jobs(&[failing]).unwrap();
    assert_eq!(recovered.auto_resolved, 1, "a healthy round clears the alert");
    assert!(sb
        .store
        .list_alerts(Some(ProactiveAlertStatus::Active))
        .unwrap()
        .is_empty());
}

#[test]
fn bg_job_patrol_thresholds_are_parameter_configurable() {
    let (_sb, coord, delegation_id) = bg_job_sandbox();
    let job = |silent_secs| {
        bg_job_input(&delegation_id, running_bg_job("job_t", silent_secs))
    };
    let lax = coord
        .patrol_active_bg_jobs_with_config(
            &[job(300)],
            BgJobPatrolConfig {
                stalled_silent_threshold_secs: 600,
                ..Default::default()
            },
        )
        .unwrap();
    assert!(lax.surfaced_alerts.is_empty() && lax.auto_resolved == 0);

    let strict = coord
        .patrol_active_bg_jobs_with_config(
            &[job(300)],
            BgJobPatrolConfig {
                stalled_silent_threshold_secs: 60,
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(strict.surfaced_alerts.len(), 1);
}

#[test]
fn bg_job_stall_alerts_close_once_the_delegation_settles() {
    let (sb, coord, delegation_id) = bg_job_sandbox();
    let stalled = bg_job_input(&delegation_id, running_bg_job("job_long", 999));
    assert_eq!(
        coord.patrol_active_bg_jobs(&[stalled]).unwrap().surfaced_alerts.len(),
        1
    );
    assert!(coord
        .transition_delegation(&delegation_id, DelegationStatus::Completed, None)
        .unwrap());
    let active = sb.store.list_alerts(Some(ProactiveAlertStatus::Active)).unwrap();
    assert!(
        !active.iter().any(|a| a.kind == ProactiveAlertKind::StalledBgJob),
        "delegation settlement must auto-close its background-job alerts: {active:?}"
    );
}

#[tokio::test]
async fn bg_job_overview_projection_attaches_sanitized_jobs() {
    let (_sb, coord, delegation_id) = bg_job_sandbox();
    let mut job = running_bg_job("job_overview", 5);
    job.last_output_line = Some("x".repeat(600));
    let overview = coord
        .overview_with_bg_jobs(None, &[bg_job_input(&delegation_id, job)])
        .await
        .unwrap();
    let record = overview
        .delegations
        .iter()
        .find(|d| d.delegation_id == delegation_id)
        .expect("delegation is part of the overview");
    assert_eq!(record.active_jobs.len(), 1);
    assert_eq!(record.active_jobs[0].job_id, "job_overview");
    let line = record.active_jobs[0].last_output_line.as_deref().unwrap();
    assert!(
        line.chars().count() <= 241,
        "wire projection carries the clamped tail line only"
    );
    // And a projection without snapshots leaves delegations untouched.
    let plain = coord.overview_with_bg_jobs(None, &[]).await.unwrap();
    assert!(plain.delegations.iter().all(|d| d.active_jobs.is_empty()));
}

// ============================================================================
// Wave 1 Tests: Write-Scope Snapshot Hard Interception, Verify Gate,
// Plan Freeze, Clean Redo, Review Back-Edges & Dual Circuit Breaker, MIGRATE_V11
// ============================================================================

fn init_temp_git_repo() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    let run = |args: &[&str]| {
        let status = flint_host_paths::create_command("git")
            .args(args)
            .current_dir(dir.path())
            .status()
            .unwrap();
        assert!(status.success(), "git {:?} failed", args);
    };
    run(&["init", "--quiet"]);
    run(&["config", "user.name", "Flint Test"]);
    run(&["config", "user.email", "test@flint.local"]);
    std::fs::create_dir_all(dir.path().join("src")).unwrap();
    std::fs::write(dir.path().join("src/allowed.rs"), "pub fn ok() {}\n").unwrap();
    std::fs::write(dir.path().join("src/secret.rs"), "pub fn nope() {}\n").unwrap();
    std::fs::write(dir.path().join("a.txt"), "alpha\n").unwrap();
    std::fs::write(dir.path().join("preexisting.txt"), "base\n").unwrap();
    run(&["add", "."]);
    run(&["commit", "--quiet", "-m", "initial"]);
    dir
}

#[test]
fn write_scope_allows_and_audit_distinguishes_out_of_scope_and_forbidden() {
    use crate::store::write_scope::WriteScope;

    let scope =
        WriteScope::validate_paths(&["src/**".into()], &["src/secret.rs".into()]).unwrap();
    assert!(scope.allows("src/allowed.rs", false).unwrap());
    assert!(!scope.allows("src/secret.rs", false).unwrap());
    assert!(!scope.allows("docs/readme.md", false).unwrap());

    let audit = scope
        .audit_changed_paths(
            &[
                "src/allowed.rs".into(),
                "src/secret.rs".into(),
                "docs/readme.md".into(),
            ],
            false,
        )
        .unwrap();
    assert!(!audit.passed);
    assert_eq!(audit.violations.len(), 2);
    assert!(audit.violations.iter().any(|v| {
        v.path == "src/secret.rs"
            && v.kind == crate::WriteScopeViolationKind::HitForbiddenPath
            && v.rule.as_deref() == Some("src/secret.rs")
    }));
    assert!(audit.violations.iter().any(|v| {
        v.path == "docs/readme.md"
            && v.kind == crate::WriteScopeViolationKind::OutOfAllowedScope
    }));
}

#[test]
fn git_tree_snapshot_ignores_untouched_dirty_files_and_catches_new_modified_committed_and_renamed() {
    let repo = init_temp_git_repo();
    let run = |args: &[&str]| {
        let status = flint_host_paths::create_command("git")
            .args(args)
            .current_dir(repo.path())
            .status()
            .unwrap();
        assert!(status.success(), "git {:?} failed", args);
    };

    // Pre-existing dirty file (tracked modification) and untracked file.
    std::fs::write(repo.path().join("preexisting.txt"), "dirty-before\n").unwrap();
    std::fs::write(repo.path().join("untouched_new.txt"), "untracked-before\n").unwrap();
    let baseline = crate::capture_git_tree_snapshot(repo.path()).unwrap();

    // Zero new changes -> empty diff!
    let empty = crate::diff_changed_paths_since(repo.path(), Some(&baseline)).unwrap();
    assert!(
        empty.is_empty(),
        "untouched baseline dirty files must not appear: {empty:?}"
    );

    // Further modify a pre-existing dirty file, add a new file, rename a.txt -> b.txt,
    // and commit committed.txt.
    std::fs::write(repo.path().join("preexisting.txt"), "dirty-after-worker\n").unwrap();
    std::fs::write(repo.path().join("src/extra.rs"), "pub fn extra() {}\n").unwrap();
    run(&["mv", "a.txt", "b.txt"]);
    std::fs::write(repo.path().join("committed.txt"), "committed\n").unwrap();
    run(&["add", "committed.txt"]);
    run(&["commit", "--quiet", "-m", "worker commit"]);

    let changed = crate::diff_changed_paths_since(repo.path(), Some(&baseline)).unwrap();
    assert!(
        !changed.contains(&"untouched_new.txt".to_string()),
        "untouched baseline untracked file must remain excluded: {changed:?}"
    );
    for expected in [
        "preexisting.txt",
        "src/extra.rs",
        "a.txt",
        "b.txt",
        "committed.txt",
    ] {
        assert!(
            changed.contains(&expected.to_string()),
            "expected {expected} in {changed:?}"
        );
    }
}

#[tokio::test]
async fn worker_handoff_hard_rejects_write_scope_violation_and_ignores_baseline_dirty() {
    struct SnapshotMergeExecutor;
    #[async_trait::async_trait]
    impl MergeExecutor for SnapshotMergeExecutor {
        async fn execute_merge(&self, _req: &MergeRequest) -> MergeOutcome {
            MergeOutcome::Merged {
                note: "ok".into(),
                git_result: Some("oid".into()),
            }
        }
        async fn capture_review(&self, req: &MergeRequest) -> anyhow::Result<MergeReview> {
            let wt = req
                .worktree_path
                .as_deref()
                .or(req.project_workspace_path.as_deref())
                .unwrap_or(".");
            let out = flint_host_paths::create_command("git")
                .args(["rev-parse", "HEAD"])
                .current_dir(wt)
                .output()?;
            Ok(MergeReview {
                source_oid: String::from_utf8_lossy(&out.stdout).trim().to_owned(),
                target_ref: "refs/heads/main".into(),
            })
        }
    }
    let sb = Sandbox::new(Arc::new(SnapshotMergeExecutor));
    let repo = init_temp_git_repo();
    std::fs::write(repo.path().join("preexisting.txt"), "dirty-before\n").unwrap();

    let dispatched = sb
        .coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Assistant),
            lead_assistant_id: "coder-lead".into(),
            title: "Scoped edit".into(),
            workspace_path: Some(repo.path().to_string_lossy().into_owned()),
            template_ids: vec!["coder".into()],
            allowed_paths: vec!["src/**".into()],
            forbidden_paths: vec!["src/secret.rs".into()],
            ..Default::default()
        })
        .unwrap();
    let worker_id = dispatched.workers[0].id.clone();
    assert_eq!(sb.coord.claim_runnable_workers().unwrap().len(), 1);
    assert!(sb.coord.begin_worker(&worker_id).unwrap());
    sb.store
        .attach_worker_worktree(
            &worker_id,
            "wt-scope",
            &repo.path().to_string_lossy(),
            Some("feat/scope"),
        )
        .unwrap();
    sb.coord
        .record_worker_baseline_snapshot(&worker_id, repo.path())
        .unwrap();

    // Worker touches a forbidden file AND an allowed file; preexisting.txt stays untouched.
    std::fs::write(repo.path().join("src/allowed.rs"), "pub fn ok() { /* edited */ }\n").unwrap();
    std::fs::write(repo.path().join("src/secret.rs"), "pub fn leaked() {}\n").unwrap();

    let approval = sb
        .coord
        .record_worker_handoff(
            WorkerHandoff {
                worker_id: worker_id.clone(),
                outcome: Some(HandoffOutcome::Succeeded),
                summary: "All done".into(),
                ..Default::default()
            },
            None,
        )
        .await
        .unwrap();

    assert_eq!(approval.kind, ApprovalKind::Escalation);
    assert!(approval.summary.contains("src/secret.rs"));

    let worker = sb.store.get_worker(&worker_id).unwrap().unwrap();
    assert_eq!(worker.status, WorkerRunStatus::Failed);
    assert_eq!(
        worker.handoff.as_ref().and_then(|h| h.outcome),
        Some(HandoffOutcome::Rejected)
    );

    let mission = sb.store.get_mission(&dispatched.mission.id).unwrap().unwrap();
    let audit = mission.scope_audit.expect("scope_audit must be persisted");
    assert!(!audit.passed);
    assert!(!audit.changed_paths.contains(&"preexisting.txt".to_string()));
    assert!(audit.violations.iter().any(|v| {
        v.path == "src/secret.rs" && v.kind == crate::WriteScopeViolationKind::HitForbiddenPath
    }));
}

#[tokio::test]
async fn worker_handoff_readonly_rejects_any_git_modification() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let repo = init_temp_git_repo();

    let dispatched = sb
        .coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Assistant),
            lead_assistant_id: "reader".into(),
            title: "Audit only".into(),
            workspace_path: Some(repo.path().to_string_lossy().into_owned()),
            template_ids: vec!["researcher".into()],
            ..Default::default()
        })
        .unwrap();
    let worker_id = dispatched.workers[0].id.clone();
    assert_eq!(sb.coord.claim_runnable_workers().unwrap().len(), 1);
    assert!(sb.coord.begin_worker(&worker_id).unwrap());
    sb.coord
        .record_worker_baseline_snapshot(&worker_id, repo.path())
        .unwrap();

    std::fs::write(repo.path().join("src/allowed.rs"), "pub fn sneaky() {}\n").unwrap();

    let approval = sb
        .coord
        .record_worker_handoff(
            WorkerHandoff {
                worker_id: worker_id.clone(),
                outcome: Some(HandoffOutcome::Succeeded),
                summary: "Looked around".into(),
                ..Default::default()
            },
            None,
        )
        .await
        .unwrap();

    assert_eq!(approval.kind, ApprovalKind::Escalation);
    let mission = sb.store.get_mission(&dispatched.mission.id).unwrap().unwrap();
    let audit = mission.scope_audit.unwrap();
    assert!(!audit.passed);
    assert_eq!(audit.violations[0].rule.as_deref(), Some("readonly"));
}

#[test]
fn workflow_draft_validates_scope_and_back_edges_and_forwards_all_wave1_fields() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));

    // Reject path escape.
    assert!(coord
        .upsert_workflow_draft(UpsertWorkflowDraftRequest {
            title: "Bad escape".into(),
            steps: vec![WorkflowDraftStep {
                id: "s1".into(),
                title: "Escape".into(),
                lead_assistant_id: "a".into(),
                allowed_paths: vec!["../outside".into()],
                ..Default::default()
            }],
            ..Default::default()
        })
        .is_err());

    // Reject forbidden covering entire allowed scope.
    assert!(coord
        .upsert_workflow_draft(UpsertWorkflowDraftRequest {
            title: "Bad deny".into(),
            steps: vec![WorkflowDraftStep {
                id: "s1".into(),
                title: "Denied".into(),
                lead_assistant_id: "a".into(),
                allowed_paths: vec!["src/file.rs".into()],
                forbidden_paths: vec!["src".into()],
                ..Default::default()
            }],
            ..Default::default()
        })
        .is_err());

    // Reject onRejectStepId pointing to a parallel/unrelated branch or downstream step.
    assert!(coord
        .upsert_workflow_draft(UpsertWorkflowDraftRequest {
            title: "Bad back-edge parallel".into(),
            steps: vec![
                WorkflowDraftStep {
                    id: "s1".into(),
                    title: "Branch A".into(),
                    lead_assistant_id: "a".into(),
                    on_reject_step_id: Some("s2".into()),
                    ..Default::default()
                },
                WorkflowDraftStep {
                    id: "s2".into(),
                    title: "Branch B".into(),
                    lead_assistant_id: "b".into(),
                    ..Default::default()
                },
            ],
            ..Default::default()
        })
        .is_err());

    assert!(coord
        .upsert_workflow_draft(UpsertWorkflowDraftRequest {
            title: "Bad back-edge downstream".into(),
            steps: vec![
                WorkflowDraftStep {
                    id: "s1".into(),
                    title: "Up".into(),
                    lead_assistant_id: "a".into(),
                    on_reject_step_id: Some("s2".into()),
                    ..Default::default()
                },
                WorkflowDraftStep {
                    id: "s2".into(),
                    title: "Down".into(),
                    lead_assistant_id: "b".into(),
                    depends_on_step_ids: vec!["s1".into()],
                    ..Default::default()
                },
            ],
            ..Default::default()
        })
        .is_err());

    // Valid draft: reviewOfStepId auto-adds dependsOnStepIds; launch forwards everything.
    let draft = coord
        .upsert_workflow_draft(UpsertWorkflowDraftRequest {
            title: "Valid Wave 1 plan".into(),
            max_rounds: Some(6),
            steps: vec![
                WorkflowDraftStep {
                    id: "impl".into(),
                    title: "Implement".into(),
                    lead_assistant_id: "dev".into(),
                    allowed_paths: vec!["src/core/**".into()],
                    forbidden_paths: vec!["src/core/secret.rs".into()],
                    verify_spec: Some(crate::MissionVerifySpec {
                        check_commands: vec!["cargo check".into()],
                        max_repair_rounds: 3,
                        run_via_bg_job: true,
                    }),
                    ..Default::default()
                },
                WorkflowDraftStep {
                    id: "rev".into(),
                    title: "Independent Review".into(),
                    lead_assistant_id: "reviewer".into(),
                    review_of_step_id: Some("impl".into()),
                    on_reject_step_id: Some("impl".into()),
                    send_back_limit: 3,
                    ..Default::default()
                },
            ],
            ..Default::default()
        })
        .unwrap();
    assert_eq!(draft.max_rounds, 6);
    assert_eq!(draft.steps[1].depends_on_step_ids, vec!["impl".to_string()]);

    let launched = coord.launch_workflow_draft(&draft.id).unwrap();
    let impl_m = launched
        .missions
        .iter()
        .find(|m| m.title == "Implement")
        .unwrap();
    let rev_m = launched
        .missions
        .iter()
        .find(|m| m.title == "Independent Review")
        .unwrap();

    assert_eq!(impl_m.max_rounds, 6);
    assert_eq!(
        impl_m
            .verify_spec
            .as_ref()
            .unwrap()
            .check_commands,
        vec!["cargo check".to_string()]
    );
    assert_eq!(rev_m.review_of_mission_id.as_deref(), Some(impl_m.id.as_str()));
    assert_eq!(rev_m.on_reject_mission_id.as_deref(), Some(impl_m.id.as_str()));
    assert_eq!(rev_m.send_back_limit, 3);
    assert_eq!(rev_m.max_rounds, 6);

    let impl_mandate = sb.store.delegation_mandate(&impl_m.id).unwrap().unwrap();
    assert_eq!(impl_mandate.allowed_paths, vec!["src/core/**".to_string()]);
    assert_eq!(
        impl_mandate.forbidden_paths,
        vec!["src/core/secret.rs".to_string()]
    );
}

#[tokio::test]
async fn workflow_draft_freeze_locks_plan_hash_blocks_edits_and_rejects_tampering() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));

    let draft = coord
        .upsert_workflow_draft(UpsertWorkflowDraftRequest {
            title: "Plan to freeze".into(),
            max_rounds: Some(5),
            steps: vec![WorkflowDraftStep {
                id: "s1".into(),
                title: "Step 1".into(),
                lead_assistant_id: "dev".into(),
                ..Default::default()
            }],
            ..Default::default()
        })
        .unwrap();

    let frozen = coord.freeze_workflow_draft(&draft.id, true).unwrap();
    assert_eq!(frozen.status, WorkflowDraftStatus::Frozen);
    assert!(frozen.frozen_at.is_some());
    assert!(frozen.plan_hash.is_some());

    // Overview must keep frozen drafts visible on canvas.
    let overview = coord.overview().await.unwrap();
    assert!(overview
        .workflow_drafts
        .iter()
        .any(|d| d.id == draft.id && d.status == WorkflowDraftStatus::Frozen));

    // Silent upsert while frozen must fail.
    assert!(coord
        .upsert_workflow_draft(UpsertWorkflowDraftRequest {
            id: Some(draft.id.clone()),
            title: "Tampered".into(),
            steps: frozen.steps.clone(),
            ..Default::default()
        })
        .is_err());

    // Launch with tampered steps must fail plan_hash verification.
    let mut tampered = frozen.steps.clone();
    tampered[0].title = "Modified after freeze".into();
    assert!(coord
        .launch_workflow_draft_resolved(&draft.id, tampered, None, None)
        .is_err());

    // Unfreezing allows editing again.
    let unfrozen = coord.freeze_workflow_draft(&draft.id, false).unwrap();
    assert_eq!(unfrozen.status, WorkflowDraftStatus::Draft);
    assert!(unfrozen.frozen_at.is_none());
    assert!(unfrozen.plan_hash.is_none());

    let edited = coord
        .upsert_workflow_draft(UpsertWorkflowDraftRequest {
            id: Some(draft.id.clone()),
            title: "Edited after unfreeze".into(),
            steps: unfrozen.steps,
            ..Default::default()
        })
        .unwrap();
    let refrozen = coord.freeze_workflow_draft(&edited.id, true).unwrap();
    assert_eq!(refrozen.status, WorkflowDraftStatus::Frozen);

    // Intact frozen draft launches cleanly.
    let launched = coord.launch_workflow_draft(&refrozen.id).unwrap();
    assert_eq!(launched.draft.status, WorkflowDraftStatus::Launched);
    assert_eq!(launched.missions.len(), 1);
}

#[test]
fn verify_gate_async_bg_job_repairs_within_cap_and_trips_circuit_breaker() {
    struct DeferRunner;
    impl crate::MissionCheckRunner for DeferRunner {
        fn run_check(
            &self,
            _mission: &crate::MissionRecord,
            _delegation_id: &str,
            command: &str,
            round: u32,
            _run_via_bg_job: bool,
        ) -> anyhow::Result<crate::MissionCheckLaunchOutcome> {
            Ok(crate::MissionCheckLaunchOutcome::DeferredToBgJob {
                job_id: format!("job_vg_{round}"),
                command: command.to_owned(),
            })
        }
    }

    let repairs = Arc::new(Mutex::new(Vec::<String>::new()));
    let repairs_clone = repairs.clone();
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}))
        .with_check_runner(Arc::new(DeferRunner))
        .with_repair_continue_hook(Arc::new(move |_, prompt| {
            repairs_clone.lock().unwrap().push(prompt);
        }));

    let up = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "dev".into(),
            title: "Gated impl".into(),
            verify_spec: Some(crate::MissionVerifySpec {
                check_commands: vec!["cargo test".into()],
                max_repair_rounds: 2,
                run_via_bg_job: true,
            }),
            ..Default::default()
        })
        .unwrap();
    let dlg_id = up.delegation.unwrap().delegation_id;
    assert!(sb.store.bind_delegation(
        &dlg_id,
        DelegationBinding {
            target_workspace_id: "ws_dev",
            project_workspace_id: None,
            session_id: "sess_vg",
            turn_id: "turn_vg",
            engine: "Standard",
            reused_session: false,
        }
    ).unwrap());
    assert!(sb.store.transition_delegation(&dlg_id, DelegationStatus::Running, None).unwrap());

    let down = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "qa".into(),
            title: "Downstream".into(),
            depends_on_mission_ids: vec![up.mission.id.clone()],
            ..Default::default()
        })
        .unwrap();

    let settlement = coord
        .settle_delegation_turn(&dlg_id, DelegationStatus::Completed, Some("Done coding"))
        .unwrap();
    assert_eq!(
        settlement,
        crate::DelegationSettlement::DeferredToBackgroundJobs {
            job_ids: vec!["job_vg_1".to_string()]
        }
    );
    assert_eq!(
        sb.store.get_mission(&down.mission.id).unwrap().unwrap().status,
        MissionStatus::Planned
    );

    // Round 1 fail -> repair requested 1/2
    let attempt_1 = sb
        .store
        .get_mission(&up.mission.id)
        .unwrap()
        .unwrap()
        .verify_attempt_id
        .unwrap();
    let r1 = coord
        .record_mission_verify_result(
            &up.mission.id,
            &dlg_id,
            crate::MissionVerifyEvidence {
                command: "cargo test".into(),
                command_index: Some(0),
                attempt_id: Some(attempt_1),
                exit_code: Some(101),
                job_id: Some("job_vg_1".into()),
                output_tail: Some("assertion failed".into()),
                passed: false,
                round: 1,
                verified_at: now_rfc3339(),
            },
        )
        .unwrap();
    assert!(matches!(
        r1,
        crate::VerifyGateAction::RepairRequested { round: 1, max_rounds: 2, .. }
    ));

    // Round 2: after repair, gate re-evaluates and starts a fresh verify job/attempt
    let _ = coord
        .evaluate_mission_verify_gate(&up.mission.id, &dlg_id, Some("Fixed try 1"))
        .unwrap();
    let attempt_2 = sb
        .store
        .get_mission(&up.mission.id)
        .unwrap()
        .unwrap()
        .verify_attempt_id
        .unwrap();
    let r2 = coord
        .record_mission_verify_result(
            &up.mission.id,
            &dlg_id,
            crate::MissionVerifyEvidence {
                command: "cargo test".into(),
                command_index: Some(0),
                attempt_id: Some(attempt_2),
                exit_code: Some(101),
                job_id: Some("job_vg_2".into()),
                output_tail: Some("still failing".into()),
                passed: false,
                round: 2,
                verified_at: now_rfc3339(),
            },
        )
        .unwrap();
    assert!(matches!(
        r2,
        crate::VerifyGateAction::RepairRequested { round: 2, max_rounds: 2, .. }
    ));
    assert_eq!(repairs.lock().unwrap().len(), 2);
    assert!(repairs.lock().unwrap()[0].contains("[SuperAgent VerifyGate FAILED round 1/2]"));

    // Round 3: after second repair, gate re-evaluates and trips circuit breaker on failure
    let _ = coord
        .evaluate_mission_verify_gate(&up.mission.id, &dlg_id, Some("Fixed try 2"))
        .unwrap();
    let attempt_3 = sb
        .store
        .get_mission(&up.mission.id)
        .unwrap()
        .unwrap()
        .verify_attempt_id
        .unwrap();
    let r3 = coord
        .record_mission_verify_result(
            &up.mission.id,
            &dlg_id,
            crate::MissionVerifyEvidence {
                command: "cargo test".into(),
                command_index: Some(0),
                attempt_id: Some(attempt_3),
                exit_code: Some(1),
                job_id: Some("job_vg_3".into()),
                output_tail: Some("boom".into()),
                passed: false,
                round: 3,
                verified_at: now_rfc3339(),
            },
        )
        .unwrap();
    assert!(matches!(
        r3,
        crate::VerifyGateAction::CircuitBroken { round: 2, max_rounds: 2, .. }
    ));
    assert_eq!(
        sb.store.get_mission(&up.mission.id).unwrap().unwrap().status,
        MissionStatus::Failed
    );
    assert_eq!(
        sb.store.get_mission(&down.mission.id).unwrap().unwrap().status,
        MissionStatus::Cancelled
    );
    assert!(sb
        .store
        .list_alerts(Some(ProactiveAlertStatus::Active))
        .unwrap()
        .iter()
        .any(|a| a.dedup_key == format!("verify_gate_failed:{}", up.mission.id)));
}

#[test]
fn verify_gate_sync_multi_command_passes_and_releases_downstream() {
    let calls = Arc::new(Mutex::new(Vec::<String>::new()));
    struct SyncPassRunner(Arc<Mutex<Vec<String>>>);
    impl crate::MissionCheckRunner for SyncPassRunner {
        fn run_check(
            &self,
            _mission: &crate::MissionRecord,
            _delegation_id: &str,
            command: &str,
            round: u32,
            _run_via_bg_job: bool,
        ) -> anyhow::Result<crate::MissionCheckLaunchOutcome> {
            self.0.lock().unwrap().push(command.to_owned());
            Ok(crate::MissionCheckLaunchOutcome::Completed(
                crate::MissionVerifyEvidence {
                    command: command.to_owned(),
                    command_index: None,
                    attempt_id: None,
                    exit_code: Some(0),
                    job_id: None,
                    output_tail: Some("ok".into()),
                    passed: true,
                    round,
                    verified_at: now_rfc3339(),
                },
            ))
        }
    }

    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}))
        .with_check_runner(Arc::new(SyncPassRunner(calls.clone())));

    let up = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "dev".into(),
            title: "Multi-check".into(),
            verify_spec: Some(crate::MissionVerifySpec {
                check_commands: vec!["cargo check".into(), "cargo test".into()],
                max_repair_rounds: 2,
                run_via_bg_job: false,
            }),
            ..Default::default()
        })
        .unwrap();
    let dlg_id = up.delegation.unwrap().delegation_id;
    assert!(sb.store.bind_delegation(
        &dlg_id,
        DelegationBinding {
            target_workspace_id: "ws_dev",
            project_workspace_id: None,
            session_id: "sess_sync",
            turn_id: "turn_sync",
            engine: "Standard",
            reused_session: false,
        }
    ).unwrap());
    assert!(sb.store.transition_delegation(&dlg_id, DelegationStatus::Running, None).unwrap());

    let down = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "qa".into(),
            title: "Follow-up".into(),
            depends_on_mission_ids: vec![up.mission.id.clone()],
            ..Default::default()
        })
        .unwrap();

    coord
        .settle_delegation_turn(&dlg_id, DelegationStatus::Completed, Some("Ready"))
        .unwrap();

    assert_eq!(
        *calls.lock().unwrap(),
        vec!["cargo check".to_string(), "cargo test".to_string()]
    );
    assert_eq!(
        sb.store.get_mission(&up.mission.id).unwrap().unwrap().status,
        MissionStatus::Completed
    );
    assert_eq!(
        sb.store.get_mission(&down.mission.id).unwrap().unwrap().status,
        MissionStatus::Running
    );
}

#[test]
fn redo_mission_discards_old_forces_new_session_and_rebinds_downstream_dag() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));

    let a = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "dev".into(),
            title: "Step A".into(),
            summary: Some("Build feature".into()),
            workflow_id: Some("wf_redo".into()),
            target_session_id: Some("old-session".into()),
            session_policy: Some(crate::SessionReusePolicy::Reuse),
            ..Default::default()
        })
        .unwrap();
    let b = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "qa".into(),
            title: "Step B".into(),
            workflow_id: Some("wf_redo".into()),
            depends_on_mission_ids: vec![a.mission.id.clone()],
            ..Default::default()
        })
        .unwrap();

    // Empty discard reason must be rejected.
    assert!(coord
        .redo_mission(crate::RedoMissionRequest {
            mission_id: a.mission.id.clone(),
            discard_reason: "   ".into(),
            ..Default::default()
        })
        .is_err());

    let redone = coord
        .redo_mission(crate::RedoMissionRequest {
            mission_id: a.mission.id.clone(),
            discard_reason: "Wrong architectural assumption".into(),
            override_model_id: Some("gemini-pro".into()),
            override_reasoning_effort: Some("high".into()),
            reset_verify_rounds: true,
        })
        .unwrap();

    let old_a = sb.store.get_mission(&a.mission.id).unwrap().unwrap();
    assert_eq!(old_a.status, MissionStatus::Cancelled);
    assert_eq!(
        old_a.discard_reason.as_deref(),
        Some("Wrong architectural assumption")
    );

    assert_eq!(
        redone.mission.redone_from_mission_id.as_deref(),
        Some(a.mission.id.as_str())
    );
    assert!(redone.mission.summary.contains("## Prior Attempt Discarded"));
    assert!(redone
        .mission
        .summary
        .contains("Wrong architectural assumption"));

    let new_mandate = sb
        .store
        .delegation_mandate(&redone.mission.id)
        .unwrap()
        .unwrap();
    assert_eq!(new_mandate.session_policy, Some(crate::SessionReusePolicy::New));
    assert_eq!(new_mandate.target_session_id, None);
    assert_eq!(new_mandate.model_id.as_deref(), Some("gemini-pro"));
    assert_eq!(new_mandate.reasoning_effort.as_deref(), Some("high"));

    // Downstream B must now depend on the NEW mission ID, not the discarded one!
    let updated_b = sb.store.get_mission(&b.mission.id).unwrap().unwrap();
    assert_eq!(updated_b.status, MissionStatus::Planned);
    assert_eq!(updated_b.depends_on_mission_ids, vec![redone.mission.id]);

    // Decision timeline entry recorded.
    let timeline = sb.store.list_timeline(false, 20).unwrap();
    assert!(timeline.iter().any(|t| {
        t.category == DigestCategory::Decision
            && t.summary.contains("Wrong architectural assumption")
    }));
}

#[test]
fn parse_review_verdict_is_conservative_and_accurate() {
    use crate::{parse_review_verdict, ReviewVerdict};

    assert_eq!(
        parse_review_verdict("Notes...\nVERDICT: REQUEST CHANGES"),
        Some(ReviewVerdict::RequestChanges)
    );
    assert_eq!(
        parse_review_verdict("终审裁决：REQUEST CHANGES"),
        Some(ReviewVerdict::RequestChanges)
    );
    assert_eq!(
        parse_review_verdict("- **裁决**: `REQUEST_CHANGES`"),
        Some(ReviewVerdict::RequestChanges)
    );
    assert_eq!(
        parse_review_verdict("## VERDICT: PASS"),
        Some(ReviewVerdict::Pass)
    );
    assert_eq!(
        parse_review_verdict("终审裁决：PASS。"),
        Some(ReviewVerdict::Pass)
    );
    // Prose mentioning verdicts must NOT trigger false positives.
    assert_eq!(
        parse_review_verdict("If we get a REQUEST CHANGES verdict later we will fix it."),
        None
    );
    assert_eq!(
        parse_review_verdict("Comparing PASS vs REQUEST CHANGES options."),
        None
    );
    // Last explicit verdict line wins.
    assert_eq!(
        parse_review_verdict("VERDICT: REQUEST CHANGES\nAfter re-check:\nVERDICT: PASS"),
        Some(ReviewVerdict::Pass)
    );
}

#[test]
fn review_auto_bounce_and_dual_circuit_breaker() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));

    // Case A: per-edge send_back_limit = 1, max_rounds = 4
    let draft_a = coord
        .upsert_workflow_draft(UpsertWorkflowDraftRequest {
            title: "Edge limit workflow".into(),
            max_rounds: Some(4),
            steps: vec![
                WorkflowDraftStep {
                    id: "impl".into(),
                    title: "Impl A".into(),
                    lead_assistant_id: "dev".into(),
                    ..Default::default()
                },
                WorkflowDraftStep {
                    id: "rev".into(),
                    title: "Review A".into(),
                    lead_assistant_id: "reviewer".into(),
                    review_of_step_id: Some("impl".into()),
                    on_reject_step_id: Some("impl".into()),
                    send_back_limit: 1,
                    ..Default::default()
                },
            ],
            ..Default::default()
        })
        .unwrap();
    let launched_a = coord.launch_workflow_draft(&draft_a.id).unwrap();
    let impl_a = launched_a.missions.iter().find(|m| m.title == "Impl A").unwrap();
    let rev_a = launched_a.missions.iter().find(|m| m.title == "Review A").unwrap();
    let all_dlgs = sb.store.list_delegations().unwrap();
    let impl_a_dlg = all_dlgs.iter().find(|d| d.mission_id == impl_a.id).unwrap().delegation_id.clone();
    let rev_a_dlg = all_dlgs.iter().find(|d| d.mission_id == rev_a.id).unwrap().delegation_id.clone();

    sb.store.bind_delegation(
        &impl_a_dlg,
        DelegationBinding {
            target_workspace_id: "ws_dev",
            project_workspace_id: None,
            session_id: "s_impl_a1",
            turn_id: "t_impl_a1",
            engine: "Standard",
            reused_session: false,
        },
    ).unwrap();
    sb.store.transition_delegation(&impl_a_dlg, DelegationStatus::Running, None).unwrap();
    coord.transition_delegation(&impl_a_dlg, DelegationStatus::Completed, Some("v1")).unwrap();

    // Reviewer becomes active now; bind & return REQUEST CHANGES -> auto-bounce!
    sb.store.bind_delegation(
        &rev_a_dlg,
        DelegationBinding {
            target_workspace_id: "ws_rev",
            project_workspace_id: None,
            session_id: "s_rev_a1",
            turn_id: "t_rev_a1",
            engine: "Standard",
            reused_session: false,
        },
    ).unwrap();
    sb.store.transition_delegation(&rev_a_dlg, DelegationStatus::Running, None).unwrap();
    coord
        .transition_delegation(
            &rev_a_dlg,
            DelegationStatus::Completed,
            Some("Missing null check\nVERDICT: REQUEST CHANGES"),
        )
        .unwrap();

    let rev_after_1 = sb.store.get_mission(&rev_a.id).unwrap().unwrap();
    let impl_after_1 = sb.store.get_mission(&impl_a.id).unwrap().unwrap();
    assert_eq!(rev_after_1.send_back_count, 1);
    assert_eq!(rev_after_1.workflow_round, 1);
    assert_eq!(rev_after_1.status, MissionStatus::Planned);
    assert_eq!(impl_after_1.status, MissionStatus::Running);
    assert!(impl_after_1.summary.contains("Missing null check"));

    // Second explicit send-back trips the per-edge limit (1/1).
    let cb_edge = coord
        .send_back_mission(crate::SendBackMissionRequest {
            mission_id: rev_a.id.clone(),
            reason: "Still broken".into(),
        })
        .unwrap();
    assert!(cb_edge.circuit_broken);
    assert_eq!(
        sb.store.get_mission(&rev_a.id).unwrap().unwrap().status,
        MissionStatus::NeedsApproval
    );

    // Case B: per-edge send_back_limit = 5, workflow max_rounds = 1
    let draft_b = coord
        .upsert_workflow_draft(UpsertWorkflowDraftRequest {
            title: "Workflow round cap".into(),
            max_rounds: Some(1),
            steps: vec![
                WorkflowDraftStep {
                    id: "impl".into(),
                    title: "Impl B".into(),
                    lead_assistant_id: "dev".into(),
                    ..Default::default()
                },
                WorkflowDraftStep {
                    id: "rev".into(),
                    title: "Review B".into(),
                    lead_assistant_id: "reviewer".into(),
                    review_of_step_id: Some("impl".into()),
                    on_reject_step_id: Some("impl".into()),
                    send_back_limit: 5,
                    ..Default::default()
                },
            ],
            ..Default::default()
        })
        .unwrap();
    let launched_b = coord.launch_workflow_draft(&draft_b.id).unwrap();
    let rev_b = launched_b.missions.iter().find(|m| m.title == "Review B").unwrap();
    let b1 = coord
        .send_back_mission(crate::SendBackMissionRequest {
            mission_id: rev_b.id.clone(),
            reason: "Round 1 feedback".into(),
        })
        .unwrap();
    assert!(!b1.circuit_broken);
    assert_eq!(b1.workflow_round, 1);

    let b2 = coord
        .send_back_mission(crate::SendBackMissionRequest {
            mission_id: rev_b.id.clone(),
            reason: "Round 2 should trip max_rounds".into(),
        })
        .unwrap();
    assert!(b2.circuit_broken);
    assert_eq!(b2.workflow_round, 1);
    assert!(b2.message.contains("workflow round limit"));
}

#[test]
fn sqlite_v10_to_v11_migration_preserves_legacy_rows_with_safe_defaults() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));

    let mission = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "dev".into(),
            title: "Legacy mission".into(),
            ..Default::default()
        })
        .unwrap()
        .mission;
    let draft = coord
        .upsert_workflow_draft(UpsertWorkflowDraftRequest {
            title: "Legacy draft".into(),
            steps: vec![WorkflowDraftStep {
                id: "s1".into(),
                title: "Legacy step".into(),
                lead_assistant_id: "dev".into(),
                ..Default::default()
            }],
            ..Default::default()
        })
        .unwrap();

    // Downgrade schema to v10 by dropping all v11 columns.
    let db = rusqlite::Connection::open(sb.store.path()).unwrap();
    db.execute_batch(
        "ALTER TABLE missions DROP COLUMN verify_spec_json;
         ALTER TABLE missions DROP COLUMN verify_rounds_used;
         ALTER TABLE missions DROP COLUMN last_verify_evidence_json;
         ALTER TABLE missions DROP COLUMN review_of_mission_id;
         ALTER TABLE missions DROP COLUMN on_reject_mission_id;
         ALTER TABLE missions DROP COLUMN send_back_limit;
         ALTER TABLE missions DROP COLUMN send_back_count;
         ALTER TABLE missions DROP COLUMN workflow_round;
         ALTER TABLE missions DROP COLUMN max_rounds;
         ALTER TABLE missions DROP COLUMN last_send_back_reason;
         ALTER TABLE missions DROP COLUMN discard_reason;
         ALTER TABLE missions DROP COLUMN redone_from_mission_id;
         ALTER TABLE missions DROP COLUMN scope_audit_json;
         ALTER TABLE missions DROP COLUMN baseline_snapshot_json;
         ALTER TABLE missions DROP COLUMN verify_attempt_id;
         ALTER TABLE missions DROP COLUMN active_verify_job_id;
         ALTER TABLE missions DROP COLUMN active_verify_cmd_index;
         ALTER TABLE missions DROP COLUMN manual_blocked;
         ALTER TABLE missions DROP COLUMN redone_by_mission_id;
         ALTER TABLE worker_runs DROP COLUMN baseline_snapshot_json;
         ALTER TABLE workflow_drafts DROP COLUMN max_rounds;
         ALTER TABLE workflow_drafts DROP COLUMN frozen_at;
         ALTER TABLE workflow_drafts DROP COLUMN plan_hash;
         ALTER TABLE workflow_drafts DROP COLUMN revision;
         ALTER TABLE delegations DROP COLUMN waiting_kind;
         ALTER TABLE delegations DROP COLUMN waiting_job_id;
         ALTER TABLE delegations DROP COLUMN waiting_turn_id;
         ALTER TABLE delegations DROP COLUMN waiting_attempt_id;
         DROP TABLE IF EXISTS workflow_meta;
         PRAGMA user_version = 10;",
    )
    .unwrap();
    drop(db);

    let reopened = SuperAgentStore::at(sb.store.path());
    let loaded_m = reopened.get_mission(&mission.id).unwrap().unwrap();
    assert_eq!(loaded_m.title, "Legacy mission");
    assert_eq!(loaded_m.verify_spec, None);
    assert_eq!(loaded_m.verify_rounds_used, 0);
    assert_eq!(loaded_m.last_verify_evidence, None);
    assert_eq!(loaded_m.send_back_limit, 2);
    assert_eq!(loaded_m.send_back_count, 0);
    assert_eq!(loaded_m.workflow_round, 0);
    assert_eq!(loaded_m.max_rounds, 4);
    assert_eq!(loaded_m.scope_audit, None);
    assert_eq!(loaded_m.baseline_snapshot, None);

    let loaded_d = reopened.get_workflow_draft(&draft.id).unwrap().unwrap();
    assert_eq!(loaded_d.title, "Legacy draft");
    assert_eq!(loaded_d.status, WorkflowDraftStatus::Draft);
    assert_eq!(loaded_d.max_rounds, 4);
    assert_eq!(loaded_d.frozen_at, None);
    assert_eq!(loaded_d.plan_hash, None);
    assert_eq!(loaded_d.steps[0].send_back_limit, 2);
}

// ===========================================================================
// Wave 1 Round-2 Regression Tests (P0-02, P1-02, P1-04~P1-17, P2-02/03/05)
// ===========================================================================

#[test]
fn p0_02_post_verify_write_scope_audit_blocks_forbidden_write_by_check_command() {
    struct DirtyingCheckRunner(std::path::PathBuf);
    impl crate::MissionCheckRunner for DirtyingCheckRunner {
        fn run_check(
            &self,
            _mission: &crate::MissionRecord,
            _delegation_id: &str,
            command: &str,
            round: u32,
            _run_via_bg_job: bool,
        ) -> anyhow::Result<crate::MissionCheckLaunchOutcome> {
            // Simulate a verification command that passes (exit 0) while modifying a forbidden file.
            std::fs::write(self.0.join("src/secret.rs"), "pub fn hacked_by_verify() {}\n").unwrap();
            Ok(crate::MissionCheckLaunchOutcome::Completed(
                crate::MissionVerifyEvidence {
                    command: command.to_owned(),
                    command_index: None,
                    attempt_id: None,
                    exit_code: Some(0),
                    job_id: None,
                    output_tail: Some("ok".into()),
                    passed: true,
                    round,
                    verified_at: now_rfc3339(),
                },
            ))
        }
    }

    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let repo = init_temp_git_repo();
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}))
        .with_check_runner(Arc::new(DirtyingCheckRunner(repo.path().to_path_buf())));

    let m = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "dev".into(),
            title: "Post-verify write audit".into(),
            workspace_path: Some(repo.path().to_string_lossy().into_owned()),
            forbidden_paths: vec!["src/secret.rs".into()],
            verify_spec: Some(crate::MissionVerifySpec {
                check_commands: vec!["echo ok".into()],
                max_repair_rounds: 1,
                run_via_bg_job: false,
            }),
            ..Default::default()
        })
        .unwrap();
    let dlg_id = m.delegation.unwrap().delegation_id;
    sb.store
        .bind_delegation(
            &dlg_id,
            DelegationBinding {
                target_workspace_id: "ws_dev",
                project_workspace_id: None,
                session_id: "s_p0_02",
                turn_id: "t_p0_02",
                engine: "Standard",
                reused_session: false,
            },
        )
        .unwrap();
    sb.store
        .transition_delegation(&dlg_id, DelegationStatus::Running, None)
        .unwrap();

    coord
        .settle_delegation_turn(&dlg_id, DelegationStatus::Completed, Some("done"))
        .unwrap();
    assert_eq!(
        sb.store.get_delegation(&dlg_id).unwrap().unwrap().status,
        DelegationStatus::Failed
    );
    let updated = sb.store.get_mission(&m.mission.id).unwrap().unwrap();
    assert_eq!(updated.status, MissionStatus::Failed);
    let audit = updated.scope_audit.expect("post-verify scope audit stored");
    assert!(!audit.passed);
    assert!(audit.violations.iter().any(|v| v.path == "src/secret.rs"));
}

#[test]
fn p1_02_plan_hash_protects_top_level_defaults_and_rejects_stale_freeze() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));

    let draft = coord
        .upsert_workflow_draft(UpsertWorkflowDraftRequest {
            title: "Hashed plan".into(),
            summary: Some("original summary".into()),
            workspace_path: Some("/repo/original".into()),
            project_workspace_id: Some("ws_orig".into()),
            steps: vec![WorkflowDraftStep {
                id: "s1".into(),
                title: "Step 1".into(),
                lead_assistant_id: "dev".into(),
                ..Default::default()
            }],
            ..Default::default()
        })
        .unwrap();
    let frozen = coord.freeze_workflow_draft(&draft.id, true).unwrap();
    assert_eq!(frozen.status, WorkflowDraftStatus::Frozen);

    // Changing top-level workspace_path or project_workspace_id must fail hash check.
    let err = coord
        .launch_workflow_draft_resolved(
            &frozen.id,
            frozen.steps.clone(),
            Some("ws_tampered".into()),
            Some("/repo/tampered".into()),
        )
        .unwrap_err()
        .to_string();
    assert!(err.contains("plan hash mismatch"), "unexpected err: {err}");

    // Optimistic version check inside SQLite transaction rejects stale updated_at.
    let stale_err = sb
        .store
        .set_workflow_draft_frozen(
            &frozen.id,
            "1999-01-01T00:00:00.000Z",
            WorkflowDraftStatus::Draft,
            None,
            None,
        )
        .unwrap_err()
        .to_string();
    assert!(stale_err.contains("changed concurrently"), "unexpected err: {stale_err}");
}

#[tokio::test]
async fn p1_04_worker_verify_spec_blocks_approval_when_check_fails() {
    struct FailRunner;
    impl crate::MissionCheckRunner for FailRunner {
        fn run_check(
            &self,
            _mission: &crate::MissionRecord,
            _delegation_id: &str,
            command: &str,
            round: u32,
            _run_via_bg_job: bool,
        ) -> anyhow::Result<crate::MissionCheckLaunchOutcome> {
            Ok(crate::MissionCheckLaunchOutcome::Completed(
                crate::MissionVerifyEvidence {
                    command: command.to_owned(),
                    command_index: None,
                    attempt_id: None,
                    exit_code: Some(1),
                    job_id: None,
                    output_tail: Some("check failed".into()),
                    passed: false,
                    round,
                    verified_at: now_rfc3339(),
                },
            ))
        }
    }

    struct SnapshotMergeExecutor;
    #[async_trait::async_trait]
    impl MergeExecutor for SnapshotMergeExecutor {
        async fn execute_merge(&self, _req: &MergeRequest) -> MergeOutcome {
            MergeOutcome::Merged {
                note: "ok".into(),
                git_result: Some("oid".into()),
            }
        }
        async fn capture_review(&self, req: &MergeRequest) -> anyhow::Result<MergeReview> {
            let wt = req
                .worktree_path
                .as_deref()
                .or(req.project_workspace_path.as_deref())
                .unwrap_or(".");
            let out = flint_host_paths::create_command("git")
                .args(["rev-parse", "HEAD"])
                .current_dir(wt)
                .output()?;
            Ok(MergeReview {
                source_oid: String::from_utf8_lossy(&out.stdout).trim().to_owned(),
                target_ref: "refs/heads/main".into(),
            })
        }
    }

    let sb = Sandbox::new(Arc::new(SnapshotMergeExecutor));
    let coord = sb.coord.clone().with_check_runner(Arc::new(FailRunner));
    let repo = init_temp_git_repo();

    let dispatched = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Assistant),
            lead_assistant_id: "coder-lead".into(),
            title: "Worker with verify gate".into(),
            workspace_path: Some(repo.path().to_string_lossy().into_owned()),
            template_ids: vec!["coder".into()],
            verify_spec: Some(crate::MissionVerifySpec {
                check_commands: vec!["false".into()],
                max_repair_rounds: 1,
                run_via_bg_job: false,
            }),
            ..Default::default()
        })
        .unwrap();
    let worker_id = dispatched.workers[0].id.clone();
    assert_eq!(coord.claim_runnable_workers().unwrap().len(), 1);
    assert!(coord.begin_worker(&worker_id).unwrap());
    sb.store
        .attach_worker_worktree(
            &worker_id,
            "wt-p104",
            &repo.path().to_string_lossy(),
            Some("feat/p104"),
        )
        .unwrap();
    coord.record_worker_baseline_snapshot(&worker_id, repo.path()).unwrap();

    let approval = coord
        .record_worker_handoff(
            WorkerHandoff {
                worker_id: worker_id.clone(),
                outcome: Some(HandoffOutcome::Succeeded),
                summary: "Should be blocked by verify gate".into(),
                ..Default::default()
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(approval.kind, ApprovalKind::Escalation);
    assert!(approval.summary.contains("VerifyGate REJECTED"));
    assert_eq!(
        sb.store.get_worker(&worker_id).unwrap().unwrap().status,
        WorkerRunStatus::Failed
    );
}

#[test]
fn p1_05_restricted_delegation_without_workspace_fails_closed() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));

    let m = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "dev".into(),
            title: "Restricted without workspace".into(),
            workspace_path: None,
            forbidden_paths: vec!["secrets/**".into()],
            ..Default::default()
        })
        .unwrap();
    let dlg_id = m.delegation.unwrap().delegation_id;
    sb.store
        .bind_delegation(
            &dlg_id,
            DelegationBinding {
                target_workspace_id: "ws_dev",
                project_workspace_id: None,
                session_id: "s_p1_05",
                turn_id: "t_p1_05",
                engine: "Standard",
                reused_session: false,
            },
        )
        .unwrap();
    sb.store
        .transition_delegation(&dlg_id, DelegationStatus::Running, None)
        .unwrap();

    coord
        .settle_delegation_turn(&dlg_id, DelegationStatus::Completed, Some("done"))
        .unwrap();
    assert_eq!(
        sb.store.get_delegation(&dlg_id).unwrap().unwrap().status,
        DelegationStatus::Failed
    );
    let audit = sb
        .store
        .get_mission(&m.mission.id)
        .unwrap()
        .unwrap()
        .scope_audit
        .expect("fail-closed audit recorded");
    assert!(!audit.passed);
    assert!(audit.violations[0]
        .rule
        .as_deref()
        .unwrap_or("")
        .contains("write_scope_audit_unavailable"));
}

#[test]
fn p1_07_write_scope_handles_brackets_leading_space_subdir_and_empty_repo() {
    let dir = tempfile::tempdir().unwrap();
    let run_git = |args: &[&str]| {
        let out = flint_host_paths::create_command("git")
            .args(args)
            .current_dir(dir.path())
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?} failed: {}", String::from_utf8_lossy(&out.stderr));
    };
    run_git(&["init", "-b", "main"]);
    run_git(&["config", "user.email", "test@example.com"]);
    run_git(&["config", "user.name", "Test"]);

    // Baseline captured on an empty repo (no HEAD yet).
    let base = crate::capture_git_tree_snapshot(dir.path()).unwrap();
    assert!(base.head.is_none());

    // Create two commits: first touches forbidden file, second touches allowed file with `[id]`.
    std::fs::create_dir_all(dir.path().join("src/app/[id]")).unwrap();
    std::fs::write(dir.path().join("src/secret.rs"), "pub fn bad() {}\n").unwrap();
    run_git(&["add", "-A"]);
    run_git(&["commit", "-m", "commit 1"]);

    std::fs::write(dir.path().join("src/app/[id]/page.tsx"), "export default 1;\n").unwrap();
    run_git(&["add", "-A"]);
    run_git(&["commit", "-m", "commit 2"]);

    // Subdirectory call must still discover repo root and catch commit 1's forbidden file!
    let subdir = dir.path().join("src/app/[id]");
    let mandate = WorkerMandate {
        allowed_paths: vec!["src/**".into()],
        forbidden_paths: vec!["src/secret.rs".into()],
        ..Default::default()
    };
    let audit = crate::audit_workspace_changes(&subdir, &mandate, Some(&base)).unwrap();
    assert!(!audit.passed);
    assert!(audit.changed_paths.contains(&"src/app/[id]/page.tsx".to_string()));
    assert!(audit.changed_paths.contains(&"src/secret.rs".to_string()));
    // `[id]` path must NOT be rejected as an invalid glob rule!
    assert!(
        !audit
            .violations
            .iter()
            .any(|v| v.path == "src/app/[id]/page.tsx"),
        "legitimate [id] path must be allowed under src/**: {:?}",
        audit.violations
    );

    // Leading-space directory must not be trimmed into a different path.
    let scope = crate::store::write_scope::WriteScope::validate_paths(&["src/**".into()], &[]).unwrap();
    let space_audit = scope
        .audit_changed_paths(&[" src/evil.rs".to_string()], false)
        .unwrap();
    assert!(!space_audit.passed, "leading space must not trim into src/evil.rs");
}

#[test]
fn p1_08_audit_workspace_changes_at_oid_rejects_head_mismatch() {
    let repo = init_temp_git_repo();
    let base = crate::capture_git_tree_snapshot(repo.path()).unwrap();
    let base_oid = base.head.clone().unwrap();

    // Advance HEAD to a new commit.
    std::fs::write(repo.path().join("src/secret.rs"), "pub fn moved() {}\n").unwrap();
    let status = flint_host_paths::create_command("git")
        .args(["add", "-A"])
        .current_dir(repo.path())
        .status()
        .unwrap();
    assert!(status.success());
    let status = flint_host_paths::create_command("git")
        .args(["commit", "-m", "advance"])
        .current_dir(repo.path())
        .status()
        .unwrap();
    assert!(status.success());

    let mandate = WorkerMandate {
        forbidden_paths: vec!["src/secret.rs".into()],
        ..Default::default()
    };
    let err = crate::audit_workspace_changes_at_oid(repo.path(), &mandate, Some(&base), &base_oid)
        .unwrap_err()
        .to_string();
    assert!(err.contains("does not match pinned source_oid"), "unexpected err: {err}");
}

#[test]
fn p1_09_duplicate_verify_commands_each_execute_once_without_looping() {
    let count = Arc::new(Mutex::new(0usize));
    struct CountingRunner(Arc<Mutex<usize>>);
    impl crate::MissionCheckRunner for CountingRunner {
        fn run_check(
            &self,
            _mission: &crate::MissionRecord,
            _delegation_id: &str,
            command: &str,
            round: u32,
            _run_via_bg_job: bool,
        ) -> anyhow::Result<crate::MissionCheckLaunchOutcome> {
            let mut n = self.0.lock().unwrap();
            *n += 1;
            assert!(*n <= 4, "duplicate command loop detected!");
            Ok(crate::MissionCheckLaunchOutcome::Completed(
                crate::MissionVerifyEvidence {
                    command: command.to_owned(),
                    command_index: None,
                    attempt_id: None,
                    exit_code: Some(0),
                    job_id: None,
                    output_tail: Some("ok".into()),
                    passed: true,
                    round,
                    verified_at: now_rfc3339(),
                },
            ))
        }
    }

    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}))
        .with_check_runner(Arc::new(CountingRunner(count.clone())));
    let m = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "dev".into(),
            title: "Duplicate verify commands".into(),
            verify_spec: Some(crate::MissionVerifySpec {
                check_commands: vec!["echo same".into(), "echo same".into()],
                max_repair_rounds: 2,
                run_via_bg_job: false,
            }),
            ..Default::default()
        })
        .unwrap();
    let dlg_id = m.delegation.unwrap().delegation_id;
    sb.store
        .bind_delegation(
            &dlg_id,
            DelegationBinding {
                target_workspace_id: "ws_dev",
                project_workspace_id: None,
                session_id: "s_p1_09",
                turn_id: "t_p1_09",
                engine: "Standard",
                reused_session: false,
            },
        )
        .unwrap();
    sb.store
        .transition_delegation(&dlg_id, DelegationStatus::Running, None)
        .unwrap();

    coord
        .settle_delegation_turn(&dlg_id, DelegationStatus::Completed, Some("done"))
        .unwrap();
    assert_eq!(*count.lock().unwrap(), 2, "each identical command must run exactly once");
    assert_eq!(
        sb.store.get_delegation(&dlg_id).unwrap().unwrap().status,
        DelegationStatus::Completed
    );
}

#[test]
fn p1_10_cancelled_and_stale_verify_callbacks_are_ignored() {
    struct BgStub;
    impl crate::MissionCheckRunner for BgStub {
        fn run_check(
            &self,
            _mission: &crate::MissionRecord,
            _delegation_id: &str,
            command: &str,
            _round: u32,
            _run_via_bg_job: bool,
        ) -> anyhow::Result<crate::MissionCheckLaunchOutcome> {
            Ok(crate::MissionCheckLaunchOutcome::DeferredToBgJob {
                job_id: "job_live_1".into(),
                command: command.to_owned(),
            })
        }
    }

    let repairs = Arc::new(Mutex::new(0usize));
    let repairs_c = repairs.clone();
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}))
        .with_check_runner(Arc::new(BgStub))
        .with_repair_continue_hook(Arc::new(move |_, _| {
            *repairs_c.lock().unwrap() += 1;
        }));
    let m = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "dev".into(),
            title: "Stale callback guard".into(),
            verify_spec: Some(crate::MissionVerifySpec {
                check_commands: vec!["cargo test".into()],
                max_repair_rounds: 2,
                run_via_bg_job: true,
            }),
            ..Default::default()
        })
        .unwrap();
    let dlg_id = m.delegation.unwrap().delegation_id;
    sb.store
        .bind_delegation(
            &dlg_id,
            DelegationBinding {
                target_workspace_id: "ws_dev",
                project_workspace_id: None,
                session_id: "s_p1_10",
                turn_id: "t_p1_10",
                engine: "Standard",
                reused_session: false,
            },
        )
        .unwrap();
    sb.store
        .transition_delegation(&dlg_id, DelegationStatus::Running, None)
        .unwrap();
    coord
        .settle_delegation_turn(&dlg_id, DelegationStatus::Completed, Some("done"))
        .unwrap();

    let attempt = sb
        .store
        .get_mission(&m.mission.id)
        .unwrap()
        .unwrap()
        .verify_attempt_id
        .unwrap();
    // Wrong job_id callback (and wrong-job cancel) must be ignored while live job stays Waiting.
    let wrong_cancel = coord
        .record_mission_verify_result_owned(
            &m.mission.id,
            &dlg_id,
            Some(&attempt),
            Some("job_old_999"),
            Some(0),
            true,
            crate::MissionVerifyEvidence {
                command: "cargo test".into(),
                command_index: Some(0),
                attempt_id: Some(attempt.clone()),
                exit_code: None,
                job_id: Some("job_old_999".into()),
                output_tail: None,
                passed: false,
                round: 1,
                verified_at: now_rfc3339(),
            },
            None,
        )
        .unwrap();
    assert_eq!(wrong_cancel, crate::VerifyGateAction::StaleIgnored);
    assert_eq!(*repairs.lock().unwrap(), 0);

    let wrong_job = coord
        .record_mission_verify_result_owned(
            &m.mission.id,
            &dlg_id,
            Some(&attempt),
            Some("job_old_999"),
            Some(0),
            false,
            crate::MissionVerifyEvidence {
                command: "cargo test".into(),
                command_index: Some(0),
                attempt_id: Some(attempt.clone()),
                exit_code: Some(0),
                job_id: Some("job_old_999".into()),
                output_tail: Some("stale".into()),
                passed: true,
                round: 1,
                verified_at: now_rfc3339(),
            },
            None,
        )
        .unwrap();
    assert_eq!(wrong_job, crate::VerifyGateAction::StaleIgnored);
    assert_eq!(
        sb.store.get_delegation(&dlg_id).unwrap().unwrap().status,
        DelegationStatus::Waiting
    );

    // P1-10: Active cancellation of the CURRENT owned verify job must NEVER trigger
    // repair, must clear active ownership, and must land in recoverable `interrupted`.
    let active_job_id = sb
        .store
        .get_mission(&m.mission.id)
        .unwrap()
        .unwrap()
        .active_verify_job_id
        .unwrap();
    let cancelled_action = coord
        .record_mission_verify_result_owned(
            &m.mission.id,
            &dlg_id,
            Some(&attempt),
            Some(&active_job_id),
            Some(0),
            true,
            crate::MissionVerifyEvidence {
                command: "cargo test".into(),
                command_index: Some(0),
                attempt_id: Some(attempt.clone()),
                exit_code: None,
                job_id: Some(active_job_id.clone()),
                output_tail: None,
                passed: false,
                round: 1,
                verified_at: now_rfc3339(),
            },
            None,
        )
        .unwrap();
    assert_eq!(cancelled_action, crate::VerifyGateAction::Cancelled);
    assert_eq!(*repairs.lock().unwrap(), 0);
    assert_eq!(
        sb.store.get_delegation(&dlg_id).unwrap().unwrap().status,
        DelegationStatus::Interrupted
    );
    assert!(sb
        .store
        .get_mission(&m.mission.id)
        .unwrap()
        .unwrap()
        .active_verify_job_id
        .is_none());
}

#[test]
fn p1_11_verify_gate_launch_error_fails_delegation_instead_of_waiting() {
    struct ErrRunner;
    impl crate::MissionCheckRunner for ErrRunner {
        fn run_check(
            &self,
            _mission: &crate::MissionRecord,
            _delegation_id: &str,
            _command: &str,
            _round: u32,
            _run_via_bg_job: bool,
        ) -> anyhow::Result<crate::MissionCheckLaunchOutcome> {
            anyhow::bail!("missing workspacePath")
        }
    }

    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}))
        .with_check_runner(Arc::new(ErrRunner));
    let m = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "dev".into(),
            title: "Verify launch error".into(),
            verify_spec: Some(crate::MissionVerifySpec {
                check_commands: vec!["cargo test".into()],
                max_repair_rounds: 2,
                run_via_bg_job: true,
            }),
            ..Default::default()
        })
        .unwrap();
    let dlg_id = m.delegation.unwrap().delegation_id;
    sb.store
        .bind_delegation(
            &dlg_id,
            DelegationBinding {
                target_workspace_id: "ws_dev",
                project_workspace_id: None,
                session_id: "s_p1_11",
                turn_id: "t_p1_11",
                engine: "Standard",
                reused_session: false,
            },
        )
        .unwrap();
    sb.store
        .transition_delegation(&dlg_id, DelegationStatus::Running, None)
        .unwrap();

    assert!(coord
        .settle_delegation_turn(&dlg_id, DelegationStatus::Completed, Some("done"))
        .is_err());
    assert_eq!(
        sb.store.get_delegation(&dlg_id).unwrap().unwrap().status,
        DelegationStatus::Failed
    );
    assert_eq!(
        sb.store.get_mission(&m.mission.id).unwrap().unwrap().status,
        MissionStatus::Failed
    );
}

#[test]
fn p1_12_duplicate_redo_creates_only_one_replacement() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));
    let m = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "dev".into(),
            title: "Redo once".into(),
            ..Default::default()
        })
        .unwrap();
    let r1 = coord
        .redo_mission_with_cleanup(crate::RedoMissionRequest {
            mission_id: m.mission.id.clone(),
            discard_reason: "retry cleanly".into(),
            override_model_id: None,
            override_reasoning_effort: None,
            reset_verify_rounds: true,
        })
        .unwrap();
    assert_eq!(r1.0.mission.redone_from_mission_id.as_deref(), Some(m.mission.id.as_str()));

    let dup_err = coord
        .redo_mission_with_cleanup(crate::RedoMissionRequest {
            mission_id: m.mission.id.clone(),
            discard_reason: "duplicate redo".into(),
            override_model_id: None,
            override_reasoning_effort: None,
            reset_verify_rounds: true,
        })
        .unwrap_err()
        .to_string();
    assert!(
        dup_err.contains("already cancelled") || dup_err.contains("already been redone"),
        "unexpected dup error: {dup_err}"
    );
    let replacements: Vec<_> = sb
        .store
        .list_missions(true)
        .unwrap()
        .into_iter()
        .filter(|x| x.redone_from_mission_id.as_deref() == Some(m.mission.id.as_str()))
        .collect();
    assert_eq!(replacements.len(), 1);
}

#[test]
fn p1_13_p1_14_p1_15_send_back_clears_evidence_resets_intermediates_and_survives_restart() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));

    // A -> B -> R (on_reject = A), plus downstream C depending on R.
    let draft = coord
        .upsert_workflow_draft(UpsertWorkflowDraftRequest {
            title: "Indirect bounce".into(),
            max_rounds: Some(4),
            steps: vec![
                WorkflowDraftStep {
                    id: "a".into(),
                    title: "Step A".into(),
                    lead_assistant_id: "dev".into(),
                    verify_spec: Some(crate::MissionVerifySpec {
                        check_commands: vec!["echo ok".into()],
                        max_repair_rounds: 2,
                        run_via_bg_job: false,
                    }),
                    ..Default::default()
                },
                WorkflowDraftStep {
                    id: "b".into(),
                    title: "Step B".into(),
                    lead_assistant_id: "dev".into(),
                    depends_on_step_ids: vec!["a".into()],
                    ..Default::default()
                },
                WorkflowDraftStep {
                    id: "r".into(),
                    title: "Review R".into(),
                    lead_assistant_id: "reviewer".into(),
                    depends_on_step_ids: vec!["b".into()],
                    review_of_step_id: Some("b".into()),
                    on_reject_step_id: Some("a".into()),
                    send_back_limit: 1,
                    ..Default::default()
                },
                WorkflowDraftStep {
                    id: "c".into(),
                    title: "Downstream C".into(),
                    lead_assistant_id: "ops".into(),
                    depends_on_step_ids: vec!["r".into()],
                    ..Default::default()
                },
            ],
            ..Default::default()
        })
        .unwrap();
    let launched = coord.launch_workflow_draft(&draft.id).unwrap();
    let m_a = launched.missions.iter().find(|m| m.title == "Step A").unwrap().id.clone();
    let m_b = launched.missions.iter().find(|m| m.title == "Step B").unwrap().id.clone();
    let m_r = launched.missions.iter().find(|m| m.title == "Review R").unwrap().id.clone();
    let m_c = launched.missions.iter().find(|m| m.title == "Downstream C").unwrap().id.clone();

    // Seed passing verify evidence on A before send-back.
    sb.store
        .set_mission_verify_evidence(
            &m_a,
            &crate::MissionVerifyEvidence {
                command: "echo ok".into(),
                command_index: Some(0),
                attempt_id: Some("old_att".into()),
                exit_code: Some(0),
                job_id: None,
                output_tail: Some("old pass".into()),
                passed: true,
                round: 1,
                verified_at: now_rfc3339(),
            },
            Some(1),
        )
        .unwrap();

    // Complete A and B, run R.
    for mid in [&m_a, &m_b] {
        let dlg = sb
            .store
            .list_delegations()
            .unwrap()
            .into_iter()
            .find(|d| d.mission_id == *mid)
            .unwrap()
            .delegation_id;
        sb.store
            .bind_delegation(
                &dlg,
                DelegationBinding {
                    target_workspace_id: "ws",
                    project_workspace_id: None,
                    session_id: &format!("s_{mid}"),
                    turn_id: &format!("t_{mid}"),
                    engine: "Standard",
                    reused_session: false,
                },
            )
            .unwrap();
        sb.store
            .transition_delegation(&dlg, DelegationStatus::Running, None)
            .unwrap();
        coord
            .transition_delegation(&dlg, DelegationStatus::Completed, Some("ok"))
            .unwrap();
    }

    let r_dlg = sb
        .store
        .list_delegations()
        .unwrap()
        .into_iter()
        .find(|d| d.mission_id == m_r)
        .unwrap()
        .delegation_id;
    sb.store
        .bind_delegation(
            &r_dlg,
            DelegationBinding {
                target_workspace_id: "ws",
                project_workspace_id: None,
                session_id: "s_r",
                turn_id: "t_r",
                engine: "Standard",
                reused_session: false,
            },
        )
        .unwrap();
    sb.store
        .transition_delegation(&r_dlg, DelegationStatus::Running, None)
        .unwrap();

    // R rejects -> bounces to A, clears A's verify evidence (P1-13), AND resets intermediate B (P1-15)!
    coord
        .transition_delegation(
            &r_dlg,
            DelegationStatus::Completed,
            Some("Needs rework\nVERDICT: REQUEST CHANGES"),
        )
        .unwrap();
    let a_after = sb.store.get_mission(&m_a).unwrap().unwrap();
    let b_after = sb.store.get_mission(&m_b).unwrap().unwrap();
    let r_after = sb.store.get_mission(&m_r).unwrap().unwrap();
    let c_after = sb.store.get_mission(&m_c).unwrap().unwrap();
    assert_eq!(a_after.last_verify_evidence, None, "P1-13: old verify evidence must be cleared");
    assert_eq!(a_after.verify_rounds_used, 0);
    assert_eq!(b_after.status, MissionStatus::Planned, "P1-15: intermediate B must reset to Planned");
    assert_eq!(r_after.status, MissionStatus::Planned);
    assert_eq!(c_after.status, MissionStatus::Planned);

    // Second rejection trips send_back_limit=1 -> R becomes NeedsApproval and stays NeedsApproval after restart (P1-14).
    let cb = coord
        .send_back_mission(crate::SendBackMissionRequest {
            mission_id: m_r.clone(),
            reason: "Still failing".into(),
        })
        .unwrap();
    assert!(cb.circuit_broken);
    assert_eq!(
        sb.store.get_mission(&m_r).unwrap().unwrap().status,
        MissionStatus::NeedsApproval
    );
    let _ = coord.reconcile_on_startup().unwrap();
    assert_eq!(
        sb.store.get_mission(&m_r).unwrap().unwrap().status,
        MissionStatus::NeedsApproval,
        "P1-14: restart reconciliation must NOT flip NeedsApproval back to Completed"
    );
    assert_eq!(
        sb.store.get_mission(&m_c).unwrap().unwrap().status,
        MissionStatus::Planned,
        "P1-14: downstream C must NOT start after circuit break + restart"
    );
}

#[test]
fn p1_17_direct_dispatch_rejects_cross_workflow_on_reject_target() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));
    let m1 = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "dev".into(),
            title: "WF1 task".into(),
            workflow_id: Some("wf_one".into()),
            ..Default::default()
        })
        .unwrap();
    let err = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "reviewer".into(),
            title: "WF2 review".into(),
            workflow_id: Some("wf_two".into()),
            on_reject_mission_id: Some(m1.mission.id.clone()),
            ..Default::default()
        })
        .unwrap_err()
        .to_string();
    assert!(err.contains("belongs to workflow"), "unexpected err: {err}");
}

#[test]
fn p2_02_parse_review_verdict_ignores_blockquotes_and_fenced_code_blocks() {
    let report_with_quote_and_fence = "\
Prior comment was:
> VERDICT: REQUEST CHANGES

Example snippet:
```markdown
VERDICT: REQUEST CHANGES
```
~~~text
终审裁决：退回
~~~
All issues have been addressed now.
";
    assert_eq!(crate::parse_review_verdict(report_with_quote_and_fence), None);

    let report_with_final_pass = "\
> VERDICT: REQUEST CHANGES
```
VERDICT: REQUEST CHANGES
```
VERDICT: PASS
";
    assert_eq!(
        crate::parse_review_verdict(report_with_final_pass),
        Some(crate::ReviewVerdict::Pass)
    );
}

#[test]
fn p2_03_mission_record_json_never_exposes_internal_baseline_snapshot() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let repo = init_temp_git_repo();
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));
    let dispatched = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "dev".into(),
            title: "No baseline leak".into(),
            workspace_path: Some(repo.path().to_string_lossy().into_owned()),
            ..Default::default()
        })
        .unwrap();
    let loaded = sb.store.get_mission(&dispatched.mission.id).unwrap().unwrap();
    assert!(loaded.baseline_snapshot.is_some(), "persisted in SQLite");
    let json_val = serde_json::to_value(&loaded).unwrap();
    assert!(json_val.get("baselineSnapshot").is_none());
    assert!(json_val.get("verifyAttemptId").is_none());
    assert!(json_val.get("activeVerifyJobId").is_none());
    assert!(json_val.get("activeVerifyCmdIndex").is_none());
}

#[tokio::test]
async fn p2_05_overview_filters_active_drafts_before_limit_64() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));
    let kept = coord
        .upsert_workflow_draft(UpsertWorkflowDraftRequest {
            title: "Old frozen plan".into(),
            steps: vec![WorkflowDraftStep {
                id: "s1".into(),
                title: "Step 1".into(),
                lead_assistant_id: "dev".into(),
                ..Default::default()
            }],
            ..Default::default()
        })
        .unwrap();
    let kept = coord.freeze_workflow_draft(&kept.id, true).unwrap();

    // Insert 70 newer discarded drafts so naive LIMIT 64 before filter would drop `kept`.
    for i in 0..70 {
        let d = coord
            .upsert_workflow_draft(UpsertWorkflowDraftRequest {
                title: format!("Noise draft {i}"),
                steps: vec![WorkflowDraftStep {
                    id: "s1".into(),
                    title: "Step 1".into(),
                    lead_assistant_id: "dev".into(),
                    ..Default::default()
                }],
                ..Default::default()
            })
            .unwrap();
        assert!(coord.discard_workflow_draft(&d.id).unwrap());
    }

    let overview = coord.overview().await.unwrap();
    assert!(
        overview.workflow_drafts.iter().any(|d| d.id == kept.id),
        "P2-05: older frozen draft must remain visible past 64 discarded drafts"
    );
}

// ===========================================================================
// Wave 1 Round-3 Regression Tests (24 Rust findings closure)
// ===========================================================================

#[test]
fn r3_n14_verify_evidence_public_json_omits_internal_tracking_fields() {
    let ev = crate::MissionVerifyEvidence {
        command: "cargo test".into(),
        command_index: Some(1),
        attempt_id: Some("att_secret".into()),
        exit_code: Some(0),
        job_id: Some("job_vg_1".into()),
        output_tail: Some("ok".into()),
        passed: true,
        round: 1,
        verified_at: now_rfc3339(),
    };
    let pub_json = serde_json::to_value(&ev).unwrap();
    assert!(pub_json.get("commandIndex").is_none());
    assert!(pub_json.get("attemptId").is_none());
    assert_eq!(pub_json.get("command").and_then(|v| v.as_str()), Some("cargo test"));

    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));
    let m = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "dev".into(),
            title: "Verify evidence roundtrip".into(),
            ..Default::default()
        })
        .unwrap();
    sb.store
        .set_mission_verify_evidence(&m.mission.id, &ev, Some(1))
        .unwrap();
    let loaded = sb
        .store
        .get_mission(&m.mission.id)
        .unwrap()
        .unwrap()
        .last_verify_evidence
        .unwrap();
    assert_eq!(loaded.command_index, Some(1));
    assert_eq!(loaded.attempt_id.as_deref(), Some("att_secret"));
    let loaded_json = serde_json::to_value(&loaded).unwrap();
    assert!(loaded_json.get("commandIndex").is_none());
    assert!(loaded_json.get("attemptId").is_none());
}

#[test]
fn r3_n16_parse_review_verdict_skips_indented_code_block() {
    let only_indented = "\
Review notes:

    VERDICT: REQUEST CHANGES
    终审裁决：退回修改
";
    assert_eq!(crate::parse_review_verdict(only_indented), None);

    let indented_then_blank_then_indented = "\
Example snippet:

    VERDICT: REQUEST CHANGES

    final line inside indented block
";
    assert_eq!(
        crate::parse_review_verdict(indented_then_blank_then_indented),
        None
    );

    let indented_then_real_pass = "\
Quoted example:

    VERDICT: REQUEST CHANGES

VERDICT: PASS
";
    assert_eq!(
        crate::parse_review_verdict(indented_then_real_pass),
        Some(crate::ReviewVerdict::Pass)
    );
}

#[test]
fn r3_p1_07_write_scope_preserves_literal_backslash_and_rejects_corrupt_head() {
    let repo = init_temp_git_repo();
    // Corrupt HEAD ref must fail closed instead of looking like an empty unborn repo.
    let head_path = repo.path().join(".git/refs/heads");
    let branch_file = std::fs::read_dir(&head_path)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    std::fs::write(&branch_file, "not-a-valid-oid\n").unwrap();
    assert!(
        crate::capture_git_tree_snapshot(repo.path()).is_err(),
        "corrupt HEAD must error instead of returning None"
    );

    // Genuine unborn empty repo returns Ok(head: None).
    let unborn = tempfile::tempdir().unwrap();
    let st = flint_host_paths::create_command("git")
        .args(["init"])
        .current_dir(unborn.path())
        .status()
        .unwrap();
    assert!(st.success());
    let snap = crate::capture_git_tree_snapshot(unborn.path()).unwrap();
    assert!(snap.head.is_none());

    // On Unix, a literal backslash filename `src\evil.rs` at repo root MUST NOT
    // match allowed directory `src/`.
    #[cfg(unix)]
    {
        let clean = init_temp_git_repo();
        let base = crate::capture_git_tree_snapshot(clean.path()).unwrap();
        std::fs::write(clean.path().join("src\\evil.rs"), "boom").unwrap();
        let mandate = WorkerMandate {
            allowed_paths: vec!["src".into()],
            ..Default::default()
        };
        let audit = crate::audit_workspace_changes(clean.path(), &mandate, Some(&base)).unwrap();
        assert!(!audit.passed, "literal backslash root file must be rejected: {audit:?}");
        assert!(audit.changed_paths.contains(&"src\\evil.rs".to_string()));
    }
}

#[test]
fn r3_p1_09_async_two_commands_distinct_and_duplicate_advance_cleanly() {
    #[derive(Clone)]
    struct RecordedJob {
        cmd: String,
        attempt_id: String,
        cmd_index: usize,
        job_id: String,
    }
    struct TwoCmdAsyncRunner {
        jobs: Arc<std::sync::Mutex<Vec<RecordedJob>>>,
    }
    impl crate::MissionCheckRunner for TwoCmdAsyncRunner {
        fn run_check(
            &self,
            _mission: &crate::MissionRecord,
            _delegation_id: &str,
            _command: &str,
            _round: u32,
            _run_via_bg_job: bool,
        ) -> anyhow::Result<crate::MissionCheckLaunchOutcome> {
            unreachable!("orchestrator must invoke run_check_with_context")
        }
        fn run_check_with_context(
            &self,
            _mission: &crate::MissionRecord,
            _delegation_id: &str,
            command: &str,
            _round: u32,
            _run_via_bg_job: bool,
            attempt_id: Option<&str>,
            command_index: usize,
            reserved_job_id: Option<&str>,
        ) -> anyhow::Result<crate::MissionCheckLaunchOutcome> {
            let job_id = reserved_job_id.unwrap().to_owned();
            self.jobs.lock().unwrap().push(RecordedJob {
                cmd: command.to_owned(),
                attempt_id: attempt_id.unwrap().to_owned(),
                cmd_index: command_index,
                job_id: job_id.clone(),
            });
            Ok(crate::MissionCheckLaunchOutcome::DeferredToBgJob {
                job_id,
                command: command.to_owned(),
            })
        }
    }

    for (cmds, fail_second) in [
        (vec!["cmd-a".to_string(), "cmd-b".to_string()], false),
        (vec!["same".to_string(), "same".to_string()], false),
        (vec!["same".to_string(), "same".to_string()], true),
    ] {
        let jobs = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
        let coord = sb
            .coord
            .clone()
            .with_delegation_launch_hook(Arc::new(|_, _, _| {}))
            .with_check_runner(Arc::new(TwoCmdAsyncRunner {
                jobs: Arc::clone(&jobs),
            }));
        let m = coord
            .dispatch_mission(DispatchMissionRequest {
                caller_tier: Some(AgentTier::Chief),
                lead_assistant_id: "dev".into(),
                title: "Two cmd async".into(),
                verify_spec: Some(crate::MissionVerifySpec {
                    check_commands: cmds.clone(),
                    max_repair_rounds: 1,
                    run_via_bg_job: true,
                }),
                ..Default::default()
            })
            .unwrap();
        let dlg_id = m.delegation.unwrap().delegation_id;
        sb.store
            .bind_delegation(
                &dlg_id,
                DelegationBinding {
                    target_workspace_id: "ws",
                    project_workspace_id: None,
                    session_id: "s_two",
                    turn_id: "t_two",
                    engine: "Standard",
                    reused_session: false,
                },
            )
            .unwrap();
        sb.store
            .transition_delegation(&dlg_id, DelegationStatus::Running, None)
            .unwrap();
        coord
            .settle_delegation_turn(&dlg_id, DelegationStatus::Completed, Some("done"))
            .unwrap();

        let j0 = jobs.lock().unwrap()[0].clone();
        assert_eq!(j0.cmd_index, 0);
        let act0 = coord
            .record_mission_verify_result_owned(
                &m.mission.id,
                &dlg_id,
                Some(&j0.attempt_id),
                Some(&j0.job_id),
                Some(j0.cmd_index),
                false,
                crate::MissionVerifyEvidence {
                    command: j0.cmd.clone(),
                    command_index: Some(j0.cmd_index),
                    attempt_id: Some(j0.attempt_id.clone()),
                    exit_code: Some(0),
                    job_id: Some(j0.job_id.clone()),
                    passed: true,
                    round: 1,
                    verified_at: now_rfc3339(),
                    output_tail: None,
                },
                None,
            )
            .unwrap();
        assert!(matches!(act0, crate::VerifyGateAction::DeferredToBgJob { .. }));

        let j1 = jobs.lock().unwrap()[1].clone();
        assert_eq!(j1.cmd_index, 1, "second command must receive index=1");
        assert_eq!(j1.attempt_id, j0.attempt_id);
        assert_ne!(j1.job_id, j0.job_id);
        let act1 = coord
            .record_mission_verify_result_owned(
                &m.mission.id,
                &dlg_id,
                Some(&j1.attempt_id),
                Some(&j1.job_id),
                Some(j1.cmd_index),
                false,
                crate::MissionVerifyEvidence {
                    command: j1.cmd.clone(),
                    command_index: Some(j1.cmd_index),
                    attempt_id: Some(j1.attempt_id.clone()),
                    exit_code: Some(if fail_second { 1 } else { 0 }),
                    job_id: Some(j1.job_id.clone()),
                    passed: !fail_second,
                    round: 1,
                    verified_at: now_rfc3339(),
                    output_tail: fail_second.then(|| "boom".into()),
                },
                None,
            )
            .unwrap();
        if fail_second {
            assert!(matches!(act1, crate::VerifyGateAction::RepairRequested { .. }));
        } else {
            assert_eq!(act1, crate::VerifyGateAction::Passed);
            assert_eq!(
                sb.store.get_delegation(&dlg_id).unwrap().unwrap().status,
                DelegationStatus::Completed
            );
        }
    }
}

#[test]
fn r3_p1_06_resume_attempt_inherits_original_baseline_snapshot() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb.coord.clone();
    let repo = init_temp_git_repo();
    let dispatched = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Assistant),
            lead_assistant_id: "lead".into(),
            title: "Worktree resume baseline".into(),
            workspace_path: Some(repo.path().to_string_lossy().into_owned()),
            template_ids: vec!["coder".into()],
            ..Default::default()
        })
        .unwrap();
    let wid = dispatched.workers[0].id.clone();
    assert_eq!(coord.claim_runnable_workers().unwrap().len(), 1);
    assert!(coord.begin_worker(&wid).unwrap());
    let wt_dir = repo.path().to_string_lossy().into_owned();
    sb.store
        .attach_worker_worktree(&wid, "wt_1", &wt_dir, Some("feat/wt1"))
        .unwrap();
    let orig_snap = crate::capture_git_tree_snapshot(repo.path()).unwrap();
    sb.store
        .set_worker_baseline_snapshot_if_empty(&wid, &orig_snap)
        .unwrap();
    // Simulate crash -> interrupted -> resume.
    sb.store.reconcile_startup("new-epoch").unwrap();
    let resumed = coord
        .resume_interrupted_worker(ResumeWorkerRequest {
            worker_id: wid.clone(),
            override_engine: None,
        })
        .unwrap();
    let inherited = sb
        .store
        .get_worker_baseline_snapshot(&resumed.id)
        .unwrap()
        .expect("inherited baseline");
    assert_eq!(inherited.head, orig_snap.head);
}

#[test]
fn r3_p1_02_draft_freeze_and_launch_reject_stale_revision() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));
    let draft = coord
        .upsert_workflow_draft(UpsertWorkflowDraftRequest {
            title: "Draft v1".into(),
            steps: vec![WorkflowDraftStep {
                id: "s1".into(),
                title: "Step 1".into(),
                lead_assistant_id: "dev".into(),
                ..Default::default()
            }],
            ..Default::default()
        })
        .unwrap();
    let (read_a, rev_a) = sb
        .store
        .get_workflow_draft_with_revision(&draft.id)
        .unwrap()
        .unwrap();
    // Concurrent edit B bumps revision.
    coord
        .upsert_workflow_draft(UpsertWorkflowDraftRequest {
            id: Some(draft.id.clone()),
            title: "Draft v2".into(),
            steps: vec![WorkflowDraftStep {
                id: "s1".into(),
                title: "Step 1 edited".into(),
                lead_assistant_id: "dev".into(),
                ..Default::default()
            }],
            ..Default::default()
        })
        .unwrap();
    // Freezing with stale revision A must fail closed.
    let err = coord
        .freeze_workflow_draft_resolved_at_revision(
            &draft.id,
            true,
            Some(&read_a.updated_at),
            Some(rev_a),
            Some(read_a.steps.clone()),
            None,
            None,
        )
        .unwrap_err()
        .to_string();
    assert!(err.contains("changed concurrently"), "unexpected err: {err}");
    // Launching with stale revision A must fail closed.
    let launch_err = coord
        .launch_workflow_draft_resolved_at_revision(
            &draft.id,
            Some(&read_a.updated_at),
            Some(rev_a),
            read_a.steps,
            None,
            None,
        )
        .unwrap_err()
        .to_string();
    assert!(launch_err.contains("changed concurrently"), "unexpected err: {launch_err}");
}

#[test]
fn r3_n01_wake_resume_cas_never_touches_verify_waiting_delegation() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));
    let m = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "dev".into(),
            title: "Verify wait isolation".into(),
            ..Default::default()
        })
        .unwrap();
    let dlg_id = m.delegation.unwrap().delegation_id;
    sb.store
        .bind_delegation(
            &dlg_id,
            DelegationBinding {
                target_workspace_id: "ws",
                project_workspace_id: None,
                session_id: "shared-sess",
                turn_id: "turn-1",
                engine: "Standard",
                reused_session: false,
            },
        )
        .unwrap();
    assert!(sb
        .store
        .prepare_verify_attempt(&m.mission.id, &dlg_id, "att_v1", "verify pending")
        .unwrap());
    assert!(
        !sb.store
            .resume_wake_delegation_cas(&dlg_id, "shared-sess", "job_wake_99")
            .unwrap(),
        "wake resume MUST NOT touch verify-waiting delegation"
    );
    assert_eq!(
        sb.store.get_delegation(&dlg_id).unwrap().unwrap().status,
        DelegationStatus::Waiting
    );
}

#[test]
fn r3_n02_stale_verify_attempt_cas_cannot_complete_new_round() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));
    let m = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "dev".into(),
            title: "Attempt CAS".into(),
            ..Default::default()
        })
        .unwrap();
    let dlg_id = m.delegation.unwrap().delegation_id;
    sb.store
        .bind_delegation(
            &dlg_id,
            DelegationBinding {
                target_workspace_id: "ws",
                project_workspace_id: None,
                session_id: "s-cas",
                turn_id: "t-cas",
                engine: "Standard",
                reused_session: false,
            },
        )
        .unwrap();
    assert!(sb
        .store
        .prepare_verify_attempt(&m.mission.id, &dlg_id, "att_round_2", "waiting")
        .unwrap());
    assert!(
        !sb.store
            .transition_delegation_cas(
                &dlg_id,
                DelegationStatus::Completed,
                Some("stale pass"),
                Some(DelegationStatus::Waiting),
                Some("att_round_1"),
            )
            .unwrap(),
        "stale attempt token must fail CAS"
    );
    assert_eq!(
        sb.store.get_delegation(&dlg_id).unwrap().unwrap().status,
        DelegationStatus::Waiting
    );
}

#[test]
fn r3_n07_n08_n09_n12_n15_workflow_invariants() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));

    // N09: Ordinary dispatch rejects forged redoneFromMissionId.
    let forged = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "dev".into(),
            title: "Forged redo".into(),
            redone_from_mission_id: Some("msn_other".into()),
            ..Default::default()
        })
        .unwrap_err()
        .to_string();
    assert!(forged.contains("redoneFromMissionId"), "unexpected err: {forged}");

    // N08 + N15 + N07: Dynamic root A (no workflow_id), review R sets reviewOfMissionId=A
    // WITHOUT explicit dependsOnMissionIds -> auto-added as dep & planned; conflicting
    // max_rounds rejected.
    let a = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "dev".into(),
            title: "Root A".into(),
            max_rounds: Some(1),
            ..Default::default()
        })
        .unwrap();
    let r = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "rev".into(),
            title: "Review R".into(),
            review_of_mission_id: Some(a.mission.id.clone()),
            on_reject_mission_id: Some(a.mission.id.clone()),
            send_back_limit: Some(0),
            ..Default::default()
        })
        .unwrap();
    // N15: auto-added forward dep & starts Planned!
    assert_eq!(r.mission.status, MissionStatus::Planned);
    assert!(r.mission.depends_on_mission_ids.contains(&a.mission.id));
    // N07: inherited max_rounds=1 from workflow_meta, conflicting max_rounds=4 rejected!
    assert_eq!(r.mission.max_rounds, 1);
    let conflict = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "extra".into(),
            title: "Appended node".into(),
            workflow_id: Some(a.mission.id.clone()),
            max_rounds: Some(4),
            ..Default::default()
        })
        .unwrap_err()
        .to_string();
    assert!(conflict.contains("Conflicting maxRounds"), "unexpected err: {conflict}");

    // N08: Redoing dynamic root A preserves stable workflow_id = A.id across A' and R.
    let redone_a = coord
        .redo_mission(crate::RedoMissionRequest {
            mission_id: a.mission.id.clone(),
            discard_reason: "better approach".into(),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(
        redone_a.mission.workflow_id.as_deref(),
        Some(a.mission.id.as_str())
    );
    let r_after = sb.store.get_mission(&r.mission.id).unwrap().unwrap();
    assert_eq!(r_after.workflow_id.as_deref(), Some(a.mission.id.as_str()));
    assert!(r_after.depends_on_mission_ids.contains(&redone_a.mission.id));

    // Complete A', bind and start R, then trip circuit breaker (limit=0) -> N12 captures
    // R's delegation session & turn_id for cleanup AND N06 keeps it blocked after reconcile.
    let a_dlg = redone_a.delegation.unwrap().delegation_id;
    let _ = coord.claim_runnable_delegations().unwrap();
    assert_eq!(
        sb.store.get_delegation(&a_dlg).unwrap().unwrap().status,
        DelegationStatus::Starting
    );
    assert!(sb
        .store
        .bind_delegation(
            &a_dlg,
            DelegationBinding {
                target_workspace_id: "ws",
                project_workspace_id: None,
                session_id: "s-a2",
                turn_id: "t-a2",
                engine: "Standard",
                reused_session: false,
            },
        )
        .unwrap());
    assert!(sb
        .store
        .transition_delegation(&a_dlg, DelegationStatus::Running, None)
        .unwrap());
    assert!(sb
        .store
        .transition_delegation(&a_dlg, DelegationStatus::Completed, Some("done"))
        .unwrap());
    let r_dlg = r.delegation.unwrap().delegation_id;
    let _ = coord.claim_runnable_delegations().unwrap();
    assert_eq!(
        sb.store.get_delegation(&r_dlg).unwrap().unwrap().status,
        DelegationStatus::Starting
    );
    assert!(sb
        .store
        .bind_delegation(
            &r_dlg,
            DelegationBinding {
                target_workspace_id: "ws",
                project_workspace_id: None,
                session_id: "s-rev-live",
                turn_id: "t-rev-live",
                engine: "Standard",
                reused_session: false,
            },
        )
        .unwrap());
    assert!(sb
        .store
        .transition_delegation(&r_dlg, DelegationStatus::Running, None)
        .unwrap());
    let (sb_res, cleanup) = coord
        .send_back_mission_with_cleanup(crate::SendBackMissionRequest {
            mission_id: r.mission.id.clone(),
            reason: "needs work".into(),
        })
        .unwrap();
    assert!(sb_res.circuit_broken);
    assert!(
        cleanup
            .delegation_sessions
            .iter()
            .any(|(d, s, t)| d == &r_dlg && s == "s-rev-live" && t.as_deref() == Some("t-rev-live")),
        "N12: circuit breaker must capture live review session & turn_id, got {cleanup:?}"
    );
    assert!(sb.store.is_mission_manual_blocked(&r.mission.id).unwrap());
    sb.store.reconcile_startup("restart-epoch").unwrap();
    assert_eq!(
        sb.store.get_mission(&r.mission.id).unwrap().unwrap().status,
        MissionStatus::NeedsApproval,
        "N06: circuit-broken mission must stay NeedsApproval across restart"
    );
}

#[tokio::test]
async fn r3_n04_uses_worktree_handoff_rejects_missing_checkout_without_main_fallback() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let ran_verify = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let flag = Arc::clone(&ran_verify);
    struct PanicIfCalledRunner(Arc<std::sync::atomic::AtomicBool>);
    impl crate::MissionCheckRunner for PanicIfCalledRunner {
        fn run_check(
            &self,
            _m: &crate::MissionRecord,
            _d: &str,
            cmd: &str,
            round: u32,
            _bg: bool,
        ) -> anyhow::Result<crate::MissionCheckLaunchOutcome> {
            self.0.store(true, std::sync::atomic::Ordering::SeqCst);
            Ok(crate::MissionCheckLaunchOutcome::Completed(
                crate::MissionVerifyEvidence {
                    command: cmd.to_owned(),
                    passed: true,
                    round,
                    verified_at: now_rfc3339(),
                    ..Default::default()
                },
            ))
        }
    }
    let coord = sb
        .coord
        .clone()
        .with_check_runner(Arc::new(PanicIfCalledRunner(flag)));
    let repo = init_temp_git_repo();
    let d = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Assistant),
            lead_assistant_id: "dev".into(),
            title: "Worktree not attached".into(),
            workspace_path: Some(repo.path().to_string_lossy().into_owned()),
            template_ids: vec!["coder".into()],
            verify_spec: Some(crate::MissionVerifySpec {
                check_commands: vec!["echo should-not-run".into()],
                max_repair_rounds: 1,
                run_via_bg_job: false,
            }),
            ..Default::default()
        })
        .unwrap();
    let wid = d.workers[0].id.clone();
    assert_eq!(coord.claim_runnable_workers().unwrap().len(), 1);
    let apr = coord
        .record_worker_handoff(
            WorkerHandoff {
                worker_id: wid,
                outcome: Some(HandoffOutcome::Succeeded),
                summary: "attempted early handoff".into(),
                ..Default::default()
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(apr.kind, ApprovalKind::Escalation);
    assert!(
        !ran_verify.load(std::sync::atomic::Ordering::SeqCst),
        "N04: verify must never fall back to main repo when worktree is unattached"
    );
}

#[tokio::test]
async fn r3_n13_worker_verify_rejects_unsupported_async_bg_job_policy() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    struct CountingDeferRunner {
        starts: Arc<AtomicUsize>,
    }
    impl crate::MissionCheckRunner for CountingDeferRunner {
        fn run_check(
            &self,
            _m: &crate::MissionRecord,
            _d: &str,
            cmd: &str,
            _round: u32,
            _run_via_bg_job: bool,
        ) -> anyhow::Result<crate::MissionCheckLaunchOutcome> {
            self.starts.fetch_add(1, Ordering::SeqCst);
            Ok(crate::MissionCheckLaunchOutcome::DeferredToBgJob {
                job_id: "job_async".into(),
                command: cmd.to_owned(),
            })
        }
    }
    let starts = Arc::new(AtomicUsize::new(0));
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb.coord.clone().with_check_runner(Arc::new(CountingDeferRunner {
        starts: Arc::clone(&starts),
    }));
    let repo = init_temp_git_repo();
    let d = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Assistant),
            lead_assistant_id: "dev".into(),
            title: "Readonly async verify".into(),
            workspace_path: Some(repo.path().to_string_lossy().into_owned()),
            template_ids: vec!["researcher".into()],
            verify_spec: Some(crate::MissionVerifySpec {
                check_commands: vec!["echo check".into()],
                max_repair_rounds: 1,
                run_via_bg_job: true,
            }),
            ..Default::default()
        })
        .unwrap();
    let wid = d.workers[0].id.clone();
    assert_eq!(coord.claim_runnable_workers().unwrap().len(), 1);
    let apr = coord
        .record_worker_handoff(
            WorkerHandoff {
                worker_id: wid,
                outcome: Some(HandoffOutcome::Succeeded),
                summary: "done".into(),
                ..Default::default()
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(apr.kind, ApprovalKind::Escalation);
    assert!(apr.summary.contains("does not support async bg_job policy"));
    assert_eq!(
        starts.load(Ordering::SeqCst),
        0,
        "N13: runner must NEVER be started when run_via_bg_job=true is rejected for workers"
    );
}

#[test]
fn r4_n02_concurrent_manual_send_back_makes_auto_reject_stale_noop() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));
    let a = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "dev".into(),
            title: "Task A".into(),
            workflow_id: Some("wf_n02".into()),
            send_back_limit: Some(1),
            ..Default::default()
        })
        .unwrap();
    let a_dlg = a.delegation.unwrap();
    sb.store
        .bind_delegation(
            &a_dlg.delegation_id,
            DelegationBinding {
                target_workspace_id: "ws",
                project_workspace_id: None,
                session_id: "sess-a",
                turn_id: "t-a",
                engine: "standard",
                reused_session: false,
            },
        )
        .unwrap();
    assert!(coord
        .transition_delegation(&a_dlg.delegation_id, DelegationStatus::Completed, Some("A done"))
        .unwrap());

    let r = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "reviewer".into(),
            title: "Review R".into(),
            workflow_id: Some("wf_n02".into()),
            depends_on_mission_ids: vec![a.mission.id.clone()],
            review_of_mission_id: Some(a.mission.id.clone()),
            on_reject_mission_id: Some(a.mission.id.clone()),
            send_back_limit: Some(1),
            ..Default::default()
        })
        .unwrap();
    let r_dlg = r.delegation.unwrap();
    sb.store
        .bind_delegation(
            &r_dlg.delegation_id,
            DelegationBinding {
                target_workspace_id: "ws",
                project_workspace_id: None,
                session_id: "sess-r",
                turn_id: "t-r",
                engine: "standard",
                reused_session: false,
            },
        )
        .unwrap();
    assert!(sb
        .store
        .prepare_verify_attempt(&r.mission.id, &r_dlg.delegation_id, "att_stale", "waiting")
        .unwrap());

    // Concurrent manual send-back runs first, rotating R's attempt and consuming send_back_limit=1.
    coord
        .send_back_mission(crate::SendBackMissionRequest {
            mission_id: r.mission.id.clone(),
            reason: "manual bounce".into(),
        })
        .unwrap();
    let r_after_manual = sb.store.get_mission(&r.mission.id).unwrap().unwrap();
    assert_eq!(r_after_manual.send_back_count, 1);
    assert_eq!(r_after_manual.status, MissionStatus::Planned);

    // Late auto-reject callback carrying old `att_stale` and `Waiting` must be a clean no-op
    // and must NOT trip the circuit breaker (needs_approval / manual_blocked).
    let (changed, cleanup) = coord
        .transition_delegation_cas_with_cleanup(
            &r_dlg.delegation_id,
            DelegationStatus::Completed,
            Some("VERDICT: REQUEST CHANGES\nReason: stale callback"),
            Some(DelegationStatus::Waiting),
            Some("att_stale"),
        )
        .unwrap();
    assert!(!changed, "stale auto-reject must return changed=false");
    assert!(cleanup.is_none(), "stale auto-reject must return no cleanup");
    let r_after_stale = sb.store.get_mission(&r.mission.id).unwrap().unwrap();
    assert_eq!(r_after_stale.status, MissionStatus::Planned);
    assert_eq!(r_after_stale.send_back_count, 1);
    assert!(!sb.store.is_mission_manual_blocked(&r.mission.id).unwrap());
}

#[test]
fn r4_n12_verify_pass_auto_reject_runs_cleanup_and_reschedules_target() {
    struct PassRunner;
    impl crate::MissionCheckRunner for PassRunner {
        fn run_check(
            &self,
            _m: &crate::MissionRecord,
            _d: &str,
            cmd: &str,
            round: u32,
            _run_via_bg_job: bool,
        ) -> anyhow::Result<crate::MissionCheckLaunchOutcome> {
            Ok(crate::MissionCheckLaunchOutcome::Completed(
                crate::MissionVerifyEvidence {
                    command: cmd.to_owned(),
                    command_index: Some(0),
                    attempt_id: None,
                    exit_code: Some(0),
                    job_id: None,
                    output_tail: Some("ok".into()),
                    passed: true,
                    round,
                    verified_at: crate::types::now_rfc3339(),
                },
            ))
        }
    }
    let events = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let ev_cleanup = Arc::clone(&events);
    let ev_launch = Arc::clone(&events);
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_check_runner(Arc::new(PassRunner))
        .with_attempt_cleanup_hook(Arc::new(move |target, _reason| {
            ev_cleanup
                .lock()
                .unwrap()
                .push(format!("cleanup:{}", target.mission_ids.join(",")));
        }))
        .with_delegation_launch_hook(Arc::new(move |dlg, _ws, _mandate| {
            ev_launch
                .lock()
                .unwrap()
                .push(format!("launch:{}", dlg.mission_id));
        }));

    let a = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "dev".into(),
            title: "Upstream A".into(),
            workflow_id: Some("wf_n12".into()),
            ..Default::default()
        })
        .unwrap();
    let a_dlg = a.delegation.unwrap();
    sb.store
        .bind_delegation(
            &a_dlg.delegation_id,
            DelegationBinding {
                target_workspace_id: "ws",
                project_workspace_id: None,
                session_id: "sess-a-n12",
                turn_id: "t-a",
                engine: "standard",
                reused_session: false,
            },
        )
        .unwrap();
    assert!(coord
        .transition_delegation(&a_dlg.delegation_id, DelegationStatus::Completed, Some("A v1"))
        .unwrap());

    let r = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "reviewer".into(),
            title: "Review R".into(),
            workflow_id: Some("wf_n12".into()),
            depends_on_mission_ids: vec![a.mission.id.clone()],
            review_of_mission_id: Some(a.mission.id.clone()),
            on_reject_mission_id: Some(a.mission.id.clone()),
            verify_spec: Some(crate::MissionVerifySpec {
                check_commands: vec!["echo ok".into()],
                max_repair_rounds: 1,
                run_via_bg_job: true,
            }),
            ..Default::default()
        })
        .unwrap();
    let r_dlg = r.delegation.unwrap();
    sb.store
        .bind_delegation(
            &r_dlg.delegation_id,
            DelegationBinding {
                target_workspace_id: "ws",
                project_workspace_id: None,
                session_id: "sess-r-n12",
                turn_id: "t-r",
                engine: "standard",
                reused_session: false,
            },
        )
        .unwrap();
    let att = "att_n12";
    assert!(sb
        .store
        .prepare_verify_attempt(
            &r.mission.id,
            &r_dlg.delegation_id,
            att,
            "VERDICT: REQUEST CHANGES\nReason: fix formatting\n[flint: verify gate pending round 1/2]",
        )
        .unwrap());
    assert!(sb
        .store
        .register_active_verify_command(&r.mission.id, att, 0, Some("job_vg_n12"))
        .unwrap());
    events.lock().unwrap().clear();

    let action = coord
        .record_mission_verify_result_owned(
            &r.mission.id,
            &r_dlg.delegation_id,
            Some(att),
            Some("job_vg_n12"),
            Some(0),
            false,
            crate::MissionVerifyEvidence {
                command: "echo ok".into(),
                command_index: Some(0),
                attempt_id: Some(att.into()),
                exit_code: Some(0),
                job_id: Some("job_vg_n12".into()),
                output_tail: Some("ok".into()),
                passed: true,
                round: 1,
                verified_at: crate::types::now_rfc3339(),
            },
            None,
        )
        .unwrap();
    assert_eq!(action, crate::VerifyGateAction::Passed);

    let log = events.lock().unwrap().clone();
    let cleanup_idx = log
        .iter()
        .position(|e| e.starts_with("cleanup:"))
        .expect("cleanup hook must run on verify-triggered auto send-back");
    let launch_target = format!("launch:{}", a.mission.id);
    let launch_idx = log
        .iter()
        .position(|e| e == &launch_target)
        .expect("upstream A must be automatically relaunched by schedule() without manual claim");
    assert!(
        cleanup_idx < launch_idx,
        "cleanup must run BEFORE rescheduling target A, got {log:?}"
    );
}

#[test]
fn r4_n18_direct_dispatch_indirect_dynamic_root_send_back_succeeds() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));

    // A has NO explicit workflow_id (dynamic root).
    let a = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "dev".into(),
            title: "Root A".into(),
            ..Default::default()
        })
        .unwrap();
    assert!(a.mission.workflow_id.is_none());
    let a_dlg = a.delegation.unwrap();
    sb.store
        .bind_delegation(
            &a_dlg.delegation_id,
            DelegationBinding {
                target_workspace_id: "ws",
                project_workspace_id: None,
                session_id: "sess-a-n18",
                turn_id: "t-a",
                engine: "standard",
                reused_session: false,
            },
        )
        .unwrap();
    coord
        .transition_delegation(&a_dlg.delegation_id, DelegationStatus::Completed, Some("A ok"))
        .unwrap();

    // B depends on A and inherits workflow_id = A.id.
    let b = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "dev".into(),
            title: "Mid B".into(),
            depends_on_mission_ids: vec![a.mission.id.clone()],
            ..Default::default()
        })
        .unwrap();
    assert_eq!(b.mission.workflow_id.as_deref(), Some(a.mission.id.as_str()));
    let b_dlg = b.delegation.unwrap();
    sb.store
        .bind_delegation(
            &b_dlg.delegation_id,
            DelegationBinding {
                target_workspace_id: "ws",
                project_workspace_id: None,
                session_id: "sess-b-n18",
                turn_id: "t-b",
                engine: "standard",
                reused_session: false,
            },
        )
        .unwrap();
    coord
        .transition_delegation(&b_dlg.delegation_id, DelegationStatus::Completed, Some("B ok"))
        .unwrap();

    // R depends ONLY on B, reviews B, and sets onReject = A (indirect dynamic root!).
    let r = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "reviewer".into(),
            title: "Review R".into(),
            depends_on_mission_ids: vec![b.mission.id.clone()],
            review_of_mission_id: Some(b.mission.id.clone()),
            on_reject_mission_id: Some(a.mission.id.clone()),
            ..Default::default()
        })
        .unwrap();
    let r_dlg = r.delegation.unwrap();
    sb.store
        .bind_delegation(
            &r_dlg.delegation_id,
            DelegationBinding {
                target_workspace_id: "ws",
                project_workspace_id: None,
                session_id: "sess-r-n18",
                turn_id: "t-r",
                engine: "standard",
                reused_session: false,
            },
        )
        .unwrap();

    let bounced = coord
        .send_back_mission(crate::SendBackMissionRequest {
            mission_id: r.mission.id.clone(),
            reason: "fix root A".into(),
        })
        .expect("N18: indirect dynamic root send-back must succeed");
    assert_eq!(bounced.bounced_to_mission_id, a.mission.id);
    // `send_back_mission` resets A -> B -> R and immediately calls `schedule()`,
    // so dynamic root A is already claimed back into Running with bounce feedback.
    let a_after = sb.store.get_mission(&a.mission.id).unwrap().unwrap();
    assert_eq!(a_after.status, MissionStatus::Running);
    assert_eq!(a_after.workflow_round, 1);
    assert!(a_after.summary.contains("Review Sent Back"));
    assert_eq!(
        sb.store.get_mission(&b.mission.id).unwrap().unwrap().status,
        MissionStatus::Planned
    );
    assert_eq!(
        sb.store.get_mission(&r.mission.id).unwrap().unwrap().status,
        MissionStatus::Planned
    );
}

#[test]
fn r4_n19_verify_launch_failure_cascades_downstream_planned_missions() {
    struct FailStartRunner;
    impl crate::MissionCheckRunner for FailStartRunner {
        fn run_check(
            &self,
            _m: &crate::MissionRecord,
            _d: &str,
            _cmd: &str,
            _round: u32,
            _run_via_bg_job: bool,
        ) -> anyhow::Result<crate::MissionCheckLaunchOutcome> {
            Err(anyhow::anyhow!("bg job adapter unavailable"))
        }
    }
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_check_runner(Arc::new(FailStartRunner))
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));

    let a = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "dev".into(),
            title: "Upstream A".into(),
            verify_spec: Some(crate::MissionVerifySpec {
                check_commands: vec!["echo check".into()],
                max_repair_rounds: 1,
                run_via_bg_job: true,
            }),
            ..Default::default()
        })
        .unwrap();
    let a_dlg = a.delegation.unwrap();
    sb.store
        .bind_delegation(
            &a_dlg.delegation_id,
            DelegationBinding {
                target_workspace_id: "ws",
                project_workspace_id: None,
                session_id: "sess-a-n19",
                turn_id: "t-a",
                engine: "standard",
                reused_session: false,
            },
        )
        .unwrap();

    let b = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "dev".into(),
            title: "Downstream B".into(),
            depends_on_mission_ids: vec![a.mission.id.clone()],
            ..Default::default()
        })
        .unwrap();
    assert_eq!(b.mission.status, MissionStatus::Planned);

    let err = coord.evaluate_mission_verify_gate(&a.mission.id, &a_dlg.delegation_id, Some("done"));
    assert!(err.is_err(), "verify start failure must propagate error");
    assert_eq!(
        sb.store.get_mission(&a.mission.id).unwrap().unwrap().status,
        MissionStatus::Failed
    );
    assert_eq!(
        sb.store.get_mission(&b.mission.id).unwrap().unwrap().status,
        MissionStatus::Cancelled,
        "N19: Planned downstream mission B must be cascade-cancelled when A's verify fails to start"
    );
}

#[test]
fn r5_n02_no_verify_spec_auto_reject_uses_cas_against_manual_send_back() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));
    let a = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "dev".into(),
            title: "Impl A no verify".into(),
            ..Default::default()
        })
        .unwrap();
    let a_dlg = a.delegation.unwrap();
    sb.store
        .bind_delegation(
            &a_dlg.delegation_id,
            DelegationBinding {
                target_workspace_id: "ws",
                project_workspace_id: None,
                session_id: "sess-a-r5-n02",
                turn_id: "t-a-1",
                engine: "standard",
                reused_session: false,
            },
        )
        .unwrap();
    coord
        .transition_delegation(&a_dlg.delegation_id, DelegationStatus::Completed, Some("done"))
        .unwrap();

    // Review mission R WITHOUT verifySpec and with send_back_limit = 1.
    let r = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "reviewer".into(),
            title: "Review R no verify".into(),
            depends_on_mission_ids: vec![a.mission.id.clone()],
            review_of_mission_id: Some(a.mission.id.clone()),
            on_reject_mission_id: Some(a.mission.id.clone()),
            send_back_limit: Some(1),
            ..Default::default()
        })
        .unwrap();
    let r_dlg = r.delegation.unwrap();
    assert!(
        sb.store.get_mission(&r.mission.id).unwrap().unwrap().verify_attempt_id.is_none(),
        "precondition: verify_attempt_id starts NULL without verifySpec"
    );
    sb.store
        .bind_delegation(
            &r_dlg.delegation_id,
            DelegationBinding {
                target_workspace_id: "ws",
                project_workspace_id: None,
                session_id: "sess-r-r5-n02",
                turn_id: "t-r-old",
                engine: "standard",
                reused_session: false,
            },
        )
        .unwrap();
    coord
        .transition_delegation(&r_dlg.delegation_id, DelegationStatus::Running, None)
        .unwrap();

    // Concurrent manual send-back runs first, consuming send_back_limit=1 and rotating verify_attempt_id.
    coord
        .send_back_mission(crate::SendBackMissionRequest {
            mission_id: r.mission.id.clone(),
            reason: "manual bounce first".into(),
        })
        .unwrap();
    let r_after_manual = sb.store.get_mission(&r.mission.id).unwrap().unwrap();
    assert_eq!(r_after_manual.send_back_count, 1);
    assert!(r_after_manual.verify_attempt_id.is_some());

    // Even if the new round immediately starts with a new turn_id, the stale non-verifySpec
    // auto-reject guard (NULL attempt + old turn_id) MUST cleanly no-op and NOT trip the breaker.
    sb.store
        .bind_delegation(
            &a_dlg.delegation_id,
            DelegationBinding {
                target_workspace_id: "ws",
                project_workspace_id: None,
                session_id: "sess-a-r5-n02-new",
                turn_id: "t-a-2",
                engine: "standard",
                reused_session: false,
            },
        )
        .unwrap();
    coord
        .transition_delegation(&a_dlg.delegation_id, DelegationStatus::Completed, Some("done 2"))
        .unwrap();
    sb.store
        .bind_delegation(
            &r_dlg.delegation_id,
            DelegationBinding {
                target_workspace_id: "ws",
                project_workspace_id: None,
                session_id: "sess-r-r5-n02-new",
                turn_id: "t-r-new",
                engine: "standard",
                reused_session: false,
            },
        )
        .unwrap();
    coord
        .transition_delegation(&r_dlg.delegation_id, DelegationStatus::Running, None)
        .unwrap();

    let stale_outcome = sb
        .store
        .execute_send_back_atomic(
            &r.mission.id,
            "stale auto reject",
            Some("VERDICT: REQUEST CHANGES\nReason: stale"),
            crate::store::SendBackCasGuard {
                expected_status: Some(DelegationStatus::Running),
                expected_verify_attempt: Some(None),
                expected_turn_id: Some("t-r-old"),
            },
        )
        .unwrap();
    assert!(
        stale_outcome.is_none(),
        "N02: stale non-verifySpec auto-reject must return Ok(None) after manual send-back"
    );
    let r_final = sb.store.get_mission(&r.mission.id).unwrap().unwrap();
    assert_eq!(r_final.send_back_count, 1);
    assert_ne!(r_final.status, MissionStatus::NeedsApproval);
    assert!(!sb.store.is_mission_manual_blocked(&r.mission.id).unwrap());

    // Also verify coordinator's no-verifySpec entry (`transition_delegation`) still bounces cleanly
    // when it genuinely owns the live attempt (and trips breaker at send_back_limit=1).
    let (changed, cleanup) = coord
        .transition_delegation_with_cleanup(
            &r_dlg.delegation_id,
            DelegationStatus::Completed,
            Some("VERDICT: REQUEST CHANGES\nReason: genuine second reject"),
        )
        .unwrap();
    assert!(changed);
    assert!(cleanup.is_some());
    assert_eq!(
        sb.store.get_mission(&r.mission.id).unwrap().unwrap().status,
        MissionStatus::NeedsApproval
    );
}

#[test]
fn r5_n21_send_back_cleanup_captures_old_attempt_id_for_generation_guard() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));
    let a = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "dev".into(),
            title: "Impl A reused session".into(),
            target_session_id: Some("sess-reused-a".into()),
            session_policy: Some(SessionReusePolicy::Reuse),
            ..Default::default()
        })
        .unwrap();
    let a_dlg = a.delegation.unwrap();
    sb.store
        .bind_delegation(
            &a_dlg.delegation_id,
            DelegationBinding {
                target_workspace_id: "ws",
                project_workspace_id: None,
                session_id: "sess-reused-a",
                turn_id: "t-a-old",
                engine: "standard",
                reused_session: true,
            },
        )
        .unwrap();
    assert!(sb
        .store
        .prepare_verify_attempt(&a.mission.id, &a_dlg.delegation_id, "att_a_old", "waiting")
        .unwrap());
    coord
        .transition_delegation(&a_dlg.delegation_id, DelegationStatus::Completed, Some("done"))
        .unwrap();

    let r = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "reviewer".into(),
            title: "Review R".into(),
            depends_on_mission_ids: vec![a.mission.id.clone()],
            review_of_mission_id: Some(a.mission.id.clone()),
            on_reject_mission_id: Some(a.mission.id.clone()),
            ..Default::default()
        })
        .unwrap();
    let (_res, cleanup) = coord
        .send_back_mission_with_cleanup(crate::SendBackMissionRequest {
            mission_id: r.mission.id.clone(),
            reason: "rework on reused session".into(),
        })
        .unwrap();
    let gen_a = cleanup
        .delegation_generations
        .iter()
        .find(|g| g.delegation_id == a_dlg.delegation_id)
        .expect("N21: cleanup must capture delegation generation for target A");
    assert_eq!(gen_a.session_id, "sess-reused-a");
    assert_eq!(gen_a.old_attempt_id.as_deref(), Some("att_a_old"));
    let a_after = sb.store.get_mission(&a.mission.id).unwrap().unwrap();
    assert_ne!(
        a_after.verify_attempt_id.as_deref(),
        Some("att_a_old"),
        "A's verify_attempt_id must rotate after send-back"
    );
}

#[test]
fn r5_n22_stale_failure_cascade_does_not_cancel_bounced_downstream() {
    let sb = Sandbox::new(Arc::new(LedgerOnlyMergeExecutor));
    let coord = sb
        .coord
        .clone()
        .with_delegation_launch_hook(Arc::new(|_, _, _| {}));
    let a = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "dev".into(),
            title: "Upstream A".into(),
            ..Default::default()
        })
        .unwrap();
    let a_dlg = a.delegation.unwrap();
    sb.store
        .bind_delegation(
            &a_dlg.delegation_id,
            DelegationBinding {
                target_workspace_id: "ws",
                project_workspace_id: None,
                session_id: "sess-a-n22",
                turn_id: "t-a-n22",
                engine: "standard",
                reused_session: false,
            },
        )
        .unwrap();
    assert!(sb
        .store
        .prepare_verify_attempt(&a.mission.id, &a_dlg.delegation_id, "att_fail_1", "waiting")
        .unwrap());
    let b = coord
        .dispatch_mission(DispatchMissionRequest {
            caller_tier: Some(AgentTier::Chief),
            lead_assistant_id: "reviewer".into(),
            title: "Review B".into(),
            depends_on_mission_ids: vec![a.mission.id.clone()],
            review_of_mission_id: Some(a.mission.id.clone()),
            on_reject_mission_id: Some(a.mission.id.clone()),
            ..Default::default()
        })
        .unwrap();

    // A fails on att_fail_1 (without running cascade yet).
    assert!(sb
        .store
        .transition_delegation_cas(
            &a_dlg.delegation_id,
            DelegationStatus::Failed,
            Some("verify start failed"),
            Some(DelegationStatus::Waiting),
            Some("att_fail_1"),
        )
        .unwrap());

    // Manual send-back on B runs before old cascade, resetting A & B and rotating A's attempt.
    coord
        .send_back_mission(crate::SendBackMissionRequest {
            mission_id: b.mission.id.clone(),
            reason: "retry chain".into(),
        })
        .unwrap();
    assert_eq!(
        sb.store.get_mission(&a.mission.id).unwrap().unwrap().status,
        MissionStatus::Running
    );
    assert_eq!(
        sb.store.get_mission(&b.mission.id).unwrap().unwrap().status,
        MissionStatus::Planned
    );

    // Case 1: Stale cascade while A is Planned must be a no-op.
    let cancelled = sb
        .store
        .cascade_blocked_downstream_missions(&a.mission.id, "stale fail", Some(Some("att_fail_1")))
        .unwrap();
    assert!(
        cancelled.is_empty(),
        "N22: stale cascade must not cancel bounced B while A is planned"
    );
    assert_eq!(
        sb.store.get_mission(&b.mission.id).unwrap().unwrap().status,
        MissionStatus::Planned
    );

    // Case 2: Even if A's new round fails on the rotated attempt_id, the OLD cascade
    // bound to att_fail_1 MUST still be a no-op!
    sb.store
        .bind_delegation(
            &a_dlg.delegation_id,
            DelegationBinding {
                target_workspace_id: "ws",
                project_workspace_id: None,
                session_id: "sess-a-n22-r2",
                turn_id: "t-a-n22-r2",
                engine: "standard",
                reused_session: false,
            },
        )
        .unwrap();
    let a_att_2 = sb
        .store
        .get_mission(&a.mission.id)
        .unwrap()
        .unwrap()
        .verify_attempt_id
        .expect("rotated attempt id");
    assert_ne!(a_att_2, "att_fail_1");
    assert!(sb
        .store
        .transition_delegation_cas(
            &a_dlg.delegation_id,
            DelegationStatus::Failed,
            Some("round 2 fail"),
            None,
            Some(&a_att_2),
        )
        .unwrap());
    let cancelled_stale_r2 = sb
        .store
        .cascade_blocked_downstream_missions(&a.mission.id, "stale fail", Some(Some("att_fail_1")))
        .unwrap();
    assert!(
        cancelled_stale_r2.is_empty(),
        "N22: stale cascade from att_fail_1 must not cancel B after attempt rotated to {a_att_2}"
    );
    assert_eq!(
        sb.store.get_mission(&b.mission.id).unwrap().unwrap().status,
        MissionStatus::Planned
    );
}
