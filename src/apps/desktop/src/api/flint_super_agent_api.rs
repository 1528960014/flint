//! Desktop Tauri command surface for Flint's 3-tier Super-Agent backend.
//!
//! Keeps all orchestration and 3-tier memory logic inside `openbitfun_core::flint_super_agent`
//! and wires only Desktop-specific host concerns here:
//! - Remote-workspace guard (loud degradation, never silent local fallback)
//! - Real Git serial merge execution via `process_manager::create_tokio_command`
//! - Worktree claim release on clean merge
//! - Tauri event delivery (`flint://super-agent-updated`, `flint://chief-alert`)

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, Weak};

use async_trait::async_trait;
use openbitfun_core::flint_super_agent::{
    AgentTier, ApprovalDecision, ApprovalItem, AssistantProfileCard, AssistantSessionSummary,
    BatchApprovalResult, ChiefConfig, ChiefConfigPatch, ChiefMemoryBridge,
    ChiefMemorySearchResponse, DelegationRecord, DelegationStatus, DispatchMissionRequest,
    DispatchMissionResult, DistillCooldownRequest, DistillCooldownResult,
    LaunchWorkflowDraftRequest, LaunchWorkflowDraftResult, ListAssistantSessionsRequest,
    ListAssistantSessionsResponse, MergeExecutor, MergeOutcome, MergeRequest, MergeReview,
    ProactiveAlert, ReinforceSquadRequest, ResumeWorkerRequest, SuperAgentCoordinator,
    SuperAgentOverview, SuperAgentStore, UpdateAssistantProfileRequest,
    UpsertWorkflowDraftRequest, VectorModelConfig, VectorModelConfigWrite, WorkerHandoff,
    WorkerMandate, WorkerRunRecord, WorkerRunStatus, WorkflowDraftRecord, CHIEF_ALERT_EVENT,
    DEFAULT_CHIEF_ID, SUPER_AGENT_UPDATED_EVENT,
};
use openbitfun_core::service::workspace::WorkspaceInfo;
use openbitfun_core::service::worktree::{
    WorktreeListRequest, WorktreeRemoveRequest, WorktreeService,
};
use openbitfun_core_types::{SessionKind, WorkspaceKind, WorktreeSummary};
use openbitfun_services_core::process_manager::create_tokio_command;
use openbitfun_services_core::session::{SessionStatus, TurnStatus};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

use crate::api::flint_api::workers as desktop_workers;
use crate::api::AppState;
use crate::runtime::{DesktopRuntimeContext, DesktopSessionScopeRequest};

/// Desktop merge executor plugged into the serial Merge Queue.
/// Performs clean Git merges via `create_tokio_command`, detects conflict files,
/// aborts conflicted merges cleanly, and releases managed worktree claims on success.
struct DesktopGitMergeExecutor;

static APPROVAL_REPOSITORY_LOCKS: LazyLock<Mutex<HashMap<PathBuf, Weak<AsyncMutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

async fn lock_approval_repository(root: &str) -> Result<OwnedMutexGuard<()>, String> {
    let common = git_checked(
        root,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )
    .await?;
    let common = Path::new(common.trim_end_matches(['\r', '\n']))
        .canonicalize()
        .map_err(|error| format!("Cannot resolve Git repository: {error}"))?;
    let lock = {
        let mut locks = APPROVAL_REPOSITORY_LOCKS
            .lock()
            .expect("approval repository lock map poisoned");
        locks.retain(|_, lock| lock.strong_count() > 0);
        if let Some(lock) = locks.get(&common).and_then(Weak::upgrade) {
            lock
        } else {
            let lock = Arc::new(AsyncMutex::new(()));
            locks.insert(common, Arc::downgrade(&lock));
            lock
        }
    };
    Ok(lock.lock_owned().await)
}

#[async_trait]
impl MergeExecutor for DesktopGitMergeExecutor {
    async fn execute_merge(&self, req: &MergeRequest) -> MergeOutcome {
        match merge_worktree(req).await {
            Ok(outcome) => outcome,
            Err(message) => MergeOutcome::Failed { message },
        }
    }

    async fn capture_review(&self, req: &MergeRequest) -> anyhow::Result<MergeReview> {
        let (root, worktree) = approval_worktree(req).await.map_err(anyhow::Error::msg)?;
        let _guard = lock_approval_repository(&root)
            .await
            .map_err(anyhow::Error::msg)?;
        snapshot_review(req, &root, &worktree)
            .await
            .map_err(anyhow::Error::msg)
    }

    async fn release_merged_claim(&self, req: &MergeRequest) -> anyhow::Result<()> {
        let (root, worktree) = approval_worktree(req).await.map_err(anyhow::Error::msg)?;
        let _guard = lock_approval_repository(&root)
            .await
            .map_err(anyhow::Error::msg)?;
        let key = req
            .claim_key
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("Missing worktree claim key"))?;
        if !WorktreeService::release_claim_for_worktree(&root, &worktree.worktree_id, key).await? {
            anyhow::bail!("No matching worktree claim was released");
        }
        Ok(())
    }

    async fn discard_worktree(&self, req: &MergeRequest) -> anyhow::Result<()> {
        let (root, worktree) = approval_worktree(req).await.map_err(anyhow::Error::msg)?;
        let _guard = lock_approval_repository(&root)
            .await
            .map_err(anyhow::Error::msg)?;
        let branch = checked_branch(req, &worktree).map_err(anyhow::Error::msg)?;
        WorktreeService::remove(WorktreeRemoveRequest {
            request_id: req.approval_id.clone(),
            project_workspace_id: None,
            project_workspace_path: root.clone(),
            worktree_id: worktree.worktree_id,
            force: true,
        })
        .await?;
        git_checked(&root, &["branch", "-D", "--", branch])
            .await
            .map_err(|error| {
                anyhow::anyhow!(
                    "Worktree removed, but branch {branch} could not be discarded: {error}"
                )
            })?;
        Ok(())
    }
}

async fn checked_worktree(
    source: Option<&str>,
    id: Option<&str>,
    path: Option<&str>,
) -> Result<(String, WorktreeSummary), String> {
    let invalid = "无法确认独立 Git worktree / Cannot verify an isolated Git worktree";
    let source = source.filter(|s| !s.trim().is_empty()).ok_or(invalid)?;
    let id = id.filter(|id| !id.trim().is_empty()).ok_or(invalid)?;
    let path = path.filter(|p| !p.trim().is_empty()).ok_or(invalid)?;
    let actual = Path::new(path)
        .canonicalize()
        .map_err(|e| format!("{invalid}: {path}: {e}"))?;
    let source_dir = Path::new(source)
        .canonicalize()
        .map_err(|e| format!("{invalid}: {source}: {e}"))?;
    let project = WorktreeService::resolve_project_workspace_path(source)
        .await
        .map_err(|e| format!("{invalid}: {e}"))?;
    let project_dir = Path::new(&project)
        .canonicalize()
        .map_err(|e| format!("{invalid}: {e}"))?;
    if !actual.is_dir() || actual == source_dir || actual == project_dir {
        return Err(invalid.into());
    }
    let worktree = WorktreeService::list(WorktreeListRequest {
        project_workspace_id: None,
        project_workspace_path: project.clone(),
    })
    .await
    .map_err(|e| format!("{invalid}: {e}"))?
    .into_iter()
    .find(|w| {
        w.worktree_id == id
            && !w.is_main
            && !w.missing
            && Path::new(&w.path).canonicalize().ok().as_ref() == Some(&actual)
    })
    .ok_or(invalid)?;
    Ok((project, worktree))
}

async fn approval_worktree(req: &MergeRequest) -> Result<(String, WorktreeSummary), String> {
    checked_worktree(
        req.project_workspace_path.as_deref(),
        req.worktree_id.as_deref(),
        req.worktree_path.as_deref(),
    )
    .await
}

fn checked_branch<'a>(
    req: &'a MergeRequest,
    worktree: &WorktreeSummary,
) -> Result<&'a str, String> {
    match req.branch.as_deref().filter(|b| !b.trim().is_empty()) {
        Some(branch) if worktree.branch.as_deref() == Some(branch) => Ok(branch),
        _ => Err("The write worker has no valid branch matching its isolated worktree".into()),
    }
}

async fn symbolic_head(root: &str) -> Result<String, String> {
    git_checked(root, &["symbolic-ref", "HEAD"])
        .await
        .map(|value| value.trim().to_owned())
}

async fn commit_oid(root: &str, git_ref: &str) -> Result<String, String> {
    git_checked(root, &["rev-parse", "--verify", git_ref])
        .await
        .map(|value| value.trim().to_owned())
}

async fn snapshot_review(
    req: &MergeRequest,
    root: &str,
    worktree: &WorktreeSummary,
) -> Result<MergeReview, String> {
    let branch = checked_branch(req, worktree)?;
    let source_ref = format!("refs/heads/{branch}");
    let source_oid = commit_oid(&worktree.path, "HEAD").await?;
    if symbolic_head(&worktree.path).await? != source_ref
        || commit_oid(root, &source_ref).await? != source_oid
    {
        return Err("The worker checkout and branch no longer match".into());
    }
    let target_ref = symbolic_head(root).await?;
    if target_ref == source_ref {
        return Err("The worker branch cannot be its own merge target".into());
    }
    Ok(MergeReview {
        source_oid,
        target_ref,
    })
}

async fn merge_worktree(req: &MergeRequest) -> Result<MergeOutcome, String> {
    let (root, worktree) = approval_worktree(req).await?;
    let _guard = lock_approval_repository(&root).await?;
    let branch = checked_branch(req, &worktree)?;
    let merge_head = git_checked(
        &root,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "MERGE_HEAD",
        ],
    )
    .await?;
    let merge_head = Path::new(merge_head.trim());
    if merge_head.try_exists().map_err(|e| e.to_string())?
        || !list_conflicting_files(&root).await?.is_empty()
    {
        return Err("The project already has a merge or unresolved conflicts; finish it before approving this branch".into());
    }
    if !git_checked(&root, &["status", "--porcelain", "--untracked-files=no"])
        .await?
        .is_empty()
    {
        return Err("The project has staged or unstaged changes; clean the target checkout before approving".into());
    }
    let Some(review) = req.review.as_ref() else {
        return Ok(MergeOutcome::NeedsReview {
            message: "No recorded Git review snapshot".into(),
        });
    };
    match snapshot_review(req, &root, &worktree).await {
        Ok(current)
            if current.source_oid == review.source_oid
                && current.target_ref == review.target_ref => {}
        _ => {
            return Ok(MergeOutcome::NeedsReview {
                message:
                    "The worker HEAD, branch, or target ref no longer matches the reviewed snapshot"
                        .into(),
            })
        }
    }
    let result = merge_reviewed_oid(&root, merge_head, branch, review).await;
    Ok(result.unwrap_or_else(|message| MergeOutcome::NeedsReview { message }))
}

async fn merge_reviewed_oid(
    root: &str,
    merge_head: &Path,
    branch: &str,
    review: &MergeReview,
) -> Result<MergeOutcome, String> {
    let output = git_output(root, &["merge", "--no-edit", "--", &review.source_oid]).await?;
    if output.status.success() {
        if symbolic_head(root).await? != review.target_ref {
            return Err(
                "Git reported success but the target checkout changed; verify the merge manually"
                    .into(),
            );
        }
        return Ok(MergeOutcome::Merged {
            note: format!("Merged branch {branch}"),
            git_result: Some(commit_oid(root, &review.target_ref).await?),
        });
    }
    let conflicting_files = list_conflicting_files(root).await?;
    if !conflicting_files.is_empty() && merge_head.try_exists().map_err(|e| e.to_string())? {
        let head = tokio::fs::read_to_string(merge_head)
            .await
            .map_err(|e| format!("Cannot verify merge ownership: {e}"))?;
        if head.trim() != review.source_oid || symbolic_head(root).await? != review.target_ref {
            return Err(
                "Merge failed; MERGE_HEAD does not match the attempted branch. No abort was run"
                    .into(),
            );
        }
        git_checked(root, &["merge", "--abort"])
            .await
            .map_err(|e| {
                format!("Merge of {branch} conflicted and git merge --abort failed: {e}")
            })?;
        return Ok(MergeOutcome::Conflict {
            conflicting_files,
            message: format!("Git merge conflict while merging {branch}; aborted cleanly and returned to lead assistant for rebase"),
        });
    }
    Err(git_error("merge", &output))
}

async fn git_output(root: &str, args: &[&str]) -> Result<std::process::Output, String> {
    create_tokio_command("git")
        .arg("-C")
        .arg(root)
        .args(args)
        .output()
        .await
        .map_err(|e| format!("Failed to invoke git {}: {e}", args[0]))
}

fn git_error(operation: &str, output: &std::process::Output) -> String {
    format!(
        "git {operation} failed ({}): {}",
        output.status,
        String::from_utf8_lossy(&output.stderr).trim()
    )
}

async fn git_checked(root: &str, args: &[&str]) -> Result<String, String> {
    let output = git_output(root, args).await?;
    if !output.status.success() {
        return Err(git_error(args[0], &output));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

async fn list_conflicting_files(root: &str) -> Result<Vec<String>, String> {
    Ok(
        git_checked(root, &["diff", "--name-only", "-z", "--diff-filter=U"])
            .await?
            .split_terminator('\0')
            .map(str::to_owned)
            .collect(),
    )
}

async fn open_coordinator(
    app: &AppHandle,
    state: &AppState,
) -> Result<SuperAgentCoordinator, String> {
    if state.is_remote_workspace().await {
        return Err(
            "Flint Super-Agent orchestration is unsupported for remote workspaces".to_string(),
        );
    }
    product_coordinator(app)
}

pub(crate) fn product_coordinator(app: &AppHandle) -> Result<SuperAgentCoordinator, String> {
    let store = SuperAgentStore::product().map_err(|e| e.to_string())?;
    let memory = ChiefMemoryBridge::product(store.clone()).map_err(|e| e.to_string())?;
    let worker_app = app.clone();
    let delegation_app = app.clone();
    Ok(
        SuperAgentCoordinator::new(store, memory, Arc::new(DesktopGitMergeExecutor))
            .with_worker_launch_hook(Arc::new(move |workspace, worker| {
                spawn_desktop_worker(worker_app.clone(), workspace, worker);
            }))
            .with_delegation_launch_hook(Arc::new(move |delegation, path, mandate| {
                spawn_desktop_delegation(delegation_app.clone(), delegation, path, mandate);
            })),
    )
}

pub(crate) fn resolve_assistant_workspace(assistant_id: &str) -> Option<PathBuf> {
    let paths = openbitfun_core::infrastructure::app_paths::try_get_path_manager_arc().ok()?;
    let dir = paths.resolve_assistant_workspace_dir(Some(assistant_id), None);
    if dir.exists() {
        Some(dir)
    } else {
        None
    }
}

async fn target_assistant(state: &AppState, id: &str) -> Result<WorkspaceInfo, String> {
    let trimmed = id.trim();
    state
        .workspace_service
        .get_assistant_workspaces()
        .await
        .into_iter()
        .find(|workspace| {
            workspace.id == trimmed
                || workspace.assistant_id.as_deref() == Some(trimmed)
                || workspace.name.trim() == trimmed
                || workspace.name.trim().eq_ignore_ascii_case(trimmed)
                || (trimmed == "assistant-default" && workspace.assistant_id.is_none())
        })
        .ok_or_else(|| format!("Assistant workspace is unavailable: {id}"))
}

fn session_status_label(status: &SessionStatus) -> &'static str {
    match status {
        SessionStatus::Active => "active",
        SessionStatus::Archived => "archived",
        SessionStatus::Completed => "completed",
    }
}

fn is_child_session_metadata(meta: &openbitfun_services_core::session::SessionMetadata) -> bool {
    if meta.session_kind == SessionKind::Subagent {
        return true;
    }
    if meta
        .relationship
        .as_ref()
        .and_then(|rel| rel.parent_session_id.as_deref())
        .map(str::trim)
        .is_some_and(|id| !id.is_empty())
    {
        return true;
    }
    meta.custom_metadata
        .as_ref()
        .and_then(|value| value.get("parentSessionId"))
        .and_then(|value| value.as_str())
        .map(str::trim)
        .is_some_and(|id| !id.is_empty())
}

pub(crate) async fn list_assistant_sessions_for_host(
    app: &AppHandle,
    request: ListAssistantSessionsRequest,
) -> Result<ListAssistantSessionsResponse, String> {
    let state = app.state::<AppState>();
    let assistant = target_assistant(state.inner(), &request.assistant_id).await?;
    let canonical_assistant_id = assistant
        .assistant_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .unwrap_or(assistant.id.as_str())
        .to_string();
    let root = assistant.root_path.to_string_lossy().into_owned();
    let runtime_ctx = app.state::<DesktopRuntimeContext>();
    let mut rows = runtime_ctx
        .session_application()
        .list_persisted_sessions(DesktopSessionScopeRequest {
            workspace_id: Some(assistant.id.clone()),
            workspace_path: root,
            remote_connection_id: None,
            remote_ssh_host: None,
        })
        .await
        .map_err(|error| format!("Failed to list assistant sessions: {error}"))?;

    let query = request
        .query
        .as_deref()
        .map(str::trim)
        .filter(|q| !q.is_empty())
        .map(str::to_lowercase);
    let limit = request.limit.unwrap_or(15).clamp(1, 50);

    rows.retain(|meta| {
        if is_child_session_metadata(meta) {
            return false;
        }
        if !request.include_archived && meta.status == SessionStatus::Archived {
            return false;
        }
        if let Some(needle) = query.as_deref() {
            let name_lower = meta.session_name.to_lowercase();
            let id_lower = meta.session_id.to_lowercase();
            if !name_lower.contains(needle) && !id_lower.contains(needle) {
                return false;
            }
        }
        true
    });
    rows.sort_by(|a, b| {
        b.last_active_at
            .cmp(&a.last_active_at)
            .then_with(|| b.created_at.cmp(&a.created_at))
    });
    rows.truncate(limit);

    let sessions = rows
        .into_iter()
        .map(|meta| {
            let last_turn_status = meta
                .last_turn
                .as_ref()
                .map(|turn| format!("{:?}", turn.status).to_lowercase());
            AssistantSessionSummary {
                session_id: meta.session_id,
                title: meta.session_name,
                assistant_id: canonical_assistant_id.clone(),
                workspace_id: assistant.id.clone(),
                agent_type: meta.agent_type,
                model_name: meta.model_name,
                status: session_status_label(&meta.status).to_string(),
                turn_count: meta.turn_count,
                message_count: meta.message_count,
                last_active_at: meta.last_active_at,
                last_turn_status,
            }
        })
        .collect();

    Ok(ListAssistantSessionsResponse {
        assistant_id: canonical_assistant_id,
        workspace_id: assistant.id,
        sessions,
    })
}

async fn delegation_project(
    state: &AppState,
    id: Option<&str>,
    path: Option<&str>,
) -> Result<Option<WorkspaceInfo>, String> {
    let project = match (id, path) {
        (Some(id), _) => Some(
            state
                .workspace_service
                .require_workspace(id)
                .await
                .map_err(|error| error.to_string())?,
        ),
        (None, Some(path)) => {
            let trimmed = path.trim();
            if trimmed.is_empty() {
                None
            } else {
                // Best-effort match to an already-registered local project workspace.
                // Arbitrary local directories (or unregistered repos) are passed directly
                // as target directory context instead of failing the delegation.
                match state
                    .workspace_service
                    .resolve_legacy_workspace_reference(None, trimmed, None, None)
                    .await
                {
                    Ok(Some(ws))
                        if ws.workspace_kind == WorkspaceKind::Normal
                            && !ws.worktree.as_ref().is_some_and(|tree| !tree.is_main) =>
                    {
                        Some(ws)
                    }
                    _ => None,
                }
            }
        }
        (None, None) => None,
    };
    if project.as_ref().is_some_and(|project| {
        project.workspace_kind != WorkspaceKind::Normal
            || project.worktree.as_ref().is_some_and(|tree| !tree.is_main)
    }) {
        return Err("Delegation project must be a local project workspace".into());
    }
    Ok(project)
}

fn spawn_desktop_delegation(
    app: AppHandle,
    delegation: DelegationRecord,
    path: Option<String>,
    mandate: WorkerMandate,
) {
    tauri::async_runtime::spawn(async move {
        let state = app.state::<AppState>();
        let result = async {
            let assistant =
                target_assistant(state.inner(), &delegation.target_assistant_id).await?;
            let project = delegation_project(
                state.inner(),
                delegation.project_workspace_id.as_deref(),
                path.as_deref(),
            )
            .await?;
            desktop_workers::launch_delegation(
                &app,
                &delegation,
                assistant,
                project,
                path.as_deref(),
                mandate,
            )
            .await
        }
        .await;
        if let Err(error) = result {
            match product_coordinator(&app).and_then(|coord| {
                coord
                    .transition_delegation(
                        &delegation.delegation_id,
                        DelegationStatus::Failed,
                        Some(&error),
                    )
                    .map_err(|err| err.to_string())
            }) {
                Ok(true) => {
                    super::flint_api::emit(
                        &app,
                        SUPER_AGENT_UPDATED_EVENT,
                        serde_json::json!({"delegationId": delegation.delegation_id}),
                    )
                    .await
                }
                Ok(false) => {}
                Err(ledger_error) => log::error!(
                    "Could not record delegation launch failure: {error}; {ledger_error}"
                ),
            }
        }
    });
}

/// Launch only the attempt issued by the coordinator's persisted claim.
fn spawn_desktop_worker(app: AppHandle, workspace_path: Option<String>, record: WorkerRunRecord) {
    tauri::async_runtime::spawn(async move {
        let result = async {
            let reuse_worktree = record.uses_worktree
                && (record.worktree_id.is_some()
                    || record.worktree_path.is_some()
                    || record.branch.is_some());
            let reused = if reuse_worktree {
                Some(
                    checked_worktree(
                        workspace_path.as_deref(),
                        record.worktree_id.as_deref(),
                        record.worktree_path.as_deref(),
                    )
                    .await?
                    .1,
                )
            } else {
                None
            };
            let path = match (reused.as_ref(), workspace_path.as_ref()) {
                (Some(worktree), _) => worktree.path.clone(),
                (_, Some(path)) => path.clone(),
                (_, None) if !record.uses_worktree => resolve_assistant_workspace(
                    &record.lead_assistant_id,
                )
                .ok_or("找不到负责助理的工作区 / The lead assistant's workspace is unavailable")?
                .to_string_lossy()
                .into_owned(),
                _ => {
                    return Err(
                        "写任务缺少项目工作区 / The write task has no project workspace".into(),
                    )
                }
            };
            let engine = if record.engine.trim().is_empty()
                || record.engine.eq_ignore_ascii_case("readonly")
            {
                let state = app.state::<AppState>();
                let configured = target_assistant(state.inner(), &record.lead_assistant_id)
                    .await
                    .ok()
                    .and_then(|workspace| {
                        workspace
                            .external_acp_harness_id()
                            .map(|client| format!("acp:{client}"))
                    });
                product_coordinator(&app)?
                    .inherited_worker_engine(&record.lead_assistant_id, configured.as_deref())
                    .map_err(|error| error.to_string())?
            } else {
                record.engine.clone()
            };
            let dispatch = desktop_workers::Dispatch::super_agent(&record, path, engine, reused);
            desktop_workers::flint_worker_dispatch(app.clone(), dispatch).await?;
            Ok::<(), String>(())
        }
        .await;
        if let Err(error) = result {
            settle_super_agent_exit(&app, &record.id, WorkerRunStatus::Failed, error).await;
        }
    });
}

pub(crate) async fn settle_super_agent_exit(
    app: &AppHandle,
    worker_id: &str,
    status: WorkerRunStatus,
    reason: String,
) {
    let id = worker_id.to_owned();
    let app_for_coordinator = app.clone();
    let result = tokio::task::spawn_blocking(move || {
        product_coordinator(&app_for_coordinator)?
            .settle_worker_exit(&id, status, reason)
            .map_err(|e| e.to_string())
    })
    .await;
    match result {
        Ok(Ok(())) => {
            super::flint_api::emit(
                app,
                SUPER_AGENT_UPDATED_EVENT,
                serde_json::json!({"workerId": worker_id}),
            )
            .await
        }
        Ok(Err(error)) => log::error!("Could not settle Super-Agent worker {worker_id}: {error}"),
        Err(error) => log::error!("Could not run Super-Agent settlement for {worker_id}: {error}"),
    }
}

pub(crate) async fn settle_super_agent_completion(
    app: &AppHandle,
    worker_id: &str,
    report: String,
) -> Result<(), String> {
    let coord = product_coordinator(app)?;
    let worker = coord
        .store()
        .get_worker(worker_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("Worker not found: {worker_id}"))?;
    if !worker.status.is_active_execution() {
        return Ok(()); // Explicit handoff won.
    }
    let result = record_desktop_handoff(
        app,
        &coord,
        WorkerHandoff {
            worker_id: worker_id.to_owned(),
            summary: report,
            ..Default::default()
        },
    )
    .await;
    match result {
        Ok(_) => Ok(()),
        Err(_)
            if coord
                .store()
                .get_worker(worker_id)
                .ok()
                .flatten()
                .is_some_and(|w| !w.status.is_active_execution()) =>
        {
            Ok(())
        }
        Err(error) => Err(error),
    }
}

async fn sync_assistants_to_chief_memory(app: &AppHandle) -> bool {
    let state: tauri::State<'_, AppState> = app.state();
    let workspaces = state.workspace_service.get_assistant_workspaces().await;
    let assistants: Vec<(
        String,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        PathBuf,
    )> = workspaces
        .into_iter()
        .filter(|ws| {
            ws.workspace_kind == openbitfun_core::service::workspace::WorkspaceKind::Assistant
                && !ws.tags.iter().any(|tag| tag == DEFAULT_CHIEF_ID)
        })
        .map(|ws| {
            let assistant_key = ws
                .assistant_id
                .as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .unwrap_or(ws.id.as_str())
                .to_string();
            let display_name = ws
                .identity
                .as_ref()
                .and_then(|id| id.name.as_deref())
                .map(str::trim)
                .filter(|n| !n.is_empty())
                .unwrap_or(ws.name.as_str())
                .to_string();
            let engine = ws
                .harness_type
                .as_deref()
                .map(str::trim)
                .filter(|e| !e.is_empty())
                .map(|e| {
                    if e.eq_ignore_ascii_case("builtin") || e.eq_ignore_ascii_case("standard") {
                        "Standard".to_string()
                    } else if e.starts_with("acp:") {
                        e.to_string()
                    } else {
                        format!("acp:{e}")
                    }
                });
            let model_id = ws
                .harness_model_id
                .as_deref()
                .map(str::trim)
                .filter(|m| !m.is_empty())
                .map(String::from);
            let persona_hint = ws.identity.as_ref().and_then(|id| {
                let parts: Vec<&str> = [id.creature.as_deref(), id.vibe.as_deref()]
                    .into_iter()
                    .flatten()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .collect();
                if parts.is_empty() {
                    None
                } else {
                    Some(parts.join(" · "))
                }
            });
            (
                assistant_key,
                display_name,
                engine,
                model_id,
                persona_hint,
                ws.root_path,
            )
        })
        .collect();
    if assistants.is_empty() {
        return false;
    }

    let sync_app = app.clone();
    tokio::task::spawn_blocking(move || {
        let Ok(coord) = product_coordinator(&sync_app) else {
            return false;
        };
        let memory = coord.memory();
        let mut any_changed = false;
        for (assistant_key, display_name, engine, model_id, persona_hint, root_path) in assistants {
            match memory.sync_assistant_workspace_profile(
                &assistant_key,
                &display_name,
                engine.as_deref(),
                model_id.as_deref(),
                persona_hint.as_deref(),
                Some(&root_path),
            ) {
                Ok(true) => any_changed = true,
                Ok(false) => {}
                Err(error) => {
                    log::debug!("super_agent: skipped profile sync for {assistant_key}: {error}");
                }
            }
            match memory.distill_assistant_memory_entries(&assistant_key, &root_path) {
                Ok(res) if !res.skipped_noop => {
                    log::info!(
                        "super_agent: Track 2 distilled {} memory entries from assistant {}",
                        res.written_entries.len(),
                        assistant_key
                    );
                    any_changed = true;
                }
                Ok(_) => {}
                Err(error) => {
                    log::debug!(
                        "super_agent: Track 2 distill skipped for {assistant_key}: {error}"
                    );
                }
            }
        }
        any_changed
    })
    .await
    .unwrap_or(false)
}

/// Starts the background Super-Agent lifecycle supervisor:
/// 1. Startup orphan reconciliation (marks interrupted workers without blind auto-restart)
/// 2. Assistant profile & Track 2 unidirectional memory distillation sync
/// 3. Periodic side-effect-free L2 Chief patrol every 5 minutes
pub(crate) fn start_super_agent_supervisor(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
        let startup_app = app.clone();
        let startup_res = tokio::task::spawn_blocking(move || {
            product_coordinator(&startup_app)?
                .reconcile_on_startup()
                .map_err(|e| e.to_string())
        })
        .await;
        match startup_res {
            Ok(Ok(interrupted)) => {
                super::flint_api::emit(
                    &app,
                    SUPER_AGENT_UPDATED_EVENT,
                    serde_json::json!({"reconciled": true}),
                )
                .await;
                if !interrupted.is_empty() {
                    super::flint_api::emit(&app, CHIEF_ALERT_EVENT, &interrupted).await;
                }
            }
            Ok(Err(error)) => log::error!("Super-Agent startup reconciliation failed: {error}"),
            Err(error) => log::error!("Super-Agent startup reconciliation task failed: {error}"),
        }

        // Initial startup housekeeping: clean empty session memory dirs, run due
        // cooldown digest, then sync L1 assistant memories into L2 Chief Track 2.
        let _ = tokio::task::spawn_blocking(
            super::flint_memory2_maintenance::cleanup_empty_session_memory_dirs,
        )
        .await;
        let _ = super::flint_memory2_maintenance::run_cooldown_memory_digest(&app).await;

        if sync_assistants_to_chief_memory(&app).await {
            super::flint_api::emit(
                &app,
                SUPER_AGENT_UPDATED_EVENT,
                serde_json::json!({"memorySynced": true}),
            )
            .await;
        }

        let mut ticker = tokio::time::interval(std::time::Duration::from_secs(300));
        ticker.tick().await;
        loop {
            ticker.tick().await;
            let digested = super::flint_memory2_maintenance::run_cooldown_memory_digest(&app).await;
            let synced = sync_assistants_to_chief_memory(&app).await;
            if digested > 0 || synced {
                super::flint_api::emit(
                    &app,
                    SUPER_AGENT_UPDATED_EVENT,
                    serde_json::json!({"memorySynced": true, "digestedEntries": digested}),
                )
                .await;
            }
            let _ =
                super::flint_memory2_maintenance::run_periodic_consolidation_if_due(&app, false)
                    .await;
            let _ = tokio::task::spawn_blocking(
                super::flint_memory2_maintenance::cleanup_empty_session_memory_dirs,
            )
            .await;
            let patrol_app = app.clone();
            let patrol_res = tokio::task::spawn_blocking(move || {
                product_coordinator(&patrol_app)?
                    .run_chief_patrol_with_cleanup()
                    .map_err(|e| e.to_string())
            })
            .await;
            if let Ok(Ok((alerts, auto_resolved))) = patrol_res {
                if !alerts.is_empty() {
                    log::info!(
                        "super_agent: proactive Chief patrol surfaced {} alert(s)",
                        alerts.len()
                    );
                    super::flint_api::emit(&app, CHIEF_ALERT_EVENT, &alerts).await;
                }
                if auto_resolved > 0 || !alerts.is_empty() {
                    super::flint_api::emit(
                        &app,
                        SUPER_AGENT_UPDATED_EVENT,
                        serde_json::json!({
                            "surfacedAlerts": alerts.len(),
                            "autoResolvedCount": auto_resolved,
                        }),
                    )
                    .await;
                }
            }
        }
    });
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuperAgentEmptyRequest {}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveApprovalsRequest {
    pub approval_ids: Vec<String>,
    pub decision: ApprovalDecision,
    #[serde(default)]
    pub note: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelMissionRequest {
    pub mission_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelMissionResponse {
    pub cancelled_worker_ids: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DismissAlertRequest {
    pub alert_id: String,
    #[serde(default)]
    pub snooze_secs: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChiefMemorySearchRequest {
    pub query: String,
    #[serde(default)]
    pub include_superseded: bool,
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconcileStartupResponse {
    pub interrupted_workers: Vec<WorkerRunRecord>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PatrolResponse {
    pub surfaced_alerts: Vec<ProactiveAlert>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DismissAlertResponse {
    pub updated: bool,
}

#[tauri::command]
pub async fn flint_super_agent_overview(
    app: AppHandle,
    state: State<'_, AppState>,
    request: Option<openbitfun_core::flint_super_agent::SuperAgentOverviewRequest>,
) -> Result<SuperAgentOverview, String> {
    let coord = open_coordinator(&app, state.inner()).await?;
    coord
        .overview_for(request.and_then(|r| r.mission_id))
        .await
        .map_err(|e| e.to_string())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveAssistantSessionsRequest {
    pub assistant_id: String,
    #[serde(default)]
    pub action: Option<String>,
    #[serde(default)]
    pub session_ids: Option<Vec<String>>,
    #[serde(default)]
    pub preset: Option<String>,
    #[serde(default)]
    pub older_than_hours: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchivedAssistantSessionEntry {
    pub workspace_id: String,
    pub session_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveAssistantSessionsResponse {
    pub action: String,
    pub assistant_id: String,
    pub archived_count: usize,
    pub archived_ids: Vec<String>,
    pub archived_entries: Vec<ArchivedAssistantSessionEntry>,
    pub skipped_active: Vec<String>,
    pub skipped_missing: Vec<String>,
    pub has_more: bool,
}

#[tauri::command]
pub async fn flint_super_agent_list_sessions(
    app: AppHandle,
    request: ListAssistantSessionsRequest,
) -> Result<ListAssistantSessionsResponse, String> {
    if request.assistant_id.trim().is_empty() {
        return Err("assistantId must not be empty".to_string());
    }
    list_assistant_sessions_for_host(&app, request).await
}

#[tauri::command]
pub async fn flint_super_agent_archive_sessions(
    app: AppHandle,
    state: State<'_, AppState>,
    request: ArchiveAssistantSessionsRequest,
) -> Result<ArchiveAssistantSessionsResponse, String> {
    const MAX_ARCHIVE_BATCH_SIZE: usize = 100;
    const DELEGATION_SESSION_PREFIX: &str = "flint-delegation-";

    let assistant_id = request.assistant_id.trim().to_string();
    if assistant_id.is_empty() {
        return Err("assistantId must not be empty".to_string());
    }
    let is_archive = match request
        .action
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        None | Some("archive") => true,
        Some("unarchive") => false,
        Some(other) => {
            return Err(format!(
                "Unsupported action '{other}': expected 'archive' or 'unarchive'"
            ));
        }
    };
    let action_label = if is_archive { "archive" } else { "unarchive" }.to_string();

    if request.session_ids.is_some() && request.preset.is_some() {
        return Err("sessionIds and preset are mutually exclusive; specify only one".to_string());
    }
    if request.session_ids.is_none() && request.preset.is_none() {
        return Err("Either sessionIds or preset='completed_delegations' is required".to_string());
    }

    let explicit_ids: Option<Vec<String>> = if let Some(raw_ids) = &request.session_ids {
        if raw_ids.is_empty() {
            return Err("sessionIds must not be empty".to_string());
        }
        if raw_ids.len() > MAX_ARCHIVE_BATCH_SIZE {
            return Err(format!(
                "sessionIds exceeds maximum batch size of {MAX_ARCHIVE_BATCH_SIZE}"
            ));
        }
        let mut seen = std::collections::HashSet::new();
        let mut unique = Vec::with_capacity(raw_ids.len());
        for raw in raw_ids {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err("sessionIds must not contain blank entries".to_string());
            }
            if seen.insert(trimmed.to_string()) {
                unique.push(trimmed.to_string());
            }
        }
        Some(unique)
    } else {
        if request.preset.as_deref().map(str::trim) != Some("completed_delegations") {
            return Err("Unsupported preset: expected 'completed_delegations'".to_string());
        }
        None
    };

    let coord = open_coordinator(&app, state.inner()).await?;
    let active_delegation_sessions: std::collections::HashSet<String> = coord
        .store()
        .list_delegations()
        .map_err(|err| format!("Failed to inspect active delegations: {err}"))?
        .into_iter()
        .filter(|row| {
            matches!(
                row.status,
                DelegationStatus::Queued
                    | DelegationStatus::Starting
                    | DelegationStatus::Running
                    | DelegationStatus::Waiting
            )
        })
        .filter_map(|row| row.session_id)
        .collect();

    let target_workspaces = if assistant_id.eq_ignore_ascii_case("all") {
        state.workspace_service.get_assistant_workspaces().await
    } else {
        vec![target_assistant(state.inner(), &assistant_id).await?]
    };

    let runtime_ctx = app.state::<DesktopRuntimeContext>();
    let cutoff_ms = request.older_than_hours.map(|hours| {
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        now_ms.saturating_sub(hours.saturating_mul(3_600_000))
    });

    let mut archived_ids = Vec::new();
    let mut archived_entries = Vec::new();
    let mut skipped_active = Vec::new();
    let mut found_explicit = std::collections::HashSet::new();
    let mut has_more = false;

    for ws in target_workspaces {
        let ws_root = ws.root_path.to_string_lossy().into_owned();
        let make_scope = || DesktopSessionScopeRequest {
            workspace_id: Some(ws.id.clone()),
            workspace_path: ws_root.clone(),
            remote_connection_id: None,
            remote_ssh_host: None,
        };
        let rows = runtime_ctx
            .session_application()
            .list_persisted_sessions(make_scope())
            .await
            .map_err(|err| format!("Failed to list assistant sessions: {err}"))?;

        for meta in rows {
            if is_child_session_metadata(&meta) {
                continue;
            }
            let selected = if let Some(ids) = &explicit_ids {
                if ids.iter().any(|id| id == &meta.session_id) {
                    found_explicit.insert(meta.session_id.clone());
                    true
                } else {
                    false
                }
            } else {
                meta.session_id.starts_with(DELEGATION_SESSION_PREFIX)
                    && (is_archive && meta.status != SessionStatus::Archived
                        || !is_archive && meta.status == SessionStatus::Archived)
                    && cutoff_ms.is_none_or(|cutoff| meta.last_active_at <= cutoff)
            };
            if !selected {
                continue;
            }
            if archived_ids.len() >= MAX_ARCHIVE_BATCH_SIZE {
                has_more = true;
                break;
            }
            let in_progress = meta
                .last_turn
                .as_ref()
                .is_some_and(|lt| lt.status == TurnStatus::InProgress);
            if is_archive
                && (in_progress || active_delegation_sessions.contains(&meta.session_id))
            {
                skipped_active.push(meta.session_id);
                continue;
            }
            runtime_ctx
                .session_application()
                .set_session_archived(make_scope(), meta.session_id.clone(), is_archive)
                .await
                .map_err(|err| format!("Failed to update session archive state: {err}"))?;
            archived_entries.push(ArchivedAssistantSessionEntry {
                workspace_id: ws.id.clone(),
                session_id: meta.session_id.clone(),
            });
            archived_ids.push(meta.session_id);
        }
    }

    let skipped_missing = explicit_ids
        .unwrap_or_default()
        .into_iter()
        .filter(|id| !found_explicit.contains(id))
        .collect();

    Ok(ArchiveAssistantSessionsResponse {
        action: action_label,
        assistant_id,
        archived_count: archived_ids.len(),
        archived_ids,
        archived_entries,
        skipped_active,
        skipped_missing,
        has_more,
    })
}

#[tauri::command]
pub async fn flint_super_agent_update_chief_config(
    app: AppHandle,
    state: State<'_, AppState>,
    request: ChiefConfigPatch,
) -> Result<ChiefConfig, String> {
    let coord = open_coordinator(&app, state.inner()).await?;
    let cfg = tokio::task::spawn_blocking(move || coord.update_chief_config(request))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    super::flint_api::emit(&app, SUPER_AGENT_UPDATED_EVENT, &cfg).await;
    Ok(cfg)
}

#[tauri::command]
pub async fn flint_super_agent_dispatch_mission(
    app: AppHandle,
    state: State<'_, AppState>,
    mut request: DispatchMissionRequest,
) -> Result<DispatchMissionResult, String> {
    let coord = open_coordinator(&app, state.inner()).await?;
    if request.caller_tier == Some(AgentTier::Chief) {
        let assistant = target_assistant(state.inner(), request.lead_assistant_id.trim()).await?;
        let canonical_id = assistant
            .assistant_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .unwrap_or(assistant.id.as_str())
            .to_string();
        request.lead_assistant_id = canonical_id;
    }
    if request.project_workspace_id.is_some() || request.caller_tier == Some(AgentTier::Chief) {
        let project = delegation_project(
            state.inner(),
            request.project_workspace_id.as_deref(),
            request.workspace_path.as_deref(),
        )
        .await?;
        if let Some(project) = project {
            request.project_workspace_id = Some(project.id);
            request.workspace_path = Some(project.root_path.to_string_lossy().into_owned());
        }
    }
    let result = tokio::task::spawn_blocking(move || coord.dispatch_mission(request))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    super::flint_api::emit(&app, SUPER_AGENT_UPDATED_EVENT, &result).await;
    Ok(result)
}

#[tauri::command]
pub async fn flint_super_agent_reinforce_squad(
    app: AppHandle,
    state: State<'_, AppState>,
    request: ReinforceSquadRequest,
) -> Result<WorkerRunRecord, String> {
    let coord = open_coordinator(&app, state.inner()).await?;
    let worker = tokio::task::spawn_blocking(move || coord.reinforce_squad(request))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    super::flint_api::emit(&app, SUPER_AGENT_UPDATED_EVENT, &worker).await;
    Ok(worker)
}

#[tauri::command]
pub async fn flint_super_agent_cancel_mission(
    app: AppHandle,
    state: State<'_, AppState>,
    request: CancelMissionRequest,
) -> Result<CancelMissionResponse, String> {
    let coord = open_coordinator(&app, state.inner()).await?;
    let cancelled_worker_ids =
        tokio::task::spawn_blocking(move || coord.cancel_mission(&request.mission_id))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
    super::flint_api::emit(
        &app,
        SUPER_AGENT_UPDATED_EVENT,
        &serde_json::json!({"cancelledWorkerIds": cancelled_worker_ids}),
    )
    .await;
    let mut errors = Vec::new();
    for id in &cancelled_worker_ids {
        if let Err(error) = desktop_workers::stop_worker_runtime(&app, id).await {
            errors.push(format!("{id}: {error}"));
        }
    }
    if !errors.is_empty() {
        return Err(format!(
            "Mission cancelled in the ledger; could not stop all runtimes: {}",
            errors.join("; ")
        ));
    }
    Ok(CancelMissionResponse {
        cancelled_worker_ids,
    })
}

#[tauri::command]
pub async fn flint_super_agent_record_handoff(
    app: AppHandle,
    state: State<'_, AppState>,
    request: WorkerHandoff,
) -> Result<ApprovalItem, String> {
    let coord = open_coordinator(&app, state.inner()).await?;
    record_desktop_handoff(&app, &coord, request).await
}

async fn record_desktop_handoff(
    app: &AppHandle,
    coord: &SuperAgentCoordinator,
    request: WorkerHandoff,
) -> Result<ApprovalItem, String> {
    let worker = coord
        .store()
        .get_worker(&request.worker_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("Worker not found: {}", request.worker_id))?;
    let assistant_ws = resolve_assistant_workspace(&worker.lead_assistant_id);
    let approval = coord
        .record_worker_handoff(request, assistant_ws.as_deref())
        .await
        .map_err(|e| e.to_string())?;
    super::flint_api::emit(app, SUPER_AGENT_UPDATED_EVENT, &approval).await;
    Ok(approval)
}

#[tauri::command]
pub async fn flint_super_agent_resolve_approvals(
    app: AppHandle,
    state: State<'_, AppState>,
    request: ResolveApprovalsRequest,
) -> Result<BatchApprovalResult, String> {
    let coord = open_coordinator(&app, state.inner()).await?;
    let result = coord
        .resolve_approvals(
            &request.approval_ids,
            request.decision,
            request.note.as_deref(),
        )
        .await
        .map_err(|e| e.to_string())?;
    super::flint_api::emit(&app, SUPER_AGENT_UPDATED_EVENT, &result).await;
    Ok(result)
}

#[tauri::command]
pub async fn flint_super_agent_reconcile_startup(
    app: AppHandle,
    state: State<'_, AppState>,
    _request: SuperAgentEmptyRequest,
) -> Result<ReconcileStartupResponse, String> {
    let coord = open_coordinator(&app, state.inner()).await?;
    let interrupted_workers = tokio::task::spawn_blocking(move || coord.reconcile_on_startup())
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    super::flint_api::emit(
        &app,
        SUPER_AGENT_UPDATED_EVENT,
        serde_json::json!({"reconciled": true}),
    )
    .await;
    if !interrupted_workers.is_empty() {
        super::flint_api::emit(&app, CHIEF_ALERT_EVENT, &interrupted_workers).await;
    }
    Ok(ReconcileStartupResponse {
        interrupted_workers,
    })
}

#[tauri::command]
pub async fn flint_super_agent_resume_worker(
    app: AppHandle,
    state: State<'_, AppState>,
    request: ResumeWorkerRequest,
) -> Result<WorkerRunRecord, String> {
    let coord = open_coordinator(&app, state.inner()).await?;
    let existing = coord
        .store()
        .get_worker(&request.worker_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("Worker not found: {}", request.worker_id))?;
    let mission_ws = coord
        .store()
        .get_mission(&existing.mission_id)
        .map_err(|e| e.to_string())?
        .and_then(|m| m.workspace_path);
    if existing.uses_worktree {
        checked_worktree(
            mission_ws.as_deref(),
            existing.worktree_id.as_deref(),
            existing.worktree_path.as_deref(),
        )
        .await?;
    }
    let worker = tokio::task::spawn_blocking(move || coord.resume_interrupted_worker(request))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    super::flint_api::emit(&app, SUPER_AGENT_UPDATED_EVENT, &worker).await;
    Ok(worker)
}

#[tauri::command]
pub async fn flint_super_agent_run_patrol(
    app: AppHandle,
    state: State<'_, AppState>,
    _request: SuperAgentEmptyRequest,
) -> Result<PatrolResponse, String> {
    let coord = open_coordinator(&app, state.inner()).await?;
    let (surfaced_alerts, auto_resolved) =
        tokio::task::spawn_blocking(move || coord.run_chief_patrol_with_cleanup())
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
    if !surfaced_alerts.is_empty() {
        super::flint_api::emit(&app, CHIEF_ALERT_EVENT, &surfaced_alerts).await;
    }
    if auto_resolved > 0 || !surfaced_alerts.is_empty() {
        super::flint_api::emit(
            &app,
            SUPER_AGENT_UPDATED_EVENT,
            serde_json::json!({
                "surfacedAlerts": surfaced_alerts.len(),
                "autoResolvedCount": auto_resolved,
            }),
        )
        .await;
    }
    Ok(PatrolResponse { surfaced_alerts })
}

#[tauri::command]
pub async fn flint_super_agent_dismiss_alert(
    app: AppHandle,
    state: State<'_, AppState>,
    request: DismissAlertRequest,
) -> Result<DismissAlertResponse, String> {
    let coord = open_coordinator(&app, state.inner()).await?;
    let updated = tokio::task::spawn_blocking(move || {
        coord.dismiss_alert(&request.alert_id, request.snooze_secs)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;
    super::flint_api::emit(&app, SUPER_AGENT_UPDATED_EVENT, &updated).await;
    Ok(DismissAlertResponse { updated })
}

#[tauri::command]
pub async fn flint_super_agent_chief_search(
    app: AppHandle,
    state: State<'_, AppState>,
    request: ChiefMemorySearchRequest,
) -> Result<ChiefMemorySearchResponse, String> {
    let coord = open_coordinator(&app, state.inner()).await?;
    coord
        .memory()
        .search_chief_memory(
            &request.query,
            request.include_superseded,
            request.limit.unwrap_or(12),
        )
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn flint_super_agent_distill_cooldown(
    app: AppHandle,
    state: State<'_, AppState>,
    request: DistillCooldownRequest,
) -> Result<DistillCooldownResult, String> {
    let coord = open_coordinator(&app, state.inner()).await?;
    let result =
        tokio::task::spawn_blocking(move || coord.memory().distill_session_cooldown(request))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
    if !result.skipped_noop {
        super::flint_api::emit(&app, SUPER_AGENT_UPDATED_EVENT, &result).await;
    }
    Ok(result)
}

#[tauri::command]
pub async fn flint_super_agent_update_profile(
    app: AppHandle,
    state: State<'_, AppState>,
    request: UpdateAssistantProfileRequest,
) -> Result<AssistantProfileCard, String> {
    let coord = open_coordinator(&app, state.inner()).await?;
    let profile =
        tokio::task::spawn_blocking(move || coord.memory().update_assistant_profile(request))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
    super::flint_api::emit(&app, SUPER_AGENT_UPDATED_EVENT, &profile).await;
    Ok(profile)
}

#[tauri::command]
pub async fn flint_super_agent_vector_config_get(
    app: AppHandle,
    state: State<'_, AppState>,
    _request: SuperAgentEmptyRequest,
) -> Result<VectorModelConfig, String> {
    let coord = open_coordinator(&app, state.inner()).await?;
    coord
        .memory()
        .get_vector_config()
        .await
        .map_err(|e| e.to_string())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscardWorkflowDraftRequest {
    pub draft_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscardWorkflowDraftResponse {
    pub discarded: bool,
}

#[tauri::command]
pub async fn flint_super_agent_upsert_workflow_draft(
    app: AppHandle,
    state: State<'_, AppState>,
    request: UpsertWorkflowDraftRequest,
) -> Result<WorkflowDraftRecord, String> {
    let coord = open_coordinator(&app, state.inner()).await?;
    let draft = tokio::task::spawn_blocking(move || coord.upsert_workflow_draft(request))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    super::flint_api::emit(&app, SUPER_AGENT_UPDATED_EVENT, &draft).await;
    Ok(draft)
}

#[tauri::command]
pub async fn flint_super_agent_discard_workflow_draft(
    app: AppHandle,
    state: State<'_, AppState>,
    request: DiscardWorkflowDraftRequest,
) -> Result<DiscardWorkflowDraftResponse, String> {
    let coord = open_coordinator(&app, state.inner()).await?;
    let discarded =
        tokio::task::spawn_blocking(move || coord.discard_workflow_draft(&request.draft_id))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
    if discarded {
        super::flint_api::emit(
            &app,
            SUPER_AGENT_UPDATED_EVENT,
            &serde_json::json!({ "discardedDraft": true }),
        )
        .await;
    }
    Ok(DiscardWorkflowDraftResponse { discarded })
}

#[tauri::command]
pub async fn flint_super_agent_launch_workflow_draft(
    app: AppHandle,
    state: State<'_, AppState>,
    request: LaunchWorkflowDraftRequest,
) -> Result<LaunchWorkflowDraftResult, String> {
    let coord = open_coordinator(&app, state.inner()).await?;
    let draft_id = request.draft_id.trim().to_string();
    let draft = {
        let store = coord.store().clone();
        let lookup_id = draft_id.clone();
        tokio::task::spawn_blocking(move || store.get_workflow_draft(&lookup_id))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("Workflow draft not found: {draft_id}"))?
    };

    let mut resolved_steps = Vec::with_capacity(draft.steps.len());
    for mut step in draft.steps {
        let assistant = target_assistant(state.inner(), step.lead_assistant_id.trim()).await?;
        let canonical_id = assistant
            .assistant_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .unwrap_or(assistant.id.as_str())
            .to_string();
        step.lead_assistant_id = canonical_id;
        resolved_steps.push(step);
    }

    let mut project_workspace_id = draft.project_workspace_id.clone();
    let mut workspace_path = draft.workspace_path.clone();
    let project = delegation_project(
        state.inner(),
        project_workspace_id.as_deref(),
        workspace_path.as_deref(),
    )
    .await?;
    if let Some(project) = project {
        project_workspace_id = Some(project.id);
        workspace_path = Some(project.root_path.to_string_lossy().into_owned());
    }

    let result = tokio::task::spawn_blocking(move || {
        coord.launch_workflow_draft_resolved(
            &draft_id,
            resolved_steps,
            project_workspace_id,
            workspace_path,
        )
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;
    super::flint_api::emit(&app, SUPER_AGENT_UPDATED_EVENT, &result).await;
    Ok(result)
}

#[tauri::command]
pub async fn flint_super_agent_vector_config_set(
    app: AppHandle,
    state: State<'_, AppState>,
    request: VectorModelConfigWrite,
) -> Result<VectorModelConfig, String> {
    let coord = open_coordinator(&app, state.inner()).await?;
    let cfg = coord
        .memory()
        .set_vector_config(request)
        .await
        .map_err(|e| e.to_string())?;
    super::flint_api::emit(&app, SUPER_AGENT_UPDATED_EVENT, &cfg).await;
    Ok(cfg)
}
