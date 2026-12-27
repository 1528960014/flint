//! Loopback HTTP MCP Orchestration Server (`flint-orchestration`) for `flint-daemon`.
//!
//! Zero-Tauri equivalent of `src/apps/desktop/src/api/flint_api/mcp.rs`:
//! - Binds a single loopback HTTP listener (`127.0.0.1:0`) serving `/mcp` over
//!   Streamable HTTP framing, Bearer-authenticated via HMAC-signed per-workspace
//!   tokens (`authenticate_loopback_token` / `register_loopback_base`).
//! - Lazily constructs per-workspace [`McpServer`] + [`FlintOrchestrationTools`]
//!   instances wired to `FlintNativeStore` (Items v3 SQLite ledger, Memory 2.0,
//!   Super-Agent L2 Chief coordinator, detached background jobs), `WorkspaceStore`,
//!   `SessionStore`, `ConfigStore`, `DaemonEventBus`, and optional `DaemonRouter`
//!   dispatch (for workers, sessions, and fingerprint browser).
//! - Exposes [`DaemonMcpOrchestrationServer::call_tool`] and
//!   [`DaemonMcpOrchestrationServer::build_in_process_orchestration_tools`] so
//!   `DaemonKernelManager` (built-in kernel) can also invoke all orchestration
//!   tools in-process via [`flint_harness::McpToolInvoker`].
//! - Registers real `flint_mcp_server_status` and `flint_mcp_build_injection`
//!   daemon JSON-RPC commands via [`register_mcp_orchestration_commands`].

use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::net::SocketAddr;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex, RwLock as StdRwLock, Weak};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use axum::extract::State as AxumState;
use axum::http::{header, HeaderMap, StatusCode};
use axum::routing::post;
use axum::Router;
use chrono::Utc;
use flint_harness::{McpToolDescriptor, McpToolInvoker};
use flint_items::{
    CloseItem, CreateItem, FlintItem, ItemEvent, ItemKey as StoreItemKey, ItemStatus, ItemStore,
    UpdateItem, ITEM_UPDATED,
};
use flint_memory2::mcp_tools::{
    normalize_tool_arguments, TOOL_MEMORY_REMEMBER, TOOL_MEMORY_SEARCH,
};
use flint_memory2::{MemoryRoots, VaultSecretStore};
use flint_super_agent::{
    AgentTier, AssistantSessionSummary, ChiefDeliveryTarget, DelegationActiveJobView,
    DelegationBgJobPatrolInput, DelegationPhase, DelegationRecord, DelegationStatus,
    DispatchMissionRequest, FreezeWorkflowDraftRequest, ListAssistantSessionsRequest,
    ListAssistantSessionsResponse, MissionVerifySpec, RedoMissionRequest, SendBackMissionRequest,
    SuperAgentStore, UpsertWorkflowDraftRequest, DEFAULT_BG_JOB_STALLED_SILENT_SECS,
    SUPER_AGENT_UPDATED_EVENT,
};
use openbitfun_core::flint_mcp_orchestration::{
    acp_injection::authenticate_loopback_caller, build_injection, generate_session_token,
    loopback_server_for_workspace, register_loopback_base,
    super_agent_bridge::with_delivery_source, AcpHarness, AcpInjection, BackgroundJobBackend,
    BoardPostRequest, BoardPostResponse, CollabHandoffRequest, CollabItemAction,
    CollabItemUpdateRequest, CollabPostRequest, CollabPublishArtifactRequest,
    CollabReadFeedRequest, CollabYieldToHumanRequest, FingerprintBrowserBackend, FlintMcpTransport,
    FlintOrchestrationTools, InjectionRequest, ItemAddRequest, ItemCloseRequest,
    ItemCommentRequest, ItemDetailView, ItemEventView, ItemKey, ItemListFilter, ItemSetRequest,
    ItemSummary, ItemView, McpServer, McpToolCallResult, McpToolDefinition, McpToolError,
    Memory2McpBackend, NewChatRequest, NewChatResponse, OrchestrationBackend,
    StreamableHttpFraming, SuperAgentMcpBackend, ToolProvider, WeixinBackend, WorkerListFilter,
    WorkerReadRequest, WorkerReadResponse, WorkerSendRequest, WorkerStartRequest,
    WorkerStopRequest, WorkerView, SERVER_NAME,
};
use openbitfun_core::flint_orchestration::WorkerStatus;
use openbitfun_core::util::process_manager::create_tokio_command;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::fs::OpenOptions;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{watch, Mutex as TokioMutex};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::config::{atomic_write_json, unwrap_request, ConfigStore, FlintStorageRoots};
use crate::extensions::owned_process::{spawn_tokio, TreeGuard};
use crate::flint_native::FlintNativeStore;
use crate::sessions::{SessionKind, SessionScope, SessionStatus, SessionStore};
use crate::workspace::{WorkspaceInfoDto, WorkspaceStore};
use crate::{DaemonEventBus, DaemonRouter};

/// Host event emitted when a detached background job starts, updates, or finishes.
pub const BG_JOB_UPDATED_EVENT: &str = "flint://bg-job-updated";
/// Host event emitted when a worker record is created or updated in fallback mode.
pub const WORKER_UPDATED_EVENT: &str = "flint://worker-updated";

const MAX_BG_JOB_TAIL_LINES: usize = 120;
const DEFAULT_BG_JOB_TAIL_LINES: usize = 80;
const MAX_BG_JOB_LINE_CHARS: usize = 4_000;
const BG_JOB_PIPE_CHUNK_BYTES: usize = 16 * 1024;
// A chatty detached command must not fill the host volume. Beyond the raw
// prefix retain the existing bounded line previews, not the omitted bytes.
const BG_JOB_RAW_LOG_LIMIT: usize = 64 * 1024 * 1024;
const BG_JOB_LOG_LIMIT_NOTICE: &[u8] =
    b"\n[Flint: raw job log size limit reached; intervening output omitted. Final tail follows at exit.]\n";
const BG_JOB_PIPE_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);
const BG_JOB_LIVE_EMIT_THROTTLE: Duration = Duration::from_millis(500);
const BG_JOB_WAKEUP_TAIL_LINES: usize = 25;
pub(crate) const BG_JOB_WAKEUP_ORIGIN: &str = "flint_bg_job";
// Safety net for the deferred-settlement watcher: if the wakeup turn never
// emits a terminal event (e.g. exotic engine), settlement re-runs anyway. The
// hook is probe-gated, so a premature call re-defers instead of settling.
const BG_JOB_WAKEUP_TURN_GRACE: Duration = Duration::from_secs(2 * 60 * 60);
/// Throttle for live wake-round progress writes while the wakeup turn streams.
const WAKE_PROGRESS_FLUSH_INTERVAL: Duration = Duration::from_secs(2);

/// Canonical local workspace root used as the isolation key for MCP tokens,
/// item queries, and worker operations. Remote, relative, or traversal paths
/// are never canonicalized into local roots.
fn canonical_workspace_root(path: &Path) -> Option<PathBuf> {
    if !path.is_absolute() {
        return None;
    }
    if path
        .components()
        .any(|component| component == Component::ParentDir)
    {
        return None;
    }
    dunce::canonicalize(path).ok()
}

fn path_is_within(path: &Path, base: &Path) -> bool {
    let norm_path = dunce::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let norm_base = dunce::canonicalize(base).unwrap_or_else(|_| base.to_path_buf());
    norm_path == norm_base || norm_path.starts_with(&norm_base)
}

pub(crate) fn block_on_daemon<F, T>(future: F) -> Result<T, McpToolError>
where
    F: Future<Output = T> + Send + 'static,
    T: Send + 'static,
{
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        match handle.runtime_flavor() {
            tokio::runtime::RuntimeFlavor::MultiThread => {
                Ok(tokio::task::block_in_place(|| handle.block_on(future)))
            }
            _ => std::thread::spawn(move || {
                let rt = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .map_err(|err| McpToolError::internal(format!("tokio runtime: {err}")))?;
                Ok(rt.block_on(future))
            })
            .join()
            .map_err(|_| McpToolError::internal("daemon MCP worker thread panicked"))?,
        }
    } else {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|err| McpToolError::internal(format!("tokio runtime: {err}")))?;
        Ok(rt.block_on(future))
    }
}

fn parse_worker_status(raw: &str) -> WorkerStatus {
    match raw.trim().to_ascii_lowercase().as_str() {
        "starting" => WorkerStatus::Starting,
        "working" | "running" => WorkerStatus::Working,
        "waiting" => WorkerStatus::Waiting,
        "completed" | "done" => WorkerStatus::Completed,
        "failed" | "error" => WorkerStatus::Failed,
        "interrupted" => WorkerStatus::Interrupted,
        "stopped" | "cancelled" => WorkerStatus::Stopped,
        _ => WorkerStatus::Starting,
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

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    text.chars().take(max_chars).collect()
}

fn sanitize_id_component(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_') {
                ch
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() {
        format!("job_{}", Uuid::new_v4().simple())
    } else {
        cleaned
    }
}

fn is_assistant_workspace_path(
    workspaces: &WorkspaceStore,
    path: &Path,
    info: Option<&WorkspaceInfoDto>,
) -> bool {
    if info.is_some_and(|ws| ws.workspace_kind.eq_ignore_ascii_case("assistant")) {
        return true;
    }
    if path_is_within(path, workspaces.personal_assistant_root()) {
        return true;
    }
    flint_host_paths::try_resolve_host_paths()
        .map(|pm| pm.is_local_assistant_workspace_path(&path.to_string_lossy()))
        .unwrap_or(false)
}

async fn resolve_assistant_workspace_info(
    workspaces: &WorkspaceStore,
    assistant_id: &str,
) -> Option<WorkspaceInfoDto> {
    let trimmed = assistant_id.trim();
    if trimmed.is_empty() {
        return None;
    }
    workspaces
        .get_assistant_workspaces()
        .await
        .into_iter()
        .find(|ws| {
            ws.id == trimmed
                || ws.assistant_id.as_deref() == Some(trimmed)
                || ws.name.trim() == trimmed
                || ws.name.trim().eq_ignore_ascii_case(trimmed)
                || (trimmed == "assistant-default" && ws.assistant_id.is_none())
        })
}

/// Validates and resolves `raw` against the workspace scope bound to one MCP
/// server instance (mirroring `src/apps/desktop/src/api/flint_api/mcp.rs`).
async fn scoped_workspace_root(
    workspaces: &WorkspaceStore,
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

    if let Some(info) = workspaces.find_workspace_by_path(raw).await {
        if info.workspace_kind.eq_ignore_ascii_case("remote") {
            return Err(McpToolError::forbidden(
                "Flint orchestration is unsupported for remote workspaces",
            ));
        }
        if is_assistant_workspace {
            return Ok(PathBuf::from(info.root_path));
        }
        let owner_id = workspaces
            .resolve_project_storage_info(&info.id)
            .await
            .map(|proj| proj.id)
            .unwrap_or_else(|| info.id.clone());
        if project_workspace_id != Some(owner_id.as_str()) {
            return Err(McpToolError::forbidden(format!(
                "workspace {raw} is outside this MCP server's workspace"
            )));
        }
        return Ok(PathBuf::from(info.root_path));
    }

    if is_assistant_workspace {
        return Ok(requested);
    }

    Err(McpToolError::forbidden(format!(
        "workspace {raw} is not a registered local workspace"
    )))
}

// ============================================================================
// Runtime Adapter
// ============================================================================

#[derive(Debug, Clone)]
struct LocalWorkerRecord {
    id: String,
    item_id: Option<String>,
    title: String,
    status: WorkerStatus,
    session_id: Option<String>,
    worktree_path: Option<String>,
    branch: Option<String>,
    engine: String,
    model: Option<String>,
    last_report: Option<String>,
    started_at: String,
    updated_at: String,
    cargo_exclusive: bool,
}

impl LocalWorkerRecord {
    fn into_view(self) -> WorkerView {
        WorkerView {
            id: self.id,
            title: self.title,
            status: self.status,
            item_id: self.item_id,
            engine: self.engine,
            model: self.model,
            worktree_path: self.worktree_path,
            branch: self.branch,
            session_id: self.session_id,
            last_report: self.last_report,
            started_at: self.started_at,
            updated_at: self.updated_at,
            cargo_exclusive: self.cargo_exclusive,
        }
    }

    fn from_json(value: &Value) -> Option<Self> {
        let id = value.get("id").and_then(Value::as_str)?.to_string();
        let title = value
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("Worker")
            .to_string();
        let status = value
            .get("status")
            .and_then(Value::as_str)
            .map(parse_worker_status)
            .unwrap_or(WorkerStatus::Starting);
        let engine = value
            .get("engine")
            .and_then(Value::as_str)
            .unwrap_or("Standard")
            .to_string();
        Some(Self {
            id,
            item_id: value
                .get("itemId")
                .or_else(|| value.get("item_id"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            title,
            status,
            session_id: value
                .get("sessionId")
                .or_else(|| value.get("session_id"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            worktree_path: value
                .get("worktreePath")
                .or_else(|| value.get("worktree_path"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            branch: value
                .get("branch")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            engine,
            model: value
                .get("model")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            last_report: value
                .get("lastReport")
                .or_else(|| value.get("last_report"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            started_at: value
                .get("startedAt")
                .or_else(|| value.get("started_at"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            updated_at: value
                .get("updatedAt")
                .or_else(|| value.get("updated_at"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            cargo_exclusive: value
                .get("cargoExclusive")
                .or_else(|| value.get("cargo_exclusive"))
                .and_then(Value::as_bool)
                .unwrap_or(false),
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum BackgroundJobStatus {
    Running,
    Completed,
    Failed,
    Cancelled,
}

impl BackgroundJobStatus {
    fn is_active(self) -> bool {
        matches!(self, Self::Running)
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DaemonBackgroundJobView {
    id: String,
    session_id: String,
    workspace_path: String,
    title: String,
    command: String,
    cwd: String,
    status: BackgroundJobStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    exit_code: Option<i32>,
    started_at: String,
    updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    finished_at: Option<String>,
    log_path: String,
    #[serde(default)]
    log_truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_output_line: Option<String>,
    line_count: usize,
    #[serde(default)]
    output_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_output_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    on_complete_prompt: Option<String>,
    wake_on_complete: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    shell: Option<String>,
    dismissed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DaemonBackgroundJobDetail {
    #[serde(flatten)]
    job: DaemonBackgroundJobView,
    tail_lines: Vec<String>,
    #[serde(default)]
    log_bytes: Option<u64>,
    #[serde(default)]
    log_modified_at: Option<String>,
}

struct LiveBackgroundJob {
    view: DaemonBackgroundJobView,
    tail: VecDeque<String>,
    pending: [Option<(usize, String)>; 2],
    latest_stream: usize,
    started_instant: Instant,
    cancel_token: CancellationToken,
    // Set by an explicit external `job_cancel` so the monitor can tell the
    // owning session about the cancellation; teardown stays silent.
    cancel_notice: AtomicBool,
    finished: watch::Receiver<bool>,
}

impl DaemonBackgroundJobDetail {
    // Stat outside the registry and job locks. The log can lag the pipe, or stop
    // growing at the raw cap; its size and mtime are not output counters.
    fn snapshot(
        mut job: DaemonBackgroundJobView,
        memory: Option<Vec<String>>,
        limit: usize,
    ) -> Self {
        let path = PathBuf::from(&job.log_path);
        let meta = std::fs::metadata(&path).ok();
        let log_bytes = meta.as_ref().map(|m| m.len());
        let log_modified_at = meta.and_then(|m| m.modified().ok())
            .map(|t| chrono::DateTime::<Utc>::from(t).to_rfc3339());
        let tail_lines = match memory {
            Some(lines) if job.log_truncated || (!lines.is_empty()
                && log_bytes.unwrap_or_default() <= job.output_bytes) => lines,
            fallback => {
                let disk = read_tail_lines_from_file(&path, limit);
                if disk.is_empty() { fallback.unwrap_or_default() } else { disk }
            }
        };
        if !job.log_truncated && log_bytes.unwrap_or_default() > job.output_bytes {
            job.output_bytes = log_bytes.unwrap_or_default();
            if let Some(modified) = &log_modified_at {
                let parsed = |s: &str| chrono::DateTime::parse_from_rfc3339(s).ok();
                if parsed(modified) > job.last_output_at.as_deref().and_then(parsed) {
                    job.last_output_at = Some(modified.clone());
                }
                if job.status.is_active() && parsed(modified) > parsed(&job.updated_at) {
                    job.updated_at = modified.clone();
                }
            }
        }
        if let Some(last) = tail_lines.iter().rev().map(|s| s.trim()).find(|s| !s.is_empty()) {
            job.last_output_line = Some(truncate_chars(last, 240));
        }
        Self { job, tail_lines, log_bytes, log_modified_at }
    }
}

impl LiveBackgroundJob {
    fn status_tail(&self, limit: usize) -> Vec<String> {
        let mut lines = self.tail_slice(limit);
        for stream in [1 - self.latest_stream, self.latest_stream] {
            if let Some((at, line)) = &self.pending[stream] {
                // A stalled partial on the other pipe must not hide newer lines.
                let newer = self.view.line_count.saturating_sub(*at);
                if newer < limit {
                    lines.insert(lines.len().saturating_sub(newer), line.clone());
                }
            }
        }
        lines.drain(..lines.len().saturating_sub(limit));
        lines
    }

    fn record_output(&mut self, bytes: usize) {
        if bytes > 0 {
            self.view.output_bytes = self.view.output_bytes.saturating_add(bytes as u64);
            self.view.updated_at = Utc::now().to_rfc3339();
            self.view.last_output_at = Some(self.view.updated_at.clone());
        }
    }

    fn append_line(&mut self, clean: String) {
        self.view.line_count = self.view.line_count.saturating_add(1);
        let clean_trimmed = clean.trim();
        if !clean_trimmed.is_empty() {
            self.view.last_output_line = Some(truncate_chars(clean_trimmed, 240));
        }
        if self.tail.len() >= MAX_BG_JOB_TAIL_LINES {
            self.tail.pop_front();
        }
        self.tail.push_back(clean);
    }

    fn tail_slice(&self, max_lines: usize) -> Vec<String> {
        let len = self.tail.len();
        let start = len.saturating_sub(max_lines);
        self.tail.iter().skip(start).cloned().collect()
    }
}

// The daemon router awaits the handler in this task. Keep the capability out
// of RPC parameters: callers cannot forge a generation or claim another job.
tokio::task_local! {
    static WAKE_COMMIT: WakeCommit;
}

#[derive(Clone)]
pub(crate) struct WakeCommit {
    jobs: Arc<TokioMutex<LiveBackgroundJobs>>,
    job: DaemonBackgroundJobView,
    cancel: CancellationToken,
    /// When true, atomically registers `(job_id -> inflight_wake_turns)` and the
    /// retraction sender inside `commit` under the exact same `jobs` mutex (N01 + N20).
    track_inflight: bool,
    retract_tx: Option<watch::Sender<bool>>,
}

impl WakeCommit {
    pub(crate) fn current(origin: Option<&str>, session: &str) -> Option<Self> {
        if origin != Some(BG_JOB_WAKEUP_ORIGIN) { return None; }
        WAKE_COMMIT.try_with(|cap| cap.clone()).ok().filter(|cap| cap.job.session_id == session)
    }

    // No await between consuming the generation, recording inflight ownership, and
    // the actual queue mutation. Do not hold the jobs lock through RPC dispatch,
    // persistence or queue drain (N01 + N20).
    pub(crate) async fn commit(&self, enqueue: impl FnOnce() -> Option<String>) -> bool {
        let mut jobs = self.jobs.lock().await;
        if self.cancel.is_cancelled() || !jobs.claim_wakeup(&self.job) { return false; }
        let prompt_id = enqueue();
        if self.track_inflight {
            jobs.inflight_wake_turns.insert(
                self.job.id.clone(),
                InflightWakeTurn {
                    session_id: self.job.session_id.clone(),
                    prompt_id,
                },
            );
            if let Some(tx) = &self.retract_tx {
                jobs.wake_retract_senders
                    .insert(self.job.id.clone(), tx.clone());
            }
        }
        true
    }
}

#[derive(Debug, Clone)]
struct InflightWakeTurn {
    session_id: String,
    prompt_id: Option<String>,
}

#[derive(Default)]
struct LiveBackgroundJobs {
    closing: bool,
    by_id: HashMap<String, Arc<TokioMutex<LiveBackgroundJob>>>,
    latest_wakeup: HashMap<BgWakeKey, String>,
    /// Tracks wake jobs whose wakeup prompt was atomically enqueued/dispatched and
    /// whose terminal turn event (or explicit retraction) has not yet been observed (N01).
    inflight_wake_turns: HashMap<String, InflightWakeTurn>,
    /// Per-job retraction signal notified when `job_status(sessionId)` withdraws a
    /// pending wake prompt so the observer exits immediately instead of timing out (N20).
    wake_retract_senders: HashMap<String, watch::Sender<bool>>,
    /// Jobs currently between pre-spawn reservation and `by_id` publication (P1-10).
    starting_job_ids: HashMap<String, watch::Receiver<bool>>,
    /// Tombstones for job IDs cancelled before `by_id` publication so a racing
    /// `launch_verify_gate_bg_job` aborts or immediately kills its child (P1-10).
    pre_cancelled_job_ids: HashSet<String>,
}

// Only a rerun of the same operation supersedes its predecessor. Distinct
// commands and explicit follow-ups in the same session remain independent.
#[derive(Hash, Eq, PartialEq)]
struct BgWakeKey {
    session: String,
    workspace: String,
    cwd: String,
    title: String,
    command: String,
    follow_up: Option<String>,
}

impl BgWakeKey {
    fn new(job: &DaemonBackgroundJobView) -> Self {
        Self {
            session: job.session_id.clone(),
            workspace: job.workspace_path.clone(),
            cwd: job.cwd.clone(),
            title: job.title.clone(),
            command: job.command.clone(),
            follow_up: job.on_complete_prompt.clone(),
        }
    }
}

impl LiveBackgroundJobs {
    fn register_wakeup(&mut self, job: &DaemonBackgroundJobView) {
        self.latest_wakeup.insert(BgWakeKey::new(job), job.id.clone());
    }

    fn revoke_wakeup(&mut self, id: &str) {
        self.latest_wakeup.retain(|_, current| current != id);
    }

    fn claim_wakeup(&mut self, job: &DaemonBackgroundJobView) -> bool {
        let key = BgWakeKey::new(job);
        if self.latest_wakeup.get(&key) != Some(&job.id) {
            return false;
        }
        self.latest_wakeup.remove(&key);
        !self.closing && !job.dismissed && job.wake_on_complete
            && !job.session_id.trim().is_empty()
            && matches!(job.status, BackgroundJobStatus::Completed | BackgroundJobStatus::Failed)
    }
}

/// `notice` marks an explicit external cancellation (`job_cancel`): the owning
/// session still waits on this job and must be told about it. Teardown
/// cancellations (`cancel_session_wake_jobs`) pass `false` — the session is
/// going away and nothing is parked on a wakeup anymore.
async fn cancel_live_bg_job(
    live: Arc<TokioMutex<LiveBackgroundJob>>,
    notice: bool,
) -> Result<DaemonBackgroundJobView, String> {
    let mut finished = {
        let job = live.lock().await;
        if job.view.status.is_active() {
            if notice {
                job.cancel_notice.store(true, Ordering::SeqCst);
            }
            job.cancel_token.cancel();
        }
        job.finished.clone()
    };
    // Only the monitor owns/signals the tree and publishes its final state.
    // Never hold either mutex while waiting for that state.
    finished
        .wait_for(|done| *done)
        .await
        .map_err(|_| "Background job monitor stopped before finalizing".to_string())?;
    let view = live.lock().await.view.clone();
    Ok(view)
}

/// Waits until `session_id`'s just-dispatched wakeup turn closes, observing the
/// turn's host events while it runs: round/tool/text events build a live
/// [`WakeTurnObservation`] (flushed through `on_progress` at a throttled
/// interval) and the terminal event captures the final round's real report
/// text. When `expected_turn_id` is provided, events from any other turn in the
/// same session are ignored so concurrent wake turns can never steal each
/// other's terminal outcome (N01). Bounded by [`BG_JOB_WAKEUP_TURN_GRACE`] so
/// deferred settlements can never wait forever.
async fn observe_wake_turn_close(
    rx: &mut tokio::sync::broadcast::Receiver<crate::HostEventEnvelope>,
    session_id: &str,
    expected_turn_id: Option<&str>,
    mut on_progress: impl FnMut(&WakeTurnObservation),
) -> WakeTurnObservation {
    let deadline = tokio::time::Instant::now() + BG_JOB_WAKEUP_TURN_GRACE;
    let normalized_expected = expected_turn_id
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let mut observation = WakeTurnObservation {
        wake_dispatched: true,
        expected_turn_id: normalized_expected.map(str::to_owned),
        ..Default::default()
    };
    let mut last_flush = tokio::time::Instant::now();
    loop {
        tokio::select! {
            _ = tokio::time::sleep_until(deadline) => {
                observation.timed_out = true;
                return observation;
            }
            recv = rx.recv() => match recv {
                Ok(env) => {
                    if env.payload.get("sessionId").and_then(Value::as_str) != Some(session_id) {
                        continue;
                    }
                    let event_turn_id = env
                        .payload
                        .get("turnId")
                        .or_else(|| env.payload.get("turn_id"))
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty());
                    // N01: Strictly match the owning wake turnId when known so an earlier
                    // turn's completion in the same session cannot prematurely settle a
                    // queued/concurrent wake job.
                    if let Some(expected) = normalized_expected {
                        if event_turn_id != Some(expected) {
                            continue;
                        }
                        observation.turn_id = Some(expected.to_owned());
                    } else if let Some(tid) = event_turn_id {
                        observation.turn_id.get_or_insert_with(|| tid.to_owned());
                    }
                    match env.event.as_str() {
                        "agentic://model-round-started" => {
                            if let Some(index) = env.payload["roundIndex"].as_u64() {
                                observation.max_model_round_index =
                                    Some(observation.max_model_round_index.unwrap_or(0).max(index));
                            }
                            observation.phase = Some(DelegationPhase::Model);
                        }
                        "agentic://tool-event"
                            if env.payload["toolEvent"].as_object().is_some_and(|e| !e.is_empty()) =>
                        {
                            let tool = &env.payload["toolEvent"];
                            if let Some(name) = tool["effective_tool_name"]
                                .as_str()
                                .or_else(|| tool["tool_name"].as_str())
                                .filter(|name| !name.is_empty())
                            {
                                observation.last_tool_name =
                                    Some(name.chars().take(120).collect());
                            }
                            observation.phase = Some(DelegationPhase::Tool);
                        }
                        "agentic://text-chunk"
                            if env.payload["text"].as_str().is_some_and(|s| !s.is_empty()) =>
                        {
                            observation.phase = Some(if env.payload["contentType"] == "thinking" {
                                DelegationPhase::Thinking
                            } else {
                                DelegationPhase::Responding
                            });
                        }
                        "agentic://dialog-turn-completed" => {
                            observation.turn_succeeded = true;
                            observation.final_report = env.payload["finalText"]
                                .as_str()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(str::to_owned);
                            return observation;
                        }
                        "agentic://dialog-turn-failed" => {
                            observation.turn_failed = true;
                            observation.final_report = ["error", "finalText"]
                                .iter()
                                .find_map(|key| {
                                    env.payload[key]
                                        .as_str()
                                        .map(str::trim)
                                        .filter(|s| !s.is_empty())
                                        .map(str::to_owned)
                                });
                            return observation;
                        }
                        "agentic://dialog-turn-cancelled" => {
                            observation.turn_cancelled = true;
                            return observation;
                        }
                        _ => {}
                    }
                    if last_flush.elapsed() >= WAKE_PROGRESS_FLUSH_INTERVAL {
                        on_progress(&observation);
                        last_flush = tokio::time::Instant::now();
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                    observation.timed_out = true;
                    return observation;
                }
            },
        }
    }
}

/// Hook invoked after a wake-type background job and its wakeup turn have
/// closed; the Super-Agent runtime uses it to re-run deferred settlements.
/// The observation carries what the daemon saw while the wake turn ran, so
/// the settlement can use the final round's real report instead of the stale
/// first-turn text. `None` when no wake turn was dispatched or observed.
pub type WakeSettlementHook = Arc<dyn Fn(&str, Option<WakeTurnObservation>) + Send + Sync>;

static LIVE_BG_JOB_ADAPTER: StdMutex<Option<DaemonMcpRuntimeAdapter>> = StdMutex::new(None);

/// Callback invoked when a verification-gate background job finishes:
/// `(job_id, exit_code, output_tail, cancelled)`.
pub(crate) type VerifyGateJobCallback =
    Arc<dyn Fn(String, Option<i32>, String, bool) + Send + Sync>;

thread_local! {
    static CURRENT_DELIVERY_SOURCE: std::cell::RefCell<Option<ChiefDeliveryTarget>> =
        const { std::cell::RefCell::new(None) };
}

fn with_tracked_delivery_source<R>(
    source: Option<ChiefDeliveryTarget>,
    f: impl FnOnce() -> R,
) -> R {
    struct Reset(Option<ChiefDeliveryTarget>);
    impl Drop for Reset {
        fn drop(&mut self) {
            let prev = self.0.take();
            CURRENT_DELIVERY_SOURCE.with(|cell| {
                *cell.borrow_mut() = prev;
            });
        }
    }
    let prev = CURRENT_DELIVERY_SOURCE.with(|cell| cell.replace(source.clone()));
    let _reset = Reset(prev);
    with_delivery_source(source, f)
}

fn current_delivery_source() -> Option<ChiefDeliveryTarget> {
    CURRENT_DELIVERY_SOURCE.with(|cell| cell.borrow().clone())
}

/// Process-wide adapter for the Super-Agent runtime's session wake-job probe.
/// Registered by the first `job_start` (the only way background jobs come to
/// exist) and consulted afterwards by the wake-job probe.
pub(crate) fn live_bg_job_adapter() -> Option<DaemonMcpRuntimeAdapter> {
    LIVE_BG_JOB_ADAPTER.lock().ok().and_then(|guard| guard.clone())
}

fn register_live_bg_job_adapter(adapter: DaemonMcpRuntimeAdapter) {
    if let Ok(mut guard) = LIVE_BG_JOB_ADAPTER.lock() {
        *guard = Some(adapter);
    }
}

static WAKE_SETTLEMENT_HOOK: StdMutex<Option<WakeSettlementHook>> = StdMutex::new(None);

/// Installs the hook the background-job monitor calls once a session's wake
/// job and its wakeup turn have closed, so deferred Super-Agent delegation
/// settlements re-run (see `SuperAgentCoordinator::settle_deferred_delegation`).
pub fn set_wake_settlement_hook(hook: WakeSettlementHook) {
    if let Ok(mut guard) = WAKE_SETTLEMENT_HOOK.lock() {
        *guard = Some(hook);
    }
}

fn wake_settlement_hook() -> Option<WakeSettlementHook> {
    WAKE_SETTLEMENT_HOOK.lock().ok().and_then(|guard| guard.clone())
}

/// What the daemon observed while a `wake_on_complete` wakeup turn ran in the
/// owning session, streamed by the background-job monitor and finalized when
/// the turn closed. Kernel rounds count from one and ACP rounds from zero, so
/// `max_model_round_index` is raw and the consumer applies the engine offset.
#[derive(Debug, Clone, Default)]
pub struct WakeTurnObservation {
    pub max_model_round_index: Option<u64>,
    pub phase: Option<DelegationPhase>,
    pub last_tool_name: Option<String>,
    /// `finalText` of a completed turn, or the failure text of a failed one.
    pub final_report: Option<String>,
    /// Explicit terminal success flag set only on `dialog-turn-completed` (N01).
    pub turn_succeeded: bool,
    pub turn_failed: bool,
    pub turn_cancelled: bool,
    /// True when the event stream timed out or closed before a terminal event (N01).
    pub timed_out: bool,
    /// True only when the wakeup turn was successfully dispatched to the session (N01).
    pub wake_dispatched: bool,
    pub job_id: Option<String>,
    pub turn_id: Option<String>,
    /// The exact queue/turn ID expected for this wake delivery (N01).
    pub expected_turn_id: Option<String>,
    /// Job IDs coalesced into the same wakeup prompt (N01).
    pub merged_job_ids: Vec<String>,
}

pub type WakeResumeHook = Arc<dyn Fn(&str, &str) + Send + Sync>;

static WAKE_RESUME_HOOK: StdMutex<Option<WakeResumeHook>> = StdMutex::new(None);

/// Installs the hook the background-job monitor calls right after a wakeup
/// turn is dispatched into a session, so parked delegations resume (`waiting`
/// → `running`, `wake_count` incremented) for the continuation round instead
/// of freezing at the first turn.
pub fn set_wake_resume_hook(hook: WakeResumeHook) {
    if let Ok(mut guard) = WAKE_RESUME_HOOK.lock() {
        *guard = Some(hook);
    }
}

fn wake_resume_hook() -> Option<WakeResumeHook> {
    WAKE_RESUME_HOOK.lock().ok().and_then(|guard| guard.clone())
}

pub type WakeProgressHook = Arc<dyn Fn(&str, WakeTurnObservation) + Send + Sync>;

static WAKE_PROGRESS_HOOK: StdMutex<Option<WakeProgressHook>> = StdMutex::new(None);

/// Installs the hook the background-job monitor calls (throttled) while a wake
/// turn streams, so delegation progress (`round_index`/`phase`/`last_tool_name`
/// /`updated_at`) refreshes in realtime during continuation rounds.
pub fn set_wake_progress_hook(hook: WakeProgressHook) {
    if let Ok(mut guard) = WAKE_PROGRESS_HOOK.lock() {
        *guard = Some(hook);
    }
}

fn wake_progress_hook() -> Option<WakeProgressHook> {
    WAKE_PROGRESS_HOOK.lock().ok().and_then(|guard| guard.clone())
}

/// Delegation ids the settlement/failure entries may move out of `running`
/// again: only delegations a wake resume actually transitioned. Keyed by
/// session; normal first-turn `running` delegations never appear here.
static WAKE_RESUMED_DELEGATIONS: std::sync::LazyLock<StdMutex<HashMap<String, Vec<String>>>> =
    std::sync::LazyLock::new(|| StdMutex::new(HashMap::new()));

pub(crate) fn mark_wake_resumed(session_id: &str, delegation_id: &str) {
    if session_id.trim().is_empty() || delegation_id.trim().is_empty() {
        return;
    }
    if let Ok(mut guard) = WAKE_RESUMED_DELEGATIONS.lock() {
        let entries = guard.entry(session_id.to_string()).or_default();
        if !entries.contains(&delegation_id.to_string()) {
            entries.push(delegation_id.to_string());
        }
    }
}

pub(crate) fn peek_wake_resumed(session_id: &str) -> Vec<String> {
    WAKE_RESUMED_DELEGATIONS
        .lock()
        .ok()
        .and_then(|guard| guard.get(session_id).cloned())
        .unwrap_or_default()
}

pub(crate) fn take_wake_resumed(session_id: &str) -> Vec<String> {
    WAKE_RESUMED_DELEGATIONS
        .lock()
        .ok()
        .and_then(|mut guard| guard.remove(session_id))
        .unwrap_or_default()
}

/// Workspace directory of the Super-Agent delegation bound to `session_id`:
/// the delegation's mission `workspace_path`, else the local root registered
/// for the delegation's `project_workspace_id`. `None` when the session has no
/// bound delegation or the resolved path is not an existing directory.
pub(crate) async fn delegation_workspace_for_session(
    adapter: &DaemonMcpRuntimeAdapter,
    session_id: &str,
) -> Option<PathBuf> {
    if session_id.is_empty() {
        return None;
    }
    let store = adapter.flint_native.super_agent_store();
    let delegations = store.list_delegations().ok()?;
    let rank = |delegation: &DelegationRecord| match delegation.status {
        DelegationStatus::Running | DelegationStatus::Waiting => 2,
        DelegationStatus::Starting => 1,
        _ => 0,
    };
    let delegation = delegations
        .into_iter()
        .filter(|delegation| delegation.session_id.as_deref() == Some(session_id))
        .max_by_key(|delegation| (rank(delegation), delegation.updated_at.clone()))?;
    let mission_workspace = store
        .get_mission(&delegation.mission_id)
        .ok()
        .flatten()
        .and_then(|mission| mission.workspace_path.clone())
        .map(|path| path.trim().to_string())
        .filter(|path| !path.is_empty())
        .map(PathBuf::from);
    let project_workspace = match delegation.project_workspace_id.as_deref() {
        Some(id) if !id.trim().is_empty() => {
            adapter.workspaces.get_workspace_root(id.trim()).await
        }
        _ => None,
    };
    mission_workspace
        .or(project_workspace)
        .filter(|path| path.is_dir())
}

/// Cap per delegation so a long job history cannot bloat overview/patrol.
const BG_JOB_PATROL_MAX_JOBS_PER_DELEGATION: usize = 8;

/// Every non-dismissed background job known to the daemon: live views win over
/// their persisted metadata, newest first.
async fn snapshot_bg_job_views(adapter: &DaemonMcpRuntimeAdapter) -> Vec<DaemonBackgroundJobView> {
    let mut by_id: HashMap<String, DaemonBackgroundJobView> = HashMap::new();
    let jobs_dir = adapter.flint_native.bg_jobs_dir().to_path_buf();
    if let Ok(entries) = std::fs::read_dir(&jobs_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            if let Ok(raw) = std::fs::read_to_string(&path) {
                if let Ok(job) = serde_json::from_str::<DaemonBackgroundJobView>(&raw) {
                    by_id.insert(job.id.clone(), job);
                }
            }
        }
    }
    let live_entries: Vec<Arc<TokioMutex<LiveBackgroundJob>>> = adapter
        .live_bg_jobs
        .lock()
        .await
        .by_id
        .values()
        .cloned()
        .collect();
    for live in live_entries {
        let guard = live.lock().await;
        by_id.insert(guard.view.id.clone(), guard.view.clone());
    }
    let mut jobs: Vec<DaemonBackgroundJobView> =
        by_id.into_values().filter(|job| !job.dismissed).collect();
    jobs.sort_by(|a, b| b.started_at.cmp(&a.started_at).then_with(|| a.id.cmp(&b.id)));
    jobs
}

/// Lane 1 wire projection of one background job with realtime silence
/// telemetry: terminal jobs report zero silence (only running jobs stall).
fn bg_job_patrol_view(
    job: &DaemonBackgroundJobView,
    now: chrono::DateTime<chrono::Utc>,
) -> DelegationActiveJobView {
    let running = job.status.is_active();
    let silent_secs = if running {
        job.last_output_at
            .as_deref()
            .filter(|raw| !raw.trim().is_empty())
            .or(Some(job.started_at.as_str()))
            .and_then(|raw| chrono::DateTime::parse_from_rfc3339(raw).ok())
            .map(|parsed| parsed.with_timezone(&chrono::Utc))
            .map(|last| now.signed_duration_since(last).num_seconds().max(0) as u64)
            .unwrap_or(0)
    } else {
        0
    };
    DelegationActiveJobView {
        job_id: job.id.clone(),
        title: job.title.clone(),
        status: job.status.as_str().to_string(),
        cwd: (!job.cwd.trim().is_empty()).then(|| job.cwd.clone()),
        last_output_line: job.last_output_line.clone(),
        last_output_at: job.last_output_at.clone(),
        started_at: job.started_at.clone(),
        silent_secs,
        stalled: running && silent_secs >= DEFAULT_BG_JOB_STALLED_SILENT_SECS,
    }
}

/// cwd-mismatch hint for the patrol snapshot: the job runs outside the
/// delegation's workspace directory (e.g. drifted into the assistant's
/// personal workspace while the delegation executes inside a repository).
fn bg_job_cwd_mismatch_hint(
    workspace: Option<&Path>,
    jobs: &[DaemonBackgroundJobView],
) -> Option<String> {
    let workspace = workspace?;
    let workspace_canonical = dunce::canonicalize(workspace).ok()?;
    jobs.iter().find_map(|job| {
        if job.cwd.trim().is_empty() {
            return None;
        }
        let Ok(cwd) = dunce::canonicalize(Path::new(&job.cwd)) else {
            return None;
        };
        if cwd == workspace_canonical || cwd.starts_with(&workspace_canonical) {
            return None;
        }
        Some(format!(
            "job {} runs with cwd {} outside the delegation workspace {}",
            job.id,
            job.cwd,
            workspace.display()
        ))
    })
}

/// Builds the Lane 1 patrol snapshot: for every delegation with bound
/// background jobs (active plus recent finishes), realtime `silent_secs` /
/// `stalled` per job, the trailing consecutive-failure count, and a
/// cwd-mismatch hint. Hosts feed the result to
/// `SuperAgentCoordinator::patrol_active_bg_jobs` and `overview_with_bg_jobs`.
pub(crate) async fn delegation_bg_job_patrol_inputs(
    store: &SuperAgentStore,
) -> Vec<DelegationBgJobPatrolInput> {
    let Some(adapter) = live_bg_job_adapter() else {
        return Vec::new();
    };
    let jobs = snapshot_bg_job_views(&adapter).await;
    if jobs.is_empty() {
        return Vec::new();
    }
    let Ok(delegations) = store.list_delegations() else {
        return Vec::new();
    };
    let mut by_session: HashMap<&str, Vec<&DaemonBackgroundJobView>> = HashMap::new();
    for job in &jobs {
        if job.session_id.trim().is_empty() {
            continue;
        }
        by_session
            .entry(job.session_id.as_str())
            .or_default()
            .push(job);
    }
    let now = chrono::Utc::now();
    let mut inputs = Vec::new();
    for delegation in &delegations {
        let Some(session_id) = delegation.session_id.as_deref().filter(|s| !s.is_empty()) else {
            continue;
        };
        let Some(session_jobs) = by_session.get(session_id) else {
            continue;
        };
        // Newest first; keep the most recent window, then present oldest →
        // newest so the list tail is the most recent finish (Lane 1's failure
        // summary reads the tail).
        let selected: Vec<DaemonBackgroundJobView> = session_jobs
            .iter()
            .take(BG_JOB_PATROL_MAX_JOBS_PER_DELEGATION)
            .rev()
            .map(|job| (*job).clone())
            .collect();
        let workspace = delegation_workspace_for_session(&adapter, session_id).await;
        let recent_consecutive_failures = selected
            .iter()
            .rev()
            .take_while(|job| job.status == BackgroundJobStatus::Failed)
            .count() as u32;
        inputs.push(DelegationBgJobPatrolInput {
            delegation_id: delegation.delegation_id.clone(),
            mission_id: Some(delegation.mission_id.clone()),
            jobs: selected
                .iter()
                .map(|job| bg_job_patrol_view(job, now))
                .collect(),
            recent_consecutive_failures,
            cwd_mismatch_hint: bg_job_cwd_mismatch_hint(workspace.as_deref(), &selected),
        });
    }
    inputs
}

pub type WakeCancelNoDeliveryHook = Arc<dyn Fn(&str, &str) + Send + Sync>;

static WAKE_CANCEL_NO_DELIVERY_HOOK: StdMutex<Option<WakeCancelNoDeliveryHook>> =
    StdMutex::new(None);

/// Installs the hook the background-job monitor calls when a session's wake
/// job was cancelled but the session could not be woken, so parked Super-Agent
/// delegations are failed explicitly instead of silently released downstream.
pub fn set_wake_cancel_no_delivery_hook(hook: WakeCancelNoDeliveryHook) {
    if let Ok(mut guard) = WAKE_CANCEL_NO_DELIVERY_HOOK.lock() {
        *guard = Some(hook);
    }
}

fn wake_cancel_no_delivery_hook() -> Option<WakeCancelNoDeliveryHook> {
    WAKE_CANCEL_NO_DELIVERY_HOOK
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
}

/// Sessions whose cancellation-notice turn closed without the worker rerunning
/// a wake job or failing the parked delegations itself. Maps session_id to the
/// cancelled job_id; consumed exactly once by the settlement entry so a bare
/// turn close can never silently release deferred settlements as Completed.
static UNRECOVERED_CANCELLED_WAKES: std::sync::LazyLock<StdMutex<HashMap<String, String>>> =
    std::sync::LazyLock::new(|| StdMutex::new(HashMap::new()));

/// Marks a delivered cancellation notice whose outcome is still pending: the
/// notified session must either rerun a wake job (clearing the marker in
/// `job_start`) or explicitly fail its parked delegations.
pub(crate) fn mark_unrecovered_cancelled_wake(session_id: &str, job_id: &str) {
    if session_id.trim().is_empty() {
        return;
    }
    if let Ok(mut guard) = UNRECOVERED_CANCELLED_WAKES.lock() {
        guard.insert(session_id.to_string(), job_id.to_string());
    }
}

/// Called by `job_start`: rerunning a wake job is an active retry that
/// supersedes any pending unrecovered-cancellation marker for the session.
pub(crate) fn clear_unrecovered_cancelled_wake(session_id: &str) {
    if session_id.trim().is_empty() {
        return;
    }
    if let Ok(mut guard) = UNRECOVERED_CANCELLED_WAKES.lock() {
        guard.remove(session_id);
    }
}

/// Consumed exactly once by the settlement entry: a pending marker routes the
/// settlement into the explicit-failure path instead of a Completed release.
pub(crate) fn take_unrecovered_cancelled_wake(session_id: &str) -> Option<String> {
    UNRECOVERED_CANCELLED_WAKES
        .lock()
        .ok()?
        .remove(session_id)
}

/// Shared runtime handles injected into every workspace MCP backend.
#[derive(Clone)]
pub struct DaemonMcpRuntimeAdapter {
    pub roots: FlintStorageRoots,
    pub flint_native: Arc<FlintNativeStore>,
    pub workspaces: Arc<WorkspaceStore>,
    pub sessions: Arc<SessionStore>,
    pub config: Arc<ConfigStore>,
    events: Arc<StdRwLock<Option<DaemonEventBus>>>,
    router: Arc<StdRwLock<Option<Weak<DaemonRouter>>>>,
    weixin_bridge: Arc<StdRwLock<Option<Arc<crate::weixin_bridge::DaemonWeixinBridge>>>>,
    settings_secrets: Arc<StdRwLock<Option<Arc<crate::config_v2::SettingsSecretStore>>>>,
    runtime_handle: Arc<StdRwLock<Option<tokio::runtime::Handle>>>,
    live_bg_jobs: Arc<TokioMutex<LiveBackgroundJobs>>,
    fallback_workers: Arc<StdMutex<Vec<LocalWorkerRecord>>>,
}

impl DaemonMcpRuntimeAdapter {
    pub fn new(
        roots: FlintStorageRoots,
        flint_native: Arc<FlintNativeStore>,
        workspaces: Arc<WorkspaceStore>,
        sessions: Arc<SessionStore>,
        config: Arc<ConfigStore>,
        events: Option<DaemonEventBus>,
    ) -> Self {
        Self {
            roots,
            flint_native,
            workspaces,
            sessions,
            config,
            events: Arc::new(StdRwLock::new(events)),
            router: Arc::new(StdRwLock::new(None)),
            weixin_bridge: Arc::new(StdRwLock::new(None)),
            settings_secrets: Arc::new(StdRwLock::new(None)),
            runtime_handle: Arc::new(StdRwLock::new(None)),
            live_bg_jobs: Arc::new(TokioMutex::new(LiveBackgroundJobs::default())),
            fallback_workers: Arc::new(StdMutex::new(Vec::new())),
        }
    }

    pub fn attach_event_bus(&self, events: DaemonEventBus) {
        if let Ok(mut guard) = self.events.write() {
            *guard = Some(events);
        }
    }

    /// Attaches a weak handle to the live `DaemonRouter` so MCP tools can
    /// delegate to registered daemon commands (`flint_worker_*`,
    /// `create_session`, `fingerprint_browser_*`) without creating an `Arc` cycle.
    pub fn attach_router(&self, router: &Arc<DaemonRouter>) {
        if let Ok(mut guard) = self.router.write() {
            *guard = Some(Arc::downgrade(router));
        }
    }

    pub fn attach_weixin_bridge(&self, bridge: Arc<crate::weixin_bridge::DaemonWeixinBridge>) {
        if let Ok(mut guard) = self.weixin_bridge.write() {
            *guard = Some(bridge);
        }
    }

    pub fn attach_settings_secrets(&self, secrets: Arc<crate::config_v2::SettingsSecretStore>) {
        if let Ok(mut guard) = self.settings_secrets.write() {
            *guard = Some(secrets);
        }
    }

    fn settings_secrets(&self) -> Option<Arc<crate::config_v2::SettingsSecretStore>> {
        self.settings_secrets
            .read()
            .ok()
            .and_then(|guard| guard.clone())
    }

    fn weixin_bridge(&self) -> Option<Arc<crate::weixin_bridge::DaemonWeixinBridge>> {
        self.weixin_bridge
            .read()
            .ok()
            .and_then(|guard| guard.clone())
    }

    fn set_runtime_handle(&self, handle: tokio::runtime::Handle) {
        if let Ok(mut guard) = self.runtime_handle.write() {
            *guard = Some(handle);
        }
    }

    fn runtime_handle(&self) -> Option<tokio::runtime::Handle> {
        self.runtime_handle
            .read()
            .ok()
            .and_then(|guard| guard.clone())
            .or_else(|| tokio::runtime::Handle::try_current().ok())
    }

    fn event_bus(&self) -> DaemonEventBus {
        self.events
            .read()
            .ok()
            .and_then(|guard| guard.clone())
            .unwrap_or_else(|| DaemonEventBus::new(32))
    }

    pub fn emit_event(&self, event: &str, payload: Value) {
        if let Some(bus) = self.events.read().ok().and_then(|guard| guard.clone()) {
            bus.emit(event.to_string(), payload);
        }
    }

    /// Job IDs that will still wake `session_id`: running `wake_on_complete`
    /// jobs plus finished jobs whose wakeup prompt has not been committed yet.
    /// Non-waking, dismissed, and cancelled jobs never block settlement.
    pub async fn active_wake_job_ids(&self, session_id: &str) -> Vec<String> {
        let jobs = self.live_bg_jobs.lock().await;
        let mut ids: Vec<String> = Vec::new();
        for (id, live) in jobs.by_id.iter() {
            let view = live.lock().await.view.clone();
            if view.session_id == session_id
                && view.wake_on_complete
                && !view.dismissed
                && view.status.is_active()
            {
                ids.push(id.clone());
            }
        }
        // A job that already finished but whose wakeup prompt has not been
        // committed (or delivered) yet must still hold the session open.
        for (key, id) in &jobs.latest_wakeup {
            if key.session == session_id && !ids.contains(id) {
                ids.push(id.clone());
            }
        }
        // N01: A job whose wakeup prompt is already queued or running inside the
        // session (awaiting its matching turnId terminal event) must keep holding
        // settlement open even after `latest_wakeup` was consumed on enqueue.
        for (id, entry) in &jobs.inflight_wake_turns {
            if entry.session_id == session_id && !ids.contains(id) {
                ids.push(id.clone());
            }
        }
        ids
    }

    /// Best-effort cancellation of ANY active or reserved background job by ID
    /// (including non-wake verification-gate jobs whose `wake_on_complete` is `false`).
    /// If the job is still in the pre-spawn / spawn window, records a cancellation
    /// tombstone so the spawning task aborts or kills the child immediately (P1-10).
    pub async fn cancel_bg_job_by_id(&self, job_id: &str) -> bool {
        let trimmed = job_id.trim();
        if trimmed.is_empty() {
            return false;
        }
        enum Lookup {
            Live(Arc<TokioMutex<LiveBackgroundJob>>),
            Starting(watch::Receiver<bool>),
            NotLive,
        }
        let first = {
            let mut jobs = self.live_bg_jobs.lock().await;
            if let Some(live) = jobs.by_id.get(trimmed).cloned() {
                Lookup::Live(live)
            } else if let Some(rx) = jobs.starting_job_ids.get(trimmed).cloned() {
                jobs.pre_cancelled_job_ids.insert(trimmed.to_owned());
                Lookup::Starting(rx)
            } else {
                Lookup::NotLive
            }
        };
        match first {
            Lookup::Live(live) => {
                let active = live.lock().await.view.status.is_active();
                if !active {
                    return false;
                }
                return cancel_live_bg_job(live, false).await.is_ok();
            }
            Lookup::Starting(mut rx) => {
                let _ = rx.wait_for(|done| *done).await;
                return true;
            }
            Lookup::NotLive => {}
        }

        // Check if this job already finished and persisted a terminal metadata file.
        let jobs_dir = self.flint_native.bg_jobs_dir().to_path_buf();
        let meta_path = jobs_dir.join(format!("{}.json", sanitize_id_component(trimmed)));
        let already_terminal = std::fs::read_to_string(&meta_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<DaemonBackgroundJobView>(&raw).ok())
            .is_some_and(|view| !view.status.is_active());
        if already_terminal {
            return false;
        }

        // Re-check under the lock and either cancel the newly published job, wait on
        // a newly started spawn, or plant a pre-spawn tombstone (P1-10).
        let second = {
            let mut jobs = self.live_bg_jobs.lock().await;
            if let Some(live) = jobs.by_id.get(trimmed).cloned() {
                Lookup::Live(live)
            } else if let Some(rx) = jobs.starting_job_ids.get(trimmed).cloned() {
                jobs.pre_cancelled_job_ids.insert(trimmed.to_owned());
                Lookup::Starting(rx)
            } else {
                jobs.pre_cancelled_job_ids.insert(trimmed.to_owned());
                Lookup::NotLive
            }
        };
        match second {
            Lookup::Live(live) => {
                let active = live.lock().await.view.status.is_active();
                if !active {
                    return false;
                }
                cancel_live_bg_job(live, false).await.is_ok()
            }
            Lookup::Starting(mut rx) => {
                let _ = rx.wait_for(|done| *done).await;
                true
            }
            Lookup::NotLive => true,
        }
    }

    /// Releases inflight tracking and wakes the observer for `job_id` after
    /// `job_status(sessionId)` confirmed its pending wake prompt was retracted (N20).
    async fn notify_wake_retracted(&self, job_id: &str) {
        let mut jobs = self.live_bg_jobs.lock().await;
        jobs.inflight_wake_turns.remove(job_id);
        if let Some(tx) = jobs.wake_retract_senders.remove(job_id) {
            let _ = tx.send(true);
        }
    }

    /// Best-effort cancellation of the session's running wake jobs. Returns
    /// the IDs whose process trees were torn down. Used when a mission or
    /// delegation is cancelled so no orphaned process or wait survives.
    pub async fn cancel_session_wake_jobs(&self, session_id: &str) -> Vec<String> {
        let targets: Vec<(String, Arc<TokioMutex<LiveBackgroundJob>>)> = {
            let jobs = self.live_bg_jobs.lock().await;
            let mut targets = Vec::new();
            for (id, live) in jobs.by_id.iter() {
                let is_target = {
                    let view = live.lock().await.view.clone();
                    view.session_id == session_id
                        && view.wake_on_complete
                        && !view.dismissed
                        && view.status.is_active()
                };
                if is_target {
                    targets.push((id.clone(), Arc::clone(live)));
                }
            }
            targets
        };
        let mut cancelled = Vec::with_capacity(targets.len());
        for (id, live) in targets {
            // Teardown cancellation: the owning session is going away, so no
            // cancellation notice is injected for it.
            if cancel_live_bg_job(live, false).await.is_ok() {
                cancelled.push(id);
            }
        }
        cancelled
    }

    /// Retracts a terminal job's still-pending wakeup registration. Called when
    /// the owning session re-reads the finished job via `job_status`: the model
    /// already knows the outcome, so delivering the queued wake would only burn
    /// another turn. Atomic against wakeup dispatch — `WakeCommit::commit`
    /// holds `live_bg_jobs` through both the registry claim and the queue push,
    /// so a claim either completed before this revoke (the dedicated queue
    /// command retracts the parked prompt) or fails afterwards (nothing was
    /// enqueued).
    async fn revoke_terminal_wakeup(&self, job: &DaemonBackgroundJobView) {
        if job.status.is_active() || !job.wake_on_complete {
            return;
        }
        let mut jobs = self.live_bg_jobs.lock().await;
        if jobs.latest_wakeup.get(&BgWakeKey::new(job)) == Some(&job.id) {
            jobs.revoke_wakeup(&job.id);
        }
    }

    fn upgrade_router(&self) -> Option<Arc<DaemonRouter>> {
        self.router
            .read()
            .ok()
            .and_then(|guard| guard.as_ref().and_then(Weak::upgrade))
    }

    /// Dispatches a daemon JSON-RPC command when a live [`DaemonRouter`] is attached.
    /// Returns `Ok(None)` if no router is attached or if the command is not registered.
    async fn try_dispatch_command(
        &self,
        method: &str,
        params: Value,
    ) -> Result<Option<Value>, String> {
        let Some(router) = self.upgrade_router() else {
            return Ok(None);
        };
        let frame = router.dispatch(method, params, self.event_bus()).await;
        if let Some(error) = frame.error {
            if error.code == crate::ERR_METHOD_NOT_FOUND {
                return Ok(None);
            }
            return Err(error.message);
        }
        Ok(Some(frame.result.unwrap_or(Value::Null)))
    }
}

// ============================================================================
// OrchestrationBackend (worker_*, item_*, new_chat, board_post)
// ============================================================================

struct DaemonOrchestrationBackend {
    adapter: DaemonMcpRuntimeAdapter,
    workspace_root: PathBuf,
    project_workspace_id: Option<String>,
    is_assistant_workspace: bool,
    assistant_owner_ids: Vec<String>,
    owned_worker_ids: Arc<StdMutex<HashSet<String>>>,
    board_locks: StdMutex<HashMap<String, String>>,
}

impl DaemonOrchestrationBackend {
    fn new(
        adapter: DaemonMcpRuntimeAdapter,
        workspace_root: PathBuf,
        project_workspace_id: Option<String>,
        is_assistant_workspace: bool,
        assistant_owner_ids: Vec<String>,
    ) -> Self {
        Self {
            adapter,
            workspace_root,
            project_workspace_id,
            is_assistant_workspace,
            assistant_owner_ids,
            owned_worker_ids: Arc::new(StdMutex::new(HashSet::new())),
            board_locks: StdMutex::new(HashMap::new()),
        }
    }

    fn item_store(&self) -> ItemStore {
        self.adapter
            .flint_native
            .items_store()
            .clone()
            .for_workspace(self.workspace_root.clone())
    }

    async fn fetch_all_workers(
        adapter: &DaemonMcpRuntimeAdapter,
    ) -> Result<Vec<LocalWorkerRecord>, McpToolError> {
        if let Some(val) = adapter
            .try_dispatch_command("flint_worker_list", json!({}))
            .await
            .map_err(McpToolError::internal)?
        {
            let arr = val.as_array().cloned().unwrap_or_default();
            return Ok(arr
                .iter()
                .filter_map(LocalWorkerRecord::from_json)
                .collect());
        }
        let guard = adapter
            .fallback_workers
            .lock()
            .map_err(|_| McpToolError::internal("worker registry lock poisoned"))?;
        Ok(guard.clone())
    }

    async fn worker_in_scope(
        adapter: &DaemonMcpRuntimeAdapter,
        bound_root: &Path,
        project_workspace_id: Option<&str>,
        assistant_owner_ids: &[String],
        owned_worker_ids: &Arc<StdMutex<HashSet<String>>>,
        worker: &LocalWorkerRecord,
    ) -> bool {
        if owned_worker_ids
            .lock()
            .ok()
            .is_some_and(|ids| ids.contains(&worker.id))
        {
            return true;
        }
        if worker.id.starts_with("wrk_") && !assistant_owner_ids.is_empty() {
            let store = adapter.flint_native.super_agent_store().clone();
            let worker_id = worker.id.clone();
            let owner_ids = assistant_owner_ids.to_vec();
            let owned = tokio::task::spawn_blocking(move || {
                store
                    .get_worker(&worker_id)
                    .ok()
                    .flatten()
                    .is_some_and(|record| {
                        owner_ids.iter().any(|id| id == &record.lead_assistant_id)
                    })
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
            .filter(|p| !p.is_empty())
        else {
            return false;
        };
        scoped_workspace_root(
            &adapter.workspaces,
            bound_root,
            project_workspace_id,
            false,
            path,
        )
        .await
        .is_ok()
    }

    async fn scoped_worker(
        adapter: &DaemonMcpRuntimeAdapter,
        bound_root: &Path,
        project_workspace_id: Option<&str>,
        assistant_owner_ids: &[String],
        owned_worker_ids: &Arc<StdMutex<HashSet<String>>>,
        worker_id: &str,
    ) -> Result<LocalWorkerRecord, McpToolError> {
        let worker = Self::fetch_all_workers(adapter)
            .await?
            .into_iter()
            .find(|w| w.id == worker_id)
            .ok_or_else(|| McpToolError::not_found(format!("Worker not found: {worker_id}")))?;
        if !Self::worker_in_scope(
            adapter,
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

    // -- Collab Room relay (Phase 2, Lane 3) --------------------------------

    /// Dispatches a `collab_*` daemon RPC command registered by
    /// `collab_bridge::register_collab_commands`. Returns UNAVAILABLE when no
    /// Collab Room bridge is active (fail-closed handlers answer the same way).
    async fn collab_dispatch(
        adapter: &DaemonMcpRuntimeAdapter,
        method: &str,
        params: Value,
    ) -> Result<Value, McpToolError> {
        adapter
            .try_dispatch_command(method, params)
            .await
            .map_err(McpToolError::internal)?
            .ok_or_else(|| {
                McpToolError::unavailable("Flint Collab Room is not enabled on this host")
            })
    }

    /// Room-scope + tier guard: the room must exist AND this host must be an
    /// active member; when `caller_room_agent_id` is provided it must resolve to
    /// a mounted agent of THIS room (fail-closed), and `require_non_observe`
    /// additionally rejects L0 Observe callers for mutating actions.
    /// Cross-room isolation: the returned detail belongs to `room_id` only.
    async fn collab_room_guard(
        adapter: &DaemonMcpRuntimeAdapter,
        room_id: &str,
        caller_room_agent_id: Option<&str>,
        require_non_observe: bool,
    ) -> Result<Value, McpToolError> {
        let rooms = Self::collab_dispatch(adapter, "collab_list_rooms", json!({})).await?;
        let joined = rooms
            .as_array()
            .is_some_and(|arr| {
                arr.iter().any(|room| {
                    room.get("roomId").and_then(Value::as_str) == Some(room_id)
                })
            });
        if !joined {
            return Err(McpToolError::forbidden(format!(
                "Room {room_id} does not exist or this host is not an active member"
            )));
        }
        let detail = Self::collab_dispatch(
            adapter,
            "collab_get_room",
            json!({ "roomId": room_id, "limit": 1 }),
        )
        .await?;
        if let Some(caller) = caller_room_agent_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let Some(agent) = Self::find_mounted_agent(&detail, caller) else {
                return Err(McpToolError::forbidden(format!(
                    "Caller identity {caller} is not a mounted agent of room {room_id}"
                )));
            };
            if require_non_observe
                && agent.get("accessTier").and_then(Value::as_str) == Some("observe")
            {
                return Err(McpToolError::forbidden(format!(
                    "Mounted agent {caller} runs at L0 Observe and may not perform this action"
                )));
            }
        }
        Ok(detail)
    }

    fn find_mounted_agent<'a>(detail: &'a Value, room_agent_id: &str) -> Option<&'a Value> {
        detail
            .get("members")?
            .as_array()?
            .iter()
            .filter_map(|member| member.get("mountedAgents")?.as_array())
            .flatten()
            .find(|agent| agent.get("roomAgentId").and_then(Value::as_str) == Some(room_agent_id))
    }

    /// Selective timeline projection: no room ids beyond the requested room,
    /// no relay routing metadata, no crypto material — room views never carry
    /// private keys, and this keeps it that way by construction.
    fn collab_project_event(item: &Value) -> Value {
        json!({
            "eventId": item.get("eventId"),
            "kind": item.get("kind"),
            "threadId": item.get("threadId"),
            "senderDeviceId": item.get("senderDeviceId"),
            "hlc": item.get("hlc"),
            "epoch": item.get("epoch"),
            "degraded": item.get("degraded"),
            "receivedAt": item.get("receivedAt"),
            "payload": item.get("payload"),
        })
    }

    /// Resolves the display name for a posted message: explicit override first,
    /// then the mounted agent's display name for the caller identity.
    fn collab_display_name(
        detail: &Value,
        override_name: Option<&str>,
        caller_room_agent_id: Option<&str>,
    ) -> Option<String> {
        if let Some(name) = override_name.map(str::trim).filter(|s| !s.is_empty()) {
            return Some(name.to_string());
        }
        let caller = caller_room_agent_id?.trim();
        if caller.is_empty() {
            return None;
        }
        Self::find_mounted_agent(detail, caller)?
            .get("displayName")
            .and_then(Value::as_str)
            .map(str::to_string)
    }
}

impl OrchestrationBackend for DaemonOrchestrationBackend {
    fn worker_start(&self, request: WorkerStartRequest) -> Result<WorkerView, McpToolError> {
        let adapter = self.adapter.clone();
        let bound_root = self.workspace_root.clone();
        let project_workspace_id = self.project_workspace_id.clone();
        let is_assistant_workspace = self.is_assistant_workspace;
        let owned_worker_ids = Arc::clone(&self.owned_worker_ids);

        let requested_root = request.worktree_path.or(request.workspace_root);
        let prompt = (!request.prompt.trim().is_empty()).then_some(request.prompt.clone());
        let title = if request.title.trim().is_empty() {
            request.prompt.clone()
        } else {
            request.title
        };
        let item_id = request.item_id;
        let branch = request.branch.or(request.base_ref);
        let engine = request.engine;
        let model = request.model;
        let isolate = request.isolate;
        let cargo_exclusive = request.cargo_exclusive;

        let worker = block_on_daemon(async move {
            let root = match requested_root.as_deref() {
                Some(raw) => {
                    scoped_workspace_root(
                        &adapter.workspaces,
                        &bound_root,
                        project_workspace_id.as_deref(),
                        is_assistant_workspace,
                        raw,
                    )
                    .await?
                }
                None => bound_root,
            };
            let root_str = root.to_string_lossy().into_owned();

            if let Some(val) = adapter
                .try_dispatch_command(
                    "flint_worker_dispatch",
                    json!({
                        "request": {
                            "title": title,
                            "prompt": prompt,
                            "itemId": item_id,
                            "worktreePath": root_str,
                            "branch": branch,
                            "engine": engine,
                            "isolate": isolate,
                        }
                    }),
                )
                .await
                .map_err(McpToolError::internal)?
            {
                let mut record = LocalWorkerRecord::from_json(&val).ok_or_else(|| {
                    McpToolError::internal("flint_worker_dispatch returned malformed worker view")
                })?;
                record.model = model;
                record.cargo_exclusive = cargo_exclusive;
                return Ok(record);
            }

            let now = Utc::now().to_rfc3339();
            let record = LocalWorkerRecord {
                id: format!("wrk_{}", Uuid::new_v4().simple()),
                item_id,
                title,
                status: WorkerStatus::Starting,
                session_id: None,
                worktree_path: Some(root_str),
                branch,
                engine: engine.unwrap_or_else(|| "Standard".to_string()),
                model,
                last_report: prompt,
                started_at: now.clone(),
                updated_at: now,
                cargo_exclusive,
            };
            {
                let mut guard = adapter
                    .fallback_workers
                    .lock()
                    .map_err(|_| McpToolError::internal("worker registry lock poisoned"))?;
                guard.push(record.clone());
            }
            adapter.emit_event(
                WORKER_UPDATED_EVENT,
                serde_json::to_value(record.clone().into_view()).unwrap_or(Value::Null),
            );
            Ok(record)
        })??;

        if let Ok(mut owned) = owned_worker_ids.lock() {
            owned.insert(worker.id.clone());
        }
        Ok(worker.into_view())
    }

    fn worker_send(&self, request: WorkerSendRequest) -> Result<WorkerView, McpToolError> {
        let adapter = self.adapter.clone();
        let worker_id = request.worker_id.clone();
        let content = request.content;
        let bound_root = self.workspace_root.clone();
        let project_workspace_id = self.project_workspace_id.clone();
        let assistant_owner_ids = self.assistant_owner_ids.clone();
        let owned_worker_ids = Arc::clone(&self.owned_worker_ids);

        let worker = block_on_daemon(async move {
            Self::scoped_worker(
                &adapter,
                &bound_root,
                project_workspace_id.as_deref(),
                &assistant_owner_ids,
                &owned_worker_ids,
                &worker_id,
            )
            .await?;

            if let Some(val) = adapter
                .try_dispatch_command(
                    "flint_worker_steer",
                    json!({
                        "request": {
                            "workerId": worker_id,
                            "content": content,
                        }
                    }),
                )
                .await
                .map_err(McpToolError::internal)?
            {
                let accepted = val.as_bool().unwrap_or(false);
                if !accepted {
                    return Err(McpToolError::not_found(format!(
                        "Worker not found or not running: {worker_id}"
                    )));
                }
                return Self::scoped_worker(
                    &adapter,
                    &bound_root,
                    project_workspace_id.as_deref(),
                    &assistant_owner_ids,
                    &owned_worker_ids,
                    &worker_id,
                )
                .await;
            }

            let mut updated: Option<LocalWorkerRecord> = None;
            {
                let mut guard = adapter
                    .fallback_workers
                    .lock()
                    .map_err(|_| McpToolError::internal("worker registry lock poisoned"))?;
                for worker in guard.iter_mut() {
                    if worker.id == worker_id {
                        if worker.status.is_terminal() {
                            return Err(McpToolError::not_found(format!(
                                "Worker not found or not running: {worker_id}"
                            )));
                        }
                        worker.status = WorkerStatus::Working;
                        worker.last_report = Some(content.clone());
                        worker.updated_at = Utc::now().to_rfc3339();
                        updated = Some(worker.clone());
                        break;
                    }
                }
            }
            let record = updated
                .ok_or_else(|| McpToolError::not_found(format!("Worker not found: {worker_id}")))?;
            adapter.emit_event(
                WORKER_UPDATED_EVENT,
                serde_json::to_value(record.clone().into_view()).unwrap_or(Value::Null),
            );
            Ok(record)
        })??;

        Ok(worker.into_view())
    }

    fn worker_list(&self, filter: WorkerListFilter) -> Result<Vec<WorkerView>, McpToolError> {
        let adapter = self.adapter.clone();
        let bound_root = self.workspace_root.clone();
        let project_workspace_id = self.project_workspace_id.clone();
        let assistant_owner_ids = self.assistant_owner_ids.clone();
        let owned_worker_ids = Arc::clone(&self.owned_worker_ids);

        let workers = block_on_daemon(async move {
            let mut scoped = Vec::new();
            for worker in Self::fetch_all_workers(&adapter).await? {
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
                if Self::worker_in_scope(
                    &adapter,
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
            Ok::<_, McpToolError>(scoped)
        })??;

        Ok(workers
            .into_iter()
            .map(LocalWorkerRecord::into_view)
            .collect())
    }

    fn worker_read(&self, request: WorkerReadRequest) -> Result<WorkerReadResponse, McpToolError> {
        let adapter = self.adapter.clone();
        let worker_id = request.worker_id.clone();
        let bound_root = self.workspace_root.clone();
        let project_workspace_id = self.project_workspace_id.clone();
        let assistant_owner_ids = self.assistant_owner_ids.clone();
        let owned_worker_ids = Arc::clone(&self.owned_worker_ids);

        let worker = block_on_daemon(async move {
            Self::scoped_worker(
                &adapter,
                &bound_root,
                project_workspace_id.as_deref(),
                &assistant_owner_ids,
                &owned_worker_ids,
                &worker_id,
            )
            .await
        })??;

        let raw_transcript = worker.last_report.clone().unwrap_or_default();
        let (transcript, transcript_truncated) = match request.tail {
            Some(tail) if tail > 0 => {
                let lines: Vec<&str> = raw_transcript.lines().collect();
                if lines.len() > tail {
                    (lines[lines.len() - tail..].join("\n"), true)
                } else {
                    (raw_transcript, false)
                }
            }
            _ => (raw_transcript, false),
        };
        Ok(WorkerReadResponse {
            worker: worker.into_view(),
            transcript,
            transcript_truncated,
        })
    }

    fn worker_stop(&self, request: WorkerStopRequest) -> Result<WorkerView, McpToolError> {
        let adapter = self.adapter.clone();
        let worker_id = request.worker_id.clone();
        let reason = request.reason;
        let bound_root = self.workspace_root.clone();
        let project_workspace_id = self.project_workspace_id.clone();
        let assistant_owner_ids = self.assistant_owner_ids.clone();
        let owned_worker_ids = Arc::clone(&self.owned_worker_ids);

        let worker = block_on_daemon(async move {
            Self::scoped_worker(
                &adapter,
                &bound_root,
                project_workspace_id.as_deref(),
                &assistant_owner_ids,
                &owned_worker_ids,
                &worker_id,
            )
            .await?;

            if let Some(val) = adapter
                .try_dispatch_command(
                    "flint_worker_stop",
                    json!({
                        "request": {
                            "workerId": worker_id,
                            "reason": reason,
                        }
                    }),
                )
                .await
                .map_err(McpToolError::internal)?
            {
                let stopped = val.as_bool().unwrap_or(false);
                if !stopped {
                    return Err(McpToolError::not_found(format!(
                        "Worker not found or already terminal: {worker_id}"
                    )));
                }
                return Self::scoped_worker(
                    &adapter,
                    &bound_root,
                    project_workspace_id.as_deref(),
                    &assistant_owner_ids,
                    &owned_worker_ids,
                    &worker_id,
                )
                .await;
            }

            let mut updated: Option<LocalWorkerRecord> = None;
            {
                let mut guard = adapter
                    .fallback_workers
                    .lock()
                    .map_err(|_| McpToolError::internal("worker registry lock poisoned"))?;
                for worker in guard.iter_mut() {
                    if worker.id == worker_id {
                        if worker.status.is_terminal() {
                            return Err(McpToolError::not_found(format!(
                                "Worker not found or already terminal: {worker_id}"
                            )));
                        }
                        worker.status = WorkerStatus::Stopped;
                        if let Some(note) = reason.as_deref().filter(|s| !s.trim().is_empty()) {
                            worker.last_report = Some(note.to_string());
                        }
                        worker.updated_at = Utc::now().to_rfc3339();
                        updated = Some(worker.clone());
                        break;
                    }
                }
            }
            let record = updated
                .ok_or_else(|| McpToolError::not_found(format!("Worker not found: {worker_id}")))?;
            adapter.emit_event(
                WORKER_UPDATED_EVENT,
                serde_json::to_value(record.clone().into_view()).unwrap_or(Value::Null),
            );
            Ok(record)
        })??;

        Ok(worker.into_view())
    }

    fn item_add(&self, request: ItemAddRequest) -> Result<ItemView, McpToolError> {
        let store = self.item_store();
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
        self.adapter.emit_event(
            ITEM_UPDATED,
            serde_json::to_value(&detail.item).unwrap_or(Value::Null),
        );
        Ok(map_item_view(detail.item))
    }

    fn item_show(&self, key: ItemKey) -> Result<ItemDetailView, McpToolError> {
        let store = self.item_store();
        let is_mission_id = matches!(&key, ItemKey::Id(id) if id.trim().starts_with("msn_"));
        let mission_id_hint = match &key {
            ItemKey::Id(id) => id.trim().to_string(),
            ItemKey::Number(_) => String::new(),
        };
        let detail = store.get(&map_item_key(key)).map_err(|error| {
            let mapped = map_store_error(error, None);
            if is_mission_id {
                McpToolError::invalid_params(format!(
                    "{} — `{mission_id_hint}` looks like a Super Agent mission ID; call `super_agent_overview(missionId=\"{mission_id_hint}\")` instead",
                    mapped.message
                ))
            } else {
                mapped
            }
        })?;
        Ok(ItemDetailView {
            item: map_item_view(detail.item),
            events: detail.events.into_iter().map(map_item_event).collect(),
        })
    }

    fn item_list(&self, filter: ItemListFilter) -> Result<Vec<ItemSummary>, McpToolError> {
        let store = self.item_store();
        let items = store
            .list(filter.all)
            .map_err(|error| map_store_error(error, None))?;
        let mut summaries: Vec<ItemSummary> = items
            .into_iter()
            .filter(|item| match filter.status.as_deref() {
                Some(status) => item.status.to_string() == status,
                None => true,
            })
            .map(map_item_summary)
            .collect();
        if let Some(limit) = filter.limit {
            summaries.truncate(limit as usize);
        }
        Ok(summaries)
    }

    fn item_comment(&self, request: ItemCommentRequest) -> Result<ItemEventView, McpToolError> {
        let store = self.item_store();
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
        if let Ok(detail) = store.get(&key) {
            self.adapter.emit_event(
                ITEM_UPDATED,
                serde_json::to_value(&detail.item).unwrap_or(Value::Null),
            );
        }
        Ok(map_item_event(event))
    }

    fn item_set(&self, request: ItemSetRequest) -> Result<ItemView, McpToolError> {
        let store = self.item_store();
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
        self.adapter.emit_event(
            ITEM_UPDATED,
            serde_json::to_value(&detail.item).unwrap_or(Value::Null),
        );
        Ok(map_item_view(detail.item))
    }

    fn item_done(&self, request: ItemCloseRequest) -> Result<ItemView, McpToolError> {
        let store = self.item_store();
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
        self.adapter.emit_event(
            ITEM_UPDATED,
            serde_json::to_value(&detail.item).unwrap_or(Value::Null),
        );
        Ok(map_item_view(detail.item))
    }

    fn item_cancel(&self, request: ItemCloseRequest) -> Result<ItemView, McpToolError> {
        let store = self.item_store();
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
        self.adapter.emit_event(
            ITEM_UPDATED,
            serde_json::to_value(&detail.item).unwrap_or(Value::Null),
        );
        Ok(map_item_view(detail.item))
    }

    fn new_chat(&self, request: NewChatRequest) -> Result<NewChatResponse, McpToolError> {
        let adapter = self.adapter.clone();
        let bound_root = self.workspace_root.clone();
        let project_workspace_id = self.project_workspace_id.clone();
        let is_assistant_workspace = self.is_assistant_workspace;
        let requested_root = request.workspace_root;
        let title = request
            .title
            .unwrap_or_else(|| "Flint Handoff Chat".to_string());
        let agent_type = request.agent_id.unwrap_or_else(|| "Standard".to_string());
        let handoff = request.handoff;

        let session_id = block_on_daemon(async move {
            let resolved_root = match requested_root.as_deref().map(str::trim) {
                Some(raw) if !raw.is_empty() => {
                    scoped_workspace_root(
                        &adapter.workspaces,
                        &bound_root,
                        project_workspace_id.as_deref(),
                        is_assistant_workspace,
                        raw,
                    )
                    .await?
                }
                _ => bound_root,
            };
            let workspace_path = resolved_root.to_string_lossy().into_owned();
            let workspace_id = adapter
                .workspaces
                .find_workspace_by_path(&workspace_path)
                .await
                .map(|ws| ws.id);

            if let Some(created) = adapter
                .try_dispatch_command(
                    "create_session",
                    json!({
                        "request": {
                            "sessionName": title,
                            "agentType": agent_type,
                            "workspacePath": workspace_path,
                            "workspaceId": workspace_id,
                            "source": "mcp_new_chat",
                        }
                    }),
                )
                .await
                .map_err(McpToolError::internal)?
            {
                if let Some(sid) = created
                    .get("sessionId")
                    .or_else(|| created.get("session_id"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                {
                    return Ok::<String, McpToolError>(sid.to_string());
                }
            }

            let sid = format!("sess_{}", Uuid::new_v4().simple());
            adapter.emit_event(
                "agentic://session-created",
                json!({
                    "sessionId": sid,
                    "sessionName": title,
                    "agentType": agent_type,
                    "workspacePath": workspace_path,
                    "workspaceId": workspace_id,
                }),
            );
            Ok(sid)
        })??;

        Ok(NewChatResponse {
            session_id,
            handoff_path: None,
            summary: handoff,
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
            post_id: format!("post_{}", Uuid::new_v4().simple()),
            board_id: request.board_id,
            element: request.element,
            round: request.round,
            target_element: request.target_element,
            lock_acquired,
        })
    }

    // -- Collab Room relay primitives (Phase 2, Lane 3) ---------------------

    fn collab_read_feed(&self, request: CollabReadFeedRequest) -> Result<Value, McpToolError> {
        let adapter = self.adapter.clone();
        block_on_daemon(async move {
            let room_id = request.room_id.clone();
            Self::collab_room_guard(
                &adapter,
                &room_id,
                request.caller_room_agent_id.as_deref(),
                false,
            )
            .await?;
            let detail_name = Self::collab_dispatch(&adapter, "collab_list_rooms", json!({}))
                .await
                .ok()
                .and_then(|rooms| {
                    rooms
                        .as_array()?
                        .iter()
                        .find(|room| room.get("roomId").and_then(Value::as_str) == Some(&room_id))
                        .and_then(|room| room.get("name"))
                        .cloned()
                });
            let limit = request.limit.unwrap_or(200).clamp(1, 500) as usize;
            let fetched = Self::collab_dispatch(
                &adapter,
                "collab_get_room",
                json!({
                    "roomId": room_id,
                    "threadId": request.thread_id,
                    "limit": limit,
                }),
            )
            .await?;
            // `collab_get_room` returns the timeline in chronological ASC order
            // (journal projects the newest DESC window back to ASC).
            let timeline = fetched
                .get("timeline")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let start = request
                .since_event_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|since| {
                    timeline
                        .iter()
                        .position(|event| {
                            event.get("eventId").and_then(Value::as_str) == Some(since)
                        })
                        .map(|position| position + 1)
                        .unwrap_or(0)
                })
                .unwrap_or(0);
            let window: Vec<Value> = timeline.into_iter().skip(start).collect();
            let truncated = window.len() > limit;
            let events: Vec<Value> = window
                .iter()
                .rev()
                .take(limit)
                .rev()
                .map(|event| Self::collab_project_event(event))
                .collect();
            Ok(json!({
                "roomId": room_id,
                "name": detail_name,
                "threadId": request.thread_id,
                "events": events,
                "truncated": truncated,
                "items": fetched.get("items").cloned().unwrap_or(json!([])),
                "artifacts": fetched.get("artifacts").cloned().unwrap_or(json!([])),
                "handoffs": fetched.get("handoffs").cloned().unwrap_or(json!([])),
                "autopilot": fetched.get("autopilot").cloned().unwrap_or(Value::Null),
            }))
        })?
    }

    fn collab_post(&self, request: CollabPostRequest) -> Result<Value, McpToolError> {
        let adapter = self.adapter.clone();
        block_on_daemon(async move {
            let room_id = request.room_id.clone();
            let detail = Self::collab_room_guard(
                &adapter,
                &room_id,
                request.caller_room_agent_id.as_deref(),
                false,
            )
            .await?;
            let display_name = Self::collab_display_name(
                &detail,
                request.sender_display_name.as_deref(),
                request.caller_room_agent_id.as_deref(),
            );
            let caller_agent_id = request
                .caller_room_agent_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let item = Self::collab_dispatch(
                &adapter,
                "collab_send_message",
                json!({
                    "roomId": room_id,
                    "threadId": request.thread_id,
                    "bodyMarkdown": request.body_markdown,
                    "mentions": request.mentions,
                    "replyToEventId": request.reply_to_event_id,
                    "senderDisplayName": display_name,
                    "senderRole": "agent",
                    "senderAgentId": caller_agent_id,
                }),
            )
            .await?;
            Ok(Self::collab_project_event(&item))
        })?
    }

    fn collab_item_update(&self, request: CollabItemUpdateRequest) -> Result<Value, McpToolError> {
        let adapter = self.adapter.clone();
        block_on_daemon(async move {
            let room_id = request.room_id.clone();
            Self::collab_room_guard(
                &adapter,
                &room_id,
                request.caller_room_agent_id.as_deref(),
                true,
            )
            .await?;
            let action = request
                .action
                .ok_or_else(|| McpToolError::invalid_params("action is required"))?;
            let action_str = match action {
                CollabItemAction::Add => "add",
                CollabItemAction::Assign => "assign",
                CollabItemAction::Status => "status",
                CollabItemAction::Comment => "comment",
                CollabItemAction::Close => "close",
            };
            let item = Self::collab_dispatch(
                &adapter,
                "collab_item_op",
                json!({
                    "roomId": room_id,
                    "action": action_str,
                    "itemId": request.item_id,
                    "title": request.title,
                    "status": request.status,
                    "assignee": request.assignee,
                    "note": request.note,
                }),
            )
            .await?;
            Ok(item)
        })?
    }

    fn collab_publish_artifact(
        &self,
        request: CollabPublishArtifactRequest,
    ) -> Result<Value, McpToolError> {
        let adapter = self.adapter.clone();
        block_on_daemon(async move {
            let room_id = request.room_id.clone();
            Self::collab_room_guard(
                &adapter,
                &room_id,
                request.caller_room_agent_id.as_deref(),
                true,
            )
            .await?;
            let artifact = Self::collab_dispatch(
                &adapter,
                "collab_publish_artifact",
                json!({
                    "roomId": room_id,
                    "workspaceId": request.workspace_id,
                    "threadId": request.thread_id,
                    "summary": request.summary,
                    "autoCommit": request.auto_commit,
                    "pushBranch": request.push_branch,
                }),
            )
            .await?;
            Ok(artifact)
        })?
    }

    fn collab_handoff(&self, request: CollabHandoffRequest) -> Result<Value, McpToolError> {
        let adapter = self.adapter.clone();
        block_on_daemon(async move {
            let room_id = request.room_id.clone();
            Self::collab_room_guard(
                &adapter,
                &room_id,
                request.caller_room_agent_id.as_deref(),
                true,
            )
            .await?;
            let view = Self::collab_dispatch(
                &adapter,
                "collab_handoff_dispatch",
                json!({
                    "roomId": room_id,
                    "autopilotRunId": request.autopilot_run_id,
                    "targetAgentId": request.target_agent_id,
                    "objective": request.objective,
                    "expectedAction": request.expected_action,
                    "doneCriteria": request.done_criteria,
                    "artifactRefs": request.artifact_refs,
                    "summary": request.summary,
                }),
            )
            .await?;
            Ok(view)
        })?
    }

    fn collab_yield_to_human(
        &self,
        request: CollabYieldToHumanRequest,
    ) -> Result<Value, McpToolError> {
        let adapter = self.adapter.clone();
        block_on_daemon(async move {
            let room_id = request.room_id.clone();
            let detail = Self::collab_room_guard(
                &adapter,
                &room_id,
                request.caller_room_agent_id.as_deref(),
                false,
            )
            .await?;
            // Prefer the explicitly requested run; otherwise pause the room's
            // currently running Autopilot run (if any).
            let run_id = request
                .autopilot_run_id
                .clone()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    let autopilot = detail.get("autopilot")?;
                    if autopilot.get("status").and_then(Value::as_str) != Some("running") {
                        return None;
                    }
                    autopilot
                        .get("autopilotRunId")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                });
            let autopilot = match run_id {
                Some(run_id) => Some(
                    Self::collab_dispatch(
                        &adapter,
                        "collab_autopilot_control",
                        json!({
                            "roomId": room_id,
                            "action": "pause",
                            "autopilotRunId": run_id,
                        }),
                    )
                    .await?,
                ),
                None => None,
            };
            let display_name = Self::collab_display_name(
                &detail,
                None,
                request.caller_room_agent_id.as_deref(),
            );
            let mut body = String::from("⏸ **需要人类决策(Autopilot 已暂停)**\n\n");
            body.push_str(&format!(
                "原因:{}\n",
                truncate_chars(&request.reason, 4_000)
            ));
            if !request.blocking_questions.is_empty() {
                body.push_str("\n待确认问题:\n");
                for question in request.blocking_questions.iter().take(20) {
                    body.push_str(&format!("- {}\n", truncate_chars(question, 1_000)));
                }
            }
            if !request.suggested_options.is_empty() {
                body.push_str("\n建议选项:\n");
                for option in request.suggested_options.iter().take(20) {
                    body.push_str(&format!("- {}\n", truncate_chars(option, 1_000)));
                }
            }
            let caller_agent_id = request
                .caller_room_agent_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let message = Self::collab_dispatch(
                &adapter,
                "collab_send_message",
                json!({
                    "roomId": room_id,
                    "bodyMarkdown": body,
                    "senderDisplayName": display_name,
                    "senderRole": "agent",
                    "senderAgentId": caller_agent_id,
                }),
            )
            .await?;
            Ok(json!({
                "roomId": room_id,
                "pausedAutopilot": autopilot.is_some(),
                "autopilot": autopilot,
                "message": Self::collab_project_event(&message),
            }))
        })?
    }
}

// ============================================================================
// BackgroundJobBackend (job_start, job_status, job_list, job_cancel)
// ============================================================================

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartJobRequest {
    session_id: String,
    #[serde(default, alias = "workspace_path")]
    workspace_path: String,
    title: String,
    command: String,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default, alias = "on_complete_prompt")]
    on_complete_prompt: Option<String>,
    #[serde(default = "default_wake_on_complete", alias = "wake_on_complete")]
    wake_on_complete: bool,
    #[serde(default, alias = "shell")]
    shell: Option<String>,
}

fn default_wake_on_complete() -> bool {
    true
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListJobsRequest {
    #[serde(default, alias = "session_id")]
    session_id: Option<String>,
    #[serde(default, alias = "workspace_path")]
    workspace_path: Option<String>,
    #[serde(default, alias = "include_dismissed")]
    include_dismissed: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadJobRequest {
    #[serde(alias = "job_id")]
    job_id: String,
    #[serde(default, alias = "tail_lines")]
    tail_lines: Option<usize>,
    // Caller's own session: when it matches the job's session and the job is
    // terminal, its queued wakeup notification is retracted (stale-wake denoise).
    #[serde(default, alias = "session_id")]
    session_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JobTargetRequest {
    #[serde(alias = "job_id")]
    job_id: String,
}

struct DaemonBackgroundJobBackend {
    adapter: DaemonMcpRuntimeAdapter,
    workspace_root: PathBuf,
}

fn persist_bg_job_view(jobs_dir: &Path, view: &DaemonBackgroundJobView) {
    let meta_path = jobs_dir.join(format!("{}.json", sanitize_id_component(&view.id)));
    if let Ok(val) = serde_json::to_value(view) {
        let _ = atomic_write_json(&meta_path, &val);
    }
}

// A preview retains only enough bytes for MAX_BG_JOB_LINE_CHARS Unicode
// scalars. On Windows, native tools and PowerShell 5.1 parse-time errors emit
// the OEM/ANSI code page (e.g. GBK/CP936) before UTF-8 init runs; decode those
// cleanly instead of emitting replacement characters.
const BG_JOB_PREFIX_BYTES: usize = 4 * MAX_BG_JOB_LINE_CHARS;

#[cfg(windows)]
fn decode_windows_code_page(bytes: &[u8], code_page: u32, strict: bool) -> Option<String> {
    if bytes.is_empty() || bytes.len() > i32::MAX as usize {
        return None;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn MultiByteToWideChar(
            code_page: u32,
            dw_flags: u32,
            lp_multi_byte_str: *const u8,
            cb_multi_byte: i32,
            lp_wide_char_str: *mut u16,
            cch_wide_char: i32,
        ) -> i32;
    }
    const MB_ERR_INVALID_CHARS: u32 = 0x0000_0008;
    let flags = if strict { MB_ERR_INVALID_CHARS } else { 0 };
    let src_len = bytes.len() as i32;
    // SAFETY: `bytes` is a valid slice of `src_len` bytes; passing null output with 0 length
    // queries the required UTF-16 buffer size without writing memory.
    let wide_len = unsafe {
        MultiByteToWideChar(
            code_page,
            flags,
            bytes.as_ptr(),
            src_len,
            std::ptr::null_mut(),
            0,
        )
    };
    if wide_len <= 0 {
        return None;
    }
    let mut wide = vec![0u16; wide_len as usize];
    // SAFETY: `wide` is allocated with exactly `wide_len` `u16` elements as returned above.
    let written = unsafe {
        MultiByteToWideChar(
            code_page,
            flags,
            bytes.as_ptr(),
            src_len,
            wide.as_mut_ptr(),
            wide_len,
        )
    };
    if written <= 0 {
        return None;
    }
    wide.truncate(written as usize);
    Some(String::from_utf16_lossy(&wide))
}

fn decode_bg_job_bytes(bytes: &[u8]) -> std::borrow::Cow<'_, str> {
    if let Ok(valid) = std::str::from_utf8(bytes) {
        return std::borrow::Cow::Borrowed(valid);
    }
    #[cfg(windows)]
    {
        const CP_ACP: u32 = 0;
        const CP_OEMCP: u32 = 1;
        if let Some(decoded) = decode_windows_code_page(bytes, CP_OEMCP, true)
            .or_else(|| decode_windows_code_page(bytes, CP_ACP, true))
            .or_else(|| decode_windows_code_page(bytes, CP_OEMCP, false))
            .or_else(|| decode_windows_code_page(bytes, CP_ACP, false))
        {
            return std::borrow::Cow::Owned(decoded);
        }
    }
    String::from_utf8_lossy(bytes)
}

fn bg_job_line_preview(bytes: &[u8]) -> String {
    let text = decode_bg_job_bytes(bytes);
    strip_ansi_codes(&truncate_chars(
        text.trim_end_matches('\r'),
        MAX_BG_JOB_LINE_CHARS,
    ))
}

fn read_tail_lines_from_file(path: &Path, max_lines: usize) -> Vec<String> {
    use std::io::{Read, Seek, SeekFrom};

    // Historical logs and new raw logs can contain arbitrarily long lines.
    // Scan backwards for delimiters, then read only the selected prefixes.
    let read = || -> std::io::Result<Vec<String>> {
        let mut file = std::fs::File::open(path)?;
        let size = file.seek(SeekFrom::End(0))?;
        let limit = max_lines.min(MAX_BG_JOB_TAIL_LINES);
        if size == 0 || limit == 0 {
            return Ok(Vec::new());
        }
        let mut ranges = Vec::with_capacity(limit);
        let mut buf = vec![0; BG_JOB_PIPE_CHUNK_BYTES];
        let mut pos = size;
        let mut end = size;
        'scan: while pos != 0 {
            let n = pos.min(buf.len() as u64) as usize;
            pos -= n as u64;
            file.seek(SeekFrom::Start(pos))?;
            file.read_exact(&mut buf[..n])?;
            for (i, &b) in buf[..n].iter().enumerate().rev() {
                if b == b'\n' {
                    let newline = pos + i as u64;
                    if newline + 1 < size {
                        ranges.push((newline + 1, end));
                        if ranges.len() == limit {
                            break 'scan;
                        }
                    }
                    end = newline;
                }
            }
        }
        if ranges.len() < limit {
            ranges.push((0, end));
        }
        let mut lines = Vec::with_capacity(ranges.len());
        buf.resize(BG_JOB_PREFIX_BYTES, 0);
        for (start, end) in ranges.into_iter().rev() {
            let n = (end - start).min(buf.len() as u64) as usize;
            file.seek(SeekFrom::Start(start))?;
            file.read_exact(&mut buf[..n])?;
            lines.push(bg_job_line_preview(&buf[..n]));
        }
        Ok(lines)
    };
    read().unwrap_or_default()
}

fn strip_ansi_codes(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            if matches!(chars.peek(), Some('[')) {
                chars.next();
                for c in chars.by_ref() {
                    if ('@'..='~').contains(&c) {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(ch);
    }
    out
}

fn format_bg_elapsed(elapsed: Duration) -> String {
    let secs = elapsed.as_secs();
    let hours = secs / 3600;
    let mins = (secs % 3600) / 60;
    let rem = secs % 60;
    if hours > 0 {
        format!("{hours}h {mins:02}m {rem:02}s")
    } else if mins > 0 {
        format!("{mins}m {rem:02}s")
    } else {
        format!("{rem}s")
    }
}

fn build_bg_wakeup_display_summary(job: &DaemonBackgroundJobView, elapsed: Duration) -> String {
    let duration = format_bg_elapsed(elapsed);
    match job.status {
        BackgroundJobStatus::Completed => {
            format!("后台任务已完成：{}（{}）", job.title, duration)
        }
        BackgroundJobStatus::Failed => {
            let exit = job
                .exit_code
                .map(|c| format!("exit {c}"))
                .unwrap_or_else(|| "失败".to_string());
            format!("后台任务执行失败：{}（{}，{}）", job.title, exit, duration)
        }
        BackgroundJobStatus::Cancelled => format!("后台任务已停止：{}", job.title),
        BackgroundJobStatus::Running => format!("后台任务更新：{}", job.title),
    }
}

fn build_bg_wakeup_prompt(
    job: &DaemonBackgroundJobView,
    tail_lines: &[String],
    elapsed: Duration,
) -> String {
    let header = match job.status {
        BackgroundJobStatus::Completed => "[Flint Background Job Completed]",
        BackgroundJobStatus::Failed => "[Flint Background Job Failed]",
        BackgroundJobStatus::Cancelled => "[Flint Background Job Cancelled]",
        BackgroundJobStatus::Running => "[Flint Background Job Update]",
    };
    let exit_str = job
        .exit_code
        .map(|code| code.to_string())
        .unwrap_or_else(|| "unknown".to_string());
    let mut out = format!(
        "{header}\n\
         Title: {title}\n\
         Job ID: {id}\n\
         Status: {status} (exit code: {exit_str}, duration: {duration})\n\
         Log file: {log_path}\n",
        title = job.title,
        id = job.id,
        status = job.status.as_str(),
        duration = format_bg_elapsed(elapsed),
        log_path = job.log_path,
    );
    if !tail_lines.is_empty() {
        out.push_str("\nRecent output (tail):\n```\n");
        for line in tail_lines {
            out.push_str(line);
            out.push('\n');
        }
        out.push_str("```\n");
    }
    if let Some(prompt) = job
        .on_complete_prompt
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        out.push_str("\nFollow-up instruction:\n");
        out.push_str(prompt);
        out.push('\n');
    }
    out.push_str(
        "\nHandle this background job completion naturally for the user (report the outcome concisely, and carry out the follow-up instruction if any). Do not echo the bracketed header verbatim.",
    );
    out
}

// The wrapper is pure string formatting and must also exist on non-Windows
// hosts: `BgJobShell::resolve` type-checks the PowerShell branch everywhere.
fn powershell_bg_command(command: &str) -> String {
    // Set encoding before fetching the writers: changing it resets Console.Out.
    // Leave the command last to preserve PowerShell's exit semantics.
    format!(
        "$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); \
         & {{ foreach ($stream in @('Out','Error')) {{ \
             $handle = if ($stream -eq 'Out') {{ [Console]::OpenStandardOutput() }} \
                       else {{ [Console]::OpenStandardError() }}; \
             $writer = [IO.StreamWriter]::new($handle, $OutputEncoding); \
             $writer.AutoFlush = $true; \
             if ($stream -eq 'Out') {{ [Console]::SetOut($writer) }} \
             else {{ [Console]::SetError($writer) }} \
         }} }}; {command}"
    )
}

/// Shell family for a managed background job. `auto` keeps the historical
/// platform default: Windows PowerShell 5.1, otherwise `sh -lc`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BgJobShell {
    Auto,
    PowerShell,
    Bash,
}

impl BgJobShell {
    fn parse(raw: Option<&str>) -> Result<Self, McpToolError> {
        match raw.map(str::trim).filter(|s| !s.is_empty()) {
            None => Ok(Self::Auto),
            Some(value) => match value.to_ascii_lowercase().as_str() {
                "auto" => Ok(Self::Auto),
                "powershell" => Ok(Self::PowerShell),
                "bash" => Ok(Self::Bash),
                other => Err(McpToolError::invalid_params(format!(
                    "shell must be one of \"auto\", \"powershell\", or \"bash\" (got {other:?})"
                ))),
            },
        }
    }

    /// Shell actually used, surfaced in the job view so callers can verify
    /// which interpreter executed their command.
    fn label(self, is_windows: bool) -> &'static str {
        match (self, is_windows) {
            (Self::Bash, _) => "bash",
            (_, true) => "powershell",
            (_, false) => "sh",
        }
    }

    /// Fully resolved launch plan. Pure so tests can exercise both platform
    /// branches from any host without spawning a process.
    fn resolve(self, command: &str, is_windows: bool) -> BgJobShellPlan {
        if is_windows {
            match self {
                Self::Auto | Self::PowerShell => BgJobShellPlan {
                    label: "powershell",
                    program: "powershell.exe".to_string(),
                    args: vec![
                        "-NoProfile".to_string(),
                        "-NonInteractive".to_string(),
                        "-Command".to_string(),
                        powershell_bg_command(command),
                    ],
                    env: Vec::new(),
                },
                Self::Bash => BgJobShellPlan {
                    label: "bash",
                    program: "bash".to_string(),
                    args: vec!["-lc".to_string(), command.to_string()],
                    // Git Bash rewrites POSIX-looking args into Windows paths;
                    // disable that and pin UTF-8 like the ExecCommand lane.
                    env: vec![
                        ("MSYS_NO_PATHCONV".to_string(), "1".to_string()),
                        ("LANG".to_string(), "C.UTF-8".to_string()),
                        ("LC_ALL".to_string(), "C.UTF-8".to_string()),
                    ],
                },
            }
        } else {
            if matches!(self, Self::PowerShell) {
                log::warn!(
                    "job_start shell=powershell on a non-Windows host; falling back to sh -lc"
                );
            }
            BgJobShellPlan {
                label: "sh",
                program: "sh".to_string(),
                args: vec!["-lc".to_string(), command.to_string()],
                env: Vec::new(),
            }
        }
    }
}

struct BgJobShellPlan {
    label: &'static str,
    program: String,
    args: Vec<String>,
    env: Vec<(String, String)>,
}

fn build_shell_command_for_plan(plan: &BgJobShellPlan, cwd: &Path) -> Command {
    let mut cmd = create_tokio_command(&plan.program);
    cmd.args(&plan.args);
    for (key, value) in &plan.env {
        cmd.env(key, value);
    }
    cmd.current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    cmd
}

/// Resolution outcome for `shell="bash"` on Windows. `Fallback` keeps the
/// historical bare `"bash"` lookup, which may hit the WSL2 stub.
#[derive(Debug, Clone, PartialEq, Eq)]
enum WindowsBashResolution {
    GitBash(PathBuf),
    PathBash(PathBuf),
    Fallback,
}

/// Detects a WSL2 bash in disguise: `C:\\Windows\\System32\\bash.exe` and the
/// per-user `WindowsApps` alias both launch WSL, not Git Bash. The component
/// match is case-insensitive, and forward-slash paths split into components on
/// every host so the tests stay platform-agnostic.
fn is_windows_system_bash(path: &Path) -> bool {
    path.components().any(|component| {
        let name = component.as_os_str().to_string_lossy().to_ascii_lowercase();
        matches!(name.as_str(), "system32" | "windowsapps")
    })
}

/// Git Bash install roots, most authoritative first. `env_lookup` is injected
/// so tests can exercise the chain without touching the process environment.
fn windows_bash_program_dirs(env_lookup: impl Fn(&str) -> Option<String>) -> Vec<PathBuf> {
    let non_empty = |value: Option<String>| {
        value
            .map(PathBuf::from)
            .filter(|dir| !dir.as_os_str().is_empty())
    };
    let mut roots = Vec::new();
    for variable in ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"] {
        if let Some(dir) = non_empty(env_lookup(variable)) {
            roots.push(dir.join("Git"));
        }
    }
    if let Some(local) = non_empty(env_lookup("LOCALAPPDATA")) {
        roots.push(local.join("Programs").join("Git"));
    }
    roots
}

/// `bin\\bash.exe` (login shell, supports `-lc`) before `usr\\bin\\bash.exe`
/// within each root, roots in declaration order.
fn git_bash_candidate_paths(roots: &[PathBuf]) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    for root in roots {
        candidates.push(root.join("bin").join("bash.exe"));
        candidates.push(root.join("usr").join("bin").join("bash.exe"));
    }
    candidates
}

/// `bash.exe` candidates from a raw `PATH` value, split with the platform's
/// own separator semantics via `env::split_paths`.
fn bash_candidates_from_path(path_value: &str) -> Vec<PathBuf> {
    std::env::split_paths(std::ffi::OsStr::new(path_value))
        .filter(|dir| !dir.as_os_str().is_empty())
        .map(|dir| dir.join("bash.exe"))
        .collect()
}

/// Prefers a real Git Bash installation and explicitly skips the WSL2
/// `System32`/`WindowsApps` stubs during the `PATH` scan. Only when nothing is
/// found does the caller fall back to bare `"bash"` with a diagnostic log.
fn resolve_windows_bash_executable() -> WindowsBashResolution {
    let roots = windows_bash_program_dirs(|key| std::env::var(key).ok());
    if let Some(path) = git_bash_candidate_paths(&roots)
        .into_iter()
        .find(|path| path.is_file())
    {
        return WindowsBashResolution::GitBash(path);
    }
    if let Ok(path_value) = std::env::var("PATH") {
        let candidates = bash_candidates_from_path(&path_value).into_iter().filter(
            |path| path.is_file() && !is_windows_system_bash(path),
        );
        if let Some(path) = candidates.into_iter().next() {
            return WindowsBashResolution::PathBash(path);
        }
    }
    WindowsBashResolution::Fallback
}

// Publish every available read, including short prompts and CR-only progress.
// fill_buf is cancellation safe; line assembly belongs to BgJobLinePrefix.
struct BgJobPipe<R> {
    reader: BufReader<R>,
    closed: bool,
}

impl<R: AsyncRead + Unpin> BgJobPipe<R> {
    fn new(pipe: R) -> Self {
        Self {
            reader: BufReader::with_capacity(BG_JOB_PIPE_CHUNK_BYTES, pipe),
            closed: false,
        }
    }

    async fn next_chunk(&mut self) -> Vec<u8> {
        let bytes = match self.reader.fill_buf().await {
            Ok(bytes) => bytes.to_vec(),
            Err(error) => {
                log::warn!("Background job pipe read failed: {error}");
                Vec::new()
            }
        };
        self.closed = bytes.is_empty();
        self.reader.consume(bytes.len());
        bytes
    }
}

#[derive(Default)]
struct BgJobLinePrefix(Vec<u8>);

impl BgJobLinePrefix {
    fn consume(&mut self, bytes: &[u8], eof: bool, mut emit: impl FnMut(String)) {
        for piece in bytes.split_inclusive(|&b| b == b'\n') {
            let line = piece.strip_suffix(b"\n");
            let part = line.unwrap_or(piece);
            let n = part.len().min(BG_JOB_PREFIX_BYTES - self.0.len());
            self.0.extend_from_slice(&part[..n]);
            if line.is_some() {
                emit(bg_job_line_preview(&self.0));
                self.0.clear();
            }
        }
        if eof && !self.0.is_empty() {
            emit(bg_job_line_preview(&self.0));
            self.0.clear();
        }
    }
}

struct BgJobLog {
    file: tokio::fs::File,
    remaining: usize,
    truncated: bool,
}

impl BgJobLog {
    async fn record(&mut self, chunk: &[u8]) -> std::io::Result<()> {
        let n = self.remaining.min(chunk.len());
        if n != 0 {
            self.file.write_all(&chunk[..n]).await?;
            self.remaining -= n;
        }
        if n < chunk.len() && !self.truncated {
            self.truncated = true;
            self.file.write_all(BG_JOB_LOG_LIMIT_NOTICE).await?;
        }
        // Tokio's last write may still be in flight when write_all returns.
        self.file.flush().await
    }

    async fn finish(mut self, tail: &[String]) -> std::io::Result<()> {
        if self.truncated {
            for line in tail {
                self.file.write_all(line.as_bytes()).await?;
                self.file.write_all(b"\n").await?;
            }
        }
        self.file.flush().await
    }
}

async fn drain_bg_job_output(
    stdout: impl AsyncRead + Unpin,
    stderr: impl AsyncRead + Unpin,
    log_file: tokio::fs::File,
    live: &TokioMutex<LiveBackgroundJob>,
    adapter: &DaemonMcpRuntimeAdapter,
    jobs_dir: &Path,
    stop_drain: &CancellationToken,
) {
    let mut stdout = BgJobPipe::new(stdout);
    let mut stderr = BgJobPipe::new(stderr);
    let mut prefixes = [BgJobLinePrefix::default(), BgJobLinePrefix::default()];
    let mut log = Some(BgJobLog {
        file: log_file,
        remaining: BG_JOB_RAW_LOG_LIMIT,
        truncated: false,
    });
    let mut last_emit = Instant::now() - BG_JOB_LIVE_EMIT_THROTTLE;
    // No producer queue: the two pipes backpressure on the log sink. Partial
    // lines are independent even when long records interleave in the raw log.
    while !stdout.closed || !stderr.closed {
        let next = tokio::select! {
            bytes = stdout.next_chunk(), if !stdout.closed => Some((0, bytes)),
            bytes = stderr.next_chunk(), if !stderr.closed => Some((1, bytes)),
            _ = stop_drain.cancelled() => None,
        };
        let Some((stream, bytes)) = next else {
            // Every consumed byte was already flushed; finalize previews only.
            let mut guard = live.lock().await;
            guard.pending = [None, None];
            for prefix in &mut prefixes {
                prefix.consume(&[], true, |line| guard.append_line(line));
            }
            break;
        };
        if let Some(file) = &mut log {
            // Keep the raw sink byte-exact. Decode complete line prefixes for
            // live and historical previews, not arbitrary pipe chunk boundaries.
            if let Err(error) = file.record(&bytes).await {
                log::warn!("Background job log write failed: {error}");
                log = None; // Keep draining even if the disk fills up.
            }
        }
        let snapshot = {
            let mut guard = live.lock().await;
            let before = guard.view.line_count;
            guard.view.log_truncated |= log.as_ref().is_none_or(|f| f.truncated);
            let eof = if stream == 0 {
                stdout.closed
            } else {
                stderr.closed
            };
            prefixes[stream].consume(&bytes, eof, |line| guard.append_line(line));
            guard.record_output(bytes.len());
            if !bytes.is_empty() {
                guard.latest_stream = stream;
            }
            let at = guard.view.line_count;
            guard.pending[stream] = (!prefixes[stream].0.is_empty())
                .then(|| (at, bg_job_line_preview(&prefixes[stream].0)));
            let changed = !bytes.is_empty() || guard.view.line_count != before;
            if changed && last_emit.elapsed() >= BG_JOB_LIVE_EMIT_THROTTLE {
                last_emit = Instant::now();
                Some(guard.view.clone())
            } else {
                None
            }
        };
        if let Some(snapshot) = snapshot {
            persist_bg_job_view(jobs_dir, &snapshot);
            adapter.emit_event(
                BG_JOB_UPDATED_EVENT,
                serde_json::to_value(&snapshot).unwrap_or(Value::Null),
            );
        }
    }
    if let Some(file) = log {
        let tail = if file.truncated {
            live.lock().await.tail_slice(MAX_BG_JOB_TAIL_LINES)
        } else {
            Vec::new()
        };
        if let Err(error) = file.finish(&tail).await {
            log::warn!("Background job log flush failed: {error}");
        }
    }
}

async fn supervise_bg_job(
    mut child: tokio::process::Child,
    mut tree: TreeGuard,
    cancel: &CancellationToken,
    stop_drain: &CancellationToken,
    drain: impl Future<Output = ()>,
) -> std::io::Result<Option<std::process::ExitStatus>> {
    let wait = async move {
        let exit = tokio::select! {
            biased;
            _ = cancel.cancelled() => None,
            result = child.wait() => Some(result),
        };
        // Managed `job_start` commands run a supervised shell whose stdout/stderr
        // pipes are drained to completion. The shell exiting (even with code 0)
        // does not mean its non-detached descendants exited; leaving them alive
        // would keep inherited pipe handles open and hang drain/completion.
        // Closing the Windows Job / signalling the Unix process group reaps all
        // remaining in-tree descendants before waiting for pipe EOF. Processes
        // that explicitly opt out via Windows `CREATE_BREAKAWAY_FROM_JOB` (permitted
        // by `JOB_OBJECT_LIMIT_BREAKAWAY_OK` on our Job) or Unix `setsid()`—such as
        // intentionally detached daemons or ACP-launched background helpers—are
        // already outside the owned tree and stay untouched. The monitor never
        // looks up a process tree by a saved PID.
        let cleanup = tree.terminate();
        if !matches!(&exit, Some(Ok(_))) {
            let _ = child.start_kill();
            child.wait().await?;
        }
        cleanup?;
        exit.transpose()
    };
    tokio::pin!(wait, drain);
    tokio::select! {
        biased;
        result = &mut wait => {
            // An unrelated/escaped writer can keep a pipe open. Wait up to the
            // drain budget; on timeout, signal `stop_drain` so buffered partial
            // lines and the truncated log tail flush cleanly before exiting.
            if tokio::time::timeout(BG_JOB_PIPE_DRAIN_TIMEOUT, &mut drain).await.is_err() {
                log::warn!("Background job pipe drain timed out after tree cleanup; flushing partial output");
                stop_drain.cancel();
                let _ = tokio::time::timeout(Duration::from_secs(1), drain).await;
            }
            result
        }
        () = &mut drain => wait.await, // EOF on both streams need not mean exit.
    }
}

impl BackgroundJobBackend for DaemonBackgroundJobBackend {
    fn job_start(&self, arguments: Value) -> Result<Value, McpToolError> {
        let mut request: StartJobRequest = serde_json::from_value(arguments).map_err(|error| {
            let msg = error.to_string();
            let hint = if msg.contains("unknown field `description`") {
                " (use `title` instead of `description`)"
            } else if msg.contains("missing field `sessionId`") {
                " (pass the active Flint sessionId)"
            } else {
                ""
            };
            McpToolError::invalid_params(format!("{msg}{hint}"))
        })?;
        if request.session_id.trim().is_empty() {
            return Err(McpToolError::invalid_params("sessionId must not be empty"));
        }
        if request.title.trim().is_empty() {
            return Err(McpToolError::invalid_params("title must not be empty"));
        }
        if request.command.trim().is_empty() {
            return Err(McpToolError::invalid_params("command must not be empty"));
        }
        let shell = BgJobShell::parse(request.shell.as_deref())?;
        if request.workspace_path.trim().is_empty() {
            request.workspace_path = self.workspace_root.to_string_lossy().into_owned();
        }
        // An omitted cwd must not drift into the assistant's personal workspace:
        // inherit the workspace directory of the Super-Agent delegation bound to
        // the calling session (its mission `workspace_path` / registered project
        // workspace) when that directory exists. An explicit cwd always wins.
        // Owned captures only: `block_on_daemon` requires a `'static` future.
        let cwd_adapter = self.adapter.clone();
        let cwd_session = request.session_id.trim().to_string();
        let delegation_workspace = block_on_daemon(async move {
            delegation_workspace_for_session(&cwd_adapter, &cwd_session).await
        })
        .ok()
        .flatten();
        let cwd_path = request
            .cwd
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .or(delegation_workspace)
            .unwrap_or_else(|| self.workspace_root.clone());
        if !cwd_path.is_dir() {
            return Err(McpToolError::invalid_params(format!(
                "cwd does not exist or is not a directory: {}",
                cwd_path.display()
            )));
        }

        let adapter = self.adapter.clone();
        // The probe (and with it deferred delegation settlement) can only ever
        // ask about jobs this adapter started, so registering here is race-free.
        register_live_bg_job_adapter(adapter.clone());
        let jobs_dir = adapter.flint_native.bg_jobs_dir().to_path_buf();
        let job_id = format!("job_{}", &Uuid::new_v4().simple().to_string()[..12]);
        let log_path = jobs_dir.join(format!("{job_id}.log"));
        let now = Utc::now().to_rfc3339();
        let view = DaemonBackgroundJobView {
            id: job_id.clone(),
            session_id: request.session_id.trim().to_string(),
            workspace_path: request.workspace_path,
            title: request.title.trim().to_string(),
            command: request.command,
            cwd: cwd_path.to_string_lossy().into_owned(),
            status: BackgroundJobStatus::Running,
            exit_code: None,
            started_at: now.clone(),
            updated_at: now,
            finished_at: None,
            log_path: log_path.to_string_lossy().into_owned(),
            log_truncated: false,
            last_output_line: None,
            line_count: 0,
            output_bytes: 0,
            last_output_at: None,
            on_complete_prompt: request.on_complete_prompt,
            wake_on_complete: request.wake_on_complete,
            shell: Some(shell.label(cfg!(windows)).to_string()),
            dismissed: false,
        };

        // The synchronous MCP bridge can create a short-lived runtime. Bind
        // both the process IO registration and its monitor to the daemon.
        let handle = adapter
            .runtime_handle()
            .ok_or_else(|| McpToolError::internal("No runtime for background job supervision"))?;
        let result_view = block_on_daemon(async move {
            tokio::fs::create_dir_all(&jobs_dir)
                .await
                .map_err(|err| McpToolError::internal(format!("create bg_jobs dir: {err}")))?;
            // Admission and publication share the shutdown lock: a racing
            // start is either rejected before spawn or included in shutdown.
            let mut jobs = adapter.live_bg_jobs.lock().await;
            if jobs.closing {
                return Err(McpToolError::internal(
                    "Background job supervisor is shutting down",
                ));
            }
            let log_file = OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&log_path)
                .await
                .map_err(|err| McpToolError::internal(format!("create job log: {err}")))?;
            // owned_process is the daemon's streaming process-tree facade:
            // a private pgid, or suspended spawn + kill-on-close Job + resume.
            let spawned = {
                let _runtime = handle.enter();
                let mut shell_plan = shell.resolve(&view.command, cfg!(windows));
                if cfg!(windows) && shell == BgJobShell::Bash {
                    // A bare "bash" on Windows resolves to the WSL2 stub at
                    // C:\\Windows\\System32\\bash.exe, which breaks /c/... paths
                    // and cannot see the Windows ~/.ssh/config. Prefer Git Bash.
                    match resolve_windows_bash_executable() {
                        WindowsBashResolution::GitBash(path)
                        | WindowsBashResolution::PathBash(path) => {
                            log::info!("job_start shell=bash resolved to {}", path.display());
                            shell_plan.program = path.to_string_lossy().into_owned();
                        }
                        WindowsBashResolution::Fallback => log::warn!(
                            "job_start shell=bash: no Git Bash installation found; falling back to \
                             PATH \"bash\". If that resolves to the WSL2 stub \
                             (C:\\Windows\\System32\\bash.exe), /c/... paths and the Windows \
                             ~/.ssh/config will not work."
                        ),
                    }
                }
                spawn_tokio(&mut build_shell_command_for_plan(&shell_plan, &cwd_path))
            };
            let (mut child, tree) = match spawned {
                Ok(owned) => owned,
                Err(error) => {
                    drop(jobs);
                    drop(log_file);
                    let _ = tokio::fs::remove_file(&log_path).await;
                    return Err(McpToolError::internal(format!(
                        "spawn managed background job: {error}"
                    )));
                }
            };
            let stdout = child.stdout.take().expect("piped background job stdout");
            let stderr = child.stderr.take().expect("piped background job stderr");
            let cancel_token = CancellationToken::new();
            let (finished_tx, finished) = watch::channel(false);
            let live = Arc::new(TokioMutex::new(LiveBackgroundJob {
                view: view.clone(),
                tail: VecDeque::with_capacity(MAX_BG_JOB_TAIL_LINES),
                pending: [None, None],
                latest_stream: 0,
                started_instant: Instant::now(),
                cancel_token: cancel_token.clone(),
                cancel_notice: AtomicBool::new(false),
                finished,
            }));
            jobs.register_wakeup(&view);
            if view.wake_on_complete && !view.session_id.trim().is_empty() {
                // Rerunning a wake job is an active retry: it supersedes any
                // unrecovered-cancellation marker left by an earlier cancelled
                // wake job in this session.
                clear_unrecovered_cancelled_wake(&view.session_id);
            }
            jobs.by_id.insert(job_id.clone(), Arc::clone(&live));
            drop(jobs);
            persist_bg_job_view(&jobs_dir, &view);
            adapter.emit_event(
                BG_JOB_UPDATED_EVENT,
                serde_json::to_value(&view).unwrap_or(Value::Null),
            );

            handle.spawn({
                let adapter = adapter.clone();
                let jobs_dir = jobs_dir.clone();
                let handle = handle.clone();
                async move {
                    let stop_drain = CancellationToken::new();
                    let output = drain_bg_job_output(
                        stdout,
                        stderr,
                        log_file,
                        &live,
                        &adapter,
                        &jobs_dir,
                        &stop_drain,
                    );
                    let exit = supervise_bg_job(child, tree, &cancel_token, &stop_drain, output).await;

                    let (final_view, tail_for_wakeup, elapsed, should_wake, notify_on_cancel, cancelled_wake) = {
                        let mut guard = live.lock().await;
                        let finished = Utc::now().to_rfc3339();
                        let (final_status, exit_code) = match exit {
                            Err(error) => {
                                log::warn!("Background job {job_id} supervision failed: {error}");
                                (BackgroundJobStatus::Failed, None)
                            }
                            // A cancel arriving during the final drain must not
                            // rewrite an already observed shell exit code.
                            Ok(None) => (BackgroundJobStatus::Cancelled, None),
                            Ok(Some(exit)) if exit.success() => (BackgroundJobStatus::Completed, exit.code()),
                            Ok(Some(exit)) => (BackgroundJobStatus::Failed, exit.code()),
                        };
                        guard.view.status = final_status;
                        guard.view.exit_code = exit_code;
                        guard.view.updated_at = finished.clone();
                        guard.view.finished_at = Some(finished);
                        let should_wake = !cancel_token.is_cancelled()
                            && final_status != BackgroundJobStatus::Cancelled
                            && guard.view.wake_on_complete
                            && !guard.view.session_id.is_empty();
                        // Set by an explicit external `job_cancel` while the job
                        // was still running; teardown cancellations stay false.
                        let notify_on_cancel = guard.cancel_notice.load(Ordering::SeqCst);
                        let cancelled_wake = final_status == BackgroundJobStatus::Cancelled
                            && guard.view.wake_on_complete
                            && !guard.view.dismissed
                            && !guard.view.session_id.trim().is_empty();
                        (
                            guard.view.clone(),
                            guard.tail_slice(BG_JOB_WAKEUP_TAIL_LINES),
                            guard.started_instant.elapsed(),
                            should_wake,
                            notify_on_cancel,
                            cancelled_wake,
                        )
                    };
                    persist_bg_job_view(&jobs_dir, &final_view);
                    adapter.emit_event(
                        BG_JOB_UPDATED_EVENT,
                        serde_json::to_value(&final_view).unwrap_or(Value::Null),
                    );
                    let should_wake = should_wake && !final_view.dismissed && adapter.sessions
                        .load_session_metadata(SessionScope {
                            workspace_path: Some(final_view.workspace_path.clone()),
                            ..Default::default()
                        }, &final_view.session_id)
                        .await
                        .is_ok_and(|meta| meta.is_some_and(|m| {
                            m.session_id == final_view.session_id && m.status == SessionStatus::Active
                        }));
                    // Leave the generation revocable until chat_ai commits the prompt.
                    let eligible = {
                        let mut jobs = adapter.live_bg_jobs.lock().await;
                        jobs.by_id.remove(&job_id);
                        !jobs.closing && jobs.latest_wakeup.get(&BgWakeKey::new(&final_view)) == Some(&job_id)
                    };
                    // A cancelled wake job keeps its wakeup registration unless a
                    // rerun superseded it; only then does its owner still need
                    // to hear about the cancellation.
                    let cancel_notice_expected = cancelled_wake
                        && notify_on_cancel && {
                            let jobs = adapter.live_bg_jobs.lock().await;
                            jobs.latest_wakeup.get(&BgWakeKey::new(&final_view)) == Some(&final_view.id)
                        };
                    let _ = finished_tx.send(true);

                    // Deferred Super-Agent settlements must re-run once this
                    // job's wakeup turn closes. Subscribe BEFORE dispatching
                    // the wakeup so the watcher cannot miss the turn events.
                    let settlement_hook = wake_settlement_hook();
                    let mut wake_watch_rx = if settlement_hook.is_some()
                        && final_view.wake_on_complete
                        && !final_view.session_id.trim().is_empty()
                    {
                        Some(adapter.event_bus().subscribe())
                    } else {
                        None
                    };

                    let mut wake_dispatched = false;
                    let mut wake_expected_turn_id: Option<String> = None;
                    let mut wake_merged_job_ids: Vec<String> = vec![final_view.id.clone()];
                    let (wake_retract_tx, wake_retract_rx) = if wake_watch_rx.is_some() {
                        let (tx, rx) = watch::channel(false);
                        (Some(tx), Some(rx))
                    } else {
                        (None, None)
                    };
                    if eligible && should_wake && !cancel_token.is_cancelled() {
                        let wakeup_prompt =
                            build_bg_wakeup_prompt(&final_view, &tail_for_wakeup, elapsed);
                        let display_summary =
                            build_bg_wakeup_display_summary(&final_view, elapsed);
                        let mut params = json!({
                            "sessionId": final_view.session_id,
                            "content": wakeup_prompt,
                            "mode": "queue",
                            "origin": BG_JOB_WAKEUP_ORIGIN,
                            "bgJobId": final_view.id,
                            "composerDraft": {
                                "value": display_summary,
                                "contexts": [],
                                "pendingLargePastes": {},
                            },
                        });
                        if !final_view.workspace_path.trim().is_empty() {
                            params["workspacePath"] = json!(final_view.workspace_path);
                        }
                        let capability = WakeCommit {
                            jobs: adapter.live_bg_jobs.clone(),
                            job: final_view.clone(),
                            cancel: cancel_token.clone(),
                            track_inflight: wake_watch_rx.is_some(),
                            retract_tx: wake_retract_tx.clone(),
                        };
                        match WAKE_COMMIT.scope(capability,
                            adapter.try_dispatch_command("flint_turn_enqueue_or_steer", params)
                        ).await
                        {
                            Err(error) => {
                                // Clean up inflight entry if persistence/dispatch errored after commit (N01).
                                let mut jobs = adapter.live_bg_jobs.lock().await;
                                jobs.inflight_wake_turns.remove(&final_view.id);
                                jobs.wake_retract_senders.remove(&final_view.id);
                                log::warn!(
                                    "Daemon background job {} wakeup delivery failed for session {}: {}",
                                    final_view.id,
                                    final_view.session_id,
                                    error
                                );
                            }
                            Ok(response_opt) => {
                                let response = response_opt.unwrap_or(Value::Null);
                                if response.is_null() {
                                    let mut jobs = adapter.live_bg_jobs.lock().await;
                                    jobs.inflight_wake_turns.remove(&final_view.id);
                                    jobs.wake_retract_senders.remove(&final_view.id);
                                    log::info!(
                                        "Daemon background job {} wakeup commit was superseded/skipped for session {}",
                                        final_view.id,
                                        final_view.session_id
                                    );
                                } else {
                                    wake_dispatched = true;
                                    wake_expected_turn_id = response
                                        .get("id")
                                        .and_then(Value::as_str)
                                        .map(str::trim)
                                        .filter(|s| !s.is_empty())
                                        .map(str::to_owned);
                                    if let Some(arr) = response.get("bgJobIds").and_then(Value::as_array) {
                                        let ids: Vec<String> = arr
                                            .iter()
                                            .filter_map(Value::as_str)
                                            .map(str::to_owned)
                                            .collect();
                                        if !ids.is_empty() {
                                            wake_merged_job_ids = ids;
                                        }
                                    }
                                    if wake_watch_rx.is_some() {
                                        let mut jobs = adapter.live_bg_jobs.lock().await;
                                        jobs.inflight_wake_turns
                                            .entry(final_view.id.clone())
                                            .or_insert_with(|| InflightWakeTurn {
                                                session_id: final_view.session_id.clone(),
                                                prompt_id: wake_expected_turn_id.clone(),
                                            });
                                        if let Some(tx) = &wake_retract_tx {
                                            jobs.wake_retract_senders
                                                .entry(final_view.id.clone())
                                                .or_insert_with(|| tx.clone());
                                        }
                                    }
                                    // The session is about to run the continuation
                                    // round: resume parked delegations right away so
                                    // their status/progress reflect the live turn
                                    // instead of freezing at the first turn.
                                    if let Some(resume) = wake_resume_hook() {
                                        let session = final_view.session_id.clone();
                                        let job = final_view.id.clone();
                                        handle.spawn(async move {
                                            let _ = tokio::task::spawn_blocking(move || {
                                                resume(&session, &job)
                                            });
                                        });
                                    }
                                }
                            }
                        }
                    }

                    // A wake job cancelled while its session was still parked on
                    // it must never silently release deferred settlements. Tell
                    // the owning session so IT decides to retry or wrap up; when
                    // the session can no longer be woken, fail parked delegations
                    // explicitly via the no-delivery hook instead.
                    let mut cancel_notice_dispatched = false;
                    if cancel_notice_expected {
                        let session_reachable = adapter.sessions
                            .load_session_metadata(SessionScope {
                                workspace_path: Some(final_view.workspace_path.clone()),
                                ..Default::default()
                            }, &final_view.session_id)
                            .await
                            .is_ok_and(|meta| meta.is_some_and(|m| {
                                m.session_id == final_view.session_id && m.status == SessionStatus::Active
                            }));
                        if session_reachable {
                            let mut cancelled_prompt =
                                build_bg_wakeup_prompt(&final_view, &tail_for_wakeup, elapsed);
                            cancelled_prompt.push_str(
                                "The job was cancelled before it finished while this session was still waiting on it. Decide explicitly whether to retry it (job_start) or wrap up without it; nothing downstream may assume it completed.\n",
                            );
                            let mut params = json!({
                                "sessionId": final_view.session_id,
                                "content": cancelled_prompt,
                                "mode": "queue",
                                "origin": BG_JOB_WAKEUP_ORIGIN,
                                "bgJobId": final_view.id,
                                "composerDraft": {
                                    "value": build_bg_wakeup_display_summary(&final_view, elapsed),
                                    "contexts": [],
                                    "pendingLargePastes": {},
                                },
                            });
                            if !final_view.workspace_path.trim().is_empty() {
                                params["workspacePath"] = json!(final_view.workspace_path);
                            }
                            match adapter
                                .try_dispatch_command("flint_turn_enqueue_or_steer", params)
                                .await
                            {
                                Ok(response_opt) => {
                                    let response = response_opt.unwrap_or(Value::Null);
                                    cancel_notice_dispatched = true;
                                    wake_expected_turn_id = response
                                        .get("id")
                                        .and_then(Value::as_str)
                                        .map(str::trim)
                                        .filter(|s| !s.is_empty())
                                        .map(str::to_owned);
                                    if wake_watch_rx.is_some() {
                                        let mut jobs = adapter.live_bg_jobs.lock().await;
                                        jobs.inflight_wake_turns.insert(
                                            final_view.id.clone(),
                                            InflightWakeTurn {
                                                session_id: final_view.session_id.clone(),
                                                prompt_id: wake_expected_turn_id.clone(),
                                            },
                                        );
                                        if let Some(tx) = &wake_retract_tx {
                                            jobs.wake_retract_senders
                                                .insert(final_view.id.clone(), tx.clone());
                                        }
                                    }
                                    // The notice turn must end in a rerun (a
                                    // new wake job clears the marker in
                                    // `job_start`) or an explicit failure; a
                                    // bare turn close fails parked delegations
                                    // via the settlement entry instead of
                                    // silently releasing them as Completed.
                                    mark_unrecovered_cancelled_wake(
                                        &final_view.session_id,
                                        &final_view.id,
                                    );
                                }
                                Err(error) => log::warn!(
                                    "Daemon background job {} cancellation notice delivery failed for session {}: {}",
                                    final_view.id,
                                    final_view.session_id,
                                    error
                                ),
                            }
                        }
                        if !cancel_notice_dispatched {
                            if let Some(hook) = wake_cancel_no_delivery_hook() {
                                let session = final_view.session_id.clone();
                                let cancelled_job = final_view.id.clone();
                                handle.spawn(async move {
                                    let _ = tokio::task::spawn_blocking(move || {
                                        hook(&session, &cancelled_job)
                                    });
                                });
                            }
                        }
                    }
                    adapter.live_bg_jobs.lock().await.revoke_wakeup(&job_id);

                    // The settlement hook fires only after the session actually
                    // saw the outcome: the terminal wakeup turn, or the
                    // cancellation-notice turn. A cancelled job whose session
                    // could not be woken settles through the no-delivery hook
                    // (which fails parked delegations) — never as Completed.
                    let wake_hook = if cancelled_wake {
                        cancel_notice_dispatched.then_some(settlement_hook).flatten()
                    } else {
                        (final_view.wake_on_complete && !final_view.session_id.trim().is_empty())
                            .then_some(settlement_hook)
                            .flatten()
                    };

                    if let Some(hook) = wake_hook {
                        let session = final_view.session_id.clone();
                        let finished_job_id = final_view.id.clone();
                        let adapter_for_inflight = adapter.clone();
                        handle.spawn(async move {
                            let wake: Option<WakeTurnObservation>;
                            let mut retracted = false;
                            if wake_dispatched || cancel_notice_dispatched {
                                match wake_watch_rx.as_mut() {
                                    Some(rx) if wake_expected_turn_id.is_some() => {
                                        let progress_hook = wake_progress_hook();
                                        let progress_session = session.clone();
                                        let observe_fut = observe_wake_turn_close(
                                            rx,
                                            &session,
                                            wake_expected_turn_id.as_deref(),
                                            |observation| {
                                                if let Some(progress) = progress_hook.as_ref() {
                                                    let hook = Arc::clone(progress);
                                                    let session = progress_session.clone();
                                                    let observation = observation.clone();
                                                    tokio::task::spawn_blocking(move || {
                                                        hook(&session, observation)
                                                    });
                                                }
                                            },
                                        );
                                        let observed = if let Some(mut rrx) = wake_retract_rx {
                                            tokio::select! {
                                                obs = observe_fut => Some(obs),
                                                _ = rrx.wait_for(|flag| *flag) => {
                                                    retracted = true;
                                                    None
                                                }
                                            }
                                        } else {
                                            Some(observe_fut.await)
                                        };
                                        if let Some(mut obs) = observed {
                                            obs.job_id = Some(finished_job_id.clone());
                                            obs.merged_job_ids = wake_merged_job_ids.clone();
                                            obs.wake_dispatched = wake_dispatched;
                                            wake = Some(obs);
                                        } else {
                                            wake = None;
                                        }
                                    }
                                    // N01: Fail closed if either event bus or turnId proof is missing.
                                    Some(_) => {
                                        wake = Some(WakeTurnObservation {
                                            timed_out: true,
                                            wake_dispatched,
                                            job_id: Some(finished_job_id.clone()),
                                            merged_job_ids: wake_merged_job_ids.clone(),
                                            final_report: Some(format!(
                                                "Wake job {finished_job_id} lacked an enqueue turnId binding in session {session}; downstream remains blocked"
                                            )),
                                            ..Default::default()
                                        });
                                    }
                                    // No event bus: report timeout explicitly instead of silent success (N01).
                                    None => {
                                        tokio::time::sleep(BG_JOB_WAKEUP_TURN_GRACE).await;
                                        wake = Some(WakeTurnObservation {
                                            timed_out: true,
                                            wake_dispatched,
                                            job_id: Some(finished_job_id.clone()),
                                            merged_job_ids: wake_merged_job_ids.clone(),
                                            ..Default::default()
                                        });
                                    }
                                }
                            } else {
                                // Wakeup turn failed to deliver; never settle as Completed (N01).
                                wake = Some(WakeTurnObservation {
                                    wake_dispatched: false,
                                    job_id: Some(finished_job_id.clone()),
                                    merged_job_ids: wake_merged_job_ids.clone(),
                                    final_report: Some(format!(
                                        "Wake job {finished_job_id} finished but wakeup turn could not be delivered to session {session}"
                                    )),
                                    ..Default::default()
                                });
                            }
                            // Release inflight tracking & retract sender BEFORE calling settlement_hook
                            // so the probe sees whether any OTHER wake turn is still pending/running.
                            {
                                let mut jobs = adapter_for_inflight.live_bg_jobs.lock().await;
                                jobs.inflight_wake_turns.remove(&finished_job_id);
                                jobs.wake_retract_senders.remove(&finished_job_id);
                            }
                            if retracted {
                                log::info!(
                                    "Daemon background job {finished_job_id} wake observer exited after job_status retracted pending wake for session {session}"
                                );
                                return;
                            }
                            let _ = tokio::task::spawn_blocking(move || hook(&session, wake));
                        });
                    }
                }
            });

            Ok::<DaemonBackgroundJobView, McpToolError>(view)
        })??;

        serde_json::to_value(&result_view)
            .map_err(|error| McpToolError::internal(error.to_string()))
    }

    fn job_status(&self, arguments: Value) -> Result<Value, McpToolError> {
        let request: ReadJobRequest = serde_json::from_value(arguments).map_err(|error| {
            let msg = error.to_string();
            let hint = if msg.contains("unknown field `tail`") {
                " (use `tailLines` instead of `tail`)"
            } else {
                ""
            };
            McpToolError::invalid_params(format!("{msg}{hint}"))
        })?;
        let tail_limit = request
            .tail_lines
            .unwrap_or(DEFAULT_BG_JOB_TAIL_LINES)
            .clamp(1, MAX_BG_JOB_TAIL_LINES);
        let adapter = self.adapter.clone();
        let job_id = request.job_id.trim().to_string();
        if job_id.is_empty() {
            return Err(McpToolError::invalid_params("jobId must not be empty"));
        }
        let reader_session = request
            .session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);

        let detail = block_on_daemon(async move {
            let live = adapter.live_bg_jobs.lock().await.by_id.get(&job_id).cloned();
            let detail = if let Some(live) = live {
                let guard = live.lock().await;
                let job = guard.view.clone();
                let tail = guard.status_tail(tail_limit);
                drop(guard);
                DaemonBackgroundJobDetail::snapshot(job, Some(tail), tail_limit)
            } else {
                let jobs_dir = adapter.flint_native.bg_jobs_dir().to_path_buf();
                let meta_path = jobs_dir.join(format!("{}.json", sanitize_id_component(&job_id)));
                let raw = std::fs::read_to_string(&meta_path).map_err(|_| {
                    McpToolError::not_found(format!("Background job not found: {job_id}"))
                })?;
                let job: DaemonBackgroundJobView = serde_json::from_str(&raw)
                    .map_err(|err| McpToolError::internal(format!("Invalid job metadata: {err}")))?;
                DaemonBackgroundJobDetail::snapshot(job, None, tail_limit)
            };

            // Stale-wakeup denoise: re-reading a finished job from its own
            // session retracts its not-yet-delivered wakeup notification. The
            // registry revoke is atomic against wakeup dispatch (dispatch holds
            // the jobs lock through the queue push); anything already parked in
            // the turn queue is retracted by the dedicated queue command.
            if let Some(reader) = reader_session {
                if detail.job.wake_on_complete
                    && !detail.job.status.is_active()
                    && detail.job.session_id == reader
                {
                    adapter.revoke_terminal_wakeup(&detail.job).await;
                    if let Ok(Some(cancel_res)) = adapter
                        .try_dispatch_command(
                            "flint_turn_queue_cancel_bg_job",
                            json!({"sessionId": detail.job.session_id, "bgJobId": detail.job.id}),
                        )
                        .await
                    {
                        let retracted = cancel_res
                            .get("retractedPrompts")
                            .and_then(Value::as_u64)
                            .unwrap_or(0);
                        if retracted > 0 {
                            // N20: Pending wake prompt was withdrawn because this session
                            // already read the result; release its inflight observer immediately
                            // without affecting sibling jobs in a coalesced prompt.
                            adapter.notify_wake_retracted(&detail.job.id).await;
                        }
                    }
                }
            }
            Ok(detail)
        })??;

        serde_json::to_value(&detail).map_err(|error| McpToolError::internal(error.to_string()))
    }

    fn job_list(&self, arguments: Value) -> Result<Value, McpToolError> {
        let mut request: ListJobsRequest = serde_json::from_value(arguments)
            .map_err(|error| McpToolError::invalid_params(error.to_string()))?;
        if request.session_id.is_none() && request.workspace_path.is_none() {
            request.workspace_path = Some(self.workspace_root.to_string_lossy().into_owned());
        }
        let adapter = self.adapter.clone();
        let jobs_dir = adapter.flint_native.bg_jobs_dir().to_path_buf();

        let list = block_on_daemon(async move {
            let mut by_id: HashMap<String, DaemonBackgroundJobView> = HashMap::new();
            if let Ok(entries) = std::fs::read_dir(&jobs_dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if path.extension().and_then(|e| e.to_str()) != Some("json") {
                        continue;
                    }
                    if let Ok(raw) = std::fs::read_to_string(&path) {
                        if let Ok(job) = serde_json::from_str::<DaemonBackgroundJobView>(&raw) {
                            by_id.insert(job.id.clone(), job);
                        }
                    }
                }
            }
            let live_entries: Vec<Arc<TokioMutex<LiveBackgroundJob>>> = adapter
                .live_bg_jobs
                .lock()
                .await
                .by_id
                .values()
                .cloned()
                .collect();
            for live in live_entries {
                let guard = live.lock().await;
                by_id.insert(guard.view.id.clone(), guard.view.clone());
            }

            let mut jobs: Vec<DaemonBackgroundJobView> = by_id
                .into_values()
                .filter(|job| request.include_dismissed || !job.dismissed)
                .filter(|job| match request.session_id.as_deref() {
                    Some(sid) => job.session_id == sid,
                    None => true,
                })
                .filter(|job| match request.workspace_path.as_deref() {
                    Some(ws) => job.workspace_path == ws,
                    None => true,
                })
                .collect();
            jobs.sort_by(|a, b| {
                b.started_at
                    .cmp(&a.started_at)
                    .then_with(|| a.id.cmp(&b.id))
            });
            jobs
        })?;

        serde_json::to_value(&list).map_err(|error| McpToolError::internal(error.to_string()))
    }

    fn job_cancel(&self, arguments: Value) -> Result<Value, McpToolError> {
        let request: JobTargetRequest = serde_json::from_value(arguments)
            .map_err(|error| McpToolError::invalid_params(error.to_string()))?;
        let job_id = request.job_id.trim().to_string();
        if job_id.is_empty() {
            return Err(McpToolError::invalid_params("jobId must not be empty"));
        }
        let adapter = self.adapter.clone();
        let jobs_dir = adapter.flint_native.bg_jobs_dir().to_path_buf();

        let view = block_on_daemon(async move {
            let live = adapter
                .live_bg_jobs
                .lock()
                .await
                .by_id
                .get(&job_id)
                .cloned();
            if let Some(live) = live {
                return cancel_live_bg_job(live, true)
                    .await
                    .map_err(McpToolError::internal);
            }

            let meta_path = jobs_dir.join(format!("{}.json", sanitize_id_component(&job_id)));
            let raw = std::fs::read_to_string(&meta_path).map_err(|_| {
                McpToolError::not_found(format!("Background job not found: {job_id}"))
            })?;
            let mut job: DaemonBackgroundJobView = serde_json::from_str(&raw)
                .map_err(|err| McpToolError::internal(format!("Invalid job metadata: {err}")))?;
            if !job.status.is_active() {
                return Ok(job);
            }
            let now = Utc::now().to_rfc3339();
            job.status = BackgroundJobStatus::Cancelled;
            job.updated_at = now.clone();
            if job.finished_at.is_none() {
                job.finished_at = Some(now);
            }
            persist_bg_job_view(&jobs_dir, &job);
            adapter.emit_event(
                BG_JOB_UPDATED_EVENT,
                serde_json::to_value(&job).unwrap_or(Value::Null),
            );
            Ok(job)
        })??;

        serde_json::to_value(&view).map_err(|error| McpToolError::internal(error.to_string()))
    }
}

// ============================================================================
// FingerprintBrowserBackend (fingerprint_browser_*)
// ============================================================================

struct DaemonFingerprintBrowserBackend {
    adapter: DaemonMcpRuntimeAdapter,
}

impl FingerprintBrowserBackend for DaemonFingerprintBrowserBackend {
    fn fingerprint_browser_status(&self, _arguments: Value) -> Result<Value, McpToolError> {
        let adapter = self.adapter.clone();
        block_on_daemon(async move {
            adapter
                .try_dispatch_command("fingerprint_browser_get_status", json!({}))
                .await
                .map_err(McpToolError::internal)?
                .ok_or_else(|| {
                    McpToolError::unavailable("Fingerprint browser runtime is not attached")
                })
        })?
    }

    fn fingerprint_browser_list_profiles(&self, _arguments: Value) -> Result<Value, McpToolError> {
        let status = self.fingerprint_browser_status(Value::Null)?;
        Ok(json!({
            "defaultProfileId": status.get("defaultProfileId").cloned().unwrap_or(Value::Null),
            "installed": status.get("installed").cloned().unwrap_or(Value::Bool(false)),
            "profiles": status.get("profiles").cloned().unwrap_or_else(|| Value::Array(Vec::new())),
            "runningInstances": status.get("runningInstances").cloned().unwrap_or_else(|| Value::Array(Vec::new())),
        }))
    }

    fn fingerprint_browser_launch(&self, arguments: Value) -> Result<Value, McpToolError> {
        let adapter = self.adapter.clone();
        block_on_daemon(async move {
            adapter
                .try_dispatch_command(
                    "fingerprint_browser_launch_profile",
                    json!({ "request": arguments }),
                )
                .await
                .map_err(McpToolError::internal)?
                .ok_or_else(|| {
                    McpToolError::unavailable("Fingerprint browser runtime is not attached")
                })
        })?
    }

    fn fingerprint_browser_stop(&self, arguments: Value) -> Result<Value, McpToolError> {
        let profile_id = arguments
            .get("profileId")
            .or_else(|| arguments.get("profile_id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| McpToolError::invalid_params("profileId is required"))?
            .to_string();
        let adapter = self.adapter.clone();
        let profile_id_for_call = profile_id.clone();
        let stopped = block_on_daemon(async move {
            let val = adapter
                .try_dispatch_command(
                    "fingerprint_browser_stop_profile",
                    json!({ "request": { "profileId": profile_id_for_call } }),
                )
                .await
                .map_err(McpToolError::internal)?
                .ok_or_else(|| {
                    McpToolError::unavailable("Fingerprint browser runtime is not attached")
                })?;
            Ok::<bool, McpToolError>(val.as_bool().unwrap_or(false))
        })??;
        Ok(json!({
            "profileId": profile_id,
            "stopped": stopped,
        }))
    }
}

// ============================================================================
// WeixinBackend (wechat_send_message, wechat_send_file)
// ============================================================================

struct DaemonWeixinBackend {
    adapter: DaemonMcpRuntimeAdapter,
    workspace_root: PathBuf,
}

impl WeixinBackend for DaemonWeixinBackend {
    fn wechat_send_message(&self, arguments: Value) -> Result<Value, McpToolError> {
        let text = arguments
            .get("text")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| McpToolError::invalid_params("text is required"))?
            .to_string();
        let bridge = self.adapter.weixin_bridge().ok_or_else(|| {
            McpToolError::unavailable("微信桥接服务尚未挂载，请重启 Flint 或检查设置")
        })?;
        block_on_daemon(async move {
            bridge
                .send_proactive_text(&text)
                .await
                .map_err(McpToolError::internal)
        })?
    }

    fn wechat_send_file(&self, arguments: Value) -> Result<Value, McpToolError> {
        let path = arguments
            .get("path")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| McpToolError::invalid_params("path is required"))?
            .to_string();
        let caption = arguments
            .get("caption")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let bridge = self.adapter.weixin_bridge().ok_or_else(|| {
            McpToolError::unavailable("微信桥接服务尚未挂载，请重启 Flint 或检查设置")
        })?;
        let workspace_root = self.workspace_root.clone();
        block_on_daemon(async move {
            bridge
                .send_proactive_file(&path, caption.as_deref(), Some(&workspace_root))
                .await
                .map_err(McpToolError::internal)
        })?
    }
}

// ============================================================================
// Workspace Server Builder + Loopback HTTP Host
// ============================================================================

#[derive(Clone)]
struct WorkspaceMcpEntry {
    provider: Arc<dyn ToolProvider>,
    server: Arc<McpServer>,
}

/// Wire status payload returned by `flint_mcp_server_status` (superset of
/// Tauri's `FlintMcpServerStatus` + Electron/daemon diagnostics).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonMcpServerStatus {
    pub running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bound_address: Option<String>,
    pub tool_count: usize,
    pub memory_tools_enabled: bool,
    pub super_agent_tools_enabled: bool,
    pub background_job_tools_enabled: bool,
    pub fingerprint_browser_tools_enabled: bool,
}

/// Request payload for `flint_mcp_build_injection`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildMcpInjectionRequest {
    pub harness: String,
    #[serde(alias = "workspace_root")]
    pub workspace_root: String,
    #[serde(default, alias = "prefer_http")]
    pub prefer_http: bool,
}

fn parse_acp_harness(raw: &str) -> Result<AcpHarness, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "flint" | "dsh" | "builtin" => Ok(AcpHarness::Flint),
        "antigravity" | "agy" => Ok(AcpHarness::Antigravity),
        "claude" | "claude-code" | "claude_code" => Ok(AcpHarness::ClaudeCode),
        "omp" | "oh-my-pi" | "oh_my_pi" => Ok(AcpHarness::Omp),
        "codex" => Ok(AcpHarness::Codex),
        "opencode" | "open-code" | "open_code" => Ok(AcpHarness::Opencode),
        other => serde_json::from_value::<AcpHarness>(Value::String(other.to_string()))
            .map_err(|_| format!("Unsupported ACP harness: '{raw}'")),
    }
}

/// Zero-Tauri loopback HTTP MCP server host (`127.0.0.1:0`, `/mcp`) owned by `flint-daemon`.
pub struct DaemonMcpOrchestrationServer {
    secret: [u8; 32],
    adapter: DaemonMcpRuntimeAdapter,
    started: AtomicBool,
    endpoint: StdMutex<Option<String>>,
    bound_addr: StdMutex<Option<SocketAddr>>,
    shutdown_token: StdMutex<Option<CancellationToken>>,
    server_task: TokioMutex<Option<JoinHandle<()>>>,
    servers: StdMutex<HashMap<String, WorkspaceMcpEntry>>,
    cached_tool_count: StdMutex<Option<usize>>,
}

impl DaemonMcpOrchestrationServer {
    pub fn new(
        roots: FlintStorageRoots,
        flint_native: Arc<FlintNativeStore>,
        workspaces: Arc<WorkspaceStore>,
        sessions: Arc<SessionStore>,
        config: Arc<ConfigStore>,
    ) -> Self {
        Self::from_adapter(DaemonMcpRuntimeAdapter::new(
            roots,
            flint_native,
            workspaces,
            sessions,
            config,
            None,
        ))
    }

    pub fn from_adapter(adapter: DaemonMcpRuntimeAdapter) -> Self {
        let mut secret = [0u8; 32];
        secret[..16].copy_from_slice(Uuid::new_v4().as_bytes());
        secret[16..].copy_from_slice(Uuid::new_v4().as_bytes());
        Self {
            secret,
            adapter,
            started: AtomicBool::new(false),
            endpoint: StdMutex::new(None),
            bound_addr: StdMutex::new(None),
            shutdown_token: StdMutex::new(None),
            server_task: TokioMutex::new(None),
            servers: StdMutex::new(HashMap::new()),
            cached_tool_count: StdMutex::new(None),
        }
    }

    pub fn adapter(&self) -> &DaemonMcpRuntimeAdapter {
        &self.adapter
    }

    pub fn attach_event_bus(&self, events: DaemonEventBus) {
        self.adapter.attach_event_bus(events);
    }

    pub fn attach_weixin_bridge(&self, bridge: Arc<crate::weixin_bridge::DaemonWeixinBridge>) {
        self.adapter.attach_weixin_bridge(bridge);
    }

    pub fn attach_settings_secrets(&self, secrets: Arc<crate::config_v2::SettingsSecretStore>) {
        self.adapter.attach_settings_secrets(secrets);
    }

    pub fn attach_router(&self, router: &Arc<DaemonRouter>) {
        self.adapter.attach_router(router);
    }

    pub fn is_running(&self) -> bool {
        self.started.load(Ordering::SeqCst) && self.endpoint().is_some()
    }

    pub fn endpoint(&self) -> Option<String> {
        self.endpoint.lock().ok().and_then(|guard| guard.clone())
    }

    pub fn bound_addr(&self) -> Option<SocketAddr> {
        self.bound_addr.lock().ok().and_then(|guard| *guard)
    }

    fn compute_tool_count(&self) -> usize {
        if let Some(count) = self.cached_tool_count.lock().ok().and_then(|g| *g) {
            return count;
        }
        let default_root = self.adapter.roots.user_root.clone();
        let entry = self.build_workspace_entry_sync(
            default_root.to_string_lossy().into_owned(),
            default_root,
            None,
            false,
            Vec::new(),
        );
        let count = entry.provider.list_tools().len();
        if let Ok(mut guard) = self.cached_tool_count.lock() {
            *guard = Some(count);
        }
        count
    }

    pub fn status(&self) -> DaemonMcpServerStatus {
        let endpoint = self.endpoint();
        let addr = self.bound_addr();
        DaemonMcpServerStatus {
            running: endpoint.is_some(),
            endpoint: endpoint.clone(),
            url: endpoint,
            port: addr.map(|a| a.port()),
            bound_address: addr.map(|a| a.to_string()),
            tool_count: self.compute_tool_count(),
            memory_tools_enabled: true,
            super_agent_tools_enabled: true,
            background_job_tools_enabled: true,
            fingerprint_browser_tools_enabled: true,
        }
    }

    fn build_workspace_entry_sync(
        &self,
        workspace_key: String,
        workspace_root_path: PathBuf,
        project_workspace_id: Option<String>,
        is_assistant_workspace: bool,
        assistant_owner_ids: Vec<String>,
    ) -> WorkspaceMcpEntry {
        let bound_workspace_root = canonical_workspace_root(Path::new(&workspace_key))
            .unwrap_or_else(|| workspace_root_path.clone());
        let backend = DaemonOrchestrationBackend::new(
            self.adapter.clone(),
            bound_workspace_root.clone(),
            project_workspace_id,
            is_assistant_workspace,
            assistant_owner_ids,
        );

        let mut memory_roots = MemoryRoots::new(self.adapter.roots.memory_home_dir())
            .with_credential_dir(self.adapter.roots.memory_credentials_dir());
        if is_assistant_workspace {
            memory_roots = memory_roots.with_assistant(workspace_root_path.clone());
        } else {
            let private_root = workspace_root_path
                .join(flint_host_paths::hidden_data_directory())
                .join("memory");
            memory_roots = memory_roots.with_project(private_root, workspace_root_path.clone());
        }
        let memory = Arc::new(
            Memory2McpBackend::from_roots(memory_roots).with_secrets(Arc::new(
                VaultSecretStore::new(self.adapter.roots.memory_credentials_dir()),
            )),
        );

        let flint_native_for_coord = Arc::clone(&self.adapter.flint_native);
        let workspaces_for_resolver = Arc::clone(&self.adapter.workspaces);
        let workspaces_for_dispatch = Arc::clone(&self.adapter.workspaces);
        let adapter_for_sessions = self.adapter.clone();
        let adapter_for_archive = self.adapter.clone();
        let adapter_for_stop = self.adapter.clone();
        let adapter_for_verify_stop = self.adapter.clone();
        let adapter_for_events = self.adapter.clone();

        let super_agent = Arc::new(
            SuperAgentMcpBackend::from_host(Arc::new(move || {
                Ok(flint_native_for_coord.coordinator())
            }))
            .with_assistant_workspace_resolver(Arc::new(move |assistant_id| {
                let workspaces = Arc::clone(&workspaces_for_resolver);
                let id = assistant_id.to_string();
                block_on_daemon(async move {
                    resolve_assistant_workspace_info(&workspaces, &id)
                        .await
                        .map(|ws| PathBuf::from(ws.root_path))
                })
                .ok()
                .flatten()
            }))
            .with_assistant_session_lister(Arc::new(
                move |request: ListAssistantSessionsRequest| {
                    let adapter = adapter_for_sessions.clone();
                    block_on_daemon(async move {
                        let assistant_id = request.assistant_id.trim().to_string();
                        if assistant_id.is_empty() {
                            return Err("assistantId must not be empty".to_string());
                        }
                        let Some(assistant_ws) =
                            resolve_assistant_workspace_info(&adapter.workspaces, &assistant_id)
                                .await
                        else {
                            return Ok(ListAssistantSessionsResponse {
                                assistant_id,
                                workspace_id: String::new(),
                                sessions: Vec::new(),
                            });
                        };
                        let scope = SessionScope {
                            workspace_id: Some(assistant_ws.id.clone()),
                            workspace_path: Some(assistant_ws.root_path.clone()),
                            ..Default::default()
                        };
                        let mut metas = adapter.sessions.list_sessions_for_scope(scope).await?;
                        let query_lower = request
                            .query
                            .as_deref()
                            .map(str::trim)
                            .filter(|q| !q.is_empty())
                            .map(str::to_lowercase);
                        let limit = request.limit.unwrap_or(50).clamp(1, 200);
                        // Keep unarchived sessions ahead of archived ones; newest first within each group.
                        metas.sort_by(|a, b| {
                            let a_archived = a.status == SessionStatus::Archived;
                            let b_archived = b.status == SessionStatus::Archived;
                            a_archived
                                .cmp(&b_archived)
                                .then_with(|| b.last_active_at.cmp(&a.last_active_at))
                        });
                        let sessions: Vec<AssistantSessionSummary> = metas
                            .into_iter()
                            .filter(|m| {
                                m.session_kind == SessionKind::Standard
                                    && (request.include_archived
                                        || m.status != SessionStatus::Archived)
                            })
                            .filter(|m| {
                                if let Some(ref q) = query_lower {
                                    m.session_name.to_lowercase().contains(q)
                                        || m.session_id.to_lowercase().contains(q)
                                } else {
                                    true
                                }
                            })
                            .take(limit)
                            .map(|m| AssistantSessionSummary {
                                session_id: m.session_id,
                                title: m.session_name,
                                assistant_id: assistant_id.clone(),
                                workspace_id: assistant_ws.id.clone(),
                                agent_type: m.agent_type,
                                model_name: m.model_name,
                                status: match m.status {
                                    SessionStatus::Active => "active".to_string(),
                                    SessionStatus::Archived => "archived".to_string(),
                                    SessionStatus::Completed => "completed".to_string(),
                                },
                                turn_count: m.turn_count,
                                message_count: m.message_count,
                                last_active_at: m.last_active_at,
                                last_turn_status: m
                                    .last_turn
                                    .map(|lt| format!("{:?}", lt.status).to_lowercase()),
                            })
                            .collect();
                        Ok(ListAssistantSessionsResponse {
                            assistant_id,
                            workspace_id: assistant_ws.id,
                            sessions,
                        })
                    })
                    .map_err(|err| err.message)?
                },
            ))
            .with_assistant_session_archiver(Arc::new(move |arguments: Value| {
                let adapter = adapter_for_archive.clone();
                block_on_daemon(async move {
                    let request: crate::flint_native::ArchiveSessionsRequest =
                        serde_json::from_value(arguments)
                            .map_err(|e| format!("Invalid archive sessions arguments: {e}"))?;
                    let live_checker = adapter.flint_native.live_session_active_checker();
                    let response = crate::flint_native::execute_super_agent_archive_sessions(
                        &adapter.sessions,
                        &adapter.workspaces,
                        adapter.flint_native.super_agent_store(),
                        live_checker,
                        request,
                    )
                    .await?;
                    serde_json::to_value(response)
                        .map_err(|e| format!("Failed to serialize archive response: {e}"))
                })
                .map_err(|err| err.message)?
            }))
            .with_dispatch_request_normalizer(Arc::new(move |mut request| {
                let workspaces = Arc::clone(&workspaces_for_dispatch);
                block_on_daemon(async move {
                    let caller_tier = request
                        .caller_tier
                        .unwrap_or(flint_super_agent::AgentTier::Assistant);
                    request.lead_assistant_id = crate::flint_native::resolve_lead_assistant_for_dispatch(
                        &workspaces,
                        &request.lead_assistant_id,
                        caller_tier,
                    )
                    .await?;
                    request.workspace_path = crate::flint_native::resolve_project_workspace_path(
                        &workspaces,
                        request.workspace_path.take(),
                        request.project_workspace_id.as_deref(),
                    )
                    .await;
                    Ok(request)
                })
                .map_err(|err| err.message)?
            }))
            .with_verify_job_stop_hook(Arc::new(move |verify_job_ids| {
                // P1-10: Cancel exact verify-gate jobs (including wake_on_complete=false)
                // and wait for exit confirmation before returning cancelled from MCP.
                let adapter = adapter_for_verify_stop.clone();
                let _ = block_on_daemon(async move {
                    for job_id in verify_job_ids {
                        let _ = adapter.cancel_bg_job_by_id(&job_id).await;
                    }
                });
            }))
            .with_worker_stop_hook(Arc::new(move |worker_ids| {
                let adapter = adapter_for_stop.clone();
                if let Some(handle) = adapter.runtime_handle() {
                    handle.spawn(async move {
                        for id in worker_ids {
                            if let Err(err) = adapter
                                .try_dispatch_command(
                                    "flint_worker_stop",
                                    json!({ "request": { "workerId": id } }),
                                )
                                .await
                            {
                                log::warn!(
                                    "Super-Agent MCP failed to stop cancelled worker runtime {id}: {err}"
                                );
                            }
                        }
                    });
                }
            }))
            .with_state_changed_hook(Arc::new(move |event, payload| {
                adapter_for_events.emit_event(event, payload);
            })),
        );

        let background_jobs = Arc::new(DaemonBackgroundJobBackend {
            adapter: self.adapter.clone(),
            workspace_root: bound_workspace_root.clone(),
        });
        let fingerprint_browser = Arc::new(DaemonFingerprintBrowserBackend {
            adapter: self.adapter.clone(),
        });
        let weixin_backend = Arc::new(DaemonWeixinBackend {
            adapter: self.adapter.clone(),
            workspace_root: bound_workspace_root.clone(),
        });

        let inner_provider: Arc<dyn ToolProvider> = Arc::new(
            FlintOrchestrationTools::new(backend)
                .with_memory(memory)
                .with_super_agent(super_agent)
                .with_background_jobs(background_jobs)
                .with_fingerprint_browser(fingerprint_browser)
                .with_weixin(weixin_backend)
                .with_default_workspace_root(workspace_key.clone()),
        );
        let wave1_provider: Arc<dyn ToolProvider> = Arc::new(SuperAgentWave1OverlayProvider::new(
            inner_provider,
            self.adapter.clone(),
            bound_workspace_root,
        ));
        let spark_provider: Arc<dyn ToolProvider> =
            Arc::new(SparkToolsOverlayProvider::new(wave1_provider));
        let settings_secrets = self.adapter.settings_secrets();
        let provider: Arc<dyn ToolProvider> = Arc::new(match settings_secrets {
            Some(secrets) => crate::config_v2::SettingsToolsOverlayProvider::with_secrets(
                spark_provider,
                Arc::clone(&self.adapter.config),
                secrets,
                Arc::clone(&self.adapter.events),
            ),
            None => crate::config_v2::SettingsToolsOverlayProvider::new(
                spark_provider,
                Arc::clone(&self.adapter.config),
                Arc::clone(&self.adapter.events),
            ),
        });
        let server = Arc::new(
            McpServer::new(Arc::clone(&provider), generate_session_token())
                .with_workspace_root(workspace_key),
        );

        WorkspaceMcpEntry { provider, server }
    }

    async fn workspace_entry(&self, workspace: String) -> WorkspaceMcpEntry {
        if let Some(existing) = self
            .servers
            .lock()
            .ok()
            .and_then(|servers| servers.get(&workspace).cloned())
        {
            return existing;
        }

        let workspace_info = self
            .adapter
            .workspaces
            .find_workspace_by_path(&workspace)
            .await;
        let project_workspace_id = match workspace_info.as_ref() {
            Some(info) => self
                .adapter
                .workspaces
                .resolve_project_storage_info(&info.id)
                .await
                .map(|proj| proj.id)
                .or_else(|| Some(info.id.clone())),
            None => None,
        };
        let is_assistant_workspace = is_assistant_workspace_path(
            &self.adapter.workspaces,
            Path::new(&workspace),
            workspace_info.as_ref(),
        );
        let mut assistant_owner_ids = Vec::new();
        if is_assistant_workspace {
            if let Some(id) = workspace_info
                .as_ref()
                .and_then(|info| info.assistant_id.as_deref())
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
            .map(|info| PathBuf::from(&info.root_path))
            .unwrap_or_else(|| PathBuf::from(&workspace));

        let entry = self.build_workspace_entry_sync(
            workspace.clone(),
            workspace_root_path,
            project_workspace_id,
            is_assistant_workspace,
            assistant_owner_ids,
        );
        if let Ok(mut guard) = self.cached_tool_count.lock() {
            *guard = Some(entry.provider.list_tools().len());
        }
        if let Ok(mut servers) = self.servers.lock() {
            servers.insert(workspace, entry.clone());
        }
        entry
    }

    async fn resolve_default_workspace_key(&self, workspace_root: Option<&Path>) -> String {
        if let Some(path) = workspace_root {
            if let Some(canonical) = canonical_workspace_root(path) {
                return canonical.to_string_lossy().into_owned();
            }
            return path.to_string_lossy().into_owned();
        }
        if let Some(active) = self.adapter.workspaces.get_active().await {
            if let Some(canonical) = canonical_workspace_root(Path::new(&active.root_path)) {
                return canonical.to_string_lossy().into_owned();
            }
            return active.root_path;
        }
        if let Some(first) = self
            .adapter
            .workspaces
            .get_opened()
            .await
            .into_iter()
            .next()
        {
            if let Some(canonical) = canonical_workspace_root(Path::new(&first.root_path)) {
                return canonical.to_string_lossy().into_owned();
            }
            return first.root_path;
        }
        self.adapter.roots.user_root.to_string_lossy().into_owned()
    }

    /// Binds `127.0.0.1:0`, registers the loopback endpoint + HMAC secret with
    /// `openbitfun_core::flint_mcp_orchestration::register_loopback_base`, and
    /// spawns the Axum HTTP server task. Idempotent if already running.
    pub async fn start(self: &Arc<Self>) -> Result<String, String> {
        // Publish the listener/token and reopen job admission as one lifecycle
        // operation with respect to shutdown, including while bind is pending.
        let mut server_task = self.server_task.lock().await;
        if self
            .started
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            if let Some(url) = self.endpoint() {
                return Ok(url);
            }
            return Err("Flint Orchestration MCP loopback server is already starting".to_string());
        }

        let addr: SocketAddr = ([127, 0, 0, 1], 0).into();
        let listener = match tokio::net::TcpListener::bind(addr).await {
            Ok(listener) => listener,
            Err(error) => {
                self.started.store(false, Ordering::SeqCst);
                return Err(format!(
                    "Flint Orchestration MCP loopback bind failed: {error}"
                ));
            }
        };
        let bound = match listener.local_addr() {
            Ok(bound) => bound,
            Err(error) => {
                self.started.store(false, Ordering::SeqCst);
                return Err(format!(
                    "Flint Orchestration MCP local_addr failed: {error}"
                ));
            }
        };

        self.adapter.live_bg_jobs.lock().await.closing = false;
        register_live_bg_job_adapter(self.adapter.clone());
        let url = format!("http://127.0.0.1:{}/mcp", bound.port());
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            self.adapter.set_runtime_handle(handle);
        }
        if let Ok(mut guard) = self.endpoint.lock() {
            *guard = Some(url.clone());
        }
        if let Ok(mut guard) = self.bound_addr.lock() {
            *guard = Some(bound);
        }
        let token = CancellationToken::new();
        if let Ok(mut guard) = self.shutdown_token.lock() {
            *guard = Some(token.clone());
        }

        // Publish to `openbitfun_core::flint_mcp_orchestration` so `openbitfun-acp`
        // and `acp_bridge`'s `workspace_http_mcp_resolver` receive live credentials.
        register_loopback_base(url.clone(), self.secret);
        let _ = self.compute_tool_count();
        log::info!("Flint Daemon Orchestration MCP loopback server listening on {url}");

        let router = Router::new()
            .route(
                "/mcp",
                post(handle_mcp_http_post)
                    .get(handle_mcp_http_get)
                    .delete(handle_mcp_http_delete),
            )
            .with_state(Arc::clone(self));

        let shutdown_signal = token.clone();
        let handle = tokio::spawn(async move {
            let serve = axum::serve(listener, router).with_graceful_shutdown(async move {
                shutdown_signal.cancelled().await;
            });
            if let Err(error) = serve.await {
                log::warn!("Flint Daemon Orchestration MCP loopback server stopped: {error}");
            }
        });
        *server_task = Some(handle);
        Ok(url)
    }

    /// Fire-and-forget startup helper suitable for `DaemonRouter::on_startup`.
    pub fn start_background(self: &Arc<Self>) {
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            log::warn!(
                "Flint Daemon Orchestration MCP loopback server skipped start_background: no active Tokio runtime"
            );
            return;
        };
        let server = Arc::clone(self);
        handle.spawn(async move {
            if let Err(error) = server.start().await {
                log::warn!(
                    "Flint Daemon Orchestration MCP loopback server failed to start: {error}"
                );
            }
        });
    }

    /// Stops admission and waits for live monitors to clean up their trees,
    /// drain inherited pipes and publish terminal metadata.
    pub async fn shutdown(&self) {
        let mut server_task = self.server_task.lock().await;
        if let Some(token) = self.shutdown_token.lock().ok().and_then(|mut g| g.take()) {
            token.cancel();
        }
        let live_jobs = {
            let mut jobs = self.adapter.live_bg_jobs.lock().await;
            jobs.closing = true;
            jobs.latest_wakeup.clear();
            jobs.by_id.values().cloned().collect::<Vec<_>>()
        };
        for result in futures_util::future::join_all(
            live_jobs.into_iter().map(|live| cancel_live_bg_job(live, false)),
        )
        .await
        {
            if let Err(error) = result {
                log::warn!("Background job shutdown failed: {error}");
            }
        }
        if let Some(handle) = server_task.take() {
            let _ = handle.await;
        }
        if let Ok(mut guard) = self.endpoint.lock() {
            *guard = None;
        }
        if let Ok(mut guard) = self.bound_addr.lock() {
            *guard = None;
        }
        if let Ok(mut servers) = self.servers.lock() {
            servers.clear();
        }
        self.started.store(false, Ordering::SeqCst);
    }

    /// Lists every orchestration tool definition for `workspace_root` (or the active workspace).
    pub async fn list_tools(&self, workspace_root: Option<&Path>) -> Vec<McpToolDefinition> {
        let key = self.resolve_default_workspace_key(workspace_root).await;
        let entry = self.workspace_entry(key).await;
        entry.provider.list_tools()
    }

    /// Invokes an orchestration tool in-process (for `DaemonKernelManager` / built-in kernel).
    pub async fn call_tool(
        &self,
        tool_name: &str,
        args: Value,
        workspace_root: Option<&Path>,
    ) -> Result<Value, String> {
        self.call_from_session(tool_name, args, workspace_root, None)
            .await
    }

    pub(crate) async fn call_from_session(
        &self,
        tool_name: &str,
        args: Value,
        workspace_root: Option<&Path>,
        session_id: Option<String>,
    ) -> Result<Value, String> {
        let key = self.resolve_default_workspace_key(workspace_root).await;
        // The default key may be the selected UI workspace. It is never proof
        // of the calling turn's identity when the host omitted its cwd.
        let source = if workspace_root.is_some() {
            self.delivery_source(tool_name, &key, session_id).await
        } else {
            None
        };
        let entry = self.workspace_entry(key).await;
        let provider = Arc::clone(&entry.provider);
        let name = tool_name.to_string();
        let mut arguments = if args.is_null() { json!({}) } else { args };
        normalize_tool_arguments(tool_name, &mut arguments);
        tokio::task::spawn_blocking(move || {
            with_tracked_delivery_source(source, || provider.call_tool(&name, &arguments))
        })
        .await
        .map_err(|err| format!("In-process MCP tool task failed: {err}"))?
        .map(|res| res.value)
        .map_err(|err| err.to_string())
    }

    async fn delivery_source(
        &self,
        tool: &str,
        cwd: &str,
        session_id: Option<String>,
    ) -> Option<flint_super_agent::ChiefDeliveryTarget> {
        if !matches!(
            tool,
            "super_agent_dispatch" | "super_agent_propose_workflow"
        ) {
            return None;
        }
        crate::chief_delivery::resolve_source(&self.adapter.sessions, &session_id?, cwd).await
    }

    /// Builds an in-process [`flint_harness::McpToolInvoker`] bound to
    /// `workspace_root` so `DaemonKernelManager` can mount all orchestration
    /// tools as deferred native `KernelTool`s via `McpExtension`.
    pub fn build_in_process_orchestration_tools(
        self: &Arc<Self>,
        workspace_root: Option<PathBuf>,
    ) -> Arc<dyn McpToolInvoker> {
        Arc::new(InProcessOrchestrationMcpInvoker {
            server: Arc::clone(self),
            workspace_root,
        })
    }

    /// Builds a validated ACP harness MCP injection config using the live
    /// loopback endpoint and a workspace-scoped Bearer token.
    pub fn build_injection_for_request(
        &self,
        request: BuildMcpInjectionRequest,
    ) -> Result<AcpInjection, String> {
        if self.endpoint().is_none() {
            return Err("Flint Orchestration MCP server is not running".to_string());
        }
        let harness = parse_acp_harness(&request.harness)?;
        let endpoint = loopback_server_for_workspace(&request.workspace_root)
            .ok_or_else(|| "workspace is not a local workspace".to_string())?;
        let mut injection = InjectionRequest::new(harness, request.workspace_root);
        injection.token = Some(endpoint.token);
        if request.prefer_http {
            injection.transport = Some(FlintMcpTransport::Http);
            injection.http_url = Some(endpoint.url);
        }
        build_injection(injection).map_err(|error| error.to_string())
    }
}

/// Execution-boundary authorization context required before launching ANY
/// verification-gate command (P0-02). Binds the exact caller subject, mission,
/// active attempt token vs authoritative persisted attempt token, task
/// read-only policy, independent execution-authorization verdict, trusted
/// canonical root directory (NEVER copied from the requested `cwd`), and
/// exact persisted `verifySpec.checkCommands` allowlist.
#[derive(Debug, Clone)]
pub(crate) struct VerifyCommandAuthContext<'a> {
    pub caller_subject: &'a str,
    pub mission_id: &'a str,
    pub attempt_id: Option<&'a str>,
    pub expected_attempt_id: Option<&'a str>,
    pub readonly: bool,
    pub exec_authorized: bool,
    pub authorized_root: &'a Path,
    pub allowed_commands: &'a [String],
}

fn contains_readonly_unsafe_shell_meta(command: &str) -> bool {
    command.contains('\n')
        || command.contains('\r')
        || command.contains(';')
        || command.contains("&&")
        || command.contains("||")
        || command.contains('|')
        || command.contains('>')
        || command.contains('<')
        || command.contains('`')
        || command.contains("$(")
}

/// Validates a verification-gate shell command against command-level safety
/// policies before execution (P0-02):
/// - Rejects empty commands
/// - Rejects dangerous shell commands unconditionally
/// - Restricts `readonly` tasks to single `CommandSafety::SafeReadOnly` commands
///   without chaining, redirection, or substitution metacharacters.
pub(crate) fn validate_verify_command_safety(command: &str, readonly: bool) -> Result<(), String> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return Err("Verify gate command must not be empty".to_string());
    }
    if let Some(reason) = flint_kernel::shell::classify_dangerous_command(trimmed) {
        return Err(format!(
            "Verify gate command `{trimmed}` blocked by high-risk command policy: {reason}"
        ));
    }
    if readonly {
        if contains_readonly_unsafe_shell_meta(trimmed) {
            return Err(format!(
                "Verify gate command `{trimmed}` blocked on read-only task: shell chaining, redirection, or substitution is forbidden"
            ));
        }
        if !matches!(
            flint_kernel::shell::classify_command_safety(trimmed),
            flint_kernel::shell::CommandSafety::SafeReadOnly
        ) {
            return Err(format!(
                "Verify gate command `{trimmed}` blocked on read-only task: only read-only commands are permitted"
            ));
        }
    }
    Ok(())
}

/// Unified execution-boundary permission check invoked right before spawning
/// ANY verify-gate command (sync or async bg_job) (P0-02).
pub(crate) fn validate_verify_command_authorization(
    command: &str,
    cwd: &Path,
    auth: &VerifyCommandAuthContext<'_>,
) -> Result<(), String> {
    if auth.caller_subject.trim().is_empty() || auth.mission_id.trim().is_empty() {
        return Err("Verify gate execution rejected: missing authorized subject or mission binding".to_string());
    }
    if !auth.exec_authorized {
        return Err(
            "Verify gate execution rejected: missing independent execution authorization".to_string(),
        );
    }
    let attempt_id = auth
        .attempt_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Verify gate execution rejected: missing active attempt_id".to_string())?;
    let expected_attempt = auth
        .expected_attempt_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "Verify gate execution rejected: missing authoritative attempt_id binding".to_string()
        })?;
    if attempt_id != expected_attempt {
        return Err(format!(
            "Verify gate execution rejected: attempt_id '{attempt_id}' does not match active attempt '{expected_attempt}'"
        ));
    }
    let trimmed_cmd = command.trim();
    if trimmed_cmd.is_empty() {
        return Err("Verify gate command must not be empty".to_string());
    }
    if !auth
        .allowed_commands
        .iter()
        .any(|allowed| allowed.trim() == trimmed_cmd)
    {
        return Err(format!(
            "Verify gate execution rejected: command `{trimmed_cmd}` is not allowlisted in mission verifySpec.checkCommands"
        ));
    }
    if !cwd.is_dir() {
        return Err(format!(
            "Verify gate cwd does not exist or is not a directory: {}",
            cwd.display()
        ));
    }
    let canon_cwd = dunce::canonicalize(cwd).map_err(|err| {
        format!(
            "Verify gate execution rejected: cannot canonicalize cwd {}: {err}",
            cwd.display()
        )
    })?;
    let canon_auth = dunce::canonicalize(auth.authorized_root).map_err(|err| {
        format!(
            "Verify gate execution rejected: cannot canonicalize authorized root {}: {err}",
            auth.authorized_root.display()
        )
    })?;
    if canon_cwd != canon_auth && !canon_cwd.starts_with(&canon_auth) {
        return Err(format!(
            "Verify gate execution rejected: cwd {} escapes authorized root {}",
            canon_cwd.display(),
            canon_auth.display()
        ));
    }
    validate_verify_command_safety(command, auth.readonly)
}

/// Launches a non-blocking, host-managed `bg_jobs` command for an orchestrator
/// verification gate (`MissionVerifySpec`), without injecting a normal session
/// wakeup prompt. Instead, `on_complete(job_id, exit_code, output_tail, cancelled)`
/// fires once the process tree exits and final output drains.
#[allow(clippy::too_many_arguments)]
pub(crate) fn launch_verify_gate_bg_job(
    adapter: DaemonMcpRuntimeAdapter,
    session_id: String,
    workspace_path: String,
    cwd: PathBuf,
    title: String,
    command: String,
    auth: &VerifyCommandAuthContext<'_>,
    reserved_job_id: Option<String>,
    on_complete: VerifyGateJobCallback,
) -> Result<String, String> {
    validate_verify_command_authorization(&command, &cwd, auth)?;
    let handle = adapter
        .runtime_handle()
        .or_else(|| tokio::runtime::Handle::try_current().ok())
        .ok_or_else(|| "No Tokio runtime available for verify-gate background job".to_string())?;
    register_live_bg_job_adapter(adapter.clone());
    let jobs_dir = adapter.flint_native.bg_jobs_dir().to_path_buf();
    let job_id = reserved_job_id
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("job_vg_{}", &Uuid::new_v4().simple().to_string()[..10]));
    let log_path = jobs_dir.join(format!("{job_id}.log"));
    let shell = BgJobShell::Auto;
    let now = Utc::now().to_rfc3339();
    let view = DaemonBackgroundJobView {
        id: job_id.clone(),
        session_id,
        workspace_path,
        title,
        command: command.clone(),
        cwd: cwd.to_string_lossy().into_owned(),
        status: BackgroundJobStatus::Running,
        exit_code: None,
        started_at: now.clone(),
        updated_at: now,
        finished_at: None,
        log_path: log_path.to_string_lossy().into_owned(),
        log_truncated: false,
        last_output_line: None,
        line_count: 0,
        output_bytes: 0,
        last_output_at: None,
        on_complete_prompt: None,
        wake_on_complete: false,
        shell: Some(shell.label(cfg!(windows)).to_string()),
        dismissed: false,
    };

    let ret_job_id = job_id.clone();
    let spawned = block_on_daemon(async move {
        // P1-10: Reserve `starting` slot BEFORE directory/log I/O and check pre-cancel
        // tombstones so cancellation racing during spawn always stops the child.
        struct StartingJobGuard {
            tx: Option<watch::Sender<bool>>,
        }
        impl StartingJobGuard {
            fn finish(&mut self) {
                if let Some(tx) = self.tx.take() {
                    let _ = tx.send(true);
                }
            }
        }
        impl Drop for StartingJobGuard {
            fn drop(&mut self) {
                self.finish();
            }
        }
        let (start_tx, start_rx) = watch::channel(false);
        {
            let mut jobs = adapter.live_bg_jobs.lock().await;
            if jobs.closing {
                return Err(McpToolError::internal(
                    "Background job supervisor is shutting down",
                ));
            }
            if jobs.pre_cancelled_job_ids.remove(&job_id) {
                return Err(McpToolError::internal(format!(
                    "Verify-gate background job {job_id} was cancelled before spawn"
                )));
            }
            jobs.starting_job_ids.insert(job_id.clone(), start_rx);
        }
        let mut start_guard = StartingJobGuard { tx: Some(start_tx) };

        if let Err(err) = tokio::fs::create_dir_all(&jobs_dir).await {
            adapter.live_bg_jobs.lock().await.starting_job_ids.remove(&job_id);
            start_guard.finish();
            return Err(McpToolError::internal(format!("create bg_jobs dir: {err}")));
        }
        let log_file = match OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&log_path)
            .await
        {
            Ok(file) => file,
            Err(err) => {
                adapter.live_bg_jobs.lock().await.starting_job_ids.remove(&job_id);
                start_guard.finish();
                return Err(McpToolError::internal(format!("create verify job log: {err}")));
            }
        };
        {
            let mut jobs = adapter.live_bg_jobs.lock().await;
            if jobs.closing || jobs.pre_cancelled_job_ids.remove(&job_id) {
                jobs.starting_job_ids.remove(&job_id);
                drop(jobs);
                drop(log_file);
                let _ = tokio::fs::remove_file(&log_path).await;
                start_guard.finish();
                return Err(McpToolError::internal(format!(
                    "Verify-gate background job {job_id} was cancelled before spawn"
                )));
            }
        }
        let spawned = {
            let _runtime = handle.enter();
            let shell_plan = shell.resolve(&view.command, cfg!(windows));
            spawn_tokio(&mut build_shell_command_for_plan(&shell_plan, &cwd))
        };
        let (mut child, mut tree) = match spawned {
            Ok(owned) => owned,
            Err(error) => {
                adapter.live_bg_jobs.lock().await.starting_job_ids.remove(&job_id);
                drop(log_file);
                let _ = tokio::fs::remove_file(&log_path).await;
                start_guard.finish();
                return Err(McpToolError::internal(format!(
                    "spawn verify-gate background job: {error}"
                )));
            }
        };
        let stdout = child.stdout.take().expect("piped verify job stdout");
        let stderr = child.stderr.take().expect("piped verify job stderr");
        let cancel_token = CancellationToken::new();
        let (finished_tx, finished) = watch::channel(false);
        let live = Arc::new(TokioMutex::new(LiveBackgroundJob {
            view: view.clone(),
            tail: VecDeque::with_capacity(MAX_BG_JOB_TAIL_LINES),
            pending: [None, None],
            latest_stream: 0,
            started_instant: Instant::now(),
            cancel_token: cancel_token.clone(),
            cancel_notice: AtomicBool::new(false),
            finished,
        }));
        {
            let mut jobs = adapter.live_bg_jobs.lock().await;
            jobs.starting_job_ids.remove(&job_id);
            if jobs.closing || jobs.pre_cancelled_job_ids.remove(&job_id) {
                drop(jobs);
                let _ = tree.terminate();
                let _ = child.start_kill();
                let _ = child.wait().await;
                drop(log_file);
                let _ = tokio::fs::remove_file(&log_path).await;
                let _ = finished_tx.send(true);
                start_guard.finish();
                return Err(McpToolError::internal(format!(
                    "Verify-gate background job {job_id} was cancelled during spawn"
                )));
            }
            jobs.by_id.insert(job_id.clone(), Arc::clone(&live));
        }
        start_guard.finish();
        persist_bg_job_view(&jobs_dir, &view);
        adapter.emit_event(
            BG_JOB_UPDATED_EVENT,
            serde_json::to_value(&view).unwrap_or(Value::Null),
        );

        handle.spawn({
            let adapter = adapter.clone();
            let jobs_dir = jobs_dir.clone();
            async move {
                let stop_drain = CancellationToken::new();
                let output = drain_bg_job_output(
                    stdout,
                    stderr,
                    log_file,
                    &live,
                    &adapter,
                    &jobs_dir,
                    &stop_drain,
                );
                let exit = supervise_bg_job(child, tree, &cancel_token, &stop_drain, output).await;
                let (final_view, tail_text) = {
                    let mut guard = live.lock().await;
                    let finished = Utc::now().to_rfc3339();
                    let (final_status, exit_code) = match exit {
                        Err(error) => {
                            log::warn!("Verify-gate job {job_id} supervision failed: {error}");
                            (BackgroundJobStatus::Failed, None)
                        }
                        Ok(None) => (BackgroundJobStatus::Cancelled, None),
                        Ok(Some(code)) if code.success() => {
                            (BackgroundJobStatus::Completed, code.code())
                        }
                        Ok(Some(code)) => (BackgroundJobStatus::Failed, code.code()),
                    };
                    guard.view.status = final_status;
                    guard.view.exit_code = exit_code;
                    guard.view.updated_at = finished.clone();
                    guard.view.finished_at = Some(finished);
                    let tail = guard.tail_slice(BG_JOB_WAKEUP_TAIL_LINES).join("\n");
                    (guard.view.clone(), tail)
                };
                persist_bg_job_view(&jobs_dir, &final_view);
                adapter.emit_event(
                    BG_JOB_UPDATED_EVENT,
                    serde_json::to_value(&final_view).unwrap_or(Value::Null),
                );
                {
                    let mut jobs = adapter.live_bg_jobs.lock().await;
                    jobs.by_id.remove(&job_id);
                }
                let _ = finished_tx.send(true);
                let exit_code = final_view.exit_code;
                let cancelled = final_view.status == BackgroundJobStatus::Cancelled;
                let cb_job_id = final_view.id.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    on_complete(cb_job_id, exit_code, tail_text, cancelled);
                })
                .await;
            }
        });
        Ok(ret_job_id)
    });
    spawned
        .map_err(|err| err.message)?
        .map_err(|err| err.message)
}

/// Runs a verification-gate command synchronously in `cwd` using the managed
/// process facade (no bare `std::process::Command`). Returns `(exit_code, output_tail)`.
pub(crate) fn run_verify_command_sync(
    cwd: &Path,
    command: &str,
    auth: &VerifyCommandAuthContext<'_>,
) -> Result<(Option<i32>, String), String> {
    validate_verify_command_authorization(command, cwd, auth)?;
    let plan = BgJobShell::Auto.resolve(command, cfg!(windows));
    let mut cmd = flint_host_paths::create_command(&plan.program);
    cmd.args(&plan.args).current_dir(cwd);
    for (k, v) in &plan.env {
        cmd.env(k, v);
    }
    let output = cmd
        .output()
        .map_err(|err| format!("Failed to run verify command `{command}`: {err}"))?;
    let mut combined = String::new();
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !stdout.is_empty() {
        combined.push_str(stdout.as_ref());
    }
    if !stderr.is_empty() {
        if !combined.is_empty() && !combined.ends_with('\n') {
            combined.push('\n');
        }
        combined.push_str(stderr.as_ref());
    }
    let lines: Vec<&str> = combined.lines().collect();
    let tail = if lines.len() > BG_JOB_WAKEUP_TAIL_LINES {
        lines[lines.len() - BG_JOB_WAKEUP_TAIL_LINES..].join("\n")
    } else {
        lines.join("\n")
    };
    Ok((output.status.code(), tail))
}

fn extract_verify_spec_from_obj(
    obj: &mut serde_json::Map<String, Value>,
) -> Result<Option<MissionVerifySpec>, McpToolError> {
    let flat_commands = obj.remove("checkCommands").or_else(|| obj.remove("check_commands"));
    let flat_max_repair = obj
        .remove("maxRepairRounds")
        .or_else(|| obj.remove("max_repair_rounds"));
    let flat_run_bg = obj
        .remove("runViaBgJob")
        .or_else(|| obj.remove("run_via_bg_job"));

    if let Some(raw_spec) = obj.get("verifySpec").cloned().filter(|v| !v.is_null()) {
        let spec: MissionVerifySpec = serde_json::from_value(raw_spec).map_err(|e| {
            McpToolError::invalid_params(format!("Invalid verifySpec object: {e}"))
        })?;
        return Ok(spec.normalized());
    }
    let Some(raw_cmds) = flat_commands.filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    let check_commands: Vec<String> = serde_json::from_value(raw_cmds).map_err(|e| {
        McpToolError::invalid_params(format!("Invalid checkCommands array: {e}"))
    })?;
    let max_repair_rounds = match flat_max_repair.filter(|v| !v.is_null()) {
        Some(v) => serde_json::from_value::<u32>(v).map_err(|e| {
            McpToolError::invalid_params(format!("Invalid maxRepairRounds value: {e}"))
        })?,
        None => flint_super_agent::DEFAULT_VERIFY_MAX_REPAIR_ROUNDS,
    };
    let run_via_bg_job = match flat_run_bg.filter(|v| !v.is_null()) {
        Some(v) => serde_json::from_value::<bool>(v).map_err(|e| {
            McpToolError::invalid_params(format!("Invalid runViaBgJob value: {e}"))
        })?,
        None => true,
    };
    Ok(MissionVerifySpec {
        check_commands,
        max_repair_rounds,
        run_via_bg_job,
    }
    .normalized())
}

fn verify_spec_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "checkCommands": {
                "type": "array",
                "items": { "type": "string" }
            },
            "maxRepairRounds": { "type": "integer", "minimum": 1, "maximum": 5 },
            "runViaBgJob": { "type": "boolean" }
        },
        "required": ["checkCommands"],
        "additionalProperties": false
    })
}

fn map_coord_error(err: anyhow::Error) -> McpToolError {
    let msg = err.to_string();
    let lower = msg.to_lowercase();
    if lower.contains("not found") {
        McpToolError::not_found(msg)
    } else if lower.contains("forbidden") || lower.contains("leaf executors") {
        McpToolError::forbidden(msg)
    } else if lower.contains("required")
        || lower.contains("must not be empty")
        || lower.contains("invalid")
        || lower.contains("cycle")
        || lower.contains("unknown step")
        || lower.contains("duplicate")
        || lower.contains("at least one step")
        || lower.contains("already ")
        || lower.contains("no onrejectmissionid")
        || lower.contains("hash mismatch")
    {
        McpToolError::invalid_params(msg)
    } else {
        McpToolError::internal(msg)
    }
}

fn compact_wave1_dispatch_result(value: Value) -> Value {
    const LIMIT: usize = 240;
    let clip = |v: Option<&Value>| -> Option<Value> {
        let s = v?.as_str()?.trim();
        if s.chars().count() <= LIMIT {
            Some(Value::String(s.to_owned()))
        } else {
            let truncated: String = s.chars().take(LIMIT).collect();
            Some(Value::String(format!("{truncated}…")))
        }
    };
    let copy = |src: &serde_json::Map<String, Value>, keys: &[&str]| {
        let mut out = serde_json::Map::new();
        for key in keys {
            if let Some(val) = src.get(*key) {
                out.insert((*key).to_string(), val.clone());
            }
        }
        out
    };
    let Some(obj) = value.as_object() else {
        return value;
    };
    let mut out = serde_json::Map::new();
    if let Some(mission) = obj.get("mission").and_then(Value::as_object) {
        let mut m = copy(
            mission,
            &[
                "id",
                "title",
                "status",
                "kind",
                "leadAssistantId",
                "workflowId",
                "dependsOnMissionIds",
                "itemId",
                "workspacePath",
                "verifySpec",
                "verifyRoundsUsed",
                "lastVerifyEvidence",
                "reviewOfMissionId",
                "onRejectMissionId",
                "sendBackLimit",
                "sendBackCount",
                "workflowRound",
                "maxRounds",
                "lastSendBackReason",
                "discardReason",
                "redoneFromMissionId",
                "scopeAudit",
                "createdAt",
                "updatedAt",
            ],
        );
        if let Some(summary) = clip(mission.get("summary")) {
            m.insert("summary".to_string(), summary);
        }
        out.insert("mission".to_string(), Value::Object(m));
    }
    if let Some(delegation) = obj.get("delegation").and_then(Value::as_object) {
        let mut d = copy(
            delegation,
            &[
                "delegationId",
                "missionId",
                "targetAssistantId",
                "status",
                "targetWorkspaceId",
                "sessionId",
                "engine",
                "reusedSession",
                "createdAt",
                "updatedAt",
            ],
        );
        if let Some(summary) = clip(delegation.get("summary")) {
            d.insert("summary".to_string(), summary);
        }
        out.insert("delegation".to_string(), Value::Object(d));
    }
    out.insert(
        "workers".to_string(),
        obj.get("workers")
            .cloned()
            .unwrap_or_else(|| Value::Array(Vec::new())),
    );
    Value::Object(out)
}

/// Overlay `ToolProvider` exposing Flint Super-Agent Wave 1 MCP upgrades:
/// - Upgrades `super_agent_propose_workflow` & `super_agent_dispatch` schemas/handlers
///   with `verifySpec` (plus flat `checkCommands`/`maxRepairRounds`/`runViaBgJob`),
///   write-scope arrays, review back-edges (`reviewOf*`, `onReject*`, `sendBackLimit`),
///   and `maxRounds`.
/// - Adds state-mutating write tools `super_agent_freeze_workflow_draft`,
///   `super_agent_redo_mission`, and `super_agent_send_back_mission` (all marked
///   `McpToolCallResult::write`, never read-only).
struct SuperAgentWave1OverlayProvider {
    inner: Arc<dyn ToolProvider>,
    adapter: DaemonMcpRuntimeAdapter,
    workspace_root: PathBuf,
}

impl SuperAgentWave1OverlayProvider {
    fn new(
        inner: Arc<dyn ToolProvider>,
        adapter: DaemonMcpRuntimeAdapter,
        workspace_root: PathBuf,
    ) -> Self {
        Self {
            inner,
            adapter,
            workspace_root,
        }
    }

    fn upgrade_dispatch_schema(def: &mut McpToolDefinition) {
        if let Some(props) = def
            .input_schema
            .get_mut("properties")
            .and_then(Value::as_object_mut)
        {
            props.insert("verifySpec".to_string(), verify_spec_schema());
            props.insert(
                "checkCommands".to_string(),
                json!({ "type": "array", "items": { "type": "string" } }),
            );
            props.insert(
                "maxRepairRounds".to_string(),
                json!({ "type": "integer", "minimum": 1, "maximum": 5 }),
            );
            props.insert("runViaBgJob".to_string(), json!({ "type": "boolean" }));
            props.insert("reviewOfMissionId".to_string(), json!({ "type": "string" }));
            props.insert("onRejectMissionId".to_string(), json!({ "type": "string" }));
            props.insert(
                "sendBackLimit".to_string(),
                json!({ "type": "integer", "minimum": 0, "maximum": 5 }),
            );
            props.insert(
                "maxRounds".to_string(),
                json!({ "type": "integer", "minimum": 1, "maximum": 12 }),
            );
        }
    }

    fn upgrade_propose_workflow_schema(def: &mut McpToolDefinition) {
        if let Some(props) = def
            .input_schema
            .get_mut("properties")
            .and_then(Value::as_object_mut)
        {
            props.insert(
                "maxRounds".to_string(),
                json!({ "type": "integer", "minimum": 1, "maximum": 12 }),
            );
            if let Some(step_props) = props
                .get_mut("steps")
                .and_then(|s| s.get_mut("items"))
                .and_then(|i| i.get_mut("properties"))
                .and_then(Value::as_object_mut)
            {
                step_props.insert(
                    "allowedPaths".to_string(),
                    json!({ "type": "array", "items": { "type": "string" } }),
                );
                step_props.insert(
                    "forbiddenPaths".to_string(),
                    json!({ "type": "array", "items": { "type": "string" } }),
                );
                step_props.insert("verifySpec".to_string(), verify_spec_schema());
                step_props.insert(
                    "checkCommands".to_string(),
                    json!({ "type": "array", "items": { "type": "string" } }),
                );
                step_props.insert(
                    "maxRepairRounds".to_string(),
                    json!({ "type": "integer", "minimum": 1, "maximum": 5 }),
                );
                step_props.insert("runViaBgJob".to_string(), json!({ "type": "boolean" }));
                step_props.insert("reviewOfStepId".to_string(), json!({ "type": "string" }));
                step_props.insert("onRejectStepId".to_string(), json!({ "type": "string" }));
                step_props.insert(
                    "sendBackLimit".to_string(),
                    json!({ "type": "integer", "minimum": 0, "maximum": 5 }),
                );
            }
        }
    }

    fn new_wave1_tools() -> Vec<McpToolDefinition> {
        vec![
            McpToolDefinition {
                name: "super_agent_freeze_workflow_draft".to_string(),
                description: "Freeze (lock planHash against silent edits) or unfreeze a Super-Agent workflow blueprint draft before launch.".to_string(),
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "draftId": { "type": "string", "minLength": 1 },
                        "freeze": { "type": "boolean" }
                    },
                    "required": ["draftId", "freeze"],
                    "additionalProperties": false
                }),
            },
            McpToolDefinition {
                name: "super_agent_redo_mission".to_string(),
                description: "Discard an existing Super-Agent mission with a mandatory discardReason and launch a clean fresh attempt (optionally overriding modelId/reasoningEffort and resetting verify rounds).".to_string(),
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "missionId": { "type": "string", "minLength": 1 },
                        "discardReason": { "type": "string", "minLength": 1 },
                        "overrideModelId": { "type": "string" },
                        "overrideReasoningEffort": { "type": "string" },
                        "resetVerifyRounds": { "type": "boolean" }
                    },
                    "required": ["missionId", "discardReason"],
                    "additionalProperties": false
                }),
            },
            McpToolDefinition {
                name: "super_agent_send_back_mission".to_string(),
                description: "Explicitly bounce a review/gate mission back to its upstream target mission (enforcing per-edge sendBackLimit and workflow maxRounds circuit breakers) with a required reason.".to_string(),
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "missionId": { "type": "string", "minLength": 1 },
                        "reason": { "type": "string", "minLength": 1 }
                    },
                    "required": ["missionId", "reason"],
                    "additionalProperties": false
                }),
            },
        ]
    }
}

impl ToolProvider for SuperAgentWave1OverlayProvider {
    fn list_tools(&self) -> Vec<McpToolDefinition> {
        let mut tools = self.inner.list_tools();
        let mut has_super_agent = false;
        for def in &mut tools {
            match def.name.as_str() {
                "super_agent_dispatch" => {
                    has_super_agent = true;
                    Self::upgrade_dispatch_schema(def);
                }
                "super_agent_propose_workflow" => {
                    has_super_agent = true;
                    Self::upgrade_propose_workflow_schema(def);
                }
                _ => {}
            }
        }
        if has_super_agent {
            tools.extend(Self::new_wave1_tools());
        }
        tools
    }

    fn call_tool(&self, name: &str, arguments: &Value) -> Result<McpToolCallResult, McpToolError> {
        match name {
            "super_agent_dispatch" => {
                let mut normalized = arguments.clone();
                if let Some(obj) = normalized.as_object_mut() {
                    if let Some(spec) = extract_verify_spec_from_obj(obj)? {
                        obj.insert(
                            "verifySpec".to_string(),
                            serde_json::to_value(spec).map_err(|e| McpToolError::internal(e.to_string()))?,
                        );
                    }
                    if obj.get("workspacePath").and_then(Value::as_str).is_none_or(|s| s.trim().is_empty())
                        && obj.get("projectWorkspaceId").and_then(Value::as_str).is_none_or(|s| s.trim().is_empty())
                        && !self.workspace_root.as_os_str().is_empty()
                    {
                        let caller_is_chief = obj
                            .get("callerTier")
                            .and_then(Value::as_str)
                            .is_some_and(|t| t.eq_ignore_ascii_case("chief"));
                        if !caller_is_chief {
                            obj.insert(
                                "workspacePath".to_string(),
                                Value::String(self.workspace_root.to_string_lossy().into_owned()),
                            );
                        }
                    }
                }
                let mut request: DispatchMissionRequest =
                    serde_json::from_value(normalized).map_err(|e| {
                        McpToolError::invalid_params(format!("Invalid dispatch arguments: {e}"))
                    })?;
                // P0-02: Validate verify_spec commands at the HTTP MCP dispatch boundary too.
                if let Some(ref spec) = request.verify_spec {
                    let is_readonly = !request.template_ids.is_empty()
                        && request
                            .template_ids
                            .iter()
                            .all(|t| t.eq_ignore_ascii_case("researcher"));
                    for cmd in &spec.check_commands {
                        validate_verify_command_safety(cmd, is_readonly)
                            .map_err(McpToolError::invalid_params)?;
                    }
                }
                let workspaces = Arc::clone(&self.adapter.workspaces);
                request = block_on_daemon(async move {
                    let caller_tier = request.caller_tier.unwrap_or(AgentTier::Assistant);
                    request.lead_assistant_id =
                        crate::flint_native::resolve_lead_assistant_for_dispatch(
                            &workspaces,
                            &request.lead_assistant_id,
                            caller_tier,
                        )
                        .await?;
                    let explicit_ws = request.workspace_path.clone();
                    request.workspace_path = crate::flint_native::resolve_project_workspace_path(
                        &workspaces,
                        request.workspace_path.take(),
                        request.project_workspace_id.as_deref(),
                    )
                    .await;
                    if request.verify_spec.is_some() {
                        crate::flint_native::validate_dispatch_verify_workspace(
                            &workspaces,
                            explicit_ws.as_deref(),
                            request.project_workspace_id.as_deref(),
                        )
                        .await?;
                    }
                    Ok::<_, String>(request)
                })?
                .map_err(McpToolError::invalid_params)?;
                request.chief_delivery = current_delivery_source();
                let coord = self.adapter.flint_native.coordinator();
                let result = coord.dispatch_mission(request).map_err(map_coord_error)?;
                let raw = serde_json::to_value(&result)
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
                let val = compact_wave1_dispatch_result(raw);
                self.adapter
                    .emit_event(SUPER_AGENT_UPDATED_EVENT, val.clone());
                Ok(McpToolCallResult::write(val))
            }
            "super_agent_propose_workflow" => {
                let mut normalized = arguments.clone();
                if let Some(obj) = normalized.as_object_mut() {
                    if let Some(steps) = obj.get_mut("steps").and_then(Value::as_array_mut) {
                        for step in steps {
                            if let Some(step_obj) = step.as_object_mut() {
                                if let Some(spec) = extract_verify_spec_from_obj(step_obj)? {
                                    step_obj.insert(
                                        "verifySpec".to_string(),
                                        serde_json::to_value(spec)
                                            .map_err(|e| McpToolError::internal(e.to_string()))?,
                                    );
                                }
                            }
                        }
                    }
                }
                let mut request: UpsertWorkflowDraftRequest = serde_json::from_value(normalized)
                    .map_err(|e| {
                        McpToolError::invalid_params(format!(
                            "Invalid workflow draft arguments: {e}"
                        ))
                    })?;
                // P0-02: Validate verify_spec commands at proposal boundary too.
                for step in &request.steps {
                    if let Some(ref spec) = step.verify_spec {
                        for cmd in &spec.check_commands {
                            validate_verify_command_safety(cmd, step.readonly)
                                .map_err(McpToolError::invalid_params)?;
                        }
                    }
                }
                request.source = Some("chief".to_string());
                request.chief_delivery = current_delivery_source();
                let coord = self.adapter.flint_native.coordinator();
                let draft = coord.upsert_workflow_draft(request).map_err(map_coord_error)?;
                let val = serde_json::to_value(&draft)
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
                self.adapter
                    .emit_event(SUPER_AGENT_UPDATED_EVENT, val.clone());
                Ok(McpToolCallResult::write(val))
            }
            "super_agent_freeze_workflow_draft" => {
                let request: FreezeWorkflowDraftRequest =
                    serde_json::from_value(arguments.clone()).map_err(|e| {
                        McpToolError::invalid_params(format!(
                            "Invalid freeze workflow draft arguments: {e}"
                        ))
                    })?;
                let native = Arc::clone(&self.adapter.flint_native);
                let draft = block_on_daemon(async move {
                    crate::flint_native::freeze_workflow_draft_with_resolution(
                        &native,
                        &request.draft_id,
                        request.freeze,
                    )
                    .await
                    .map_err(McpToolError::internal)
                })??;
                let val = serde_json::to_value(&draft)
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
                self.adapter
                    .emit_event(SUPER_AGENT_UPDATED_EVENT, val.clone());
                Ok(McpToolCallResult::write(val))
            }
            "super_agent_redo_mission" => {
                let request: RedoMissionRequest =
                    serde_json::from_value(arguments.clone()).map_err(|e| {
                        McpToolError::invalid_params(format!(
                            "Invalid redo mission arguments: {e}"
                        ))
                    })?;
                // P1-12: Validate and atomically claim redo in SQLite BEFORE stopping
                // any live runtime or verify job. Rejected requests have zero side effects.
                let coord = self.adapter.flint_native.coordinator();
                let (result, cleanup) = coord
                    .redo_mission_with_cleanup(request)
                    .map_err(map_coord_error)?;
                let native = Arc::clone(&self.adapter.flint_native);
                let _ = block_on_daemon(async move {
                    crate::flint_native::cleanup_attempt_targets(
                        &native,
                        &cleanup,
                        "Mission discarded & redone",
                    )
                    .await;
                    Ok::<_, String>(())
                });
                // P1-12: Schedule replacement ONLY after old-attempt cleanup finishes.
                coord.schedule_unlocked();
                let raw = serde_json::to_value(&result)
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
                let val = compact_wave1_dispatch_result(raw);
                self.adapter
                    .emit_event(SUPER_AGENT_UPDATED_EVENT, val.clone());
                Ok(McpToolCallResult::write(val))
            }
            "super_agent_send_back_mission" => {
                let request: SendBackMissionRequest =
                    serde_json::from_value(arguments.clone()).map_err(|e| {
                        McpToolError::invalid_params(format!(
                            "Invalid send-back mission arguments: {e}"
                        ))
                    })?;
                let coord = self.adapter.flint_native.coordinator();
                let (result, cleanup) = coord
                    .send_back_mission_with_cleanup(request)
                    .map_err(map_coord_error)?;
                let native = Arc::clone(&self.adapter.flint_native);
                let _ = block_on_daemon(async move {
                    crate::flint_native::cleanup_attempt_targets(
                        &native,
                        &cleanup,
                        "Mission sent back for rework",
                    )
                    .await;
                    Ok::<_, String>(())
                });
                // P1-12: Schedule bounced target ONLY after old-attempt cleanup finishes.
                if !result.circuit_broken {
                    coord.schedule_unlocked();
                }
                let val = serde_json::to_value(&result)
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
                self.adapter
                    .emit_event(SUPER_AGENT_UPDATED_EVENT, val.clone());
                Ok(McpToolCallResult::write(val))
            }
            _ => self.inner.call_tool(name, arguments),
        }
    }
}

/// Wraps the standard orchestration `ToolProvider` to expose Spark 3.0
/// bidirectional `agent_tools` discovery & invocation (`spark_list_tools` /
/// `spark_invoke_tool`) to every connected ACP engine and in-process session.
struct SparkToolsOverlayProvider {
    inner: Arc<dyn ToolProvider>,
}

impl SparkToolsOverlayProvider {
    fn new(inner: Arc<dyn ToolProvider>) -> Self {
        Self { inner }
    }
}

impl ToolProvider for SparkToolsOverlayProvider {
    fn list_tools(&self) -> Vec<McpToolDefinition> {
        let mut tools = self.inner.list_tools();
        tools.push(McpToolDefinition {
            name: "spark_list_tools".to_string(),
            description: "Discover Spark 3.0 `agent_tools` declared by installed Sparks and live mounted Spark bridges.".to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "sparkId": { "type": "string", "description": "Optional Spark ID to filter tools." }
                },
                "additionalProperties": false
            }),
        });
        tools.push(McpToolDefinition {
            name: "spark_invoke_tool".to_string(),
            description: "Invoke a Spark 3.0 `agent_tool` on an installed Spark (auto-waking idle Sparks via SparkKeepAliveHost when needed).".to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "sparkId": { "type": "string", "description": "Target Spark ID." },
                    "toolName": { "type": "string", "description": "Spark tool / action name (e.g. wave.next, focus.start)." },
                    "params": { "type": "object", "description": "Optional JSON object parameters." },
                    "autoWake": { "type": "boolean", "description": "Auto-wake unmounted Spark in background host (default true)." },
                    "timeoutMs": { "type": "integer", "description": "Optional timeout in ms (100..60000)." }
                },
                "required": ["sparkId", "toolName"],
                "additionalProperties": false
            }),
        });
        tools
    }

    fn call_tool(&self, name: &str, arguments: &Value) -> Result<McpToolCallResult, McpToolError> {
        match name {
            "spark_list_tools" => {
                let spark_id = arguments
                    .get("sparkId")
                    .or_else(|| arguments.get("spark_id"))
                    .or_else(|| arguments.get("appId"))
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let result = block_on_daemon(async move {
                    crate::spark_runtime_bridge::spark_surface_bridge::global()
                        .list_agent_tools(spark_id.as_deref())
                        .await
                })?
                .map_err(McpToolError::internal)?;
                Ok(McpToolCallResult::read(result))
            }
            "spark_invoke_tool" => {
                let spark_id = arguments
                    .get("sparkId")
                    .or_else(|| arguments.get("spark_id"))
                    .or_else(|| arguments.get("appId"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .ok_or_else(|| {
                        McpToolError::invalid_params("spark_invoke_tool requires sparkId")
                    })?;
                let tool_name = arguments
                    .get("toolName")
                    .or_else(|| arguments.get("tool_name"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .ok_or_else(|| {
                        McpToolError::invalid_params("spark_invoke_tool requires toolName")
                    })?;
                let params = arguments
                    .get("params")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                let auto_wake = arguments
                    .get("autoWake")
                    .or_else(|| arguments.get("auto_wake"))
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let timeout_ms = arguments
                    .get("timeoutMs")
                    .or_else(|| arguments.get("timeout_ms"))
                    .and_then(Value::as_u64);
                let result = block_on_daemon(async move {
                    crate::spark_runtime_bridge::spark_surface_bridge::global()
                        .invoke_agent_tool(&spark_id, &tool_name, params, auto_wake, timeout_ms)
                        .await
                })?
                .map_err(McpToolError::internal)?;
                Ok(McpToolCallResult::write(result))
            }
            _ => self.inner.call_tool(name, arguments),
        }
    }
}

/// In-process [`flint_harness::McpToolInvoker`] exposing every `flint-orchestration`
/// tool (`worker_*`, `item_*`, `new_chat`, `board_post`, `memory_*`, `super_agent_*`,
/// `job_*`, `fingerprint_browser_*`) directly to `flint-kernel` sessions.
pub struct InProcessOrchestrationMcpInvoker {
    server: Arc<DaemonMcpOrchestrationServer>,
    workspace_root: Option<PathBuf>,
}

#[async_trait]
impl McpToolInvoker for InProcessOrchestrationMcpInvoker {
    async fn list_tools(&self) -> Vec<McpToolDescriptor> {
        self.server
            .list_tools(self.workspace_root.as_deref())
            .await
            .into_iter()
            .map(|def| McpToolDescriptor {
                server_name: SERVER_NAME.to_string(),
                tool_name: def.name,
                description: def.description,
                input_schema: def.input_schema,
            })
            .collect()
    }

    async fn call_tool(
        &self,
        _server_name: &str,
        tool_name: &str,
        arguments: Value,
    ) -> Result<Value, String> {
        self.server
            .call_tool(tool_name, arguments, self.workspace_root.as_deref())
            .await
    }
}

// ============================================================================
// Axum Loopback HTTP Handlers
// ============================================================================

fn extract_authorized_workspace(headers: &HeaderMap) -> Option<(String, Option<String>)> {
    headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .and_then(authenticate_loopback_caller)
}

/// Keep the advertised schemas canonical. Other tools and unparseable
/// payloads go through the original JSON-RPC framing unchanged.
fn normalize_memory_call_payload(body: String) -> String {
    let Ok(mut request) = serde_json::from_str::<Value>(body.trim()) else {
        return body;
    };
    if request["method"] != "tools/call" {
        return body;
    }
    let name = match request["params"]["name"].as_str() {
        Some(TOOL_MEMORY_SEARCH) => TOOL_MEMORY_SEARCH,
        Some(TOOL_MEMORY_REMEMBER) => TOOL_MEMORY_REMEMBER,
        _ => return body,
    };
    let Some(arguments) = request.pointer_mut("/params/arguments") else {
        return body;
    };
    normalize_tool_arguments(name, arguments);
    request.to_string()
}

async fn handle_mcp_http_post(
    AxumState(server_host): AxumState<Arc<DaemonMcpOrchestrationServer>>,
    headers: HeaderMap,
    body: String,
) -> (StatusCode, [(header::HeaderName, &'static str); 1], String) {
    let json_ct = [(header::CONTENT_TYPE, "application/json")];
    let Some((workspace, session_id)) = extract_authorized_workspace(&headers) else {
        return (
            StatusCode::UNAUTHORIZED,
            json_ct,
            "{\"error\":\"unauthorized\"}".to_string(),
        );
    };
    let source = if session_id.is_some() {
        let request = serde_json::from_str::<Value>(&body).unwrap_or_default();
        let tool = request["params"]["name"].as_str().unwrap_or_default();
        server_host
            .delivery_source(tool, &workspace, session_id)
            .await
    } else {
        None
    };
    let entry = server_host.workspace_entry(workspace).await;
    let mcp_server = Arc::clone(&entry.server);
    let response = tokio::task::spawn_blocking(move || {
        let body = normalize_memory_call_payload(body);
        with_tracked_delivery_source(source, || {
            StreamableHttpFraming::handle_request(&mcp_server, &body)
        })
    })
    .await
    .ok()
    .flatten();
    match response {
        Some(payload) => (StatusCode::OK, json_ct, payload),
        None => (StatusCode::ACCEPTED, json_ct, String::new()),
    }
}

async fn handle_mcp_http_get(
    headers: HeaderMap,
) -> (StatusCode, [(header::HeaderName, &'static str); 1], String) {
    let json_ct = [(header::CONTENT_TYPE, "application/json")];
    if extract_authorized_workspace(&headers).is_none() {
        return (
            StatusCode::UNAUTHORIZED,
            json_ct,
            "{\"error\":\"unauthorized\"}".to_string(),
        );
    }
    (
        StatusCode::METHOD_NOT_ALLOWED,
        json_ct,
        "{\"error\":\"SSE stream is not offered; use POST /mcp\"}".to_string(),
    )
}

async fn handle_mcp_http_delete(
    headers: HeaderMap,
) -> (StatusCode, [(header::HeaderName, &'static str); 1], String) {
    let json_ct = [(header::CONTENT_TYPE, "application/json")];
    if extract_authorized_workspace(&headers).is_none() {
        return (
            StatusCode::UNAUTHORIZED,
            json_ct,
            "{\"error\":\"unauthorized\"}".to_string(),
        );
    }
    (StatusCode::NO_CONTENT, json_ct, String::new())
}

// ============================================================================
// Daemon JSON-RPC Command Registration
// ============================================================================

/// Registers real `flint_mcp_server_status` and `flint_mcp_build_injection`
/// commands backed by [`DaemonMcpOrchestrationServer`].
pub fn register_mcp_orchestration_commands(
    router: &mut DaemonRouter,
    server: Arc<DaemonMcpOrchestrationServer>,
) {
    {
        let server = Arc::clone(&server);
        router.register("flint_mcp_server_status", move |_params, _events| {
            let server = Arc::clone(&server);
            async move {
                serde_json::to_value(server.status())
                    .map_err(|err| format!("Failed to serialize MCP server status: {err}"))
            }
        });
    }

    {
        let server = Arc::clone(&server);
        router.register("flint_mcp_build_injection", move |params, _events| {
            let server = Arc::clone(&server);
            async move {
                let req = unwrap_request(&params);
                let parsed: BuildMcpInjectionRequest = serde_json::from_value(req.clone())
                    .map_err(|err| format!("Invalid flint_mcp_build_injection params: {err}"))?;
                let injection = server.build_injection_for_request(parsed)?;
                serde_json::to_value(injection)
                    .map_err(|err| format!("Failed to serialize MCP injection: {err}"))
            }
        });
    }

    // Live-aware detached background job RPCs (override static disk-only fallbacks
    // in `flint_native.rs` so the UI receives live tailLines, real process-tree
    // cancellation, and live `flint://bg-job-updated` pushes).
    {
        let adapter = server.adapter.clone();
        router.register("flint_bg_job_list", move |params, _events| {
            let adapter = adapter.clone();
            async move {
                let req = unwrap_request(&params);
                let session_filter = req
                    .get("sessionId")
                    .or_else(|| req.get("session_id"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let workspace_filter = req
                    .get("workspacePath")
                    .or_else(|| req.get("workspace_path"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let include_dismissed = req
                    .get("includeDismissed")
                    .or_else(|| req.get("include_dismissed"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);

                let jobs_dir = adapter.flint_native.bg_jobs_dir().to_path_buf();
                let mut by_id = tokio::task::spawn_blocking(move || {
                    let mut map: HashMap<String, DaemonBackgroundJobView> = HashMap::new();
                    if let Ok(entries) = std::fs::read_dir(&jobs_dir) {
                        for entry in entries.flatten() {
                            let path = entry.path();
                            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                                continue;
                            }
                            if let Ok(raw) = std::fs::read_to_string(&path) {
                                if let Ok(job) =
                                    serde_json::from_str::<DaemonBackgroundJobView>(&raw)
                                {
                                    map.insert(job.id.clone(), job);
                                }
                            }
                        }
                    }
                    map
                })
                .await
                .map_err(|err| format!("bg job list task failed: {err}"))?;

                let live_entries: Vec<Arc<TokioMutex<LiveBackgroundJob>>> = adapter
                    .live_bg_jobs
                    .lock()
                    .await
                    .by_id
                    .values()
                    .cloned()
                    .collect();
                for live in live_entries {
                    let guard = live.lock().await;
                    by_id.insert(guard.view.id.clone(), guard.view.clone());
                }

                let mut jobs: Vec<DaemonBackgroundJobView> = by_id
                    .into_values()
                    .filter(|job| include_dismissed || !job.dismissed)
                    .filter(|job| match session_filter.as_deref() {
                        Some(sid) => job.session_id == sid,
                        None => true,
                    })
                    .filter(|job| match workspace_filter.as_deref() {
                        Some(ws) => job.workspace_path.eq_ignore_ascii_case(ws),
                        None => true,
                    })
                    .collect();
                jobs.sort_by(|a, b| {
                    b.status
                        .is_active()
                        .cmp(&a.status.is_active())
                        .then_with(|| b.started_at.cmp(&a.started_at))
                        .then_with(|| a.id.cmp(&b.id))
                });
                serde_json::to_value(&jobs)
                    .map_err(|err| format!("Failed to serialize bg job list: {err}"))
            }
        });
    }

    {
        let adapter = server.adapter.clone();
        router.register("flint_bg_job_read", move |params, _events| {
            let adapter = adapter.clone();
            async move {
                let req = unwrap_request(&params);
                let job_id = req
                    .get("jobId")
                    .or_else(|| req.get("job_id"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| "Missing 'jobId' parameter".to_string())?
                    .to_string();
                let tail_limit = req
                    .get("tailLines")
                    .or_else(|| req.get("tail_lines"))
                    .and_then(Value::as_u64)
                    .map(|n| n as usize)
                    .unwrap_or(DEFAULT_BG_JOB_TAIL_LINES)
                    .clamp(1, MAX_BG_JOB_TAIL_LINES);

                let live = adapter.live_bg_jobs.lock().await.by_id.get(&job_id).cloned();
                if let Some(live) = live {
                    let guard = live.lock().await;
                    let job = guard.view.clone();
                    let tail = guard.status_tail(tail_limit);
                    drop(guard);
                    let detail = tokio::task::spawn_blocking(move || {
                        DaemonBackgroundJobDetail::snapshot(job, Some(tail), tail_limit)
                    }).await.map_err(|err| format!("bg job read task failed: {err}"))?;
                    return serde_json::to_value(&detail)
                        .map_err(|err| format!("Failed to serialize live bg job detail: {err}"));
                }

                let jobs_dir = adapter.flint_native.bg_jobs_dir().to_path_buf();
                let meta_path = jobs_dir.join(format!("{}.json", sanitize_id_component(&job_id)));
                tokio::task::spawn_blocking(move || -> Result<Value, String> {
                    if !meta_path.is_file() {
                        return Ok(Value::Null);
                    }
                    let raw = std::fs::read_to_string(&meta_path)
                        .map_err(|err| format!("Failed to read job '{job_id}': {err}"))?;
                    let job: DaemonBackgroundJobView = serde_json::from_str(&raw)
                        .map_err(|err| format!("Invalid job JSON for '{job_id}': {err}"))?;
                    let detail = DaemonBackgroundJobDetail::snapshot(job, None, tail_limit);
                    serde_json::to_value(&detail)
                        .map_err(|err| format!("Failed to serialize bg job detail: {err}"))
                })
                .await
                .map_err(|err| format!("bg job read task failed: {err}"))?
            }
        });
    }

    {
        let adapter = server.adapter.clone();
        router.register("flint_bg_job_cancel", move |params, events| {
            let adapter = adapter.clone();
            async move {
                let req = unwrap_request(&params);
                let Some(job_id) = req
                    .get("jobId")
                    .or_else(|| req.get("job_id"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                else {
                    return Ok(Value::Null);
                };
                let jobs_dir = adapter.flint_native.bg_jobs_dir().to_path_buf();
                let live = adapter
                    .live_bg_jobs
                    .lock()
                    .await
                    .by_id
                    .get(&job_id)
                    .cloned();
                if let Some(live) = live {
                    let updated = cancel_live_bg_job(live, true).await?;
                    return serde_json::to_value(updated).map_err(|err| err.to_string());
                }

                let meta_path = jobs_dir.join(format!("{}.json", sanitize_id_component(&job_id)));
                let updated =
                    tokio::task::spawn_blocking(move || -> Option<DaemonBackgroundJobView> {
                        if !meta_path.is_file() {
                            return None;
                        }
                        let raw = std::fs::read_to_string(&meta_path).ok()?;
                        let mut job: DaemonBackgroundJobView = serde_json::from_str(&raw).ok()?;
                        if !job.status.is_active() {
                            return Some(job);
                        }
                        let now = Utc::now().to_rfc3339();
                        job.status = BackgroundJobStatus::Cancelled;
                        job.updated_at = now.clone();
                        if job.finished_at.is_none() {
                            job.finished_at = Some(now);
                        }
                        persist_bg_job_view(&jobs_dir, &job);
                        Some(job)
                    })
                    .await
                    .map_err(|err| format!("bg job cancel task failed: {err}"))?;
                match updated {
                    Some(job) => {
                        let val = serde_json::to_value(&job).unwrap_or(Value::Null);
                        events.emit(BG_JOB_UPDATED_EVENT, val.clone());
                        Ok(val)
                    }
                    None => Ok(Value::Null),
                }
            }
        });
    }

    {
        let adapter = server.adapter.clone();
        router.register("flint_bg_job_dismiss", move |params, events| {
            let adapter = adapter.clone();
            async move {
                let req = unwrap_request(&params);
                let Some(job_id) = req
                    .get("jobId")
                    .or_else(|| req.get("job_id"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                else {
                    return Ok(Value::Null);
                };
                let jobs_dir = adapter.flint_native.bg_jobs_dir().to_path_buf();
                let live = {
                    let mut jobs = adapter.live_bg_jobs.lock().await;
                    jobs.revoke_wakeup(&job_id);
                    jobs.by_id.get(&job_id).cloned()
                };
                if let Some(live) = live {
                    let updated = {
                        let mut guard = live.lock().await;
                        guard.view.dismissed = true;
                        guard.view.updated_at = Utc::now().to_rfc3339();
                        guard.view.clone()
                    };
                    persist_bg_job_view(&jobs_dir, &updated);
                    let val = serde_json::to_value(&updated).unwrap_or(Value::Null);
                    events.emit(BG_JOB_UPDATED_EVENT, val.clone());
                    return Ok(val);
                }

                let meta_path = jobs_dir.join(format!("{}.json", sanitize_id_component(&job_id)));
                let updated =
                    tokio::task::spawn_blocking(move || -> Option<DaemonBackgroundJobView> {
                        if !meta_path.is_file() {
                            return None;
                        }
                        let raw = std::fs::read_to_string(&meta_path).ok()?;
                        let mut job: DaemonBackgroundJobView = serde_json::from_str(&raw).ok()?;
                        job.dismissed = true;
                        job.updated_at = Utc::now().to_rfc3339();
                        persist_bg_job_view(&jobs_dir, &job);
                        Some(job)
                    })
                    .await
                    .map_err(|err| format!("bg job dismiss task failed: {err}"))?;
                match updated {
                    Some(job) => {
                        let val = serde_json::to_value(&job).unwrap_or(Value::Null);
                        events.emit(BG_JOB_UPDATED_EVENT, val.clone());
                        Ok(val)
                    }
                    None => Ok(Value::Null),
                }
            }
        });
    }
}

// ============================================================================
// Unit Tests
// ============================================================================

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::sync::LazyLock;

    /// Serializes tests that publish into the process-global
    /// `openbitfun_core::flint_mcp_orchestration::register_loopback_base` slot.
    pub(crate) static LOOPBACK_TEST_LOCK: LazyLock<TokioMutex<()>> =
        LazyLock::new(|| TokioMutex::new(()));

    /// Serializes tests that install the process-global wake settlement /
    /// cancel no-delivery hooks, which would otherwise overwrite each other
    /// while lib tests run in parallel.
    static BG_HOOK_TEST_LOCK: LazyLock<TokioMutex<()>> = LazyLock::new(|| TokioMutex::new(()));

    /// Cross-module test hook: flint_native tests that build coordinators also
    /// (re)install the process-global wake settlement / resume / progress
    /// hooks, so they must serialize against the mcp_orchestration hook tests
    /// through this same guard instead of overwriting each other mid-run.
    pub(crate) fn bg_hook_test_lock() -> &'static TokioMutex<()> {
        &BG_HOOK_TEST_LOCK
    }

    struct TestHarness {
        root_dir: PathBuf,
        workspace_dir: PathBuf,
        server: Arc<DaemonMcpOrchestrationServer>,
        events: DaemonEventBus,
    }

    impl TestHarness {
        async fn new(prefix: &str) -> Self {
            let root_dir = std::env::temp_dir().join(format!("{prefix}-{}", Uuid::new_v4()));
            let workspace_dir = root_dir.join("workspace");
            std::fs::create_dir_all(&workspace_dir).expect("create workspace dir");

            let roots = FlintStorageRoots::from_test_root(root_dir.clone());
            let config = Arc::new(ConfigStore::new(roots.user_root.join("config.json")));
            let workspaces = Arc::new(WorkspaceStore::with_roots(roots.clone()));
            let _ = workspaces
                .open_path(&workspace_dir.to_string_lossy())
                .await
                .expect("register test workspace");
            let sessions = Arc::new(SessionStore::with_roots(
                roots.clone(),
                Some(Arc::clone(&workspaces)),
            ));
            let flint_native = Arc::new(FlintNativeStore::with_roots(roots.clone()));
            let events = DaemonEventBus::new(64);
            let server = Arc::new(DaemonMcpOrchestrationServer::new(
                roots,
                flint_native,
                workspaces,
                sessions,
                config,
            ));
            server.attach_event_bus(events.clone());

            Self {
                root_dir,
                workspace_dir,
                server,
                events,
            }
        }
    }

    impl Drop for TestHarness {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root_dir);
        }
    }

    fn bg_job_backend(harness: &TestHarness) -> DaemonBackgroundJobBackend {
        DaemonBackgroundJobBackend {
            adapter: harness.server.adapter().clone(),
            workspace_root: harness.workspace_dir.clone(),
        }
    }

    fn bg_job_request(command: &str) -> Value {
        json!({
            "sessionId": "bg-job-test",
            "title": "Background job fixture",
            "command": command,
            "wakeOnComplete": false
        })
    }

    // Wait for publication/removal, not just the shell's exit. The subsequent
    // status query exercises the same on-disk path as a reconnected client.
    async fn finished_bg_job(
        backend: &DaemonBackgroundJobBackend,
        id: &str,
    ) -> DaemonBackgroundJobDetail {
        let live = backend
            .adapter
            .live_bg_jobs
            .lock()
            .await
            .by_id
            .get(id)
            .cloned();
        if let Some(live) = live {
            let mut done = live.lock().await.finished.clone();
            tokio::time::timeout(Duration::from_secs(15), done.wait_for(|done| *done))
                .await
                .expect("background job did not finish")
                .expect("background job monitor disappeared");
        }
        serde_json::from_value(backend.job_status(json!({"jobId": id})).unwrap()).unwrap()
    }

    fn wake_fixture() -> DaemonBackgroundJobView {
        serde_json::from_value(json!({
            "id": "old", "sessionId": "session", "workspacePath": "workspace",
            "title": "build", "command": "compile", "cwd": "workspace",
            "status": "completed", "startedAt": "2000-01-01T00:00:00Z",
            "updatedAt": "2000-01-01T00:00:00Z", "logPath": "fixture.log",
            "lineCount": 0, "wakeOnComplete": true, "dismissed": false
        })).unwrap()
    }

    // ------------------------------------------------------------------
    // Lane 2: delegation cwd inheritance, wake observation, patrol inputs
    // ------------------------------------------------------------------

    struct NoopMergeExecutor;

    #[async_trait]
    impl flint_super_agent::MergeExecutor for NoopMergeExecutor {
        async fn execute_merge(
            &self,
            _req: &flint_super_agent::MergeRequest,
        ) -> flint_super_agent::MergeOutcome {
            flint_super_agent::MergeOutcome::Failed {
                message: "not exercised in tests".to_string(),
            }
        }
    }

    /// Dispatches a Chief mission (no-op launch hook) and binds its delegation
    /// to `session_id`, with the mission executing in `workspace_path`.
    fn dispatch_bound_delegation(
        harness: &TestHarness,
        session_id: &str,
        workspace_path: &Path,
    ) -> flint_super_agent::DelegationRecord {
        let store = harness
            .server
            .adapter()
            .flint_native
            .super_agent_store()
            .clone();
        let memory = flint_super_agent::ChiefMemoryBridge::new(
            store.clone(),
            harness.root_dir.join("chief"),
            Arc::new(VaultSecretStore::new(harness.root_dir.join("secrets"))),
        );
        let coord = flint_super_agent::SuperAgentCoordinator::new(store.clone(), memory, Arc::new(NoopMergeExecutor))
            .with_delegation_launch_hook(Arc::new(|_delegation, _workspace, _mandate| {}));
        let result = coord
            .dispatch_mission(flint_super_agent::DispatchMissionRequest {
                caller_tier: Some(flint_super_agent::AgentTier::Chief),
                lead_assistant_id: "lead".to_string(),
                title: "Lane 2 delegation".to_string(),
                workspace_path: Some(workspace_path.to_string_lossy().into_owned()),
                ..Default::default()
            })
            .expect("dispatch mission");
        let delegation = result
            .delegation
            .expect("chief dispatch creates a delegation");
        assert!(
            store
                .bind_delegation(
                    &delegation.delegation_id,
                    flint_super_agent::DelegationBinding {
                        target_workspace_id: "ws-test",
                        project_workspace_id: None,
                        session_id,
                        turn_id: "dlg_turn_test",
                        engine: "standard",
                        reused_session: false,
                    },
                )
                .expect("bind delegation"),
            "a freshly dispatched delegation must be bindable"
        );
        delegation
    }

    #[tokio::test]
    async fn job_start_inherits_delegation_workspace_when_cwd_is_omitted() {
        let harness = TestHarness::new("bg-job-cwd-inherit").await;
        let repo = harness.root_dir.join("delegation-repo");
        std::fs::create_dir_all(&repo).expect("create delegation workspace");
        dispatch_bound_delegation(&harness, "bg-job-test", &repo);

        let backend = bg_job_backend(&harness);
        let started = backend
            .job_start(json!({
                "sessionId": "bg-job-test",
                "title": "no explicit cwd",
                "command": "echo hi",
                "wakeOnComplete": false
            }))
            .expect("job_start");
        assert_eq!(
            started["cwd"].as_str(),
            Some(repo.to_string_lossy().as_ref()),
            "an omitted cwd must inherit the delegation workspace instead of \
             the assistant's personal workspace"
        );
    }

    #[tokio::test]
    async fn job_start_explicit_cwd_wins_over_delegation_workspace() {
        let harness = TestHarness::new("bg-job-cwd-explicit").await;
        let repo = harness.root_dir.join("delegation-repo");
        std::fs::create_dir_all(&repo).expect("create delegation workspace");
        dispatch_bound_delegation(&harness, "bg-job-test", &repo);

        let backend = bg_job_backend(&harness);
        let started = backend
            .job_start(json!({
                "sessionId": "bg-job-test",
                "title": "explicit cwd",
                "command": "echo hi",
                "cwd": harness.workspace_dir.to_string_lossy(),
                "wakeOnComplete": false
            }))
            .expect("job_start");
        assert_eq!(
            started["cwd"].as_str(),
            Some(harness.workspace_dir.to_string_lossy().as_ref()),
            "an explicit cwd must always win"
        );
    }

    #[tokio::test]
    async fn wake_turn_observation_captures_progress_and_final_report() {
        let (tx, mut rx) = tokio::sync::broadcast::channel(16);
        let observer = tokio::spawn(async move {
            observe_wake_turn_close(&mut rx, "wake-session", None, |_| {}).await
        });
        let send = |event: &str, payload: Value| {
            tx.send(crate::HostEventEnvelope {
                event: event.to_string(),
                payload,
            })
            .expect("observer alive");
        };
        send(
            "agentic://model-round-started",
            json!({"sessionId": "wake-session", "roundIndex": 2}),
        );
        send(
            "agentic://tool-event",
            json!({"sessionId": "wake-session", "toolEvent": {"tool_name": "job_status"}}),
        );
        send(
            "agentic://text-chunk",
            json!({"sessionId": "wake-session", "text": "wrapping up", "contentType": "text"}),
        );
        send(
            "agentic://dialog-turn-completed",
            json!({"sessionId": "wake-session", "finalText": "第二轮真实收口报告"}),
        );

        let observation = observer.await.expect("observer task");
        assert_eq!(observation.max_model_round_index, Some(2));
        assert_eq!(observation.phase, Some(DelegationPhase::Responding));
        assert_eq!(observation.last_tool_name.as_deref(), Some("job_status"));
        assert_eq!(observation.final_report.as_deref(), Some("第二轮真实收口报告"));
        assert!(!observation.turn_failed && !observation.turn_cancelled);
    }

    #[tokio::test]
    async fn patrol_inputs_project_jobs_failures_and_cwd_hint() {
        let _guard = BG_HOOK_TEST_LOCK.lock().await;
        let harness = TestHarness::new("bg-job-patrol-inputs").await;
        let repo = harness.root_dir.join("delegation-repo");
        std::fs::create_dir_all(&repo).expect("create delegation workspace");
        dispatch_bound_delegation(&harness, "dlg-session", &repo);

        let adapter = harness.server.adapter().clone();
        register_live_bg_job_adapter(adapter.clone());
        let jobs_dir = adapter.flint_native.bg_jobs_dir().to_path_buf();
        std::fs::create_dir_all(&jobs_dir).expect("create bg_jobs dir");
        let fixture = |id: &str, status: &str, started_at: &str, cwd: &str| {
            json!({
                "id": id, "sessionId": "dlg-session", "workspacePath": repo.to_string_lossy(),
                "title": id, "command": "cmd", "cwd": cwd, "status": status,
                "startedAt": started_at, "updatedAt": started_at,
                "logPath": format!("{id}.log"),
                "lineCount": 0, "wakeOnComplete": false, "dismissed": false
            })
        };
        for (id, status, started_at, cwd) in [
            (
                "job_stalled",
                "running",
                "2000-01-01T00:00:00Z",
                repo.to_string_lossy().as_ref(),
            ),
            (
                "job_failed",
                "failed",
                "2000-01-02T00:00:00Z",
                harness.root_dir.to_string_lossy().as_ref(),
            ),
        ] {
            let path = jobs_dir.join(format!("{id}.json"));
            std::fs::write(&path, fixture(id, status, started_at, cwd).to_string())
                .expect("persist job fixture");
        }

        let store = adapter.flint_native.super_agent_store().clone();
        let inputs = delegation_bg_job_patrol_inputs(&store).await;
        assert_eq!(inputs.len(), 1, "only the bound delegation carries jobs");
        let input = &inputs[0];
        assert_eq!(input.jobs.len(), 2, "active plus recent finished jobs project");
        assert_eq!(input.jobs[0].job_id, "job_stalled", "oldest first");
        assert_eq!(input.jobs[1].job_id, "job_failed", "newest last");
        let stalled = &input.jobs[0];
        assert_eq!(stalled.status, "running");
        assert!(
            stalled.silent_secs >= DEFAULT_BG_JOB_STALLED_SILENT_SECS,
            "silent since 2000 must exceed the stall threshold: {}",
            stalled.silent_secs
        );
        assert!(stalled.stalled);
        assert_eq!(stalled.cwd.as_deref(), Some(repo.to_string_lossy().as_ref()));
        assert_eq!(
            input.recent_consecutive_failures, 1,
            "the most recent finish failed, the running job before it did not"
        );
        let hint = input
            .cwd_mismatch_hint
            .as_deref()
            .expect("the failed job's cwd sits outside the delegation workspace");
        assert!(
            hint.contains("job_failed") && hint.contains("outside the delegation workspace"),
            "unexpected hint: {hint}"
        );
    }

    #[tokio::test]
    async fn bg_wakeup_revocation_between_dispatch_and_enqueue_is_atomic() {
        for action in ["rerun", "dismiss", "shutdown", "independent"] {
            let old = wake_fixture();
            let jobs = Arc::new(TokioMutex::new(LiveBackgroundJobs::default()));
            jobs.lock().await.register_wakeup(&old);
            let cap = WakeCommit {
                jobs: jobs.clone(),
                job: old.clone(),
                cancel: CancellationToken::new(),
                track_inflight: false,
                retract_tx: None,
            };
            let gate = Arc::new(tokio::sync::Barrier::new(2));
            let handler_gate = gate.clone();
            let handler = tokio::spawn(WAKE_COMMIT.scope(cap, async move {
                let wake = WakeCommit::current(Some(BG_JOB_WAKEUP_ORIGIN), "session").unwrap();
                handler_gate.wait().await;
                handler_gate.wait().await;
                let mut queue = Vec::new();
                wake.commit(|| {
                    queue.push(1);
                    Some("p1".to_string())
                })
                .await;
                wake.commit(|| {
                    queue.push(2);
                    Some("p2".to_string())
                })
                .await;
                queue
            }));
            gate.wait().await;
            {
                let mut state = jobs.lock().await;
                match action {
                    "dismiss" => state.revoke_wakeup(&old.id),
                    "shutdown" => state.closing = true,
                    _ => {
                        let mut next = old.clone();
                        next.id = "new".into();
                        if action == "independent" { next.command = "other".into(); }
                        state.register_wakeup(&next);
                    }
                }
            }
            gate.wait().await;
            let result = handler.await.unwrap();
            assert_eq!(result, if action == "independent" { vec![1] } else { vec![] }, "{action}");
        }
    }

    #[test]
    fn bg_job_wakeup_claim_is_once_and_newest_run_wins_in_either_order() {
        let old = wake_fixture();
        let mut new = old.clone();
        new.id = "new".into();
        let mut other = old.clone();
        other.id = "other".into();
        other.command = "test".into();
        for old_first in [false, true] {
            let mut jobs = LiveBackgroundJobs::default();
            jobs.register_wakeup(&old);
            jobs.register_wakeup(&new);
            jobs.register_wakeup(&other);
            if old_first {
                assert!(!jobs.claim_wakeup(&old));
            }
            assert!(jobs.claim_wakeup(&new));
            assert!(!jobs.claim_wakeup(&new));
            assert!(!jobs.claim_wakeup(&old));
            assert!(jobs.claim_wakeup(&other));
            assert!(jobs.latest_wakeup.is_empty());
        }
        let mut jobs = LiveBackgroundJobs::default();
        jobs.register_wakeup(&new);
        new.dismissed = true;
        assert!(!jobs.claim_wakeup(&new));
        jobs.register_wakeup(&old);
        jobs.closing = true;
        assert!(!jobs.claim_wakeup(&old));
    }

    #[test]
    fn bg_job_powershell_flushes_both_streams_without_wrapping_user_script() {
        let script = "Write-Host 'hello'; exit 17";
        let command = powershell_bg_command(script);
        assert!(command.contains(".AutoFlush = $true"));
        assert!(command.contains("[Console]::SetOut("));
        assert!(command.contains("[Console]::SetError("));
        assert!(command.ends_with(script));
    }

    #[tokio::test]
    async fn bg_job_status_reconciles_disk_and_memory_without_double_counting() {
        let harness = TestHarness::new("bg-status-snapshot").await;
        let path = harness.workspace_dir.join("snapshot.log");
        let mut job = wake_fixture();
        job.log_path = path.to_string_lossy().into_owned();
        std::fs::write(&path, b"one\ntwo").unwrap();
        let detail = DaemonBackgroundJobDetail::snapshot(job, Some(vec!["one".into()]), 1);
        assert_eq!(detail.tail_lines, ["two"]);
        assert_eq!(detail.log_bytes, Some(7));
        assert_eq!(detail.job.output_bytes, 7);
        assert!(detail.log_modified_at.is_some());
        assert_eq!(detail.job.last_output_at, detail.log_modified_at);
        let mut job = detail.job;
        job.output_bytes = 10;
        let detail = DaemonBackgroundJobDetail::snapshot(job, Some(vec!["new".into()]), 1);
        assert_eq!(detail.tail_lines, ["new"]);
        assert_eq!(detail.job.output_bytes, 10);
        assert_eq!(detail.log_bytes, Some(7));
        let mut job = detail.job;
        job.log_truncated = true;
        std::fs::write(&path, b"truncation notice").unwrap();
        let detail = DaemonBackgroundJobDetail::snapshot(job, Some(vec!["new".into()]), 1);
        assert_eq!(detail.tail_lines, ["new"]);
        assert_eq!(detail.job.output_bytes, 10);
    }

    #[tokio::test]
    async fn bg_job_unterminated_stream_yields_bounded_chunks_before_eof() {
        let (mut writer, reader) = tokio::io::duplex(2 * BG_JOB_PIPE_CHUNK_BYTES + 1);
        writer
            .write_all(&vec![0xff; 2 * BG_JOB_PIPE_CHUNK_BYTES + 1])
            .await
            .unwrap();
        let mut pipe = BgJobPipe::new(reader);
        let mut prefix = BgJobLinePrefix::default();
        for _ in 0..2 {
            let bytes = tokio::time::timeout(Duration::from_secs(2), pipe.next_chunk())
                .await
                .expect("reader waited for LF or EOF");
            assert_eq!(bytes.len(), BG_JOB_PIPE_CHUNK_BYTES);
            prefix.consume(&bytes, false, |_| panic!("not a complete line"));
            assert!(prefix.0.len() <= BG_JOB_PREFIX_BYTES);
        }
        drop(writer);
        let rest = pipe.next_chunk().await;
        assert_eq!(rest, [0xff]);
        assert!(pipe.next_chunk().await.is_empty());
        assert!(pipe.closed);
        let mut lines = Vec::new();
        prefix.consume(&rest, true, |line| lines.push(line));
        assert_eq!(lines, vec!["\u{fffd}".repeat(MAX_BG_JOB_LINE_CHARS)]);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn bg_job_drains_both_full_binary_pipes_and_counts_unterminated_line() {
        let harness = TestHarness::new("bg-job-binary").await;
        let backend = bg_job_backend(&harness);
        let mut stdout = vec![0xff; 64 * BG_JOB_PIPE_CHUNK_BYTES + 3];
        stdout.push(b'\n');
        for _ in 0..=MAX_BG_JOB_TAIL_LINES {
            stdout.extend_from_slice(b"stdout-ok\r\n");
        }
        let stderr = [0xfe, 0].repeat(32 * BG_JOB_PIPE_CHUNK_BYTES + 1);
        std::fs::write(harness.workspace_dir.join("out.bin"), &stdout).unwrap();
        std::fs::write(harness.workspace_dir.join("err.bin"), &stderr).unwrap();

        // Fill stderr (without LF) while stdout is open, then fill stdout
        // while stderr is still open. A sequential pipe reader deadlocks.
        #[cfg(unix)]
        let command = "cat err.bin >&2 && cat out.bin";
        #[cfg(windows)]
        let command = r#"$ErrorActionPreference = 'Stop';
            $f = [IO.File]::OpenRead((Resolve-Path err.bin).Path);
            $f.CopyTo([Console]::OpenStandardError()); $f.Dispose();
            $f = [IO.File]::OpenRead((Resolve-Path out.bin).Path);
            $f.CopyTo([Console]::OpenStandardOutput()); $f.Dispose()"#;
        let started = backend.job_start(bg_job_request(command)).unwrap();
        let detail = finished_bg_job(&backend, started["id"].as_str().unwrap()).await;
        assert_eq!(detail.job.status, BackgroundJobStatus::Completed);
        assert_eq!(detail.job.exit_code, Some(0));
        assert_eq!(detail.job.line_count, MAX_BG_JOB_TAIL_LINES + 3);
        assert_eq!(detail.tail_lines.len(), DEFAULT_BG_JOB_TAIL_LINES);
        assert!(detail.tail_lines.iter().any(|line| line == "stdout-ok"));
        assert!(detail
            .tail_lines
            .iter()
            .all(|s| s.chars().count() <= MAX_BG_JOB_LINE_CHARS));

        // Inter-stream ordering is unspecified; each stream's bytes, including
        // invalid UTF-8, NULs and the unterminated record, must be lossless.
        let raw = std::fs::read(detail.job.log_path).unwrap();
        let (actual_stderr, actual_stdout): (Vec<_>, Vec<_>) =
            raw.into_iter().partition(|&b| matches!(b, 0xfe | 0));
        assert_eq!(actual_stdout.len(), stdout.len());
        assert_eq!(actual_stderr.len(), stderr.len());
        assert!(actual_stdout == stdout);
        assert!(actual_stderr == stderr);
    }

    #[tokio::test]
    async fn bg_job_raw_log_caps_disk_and_preserves_the_final_tail() {
        let h = TestHarness::new("bg-log-limit").await;
        let path = h.workspace_dir.join("bounded.log");
        let mut log = BgJobLog {
            file: tokio::fs::File::create(&path).await.unwrap(),
            remaining: 5,
            truncated: false,
        };
        log.record(b"ABCD").await.unwrap();
        log.record(b"E").await.unwrap();
        assert!(!log.truncated);
        let chunk = vec![b'x'; BG_JOB_PIPE_CHUNK_BYTES];
        for _ in 0..16 {
            log.record(&chunk).await.unwrap();
        }
        assert!(log.truncated);
        log.finish(&["actual last line".into()]).await.unwrap();
        assert_eq!(
            std::fs::read(&path).unwrap(),
            [
                b"ABCDE".as_slice(),
                BG_JOB_LOG_LIMIT_NOTICE,
                b"actual last line\n"
            ]
            .concat()
        );
        assert_eq!(read_tail_lines_from_file(&path, 1), ["actual last line"]);
    }

    #[tokio::test]
    async fn bg_job_offline_tail_caps_large_lines_and_survives_invalid_utf8() {
        let harness = TestHarness::new("bg-job-historical-tail").await;
        let path = harness.workspace_dir.join("old.log");
        let mut bytes = b"old\r\n\n".to_vec();
        bytes.extend_from_slice("界".repeat(10 * BG_JOB_PIPE_CHUNK_BYTES).as_bytes());
        bytes.extend_from_slice(b"\r\nbad:\xff\0");
        std::fs::write(&path, bytes).unwrap();
        assert_eq!(
            read_tail_lines_from_file(&path, 3),
            vec![
                String::new(),
                "界".repeat(MAX_BG_JOB_LINE_CHARS),
                "bad:\u{fffd}\0".to_string()
            ]
        );

        // One line spans many backward-scan windows and has no LF at all.
        std::fs::write(&path, vec![0xff; 32 * BG_JOB_PIPE_CHUNK_BYTES]).unwrap();
        assert_eq!(
            read_tail_lines_from_file(&path, 1),
            vec!["\u{fffd}".repeat(MAX_BG_JOB_LINE_CHARS)]
        );
    }

    // This leaf keeps the job's output handles open. Its private socket is a
    // liveness witness independent of PID reuse, zombie reaping and log EOF.
    #[test]
    #[ignore = "spawned inside an owned process tree"]
    fn bg_job_leaf_fixture() {
        let Ok(port) = std::env::var("FLINT_TEST_BG_JOB_LEAF_PORT") else {
            return;
        };
        let mut socket =
            std::net::TcpStream::connect(("127.0.0.1", port.parse::<u16>().unwrap())).unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(120)))
            .unwrap();
        let _ = std::io::Read::read(&mut socket, &mut [0u8; 1]);
    }

    enum TreeTestEnd {
        Cancel,
        ParentExit,
        Shutdown,
    }

    async fn check_bg_job_tree(end: TreeTestEnd) {
        use tokio::io::AsyncReadExt;

        let harness = TestHarness::new("bg-job-tree").await;
        let backend = bg_job_backend(&harness);
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        let exe = std::env::current_exe().unwrap();
        let exe = exe.to_str().unwrap();
        let test = "mcp_orchestration::tests::bg_job_leaf_fixture";
        #[cfg(unix)]
        let command = format!(
            "FLINT_TEST_BG_JOB_LEAF_PORT={port} '{}' --ignored --exact {test} --nocapture & \
             while [ ! -f exit-parent ]; do sleep 0.1; done; exit 23",
            exe.replace('\'', "'\\''")
        );
        #[cfg(windows)]
        let command = format!(
            "$ErrorActionPreference = 'Stop'; $env:FLINT_TEST_BG_JOB_LEAF_PORT = '{port}'; \
             Start-Process -FilePath '{}' -ArgumentList '--ignored --exact {test} --nocapture' -NoNewWindow; \
             while (!(Test-Path -LiteralPath exit-parent)) {{ Start-Sleep -Milliseconds 100 }}; exit 23",
            exe.replace('\'', "''")
        );

        let started = backend.job_start(bg_job_request(&command)).unwrap();
        let id = started["id"].as_str().unwrap();
        let (mut leaf, _) = tokio::time::timeout(Duration::from_secs(30), listener.accept())
            .await
            .expect("descendant never connected")
            .unwrap();
        let (status, code) = match end {
            TreeTestEnd::Cancel => {
                let cancel_backend = bg_job_backend(&harness);
                let target = json!({"jobId": id});
                let reply = tokio::time::timeout(
                    Duration::from_secs(15),
                    tokio::task::spawn_blocking(move || cancel_backend.job_cancel(target)),
                )
                .await
                .expect("cancel hung on inherited pipes")
                .unwrap()
                .unwrap();
                assert_eq!(reply["status"], "cancelled");
                (BackgroundJobStatus::Cancelled, None)
            }
            TreeTestEnd::ParentExit => {
                // Release only the shell. The leaf is still blocked on our socket.
                std::fs::write(harness.workspace_dir.join("exit-parent"), b"go").unwrap();
                (BackgroundJobStatus::Failed, Some(23))
            }
            TreeTestEnd::Shutdown => {
                tokio::time::timeout(Duration::from_secs(15), harness.server.shutdown())
                    .await
                    .expect("shutdown hung on inherited pipes");
                assert!(backend.job_start(bg_job_request(&command)).is_err());
                (BackgroundJobStatus::Cancelled, None)
            }
        };
        let detail = finished_bg_job(&backend, id).await;
        assert_eq!((detail.job.status, detail.job.exit_code), (status, code));
        assert!(detail.job.finished_at.is_some());

        let read = tokio::time::timeout(Duration::from_secs(5), leaf.read(&mut [0u8; 1]))
            .await
            .expect("descendant survived tree cleanup");
        match read {
            Ok(n) => assert_eq!(n, 0, "unexpected data from descendant"),
            Err(e) => assert!(
                matches!(
                    e.kind(),
                    std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::ConnectionAborted
                ),
                "{e}"
            ),
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn bg_job_cancel_terminates_live_descendant() {
        check_bg_job_tree(TreeTestEnd::Cancel).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn bg_job_parent_exit_preserves_code_and_terminates_descendant() {
        check_bg_job_tree(TreeTestEnd::ParentExit).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn bg_job_shutdown_terminates_descendant_and_rejects_late_start() {
        check_bg_job_tree(TreeTestEnd::Shutdown).await;
    }

    #[tokio::test]
    async fn bg_job_drain_timeout_flushes_partial_unterminated_output_and_log() {
        let harness = TestHarness::new("bg-job-drain-timeout-flush").await;
        let adapter = harness.server.adapter().clone();
        let jobs_dir = adapter.flint_native.bg_jobs_dir().to_path_buf();
        std::fs::create_dir_all(&jobs_dir).unwrap();
        let log_path = jobs_dir.join("job_partial_timeout.log");
        let log_file = OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .open(&log_path)
            .await
            .unwrap();
        let initial_updated_at = "2000-01-01T00:00:00+00:00".to_string();
        let view = DaemonBackgroundJobView {
            id: "job_partial_timeout".to_string(),
            session_id: "bg-job-test".to_string(),
            workspace_path: harness.workspace_dir.to_string_lossy().into_owned(),
            title: "Timeout flush fixture".to_string(),
            command: "fixture".to_string(),
            cwd: harness.workspace_dir.to_string_lossy().into_owned(),
            status: BackgroundJobStatus::Running,
            exit_code: None,
            started_at: initial_updated_at.clone(),
            updated_at: initial_updated_at.clone(),
            finished_at: None,
            log_path: log_path.to_string_lossy().into_owned(),
            log_truncated: false,
            last_output_line: None,
            line_count: 0,
            output_bytes: 0,
            last_output_at: None,
            on_complete_prompt: None,
            wake_on_complete: false,
            shell: None,
            dismissed: false,
        };
        let (_finished_tx, finished) = watch::channel(false);
        let live = Arc::new(TokioMutex::new(LiveBackgroundJob {
            view,
            tail: VecDeque::with_capacity(MAX_BG_JOB_TAIL_LINES),
            pending: [None, None],
            latest_stream: 0,
            started_instant: Instant::now(),
            cancel_token: CancellationToken::new(),
            cancel_notice: AtomicBool::new(false),
            finished,
        }));
        let (mut out_tx, out_rx) = tokio::io::duplex(1024);
        let (mut err_tx, err_rx) = tokio::io::duplex(1024);
        let stop_drain = CancellationToken::new();

        // Write an unterminated line to stdout and stderr, keeping both write halves open
        // (simulating an escaped descendant holding the pipes open).
        out_tx.write_all(b"partial-stdout-without-lf").await.unwrap();
        err_tx.write_all(b"partial-stderr-without-lf").await.unwrap();

        let expected = (b"partial-stdout-without-lf".len() + b"partial-stderr-without-lf".len()) as u64;
        let observe = async {
            loop {
                let guard = live.lock().await;
                if guard.view.output_bytes == expected {
                    assert_eq!(guard.view.line_count, 0);
                    assert_eq!(guard.status_tail(2).len(), 2);
                    assert_eq!(guard.status_tail(1).len(), 1);
                    assert!(guard.view.last_output_at.is_some());
                    assert_eq!(std::fs::read(&log_path).unwrap().len() as u64, expected);
                    break;
                }
                drop(guard);
                tokio::task::yield_now().await;
            }
            stop_drain.cancel();
        };
        let drain = drain_bg_job_output(
            out_rx, err_rx, log_file, &live, &adapter, &jobs_dir, &stop_drain,
        );
        tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(drain, observe);
        }).await.expect("short writes must be visible before EOF");
        drop(out_tx);
        drop(err_tx);

        let (tail, updated_at, line_count) = {
            let guard = live.lock().await;
            (
                guard.tail_slice(MAX_BG_JOB_TAIL_LINES),
                guard.view.updated_at.clone(),
                guard.view.line_count,
            )
        };
        assert_eq!(line_count, 2);
        assert_ne!(
            updated_at, initial_updated_at,
            "timeout flush must refresh view.updated_at when partial lines are appended"
        );
        assert!(
            tail.iter().any(|l| l == "partial-stdout-without-lf"),
            "unterminated stdout tail was dropped on drain timeout: {tail:?}"
        );
        assert!(
            tail.iter().any(|l| l == "partial-stderr-without-lf"),
            "unterminated stderr tail was dropped on drain timeout: {tail:?}"
        );
        let raw = std::fs::read_to_string(&log_path).unwrap();
        assert!(raw.contains("partial-stdout-without-lf"), "raw log: {raw:?}");
        assert!(raw.contains("partial-stderr-without-lf"), "raw log: {raw:?}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn chief_dispatch_routes_signed_http_and_kernel_calls_on_one_workspace() {
        use openbitfun_core::flint_mcp_orchestration::acp_injection::loopback_server_for_session;
        let _guard = LOOPBACK_TEST_LOCK.lock().await;
        // Building the Super-Agent backend below re-installs the process-global
        // wake hooks; serialize against the hook tests through their guard.
        let _bg_hook_guard = bg_hook_test_lock().lock().await;
        let harness = TestHarness::new("chief-mcp-route").await;
        let server = &harness.server;
        let host = server.adapter();
        let chief = host
            .workspaces
            .create_assistant_workspace(Some("Chief".into()), None, None)
            .await
            .unwrap();
        host.workspaces
            .update_workspace_info(&json!({"workspaceId": chief.id, "tags": ["flint-chief"]}))
            .await
            .unwrap();
        let lead = host
            .workspaces
            .create_assistant_workspace(Some("Lead".into()), None, None)
            .await
            .unwrap();
        for (sid, engine) in [("chief-a", "acp:antigravity"), ("chief-b", "standard")] {
            crate::flint_native::persist_new_session_record(
                &host.sessions,
                &harness.events,
                sid,
                "Chief",
                engine,
                None,
                None,
                None,
                Some(&chief.id),
                Some(&chief.root_path),
                None,
                None,
                None,
                None,
            )
            .await
            .unwrap();
        }
        let url = server.start().await.unwrap();
        let endpoint = loopback_server_for_session(&chief.root_path, "chief-a").unwrap();
        let args = json!({"callerTier":"chief", "title":"Verify source", "leadAssistantId":lead.assistant_id});
        openbitfun_core::service::remote_connect::ensure_rustls_crypto_provider();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let mut http = Value::Null;
        for (method, params) in [
            ("initialize", json!({"protocolVersion":"2025-11-25"})),
            (
                "tools/call",
                json!({"name":"super_agent_dispatch", "arguments":args}),
            ),
        ] {
            http = client
                .post(&url)
                .bearer_auth(&endpoint.token)
                .json(&json!({"jsonrpc":"2.0", "id":1, "method":method, "params":params}))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            assert!(http["error"].is_null(), "{http}");
        }
        let kernel = server
            .call_from_session(
                "super_agent_dispatch",
                args,
                Some(Path::new(&chief.root_path)),
                Some("chief-b".into()),
            )
            .await
            .unwrap();
        let store = host.flint_native.super_agent_store();
        for row in store.list_delegations().unwrap() {
            let sid = if kernel["delegation"]["delegationId"] == row.delegation_id {
                "chief-b"
            } else {
                assert!(http.to_string().contains(&row.delegation_id));
                "chief-a"
            };
            assert!(store
                .transition_delegation(
                    &row.delegation_id,
                    flint_super_agent::DelegationStatus::Failed,
                    Some("fixture")
                )
                .unwrap());
            let target = store
                .claim_chief_delivery(&row.delegation_id)
                .unwrap()
                .unwrap();
            assert_eq!(target.session_id, sid);
            assert_eq!(target.workspace_id, chief.id);
        }
        assert_eq!(store.list_delegations().unwrap().len(), 2);
        server.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn loopback_server_starts_authenticates_serves_mcp_and_shuts_down() {
        let _guard = LOOPBACK_TEST_LOCK.lock().await;
        let harness = TestHarness::new("flint-daemon-mcp-http").await;

        let url = harness.server.start().await.expect("start loopback server");
        assert!(url.starts_with("http://127.0.0.1:"));
        assert!(url.ends_with("/mcp"));
        assert!(harness.server.is_running());

        // `register_loopback_base` must resolve the active URL + workspace token.
        let ws_str = harness.workspace_dir.to_string_lossy().into_owned();
        let active = loopback_server_for_workspace(&ws_str)
            .expect("loopback endpoint should resolve for local workspace");
        assert_eq!(active.url, url);
        assert!(active.token.starts_with("flint1."));

        openbitfun_core::service::remote_connect::ensure_rustls_crypto_provider();
        let client = reqwest::Client::builder()
            .no_proxy()
            .build()
            .expect("build loopback reqwest client");

        // 1. Missing Authorization header -> 401
        let unauth = client
            .post(&url)
            .header("Content-Type", "application/json")
            .body(
                json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} })
                    .to_string(),
            )
            .send()
            .await
            .expect("send unauthenticated request");
        assert_eq!(unauth.status(), reqwest::StatusCode::UNAUTHORIZED);

        // 2. Tampered Bearer token -> 401
        let bad_token = client
            .post(&url)
            .header("Content-Type", "application/json")
            .header("Authorization", "Bearer flint1.deadbeef.0000")
            .body(
                json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} })
                    .to_string(),
            )
            .send()
            .await
            .expect("send bad-token request");
        assert_eq!(bad_token.status(), reqwest::StatusCode::UNAUTHORIZED);

        // 3. Authorized `initialize` -> 200 OK
        let init_resp = client
            .post(&url)
            .header("Content-Type", "application/json")
            .header("Authorization", format!("Bearer {}", active.token))
            .body(
                json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": { "protocolVersion": "2025-11-25" }
                })
                .to_string(),
            )
            .send()
            .await
            .expect("send initialize");
        assert_eq!(init_resp.status(), reqwest::StatusCode::OK);
        let init_json: Value = init_resp.json().await.expect("parse initialize json");
        assert_eq!(init_json["result"]["serverInfo"]["name"], SERVER_NAME);

        // 4. Notification (`notifications/initialized`) -> 202 Accepted
        let notif_resp = client
            .post(&url)
            .header("Content-Type", "application/json")
            .header("Authorization", format!("Bearer {}", active.token))
            .body(json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }).to_string())
            .send()
            .await
            .expect("send initialized notification");
        assert_eq!(notif_resp.status(), reqwest::StatusCode::ACCEPTED);

        // 5. Authorized `tools/list` -> returns orchestration, memory, super-agent, job, and browser tools
        let list_resp = client
            .post(&url)
            .header("Content-Type", "application/json")
            .header("Authorization", format!("Bearer {}", active.token))
            .body(
                json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} })
                    .to_string(),
            )
            .send()
            .await
            .expect("send tools/list");
        assert_eq!(list_resp.status(), reqwest::StatusCode::OK);
        let list_json: Value = list_resp.json().await.expect("parse tools/list json");
        let tool_names: HashSet<String> = list_json["result"]["tools"]
            .as_array()
            .expect("tools array")
            .iter()
            .filter_map(|t| t.get("name").and_then(Value::as_str).map(ToOwned::to_owned))
            .collect();
        for expected in [
            "worker_start",
            "item_add",
            "item_list",
            "new_chat",
            "board_post",
            "memory_search",
            "memory_remember",
            "super_agent_overview",
            "super_agent_dispatch",
            "job_start",
            "job_status",
            "fingerprint_browser_status",
        ] {
            assert!(
                tool_names.contains(expected),
                "expected MCP tool '{expected}' in tools/list: {tool_names:?}"
            );
        }

        // 6. Authorized `tools/call` for `item_add` -> persists to isolated ItemStore
        let add_resp = client
            .post(&url)
            .header("Content-Type", "application/json")
            .header("Authorization", format!("Bearer {}", active.token))
            .body(
                json!({
                    "jsonrpc": "2.0",
                    "id": 3,
                    "method": "tools/call",
                    "params": {
                        "name": "item_add",
                        "arguments": {
                            "title": "Verify daemon MCP item creation",
                            "doneMeans": "Item appears in item_list"
                        }
                    }
                })
                .to_string(),
            )
            .send()
            .await
            .expect("send item_add");
        assert_eq!(add_resp.status(), reqwest::StatusCode::OK);
        let add_json: Value = add_resp.json().await.expect("parse item_add json");
        assert_eq!(add_json["result"]["isError"], Value::Bool(false));
        let item_text = add_json["result"]["content"][0]["text"]
            .as_str()
            .expect("item_add text block");
        assert!(item_text.contains("Verify daemon MCP item creation"));

        // The wire schema stays canonical. Aliases must reach its validator
        // as text/limit; unrelated keys and invalid values must still fail.
        let remember = list_json["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "memory_remember")
            .unwrap();
        let schema = &remember["inputSchema"];
        assert_eq!(schema["required"], json!(["text"]));
        assert_eq!(schema["additionalProperties"], false);
        assert!(schema["properties"].get("content").is_none());

        for (name, arguments, rejected_key) in [
            (
                "memory_remember",
                json!({"content": "Loopback requests use workspace tokens."}),
                None,
            ),
            (
                "memory_search",
                json!({"query": "loopback", "topK": 1}),
                None,
            ),
            (
                "memory_search",
                json!({"query": "loopback", "top_k": "bad"}),
                Some("limit"),
            ),
            (
                "memory_remember",
                json!({"body": "Do not save.", "extra": true}),
                Some("extra"),
            ),
        ] {
            let response = client
                .post(&url)
                .bearer_auth(&active.token)
                .json(&json!({
                    "jsonrpc": "2.0", "id": 4, "method": "tools/call",
                    "params": {"name": name, "arguments": arguments}
                }))
                .send()
                .await
                .expect("send memory tool call");
            assert_eq!(response.status(), reqwest::StatusCode::OK);
            let reply: Value = response.json().await.expect("parse memory tool response");
            if let Some(key) = rejected_key {
                assert_eq!(reply["error"]["code"], -32602, "{reply}");
                assert_eq!(reply["error"]["data"]["tool"], name, "{reply}");
                assert!(
                    reply["error"]["message"].as_str().unwrap().contains(key),
                    "{reply}"
                );
            } else {
                assert_eq!(reply["result"]["isError"], false, "{reply}");
            }
        }

        // 7. Graceful shutdown stops the listener cleanly
        harness.server.shutdown().await;
        assert!(!harness.server.is_running());
        assert!(harness.server.endpoint().is_none());
        let after_shutdown = client
            .post(&url)
            .header("Authorization", format!("Bearer {}", active.token))
            .body("{}")
            .send()
            .await;
        assert!(
            after_shutdown.is_err(),
            "loopback server should refuse connections after shutdown"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn rpc_commands_report_live_status_and_build_injection() {
        let _guard = LOOPBACK_TEST_LOCK.lock().await;
        let harness = TestHarness::new("flint-daemon-mcp-rpc").await;

        let mut router = DaemonRouter::new();
        register_mcp_orchestration_commands(&mut router, Arc::clone(&harness.server));
        let router = Arc::new(router);
        harness.server.attach_router(&router);

        // Before start -> running == false and build_injection errors
        let before = router
            .dispatch("flint_mcp_server_status", json!({}), harness.events.clone())
            .await;
        assert!(before.error.is_none());
        assert_eq!(
            before.result.as_ref().unwrap()["running"],
            Value::Bool(false)
        );

        let ws_str = harness.workspace_dir.to_string_lossy().into_owned();
        let inj_before = router
            .dispatch(
                "flint_mcp_build_injection",
                json!({
                    "request": {
                        "harness": "claude-code",
                        "workspaceRoot": ws_str,
                        "preferHttp": true
                    }
                }),
                harness.events.clone(),
            )
            .await;
        assert!(inj_before.error.is_some());

        // Start server -> status reports running=true, port, boundAddress, toolCount
        let url = harness.server.start().await.expect("start server");
        let after = router
            .dispatch("flint_mcp_server_status", json!({}), harness.events.clone())
            .await;
        assert!(after.error.is_none());
        let status = after.result.unwrap();
        assert_eq!(status["running"], Value::Bool(true));
        assert_eq!(status["url"], Value::String(url.clone()));
        assert_eq!(status["endpoint"], Value::String(url.clone()));
        assert!(status["port"].as_u64().unwrap_or(0) > 0);
        assert!(status["boundAddress"]
            .as_str()
            .unwrap_or("")
            .starts_with("127.0.0.1:"));
        assert!(status["toolCount"].as_u64().unwrap_or(0) >= 20);
        assert_eq!(status["memoryToolsEnabled"], Value::Bool(true));
        assert_eq!(status["superAgentToolsEnabled"], Value::Bool(true));

        // Build HTTP injection -> returns valid AcpInjection with bearer token & loopback URL
        let inj_after = router
            .dispatch(
                "flint_mcp_build_injection",
                json!({
                    "request": {
                        "harness": "claude-code",
                        "workspaceRoot": ws_str,
                        "preferHttp": true
                    }
                }),
                harness.events.clone(),
            )
            .await;
        assert!(
            inj_after.error.is_none(),
            "unexpected error: {:?}",
            inj_after.error
        );
        let inj = inj_after.result.unwrap();
        assert_eq!(inj["serverName"], Value::String(SERVER_NAME.to_string()));
        assert_eq!(inj["transport"], Value::String("http".to_string()));
        assert_eq!(inj["env"]["FLINT_MCP_URL"], Value::String(url));
        assert!(inj["env"]["FLINT_MCP_TOKEN"]
            .as_str()
            .unwrap_or("")
            .starts_with("flint1."));

        harness.server.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn in_process_orchestration_tools_invoker_executes_tools() {
        let _guard = LOOPBACK_TEST_LOCK.lock().await;
        // The super_agent_overview invoker builds a coordinator, which
        // re-installs the process-global wake hooks; serialize against the
        // hook tests through their guard.
        let _bg_hook_guard = bg_hook_test_lock().lock().await;
        let harness = TestHarness::new("flint-daemon-mcp-inproc").await;

        let invoker = harness
            .server
            .build_in_process_orchestration_tools(Some(harness.workspace_dir.clone()));
        let tools = invoker.list_tools().await;
        assert!(tools.iter().any(|t| t.tool_name == "super_agent_overview"));
        assert!(tools.iter().any(|t| t.tool_name == "memory_remember"));
        assert!(tools.iter().any(|t| t.tool_name == "item_add"));

        // Invoke `item_add` + `super_agent_overview` + `memory_remember` in-process
        let added = invoker
            .call_tool(
                SERVER_NAME,
                "item_add",
                json!({ "title": "In-process tool item", "doneMeans": "Saved in SQLite" }),
            )
            .await
            .expect("item_add in-process");
        assert_eq!(added["title"], "In-process tool item");

        let overview = harness
            .server
            .call_tool(
                "super_agent_overview",
                json!({}),
                Some(&harness.workspace_dir),
            )
            .await
            .expect("super_agent_overview in-process");
        assert!(overview.is_object());

        let remembered = invoker
            .call_tool(
                SERVER_NAME,
                "memory_remember",
                json!({ "text": "Daemon loopback MCP works in-process", "scope": "global" }),
            )
            .await
            .expect("memory_remember in-process");
        assert!(!remembered["id"].as_str().unwrap_or("").is_empty());

        let text = "Loopback clients authenticate with workspace tokens.";
        let alias_record = invoker
            .call_tool(
                SERVER_NAME,
                "memory_remember",
                json!({"fact": text, "scope": "global"}),
            )
            .await
            .expect("remember via fact alias");
        assert_eq!(alias_record["text"], text);

        for (arguments, expected_count) in [
            (json!({"query": "loopback", "limit": 2, "top_k": 1}), 2),
            (json!({"query": "loopback", "top_k": 1}), 1),
        ] {
            let found = invoker
                .call_tool(SERVER_NAME, "memory_search", arguments)
                .await
                .expect("search via limit alias");
            assert_eq!(found["records"].as_array().unwrap().len(), expected_count);
        }
    }

    // -----------------------------------------------------------------------
    // job_start shell selection (optional `shell` param, backward compatible)
    // -----------------------------------------------------------------------

    #[test]
    fn bg_job_shell_parsing_rejects_unknown_and_defaults_to_auto() {
        assert_eq!(BgJobShell::parse(None).unwrap(), BgJobShell::Auto);
        assert_eq!(BgJobShell::parse(Some("")).unwrap(), BgJobShell::Auto);
        assert_eq!(BgJobShell::parse(Some("  ")).unwrap(), BgJobShell::Auto);
        assert_eq!(BgJobShell::parse(Some("auto")).unwrap(), BgJobShell::Auto);
        assert_eq!(
            BgJobShell::parse(Some("PowerShell")).unwrap(),
            BgJobShell::PowerShell
        );
        assert_eq!(BgJobShell::parse(Some("bash")).unwrap(), BgJobShell::Bash);
        let error = BgJobShell::parse(Some("zsh")).unwrap_err();
        assert!(error.to_string().contains("auto"), "{error}");
    }

    #[test]
    fn bg_job_shell_plan_resolves_windows_bash_and_posix_defaults() {
        // Windows: auto keeps the historical PowerShell 5.1 lane.
        let plan = BgJobShell::Auto.resolve("compile", true);
        assert_eq!(plan.label, "powershell");
        assert_eq!(plan.program, "powershell.exe");
        assert!(plan.args.last().unwrap().contains("compile"));
        assert!(plan.env.is_empty());

        // Windows: explicit bash runs Git Bash with MSYS/UTF-8 env, like the
        // ExecCommand lane.
        let plan = BgJobShell::Bash.resolve("cargo test --locked", true);
        assert_eq!(plan.label, "bash");
        assert_eq!(plan.program, "bash");
        assert_eq!(
            plan.args,
            vec!["-lc".to_string(), "cargo test --locked".to_string()]
        );
        assert!(plan
            .env
            .contains(&("MSYS_NO_PATHCONV".to_string(), "1".to_string())));
        assert!(plan.env.iter().any(|(key, _)| key == "LC_ALL"));

        // POSIX: everything without an explicit Windows host runs `sh -lc`.
        for shell in [BgJobShell::Auto, BgJobShell::Bash, BgJobShell::PowerShell] {
            let plan = shell.resolve("echo hi", false);
            assert_eq!(plan.program, "sh");
            assert_eq!(plan.label, "sh");
            assert_eq!(plan.args, vec!["-lc".to_string(), "echo hi".to_string()]);
        }
    }

    #[tokio::test]
    async fn bg_job_shell_bash_runs_command_and_reports_actual_shell() {
        let harness = TestHarness::new("flint-daemon-bg-shell").await;
        let backend = bg_job_backend(&harness);
        let started = backend
            .job_start(json!({
                "sessionId": "bg-shell-test",
                "title": "Bash shell fixture",
                "command": "printf 'shell-ok'",
                "shell": "bash",
                "wakeOnComplete": false
            }))
            .unwrap();
        let detail = finished_bg_job(&backend, started["id"].as_str().unwrap()).await;
        assert_eq!(detail.job.status, BackgroundJobStatus::Completed);
        assert_eq!(detail.job.exit_code, Some(0));
        assert_eq!(detail.job.shell.as_deref(), Some("bash"));

        // Omitting `shell` is 100% backward compatible and reports the
        // platform default actually used.
        let started = backend
            .job_start(json!({
                "sessionId": "bg-shell-test",
                "title": "Default shell fixture",
                "command": "echo default-shell",
                "wakeOnComplete": false
            }))
            .unwrap();
        let detail = finished_bg_job(&backend, started["id"].as_str().unwrap()).await;
        assert_eq!(detail.job.status, BackgroundJobStatus::Completed);
        let expected_default = if cfg!(windows) { "powershell" } else { "sh" };
        assert_eq!(detail.job.shell.as_deref(), Some(expected_default));
    }

    #[tokio::test]
    async fn bg_job_wake_probe_counts_running_and_pending_wakeups_only() {
        let harness = TestHarness::new("flint-daemon-bg-probe").await;
        let backend = bg_job_backend(&harness);
        let adapter = backend.adapter.clone();

        // A non-waking job never blocks settlement.
        let quick = backend
            .job_start(json!({
                "sessionId": "probe-sess", "title": "quick", "command": "echo quick",
                "wakeOnComplete": false
            }))
            .unwrap();
        finished_bg_job(&backend, quick["id"].as_str().unwrap()).await;

        // A running wake job blocks settlement.
        let sleeper = backend
            .job_start(json!({
                "sessionId": "probe-sess", "title": "sleeper", "command": "sleep 30",
                "wakeOnComplete": true
            }))
            .unwrap();
        let sleeper_id = sleeper["id"].as_str().unwrap().to_string();
        assert_eq!(
            adapter.active_wake_job_ids("probe-sess").await,
            vec![sleeper_id.clone()]
        );
        // Other sessions are unaffected.
        assert!(adapter.active_wake_job_ids("probe-other").await.is_empty());

        // A finished job whose wakeup prompt was not committed yet still holds
        // the session open via the pending wakeup registration.
        adapter
            .live_bg_jobs
            .lock()
            .await
            .register_wakeup(&wake_fixture());
        assert_eq!(
            adapter.active_wake_job_ids("session").await,
            vec!["old".to_string()]
        );

        // Cancellation tears down the running wake job and unblocks the probe.
        // The monitor revokes the pending wakeup asynchronously, so poll.
        let cancelled = adapter.cancel_session_wake_jobs("probe-sess").await;
        assert_eq!(cancelled, vec![sleeper_id.clone()]);
        tokio::time::timeout(Duration::from_secs(5), async {
            while !adapter.active_wake_job_ids("probe-sess").await.is_empty() {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("probe should clear after cancellation");
    }

    #[tokio::test]
    async fn bg_job_wake_settlement_hook_fires_after_job_finishes() {
        let _hook_guard = BG_HOOK_TEST_LOCK.lock().await;
        let harness = TestHarness::new("flint-daemon-bg-hook").await;
        let backend = bg_job_backend(&harness);
        let fired = Arc::new(AtomicBool::new(false));
        let hook_flag = Arc::clone(&fired);
        set_wake_settlement_hook(Arc::new(move |_, _| hook_flag.store(true, Ordering::SeqCst)));

        // The session is not registered as Active, so the wakeup delivery is
        // skipped; the settlement hook must still fire (job closed) so a
        // deferred delegation can settle instead of waiting forever.
        let started = backend
            .job_start(json!({
                "sessionId": "hook-sess", "title": "hooked", "command": "echo done",
                "wakeOnComplete": true
            }))
            .unwrap();
        finished_bg_job(&backend, started["id"].as_str().unwrap()).await;
        let fired_seen = tokio::time::timeout(Duration::from_secs(10), async {
            while !fired.load(Ordering::SeqCst) {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await;
        assert!(fired_seen.is_ok(), "settlement hook did not fire");
        set_wake_settlement_hook(Arc::new(|_, _| {}));
    }

    // -----------------------------------------------------------------------
    // Windows shell=bash executable resolution (Git Bash over the WSL2 stub)
    // -----------------------------------------------------------------------

    #[test]
    fn windows_system_bash_stub_paths_are_rejected() {
        // Forward slashes keep these tests host-agnostic: `Path::components`
        // splits them on both Windows and POSIX, while `\\` only splits on
        // Windows hosts.
        assert!(is_windows_system_bash(Path::new("C:/Windows/System32/bash.exe")));
        assert!(is_windows_system_bash(Path::new(
            "C:/Users/dev/AppData/Local/Microsoft/WindowsApps/bash.exe"
        )));
        for git in [
            "C:/Program Files/Git/bin/bash.exe",
            "C:/Program Files/Git/usr/bin/bash.exe",
            "C:/Program Files (x86)/Git/bin/bash.exe",
            "D:/Git/usr/bin/bash.exe",
        ] {
            assert!(!is_windows_system_bash(Path::new(git)), "{git}");
        }
    }

    #[test]
    fn windows_bash_candidate_chain_prefers_git_bash_install_roots() {
        let roots = windows_bash_program_dirs(|key| match key {
            "ProgramFiles" => Some("C:/Program Files".to_string()),
            "ProgramFiles(x86)" => Some("C:/Program Files (x86)".to_string()),
            "LOCALAPPDATA" => Some("C:/Users/dev/AppData/Local".to_string()),
            _ => None, // ProgramW6432 unset
        });
        assert_eq!(
            git_bash_candidate_paths(&roots),
            vec![
                PathBuf::from("C:/Program Files/Git/bin/bash.exe"),
                PathBuf::from("C:/Program Files/Git/usr/bin/bash.exe"),
                PathBuf::from("C:/Program Files (x86)/Git/bin/bash.exe"),
                PathBuf::from("C:/Program Files (x86)/Git/usr/bin/bash.exe"),
                PathBuf::from("C:/Users/dev/AppData/Local/Programs/Git/bin/bash.exe"),
                PathBuf::from("C:/Users/dev/AppData/Local/Programs/Git/usr/bin/bash.exe"),
            ]
        );
        // Missing or empty environment entries are skipped, not joined.
        let sparse = windows_bash_program_dirs(|key| match key {
            "ProgramFiles" => Some("C:/Git".to_string()),
            "LOCALAPPDATA" => Some(String::new()),
            _ => None,
        });
        assert_eq!(sparse, vec![PathBuf::from("C:/Git/Git")]);
    }

    #[test]
    fn path_scan_candidates_split_per_platform_and_filter_system_stubs() {
        // Colon-free entries: on POSIX the PATH separator is ':' itself, so
        // "C:/..."-style inputs would make join_paths fail on Linux hosts.
        let first = PathBuf::from("opt/tools/bash");
        let system = PathBuf::from("Windows/System32");
        let joined = std::env::join_paths([&first, &system]).unwrap();
        let candidates = bash_candidates_from_path(&joined.to_string_lossy());
        assert_eq!(
            candidates,
            vec![first.join("bash.exe"), system.join("bash.exe")]
        );
        // The System32 entry is filtered by the stub check, not the split.
        let kept: Vec<&PathBuf> = candidates
            .iter()
            .filter(|candidate| !is_windows_system_bash(candidate))
            .collect();
        assert_eq!(kept, vec![&first.join("bash.exe")]);
    }

    // -----------------------------------------------------------------------
    // Stale-wakeup denoise: job_status re-reads retract pending wakeups
    // -----------------------------------------------------------------------

    #[tokio::test]
    async fn job_status_revoke_retracts_pending_wakeup_registry_entry() {
        let harness = TestHarness::new("flint-daemon-bg-revoke").await;
        let adapter = harness.server.adapter().clone();
        let job = wake_fixture();
        adapter.live_bg_jobs.lock().await.register_wakeup(&job);
        assert_eq!(
            adapter.active_wake_job_ids("session").await,
            vec!["old".to_string()]
        );

        // Re-reading the finished job retracts its pending wake...
        adapter.revoke_terminal_wakeup(&job).await;
        assert!(adapter.active_wake_job_ids("session").await.is_empty());

        // ...while running (or non-waking) jobs are never revoked.
        let mut running = job.clone();
        running.status = BackgroundJobStatus::Running;
        adapter.live_bg_jobs.lock().await.register_wakeup(&running);
        adapter.revoke_terminal_wakeup(&running).await;
        assert_eq!(
            adapter.active_wake_job_ids("session").await,
            vec!["old".to_string()]
        );
    }

    // -----------------------------------------------------------------------
    // Cancelled wake jobs never silently release deferred settlements
    // -----------------------------------------------------------------------

    #[tokio::test]
    async fn cancelled_wake_job_without_wakeup_fails_instead_of_settling() {
        let _hook_guard = BG_HOOK_TEST_LOCK.lock().await;
        let harness = TestHarness::new("flint-daemon-bg-cancel-hook").await;
        let backend = bg_job_backend(&harness);
        let adapter = backend.adapter.clone();
        let settled = Arc::new(AtomicBool::new(false));
        let failed = Arc::new(AtomicBool::new(false));
        let settled_flag = Arc::clone(&settled);
        set_wake_settlement_hook(Arc::new(move |_, _| settled_flag.store(true, Ordering::SeqCst)));
        let failed_flag = Arc::clone(&failed);
        set_wake_cancel_no_delivery_hook(Arc::new(move |session, job| {
            assert_eq!(session, "hook-sess");
            assert!(job.starts_with("job_"), "{job}");
            failed_flag.store(true, Ordering::SeqCst);
        }));

        // The session is not registered as Active, so the cancellation notice
        // cannot be delivered: the parked delegation must be failed explicitly
        // and the settlement hook must NOT fire (no silent Completed release).
        let started = backend
            .job_start(json!({
                "sessionId": "hook-sess",
                "title": "cancel-hooked",
                "command": "sleep 30",
                "wakeOnComplete": true
            }))
            .unwrap();
        let job_id = started["id"].as_str().unwrap().to_string();
        let live = adapter
            .live_bg_jobs
            .lock()
            .await
            .by_id
            .get(&job_id)
            .cloned()
            .expect("live job registered");
        // Await the cancellation on the test runtime so the job monitor can
        // still make progress (a sync block_on_daemon call would deadlock the
        // current-thread test runtime here).
        let view = cancel_live_bg_job(live, true).await.unwrap();
        assert_eq!(view.status, BackgroundJobStatus::Cancelled);
        let fired = tokio::time::timeout(Duration::from_secs(10), async {
            while !failed.load(Ordering::SeqCst) {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await;
        assert!(fired.is_ok(), "no-delivery hook did not fire");
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(
            !settled.load(Ordering::SeqCst),
            "settlement hook must not run for a cancelled wake job"
        );
        set_wake_settlement_hook(Arc::new(|_, _| {}));
        set_wake_cancel_no_delivery_hook(Arc::new(|_, _| {}));
    }

    #[tokio::test]
    async fn session_teardown_cancellation_does_not_inject_cancel_notice() {
        let _hook_guard = BG_HOOK_TEST_LOCK.lock().await;
        let harness = TestHarness::new("flint-daemon-bg-teardown").await;
        let backend = bg_job_backend(&harness);
        let adapter = backend.adapter.clone();
        let notified = Arc::new(AtomicBool::new(false));
        let notified_flag = Arc::clone(&notified);
        set_wake_cancel_no_delivery_hook(Arc::new(move |_, _| {
            notified_flag.store(true, Ordering::SeqCst);
        }));

        let _started = backend
            .job_start(json!({
                "sessionId": "probe-sess",
                "title": "teardown",
                "command": "sleep 30",
                "wakeOnComplete": true
            }))
            .unwrap();
        let cancelled = adapter.cancel_session_wake_jobs("probe-sess").await;
        assert_eq!(cancelled.len(), 1);
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(
            !notified.load(Ordering::SeqCst),
            "teardown cancellation must not inject a cancellation notice"
        );
        set_wake_cancel_no_delivery_hook(Arc::new(|_, _| {}));
    }

    // -----------------------------------------------------------------------
    // Collab Room relay MCP tools (Phase 2, Lane 3)
    // -----------------------------------------------------------------------

    struct CollabRouterFixture {
        router: Arc<DaemonRouter>,
        calls: Arc<StdMutex<Vec<(String, Value)>>>,
    }

    fn room_detail_fixture() -> Value {
        let message = |event_id: &str, body: &str| {
            json!({
                "eventId": event_id,
                "roomId": "room-1",
                "epoch": 1,
                "senderDeviceId": "dev-1",
                "senderSeq": 1,
                "hlc": format!("h-{event_id}"),
                "kind": "chat.message",
                "threadId": null,
                "schemaVersion": 1,
                "degraded": false,
                "receivedAt": 1,
                "payload": {
                    "schemaVersion": 1,
                    "kind": "chat.message",
                    "data": { "body": body }
                }
            })
        };
        json!({
            "roomId": "room-1",
            "summary": { "roomId": "room-1", "name": "Lane 3 Room" },
            "members": [
                {
                    "deviceId": "dev-1",
                    "mountedAgents": [
                        {
                            "roomAgentId": "dev1:ast-rw",
                            "accessTier": "read_only",
                            "displayName": "Reader"
                        },
                        {
                            "roomAgentId": "dev1:ast-l0",
                            "accessTier": "observe",
                            "displayName": "Observer"
                        }
                    ]
                }
            ],
            "timeline": [
                message("ev-1", "one"),
                message("ev-2", "two"),
                message("ev-3", "three")
            ],
            "items": [
                {
                    "itemId": "item-1",
                    "title": "T",
                    "status": "open",
                    "assignee": null,
                    "notes": "",
                    "createdAt": 1,
                    "updatedAt": 1,
                    "lastEventId": "ev-2"
                }
            ],
            "artifacts": [],
            "handoffs": [],
            "autopilot": {
                "autopilotRunId": "ap-1",
                "status": "running",
                "goal": "lane 3",
                "maxHandoffHops": 6,
                "currentHop": 1,
                "stagnationCount": 0,
                "pauseReason": null,
                "updatedAt": 1
            }
        })
    }

    impl CollabRouterFixture {
        fn new() -> Self {
            let calls: Arc<StdMutex<Vec<(String, Value)>>> =
                Arc::new(StdMutex::new(Vec::new()));
            let mut router = DaemonRouter::new();
            let known_rooms = json!([{ "roomId": "room-1", "name": "Lane 3 Room" }]);
            {
                let calls = Arc::clone(&calls);
                let rooms = known_rooms.clone();
                router.register("collab_list_rooms", move |_params, _events| {
                    let rooms = rooms.clone();
                    let calls = Arc::clone(&calls);
                    async move {
                        calls
                            .lock()
                            .unwrap()
                            .push(("collab_list_rooms".into(), json!({})));
                        Ok(rooms)
                    }
                });
            }
            {
                let calls = Arc::clone(&calls);
                router.register("collab_get_room", move |params, _events| {
                    let calls = Arc::clone(&calls);
                    async move {
                        calls
                            .lock()
                            .unwrap()
                            .push(("collab_get_room".into(), params.clone()));
                        let room_id =
                            params.get("roomId").and_then(Value::as_str).unwrap_or("");
                        if room_id != "room-1" {
                            return Err(format!("room not found: {room_id}"));
                        }
                        Ok(room_detail_fixture())
                    }
                });
            }
            {
                let calls = Arc::clone(&calls);
                router.register("collab_send_message", move |params, _events| {
                    let calls = Arc::clone(&calls);
                    async move {
                        calls
                            .lock()
                            .unwrap()
                            .push(("collab_send_message".into(), params.clone()));
                        let body = params
                            .get("bodyMarkdown")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        if body.trim().is_empty() {
                            return Err("body must not be empty".into());
                        }
                        Ok(json!({
                            "eventId": "ev-new",
                            "roomId": params.get("roomId"),
                            "epoch": 1,
                            "senderDeviceId": "dev-1",
                            "senderSeq": 9,
                            "hlc": "h-new",
                            "kind": "chat.message",
                            "threadId": params.get("threadId"),
                            "schemaVersion": 1,
                            "degraded": false,
                            "receivedAt": 99,
                            "payload": {
                                "schemaVersion": 1,
                                "kind": "chat.message",
                                "data": { "body": body }
                            }
                        }))
                    }
                });
            }
            {
                let calls = Arc::clone(&calls);
                router.register("collab_item_op", move |params, _events| {
                    let calls = Arc::clone(&calls);
                    async move {
                        calls
                            .lock()
                            .unwrap()
                            .push(("collab_item_op".into(), params.clone()));
                        let item_id = params
                            .get("itemId")
                            .and_then(Value::as_str)
                            .unwrap_or("item-new")
                            .to_string();
                        Ok(json!({
                            "itemId": item_id,
                            "title": params.get("title"),
                            "status": params.get("status"),
                            "assignee": params.get("assignee"),
                            "notes": "",
                            "createdAt": 1,
                            "updatedAt": 2,
                            "lastEventId": "ev-item"
                        }))
                    }
                });
            }
            {
                let calls = Arc::clone(&calls);
                router.register("collab_publish_artifact", move |params, _events| {
                    let calls = Arc::clone(&calls);
                    async move {
                        calls
                            .lock()
                            .unwrap()
                            .push(("collab_publish_artifact".into(), params.clone()));
                        Ok(json!({
                            "eventId": "ev-art",
                            "roomId": params.get("roomId"),
                            "threadId": null,
                            "senderDeviceId": "dev-1",
                            "senderAgentId": null,
                            "branch": "collab/lane3",
                            "commitSha": "abc123",
                            "gitRemoteRef": null,
                            "diffStats": "1 file changed",
                            "summary": params.get("summary"),
                            "relativePaths": ["a.rs"],
                            "createdAt": 5
                        }))
                    }
                });
            }
            {
                let calls = Arc::clone(&calls);
                router.register("collab_handoff_dispatch", move |params, _events| {
                    let calls = Arc::clone(&calls);
                    async move {
                        calls
                            .lock()
                            .unwrap()
                            .push(("collab_handoff_dispatch".into(), params.clone()));
                        Ok(json!({
                            "handoffId": "ho-1",
                            "autopilotRunId": params.get("autopilotRunId"),
                            "hopIndex": 0,
                            "fromDeviceId": "dev-1",
                            "targetAgentId": params.get("targetAgentId"),
                            "objective": params.get("objective"),
                            "expectedAction": "",
                            "doneCriteria": [],
                            "artifactRefs": [],
                            "summary": "",
                            "status": "dispatched",
                            "ackNote": null,
                            "createdAt": 1,
                            "updatedAt": 1
                        }))
                    }
                });
            }
            {
                let calls = Arc::clone(&calls);
                router.register("collab_autopilot_control", move |params, _events| {
                    let calls = Arc::clone(&calls);
                    async move {
                        calls
                            .lock()
                            .unwrap()
                            .push(("collab_autopilot_control".into(), params.clone()));
                        Ok(json!({
                            "autopilotRunId": params.get("autopilotRunId"),
                            "status": "paused_for_human",
                            "goal": "lane 3",
                            "maxHandoffHops": 6,
                            "currentHop": 1,
                            "stagnationCount": 0,
                            "pauseReason": "yielded to human",
                            "updatedAt": 2
                        }))
                    }
                });
            }
            Self {
                router: Arc::new(router),
                calls,
            }
        }

        fn calls_for(&self, method: &str) -> Vec<Value> {
            self.calls
                .lock()
                .unwrap()
                .iter()
                .filter(|(name, _)| name == method)
                .map(|(_, value)| value.clone())
                .collect()
        }
    }

    fn collab_tools_for(
        harness: &TestHarness,
        fixture: Option<&CollabRouterFixture>,
    ) -> FlintOrchestrationTools<DaemonOrchestrationBackend> {
        let adapter = harness.server.adapter().clone();
        if let Some(fixture) = fixture {
            adapter.attach_router(&fixture.router);
        }
        let backend = DaemonOrchestrationBackend::new(
            adapter,
            harness.workspace_dir.clone(),
            None,
            false,
            Vec::new(),
        );
        FlintOrchestrationTools::new(backend)
    }

    fn collab_call_async(
        tools: &FlintOrchestrationTools<DaemonOrchestrationBackend>,
        name: &str,
        arguments: Value,
    ) -> Result<Value, McpToolError> {
        let content = tools.call_tool(name, &arguments)?.into_content();
        let text = content["content"][0]["text"].as_str().unwrap_or("null");
        serde_json::from_str(text)
            .map_err(|err| McpToolError::internal(format!("malformed tool response: {err}")))
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn collab_read_feed_projects_feed_and_enforces_room_membership() {
        let harness = TestHarness::new("flint-collab-mcp-feed").await;
        let fixture = CollabRouterFixture::new();
        let tools = collab_tools_for(&harness, Some(&fixture));

        let feed = collab_call_async(
            &tools,
            "collab_read_feed",
            json!({ "roomId": "room-1", "sinceEventId": "ev-1", "limit": 2 }),
        )
        .expect("read_feed dispatches");
        assert_eq!(feed["roomId"], "room-1");
        assert_eq!(feed["name"], "Lane 3 Room");
        let events = feed["events"].as_array().expect("events array");
        let ids: Vec<&str> = events
            .iter()
            .map(|event| event["eventId"].as_str().expect("eventId"))
            .collect();
        assert_eq!(ids, ["ev-2", "ev-3"], "sinceEventId must slice the ASC window");
        assert_eq!(feed["truncated"], Value::Bool(false));
        assert_eq!(feed["items"][0]["itemId"], "item-1");
        assert_eq!(feed["handoffs"], json!([]));
        assert_eq!(feed["autopilot"]["autopilotRunId"], "ap-1");
        // Selective projection: internal ledger fields never leak through MCP.
        assert!(events[0].get("senderSeq").is_none());
        assert!(events[0].get("roomId").is_none());

        // Membership guard: an unknown room (or a room this host left) is
        // forbidden before any room data is touched.
        let denied = collab_call_async(
            &tools,
            "collab_read_feed",
            json!({ "roomId": "room-404" }),
        )
        .unwrap_err();
        assert_eq!(denied.code, -32005, "expected FORBIDDEN: {denied}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn collab_write_tools_enforce_tiers_and_route_to_collab_bridge() {
        let harness = TestHarness::new("flint-collab-mcp-write").await;
        let fixture = CollabRouterFixture::new();
        let tools = collab_tools_for(&harness, Some(&fixture));

        // L0 Observe callers may not mutate the shared board.
        let l0 = collab_call_async(
            &tools,
            "collab_item_update",
            json!({
                "roomId": "room-1",
                "action": "status",
                "itemId": "item-1",
                "status": "done",
                "callerRoomAgentId": "dev1:ast-l0"
            }),
        )
        .unwrap_err();
        assert_eq!(l0.code, -32005, "L0 Observe must be forbidden: {l0}");
        assert!(fixture.calls_for("collab_item_op").is_empty());

        // Unknown caller identity is rejected fail-closed.
        let unknown = collab_call_async(
            &tools,
            "collab_item_update",
            json!({
                "roomId": "room-1",
                "action": "status",
                "itemId": "item-1",
                "status": "done",
                "callerRoomAgentId": "dev9:ghost"
            }),
        )
        .unwrap_err();
        assert_eq!(unknown.code, -32005, "unknown identity must be forbidden: {unknown}");

        // A valid mounted identity passes through to the collab bridge RPC.
        let item = collab_call_async(
            &tools,
            "collab_item_update",
            json!({
                "roomId": "room-1",
                "action": "status",
                "itemId": "item-1",
                "status": "done",
                "callerRoomAgentId": "dev1:ast-rw"
            }),
        )
        .expect("item_update dispatches");
        assert_eq!(item["itemId"], "item-1");
        let op = &fixture.calls_for("collab_item_op")[0];
        assert_eq!(op["action"], "status");
        assert_eq!(op["roomId"], "room-1");

        let artifact = collab_call_async(
            &tools,
            "collab_publish_artifact",
            json!({
                "roomId": "room-1",
                "summary": "lane3 tools",
                "workspaceId": "ws-1",
                "pushBranch": false
            }),
        )
        .expect("publish dispatches");
        assert_eq!(artifact["eventId"], "ev-art");
        let publish = &fixture.calls_for("collab_publish_artifact")[0];
        assert_eq!(publish["autoCommit"], Value::Bool(true));
        assert_eq!(publish["pushBranch"], Value::Bool(false));

        let handoff = collab_call_async(
            &tools,
            "collab_handoff",
            json!({
                "roomId": "room-1",
                "targetAgentId": "dev2:ast-b",
                "objective": "review",
                "doneCriteria": ["tests green"],
                "autopilotRunId": "ap-1"
            }),
        )
        .expect("handoff dispatches");
        assert_eq!(handoff["handoffId"], "ho-1");
        assert_eq!(handoff["targetAgentId"], "dev2:ast-b");

        // Host-attributed post (no caller identity) forwards body + mentions.
        let posted = collab_call_async(
            &tools,
            "collab_post",
            json!({
                "roomId": "room-1",
                "body": "hello",
                "threadId": "thread-1",
                "mentions": [{ "roomAgentId": "dev2:ast-b" }]
            }),
        )
        .expect("post dispatches");
        assert_eq!(posted["eventId"], "ev-new");
        let send = &fixture.calls_for("collab_send_message")[0];
        assert_eq!(send["bodyMarkdown"], "hello");
        assert_eq!(send["mentions"][0]["roomAgentId"], "dev2:ast-b");
        assert_eq!(send["senderRole"], "agent");

        // yield: no explicit run -> pauses the room's running Autopilot and
        // posts a decision request containing reason + questions + options.
        let yielded = collab_call_async(
            &tools,
            "collab_yield_to_human",
            json!({
                "roomId": "room-1",
                "reason": "need human call",
                "blockingQuestions": ["which option?"],
                "suggestedOptions": ["a", "b"],
                "callerRoomAgentId": "dev1:ast-rw"
            }),
        )
        .expect("yield dispatches");
        assert_eq!(yielded["pausedAutopilot"], Value::Bool(true));
        assert_eq!(yielded["autopilot"]["status"], "paused_for_human");
        assert_eq!(yielded["message"]["eventId"], "ev-new");
        let pause = &fixture.calls_for("collab_autopilot_control")[0];
        assert_eq!(pause["action"], "pause");
        assert_eq!(pause["autopilotRunId"], "ap-1");
        let send_calls = fixture.calls_for("collab_send_message");
        let yield_send = send_calls
            .last()
            .expect("decision request posted");
        assert_eq!(yield_send["senderRole"], "agent");
        assert_eq!(yield_send["senderAgentId"], "dev1:ast-rw");
        let decision_body = yield_send["bodyMarkdown"]
            .as_str()
            .expect("body text")
            .to_string();
        assert!(decision_body.contains("need human call"), "{decision_body}");
        assert!(decision_body.contains("which option?"), "{decision_body}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn collab_tools_fail_closed_without_collab_bridge() {
        let harness = TestHarness::new("flint-collab-mcp-off").await;
        let tools = collab_tools_for(&harness, None);
        let unavailable = collab_call_async(
            &tools,
            "collab_read_feed",
            json!({ "roomId": "room-1" }),
        )
        .unwrap_err();
        assert_eq!(unavailable.code, -32006, "expected UNAVAILABLE: {unavailable}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn wave1_mcp_overlay_upgrades_schemas_and_keeps_write_tools_out_of_safe_allowlist() {
        let harness = TestHarness::new("flint-wave1-mcp-schema").await;
        let entry = harness
            .server
            .workspace_entry(harness.workspace_dir.to_string_lossy().into_owned())
            .await;
        let tools = entry.provider.list_tools();

        // Upgraded super_agent_dispatch schema.
        let dispatch_def = tools
            .iter()
            .find(|t| t.name == "super_agent_dispatch")
            .expect("super_agent_dispatch definition");
        let dispatch_props = dispatch_def.input_schema["properties"].as_object().unwrap();
        for key in [
            "verifySpec",
            "checkCommands",
            "maxRepairRounds",
            "runViaBgJob",
            "reviewOfMissionId",
            "onRejectMissionId",
            "sendBackLimit",
            "maxRounds",
        ] {
            assert!(
                dispatch_props.contains_key(key),
                "super_agent_dispatch missing schema property {key}"
            );
        }

        // Upgraded super_agent_propose_workflow schema.
        let wf_def = tools
            .iter()
            .find(|t| t.name == "super_agent_propose_workflow")
            .expect("super_agent_propose_workflow definition");
        let wf_props = wf_def.input_schema["properties"].as_object().unwrap();
        assert!(wf_props.contains_key("maxRounds"));
        let step_props = wf_props["steps"]["items"]["properties"]
            .as_object()
            .unwrap();
        for key in [
            "allowedPaths",
            "forbiddenPaths",
            "verifySpec",
            "checkCommands",
            "maxRepairRounds",
            "runViaBgJob",
            "reviewOfStepId",
            "onRejectStepId",
            "sendBackLimit",
        ] {
            assert!(
                step_props.contains_key(key),
                "super_agent_propose_workflow step missing schema property {key}"
            );
        }

        // New write tools are advertised AND absent from SAFE_FLINT_ORCHESTRATION_TOOLS.
        let shell_src = include_str!("../../kernel/src/shell.rs");
        let allowlist_block = shell_src
            .split("const SAFE_FLINT_ORCHESTRATION_TOOLS")
            .nth(1)
            .and_then(|s| s.split("];").next())
            .expect("SAFE_FLINT_ORCHESTRATION_TOOLS block");
        for new_tool in [
            "super_agent_freeze_workflow_draft",
            "super_agent_redo_mission",
            "super_agent_send_back_mission",
        ] {
            assert!(
                tools.iter().any(|t| t.name == new_tool),
                "missing new MCP tool {new_tool}"
            );
            assert!(
                !allowlist_block.contains(&format!("\"{new_tool}\"")),
                "SECURITY VIOLATION: write tool {new_tool} must NOT be in SAFE_FLINT_ORCHESTRATION_TOOLS"
            );
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn wave1_mcp_overlay_flat_verify_spec_freeze_redo_and_send_back() {
        let _hook_guard = BG_HOOK_TEST_LOCK.lock().await;
        let harness = TestHarness::new("flint-wave1-mcp-exec").await;
        let host = harness.server.adapter();
        let coder = host
            .workspaces
            .create_assistant_workspace(Some("coder".into()), None, None)
            .await
            .expect("create coder assistant workspace");
        let reviewer = host
            .workspaces
            .create_assistant_workspace(Some("reviewer".into()), None, None)
            .await
            .expect("create reviewer assistant workspace");
        let coder_id = coder.assistant_id.clone().unwrap_or(coder.id.clone());
        let reviewer_id = reviewer.assistant_id.clone().unwrap_or(reviewer.id.clone());
        let mut rx = harness.events.subscribe();
        let entry = harness
            .server
            .workspace_entry(harness.workspace_dir.to_string_lossy().into_owned())
            .await;

        let call_write = |tool: &'static str, args: Value| {
            let provider = Arc::clone(&entry.provider);
            tokio::task::spawn_blocking(move || provider.call_tool(tool, &args))
        };

        // 1. Propose workflow with flat verifySpec shortcut fields + write scope + back-edge.
        let draft_res = call_write(
            "super_agent_propose_workflow",
            json!({
                "title": "MCP Wave 1 Plan",
                "maxRounds": 6,
                "steps": [
                    {
                        "id": "impl",
                        "title": "Implement",
                        "leadAssistantId": coder_id,
                        "allowedPaths": ["src/**"],
                        "forbiddenPaths": ["secrets/**"],
                        "checkCommands": ["echo ok"],
                        "maxRepairRounds": 3,
                        "runViaBgJob": false
                    },
                    {
                        "id": "rev",
                        "title": "Review",
                        "leadAssistantId": reviewer_id,
                        "dependsOnStepIds": ["impl"],
                        "readonly": true,
                        "reviewOfStepId": "impl",
                        "onRejectStepId": "impl",
                        "sendBackLimit": 2
                    }
                ]
            }),
        )
        .await
        .unwrap()
        .expect("propose workflow");
        assert!(draft_res.mutates, "propose workflow must mutate");
        let draft_id = draft_res.value["id"].as_str().unwrap().to_string();
        assert_eq!(draft_res.value["maxRounds"], 6);
        assert_eq!(
            draft_res.value["steps"][0]["verifySpec"]["checkCommands"],
            json!(["echo ok"])
        );
        assert_eq!(
            draft_res.value["steps"][0]["verifySpec"]["maxRepairRounds"],
            3
        );
        assert_eq!(
            draft_res.value["steps"][0]["verifySpec"]["runViaBgJob"],
            false
        );

        // 2. Freeze draft (must be mutates=true).
        let frozen_res = call_write(
            "super_agent_freeze_workflow_draft",
            json!({ "draftId": draft_id, "freeze": true }),
        )
        .await
        .unwrap()
        .expect("freeze draft");
        assert!(
            frozen_res.mutates,
            "super_agent_freeze_workflow_draft must be marked mutates=true"
        );
        assert_eq!(frozen_res.value["status"], "frozen");
        assert!(frozen_res.value["planHash"].as_str().is_some());

        // 3. Dispatch mission with flat verifySpec shortcut fields + maxRounds.
        let disp_res = call_write(
            "super_agent_dispatch",
            json!({
                "callerTier": "chief",
                "leadAssistantId": coder_id,
                "title": "Scoped Implement",
                "checkCommands": ["echo pass"],
                "maxRepairRounds": 2,
                "runViaBgJob": false,
                "maxRounds": 5
            }),
        )
        .await
        .unwrap()
        .expect("dispatch");
        assert!(disp_res.mutates);
        let impl_id = disp_res.value["mission"]["id"].as_str().unwrap().to_string();
        assert_eq!(
            disp_res.value["mission"]["verifySpec"]["checkCommands"],
            json!(["echo pass"])
        );
        assert_eq!(disp_res.value["mission"]["maxRounds"], 5);

        let rev_res = call_write(
            "super_agent_dispatch",
            json!({
                "callerTier": "chief",
                "leadAssistantId": reviewer_id,
                "title": "Review It",
                "dependsOnMissionIds": [impl_id],
                "reviewOfMissionId": impl_id,
                "onRejectMissionId": impl_id,
                "sendBackLimit": 2
            }),
        )
        .await
        .unwrap()
        .expect("dispatch review");
        let rev_id = rev_res.value["mission"]["id"].as_str().unwrap().to_string();

        // 4. Send back review mission (must be mutates=true).
        let sb_res = call_write(
            "super_agent_send_back_mission",
            json!({ "missionId": rev_id, "reason": "Needs test coverage" }),
        )
        .await
        .unwrap()
        .expect("send back");
        assert!(
            sb_res.mutates,
            "super_agent_send_back_mission must be marked mutates=true"
        );
        assert_eq!(sb_res.value["bouncedToMissionId"], impl_id);
        assert_eq!(sb_res.value["sendBackCount"], 1);

        // 5. Redo mission (must be mutates=true).
        let redo_res = call_write(
            "super_agent_redo_mission",
            json!({
                "missionId": impl_id,
                "discardReason": "Start fresh cleanly",
                "resetVerifyRounds": true
            }),
        )
        .await
        .unwrap()
        .expect("redo");
        assert!(
            redo_res.mutates,
            "super_agent_redo_mission must be marked mutates=true"
        );
        assert_eq!(redo_res.value["mission"]["redoneFromMissionId"], impl_id);

        let mut saw_update = 0usize;
        while let Ok(ev) = rx.try_recv() {
            if ev.event == SUPER_AGENT_UPDATED_EVENT {
                saw_update += 1;
            }
        }
        assert!(saw_update >= 5, "expected >=5 update events, got {saw_update}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn wave1_verify_gate_bg_job_runs_command_and_fires_callback() {
        let harness = TestHarness::new("flint-wave1-verify-bg").await;
        harness
            .server
            .adapter
            .set_runtime_handle(tokio::runtime::Handle::current());
        let (tx, rx) = tokio::sync::oneshot::channel::<(String, Option<i32>, String, bool)>();
        let tx = Arc::new(StdMutex::new(Some(tx)));
        let cb_tx = Arc::clone(&tx);
        let allowed = vec!["echo verify-gate-ok".to_string()];
        let auth = VerifyCommandAuthContext {
            caller_subject: "test-subject-vg",
            mission_id: "msn-test-vg",
            attempt_id: Some("att-test-vg"),
            expected_attempt_id: Some("att-test-vg"),
            readonly: false,
            exec_authorized: true,
            authorized_root: &harness.workspace_dir,
            allowed_commands: &allowed,
        };
        let job_id = launch_verify_gate_bg_job(
            harness.server.adapter.clone(),
            "sess-vg".to_string(),
            harness.workspace_dir.to_string_lossy().into_owned(),
            harness.workspace_dir.clone(),
            "Verify gate echo".to_string(),
            "echo verify-gate-ok".to_string(),
            &auth,
            None,
            Arc::new(move |jid, code, tail, cancelled| {
                if let Some(sender) = cb_tx.lock().unwrap().take() {
                    let _ = sender.send((jid, code, tail, cancelled));
                }
            }),
        )
        .expect("launch verify gate bg job");

        let (cb_jid, code, tail, cancelled) =
            tokio::time::timeout(std::time::Duration::from_secs(10), rx)
                .await
                .expect("verify gate callback timeout")
                .expect("verify gate callback value");
        assert_eq!(cb_jid, job_id);
        assert_eq!(code, Some(0));
        assert!(!cancelled);
        assert!(tail.contains("verify-gate-ok"), "unexpected tail: {tail:?}");
    }

    #[test]
    fn p0_02_verify_command_safety_blocks_readonly_writes_and_dangerous_commands() {
        // Dangerous commands are always rejected without separate command-level authorization.
        assert!(validate_verify_command_safety("git push --force origin main", false).is_err());
        assert!(validate_verify_command_safety("git reset --hard HEAD~1", false).is_err());
        // Write commands are rejected on readonly tasks.
        assert!(validate_verify_command_safety("touch hacked.txt", true).is_err());
        // Safe read-only checks pass on readonly tasks.
        assert!(validate_verify_command_safety("git status", true).is_ok());
        // Normal test command passes on non-readonly tasks.
        assert!(validate_verify_command_safety("echo verify-ok", false).is_ok());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn p1_10_cancel_bg_job_by_id_stops_non_wake_verify_job_and_flags_cancelled() {
        let harness = TestHarness::new("flint-wave1-cancel-vg").await;
        harness
            .server
            .adapter
            .set_runtime_handle(tokio::runtime::Handle::current());
        let (tx, rx) = tokio::sync::oneshot::channel::<bool>();
        let tx = Arc::new(StdMutex::new(Some(tx)));
        let cb_tx = Arc::clone(&tx);
        let cmd = if cfg!(windows) {
            "ping -n 30 127.0.0.1 >nul"
        } else {
            "sleep 30"
        };
        let allowed = vec![cmd.to_string()];
        let auth = VerifyCommandAuthContext {
            caller_subject: "test-subject-cancel-vg",
            mission_id: "msn-test-cancel-vg",
            attempt_id: Some("att-test-cancel-vg"),
            expected_attempt_id: Some("att-test-cancel-vg"),
            readonly: false,
            exec_authorized: true,
            authorized_root: &harness.workspace_dir,
            allowed_commands: &allowed,
        };
        let job_id = launch_verify_gate_bg_job(
            harness.server.adapter.clone(),
            "sess-cancel-vg".to_string(),
            harness.workspace_dir.to_string_lossy().into_owned(),
            harness.workspace_dir.clone(),
            "Slow verify job".to_string(),
            cmd.to_string(),
            &auth,
            None,
            Arc::new(move |_jid, _code, _tail, cancelled| {
                if let Some(sender) = cb_tx.lock().unwrap().take() {
                    let _ = sender.send(cancelled);
                }
            }),
        )
        .expect("launch slow verify gate job");

        assert!(harness.server.adapter.cancel_bg_job_by_id(&job_id).await);
        let was_cancelled = tokio::time::timeout(std::time::Duration::from_secs(10), rx)
            .await
            .expect("cancelled verify callback timeout")
            .expect("cancelled flag");
        assert!(was_cancelled, "verify callback must report cancelled=true");
    }

    #[test]
    fn r3_p0_02_verify_auth_rejects_missing_subject_escaped_cwd_and_readonly_chaining() {
        let dir = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let allowed = vec![
            "echo ok".to_string(),
            "git status".to_string(),
            "git status && echo hacked > out".to_string(),
            "git status | cat".to_string(),
        ];

        let empty_subject = VerifyCommandAuthContext {
            caller_subject: "",
            mission_id: "msn_1",
            attempt_id: Some("att_1"),
            expected_attempt_id: Some("att_1"),
            readonly: false,
            exec_authorized: true,
            authorized_root: dir.path(),
            allowed_commands: &allowed,
        };
        assert!(validate_verify_command_authorization("echo ok", dir.path(), &empty_subject).is_err());

        let valid_ro = VerifyCommandAuthContext {
            caller_subject: "dlg_1",
            mission_id: "msn_1",
            attempt_id: Some("att_1"),
            expected_attempt_id: Some("att_1"),
            readonly: true,
            exec_authorized: true,
            authorized_root: dir.path(),
            allowed_commands: &allowed,
        };
        assert!(validate_verify_command_authorization("git status", dir.path(), &valid_ro).is_ok());
        assert!(validate_verify_command_authorization("git status && echo hacked > out", dir.path(), &valid_ro).is_err());
        assert!(validate_verify_command_authorization("git status | cat", dir.path(), &valid_ro).is_err());
        assert!(validate_verify_command_authorization("git status", other.path(), &valid_ro).is_err());
    }

    #[test]
    fn r4_p0_02_verify_auth_enforces_attempt_allowlist_and_exec_authorization() {
        let dir = tempfile::tempdir().unwrap();
        let allowed = vec!["git status".to_string()];

        // Missing attempt_id rejected.
        let missing_attempt = VerifyCommandAuthContext {
            caller_subject: "dlg_1",
            mission_id: "msn_1",
            attempt_id: None,
            expected_attempt_id: Some("att_live"),
            readonly: true,
            exec_authorized: true,
            authorized_root: dir.path(),
            allowed_commands: &allowed,
        };
        assert!(validate_verify_command_authorization("git status", dir.path(), &missing_attempt).is_err());

        // Stale / mismatched attempt_id rejected.
        let stale_attempt = VerifyCommandAuthContext {
            attempt_id: Some("att_old"),
            ..missing_attempt.clone()
        };
        assert!(validate_verify_command_authorization("git status", dir.path(), &stale_attempt).is_err());

        // Missing independent execution authorization rejected.
        let no_exec = VerifyCommandAuthContext {
            attempt_id: Some("att_live"),
            exec_authorized: false,
            ..missing_attempt.clone()
        };
        assert!(validate_verify_command_authorization("git status", dir.path(), &no_exec).is_err());

        // Command not in persisted verifySpec.checkCommands allowlist rejected.
        let valid = VerifyCommandAuthContext {
            attempt_id: Some("att_live"),
            exec_authorized: true,
            ..missing_attempt
        };
        assert!(validate_verify_command_authorization("git status", dir.path(), &valid).is_ok());
        assert!(validate_verify_command_authorization("git diff", dir.path(), &valid).is_err());
    }

    #[tokio::test]
    async fn r4_n01_concurrent_wake_observers_isolate_by_turn_id() {
        let (tx, mut rx_a) = tokio::sync::broadcast::channel(16);
        let mut rx_b = tx.subscribe();
        let obs_a = tokio::spawn(async move {
            observe_wake_turn_close(&mut rx_a, "sess-same", Some("turn_A"), |_| {}).await
        });
        let obs_b = tokio::spawn(async move {
            observe_wake_turn_close(&mut rx_b, "sess-same", Some("turn_B"), |_| {}).await
        });
        // Wait briefly so both observers are subscribed.
        tokio::task::yield_now().await;
        // Turn A completes first.
        tx.send(crate::HostEventEnvelope {
            event: "agentic://dialog-turn-completed".to_string(),
            payload: json!({
                "sessionId": "sess-same",
                "turnId": "turn_A",
                "finalText": "A finished"
            }),
        })
        .expect("send turn_A complete");

        let a_result = tokio::time::timeout(std::time::Duration::from_secs(2), obs_a)
            .await
            .expect("obs_a finishes on turn_A")
            .expect("obs_a join");
        assert!(a_result.turn_succeeded);
        assert_eq!(a_result.turn_id.as_deref(), Some("turn_A"));
        assert_eq!(a_result.final_report.as_deref(), Some("A finished"));

        // B MUST still be waiting and must NOT have claimed A's completion!
        assert!(!obs_b.is_finished(), "obs_b must ignore turn_A completion");

        // Now turn B completes with its own report.
        tx.send(crate::HostEventEnvelope {
            event: "agentic://dialog-turn-completed".to_string(),
            payload: json!({
                "sessionId": "sess-same",
                "turnId": "turn_B",
                "finalText": "B finished"
            }),
        })
        .expect("send turn_B complete");

        let b_result = tokio::time::timeout(std::time::Duration::from_secs(2), obs_b)
            .await
            .expect("obs_b finishes on turn_B")
            .expect("obs_b join");
        assert!(b_result.turn_succeeded);
        assert_eq!(b_result.turn_id.as_deref(), Some("turn_B"));
        assert_eq!(b_result.final_report.as_deref(), Some("B finished"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn r4_p1_10_mcp_cancel_mission_stops_non_wake_verify_job() {
        let _hook_guard = BG_HOOK_TEST_LOCK.lock().await;
        let harness = TestHarness::new("flint-r4-p1-10-mcp-cancel").await;
        harness
            .server
            .adapter
            .set_runtime_handle(tokio::runtime::Handle::current());
        let coord = harness.server.adapter.flint_native.coordinator();
        let dispatched = coord
            .dispatch_mission(DispatchMissionRequest {
                caller_tier: Some(AgentTier::Chief),
                lead_assistant_id: "coder".to_string(),
                title: "Verify cancel via MCP".to_string(),
                workspace_path: Some(harness.workspace_dir.to_string_lossy().into_owned()),
                verify_spec: Some(flint_super_agent::MissionVerifySpec {
                    check_commands: vec![if cfg!(windows) {
                        "ping -n 30 127.0.0.1 >nul".to_string()
                    } else {
                        "sleep 30".to_string()
                    }],
                    max_repair_rounds: 1,
                    run_via_bg_job: true,
                }),
                ..Default::default()
            })
            .expect("dispatch mission");
        let dlg = dispatched.delegation.expect("delegation");
        let mission_id = dispatched.mission.id.clone();
        assert!(
            coord
                .store()
                .bind_delegation(
                    &dlg.delegation_id,
                    flint_super_agent::DelegationBinding {
                        target_workspace_id: "ws",
                        project_workspace_id: None,
                        session_id: "sess-r4-cancel",
                        turn_id: "t-r4-cancel",
                        engine: "standard",
                        reused_session: false,
                    },
                )
                .expect("bind delegation"),
            "delegation must be bound before preparing verify attempt"
        );
        assert!(
            coord
                .store()
                .prepare_verify_attempt(&mission_id, &dlg.delegation_id, "att_mcp_cancel", "waiting")
                .expect("prepare attempt"),
            "prepare_verify_attempt must succeed"
        );
        let cmd = if cfg!(windows) {
            "ping -n 30 127.0.0.1 >nul"
        } else {
            "sleep 30"
        };
        let reserved_job = "job_vg_r4_mcp_cancel".to_string();
        assert!(
            coord
                .store()
                .register_active_verify_command(
                    &mission_id,
                    "att_mcp_cancel",
                    0,
                    Some(&reserved_job)
                )
                .expect("register verify job"),
            "register_active_verify_command must succeed"
        );

        let (tx, rx) = tokio::sync::oneshot::channel::<bool>();
        let tx = Arc::new(StdMutex::new(Some(tx)));
        let cb_tx = Arc::clone(&tx);
        let allowed = vec![cmd.to_string()];
        let auth = VerifyCommandAuthContext {
            caller_subject: &dlg.delegation_id,
            mission_id: &mission_id,
            attempt_id: Some("att_mcp_cancel"),
            expected_attempt_id: Some("att_mcp_cancel"),
            readonly: false,
            exec_authorized: true,
            authorized_root: &harness.workspace_dir,
            allowed_commands: &allowed,
        };
        let job_id = launch_verify_gate_bg_job(
            harness.server.adapter.clone(),
            "sess-r4-cancel".to_string(),
            harness.workspace_dir.to_string_lossy().into_owned(),
            harness.workspace_dir.clone(),
            "MCP cancel non-wake verify".to_string(),
            cmd.to_string(),
            &auth,
            Some(reserved_job.clone()),
            Arc::new(move |_jid, _code, _tail, cancelled| {
                if let Some(sender) = cb_tx.lock().unwrap().take() {
                    let _ = sender.send(cancelled);
                }
            }),
        )
        .expect("launch non-wake verify job");
        assert_eq!(job_id, reserved_job);

        let adapter_for_verify_stop = harness.server.adapter.clone();
        let backend = SuperAgentMcpBackend::from_coordinator(coord)
            .with_verify_job_stop_hook(Arc::new(move |job_ids| {
                let adapter = adapter_for_verify_stop.clone();
                let _ = block_on_daemon(async move {
                    for jid in job_ids {
                        let _ = adapter.cancel_bg_job_by_id(&jid).await;
                    }
                });
            }));
        let res = openbitfun_core::flint_mcp_orchestration::SuperAgentBackend::super_agent_cancel_mission(
            &backend,
            json!({ "missionId": mission_id, "reason": "mcp cancel test" }),
        )
        .expect("mcp cancel mission");
        let cancelled_vgs = res["cancelledVerifyJobIds"]
            .as_array()
            .expect("cancelledVerifyJobIds array");
        assert!(
            cancelled_vgs.iter().any(|v| v.as_str() == Some(job_id.as_str())),
            "expected {job_id} in cancelledVerifyJobIds, got {res}"
        );
        let was_cancelled = tokio::time::timeout(std::time::Duration::from_secs(10), rx)
            .await
            .expect("verify callback timeout")
            .expect("cancelled flag");
        assert!(was_cancelled, "non-wake verify job must be cancelled by MCP cancel");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn r5_p1_10_cancel_reserved_job_before_and_during_spawn_leaves_no_process() {
        let _hook_guard = BG_HOOK_TEST_LOCK.lock().await;
        let harness = TestHarness::new("flint-r5-p1-10-spawn-window").await;
        let adapter = harness.server.adapter.clone();
        adapter.set_runtime_handle(tokio::runtime::Handle::current());

        let reserved_job = "job_vg_r5_pre_cancelled".to_string();
        let cmd = if cfg!(windows) {
            "ping -n 30 127.0.0.1 >nul"
        } else {
            "sleep 30"
        };
        let allowed = vec![cmd.to_string()];
        let auth = VerifyCommandAuthContext {
            caller_subject: "dlg-r5",
            mission_id: "mis-r5",
            attempt_id: Some("att_r5"),
            expected_attempt_id: Some("att_r5"),
            readonly: false,
            exec_authorized: true,
            authorized_root: &harness.workspace_dir,
            allowed_commands: &allowed,
        };

        // Case 1: Cancelled AFTER ID reservation but BEFORE launch_verify_gate_bg_job runs.
        assert!(
            adapter.cancel_bg_job_by_id(&reserved_job).await,
            "cancel must plant a pre-spawn tombstone for a reserved non-terminal job_id"
        );
        let cb_fired = Arc::new(AtomicBool::new(false));
        let cb_flag = Arc::clone(&cb_fired);
        let launch_err = launch_verify_gate_bg_job(
            adapter.clone(),
            "sess-r5-p1-10".to_string(),
            harness.workspace_dir.to_string_lossy().into_owned(),
            harness.workspace_dir.clone(),
            "pre-cancelled verify".to_string(),
            cmd.to_string(),
            &auth,
            Some(reserved_job.clone()),
            Arc::new(move |_jid, _code, _tail, _cancelled| {
                cb_flag.store(true, Ordering::SeqCst);
            }),
        )
        .expect_err("pre-cancelled reserved job must refuse to spawn");
        assert!(
            launch_err.contains("cancelled before spawn"),
            "unexpected error: {launch_err}"
        );
        assert!(
            !adapter.live_bg_jobs.lock().await.by_id.contains_key(&reserved_job),
            "no live job must remain in registry"
        );
        assert!(!cb_fired.load(Ordering::SeqCst));

        // Case 2: Cancelled WHILE in `starting_job_ids` (inside spawn window).
        let mid_spawn_job = "job_vg_r5_mid_spawn".to_string();
        let (start_tx, start_rx) = watch::channel(false);
        adapter
            .live_bg_jobs
            .lock()
            .await
            .starting_job_ids
            .insert(mid_spawn_job.clone(), start_rx);
        let adapter_for_cancel = adapter.clone();
        let mid_job_for_cancel = mid_spawn_job.clone();
        let cancel_task = tokio::spawn(async move {
            adapter_for_cancel.cancel_bg_job_by_id(&mid_job_for_cancel).await
        });
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        assert!(
            !cancel_task.is_finished(),
            "cancel must wait until starting spawn finishes cleanup"
        );
        assert!(
            adapter
                .live_bg_jobs
                .lock()
                .await
                .pre_cancelled_job_ids
                .contains(&mid_spawn_job),
            "mid-spawn cancel must record tombstone"
        );
        adapter
            .live_bg_jobs
            .lock()
            .await
            .starting_job_ids
            .remove(&mid_spawn_job);
        let _ = start_tx.send(true);
        assert!(
            tokio::time::timeout(std::time::Duration::from_secs(2), cancel_task)
                .await
                .expect("cancel finishes after spawn cleanup")
                .expect("cancel task join")
        );
    }

    #[tokio::test]
    async fn r5_n01_wake_commit_atomically_transfers_latest_to_inflight() {
        let harness = TestHarness::new("flint-r5-n01-atomic-handoff").await;
        let adapter = harness.server.adapter.clone();
        let session_id = "sess-r5-n01-atomic".to_string();
        let job_b = DaemonBackgroundJobView {
            id: "job_b_r5".to_string(),
            session_id: session_id.clone(),
            workspace_path: harness.workspace_dir.to_string_lossy().into_owned(),
            title: "Job B".to_string(),
            command: "echo B".to_string(),
            cwd: harness.workspace_dir.to_string_lossy().into_owned(),
            status: BackgroundJobStatus::Completed,
            exit_code: Some(0),
            started_at: Utc::now().to_rfc3339(),
            updated_at: Utc::now().to_rfc3339(),
            finished_at: Some(Utc::now().to_rfc3339()),
            log_path: String::new(),
            log_truncated: false,
            last_output_line: Some("B".to_string()),
            line_count: 1,
            output_bytes: 1,
            last_output_at: None,
            on_complete_prompt: None,
            wake_on_complete: true,
            shell: None,
            dismissed: false,
        };
        adapter.live_bg_jobs.lock().await.register_wakeup(&job_b);
        let (retract_tx, _retract_rx) = watch::channel(false);
        let cap = WakeCommit {
            jobs: adapter.live_bg_jobs.clone(),
            job: job_b.clone(),
            cancel: CancellationToken::new(),
            track_inflight: true,
            retract_tx: Some(retract_tx),
        };
        assert!(cap.commit(|| Some("prompt_b_turn".to_string())).await);
        // Immediately after commit (BEFORE any disk persistence or queue drain!),
        // job_b MUST already be visible in `active_wake_job_ids` with exact prompt_id.
        let active = adapter.active_wake_job_ids(&session_id).await;
        assert!(
            active.contains(&job_b.id),
            "N01: active_wake_job_ids must contain job_b immediately after WakeCommit::commit; got {active:?}"
        );
        let jobs = adapter.live_bg_jobs.lock().await;
        assert!(!jobs.latest_wakeup.values().any(|id| id == &job_b.id));
        let inflight = jobs
            .inflight_wake_turns
            .get(&job_b.id)
            .expect("inflight entry must exist immediately after commit");
        assert_eq!(inflight.session_id, session_id);
        assert_eq!(inflight.prompt_id.as_deref(), Some("prompt_b_turn"));
    }

    #[tokio::test]
    async fn r5_n20_job_status_retract_releases_inflight_observer_without_sibling_loss() {
        let harness = TestHarness::new("flint-r5-n20-retract").await;
        let adapter = harness.server.adapter.clone();
        let session_id = "sess-r5-n20".to_string();
        let (tx_a, mut rx_a) = watch::channel(false);
        let (tx_b, rx_b) = watch::channel(false);
        {
            let mut jobs = adapter.live_bg_jobs.lock().await;
            jobs.inflight_wake_turns.insert(
                "job_a_r5".to_string(),
                InflightWakeTurn {
                    session_id: session_id.clone(),
                    prompt_id: Some("prompt_merged".to_string()),
                },
            );
            jobs.inflight_wake_turns.insert(
                "job_b_r5".to_string(),
                InflightWakeTurn {
                    session_id: session_id.clone(),
                    prompt_id: Some("prompt_merged".to_string()),
                },
            );
            jobs.wake_retract_senders.insert("job_a_r5".to_string(), tx_a);
            jobs.wake_retract_senders.insert("job_b_r5".to_string(), tx_b);
        }

        // Retract job_a (simulating job_status(sessionId) returning retractedPrompts=1).
        adapter.notify_wake_retracted("job_a_r5").await;

        // job_a's observer MUST wake immediately (no 2-hour timeout!) and vanish from active probes.
        tokio::time::timeout(std::time::Duration::from_secs(1), rx_a.wait_for(|f| *f))
            .await
            .expect("N20: retracted job_a observer must wake immediately")
            .expect("watch channel");
        let active = adapter.active_wake_job_ids(&session_id).await;
        assert!(!active.contains(&"job_a_r5".to_string()));
        // Coalesced sibling job_b MUST stay tracked and NOT be woken as retracted.
        assert!(active.contains(&"job_b_r5".to_string()));
        assert!(!*rx_b.borrow(), "N20: sibling job_b must NOT be retracted");
    }
}
