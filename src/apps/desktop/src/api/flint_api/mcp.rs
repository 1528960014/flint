//! Local Flint Orchestration MCP Server host inside Desktop.
//!
//! Exposes one loopback HTTP MCP server (`127.0.0.1`, Bearer-authenticated)
//! backed by the shared Flint Items store, Background Worker supervisor, and
//! Memory 2.0 engine (`memory_search`, `memory_remember`, `memory_forget`).

use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use axum::{
    extract::State as AxumState,
    http::{HeaderMap, StatusCode},
    routing::post,
    Router,
};
use openbitfun_core::flint_items::{
    CloseItem, CreateItem, FlintItem, ItemEvent, ItemKey as StoreItemKey, ItemStatus, ItemStore,
    UpdateItem,
};
use openbitfun_core::flint_mcp_orchestration::{
    authenticate_loopback_token, build_injection, generate_session_token,
    loopback_server_for_workspace, register_loopback_base, AcpHarness, AcpInjection,
    BackgroundJobBackend, BoardPostRequest, BoardPostResponse, FingerprintBrowserBackend,
    FlintMcpTransport,
    FlintOrchestrationTools, InjectionRequest, ItemAddRequest, ItemCloseRequest,
    ItemCommentRequest, ItemDetailView, ItemEventView, ItemKey, ItemListFilter, ItemSetRequest,
    ItemSummary, ItemView, McpServer, McpToolError, Memory2McpBackend, NewChatRequest,
    NewChatResponse, OrchestrationBackend, StreamableHttpFraming, SuperAgentMcpBackend,
    WorkerListFilter, WorkerReadRequest, WorkerReadResponse, WorkerSendRequest, WorkerStartRequest,
    WorkerStopRequest, WorkerView,
};
use openbitfun_core::flint_orchestration::FlintBackgroundWorker;
use openbitfun_core::flint_super_agent::SuperAgentStore;
use openbitfun_core_types::WorkspaceKind;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use crate::api::AppState;

use super::{canonical_workspace_root, jobs, workers};

/// Canonical root of the workspace that owns `raw`.
///
/// For project-scoped MCP servers (`is_assistant_workspace == false`), `raw`
/// must either equal `bound_root` or resolve to a registered local workspace
/// owned by the same `project_workspace_id` (e.g., a managed worktree of that
/// project).
///
/// For assistant-scoped MCP servers (`is_assistant_workspace == true`), the
/// bound root is the assistant's persona/memory home rather than a code repo,
/// so targeting any valid local directory is permitted; unregistered local
/// directories are silently registered without polluting the desktop sidebar,
/// recent list, or active workspace selection. Remote workspaces, relative
/// paths, `..` traversal, missing paths, and files remain rejected.
async fn scoped_workspace_root_with_service(
    workspace_service: &openbitfun_core::service::workspace::WorkspaceService,
    bound_root: &Path,
    project_workspace_id: Option<&str>,
    is_assistant_workspace: bool,
    raw: &str,
) -> Result<PathBuf, McpToolError> {
    let requested = canonical_workspace_root(Path::new(raw))
        .filter(|path| path.is_dir())
        .ok_or_else(|| {
            McpToolError::forbidden(format!("workspace {raw} is not an accessible local path"))
        })?;
    if requested == bound_root {
        return Ok(requested);
    }
    let existing = workspace_service
        .resolve_legacy_workspace_reference(None, raw, None, None)
        .await
        .map_err(|error| McpToolError::forbidden(error.to_string()))?;
    if let Some(info) = existing {
        if info.workspace_kind == WorkspaceKind::Remote {
            return Err(McpToolError::forbidden(
                "Flint orchestration is unsupported for remote workspaces",
            ));
        }
        if is_assistant_workspace {
            return Ok(info.root_path);
        }
        let owner = info
            .project_workspace_id()
            .map_err(McpToolError::forbidden)?;
        if project_workspace_id != Some(owner) {
            return Err(McpToolError::forbidden(format!(
                "workspace {raw} is outside this MCP server's workspace"
            )));
        }
        return Ok(info.root_path);
    }
    if is_assistant_workspace {
        let registered = workspace_service
            .register_local_workspace_record(requested)
            .await
            .map_err(|error| McpToolError::forbidden(error.to_string()))?;
        return Ok(registered.root_path);
    }
    Err(McpToolError::forbidden(format!(
        "workspace {raw} is not a registered local workspace"
    )))
}

async fn scoped_workspace_root(
    app: &AppHandle,
    bound_root: &Path,
    project_workspace_id: Option<&str>,
    is_assistant_workspace: bool,
    raw: &str,
) -> Result<PathBuf, McpToolError> {
    let state = app.state::<AppState>();
    scoped_workspace_root_with_service(
        &state.workspace_service,
        bound_root,
        project_workspace_id,
        is_assistant_workspace,
        raw,
    )
    .await
}

async fn worker_in_scope(
    app: &AppHandle,
    bound_root: &Path,
    project_workspace_id: Option<&str>,
    assistant_owner_ids: &[String],
    owned_worker_ids: &Arc<Mutex<HashSet<String>>>,
    worker: &FlintBackgroundWorker,
) -> bool {
    if owned_worker_ids
        .lock()
        .ok()
        .is_some_and(|ids| ids.contains(&worker.id))
    {
        return true;
    }
    if worker.id.starts_with("wrk_") && !assistant_owner_ids.is_empty() {
        let worker_id = worker.id.clone();
        let owner_ids = assistant_owner_ids.to_vec();
        let owned = tokio::task::spawn_blocking(move || {
            SuperAgentStore::product()
                .ok()
                .and_then(|store| store.get_worker(&worker_id).ok().flatten())
                .is_some_and(|record| owner_ids.iter().any(|id| id == &record.lead_assistant_id))
        })
        .await
        .unwrap_or(false);
        if owned {
            return true;
        }
    }
    let Some(path) = worker
        .worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty())
    else {
        return false;
    };
    scoped_workspace_root(app, bound_root, project_workspace_id, false, path)
        .await
        .is_ok()
}

async fn scoped_worker(
    app: &AppHandle,
    bound_root: &Path,
    project_workspace_id: Option<&str>,
    assistant_owner_ids: &[String],
    owned_worker_ids: &Arc<Mutex<HashSet<String>>>,
    worker_id: &str,
) -> Result<FlintBackgroundWorker, McpToolError> {
    let worker = workers::flint_worker_list(app.clone())
        .await
        .into_iter()
        .find(|worker| worker.id == worker_id)
        .ok_or_else(|| McpToolError::not_found(format!("Worker not found: {worker_id}")))?;
    if !worker_in_scope(
        app,
        bound_root,
        project_workspace_id,
        assistant_owner_ids,
        owned_worker_ids,
        &worker,
    )
    .await
    {
        return Err(McpToolError::forbidden(format!(
            "Worker {worker_id} belongs to another workspace"
        )));
    }
    Ok(worker)
}

struct DesktopOrchestrationBackend {
    app: AppHandle,
    workspace_root: PathBuf,
    project_workspace_id: Option<String>,
    is_assistant_workspace: bool,
    assistant_owner_ids: Vec<String>,
    owned_worker_ids: Arc<Mutex<HashSet<String>>>,
    board_locks: Mutex<HashMap<String, String>>,
}

impl DesktopOrchestrationBackend {
    fn new(
        app: AppHandle,
        workspace_root: PathBuf,
        project_workspace_id: Option<String>,
        is_assistant_workspace: bool,
        assistant_owner_ids: Vec<String>,
    ) -> Self {
        Self {
            app,
            workspace_root,
            project_workspace_id,
            is_assistant_workspace,
            assistant_owner_ids,
            owned_worker_ids: Arc::new(Mutex::new(HashSet::new())),
            board_locks: Mutex::new(HashMap::new()),
        }
    }

    fn store(&self) -> Result<ItemStore, McpToolError> {
        Ok(ItemStore::product()
            .map_err(|error| McpToolError::internal(error.to_string()))?
            .for_workspace(self.workspace_root.clone()))
    }
}

fn map_item_key(key: ItemKey) -> StoreItemKey {
    match key {
        ItemKey::Id(id) => StoreItemKey::Id(id),
        ItemKey::Number(number) => StoreItemKey::Number(number),
    }
}

fn map_item_view(item: FlintItem) -> ItemView {
    ItemView {
        id: item.id,
        number: item.number,
        version: item.version,
        title: item.title,
        description: item.description,
        done_means: item.done_means,
        status: item.status.to_string(),
        waiting_note: item.waiting_note,
        workspace_path: item.workspace_path,
        session_id: item.session_id,
        last_event_id: item.last_event_id,
        updated_at: item.updated_at,
    }
}

fn map_item_summary(item: FlintItem) -> ItemSummary {
    ItemSummary {
        id: item.id,
        number: item.number,
        version: item.version,
        title: item.title,
        status: item.status.to_string(),
        updated_at: item.updated_at,
    }
}

fn map_item_event(event: ItemEvent) -> ItemEventView {
    ItemEventView {
        id: event.id,
        seq: event.seq,
        kind: event.kind,
        author: event.author,
        body: event.body,
        metadata: event.metadata,
        created_at: event.created_at,
    }
}

fn map_store_error(error: anyhow::Error, expected_version: Option<i64>) -> McpToolError {
    let text = error.to_string();
    if text.contains("version_conflict") {
        let expected = expected_version.unwrap_or(0);
        return McpToolError::version_conflict(expected, expected.saturating_add(1));
    }
    if text.contains("Item not found") {
        return McpToolError::not_found(text);
    }
    McpToolError::internal(text)
}

fn map_worker_view(
    worker: openbitfun_core::flint_orchestration::FlintBackgroundWorker,
) -> WorkerView {
    WorkerView {
        id: worker.id,
        title: worker.title,
        status: worker.status,
        item_id: worker.item_id,
        engine: worker.engine,
        model: None,
        worktree_path: worker.worktree_path,
        branch: worker.branch,
        session_id: worker.session_id,
        last_report: worker.last_report,
        started_at: worker.started_at,
        updated_at: worker.updated_at,
        cargo_exclusive: false,
    }
}

fn block_on_tauri<F, T>(future: F) -> Result<T, McpToolError>
where
    F: std::future::Future<Output = T> + Send + 'static,
    T: Send + 'static,
{
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        Ok(tokio::task::block_in_place(|| handle.block_on(future)))
    } else {
        Ok(tauri::async_runtime::block_on(future))
    }
}

impl OrchestrationBackend for DesktopOrchestrationBackend {
    fn worker_start(&self, request: WorkerStartRequest) -> Result<WorkerView, McpToolError> {
        let app = self.app.clone();
        let bound_root = self.workspace_root.clone();
        let project_workspace_id = self.project_workspace_id.clone();
        let is_assistant_workspace = self.is_assistant_workspace;
        let owned_worker_ids = Arc::clone(&self.owned_worker_ids);
        let requested_root = request.worktree_path.or(request.workspace_root);
        let prompt = (!request.prompt.trim().is_empty()).then_some(request.prompt.clone());
        let title = if request.title.trim().is_empty() {
            request.prompt
        } else {
            request.title
        };
        let item_id = request.item_id;
        let branch = request.branch.or(request.base_ref);
        let engine = request.engine;
        let isolate = request.isolate;
        let worker = block_on_tauri(async move {
            let root = match requested_root.as_deref() {
                Some(raw) => {
                    scoped_workspace_root(
                        &app,
                        &bound_root,
                        project_workspace_id.as_deref(),
                        is_assistant_workspace,
                        raw,
                    )
                    .await?
                }
                None => bound_root,
            };
            let dispatch_request: workers::Dispatch = serde_json::from_value(serde_json::json!({
                "title": title,
                "prompt": prompt,
                "itemId": item_id,
                "worktreePath": root.to_string_lossy(),
                "branch": branch,
                "engine": engine,
                "isolate": isolate,
            }))
            .map_err(|error| McpToolError::invalid_params(error.to_string()))?;
            workers::flint_worker_dispatch(app, dispatch_request)
                .await
                .map_err(McpToolError::internal)
        })??;
        if let Ok(mut owned) = owned_worker_ids.lock() {
            owned.insert(worker.id.clone());
        }
        Ok(map_worker_view(worker))
    }

    fn worker_send(&self, request: WorkerSendRequest) -> Result<WorkerView, McpToolError> {
        let app = self.app.clone();
        let worker_id = request.worker_id.clone();
        let steer_request: workers::Steer = serde_json::from_value(serde_json::json!({
            "workerId": request.worker_id,
            "content": request.content,
        }))
        .map_err(|error| McpToolError::invalid_params(error.to_string()))?;
        let bound_root = self.workspace_root.clone();
        let project_workspace_id = self.project_workspace_id.clone();
        let assistant_owner_ids = self.assistant_owner_ids.clone();
        let owned_worker_ids = Arc::clone(&self.owned_worker_ids);
        let worker = block_on_tauri(async move {
            scoped_worker(
                &app,
                &bound_root,
                project_workspace_id.as_deref(),
                &assistant_owner_ids,
                &owned_worker_ids,
                &worker_id,
            )
            .await?;
            let accepted = workers::flint_worker_steer(app.clone(), steer_request)
                .await
                .map_err(McpToolError::internal)?;
            if !accepted {
                return Err(McpToolError::not_found(format!(
                    "Worker not found or not running: {worker_id}"
                )));
            }
            scoped_worker(
                &app,
                &bound_root,
                project_workspace_id.as_deref(),
                &assistant_owner_ids,
                &owned_worker_ids,
                &worker_id,
            )
            .await
        })??;
        Ok(map_worker_view(worker))
    }

    fn worker_list(&self, filter: WorkerListFilter) -> Result<Vec<WorkerView>, McpToolError> {
        let app = self.app.clone();
        let bound_root = self.workspace_root.clone();
        let project_workspace_id = self.project_workspace_id.clone();
        let assistant_owner_ids = self.assistant_owner_ids.clone();
        let owned_worker_ids = Arc::clone(&self.owned_worker_ids);
        let workers = block_on_tauri(async move {
            let mut scoped = Vec::new();
            for worker in workers::flint_worker_list(app.clone()).await {
                if !filter.all && worker.status.is_terminal() {
                    continue;
                }
                if let Some(status) = filter.status.as_deref() {
                    if worker.status.as_str() != status {
                        continue;
                    }
                }
                if let Some(item_id) = filter.item_id.as_deref() {
                    if worker.item_id.as_deref() != Some(item_id) {
                        continue;
                    }
                }
                if worker_in_scope(
                    &app,
                    &bound_root,
                    project_workspace_id.as_deref(),
                    &assistant_owner_ids,
                    &owned_worker_ids,
                    &worker,
                )
                .await
                {
                    scoped.push(worker);
                }
            }
            scoped
        })?;
        Ok(workers.into_iter().map(map_worker_view).collect())
    }

    fn worker_read(&self, request: WorkerReadRequest) -> Result<WorkerReadResponse, McpToolError> {
        let app = self.app.clone();
        let worker_id = request.worker_id.clone();
        let bound_root = self.workspace_root.clone();
        let project_workspace_id = self.project_workspace_id.clone();
        let assistant_owner_ids = self.assistant_owner_ids.clone();
        let owned_worker_ids = Arc::clone(&self.owned_worker_ids);
        let worker = block_on_tauri(async move {
            scoped_worker(
                &app,
                &bound_root,
                project_workspace_id.as_deref(),
                &assistant_owner_ids,
                &owned_worker_ids,
                &worker_id,
            )
            .await
        })??;
        let transcript = worker.last_report.clone().unwrap_or_default();
        Ok(WorkerReadResponse {
            worker: map_worker_view(worker),
            transcript,
            transcript_truncated: false,
        })
    }

    fn worker_stop(&self, request: WorkerStopRequest) -> Result<WorkerView, McpToolError> {
        let app = self.app.clone();
        let worker_id = request.worker_id.clone();
        let target: workers::Target = serde_json::from_value(serde_json::json!({
            "workerId": request.worker_id,
        }))
        .map_err(|error| McpToolError::invalid_params(error.to_string()))?;
        let bound_root = self.workspace_root.clone();
        let project_workspace_id = self.project_workspace_id.clone();
        let assistant_owner_ids = self.assistant_owner_ids.clone();
        let owned_worker_ids = Arc::clone(&self.owned_worker_ids);
        let worker = block_on_tauri(async move {
            scoped_worker(
                &app,
                &bound_root,
                project_workspace_id.as_deref(),
                &assistant_owner_ids,
                &owned_worker_ids,
                &worker_id,
            )
            .await?;
            let stopped = workers::flint_worker_stop(app.clone(), target)
                .await
                .map_err(McpToolError::internal)?;
            if !stopped {
                return Err(McpToolError::not_found(format!(
                    "Worker not found or already terminal: {worker_id}"
                )));
            }
            scoped_worker(
                &app,
                &bound_root,
                project_workspace_id.as_deref(),
                &assistant_owner_ids,
                &owned_worker_ids,
                &worker_id,
            )
            .await
        })??;
        Ok(map_worker_view(worker))
    }

    fn item_add(&self, request: ItemAddRequest) -> Result<ItemView, McpToolError> {
        let store = self.store()?;
        let detail = store
            .create(
                CreateItem {
                    title: request.title,
                    description: request.description,
                    done_means: request.done_means,
                    workspace_path: request.workspace_path,
                    session_id: request.session_id,
                    ..Default::default()
                },
                "agent",
            )
            .map_err(|error| map_store_error(error, None))?;
        Ok(map_item_view(detail.item))
    }

    fn item_show(&self, key: ItemKey) -> Result<ItemDetailView, McpToolError> {
        let store = self.store()?;
        let detail = store
            .get(&map_item_key(key))
            .map_err(|error| map_store_error(error, None))?;
        Ok(ItemDetailView {
            item: map_item_view(detail.item),
            events: detail.events.into_iter().map(map_item_event).collect(),
        })
    }

    fn item_list(&self, filter: ItemListFilter) -> Result<Vec<ItemSummary>, McpToolError> {
        let store = self.store()?;
        let items = store
            .list(filter.all)
            .map_err(|error| map_store_error(error, None))?;
        let mut summaries: Vec<ItemSummary> = items
            .into_iter()
            .filter(|item| {
                filter
                    .status
                    .as_deref()
                    .map_or(true, |status| item.status.to_string() == status)
            })
            .map(map_item_summary)
            .collect();
        if let Some(limit) = filter.limit {
            summaries.truncate(limit as usize);
        }
        Ok(summaries)
    }

    fn item_comment(&self, request: ItemCommentRequest) -> Result<ItemEventView, McpToolError> {
        let store = self.store()?;
        let key = map_item_key(request.key.resolve()?);
        let author = request.author.as_deref().unwrap_or("agent");
        let event = store
            .comment(
                &key,
                author,
                &request.text,
                None,
                request.request_id.as_deref(),
                &[],
            )
            .map_err(|error| map_store_error(error, None))?;
        Ok(map_item_event(event))
    }

    fn item_set(&self, request: ItemSetRequest) -> Result<ItemView, McpToolError> {
        let store = self.store()?;
        let key = map_item_key(request.key.resolve()?);
        let status = request
            .status
            .as_deref()
            .map(|value| {
                value
                    .parse::<ItemStatus>()
                    .map_err(|error| McpToolError::invalid_params(error.to_string()))
            })
            .transpose()?;
        let expected = request.expected_version;
        let detail = store
            .update(
                &key,
                UpdateItem {
                    expected_version: Some(expected),
                    title: request.title,
                    description: request.description,
                    done_means: request.done_means,
                    status,
                    waiting_note: request.waiting_note,
                    comment: request.comment,
                    ..Default::default()
                },
                "agent",
            )
            .map_err(|error| map_store_error(error, Some(expected)))?;
        Ok(map_item_view(detail.item))
    }

    fn item_done(&self, request: ItemCloseRequest) -> Result<ItemView, McpToolError> {
        let store = self.store()?;
        let key = map_item_key(request.key.resolve()?);
        let expected = request.expected_version;
        let detail = store
            .close(
                &key,
                CloseItem {
                    status: ItemStatus::Done,
                    expected_version: Some(expected),
                    reason: request.reason,
                },
                "agent",
            )
            .map_err(|error| map_store_error(error, Some(expected)))?;
        Ok(map_item_view(detail.item))
    }

    fn item_cancel(&self, request: ItemCloseRequest) -> Result<ItemView, McpToolError> {
        let store = self.store()?;
        let key = map_item_key(request.key.resolve()?);
        let expected = request.expected_version;
        let detail = store
            .close(
                &key,
                CloseItem {
                    status: ItemStatus::Cancelled,
                    expected_version: Some(expected),
                    reason: request.reason,
                },
                "agent",
            )
            .map_err(|error| map_store_error(error, Some(expected)))?;
        Ok(map_item_view(detail.item))
    }

    fn new_chat(&self, request: NewChatRequest) -> Result<NewChatResponse, McpToolError> {
        let app = self.app.clone();
        let runtime = super::runtime(&app);
        let title = request
            .title
            .unwrap_or_else(|| "Flint Handoff Chat".to_string());
        let agent_type = request.agent_id.unwrap_or_else(|| "Standard".to_string());
        let bound_root = self.workspace_root.clone();
        let project_workspace_id = self.project_workspace_id.clone();
        let is_assistant_workspace = self.is_assistant_workspace;
        let requested_root = request.workspace_root;
        let workspace_path = match requested_root.as_deref().map(str::trim) {
            Some(raw) if !raw.is_empty() => {
                let resolve_app = app.clone();
                let resolve_root = bound_root.clone();
                let resolve_project = project_workspace_id.clone();
                let raw = raw.to_string();
                block_on_tauri(async move {
                    scoped_workspace_root(
                        &resolve_app,
                        &resolve_root,
                        resolve_project.as_deref(),
                        is_assistant_workspace,
                        &raw,
                    )
                    .await
                })??
                .to_string_lossy()
                .into_owned()
            }
            _ => bound_root.to_string_lossy().into_owned(),
        };
        let created = block_on_tauri(async move {
            runtime
                .create_session(openbitfun_runtime_ports::AgentSessionCreateRequest {
                    session_name: title,
                    agent_type,
                    agent_route_key: None,
                    workspace_path: Some(workspace_path),
                    project_workspace_path: None,
                    execution_target: None,
                    workspace_id: None,
                    remote_connection_id: None,
                    remote_ssh_host: None,
                    model_id: None,
                    metadata: Default::default(),
                })
                .await
        })?
        .map_err(|error| McpToolError::internal(error.into_message()))?;
        Ok(NewChatResponse {
            session_id: created.session_id,
            handoff_path: None,
            summary: request.handoff,
        })
    }

    fn board_post(&self, request: BoardPostRequest) -> Result<BoardPostResponse, McpToolError> {
        let mut lock_acquired = false;
        if let Some(lock) = request.lock {
            let mut locks = self
                .board_locks
                .lock()
                .map_err(|_| McpToolError::internal("board lock poisoned"))?;
            if let Some(existing) = locks.get(&lock.resource) {
                if existing != &lock.owner {
                    return Err(McpToolError::forbidden(format!(
                        "resource {} is locked by {}",
                        lock.resource, existing
                    )));
                }
            }
            locks.insert(lock.resource, lock.owner);
            lock_acquired = true;
        }
        Ok(BoardPostResponse {
            post_id: format!("post_{}", uuid::Uuid::new_v4().simple()),
            board_id: request.board_id,
            element: request.element,
            round: request.round,
            target_element: request.target_element,
            lock_acquired,
        })
    }
}

/// Managed desktop state for the local loopback Flint Orchestration MCP server.
///
/// One listener serves every workspace. The bearer token recovers the
/// canonical workspace root it was minted for, and each workspace gets its own
/// lazily built [`McpServer`] whose backend is bound to that root.
pub struct FlintMcpServerState {
    secret: [u8; 32],
    started: AtomicBool,
    endpoint: Mutex<Option<String>>,
    servers: Mutex<HashMap<String, Arc<McpServer>>>,
}

impl FlintMcpServerState {
    pub fn new() -> Self {
        let mut secret = [0u8; 32];
        secret[..16].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
        secret[16..].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
        Self {
            secret,
            started: AtomicBool::new(false),
            endpoint: Mutex::new(None),
            servers: Mutex::new(HashMap::new()),
        }
    }

    pub fn endpoint(&self) -> Option<String> {
        self.endpoint.lock().ok().and_then(|guard| guard.clone())
    }

    async fn workspace_server(&self, app: &AppHandle, workspace: String) -> Arc<McpServer> {
        if let Some(server) = self
            .servers
            .lock()
            .ok()
            .and_then(|servers| servers.get(&workspace).cloned())
        {
            return server;
        }
        let workspace_info = app
            .state::<AppState>()
            .workspace_service
            .resolve_legacy_workspace_reference(None, &workspace, None, None)
            .await
            .ok()
            .flatten();
        let project_workspace_id = workspace_info
            .as_ref()
            .and_then(|info| info.project_workspace_id().ok().map(str::to_owned));
        let is_assistant_workspace = workspace_info.as_ref().is_some_and(|info| {
            info.workspace_kind == openbitfun_core::service::workspace::WorkspaceKind::Assistant
        })
            || openbitfun_core::infrastructure::try_get_path_manager_arc()
                .map(|pm| pm.is_local_assistant_workspace_path(&workspace))
                .unwrap_or(false);
        let assistant_id = workspace_info
            .as_ref()
            .and_then(|info| info.assistant_id.clone());
        let mut assistant_owner_ids = Vec::new();
        if is_assistant_workspace {
            if let Some(id) = assistant_id
                .as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty())
            {
                assistant_owner_ids.push(id.to_owned());
            }
            if let Some(ws_id) = workspace_info
                .as_ref()
                .map(|info| info.id.trim())
                .filter(|id| !id.is_empty() && !assistant_owner_ids.iter().any(|seen| seen == id))
            {
                assistant_owner_ids.push(ws_id.to_owned());
            }
        }
        let workspace_root_path = workspace_info
            .as_ref()
            .map(|info| info.root_path.clone())
            .unwrap_or_else(|| PathBuf::from(&workspace));
        let bound_workspace_root = canonical_workspace_root(Path::new(&workspace))
            .unwrap_or_else(|| workspace_root_path.clone());
        let backend = DesktopOrchestrationBackend::new(
            app.clone(),
            bound_workspace_root,
            project_workspace_id,
            is_assistant_workspace,
            assistant_owner_ids,
        );
        let memory = Arc::new(Memory2McpBackend::from_workspace_context(
            Some(workspace_root_path),
            is_assistant_workspace,
            assistant_id,
            None,
        ));
        let coordinator_app = app.clone();
        let sessions_app = app.clone();
        let event_app = app.clone();
        let stop_app = app.clone();
        let super_agent = Arc::new(
            SuperAgentMcpBackend::from_host(Arc::new(move || {
                crate::api::flint_super_agent_api::product_coordinator(&coordinator_app)
            }))
            .with_assistant_workspace_resolver(Arc::new(
                crate::api::flint_super_agent_api::resolve_assistant_workspace,
            ))
            .with_assistant_session_lister(Arc::new(move |request| {
                let app = sessions_app.clone();
                block_on_tauri(async move {
                    crate::api::flint_super_agent_api::list_assistant_sessions_for_host(
                        &app, request,
                    )
                    .await
                })
                .map_err(|error| error.message)?
            }))
            .with_worker_stop_hook(Arc::new(move |worker_ids| {
                let app = stop_app.clone();
                tauri::async_runtime::spawn(async move {
                    for id in worker_ids {
                        if let Err(error) = super::workers::stop_worker_runtime(&app, &id).await {
                            log::warn!(
                                "Super-Agent MCP failed to stop cancelled worker runtime {id}: {error}"
                            );
                        }
                    }
                });
            }))
            .with_state_changed_hook(Arc::new(move |event, payload| {
                let app = event_app.clone();
                tauri::async_runtime::spawn(async move {
                    super::emit(&app, event, &payload).await;
                });
            })),
        );
        let background_jobs = Arc::new(DesktopBackgroundJobBackend {
            app: app.clone(),
            workspace_root: PathBuf::from(&workspace),
        });
        let fingerprint_browser = Arc::new(DesktopFingerprintBrowserBackend { app: app.clone() });
        let provider = Arc::new(
            FlintOrchestrationTools::new(backend)
                .with_memory(memory)
                .with_super_agent(super_agent)
                .with_background_jobs(background_jobs)
                .with_fingerprint_browser(fingerprint_browser)
                .with_default_workspace_root(workspace.clone()),
        );
        let server = Arc::new(
            McpServer::new(provider, generate_session_token())
                .with_workspace_root(workspace.clone()),
        );
        if let Ok(mut servers) = self.servers.lock() {
            servers.insert(workspace, Arc::clone(&server));
        }
        server
    }

    pub fn start(self: &Arc<Self>, app: AppHandle) {
        if self
            .started
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            log::debug!("Flint Orchestration MCP loopback server already started; skipping duplicate start");
            return;
        }
        let state = Arc::clone(self);
        let secret = self.secret;
        tauri::async_runtime::spawn(async move {
            let addr: SocketAddr = ([127, 0, 0, 1], 0).into();
            let listener = match tokio::net::TcpListener::bind(addr).await {
                Ok(listener) => listener,
                Err(error) => {
                    state.started.store(false, Ordering::SeqCst);
                    log::warn!("Flint Orchestration MCP loopback bind failed: {error}");
                    return;
                }
            };
            let bound = match listener.local_addr() {
                Ok(bound) => bound,
                Err(error) => {
                    state.started.store(false, Ordering::SeqCst);
                    log::warn!("Flint Orchestration MCP local_addr failed: {error}");
                    return;
                }
            };
            let url = format!("http://127.0.0.1:{}/mcp", bound.port());
            if let Ok(mut endpoint) = state.endpoint.lock() {
                *endpoint = Some(url.clone());
            }
            register_loopback_base(url.clone(), secret);
            log::info!("Flint Orchestration MCP loopback server listening on {url}");

            let router = Router::new()
                .route("/mcp", post(handle_mcp_http_post))
                .with_state(McpHttpState {
                    mcp: Arc::clone(&state),
                    app,
                });
            if let Err(error) = axum::serve(listener, router).await {
                log::warn!("Flint Orchestration MCP loopback server stopped: {error}");
            }
        });
    }
}

#[derive(Clone)]
struct McpHttpState {
    mcp: Arc<FlintMcpServerState>,
    app: AppHandle,
}

async fn handle_mcp_http_post(
    AxumState(http): AxumState<McpHttpState>,
    headers: HeaderMap,
    body: String,
) -> (
    StatusCode,
    [(axum::http::header::HeaderName, &'static str); 1],
    String,
) {
    let json_ct = [(axum::http::header::CONTENT_TYPE, "application/json")];
    let presented = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "));
    let Some(workspace) = presented.and_then(authenticate_loopback_token) else {
        return (
            StatusCode::UNAUTHORIZED,
            json_ct,
            "{\"error\":\"unauthorized\"}".to_string(),
        );
    };
    let server = http.mcp.workspace_server(&http.app, workspace).await;
    let response =
        tokio::task::spawn_blocking(move || StreamableHttpFraming::handle_request(&server, &body))
            .await
            .ok()
            .flatten();
    match response {
        Some(payload) => (StatusCode::OK, json_ct, payload),
        None => (StatusCode::ACCEPTED, json_ct, String::new()),
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlintMcpEmptyRequest {}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FlintMcpServerStatus {
    pub running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
    pub memory_tools_enabled: bool,
    pub super_agent_tools_enabled: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildMcpInjectionRequest {
    pub harness: AcpHarness,
    pub workspace_root: String,
    #[serde(default)]
    pub prefer_http: bool,
}

#[tauri::command]
pub async fn flint_mcp_server_status(
    mcp: State<'_, Arc<FlintMcpServerState>>,
    _request: FlintMcpEmptyRequest,
) -> Result<FlintMcpServerStatus, String> {
    let endpoint = mcp.endpoint();
    Ok(FlintMcpServerStatus {
        running: endpoint.is_some(),
        endpoint,
        memory_tools_enabled: true,
        super_agent_tools_enabled: true,
    })
}

#[tauri::command]
pub async fn flint_mcp_build_injection(
    mcp: State<'_, Arc<FlintMcpServerState>>,
    request: BuildMcpInjectionRequest,
) -> Result<AcpInjection, String> {
    if mcp.endpoint().is_none() {
        return Err("Flint Orchestration MCP server is not running".to_string());
    }
    let endpoint = loopback_server_for_workspace(&request.workspace_root)
        .ok_or_else(|| "workspace is not a local workspace".to_string())?;
    let mut injection = InjectionRequest::new(request.harness, request.workspace_root);
    injection.token = Some(endpoint.token);
    if request.prefer_http {
        injection.transport = Some(FlintMcpTransport::Http);
        injection.http_url = Some(endpoint.url);
    }
    build_injection(injection).map_err(|error| error.to_string())
}

struct DesktopBackgroundJobBackend {
    app: AppHandle,
    workspace_root: PathBuf,
}

impl BackgroundJobBackend for DesktopBackgroundJobBackend {
    fn job_start(&self, arguments: serde_json::Value) -> Result<serde_json::Value, McpToolError> {
        let mut request: jobs::StartJobRequest = serde_json::from_value(arguments)
            .map_err(|error| McpToolError::invalid_params(error.to_string()))?;
        if request.workspace_path.trim().is_empty() {
            request.workspace_path = self.workspace_root.to_string_lossy().to_string();
        }
        let app = self.app.clone();
        let view = block_on_tauri(async move {
            jobs::start_job(app, request)
                .await
                .map_err(McpToolError::internal)
        })??;
        serde_json::to_value(&view).map_err(|error| McpToolError::internal(error.to_string()))
    }

    fn job_status(&self, arguments: serde_json::Value) -> Result<serde_json::Value, McpToolError> {
        let request: jobs::ReadJobRequest = serde_json::from_value(arguments)
            .map_err(|error| McpToolError::invalid_params(error.to_string()))?;
        let app = self.app.clone();
        let detail = block_on_tauri(async move {
            jobs::read_job(&app, request)
                .await
                .map_err(McpToolError::not_found)
        })??;
        serde_json::to_value(&detail).map_err(|error| McpToolError::internal(error.to_string()))
    }

    fn job_list(&self, arguments: serde_json::Value) -> Result<serde_json::Value, McpToolError> {
        let mut request: jobs::ListJobsRequest = serde_json::from_value(arguments)
            .map_err(|error| McpToolError::invalid_params(error.to_string()))?;
        if request.session_id.is_none() && request.workspace_path.is_none() {
            request.workspace_path = Some(self.workspace_root.to_string_lossy().to_string());
        }
        let app = self.app.clone();
        let list = block_on_tauri(async move { jobs::list_jobs(&app, request).await })?;
        serde_json::to_value(&list).map_err(|error| McpToolError::internal(error.to_string()))
    }

    fn job_cancel(&self, arguments: serde_json::Value) -> Result<serde_json::Value, McpToolError> {
        let request: jobs::JobTargetRequest = serde_json::from_value(arguments)
            .map_err(|error| McpToolError::invalid_params(error.to_string()))?;
        let app = self.app.clone();
        let view = block_on_tauri(async move {
            jobs::cancel_job(&app, &request.job_id)
                .await
                .map_err(McpToolError::not_found)
        })??;
        serde_json::to_value(&view).map_err(|error| McpToolError::internal(error.to_string()))
    }
}

struct DesktopFingerprintBrowserBackend {
    app: AppHandle,
}

impl FingerprintBrowserBackend for DesktopFingerprintBrowserBackend {
    fn fingerprint_browser_status(
        &self,
        _arguments: serde_json::Value,
    ) -> Result<serde_json::Value, McpToolError> {
        let app = self.app.clone();
        let status = block_on_tauri(async move {
            let state = app.state::<AppState>();
            crate::fingerprint_browser_runtime::get_status(&state.config_service)
                .await
                .map_err(McpToolError::internal)
        })??;
        serde_json::to_value(&status).map_err(|error| McpToolError::internal(error.to_string()))
    }

    fn fingerprint_browser_list_profiles(
        &self,
        _arguments: serde_json::Value,
    ) -> Result<serde_json::Value, McpToolError> {
        let app = self.app.clone();
        let status = block_on_tauri(async move {
            let state = app.state::<AppState>();
            crate::fingerprint_browser_runtime::get_status(&state.config_service)
                .await
                .map_err(McpToolError::internal)
        })??;
        serde_json::to_value(serde_json::json!({
            "defaultProfileId": status.default_profile_id,
            "installed": status.installed,
            "profiles": status.profiles,
            "runningInstances": status.running_instances,
        }))
        .map_err(|error| McpToolError::internal(error.to_string()))
    }

    fn fingerprint_browser_launch(
        &self,
        arguments: serde_json::Value,
    ) -> Result<serde_json::Value, McpToolError> {
        let req: crate::api::fingerprint_browser_api::FingerprintBrowserLaunchProfileRequest =
            serde_json::from_value(arguments)
                .map_err(|error| McpToolError::invalid_params(error.to_string()))?;
        let app = self.app.clone();
        let instance = block_on_tauri(async move {
            let state = app.state::<AppState>();
            crate::fingerprint_browser_runtime::launch_profile(
                &state.config_service,
                req.profile_id.as_deref(),
                req.mode,
                req.headed,
                req.url.as_deref(),
            )
            .await
            .map_err(McpToolError::internal)
        })??;
        serde_json::to_value(&instance).map_err(|error| McpToolError::internal(error.to_string()))
    }

    fn fingerprint_browser_stop(
        &self,
        arguments: serde_json::Value,
    ) -> Result<serde_json::Value, McpToolError> {
        let req: crate::api::fingerprint_browser_api::FingerprintBrowserStopProfileRequest =
            serde_json::from_value(arguments)
                .map_err(|error| McpToolError::invalid_params(error.to_string()))?;
        let stopped = crate::fingerprint_browser_runtime::global_fingerprint_browser_runtime()
            .stop_profile(&req.profile_id)
            .map_err(McpToolError::internal)?;
        Ok(serde_json::json!({
            "profileId": req.profile_id,
            "stopped": stopped,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use openbitfun_core::service::workspace::WorkspaceService;

    struct TempDirGuard(PathBuf);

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
    async fn assistant_workspace_auto_registers_unregistered_local_repo_without_sidebar_pollution()
    {
        let temp = TempDirGuard::new("flint-mcp-assistant-ws");
        let user_root = temp.0.join("user-root");
        let assistant_dir = temp.0.join("assistant-home");
        let opened_project = temp.0.join("opened-project");
        let external_repo = temp.0.join("flint-desktop-preview-build");
        std::fs::create_dir_all(&user_root).unwrap();
        std::fs::create_dir_all(&assistant_dir).unwrap();
        std::fs::create_dir_all(&opened_project).unwrap();
        std::fs::create_dir_all(&external_repo).unwrap();

        let service = WorkspaceService::new_isolated_for_tests(user_root).await;
        let opened = service
            .open_workspace(opened_project.clone())
            .await
            .expect("open project");
        let bound_root = canonical_workspace_root(&assistant_dir).unwrap();

        // Assistant targeting an unregistered external repo should succeed and
        // silently register it without polluting opened/recent/current state.
        let external_raw = external_repo.to_string_lossy().into_owned();
        let resolved = scoped_workspace_root_with_service(
            &service,
            &bound_root,
            None,
            true,
            &external_raw,
        )
        .await
        .expect("assistant should resolve unregistered local repo");
        assert_eq!(resolved, dunce::canonicalize(&external_repo).unwrap());

        let opened_ids: Vec<String> = service
            .get_opened_workspaces()
            .await
            .into_iter()
            .map(|ws| ws.id)
            .collect();
        assert_eq!(opened_ids, vec![opened.id.clone()]);
        assert_eq!(
            service.get_current_workspace().await.map(|ws| ws.id),
            Some(opened.id.clone())
        );

        // Assistant targeting an already-registered project should also succeed.
        let opened_raw = opened_project.to_string_lossy().into_owned();
        let resolved_opened = scoped_workspace_root_with_service(
            &service,
            &bound_root,
            None,
            true,
            &opened_raw,
        )
        .await
        .expect("assistant should resolve registered local project");
        assert_eq!(resolved_opened, dunce::canonicalize(&opened_project).unwrap());
    }

    #[tokio::test]
    async fn project_workspace_still_blocks_unregistered_and_foreign_workspaces() {
        let temp = TempDirGuard::new("flint-mcp-project-ws");
        let user_root = temp.0.join("user-root");
        let project_a = temp.0.join("project-a");
        let project_b = temp.0.join("project-b");
        let unregistered = temp.0.join("unregistered");
        std::fs::create_dir_all(&user_root).unwrap();
        std::fs::create_dir_all(&project_a).unwrap();
        std::fs::create_dir_all(&project_b).unwrap();
        std::fs::create_dir_all(&unregistered).unwrap();

        let service = WorkspaceService::new_isolated_for_tests(user_root).await;
        let ws_a = service.open_workspace(project_a.clone()).await.unwrap();
        let _ws_b = service.open_workspace(project_b.clone()).await.unwrap();
        let bound_root = canonical_workspace_root(&project_a).unwrap();

        // Bound root itself is always allowed.
        let same = scoped_workspace_root_with_service(
            &service,
            &bound_root,
            Some(&ws_a.id),
            false,
            &project_a.to_string_lossy(),
        )
        .await
        .expect("bound root should be allowed");
        assert_eq!(same, bound_root);

        // Unregistered directory is still rejected for project-scoped servers.
        let err_unregistered = scoped_workspace_root_with_service(
            &service,
            &bound_root,
            Some(&ws_a.id),
            false,
            &unregistered.to_string_lossy(),
        )
        .await
        .unwrap_err();
        assert!(
            err_unregistered
                .message
                .contains("is not a registered local workspace"),
            "unexpected error: {}",
            err_unregistered.message
        );

        // Foreign registered project is still rejected for project-scoped servers.
        let err_foreign = scoped_workspace_root_with_service(
            &service,
            &bound_root,
            Some(&ws_a.id),
            false,
            &project_b.to_string_lossy(),
        )
        .await
        .unwrap_err();
        assert!(
            err_foreign
                .message
                .contains("is outside this MCP server's workspace"),
            "unexpected error: {}",
            err_foreign.message
        );
    }

    #[tokio::test]
    async fn assistant_workspace_rejects_files_missing_and_traversal_paths() {
        let temp = TempDirGuard::new("flint-mcp-assistant-invalid");
        let user_root = temp.0.join("user-root");
        let assistant_dir = temp.0.join("assistant-home");
        let file_path = temp.0.join("not-a-dir.txt");
        let missing = temp.0.join("missing-dir");
        let traversal = temp.0.join("..").join("escaped");
        std::fs::create_dir_all(&user_root).unwrap();
        std::fs::create_dir_all(&assistant_dir).unwrap();
        std::fs::write(&file_path, b"hello").unwrap();

        let service = WorkspaceService::new_isolated_for_tests(user_root).await;
        let bound_root = canonical_workspace_root(&assistant_dir).unwrap();

        for invalid in [
            "relative/path".to_string(),
            file_path.to_string_lossy().into_owned(),
            missing.to_string_lossy().into_owned(),
            traversal.to_string_lossy().into_owned(),
        ] {
            let err = scoped_workspace_root_with_service(&service, &bound_root, None, true, &invalid)
                .await
                .unwrap_err();
            assert!(
                err.message.contains("is not an accessible local path"),
                "expected accessible local path error for {invalid}, got: {}",
                err.message
            );
        }
    }
}
