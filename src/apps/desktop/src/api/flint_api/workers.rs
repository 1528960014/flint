use std::{
    collections::{hash_map::Entry, HashMap, HashSet},
    path::Path,
    sync::Arc,
};

use openbitfun_core::{
    flint_items::{AddItemLink, ItemKey, LinkKind},
    flint_orchestration::{FlintBackgroundWorker, WorkerStatus},
    flint_super_agent::{
        item_claim_key, select_reusable_assistant_session, DelegationBinding, DelegationRecord,
        DelegationStatus, ListAssistantSessionsRequest, MissionRecord, MissionStatus,
        SessionReusePolicy, SuperAgentStore, WorkerMandate, WorkerRunRecord, WorkerRunStatus,
        DEFAULT_CHIEF_ID, SUPER_AGENT_UPDATED_EVENT,
    },
    service::session::{CoreSessionStorePort, SessionMetadataStore},
    service::workspace::{WorkspaceInfo, WorkspaceService},
    service::workspace_runtime::get_workspace_runtime_service_arc,
    service::worktree::{WorktreeCreateRequest, WorktreeService},
};
use openbitfun_runtime_ports::SessionStorePort;
use openbitfun_core_types::{
    SessionExecutionTarget, SessionExecutionTargetKind, SessionKind, WorkspaceKind, WorktreeSummary,
};
use openbitfun_runtime_ports::{
    AgentSessionCreateRequest, AgentSessionModelUpdateRequest, AgentTurnCancellationRequest,
    SessionTranscriptRequest, TranscriptContent,
};
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use tokio::sync::Mutex;

use crate::api::flint_super_agent_api::{
    list_assistant_sessions_for_host, product_coordinator, settle_super_agent_completion,
    settle_super_agent_exit,
};
use crate::api::{
    acp_client_api::{
        cancel_acp_dialog_turn, create_acp_flow_session_for_host, CancelAcpDialogTurnRequest,
        CreateAcpFlowSessionRequest,
    },
    AppState,
};
use crate::runtime::{DesktopRuntimeContext, DesktopSessionScopeRequest};
use openbitfun_services_core::session::SessionStatus;

use super::{db, emit, runtime, turns};

const UPDATED: &str = "flint://worker-updated";

#[derive(Default)]
pub(crate) struct BackgroundWorkerManager {
    workers: Mutex<HashMap<String, Arc<Mutex<Worker>>>>,
    /// Snapshot of each worker's latest view, kept in sync on registration and
    /// every view mutation. Reading from this synchronous lock ensures
    /// `flint_worker_list` and `is_background_worker_session` never await a
    /// per-worker `Mutex<Worker>` (which is held across session creation and
    /// `turns::submit` / `start_acp_dialog_turn`), preventing self-deadlock
    /// and `Worker <-> TurnState.acp` lock-order inversion.
    views: std::sync::RwLock<HashMap<String, FlintBackgroundWorker>>,
}

impl BackgroundWorkerManager {
    fn sync_view(&self, view: &FlintBackgroundWorker) {
        self.views
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(view.id.clone(), view.clone());
    }

    fn list_views(&self) -> Vec<FlintBackgroundWorker> {
        let mut views: Vec<_> = self
            .views
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .values()
            .cloned()
            .collect();
        views.sort_unstable_by(|a, b| {
            a.started_at
                .cmp(&b.started_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        views
    }

    fn is_background_worker_session(&self, session_id: &str) -> bool {
        let target = session_id.trim();
        if target.is_empty() {
            return false;
        }
        self.views
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .values()
            .any(|view| !view.id.starts_with("dlg_") && view.session_id.as_deref() == Some(target))
    }
}

fn sync_worker_view(app: &AppHandle, view: &FlintBackgroundWorker) {
    app.state::<BackgroundWorkerManager>().sync_view(view);
}

struct Worker {
    view: FlintBackgroundWorker,
    turn_id: Option<String>,
    stop_requested: bool,
    approvals: HashSet<String>,
    worktree_claim: Option<(String, String, String)>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Dispatch {
    #[serde(default)]
    worker_id: Option<String>,
    title: String,
    #[serde(default)]
    prompt: Option<String>,
    item_id: Option<String>,
    worktree_path: Option<String>,
    branch: Option<String>,
    engine: Option<String>,
    #[serde(default)]
    isolate: bool,
    #[serde(skip)]
    super_agent: bool,
    #[serde(skip)]
    reused_worktree: Option<WorktreeSummary>,
    #[serde(skip)]
    claim_key: Option<String>,
    #[serde(skip)]
    mandate: Option<WorkerMandate>,
}

impl Dispatch {
    pub(crate) fn super_agent(
        record: &WorkerRunRecord,
        path: String,
        engine: String,
        reused_worktree: Option<WorktreeSummary>,
    ) -> Self {
        Self {
            worker_id: Some(record.id.clone()),
            title: record.title.clone(),
            prompt: None,
            item_id: record.item_id.clone(),
            worktree_path: Some(path),
            branch: None,
            engine: Some(engine),
            isolate: record.uses_worktree && reused_worktree.is_none(),
            super_agent: true,
            reused_worktree,
            claim_key: record.claim_key.clone(),
            mandate: Some(record.mandate.clone()),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Steer {
    worker_id: String,
    content: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    worker_id: String,
}

#[tauri::command]
pub async fn flint_worker_list(app: AppHandle) -> Vec<FlintBackgroundWorker> {
    app.state::<BackgroundWorkerManager>().list_views()
}

/// Returns `true` when `session_id` belongs to a dispatched L0 / background
/// worker (excluding `dlg_` Chief->L1 assistant delegations, whose receiving
/// L1 assistant is still permitted to spawn L0 workers).
///
/// Intentionally synchronous (reads the view snapshot `RwLock` without ever
/// locking per-worker `Mutex<Worker>` instances) so `start_acp_dialog_turn`
/// can call it safely while a worker launch/delegation/steer holds its own
/// `Mutex<Worker>` and `TurnState.acp`.
pub(crate) fn is_background_worker_session(app: &AppHandle, session_id: &str) -> bool {
    app.state::<BackgroundWorkerManager>()
        .is_background_worker_session(session_id)
}

/// Resolves a worker's target workspace path from the catalog, or silently
/// registers an existing local directory via `register_local_workspace_record`
/// without opening it in the desktop sidebar, adding it to recent workspaces,
/// or changing the active workspace.
///
/// Relative paths, paths containing `..`, non-existent paths, files, and
/// remote paths remain rejected.
async fn resolve_worker_workspace(
    workspace_service: &WorkspaceService,
    path: &str,
) -> Result<Option<WorkspaceInfo>, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if let Some(existing) = workspace_service
        .resolve_legacy_workspace_reference(None, trimmed, None, None)
        .await
        .map_err(|e| e.to_string())?
    {
        return Ok(Some(existing));
    }
    let Some(local_dir) =
        super::canonical_workspace_root(Path::new(trimmed)).filter(|dir| dir.is_dir())
    else {
        return Ok(None);
    };
    workspace_service
        .register_local_workspace_record(local_dir)
        .await
        .map(Some)
        .map_err(|e| e.to_string())
}

async fn ensure_worktree_workspace_id(
    workspace_service: &WorkspaceService,
    workspace_id: Option<String>,
    worktree_path: &str,
) -> Result<String, String> {
    if let Some(id) = workspace_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
    {
        return Ok(id.to_owned());
    }
    resolve_worker_workspace(workspace_service, worktree_path)
        .await?
        .map(|workspace| workspace.id)
        .ok_or_else(|| "Managed worktree has no registered workspace".to_owned())
}

#[tauri::command]
pub async fn flint_worker_dispatch(
    app: AppHandle,
    request: Dispatch,
) -> Result<FlintBackgroundWorker, String> {
    if request.title.trim().is_empty() {
        return Err("Worker title is required".into());
    }
    if !request.super_agent
        && request.worker_id.as_deref().is_some_and(|id| {
            let id = id.trim();
            id.starts_with("wrk_") || id.starts_with("dlg_")
        })
    {
        return Err("Super-Agent workers must be launched through the Super-Agent ledger".into());
    }
    let item = match request.item_id.as_ref() {
        Some(id) => Some(
            super::item_read(id.clone())
                .await?
                .ok_or_else(|| format!("Item not found: {id}"))?,
        ),
        None => None,
    };
    let app_state = app.state::<AppState>();
    let workspace = if let Some(path) = request.worktree_path.as_deref().or_else(|| {
        item.as_ref()
            .and_then(|item| item.workspace_path.as_deref())
    }) {
        resolve_worker_workspace(&app_state.workspace_service, path).await?
    } else if let Some(session) = item.as_ref().and_then(|item| item.session_id.as_deref()) {
        let (_, binding) = turns::session_route(&app, session).await?;
        match binding.workspace_id {
            Some(id) => Some(
                app_state
                    .workspace_service
                    .require_workspace(&id)
                    .await
                    .map_err(|e| e.to_string())?,
            ),
            None => return Err("The owning session has no registered workspace".into()),
        }
    } else {
        app_state.workspace_service.get_current_workspace().await
    }
    .ok_or("A registered workspace is required for worker dispatch")?;
    if workspace.workspace_kind == WorkspaceKind::Remote {
        return Err("Flint workers are unsupported for remote workspaces".into());
    }
    let engine = request
        .engine
        .filter(|engine| !engine.trim().is_empty())
        .unwrap_or_else(|| {
            workspace
                .external_acp_harness_id()
                .map_or_else(|| "Standard".into(), |client| format!("acp:{client}"))
        });
    let now = chrono::Utc::now().to_rfc3339();
    let worker_id = request
        .worker_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let view = FlintBackgroundWorker {
        id: worker_id,
        item_id: request.item_id,
        title: request.title,
        status: WorkerStatus::Starting,
        session_id: None,
        workspace_id: Some(workspace.id.clone()),
        worktree_path: (!request.isolate)
            .then(|| workspace.root_path.to_string_lossy().into_owned()),
        branch: request.branch,
        engine,
        last_report: None,
        started_at: now.clone(),
        updated_at: now,
    };
    if let Some(item_id) = view.item_id.clone() {
        let target = view.id.clone();
        let label = view.title.clone();
        db(move |store| {
            store.link(
                &ItemKey::Id(item_id),
                "worker",
                AddItemLink {
                    kind: LinkKind::Worker,
                    target,
                    label: Some(label),
                    status: Some("starting".into()),
                },
            )
        })
        .await?;
    }
    let mut prompt = request
        .mandate
        .as_ref()
        .map(WorkerMandate::execution_prompt)
        .or_else(|| {
            request
                .prompt
                .as_deref()
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(str::to_owned)
        })
        .unwrap_or_else(|| view.title.clone());
    if let Some(item) = item {
        use std::fmt::Write;
        write!(
            prompt,
            "\n\nFlint Item #{}: {}\n{}\nItem done means: {}",
            item.number, item.title, item.description, item.done_means
        )
        .expect("write to String");
    }
    let worker = Arc::new(Mutex::new(Worker {
        view: view.clone(),
        turn_id: None,
        stop_requested: false,
        approvals: HashSet::new(),
        worktree_claim: None,
    }));
    register_worker(&app, &view.id, Arc::clone(&worker), &view).await?;
    emit(&app, UPDATED, &view).await;
    let root = workspace.root_path.to_string_lossy().into_owned();
    tauri::async_runtime::spawn(async move {
        let mut worker = worker.lock().await;
        if worker.view.status.is_terminal() {
            return;
        }
        if request.super_agent {
            let begin = product_coordinator(&app).and_then(|coord| {
                coord
                    .begin_worker(&worker.view.id)
                    .map_err(|error| error.to_string())
            });
            match begin {
                Ok(true) => {}
                Ok(false) => {
                    worker.view.transition(
                        WorkerStatus::Stopped,
                        Some("Worker no longer owns a runnable claim".into()),
                    );
                    sync_worker_view(&app, &worker.view);
                    emit(&app, UPDATED, &worker.view).await;
                    return;
                }
                Err(error) => {
                    finish(&app, &mut worker, WorkerStatus::Failed, error).await;
                    return;
                }
            }
        }
        let readonly = request.mandate.as_ref().is_some_and(|m| m.readonly);
        if let Err(error) = launch(
            &app,
            &mut worker,
            workspace.id,
            root,
            request.isolate,
            readonly,
            request.reused_worktree,
            request.claim_key,
            prompt,
        )
        .await
        {
            finish(&app, &mut worker, WorkerStatus::Failed, error).await;
        }
    });
    Ok(view)
}

async fn register_worker(
    app: &AppHandle,
    id: &str,
    worker: Arc<Mutex<Worker>>,
    view: &FlintBackgroundWorker,
) -> Result<(), String> {
    let manager = app.state::<BackgroundWorkerManager>();
    let mut registered = manager.workers.lock().await;
    match registered.entry(id.to_owned()) {
        Entry::Vacant(slot) => {
            slot.insert(worker);
            manager.sync_view(view);
            Ok(())
        }
        Entry::Occupied(_) => Err(format!("Worker attempt is already registered: {id}")),
    }
}

pub(crate) async fn launch_delegation(
    app: &AppHandle,
    delegation: &DelegationRecord,
    workspace: WorkspaceInfo,
    project: Option<WorkspaceInfo>,
    target_path: Option<&str>,
    mandate: WorkerMandate,
) -> Result<(), String> {
    let store = SuperAgentStore::product().map_err(|error| error.to_string())?;
    let engine = workspace
        .external_acp_harness_id()
        .map_or_else(|| "Standard".to_owned(), |client| format!("acp:{client}"));
    let workspace_id = workspace.id;
    let root = workspace.root_path.to_string_lossy().into_owned();
    let worker = Arc::new(Mutex::new(Worker {
        view: FlintBackgroundWorker {
            id: delegation.delegation_id.clone(),
            item_id: None,
            title: delegation.title.clone(),
            status: WorkerStatus::Starting,
            session_id: None,
            worktree_path: None,
            branch: None,
            engine: engine.clone(),
            last_report: None,
            started_at: delegation.created_at.clone(),
            workspace_id: Some(workspace_id.clone()),
            updated_at: delegation.updated_at.clone(),
        },
        turn_id: None,
        stop_requested: false,
        approvals: HashSet::new(),
        worktree_claim: None,
    }));
    // Hold the same lock the terminal/permission event handler uses until the
    // binding and admission are written, including for immediately ending turns.
    let mut live = worker.lock().await;
    register_worker(
        app,
        &delegation.delegation_id,
        Arc::clone(&worker),
        &live.view,
    )
    .await?;
    let result = async {
        if !store.get_delegation(&delegation.delegation_id).map_err(|error| error.to_string())?
            .is_some_and(|row| row.status.is_active()) {
            return Err("Delegation was cancelled before launch".to_owned());
        }
        let default_engine = engine.clone();
        let effective_policy = mandate.session_policy.unwrap_or_else(|| {
            if mandate
                .target_session_id
                .as_deref()
                .map(str::trim)
                .is_some_and(|sid| !sid.is_empty())
            {
                SessionReusePolicy::Reuse
            } else {
                SessionReusePolicy::New
            }
        });

        let mut reused_session = false;
        let mut resolved_engine = default_engine.clone();
        let mut candidate_session_id = mandate
            .target_session_id
            .as_deref()
            .map(str::trim)
            .filter(|sid| !sid.is_empty())
            .map(str::to_owned);

        if matches!(effective_policy, SessionReusePolicy::Auto | SessionReusePolicy::Reuse)
            && candidate_session_id.is_none()
        {
            if let Ok(listed) = list_assistant_sessions_for_host(
                app,
                ListAssistantSessionsRequest {
                    assistant_id: workspace_id.clone(),
                    query: None,
                    limit: Some(25),
                    include_archived: false,
                },
            )
            .await
            {
                if let Some(matched) = select_reusable_assistant_session(
                    &listed.sessions,
                    &delegation.title,
                    &delegation.summary,
                ) {
                    candidate_session_id = Some(matched.session_id.clone());
                }
            }
        }

        let mut reused_sid: Option<String> = None;
        if matches!(effective_policy, SessionReusePolicy::Auto | SessionReusePolicy::Reuse) {
            if let Some(target_sid) = candidate_session_id {
                let scope = DesktopSessionScopeRequest {
                    workspace_id: Some(workspace_id.clone()),
                    workspace_path: root.clone(),
                    remote_connection_id: None,
                    remote_ssh_host: None,
                };
                let runtime_ctx = app.state::<DesktopRuntimeContext>();
                let meta_result = runtime_ctx
                    .session_application()
                    .load_session_metadata(scope.clone(), &target_sid)
                    .await;
                let meta = match meta_result {
                    Ok(meta) => meta,
                    Err(error) => {
                        if effective_policy == SessionReusePolicy::Reuse {
                            return Err(format!(
                                "Failed to inspect target session {target_sid}: {error}"
                            ));
                        }
                        log::warn!(
                            "Super-Agent auto session reuse fell back to new session after metadata load failure for {target_sid}: {error}"
                        );
                        None
                    }
                };
                match meta {
                    Some(metadata) if metadata.status != SessionStatus::Archived => {
                        let persisted_acp = match turns::persisted_acp_agent(&metadata) {
                            Ok(agent) => Some(agent),
                            Err(error) => {
                                if effective_policy == SessionReusePolicy::Reuse {
                                    return Err(format!(
                                        "Failed to resolve ACP binding for target session {target_sid}: {error}"
                                    ));
                                }
                                log::warn!(
                                    "Super-Agent auto session reuse fell back to new session after ACP binding error for {target_sid}: {error}"
                                );
                                None
                            }
                        };
                        if let Some(persisted_acp) = persisted_acp {
                            let session_engine = if let Some(acp_engine) = persisted_acp {
                                acp_engine
                            } else if metadata.agent_type.trim().is_empty() {
                                default_engine.clone()
                            } else {
                                metadata.agent_type.clone()
                            };
                            let override_model = mandate
                                .model_id
                                .as_deref()
                                .map(str::trim)
                                .filter(|m| !m.is_empty());
                            if let Some(client) = session_engine.strip_prefix("acp:") {
                                if let Some(model_id) = override_model {
                                    if let Some(acp) =
                                        app.state::<AppState>().acp_client_service.as_ref()
                                    {
                                        let _ = acp
                                            .set_session_model(
                                                openbitfun_acp::client::SetAcpSessionModelRequest {
                                                    client_id: client.to_owned(),
                                                    session_id: target_sid.clone(),
                                                    workspace_id: Some(workspace_id.clone()),
                                                    workspace_path: Some(root.clone()),
                                                    remote_connection_id: None,
                                                    remote_ssh_host: None,
                                                    expected_model_id: None,
                                                    model_id: model_id.to_owned(),
                                                },
                                                None,
                                            )
                                            .await;
                                    }
                                }
                                resolved_engine = session_engine;
                                reused_session = true;
                                reused_sid = Some(target_sid);
                            } else {
                                match runtime_ctx
                                    .session_application()
                                    .restore_session(scope, &target_sid, false)
                                    .await
                                {
                                    Ok(_) => {
                                        if let Some(model_id) = override_model {
                                            if let Err(error) = runtime(app)
                                                .update_session_model(
                                                    AgentSessionModelUpdateRequest {
                                                        session_id: target_sid.clone(),
                                                        model_id: model_id.to_owned(),
                                                    },
                                                )
                                                .await
                                            {
                                                log::warn!(
                                                    "Super-Agent session reuse could not override model for {target_sid}: {}",
                                                    error.into_message()
                                                );
                                            }
                                        }
                                        if effective_policy == SessionReusePolicy::Reuse
                                            || runtime(app)
                                                .resolve_session_agent_type(&target_sid)
                                                .await
                                                .ok()
                                                .flatten()
                                                .is_some()
                                        {
                                            resolved_engine = session_engine;
                                            reused_session = true;
                                            reused_sid = Some(target_sid);
                                        }
                                    }
                                    Err(error) => {
                                        if effective_policy == SessionReusePolicy::Reuse {
                                            return Err(format!(
                                                "Failed to restore target historical session {target_sid}: {error}"
                                            ));
                                        }
                                        log::warn!(
                                            "Super-Agent auto session reuse fell back to new session after restore failure for {target_sid}: {error}"
                                        );
                                    }
                                }
                            }
                        }
                    }
                    Some(_) => {
                        if effective_policy == SessionReusePolicy::Reuse {
                            return Err(format!(
                                "Target historical session is archived and cannot be reused: {target_sid}"
                            ));
                        }
                    }
                    None => {
                        if effective_policy == SessionReusePolicy::Reuse {
                            return Err(format!(
                                "Target historical session not found in target assistant workspace: {target_sid}"
                            ));
                        }
                    }
                }
            } else if effective_policy == SessionReusePolicy::Reuse {
                return Err(
                    "No matching active historical session found in target assistant workspace"
                        .to_owned(),
                );
            }
        }

        let session_id = if let Some(existing_sid) = reused_sid {
            existing_sid
        } else if let Some(client) = resolved_engine.strip_prefix("acp:") {
            let sid = create_acp_flow_session_for_host(
                app.state::<AppState>().inner(), app.clone(), CreateAcpFlowSessionRequest {
                    client_id: client.into(), session_name: Some(delegation.title.clone()),
                    workspace_id: Some(workspace_id.clone()), workspace_path: root.clone(),
                    remote_connection_id: None, remote_ssh_host: None,
                }, None, None, None,
            ).await?.session_id;
            if let Some(model_id) = mandate.model_id.as_deref().map(str::trim).filter(|m| !m.is_empty()) {
                if let Some(acp) = app.state::<AppState>().acp_client_service.as_ref() {
                    let _ = acp.set_session_model(
                        openbitfun_acp::client::SetAcpSessionModelRequest {
                            client_id: client.to_owned(),
                            session_id: sid.clone(),
                            workspace_id: Some(workspace_id.clone()),
                            workspace_path: Some(root.clone()),
                            remote_connection_id: None,
                            remote_ssh_host: None,
                            expected_model_id: None,
                            model_id: model_id.to_owned(),
                        },
                        None,
                    ).await;
                }
            }
            sid
        } else {
            runtime(app).create_session(AgentSessionCreateRequest {
                session_name: delegation.title.clone(), agent_type: resolved_engine.clone(), agent_route_key: None,
                workspace_path: Some(root), workspace_id: Some(workspace_id.clone()),
                project_workspace_path: None, execution_target: None, remote_connection_id: None,
                remote_ssh_host: None, model_id: mandate.model_id.clone(), metadata: Default::default(),
            }).await.map_err(|error| error.into_message())?.session_id
        };
        let turn_id = uuid::Uuid::new_v4().to_string();
        let bound = store.bind_delegation(&delegation.delegation_id, DelegationBinding {
            target_workspace_id: &workspace_id, project_workspace_id: project.as_ref().map(|row| row.id.as_str()),
            session_id: &session_id, turn_id: &turn_id, engine: &resolved_engine,
            reused_session,
        }).map_err(|error| error.to_string())?;
        if !bound { return Err("Delegation was cancelled while creating its session".to_owned()); }
        live.view.session_id = Some(session_id.clone());
        live.view.engine = resolved_engine.clone();
        sync_worker_view(app, &live.view);
        live.turn_id = Some(turn_id.clone());
        let intro = if reused_session {
            "Continue in this existing assistant session for a Flint Chief delegation (preserve and build upon the prior context in this chat)."
        } else {
            "Receive this Flint Chief delegation as the lead assistant."
        };
        let mut content = format!("{intro} Mission ID: {}.\n\n{}",
            delegation.mission_id, mandate.execution_prompt());
        if let Some(project) = project.as_ref() {
            use std::fmt::Write;
            write!(content, "\n\nAssigned project: {}. This receiving chat is owned by your assistant workspace.", project.root_path.display()).expect("write to String");
            if !mandate.readonly {
                content.push_str(" Perform project writes only through an assigned Flint worktree worker for this mission; do not modify the project checkout directly.");
            }
        } else if let Some(dir) = target_path.map(str::trim).filter(|p| !p.is_empty()) {
            use std::fmt::Write;
            write!(content, "\n\nTarget directory: {dir}. This receiving chat is owned by your assistant workspace.").expect("write to String");
        }
        let prompt = turns::submit_with_id(app, turn_id, session_id, content, turns::Mode::Queue,
            Vec::new(), Some("flint-chief-delegation"), None).await?;
        if prompt.was_dispatched() {
            store.transition_delegation(&delegation.delegation_id, DelegationStatus::Running, None)
                .map_err(|error| error.to_string())?;
            live.view.transition(WorkerStatus::Working, None);
            sync_worker_view(app, &live.view);
        }
        emit(app, SUPER_AGENT_UPDATED_EVENT, &live.view).await;
        emit(app, UPDATED, &live.view).await;
        Ok::<(), String>(())
    }.await;
    if let Err(error) = result {
        finish(app, &mut live, WorkerStatus::Failed, error).await;
    }
    Ok(())
}

async fn launch(
    app: &AppHandle,
    worker: &mut Worker,
    mut workspace_id: String,
    mut root: String,
    isolate: bool,
    readonly: bool,
    reused_worktree: Option<WorktreeSummary>,
    claim_key: Option<String>,
    prompt: String,
) -> Result<(), String> {
    let mut project_root = None;
    let mut target: Option<SessionExecutionTarget> = None;
    if let Some(worktree) = reused_worktree {
        workspace_id = ensure_worktree_workspace_id(
            &app.state::<AppState>().workspace_service,
            worktree.workspace_id,
            &worktree.path,
        )
        .await?;
        root = worktree.path;
        worker.view.worktree_path = Some(root.clone());
        worker.view.branch = worktree.branch;
        sync_worker_view(app, &worker.view);
        target = Some(SessionExecutionTarget {
            kind: SessionExecutionTargetKind::ManagedWorktree,
            worktree_id: Some(worktree.worktree_id.clone()),
            root_path: root.clone(),
            base_ref: None,
            base_commit: None,
            branch: worker.view.branch.clone(),
            lifecycle: Some(worktree.lifecycle),
        });
        if let Some(claim) = claim_key {
            worker.worktree_claim = Some((
                worktree.project_workspace_path.clone(),
                worktree.worktree_id,
                claim,
            ));
        }
        project_root = Some(worktree.project_workspace_path);
    } else if isolate || worker.view.branch.is_some() {
        let project = WorktreeService::resolve_project_workspace_path(&root)
            .await
            .map_err(|e| e.to_string())?;
        let claim_key = claim_key
            .unwrap_or_else(|| item_claim_key(worker.view.item_id.as_deref(), &worker.view.id));
        let created = WorktreeService::create(WorktreeCreateRequest {
            request_id: worker.view.id.clone(),
            project_workspace_id: None,
            project_workspace_path: project.clone(),
            source_workspace_path: Some(root),
            base_ref: worker.view.branch.take(),
            copy_local_changes: false,
            claimed_by: Some(claim_key.clone()),
            task_slug: Some(worker.view.title.clone()),
        })
        .await
        .map_err(|e| e.to_string())?;
        let created_worktree_id = created.worktree.worktree_id.clone();
        worker.worktree_claim = Some((project.clone(), created.worktree.worktree_id, claim_key));
        let registered_workspace_id = created.worktree.workspace_id;
        root = created.execution_target.root_path.clone();
        worker.view.worktree_path = Some(root.clone());
        worker.view.branch = created.execution_target.branch.clone();
        sync_worker_view(app, &worker.view);
        target = Some(created.execution_target);
        project_root = Some(project);
        if worker.view.id.starts_with("wrk_") {
            let wid = worker.view.id.clone();
            let wt_path = root.clone();
            let wt_branch = worker.view.branch.clone();
            tokio::task::spawn_blocking(move || {
                SuperAgentStore::product()?.attach_worker_worktree(
                    &wid,
                    &created_worktree_id,
                    &wt_path,
                    wt_branch.as_deref(),
                )
            })
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
            emit(app, SUPER_AGENT_UPDATED_EVENT, &worker.view).await;
        }
        workspace_id = ensure_worktree_workspace_id(
            &app.state::<AppState>().workspace_service,
            registered_workspace_id,
            &root,
        )
        .await?;
    }
    let project_workspace_id = if target.is_some() {
        let state = app.state::<AppState>();
        let owner = state
            .workspace_service
            .require_workspace(&workspace_id)
            .await
            .map_err(|error| error.to_string())?;
        Some(owner.project_workspace_id()?.to_owned())
    } else {
        None
    };
    let session_id = if let Some(client) = worker.view.engine.strip_prefix("acp:") {
        let sid = create_acp_flow_session_for_host(
            app.state::<AppState>().inner(),
            app.clone(),
            CreateAcpFlowSessionRequest {
                client_id: client.into(),
                session_name: Some(worker.view.title.clone()),
                workspace_id: Some(workspace_id.clone()),
                workspace_path: root,
                remote_connection_id: None,
                remote_ssh_host: None,
            },
            project_workspace_id.clone(),
            project_root,
            target,
        )
        .await?
        .session_id;
        // Background L0 workers have no interactive FlowChat approval card; apply
        // deterministic ReadOnly gating for read-only workers and AllowOnce for
        // isolated worktree write workers.
        if let Some(acp_service) = app.state::<AppState>().acp_client_service.as_ref() {
            acp_service.set_session_permission_mode(
                &sid,
                Some(if readonly {
                    openbitfun_acp::client::AcpClientPermissionMode::ReadOnly
                } else {
                    openbitfun_acp::client::AcpClientPermissionMode::AllowOnce
                }),
            );
        }
        sid
    } else {
        runtime(app)
            .create_session(AgentSessionCreateRequest {
                session_name: worker.view.title.clone(),
                agent_type: worker.view.engine.clone(),
                agent_route_key: None,
                workspace_path: Some(root),
                project_workspace_path: project_root,
                execution_target: target,
                workspace_id: Some(workspace_id.clone()),
                remote_connection_id: None,
                remote_ssh_host: None,
                model_id: None,
                metadata: Default::default(),
            })
            .await
            .map_err(|e| e.into_message())?
            .session_id
    };
    worker.view.workspace_id = Some(project_workspace_id.unwrap_or(workspace_id));
    worker.view.session_id = Some(session_id.clone());
    sync_worker_view(app, &worker.view);
    if worker.view.id.starts_with("wrk_")
        && !SuperAgentStore::product()
            .and_then(|store| store.get_worker(&worker.view.id))
            .map_err(|error| error.to_string())?
            .is_some_and(|record| record.status.is_active_execution())
    {
        return Err("Worker was cancelled while starting".into());
    }
    let prompt = turns::submit(
        app,
        session_id,
        prompt,
        turns::Mode::Queue,
        Vec::new(),
        None,
        None,
    )
    .await?;
    worker.turn_id = Some(prompt.id);
    worker.view.transition(WorkerStatus::Working, None);
    sync_worker_view(app, &worker.view);
    emit(app, UPDATED, &worker.view).await;
    Ok(())
}

#[tauri::command]
pub async fn flint_worker_steer(app: AppHandle, request: Steer) -> Result<bool, String> {
    let Some(worker) = lookup(&app, &request.worker_id).await else {
        return Ok(false);
    };
    if request.worker_id.starts_with("dlg_") {
        return Ok(false);
    }
    let mut worker = worker.lock().await;
    if worker.view.status.is_terminal() || worker.stop_requested {
        return Ok(false);
    }
    let session = worker
        .view
        .session_id
        .as_ref()
        .ok_or("Worker session is still starting")?;
    let prompt = turns::submit(
        &app,
        session.clone(),
        request.content,
        turns::Mode::Steer,
        Vec::new(),
        None,
        None,
    )
    .await?;
    if prompt.was_dispatched() {
        worker.turn_id = Some(prompt.id);
    }
    Ok(true)
}

#[tauri::command]
pub async fn flint_worker_stop(app: AppHandle, request: Target) -> Result<bool, String> {
    let mut cancelled = false;
    if request.worker_id.starts_with("wrk_") {
        if app.state::<AppState>().is_remote_workspace().await {
            return Err(
                "Flint Super-Agent cancellation is unsupported for remote workspaces".into(),
            );
        }
        let coord = product_coordinator(&app)?;
        cancelled = !coord
            .cancel_worker(&request.worker_id)
            .map_err(|error| error.to_string())?
            .is_empty();
        if cancelled {
            emit(
                &app,
                SUPER_AGENT_UPDATED_EVENT,
                &json!({"workerId": request.worker_id}),
            )
            .await;
        }
    }
    stop_worker_runtime(&app, &request.worker_id)
        .await
        .map(|stopped| stopped || cancelled)
}

pub(crate) async fn stop_worker_runtime(app: &AppHandle, worker_id: &str) -> Result<bool, String> {
    let Some(worker) = lookup(app, worker_id).await else {
        return Ok(false);
    };
    let mut worker = worker.lock().await;
    if worker.view.status.is_terminal() || worker.stop_requested {
        return Ok(false);
    }
    let (Some(session), Some(turn_id)) = (worker.view.session_id.clone(), worker.turn_id.clone())
    else {
        finish(
            app,
            &mut worker,
            WorkerStatus::Stopped,
            "Stopped before launch".into(),
        )
        .await;
        return Ok(true);
    };
    let is_delegation = worker.view.id.starts_with("dlg_");
    if turns::flint_turn_queue_cancel(
        app.clone(),
        turns::Target {
            message_id: turn_id.clone(),
        },
    )
    .await?
    {
        if !is_delegation && worker.view.engine.starts_with("acp:") {
            turns::cancel_acp_followups(app, &session).await;
        }
        finish(
            app,
            &mut worker,
            WorkerStatus::Stopped,
            "Stopped before execution".into(),
        )
        .await;
        return Ok(true);
    }
    if let Some(client) = worker.view.engine.strip_prefix("acp:") {
        let (_, binding) = turns::session_route(app, &session).await?;
        cancel_acp_dialog_turn(
            app.state::<AppState>(),
            CancelAcpDialogTurnRequest {
                session_id: session.clone(),
                turn_id: Some(turn_id),
                client_id: client.into(),
                workspace_id: binding.workspace_id,
                workspace_path: Some(binding.workspace_path),
                remote_connection_id: None,
                remote_ssh_host: None,
            },
        )
        .await?;
        if !is_delegation {
            turns::cancel_acp_followups(app, &session).await;
        }
    } else if !runtime(app)
        .cancel_turn(AgentTurnCancellationRequest {
            session_id: session,
            turn_id: Some(turn_id),
            reason: Some("Flint worker stop".into()),
            source: None,
            requester_session_id: None,
            wait_timeout_ms: None,
            cancel_descendants: true,
        })
        .await
        .map_err(|e| e.into_message())?
        .requested
    {
        return Ok(false);
    }
    worker.stop_requested = true;
    Ok(true)
}

async fn lookup(app: &AppHandle, id: &str) -> Option<Arc<Mutex<Worker>>> {
    app.state::<BackgroundWorkerManager>()
        .inner()
        .workers
        .lock()
        .await
        .get(id)
        .cloned()
}

async fn workers(app: &AppHandle) -> Vec<Arc<Mutex<Worker>>> {
    app.state::<BackgroundWorkerManager>()
        .inner()
        .workers
        .lock()
        .await
        .values()
        .cloned()
        .collect()
}

pub(super) async fn on_event(app: &AppHandle, name: &str, event: &Value) {
    for worker in workers(app).await {
        let mut worker = worker.lock().await;
        if worker.view.status.is_terminal() {
            continue;
        }
        let session = worker.view.session_id.as_deref();
        let delegation = worker.view.id.starts_with("dlg_");
        if name == "agentic://dialog-turn-started" {
            if delegation
                && session.is_some()
                && session == event["sessionId"].as_str()
                && worker
                    .turn_id
                    .as_deref()
                    .is_some_and(|turn| Some(turn) == event["turnId"].as_str())
                && worker.view.status == WorkerStatus::Starting
            {
                worker.view.transition(WorkerStatus::Working, None);
                sync_worker_view(app, &worker.view);
                update_delegation(app, &worker.view, DelegationStatus::Running, None).await;
                emit(app, UPDATED, &worker.view).await;
            }
            continue;
        }
        if name == "permission://event" {
            let turn_matches = match event["request"]["turnId"].as_str() {
                Some(event_turn) => worker.turn_id.as_deref() == Some(event_turn),
                None => true,
            };
            let changed = match event["event"].as_str() {
                Some("asked")
                    if session.is_some()
                        && session == event["request"]["sessionId"].as_str()
                        && turn_matches
                        && !(delegation && worker.view.status == WorkerStatus::Starting) =>
                {
                    event["request"]["requestId"]
                        .as_str()
                        .is_some_and(|id| worker.approvals.insert(id.into()))
                }
                Some("replied" | "cancelled") => event["requestId"]
                    .as_str()
                    .is_some_and(|id| worker.approvals.remove(id)),
                _ => false,
            };
            if changed {
                let status = if worker.approvals.is_empty() {
                    WorkerStatus::Working
                } else {
                    WorkerStatus::Waiting
                };
                if worker.view.transition(status, None) {
                    sync_worker_view(app, &worker.view);
                    if delegation {
                        update_delegation(
                            app,
                            &worker.view,
                            if status == WorkerStatus::Waiting {
                                DelegationStatus::Waiting
                            } else {
                                DelegationStatus::Running
                            },
                            None,
                        )
                        .await;
                    }
                    if worker.view.id.starts_with("wrk_") {
                        if let Err(error) = SuperAgentStore::product().and_then(|store| {
                            store.set_permission_wait(
                                &worker.view.id,
                                status == WorkerStatus::Waiting,
                            )
                        }) {
                            log::error!(
                                "Could not persist permission wait for worker {}: {error}",
                                worker.view.id
                            );
                        }
                        emit(app, SUPER_AGENT_UPDATED_EVENT, &worker.view).await;
                    }
                    emit(app, UPDATED, &worker.view).await;
                }
            }
            continue;
        }
        let Some(session) = session.filter(|session| Some(*session) == event["sessionId"].as_str())
        else {
            continue;
        };
        let Some(turn) = worker
            .turn_id
            .as_deref()
            .filter(|turn| Some(*turn) == event["turnId"].as_str())
        else {
            continue;
        };
        // ACP agents without in-flight input steer through a follow-up turn.
        if !delegation
            && name == "agentic://dialog-turn-interrupted"
            && worker.view.engine.starts_with("acp:")
        {
            turns::cancel_acp_followups(app, session).await;
        } else if !delegation && !worker.stop_requested && worker.view.engine.starts_with("acp:") {
            if let Some(next) = turns::advance_acp(app, session).await {
                worker.turn_id = Some(next.id);
                return;
            }
        }
        let (status, report) = match name {
            _ if worker.stop_requested => (WorkerStatus::Stopped, "Worker stopped".into()),
            "agentic://dialog-turn-completed" if event["success"].as_bool() != Some(false) => {
                let report = final_report(app, session, turn)
                    .await
                    .map(|text| truncate_report(text.trim(), 1600))
                    .or_else(|| {
                        event["finalText"]
                            .as_str()
                            .map(str::trim)
                            .filter(|text| !text.is_empty())
                            .map(|text| truncate_report(text, 1600))
                    });
                let report_text = report.unwrap_or_else(|| "Worker turn completed".into());
                if openbitfun_core::flint_super_agent::detect_terminal_provider_error(&report_text)
                    .is_some()
                {
                    (WorkerStatus::Failed, report_text)
                } else {
                    (WorkerStatus::Completed, report_text)
                }
            }
            "agentic://dialog-turn-cancelled" => {
                (WorkerStatus::Stopped, "Worker turn cancelled".into())
            }
            "agentic://dialog-turn-interrupted" => (
                WorkerStatus::Interrupted,
                event["error"]
                    .as_str()
                    .unwrap_or("Worker turn interrupted")
                    .into(),
            ),
            _ => (
                WorkerStatus::Failed,
                event["error"]
                    .as_str()
                    .unwrap_or("Worker turn ended without a successful result")
                    .into(),
            ),
        };
        finish(app, &mut worker, status, report).await;
        return;
    }
}

fn truncate_report(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let truncated: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{}…", truncated.trim_end())
    } else {
        truncated
    }
}

async fn final_report(app: &AppHandle, session: &str, turn: &str) -> Option<String> {
    let transcript = runtime(app)
        .read_session_transcript(SessionTranscriptRequest {
            session_id: session.into(),
            turn_id: Some(turn.into()),
        })
        .await
        .ok()?;
    transcript
        .messages
        .into_iter()
        .rev()
        .filter(|message| message.role == "assistant")
        .find_map(|message| match message.content {
            TranscriptContent::Text(text)
            | TranscriptContent::Mixed { text, .. }
            | TranscriptContent::Multimodal { text, .. }
                if !text.trim().is_empty() =>
            {
                Some(text)
            }
            _ => None,
        })
}

async fn finish(app: &AppHandle, worker: &mut Worker, status: WorkerStatus, report: String) {
    if !worker.view.transition(status, Some(report.clone())) {
        return;
    }
    sync_worker_view(app, &worker.view);
    if worker.view.id.starts_with("dlg_") {
        let status = match status {
            WorkerStatus::Completed => DelegationStatus::Completed,
            WorkerStatus::Interrupted => DelegationStatus::Interrupted,
            WorkerStatus::Stopped => DelegationStatus::Cancelled,
            WorkerStatus::Failed => DelegationStatus::Failed,
            _ => unreachable!("finish requires a terminal status"),
        };
        update_delegation(app, &worker.view, status, Some(&report)).await;
        emit(app, UPDATED, &worker.view).await;
        return;
    }
    let is_super_agent_worker = worker.view.id.starts_with("wrk_");
    let mut keep_claim = false;
    if let Some(session_id) = worker.view.session_id.as_deref() {
        if let Some(acp_service) = app.state::<AppState>().acp_client_service.as_ref() {
            acp_service.set_session_permission_mode(session_id, None);
        }
    }
    if is_super_agent_worker {
        let id = &worker.view.id;
        match status {
            WorkerStatus::Completed => {
                match settle_super_agent_completion(app, id, report.clone()).await {
                    Ok(()) => keep_claim = true,
                    Err(error) => {
                        settle_super_agent_exit(app, id, WorkerRunStatus::Failed, error).await
                    }
                }
            }
            WorkerStatus::Interrupted => {
                settle_super_agent_exit(app, id, WorkerRunStatus::Interrupted, report.clone())
                    .await;
                keep_claim = true;
            }
            WorkerStatus::Failed | WorkerStatus::Stopped => {
                let state = if status == WorkerStatus::Failed {
                    WorkerRunStatus::Failed
                } else {
                    WorkerRunStatus::Stopped
                };
                settle_super_agent_exit(app, id, state, report.clone()).await;
            }
            _ => unreachable!("finish requires a settled worker status"),
        }
        if is_super_agent_worker && status != WorkerStatus::Interrupted {
            keep_claim = SuperAgentStore::product()
                .and_then(|store| store.get_worker(&worker.view.id))
                .map_or(true, |record| {
                    record.is_some_and(|row| row.status == WorkerRunStatus::ReadyForApproval)
                });
        }
    }
    if let Some(item_id) = worker.view.item_id.clone() {
        let worker_id = worker.view.id.clone();
        let worker_session = worker.view.session_id.clone();
        if let Err(error) = db(move |store| {
            let key = ItemKey::Id(item_id);
            store.record_worker(
                &key,
                &worker_id,
                status.as_str(),
                &report,
                &json!({"workerId": worker_id, "actorSessionId": worker_session, "status": status}),
            )
        })
        .await
        {
            log::error!(
                "Could not persist Flint worker {} result: {error}",
                worker.view.id
            );
        }
    }
    if !keep_claim {
        if let Some((project, worktree, claim_key)) = worker.worktree_claim.take() {
            if let Err(error) =
                WorktreeService::release_claim_for_worktree(&project, &worktree, &claim_key).await
            {
                log::warn!(
                    "Could not release Flint worker {} worktree claim {claim_key}: {error}",
                    worker.view.id
                );
            }
        }
    }
    if is_super_agent_worker {
        if let Err(error) = product_coordinator(app).and_then(|coord| {
            coord
                .runtime_finished(&worker.view.id)
                .map_err(|error| error.to_string())
        }) {
            log::error!(
                "Could not release Super-Agent worker slot {}: {error}",
                worker.view.id
            );
        }
        emit(app, SUPER_AGENT_UPDATED_EVENT, &worker.view).await;
    }
    emit(app, UPDATED, &worker.view).await;
}

async fn update_delegation(
    app: &AppHandle,
    worker: &FlintBackgroundWorker,
    status: DelegationStatus,
    report: Option<&str>,
) {
    match product_coordinator(app).and_then(|coord| {
        coord
            .transition_delegation(&worker.id, status, report)
            .map_err(|error| error.to_string())
    }) {
        Ok(true) => {
            emit(app, SUPER_AGENT_UPDATED_EVENT, worker).await;
            if matches!(status, DelegationStatus::Completed | DelegationStatus::Failed) {
                let wake_app = app.clone();
                let delegation_id = worker.id.clone();
                let final_report = report.map(str::to_owned);
                tauri::async_runtime::spawn(async move {
                    wake_chief_for_delegation_delivery(
                        wake_app,
                        delegation_id,
                        status,
                        final_report,
                    )
                    .await;
                });
            }
        }
        Ok(false) => {}
        Err(error) => log::error!("Could not persist delegation {}: {error}", worker.id),
    }
}

const CHIEF_DELIVERY_ORIGIN: &str = "flint-super-agent-delivery";

async fn resolve_latest_chief_session_id(app: &AppHandle) -> Option<String> {
    let state = app.state::<AppState>();
    let chief_ws = state
        .workspace_service
        .get_assistant_workspaces()
        .await
        .into_iter()
        .find(|ws| ws.tags.iter().any(|tag| tag == DEFAULT_CHIEF_ID))?;

    let effective_path = CoreSessionStorePort::default()
        .resolve_workspace_storage(&chief_ws.id)
        .await
        .ok()?
        .effective_storage_path;

    let sessions_dir = get_workspace_runtime_service_arc()
        .context_for_local_workspace(&effective_path)
        .sessions_dir;
    let mut sessions = SessionMetadataStore::new(sessions_dir)
        .list_metadata()
        .await
        .ok()?;
    sessions.retain(|s| {
        !matches!(s.session_kind, SessionKind::Subagent | SessionKind::EphemeralChild)
            && s.turn_count > 0
    });
    sessions.sort_by(|a, b| {
        b.last_active_at
            .cmp(&a.last_active_at)
            .then_with(|| b.created_at.cmp(&a.created_at))
    });
    sessions.into_iter().next().map(|s| s.session_id)
}

async fn wake_chief_for_delegation_delivery(
    app: AppHandle,
    delegation_id: String,
    status: DelegationStatus,
    report: Option<String>,
) {
    let Ok(store) = SuperAgentStore::product() else {
        return;
    };
    let Ok(Some(delegation)) = store.get_delegation(&delegation_id) else {
        return;
    };
    let Ok(Some(mission)) = store.get_mission(&delegation.mission_id) else {
        return;
    };
    if !mission.delegated_by_chief {
        return;
    }

    let profiles: HashMap<String, String> = store
        .list_assistant_profiles()
        .unwrap_or_default()
        .into_iter()
        .map(|p| (p.assistant_id, p.display_name))
        .collect();
    let display_name_for = |assistant_id: &str| -> String {
        profiles
            .get(assistant_id)
            .cloned()
            .filter(|name| !name.trim().is_empty())
            .unwrap_or_else(|| assistant_id.to_string())
    };

    let all_delegations: HashMap<String, DelegationRecord> = store
        .list_delegations()
        .unwrap_or_default()
        .into_iter()
        .map(|d| (d.mission_id.clone(), d))
        .collect();

    let (display_summary, prompt) = if let Some(workflow_id) = mission.workflow_id.as_deref() {
        let mut group: Vec<MissionRecord> = store
            .list_missions(true)
            .unwrap_or_default()
            .into_iter()
            .filter(|m| m.workflow_id.as_deref() == Some(workflow_id))
            .collect();
        group.sort_by(|a, b| a.created_at.cmp(&b.created_at));

        if group.len() > 1 {
            let still_active = group
                .iter()
                .any(|m| matches!(m.status, MissionStatus::Planned | MissionStatus::Running));
            // Wait until the full relay/race settles before waking Chief, unless a step failed.
            if status == DelegationStatus::Completed && still_active {
                return;
            }
            let completed_cnt = group
                .iter()
                .filter(|m| m.status == MissionStatus::Completed)
                .count();
            let display_summary = if status == DelegationStatus::Failed {
                format!(
                    "「协作异常」{} 执行失败（{}）",
                    display_name_for(&delegation.target_assistant_id),
                    mission.title
                )
            } else {
                format!(
                    "「协作交付」{}（{}/{} 已完成）",
                    mission.title,
                    completed_cnt,
                    group.len()
                )
            };

            let mut body = format!(
                "[Flint Super-Agent Workflow Delivery]\n\
                 Workflow ID: {workflow_id}\n\
                 Triggered by: {} ({}) — {}\n\
                 Progress: {completed_cnt}/{} completed\n\n\
                 ### Step Outcomes\n",
                mission.title,
                display_name_for(&delegation.target_assistant_id),
                status.as_str(),
                group.len()
            );
            for (idx, m) in group.iter().enumerate() {
                let owner = display_name_for(&m.lead_assistant_id);
                let step_report = all_delegations
                    .get(&m.id)
                    .and_then(|d| d.last_report.as_deref())
                    .map(|r| truncate_report(r.trim(), 700))
                    .unwrap_or_else(|| m.summary.clone());
                body.push_str(&format!(
                    "{}. **{}** (`{}`) — `{}`\n   - Summary: {}\n",
                    idx + 1,
                    m.title,
                    owner,
                    m.status.as_str(),
                    if step_report.trim().is_empty() {
                        "(no text report)"
                    } else {
                        step_report.as_str()
                    }
                ));
                if !m.artifacts.is_empty() {
                    let arts: Vec<String> = m
                        .artifacts
                        .iter()
                        .map(|a| {
                            a.path
                                .as_deref()
                                .or(a.url.as_deref())
                                .map(|loc| format!("{} ({loc})", a.title))
                                .unwrap_or_else(|| a.title.clone())
                        })
                        .collect();
                    body.push_str(&format!("   - Artifacts: {}\n", arts.join(", ")));
                }
            }
            body.push_str(
                "\nSynthesize the outcomes across steps concisely for the user: highlight key conclusions, artifacts/files, any differences or failures, and recommend the next action. Do not echo the bracketed header verbatim.",
            );
            (display_summary, body)
        } else {
            build_single_delegation_delivery(
                &mission,
                &delegation,
                &display_name_for(&delegation.target_assistant_id),
                status,
                report.as_deref(),
            )
        }
    } else {
        build_single_delegation_delivery(
            &mission,
            &delegation,
            &display_name_for(&delegation.target_assistant_id),
            status,
            report.as_deref(),
        )
    };

    let Some(chief_session_id) = resolve_latest_chief_session_id(&app).await else {
        return;
    };
    let turn_id = uuid::Uuid::new_v4().to_string();
    if let Err(error) = turns::submit_with_id(
        &app,
        turn_id,
        chief_session_id.clone(),
        prompt,
        turns::Mode::Queue,
        Vec::new(),
        Some(CHIEF_DELIVERY_ORIGIN),
        Some(json!({ "value": display_summary, "contexts": [], "pendingLargePastes": {} })),
    )
    .await
    {
        log::warn!(
            "Super-Agent failed to wake Chief session {} for delegation {}: {}",
            chief_session_id,
            delegation_id,
            error
        );
    }
}

fn build_single_delegation_delivery(
    mission: &MissionRecord,
    delegation: &DelegationRecord,
    assistant_name: &str,
    status: DelegationStatus,
    report: Option<&str>,
) -> (String, String) {
    let display_summary = match status {
        DelegationStatus::Completed => {
            format!("「交付回流」{assistant_name} 已完成：{}", mission.title)
        }
        _ => format!("「交付异常」{assistant_name} 执行失败：{}", mission.title),
    };
    let clean_report = report
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| delegation.last_report.as_deref().map(str::trim).filter(|s| !s.is_empty()))
        .map(|s| truncate_report(s, 1400))
        .unwrap_or_else(|| "(no text report recorded)".to_string());

    let mut prompt = format!(
        "[Flint Super-Agent Delegation Delivery]\n\
         Assistant: {assistant_name} ({})\n\
         Mission: {} (id={})\n\
         Status: {}\n",
        delegation.target_assistant_id,
        mission.title,
        mission.id,
        status.as_str(),
    );
    if let Some(dir) = mission
        .workspace_path
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
    {
        prompt.push_str(&format!("Workspace: {dir}\n"));
    }
    if !mission.artifacts.is_empty() {
        let arts: Vec<String> = mission
            .artifacts
            .iter()
            .map(|a| {
                a.path
                    .as_deref()
                    .or(a.url.as_deref())
                    .map(|loc| format!("{} ({loc})", a.title))
                    .unwrap_or_else(|| a.title.clone())
            })
            .collect();
        prompt.push_str(&format!("Artifacts: {}\n", arts.join(", ")));
    }
    prompt.push_str(&format!(
        "\nDelivery Report:\n{clean_report}\n\n\
         Brief the user concisely on this delivery: key conclusion, produced files/changes if any, and any follow-up risks or recommended next steps. Do not echo the bracketed header verbatim."
    ));
    (display_summary, prompt)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_view(id: &str, session_id: Option<&str>, started_at: &str) -> FlintBackgroundWorker {
        FlintBackgroundWorker {
            id: id.into(),
            item_id: None,
            title: format!("worker-{id}"),
            status: WorkerStatus::Starting,
            session_id: session_id.map(str::to_owned),
            workspace_id: Some("ws-1".into()),
            worktree_path: None,
            branch: None,
            engine: "acp:antigravity".into(),
            last_report: None,
            started_at: started_at.into(),
            updated_at: started_at.into(),
        }
    }

    #[tokio::test]
    async fn view_snapshot_reads_do_not_deadlock_while_worker_mutex_is_held() {
        let manager = BackgroundWorkerManager::default();
        let dlg_view = sample_view("dlg_1", Some("sess-dlg"), "2026-12-06T05:03:51Z");
        let wrk_view = sample_view("wrk_1", Some("sess-wrk"), "2026-12-06T05:03:50Z");

        let dlg_worker = Arc::new(Mutex::new(Worker {
            view: dlg_view.clone(),
            turn_id: None,
            stop_requested: false,
            approvals: HashSet::new(),
            worktree_claim: None,
        }));
        let wrk_worker = Arc::new(Mutex::new(Worker {
            view: wrk_view.clone(),
            turn_id: None,
            stop_requested: false,
            approvals: HashSet::new(),
            worktree_claim: None,
        }));

        {
            let mut map = manager.workers.lock().await;
            map.insert(dlg_view.id.clone(), Arc::clone(&dlg_worker));
            map.insert(wrk_view.id.clone(), Arc::clone(&wrk_worker));
        }
        manager.sync_view(&dlg_view);
        manager.sync_view(&wrk_view);

        // Simulate `launch_delegation` and `launch` holding per-worker locks
        // across `turns::submit` -> `start_acp_dialog_turn`.
        let _held_dlg = dlg_worker.lock().await;
        let _held_wrk = wrk_worker.lock().await;

        assert!(!manager.is_background_worker_session("sess-dlg"));
        assert!(manager.is_background_worker_session("sess-wrk"));
        assert!(!manager.is_background_worker_session("sess-user"));
        assert!(!manager.is_background_worker_session("   "));

        let listed = manager.list_views();
        let ids: Vec<_> = listed.iter().map(|v| v.id.as_str()).collect();
        assert_eq!(ids, vec!["wrk_1", "dlg_1"]);
    }

    struct TempDirGuard(std::path::PathBuf);

    impl TempDirGuard {
        fn new(prefix: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).expect("create temp test dir");
            Self(dir)
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[tokio::test]
    async fn resolve_worker_workspace_auto_registers_local_dir_without_opening_sidebar() {
        let temp = TempDirGuard::new("flint-worker-ws-auto");
        let user_root = temp.0.join("user-root");
        let opened_dir = temp.0.join("opened-project");
        let unregistered_dir = temp.0.join("unregistered-repo");
        std::fs::create_dir_all(&user_root).unwrap();
        std::fs::create_dir_all(&opened_dir).unwrap();
        std::fs::create_dir_all(&unregistered_dir).unwrap();

        let service = WorkspaceService::new_isolated_for_tests(user_root).await;
        let opened = service
            .open_workspace(opened_dir)
            .await
            .expect("open existing project");

        let unregistered_str = unregistered_dir.to_string_lossy().into_owned();
        let resolved = resolve_worker_workspace(&service, &unregistered_str)
            .await
            .expect("unregistered local dir should auto-register")
            .expect("resolved workspace info");
        assert_eq!(resolved.workspace_kind, WorkspaceKind::Normal);
        assert_ne!(resolved.id, opened.id);
        assert_eq!(
            resolved.root_path,
            dunce::canonicalize(&unregistered_dir).unwrap()
        );

        // Sidebar opened list, recent list, and current workspace must remain untouched.
        let opened_ids: Vec<String> = service
            .get_opened_workspaces()
            .await
            .into_iter()
            .map(|w| w.id)
            .collect();
        assert_eq!(opened_ids, vec![opened.id.clone()]);
        assert_eq!(
            service.get_current_workspace().await.map(|w| w.id),
            Some(opened.id.clone())
        );
        assert!(service
            .get_recent_workspaces()
            .await
            .into_iter()
            .all(|w| w.id != resolved.id));

        // Second dispatch hits the already-registered stable record.
        let resolved_again = resolve_worker_workspace(&service, &unregistered_str)
            .await
            .expect("second lookup should succeed")
            .expect("same workspace record");
        assert_eq!(resolved_again.id, resolved.id);
    }

    #[tokio::test]
    async fn resolve_worker_workspace_rejects_invalid_relative_missing_and_file_paths() {
        let temp = TempDirGuard::new("flint-worker-ws-invalid");
        let user_root = temp.0.join("user-root");
        let file_path = temp.0.join("not-a-dir.txt");
        let missing_path = temp.0.join("does-not-exist");
        let parent_traversal = temp.0.join("..").join("escaped");
        std::fs::create_dir_all(&user_root).unwrap();
        std::fs::write(&file_path, b"hello").unwrap();

        let service = WorkspaceService::new_isolated_for_tests(user_root).await;

        assert!(resolve_worker_workspace(&service, "").await.unwrap().is_none());
        assert!(resolve_worker_workspace(&service, "   ").await.unwrap().is_none());
        assert!(resolve_worker_workspace(&service, "relative/path")
            .await
            .unwrap()
            .is_none());
        assert!(
            resolve_worker_workspace(&service, &parent_traversal.to_string_lossy())
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            resolve_worker_workspace(&service, &missing_path.to_string_lossy())
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            resolve_worker_workspace(&service, &file_path.to_string_lossy())
                .await
                .unwrap()
                .is_none()
        );
    }

    #[tokio::test]
    async fn ensure_worktree_workspace_id_registers_when_missing() {
        let temp = TempDirGuard::new("flint-worker-wt-fallback");
        let user_root = temp.0.join("user-root");
        let worktree_dir = temp.0.join("managed-worktree");
        std::fs::create_dir_all(&user_root).unwrap();
        std::fs::create_dir_all(&worktree_dir).unwrap();

        let service = WorkspaceService::new_isolated_for_tests(user_root).await;
        let id = ensure_worktree_workspace_id(&service, None, &worktree_dir.to_string_lossy())
            .await
            .expect("should silently register local worktree dir");
        assert!(!id.is_empty());
        assert!(service.get_opened_workspaces().await.is_empty());
        assert_eq!(
            ensure_worktree_workspace_id(
                &service,
                Some("existing-id".into()),
                &worktree_dir.to_string_lossy(),
            )
            .await
            .unwrap(),
            "existing-id"
        );
    }
}
