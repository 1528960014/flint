//! Thin `FreehandAgent` adapter shell over `flint_kernel::KernelSession` + `flint_harness::FreehandPreset`.
//!
//! All core ReAct execution, native wire-protocol HTTP/SSE streaming, retries, shared route
//! cooldowns, concurrent read-only tool waves, CacheBreak diagnostics, CallTrace recording,
//! rolling/overflow compaction, and mid-turn steering are delegated directly to `flint-kernel`
//! and `flint-harness`. This module preserves 100% public API compatibility for `flint-freehand`
//! CLI, in-process ACP (`FreehandAcpServer`), and Freehand on-disk session recovery
//! (`session.lock`, `transcript.json`, `.state/transcript.last_good.json`, `.state/tool-batch.json`,
//! `log/journal.jsonl`, `log/harness.log`).

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tokio_util::sync::CancellationToken;

use flint_harness::tools::PREPEND_PATH_DIRS_META_KEY;
use flint_harness::HarnessRegistry;
use flint_kernel::{
    DualInputQueue, EventSinkPort, HostPorts, KernelEvent, KernelSession, KernelTurnOutcome,
    LocalWorkspacePort, NoopCheckpointPort, PermissionIntent, PermissionPort, PermissionRequest,
    ApprovalDecision as KernelApprovalDecision,
};

use crate::config::{
    bash_tool_specs, unix_now_secs, BashPermissionPolicy, FreehandConfig, ProviderKind,
    SessionMeta, ShellEnvPolicy, DEFAULT_SYSTEM_PROMPT,
};
use crate::hooks::{run_hooks, HookEvent};
use crate::providers::{Provider, StreamEvent};
use crate::read_files;
use crate::shell::{classify_command_safety, detect_shell, CommandSafety, ResolvedShell};
use crate::transcript::{
    convert_transcript, detect_viewed_images, estimate_tokens_after_edit, sha256_hex,
    write_bytes_atomic, write_json_atomic, write_transcript_atomic, ViewedImageInfo,
    NO_RESULT_MARKER,
};

/// High-level events observed by CLI / Desktop / ACP UI layers.
#[derive(Debug, Clone)]
pub enum AgentEvent {
    Log(String),
    ModelCallStarted { turn: u64 },
    Stream(StreamEvent),
    UsageUpdated {
        context_tokens: u64,
        context_window: Option<u64>,
        total_cost_usd: f64,
        cost_known: bool,
    },
    ToolStart {
        call_id: String,
        name: String,
        command: String,
        description: String,
        timeout_s: Option<u64>,
        output_path: Option<PathBuf>,
    },
    ToolEnd {
        call_id: String,
        name: String,
        command: String,
        description: String,
        exit_code: Option<i32>,
        duration_s: f64,
        result: String,
        output_path: Option<PathBuf>,
        blocked: bool,
    },
    TranscriptEdited {
        when: String,
        items_before: usize,
        items_after: usize,
        tokens_before: Option<u64>,
        tokens_after_est: Option<u64>,
        viewed_images: Option<Vec<ViewedImageInfo>>,
    },
    Retry {
        reason: String,
        status: Option<u16>,
        wait_s: f64,
        attempt: u32,
        max_retries: Option<u32>,
        layer: String,
    },
    SteeringDelivered { text: String },
    CompactionStart { tokens_before: u64, reason: String },
    CompactionComplete {
        tokens_before: u64,
        tokens_after_est: u64,
        old_items: usize,
        new_items: usize,
        archive: PathBuf,
    },
    CompactionFailed { error: String },
    /// Observational diagnostic emitted when prompt cache read tokens drop unexpectedly
    /// despite no model switch, compaction, or transcript edit.
    CacheBreak {
        turn: u64,
        prev_cached_tokens: u64,
        curr_cached_tokens: u64,
        drop_tokens: u64,
        reason: String,
    },
}

/// Non-blocking observer sink attached by CLI or ACP transport.
pub trait AgentObserver: Send + Sync {
    fn on_event(&self, event: AgentEvent);
}

#[derive(Default)]
pub struct NoopObserver;
impl AgentObserver for NoopObserver {
    fn on_event(&self, _event: AgentEvent) {}
}

/// Async safety gate consulted before running a `bash` command.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApprovalDecision {
    Allow,
    Deny(String),
}

#[async_trait]
pub trait BashApprovalGate: Send + Sync {
    async fn check_bash(
        &self,
        call_id: &str,
        command: &str,
        description: &str,
        workdir: &Path,
        safety: CommandSafety,
        policy: BashPermissionPolicy,
    ) -> ApprovalDecision;
}

#[derive(Default)]
pub struct AutoApproveGate;

#[async_trait]
impl BashApprovalGate for AutoApproveGate {
    async fn check_bash(
        &self,
        _call_id: &str,
        _command: &str,
        _description: &str,
        _workdir: &Path,
        _safety: CommandSafety,
        _policy: BashPermissionPolicy,
    ) -> ApprovalDecision {
        ApprovalDecision::Allow
    }
}

/// Terminal outcome of one `run` or `submit` turn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TurnOutcome {
    Done(String),
    Replied(String),
    Cancelled,
    StoppedMaxTurns(String),
    StoppedMaxCost(String),
    StoppedRefusal(String),
    ContextFull(String),
    Error(String),
}

impl TurnOutcome {
    pub fn status_str(&self) -> &'static str {
        match self {
            Self::Done(_) => "done",
            Self::Replied(_) => "replied",
            Self::Cancelled => "cancelled",
            Self::StoppedMaxTurns(_) => "stopped_max_turns",
            Self::StoppedMaxCost(_) => "stopped_max_cost",
            Self::StoppedRefusal(_) => "stopped_refusal",
            Self::ContextFull(_) => "context_full",
            Self::Error(_) => "error",
        }
    }

    pub fn summary_text(&self) -> &str {
        match self {
            Self::Done(s)
            | Self::Replied(s)
            | Self::StoppedMaxTurns(s)
            | Self::StoppedMaxCost(s)
            | Self::StoppedRefusal(s)
            | Self::ContextFull(s)
            | Self::Error(s) => s.as_str(),
            Self::Cancelled => "cancelled by user",
        }
    }
}

/// Shared concurrent handle for steering and cancelling a running `FreehandAgent`.
/// Backed directly by `flint_kernel::DualInputQueue`.
#[derive(Clone)]
pub struct AgentControlHandle {
    queue: DualInputQueue,
}

impl Default for AgentControlHandle {
    fn default() -> Self {
        Self::new()
    }
}

impl AgentControlHandle {
    pub fn new() -> Self {
        Self {
            queue: DualInputQueue::new(),
        }
    }

    fn from_queue(queue: DualInputQueue) -> Self {
        Self { queue }
    }

    /// Queue a mid-turn steering message (delivered before the next model call).
    pub fn queue_message(&self, text: String, images: Vec<Value>) {
        let _ = self.queue.push_steering(text, images);
    }

    /// Immediately cancel the active model call or running shell command.
    pub fn cancel(&self) {
        self.queue.cancel();
    }

    /// Reset cancellation token at the start of a new interactive turn.
    pub fn reset_cancel(&self) -> CancellationToken {
        self.queue.reset_cancel()
    }

    pub fn current_token(&self) -> CancellationToken {
        self.queue.current_token()
    }
}

#[derive(Debug, thiserror::Error)]
pub enum AgentError {
    #[error("session {0} is already running in another Flint-Freehand process")]
    SessionBusy(String),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("{0}")]
    Other(String),
}

struct SessionLockGuard(File);
impl Drop for SessionLockGuard {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

const TOOL_CHECKPOINT: &str = "tool-batch.json";
const TOOL_MAY_HAVE_RUN: &str = "[harness] this tool may have run before interruption; its result was not saved. Inspect the workspace before deciding whether to run it again.";
const TOOL_NOT_STARTED: &str = "[harness] this tool did not start before interruption.";

#[derive(Debug, Clone, Serialize, Deserialize)]
struct LegacyToolBatchCheckpoint {
    provider: ProviderKind,
    turn: u64,
    base_sha: String,
    calls: Vec<String>,
    completed: usize,
    in_flight: bool,
    items: Vec<Value>,
}

// ============================================================================
// Kernel HostPort adapters bridging `flint-kernel` -> `AgentObserver` / `BashApprovalGate`
// ============================================================================

struct ActiveToolMeta {
    command: String,
    description: String,
}

struct FreehandEventAdapter {
    log_dir: PathBuf,
    observer: Arc<Mutex<Arc<dyn AgentObserver>>>,
    active_tools: Mutex<HashMap<String, ActiveToolMeta>>,
    model_rounds: Arc<AtomicU64>,
}

impl FreehandEventAdapter {
    fn emit_observer(&self, evt: AgentEvent) {
        if let Ok(obs) = self.observer.lock() {
            obs.on_event(evt);
        }
    }

    fn append_harness_log(&self, line: &str) {
        let _ = fs::create_dir_all(&self.log_dir);
        let ts = chrono::Local::now().format("%Y-%m-%d %H:%M:%S");
        if let Ok(mut f) = OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.log_dir.join("harness.log"))
        {
            let _ = writeln!(f, "[{ts}] {line}");
        }
    }

    fn append_journal(&self, kind: &str, mut fields: Map<String, Value>) {
        let _ = fs::create_dir_all(&self.log_dir);
        fields.insert("ts".to_string(), json!(unix_now_secs()));
        fields.insert("kind".to_string(), json!(kind));
        if let Ok(line) = serde_json::to_string(&Value::Object(fields)) {
            if let Ok(mut f) = OpenOptions::new()
                .create(true)
                .append(true)
                .open(self.log_dir.join("journal.jsonl"))
            {
                let _ = writeln!(f, "{line}");
            }
        }
    }
}

impl EventSinkPort for FreehandEventAdapter {
    fn emit(&self, event: KernelEvent) {
        match event {
            KernelEvent::Log(msg) => {
                if msg.starts_with("[harness] concurrent_wave") {
                    let mut wj = Map::new();
                    wj.insert("concurrent_wave".into(), json!(true));
                    wj.insert("detail".into(), json!(msg));
                    self.append_journal("concurrent_wave", wj);
                }
                self.append_harness_log(&msg);
                self.emit_observer(AgentEvent::Log(msg));
            }
            KernelEvent::ModelRoundStarted { round_index, .. } => {
                self.model_rounds.fetch_add(1, Ordering::SeqCst);
                self.emit_observer(AgentEvent::ModelCallStarted { turn: round_index });
            }
            KernelEvent::Stream(ev) => {
                self.emit_observer(AgentEvent::Stream(ev));
            }
            KernelEvent::UsageUpdated {
                context_tokens,
                context_window,
                total_cost_usd,
                cost_known,
                ..
            } => {
                self.emit_observer(AgentEvent::UsageUpdated {
                    context_tokens,
                    context_window,
                    total_cost_usd,
                    cost_known,
                });
            }
            KernelEvent::ToolStarted {
                call_id,
                tool_name,
                input,
                description,
                ..
            } => {
                let command = input
                    .get("command")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let timeout_s = input.get("timeout_s").and_then(Value::as_u64);
                let desc = if description.is_empty() {
                    input
                        .get("description")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string()
                } else {
                    description
                };
                let active_count = if let Ok(mut map) = self.active_tools.lock() {
                    map.insert(
                        call_id.clone(),
                        ActiveToolMeta {
                            command: command.clone(),
                            description: desc.clone(),
                        },
                    );
                    map.len()
                } else {
                    1
                };
                if active_count == 2 {
                    let mut wj = Map::new();
                    wj.insert("count".into(), json!(active_count));
                    self.append_journal("concurrent_wave", wj);
                }
                let mut j = Map::new();
                j.insert("call_id".into(), json!(call_id));
                j.insert("name".into(), json!(tool_name));
                j.insert("command".into(), json!(command));
                self.append_journal("tool_start", j);
                self.emit_observer(AgentEvent::ToolStart {
                    call_id,
                    name: tool_name,
                    command,
                    description: desc,
                    timeout_s,
                    output_path: None,
                });
            }
            KernelEvent::ToolCompleted {
                call_id,
                tool_name,
                duration_ms,
                result_text,
                structured_result,
                output_path,
                blocked,
                ..
            } => {
                let meta = self
                    .active_tools
                    .lock()
                    .ok()
                    .and_then(|mut m| m.remove(&call_id))
                    .unwrap_or(ActiveToolMeta {
                        command: String::new(),
                        description: String::new(),
                    });
                let exit_code = structured_result
                    .as_ref()
                    .and_then(|v| v.get("exit_code"))
                    .and_then(Value::as_i64)
                    .map(|c| c as i32);
                let duration_s = duration_ms as f64 / 1000.0;
                let mut j = Map::new();
                j.insert("call_id".into(), json!(call_id));
                j.insert("name".into(), json!(tool_name));
                j.insert("exit_code".into(), json!(exit_code));
                j.insert("blocked".into(), json!(blocked));
                self.append_journal("tool_end", j);
                self.emit_observer(AgentEvent::ToolEnd {
                    call_id,
                    name: tool_name,
                    command: meta.command,
                    description: meta.description,
                    exit_code,
                    duration_s,
                    result: result_text,
                    output_path,
                    blocked,
                });
            }
            KernelEvent::SteeringInjected { text, .. } => {
                self.emit_observer(AgentEvent::SteeringDelivered { text });
            }
            KernelEvent::CompactionStarted {
                tokens_before,
                reason,
                ..
            } => {
                let mut j = Map::new();
                j.insert("tokens_before".into(), json!(tokens_before));
                j.insert("reason".into(), json!(reason));
                self.append_journal("compaction_start", j);
                self.emit_observer(AgentEvent::CompactionStart {
                    tokens_before,
                    reason,
                });
            }
            KernelEvent::CompactionCompleted {
                tokens_before,
                tokens_after_est,
                count,
                ..
            } => {
                let mut j = Map::new();
                j.insert("tokens_before".into(), json!(tokens_before));
                j.insert("tokens_after_est".into(), json!(tokens_after_est));
                j.insert("count".into(), json!(count));
                self.append_journal("compaction_complete", j);
                self.emit_observer(AgentEvent::CompactionComplete {
                    tokens_before,
                    tokens_after_est,
                    old_items: count,
                    new_items: 1,
                    archive: self.log_dir.join("compaction-archive.json"),
                });
            }
            KernelEvent::CompactionFailed { error } => {
                let mut j = Map::new();
                j.insert("error".into(), json!(error));
                self.append_journal("compaction_failed", j);
                self.emit_observer(AgentEvent::CompactionFailed { error });
            }
            KernelEvent::CacheBreak {
                round,
                prev_cached_tokens,
                curr_cached_tokens,
                drop_tokens,
                reason,
            } => {
                let normalized_reason = if reason == "prompt cache read tokens dropped unexpectedly"
                {
                    "unexpected_prefix_invalidation".to_string()
                } else {
                    reason
                };
                let mut j = Map::new();
                j.insert("turn".into(), json!(round));
                j.insert("prev_cached_tokens".into(), json!(prev_cached_tokens));
                j.insert("curr_cached_tokens".into(), json!(curr_cached_tokens));
                j.insert("drop_tokens".into(), json!(drop_tokens));
                j.insert("reason".into(), json!(normalized_reason));
                self.append_journal("cache_break", j);
                self.emit_observer(AgentEvent::CacheBreak {
                    turn: round,
                    prev_cached_tokens,
                    curr_cached_tokens,
                    drop_tokens,
                    reason: normalized_reason,
                });
            }
            KernelEvent::Retry {
                reason,
                status,
                wait_s,
                attempt,
                max_retries,
                layer,
            } => {
                let mut j = Map::new();
                j.insert("reason".into(), json!(reason));
                j.insert("status".into(), json!(status));
                j.insert("wait_s".into(), json!(wait_s));
                j.insert("attempt".into(), json!(attempt));
                j.insert("layer".into(), json!(layer));
                self.append_journal("retry", j);
                self.emit_observer(AgentEvent::Retry {
                    reason,
                    status,
                    wait_s,
                    attempt,
                    max_retries,
                    layer,
                });
            }
            KernelEvent::TurnStarted { .. }
            | KernelEvent::ToolProgress { .. }
            | KernelEvent::ToolStreamChunk { .. }
            | KernelEvent::CompactionProgress { .. }
            | KernelEvent::BranchSwitched { .. }
            | KernelEvent::ModeSwitched { .. }
            | KernelEvent::TurnCompleted { .. } => {}
        }
    }
}

struct FreehandPermissionAdapter {
    gate: Arc<Mutex<Arc<dyn BashApprovalGate>>>,
}

#[async_trait]
impl PermissionPort for FreehandPermissionAdapter {
    async fn authorize(&self, req: PermissionRequest) -> KernelApprovalDecision {
        let gate = self
            .gate
            .lock()
            .map(|g| Arc::clone(&*g))
            .unwrap_or_else(|_| Arc::new(AutoApproveGate));

        for intent in &req.intents {
            if let PermissionIntent::ExecShell { command, workdir } = intent {
                let safety = classify_command_safety(command);
                match req.policy {
                    BashPermissionPolicy::AutoApprove => return KernelApprovalDecision::Allow,
                    BashPermissionPolicy::Smart if safety == CommandSafety::SafeReadOnly => {
                        return KernelApprovalDecision::Allow;
                    }
                    _ => {
                        let decision = gate
                            .check_bash(
                                &req.call_id,
                                command,
                                &req.description,
                                Path::new(workdir),
                                safety,
                                req.policy,
                            )
                            .await;
                        return match decision {
                            ApprovalDecision::Allow => KernelApprovalDecision::Allow,
                            ApprovalDecision::Deny(reason) => KernelApprovalDecision::Deny(reason),
                        };
                    }
                }
            }
        }
        KernelApprovalDecision::Allow
    }
}

// ============================================================================
// FreehandAgent: Thin shell over KernelSession + FreehandPreset
// ============================================================================

/// The Rust-native Flint-Freehand agent runtime (backed by `flint-kernel` + `FreehandPreset`).
pub struct FreehandAgent {
    pub root: PathBuf,
    pub log_dir: PathBuf,
    pub state_dir: PathBuf,
    pub out_dir: PathBuf,
    pub cfg: FreehandConfig,
    pub prompt: String,
    pub items: Vec<Value>,
    pub meta: SessionMeta,
    transcript_sha: String,
    saved_len: usize,
    saved_bytes: usize,
    shell: ResolvedShell,
    user_name: String,
    extra_path_dirs: Vec<PathBuf>,
    extra_env: HashMap<String, String>,
    session: KernelSession,
    preset_applied: bool,
    applied_batch_read_files: bool,
    applied_hooks: crate::config::HooksConfig,
    control: AgentControlHandle,
    observer_slot: Arc<Mutex<Arc<dyn AgentObserver>>>,
    gate_slot: Arc<Mutex<Arc<dyn BashApprovalGate>>>,
    model_rounds: Arc<AtomicU64>,
}

impl FreehandAgent {
    /// Open or initialize a Freehand session at `root`.
    pub fn open(root: PathBuf, initial_cfg: Option<FreehandConfig>) -> Result<Self, AgentError> {
        let log_dir = root.join("log");
        let state_dir = root.join(".state");
        let out_dir = log_dir.join("outputs");
        fs::create_dir_all(&out_dir)?;
        fs::create_dir_all(&state_dir)?;

        let cfg = initial_cfg.unwrap_or_default();
        let shell = detect_shell(cfg.shell_executable.as_deref());
        let user_name = std::env::var("USERNAME")
            .or_else(|_| std::env::var("USER"))
            .unwrap_or_else(|_| "the current user".to_string());

        let observer_slot: Arc<Mutex<Arc<dyn AgentObserver>>> =
            Arc::new(Mutex::new(Arc::new(NoopObserver)));
        let gate_slot: Arc<Mutex<Arc<dyn BashApprovalGate>>> =
            Arc::new(Mutex::new(Arc::new(AutoApproveGate)));
        let model_rounds = Arc::new(AtomicU64::new(0));

        let ports = HostPorts {
            workspace: Arc::new(LocalWorkspacePort::new(&cfg.workdir)),
            permissions: Arc::new(FreehandPermissionAdapter {
                gate: Arc::clone(&gate_slot),
            }),
            user_input: None,
            checkpoints: Arc::new(NoopCheckpointPort),
            events: Arc::new(FreehandEventAdapter {
                log_dir: log_dir.clone(),
                observer: Arc::clone(&observer_slot),
                active_tools: Mutex::new(HashMap::new()),
                model_rounds: Arc::clone(&model_rounds),
            }),
        };

        let session_id = root
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("freehand-session")
            .to_string();

        let session = KernelSession::open_with_session_id(
            root.clone(),
            Some(session_id.as_str()),
            "freehand",
            String::new(),
            cfg.clone(),
            ports,
        )
        .map_err(|e| AgentError::Other(e.to_string()))?;

        let control = AgentControlHandle::from_queue(session.queue());
        let applied_batch_read_files = cfg.batch_read_files;
        let applied_hooks = cfg.hooks.clone();

        let mut agent = Self {
            root,
            log_dir,
            state_dir,
            out_dir,
            cfg,
            prompt: String::new(),
            items: Vec::new(),
            meta: SessionMeta::default(),
            transcript_sha: String::new(),
            saved_len: 0,
            saved_bytes: 0,
            shell,
            user_name,
            extra_path_dirs: Vec::new(),
            extra_env: HashMap::new(),
            session,
            preset_applied: false,
            applied_batch_read_files,
            applied_hooks,
            control,
            observer_slot,
            gate_slot,
            model_rounds,
        };
        agent.start()?;
        Ok(agent)
    }

    pub fn control_handle(&self) -> AgentControlHandle {
        self.control.clone()
    }

    pub fn set_observer(&mut self, observer: Arc<dyn AgentObserver>) {
        if let Ok(mut slot) = self.observer_slot.lock() {
            *slot = observer;
        }
    }

    pub fn set_approval_gate(&mut self, gate: Arc<dyn BashApprovalGate>) {
        if let Ok(mut slot) = self.gate_slot.lock() {
            *slot = gate;
        }
    }

    pub fn prepend_path_dir(&mut self, dir: PathBuf) {
        if !self.extra_path_dirs.contains(&dir) {
            self.extra_path_dirs.push(dir);
        }
    }

    pub fn set_extra_env(&mut self, key: impl Into<String>, value: impl Into<String>) {
        self.extra_env.insert(key.into(), value.into());
    }

    pub fn provider(&self) -> Provider {
        Provider::new(self.cfg.provider)
    }

    pub fn shell(&self) -> &ResolvedShell {
        &self.shell
    }

    pub fn tools(&self) -> Vec<Value> {
        let mut tools = bash_tool_specs(&self.user_name, &self.shell.label);
        if self.cfg.batch_read_files {
            tools.push(read_files::spec());
        }
        tools
    }

    /// Build a one-time `<environment>` block injected into the FIRST user message (never
    /// into system prompt so prompt caching stays completely intact).
    pub fn environment_preamble(&self, mcp_note: Option<&str>) -> String {
        let mut out = format!(
            "<environment>\nOS: {}\nShell: {} ({})\nWorkdir: {}\nSession dir: {}\nEditable transcript: {}\n</environment>",
            std::env::consts::OS,
            self.shell.label,
            self.shell.program.display(),
            self.cfg.workdir.display(),
            self.root.display(),
            self.root.join("transcript.json").display(),
        );
        if let Some(mcp) = mcp_note.filter(|s| !s.trim().is_empty()) {
            out.push_str("\n\n");
            out.push_str(mcp);
        }
        out
    }

    /// Load existing state, config, and prompt; returns `true` if resuming an earlier session.
    pub fn start(&mut self) -> Result<bool, AgentError> {
        let _lock = self.acquire_session_lock()?;
        self.start_locked()
    }

    fn start_locked(&mut self) -> Result<bool, AgentError> {
        let resumed = self.load_state();
        self.load_or_init_config();
        self.shell = detect_shell(self.cfg.shell_executable.as_deref());
        self.load_or_init_prompt();
        self.recover_tool_batch()?;
        if resumed {
            self.repair_tool_pairs();
        }
        Ok(resumed)
    }

    fn acquire_session_lock(&self) -> Result<SessionLockGuard, AgentError> {
        fs::create_dir_all(&self.state_dir)?;
        let lock_file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(self.state_dir.join("session.lock"))?;
        lock_file.try_lock_exclusive().map_err(|_| {
            let name = self
                .root
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("session")
                .to_string();
            AgentError::SessionBusy(name)
        })?;
        Ok(SessionLockGuard(lock_file))
    }

    fn load_state(&mut self) -> bool {
        let mut loaded = false;
        let meta_path = self.root.join("meta.json");
        if let Ok(raw) = fs::read_to_string(&meta_path) {
            if let Ok(m) = serde_json::from_str::<SessionMeta>(&raw) {
                self.meta = m;
                loaded = true;
            }
        }
        if self.meta.session_id.is_empty() {
            self.meta.session_id = self
                .root
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("session")
                .to_string();
        }

        let t_path = self.root.join("transcript.json");
        if let Ok(raw) = fs::read(&t_path) {
            if let Ok(items) = parse_transcript_bytes(&raw) {
                self.items = items;
                self.transcript_sha = sha256_hex(&raw);
                self.saved_len = self.items.len();
                self.saved_bytes = raw.len();
                loaded = true;
            }
        }
        loaded
    }

    fn load_or_init_config(&mut self) {
        let cfg_path = self.root.join("config.json");
        if let Ok(raw) = fs::read_to_string(&cfg_path) {
            if let Ok(mut disk_cfg) = serde_json::from_str::<FreehandConfig>(&raw) {
                // Keep caller-supplied secrets in memory (config.json never persists api_key).
                if disk_cfg.api_key.is_none() {
                    disk_cfg.api_key = self.cfg.api_key.clone();
                }
                if disk_cfg.proxy_password.is_none() {
                    disk_cfg.proxy_password = self.cfg.proxy_password.clone();
                }
                if disk_cfg.catalog_request.is_none() {
                    disk_cfg.catalog_request = self.cfg.catalog_request.clone();
                }
                self.cfg = disk_cfg;
                return;
            }
        }
        self.save_config();
    }

    pub fn save_config(&mut self) {
        let mut sanitized = self.cfg.clone();
        sanitized.api_key = None;
        sanitized.proxy_password = None;
        let _ = write_json_atomic(&self.root.join("config.json"), &sanitized);
    }

    pub fn load_or_init_prompt(&mut self) {
        let p = self.root.join("prompt.md");
        if let Ok(raw) = fs::read_to_string(&p) {
            if !raw.trim().is_empty() {
                self.prompt = raw;
                return;
            }
        }
        let rendered = DEFAULT_SYSTEM_PROMPT
            .replace(
                "{transcript_path}",
                &self.root.join("transcript.json").to_string_lossy(),
            )
            .replace("{image_part}", self.cfg.provider.image_part_phrase());
        self.prompt = rendered;
        let _ = write_bytes_atomic(&p, self.prompt.as_bytes());
    }

    pub fn sync_from_disk(&mut self) -> bool {
        let t_path = self.root.join("transcript.json");
        let Ok(raw) = fs::read(&t_path) else {
            return false;
        };
        let sha = sha256_hex(&raw);
        if sha == self.transcript_sha {
            return false;
        }
        if let Ok(items) = parse_transcript_bytes(&raw) {
            self.items = items;
            self.transcript_sha = sha;
            self.saved_len = self.items.len();
            self.saved_bytes = raw.len();
            return true;
        }
        false
    }

    pub fn save_transcript(&mut self, good: bool) {
        let _ = self.write_transcript(good);
    }

    fn write_transcript(&mut self, good: bool) -> Result<(), AgentError> {
        let path = self.root.join("transcript.json");
        let raw = write_transcript_atomic(&path, &self.items)?;
        self.transcript_sha = sha256_hex(&raw);
        self.meta.transcript_sha = self.transcript_sha.clone();
        self.saved_len = self.items.len();
        self.saved_bytes = raw.len();
        if good {
            let _ = fs::create_dir_all(&self.state_dir);
            write_bytes_atomic(&self.state_dir.join("transcript.last_good.json"), &raw)?;
        }
        Ok(())
    }

    pub fn save_meta(&mut self) {
        let _ = self.write_meta();
    }

    fn write_meta(&mut self) -> Result<(), AgentError> {
        self.meta.elapsed_s = (unix_now_secs() - self.meta.t0).max(0.0);
        write_json_atomic(&self.root.join("meta.json"), &self.meta)?;
        Ok(())
    }

    pub fn load_transcript_if_edited(&mut self, when: &str) {
        let t_path = self.root.join("transcript.json");
        let Ok(raw) = fs::read(&t_path) else {
            return;
        };
        let disk_sha = sha256_hex(&raw);
        if disk_sha == self.transcript_sha {
            return;
        }
        if let Ok(new_items) = parse_transcript_bytes(&raw) {
            let before_len = self.items.len();
            let after_len = new_items.len();
            let tokens_before = if self.meta.last_context_tokens > 0 {
                Some(self.meta.last_context_tokens)
            } else {
                None
            };
            let (tokens_after_est, _, _) = tokens_before
                .map(|t0| estimate_tokens_after_edit(t0, &self.items, &new_items))
                .unwrap_or((None, 0, 0));
            let viewed = detect_viewed_images(&self.items, &new_items);
            self.items = new_items;
            self.transcript_sha = disk_sha;
            self.meta.transcript_sha = self.transcript_sha.clone();
            self.meta.transcript_edits += 1;
            self.saved_len = after_len;
            self.saved_bytes = raw.len();
            if let Ok(obs) = self.observer_slot.lock() {
                obs.on_event(AgentEvent::TranscriptEdited {
                    when: when.to_string(),
                    items_before: before_len,
                    items_after: after_len,
                    tokens_before,
                    tokens_after_est,
                    viewed_images: viewed,
                });
            }
        }
    }

    pub fn repair_tool_pairs(&mut self) -> usize {
        let repaired = self.provider().pair_calls(&mut self.items, NO_RESULT_MARKER);
        if repaired > 0 {
            self.save_transcript(true);
            self.save_meta();
        }
        repaired
    }

    /// Recover any unfinished legacy `.state/tool-batch.json` checkpoint cleanly and idempotently.
    fn recover_tool_batch(&mut self) -> Result<(), AgentError> {
        let cp_path = self.state_dir.join(TOOL_CHECKPOINT);
        let raw = match fs::read(&cp_path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e.into()),
        };

        let cp: LegacyToolBatchCheckpoint = match serde_json::from_slice(&raw) {
            Ok(parsed) => parsed,
            Err(_) => {
                let _ = fs::remove_file(&cp_path);
                let mut j = Map::new();
                j.insert("reason".into(), json!("invalid_json"));
                self.journal("tool_batch_quarantined", j);
                return Ok(());
            }
        };

        if cp.provider != self.cfg.provider {
            let _ = fs::remove_file(&cp_path);
            let mut j = Map::new();
            j.insert("reason".into(), json!("provider_mismatch"));
            self.journal("tool_batch_quarantined", j);
            return Ok(());
        }

        let mut used_backup = false;
        if !self.root.join("transcript.json").exists() {
            let backup = self.state_dir.join("transcript.last_good.json");
            if let Ok(b_raw) = fs::read(&backup) {
                if let Ok(b_items) = parse_transcript_bytes(&b_raw) {
                    self.items = b_items;
                    self.transcript_sha = sha256_hex(&b_raw);
                    self.meta.transcript_sha = self.transcript_sha.clone();
                    used_backup = true;
                }
            }
        }

        let mut recovered_tail = cp.items.clone();
        let completed_idx = cp.completed.min(cp.calls.len());
        let provider = self.provider();
        for (idx, call_id) in cp.calls.iter().enumerate().skip(completed_idx) {
            let msg = if cp.in_flight && idx == completed_idx {
                TOOL_MAY_HAVE_RUN
            } else {
                TOOL_NOT_STARTED
            };
            recovered_tail.push(provider.tool_result(call_id, msg));
        }

        let matches_base = !cp.base_sha.is_empty() && self.transcript_sha == cp.base_sha;
        let already_present = !matches_base
            && !recovered_tail.is_empty()
            && tail_present_at_suffix(&self.items, &recovered_tail, 4);
        if !already_present {
            self.items.extend(recovered_tail);
            if cp.turn > self.meta.turn {
                self.meta.turn = cp.turn;
            }
        }
        self.write_transcript(true)?;
        self.write_meta()?;
        let _ = fs::remove_file(&cp_path);

        let mut j = Map::new();
        j.insert("turn".into(), json!(cp.turn));
        j.insert("used_backup".into(), json!(used_backup));
        self.journal("tool_batch_recovered", j);
        Ok(())
    }

    fn clear_tool_batch(&self) -> Result<(), AgentError> {
        let cp = self.state_dir.join(TOOL_CHECKPOINT);
        if cp.exists() {
            let _ = fs::remove_file(cp);
        }
        Ok(())
    }

    /// Hot-switch model/provider mid-session (converts wire history automatically when switching provider).
    pub fn switch_model(&mut self, new_cfg: FreehandConfig) {
        let old_provider = self.cfg.provider;
        let new_provider = new_cfg.provider;
        if old_provider != new_provider {
            self.items = convert_transcript(&self.items, old_provider, new_provider);
            self.prompt = DEFAULT_SYSTEM_PROMPT
                .replace(
                    "{transcript_path}",
                    &self.root.join("transcript.json").to_string_lossy(),
                )
                .replace("{image_part}", new_provider.image_part_phrase());
            let _ = write_bytes_atomic(&self.root.join("prompt.md"), self.prompt.as_bytes());
        }
        self.cfg = new_cfg;
        self.save_config();
        self.session.switch_model(self.cfg.provider, self.cfg.model.clone());
        self.sync_config_to_kernel();
        let _ = self.session.replace_wire_history(self.items.clone());
        self.save_transcript(true);
        self.save_meta();
    }

    /// Canonical one-line resource meter appended after every turn.
    pub fn status_line(&self) -> String {
        let m = &self.meta;
        let cost = if m.cost_known {
            format!(" | ${:.2}", m.cost_usd)
        } else {
            String::new()
        };
        let window = match self.cfg.context_window {
            Some(w) if w > 0 => format!(" / {}", format_commas(w)),
            _ => String::new(),
        };
        let high_hint = match self.cfg.context_window {
            Some(w) if w > 0 && m.last_context_tokens.saturating_mul(100) >= w.saturating_mul(80) => {
                " | context >=80%; consider trimming stale outputs in transcript.json"
            }
            _ => "",
        };
        let mins = (unix_now_secs() - m.t0).max(0.0) / 60.0;
        format!(
            "[harness] turn {} | context {}{} tokens | total in {} (cached {}) out {}{} | {:.1} min elapsed{}",
            m.turn,
            format_commas(m.last_context_tokens),
            window,
            format_commas(m.input_tokens),
            format_commas(m.cached_tokens),
            format_commas(m.output_tokens),
            cost,
            mins,
            high_hint
        )
    }

    fn sync_config_to_kernel(&mut self) {
        let mut effective = self.cfg.clone();
        if !self.extra_env.is_empty() {
            let policy = effective
                .shell_environment_policy
                .get_or_insert_with(ShellEnvPolicy::default);
            for (k, v) in &self.extra_env {
                policy.set.insert(k.clone(), v.clone());
            }
        }
        if !self.extra_path_dirs.is_empty() {
            let joined = self
                .extra_path_dirs
                .iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join("\n");
            effective
                .metadata
                .insert(PREPEND_PATH_DIRS_META_KEY.to_string(), joined);
        }
        *self.session.config_mut() = effective;
        self.session.set_base_system_prompt(self.prompt.clone());
    }

    async fn ensure_kernel_ready(&mut self) -> Result<(), AgentError> {
        self.sync_config_to_kernel();
        let needs_reapply = !self.preset_applied
            || self.applied_batch_read_files != self.cfg.batch_read_files
            || self.applied_hooks != self.cfg.hooks;
        if needs_reapply {
            let registry = HarnessRegistry::with_builtins();
            registry
                .apply_to_session(&mut self.session, "freehand")
                .await
                .map_err(AgentError::Other)?;
            // Preserve custom prompt.md if the user edited it on disk.
            if !self.prompt.is_empty() {
                self.session.set_base_system_prompt(self.prompt.clone());
            }
            self.preset_applied = true;
            self.applied_batch_read_files = self.cfg.batch_read_files;
            self.applied_hooks = self.cfg.hooks.clone();
        }
        Ok(())
    }

    fn pull_state_from_kernel(&mut self, base_turn: u64, rounds_delta: u64) {
        self.items = self.session.tree().active_wire_items(self.cfg.provider);
        let km = self.session.meta();
        self.meta.turn = if rounds_delta > 0 {
            base_turn.saturating_add(rounds_delta)
        } else {
            km.turn.max(base_turn)
        };
        self.meta.input_tokens = km.input_tokens;
        self.meta.cached_tokens = km.cached_tokens;
        self.meta.cache_write_tokens = km.cache_write_tokens;
        self.meta.output_tokens = km.output_tokens;
        self.meta.reasoning_tokens = km.reasoning_tokens;
        self.meta.last_context_tokens = km.last_context_tokens;
        self.meta.cost_usd = km.cost_usd;
        self.meta.cost_known = km.cost_known;
        self.meta.bash_calls = km.bash_calls;
        self.meta.tool_calls = km.tool_calls;
        self.meta.transcript_edits = km.transcript_edits;
        self.meta.compaction_usage = km.compaction_usage.clone();
        self.meta.throttle_waits = km.throttle_waits;
        self.meta.throttle_wait_s = km.throttle_wait_s;
    }

    fn push_meta_to_kernel(&mut self) {
        let km = self.session.meta_mut();
        km.turn = self.meta.turn;
        km.input_tokens = self.meta.input_tokens;
        km.cached_tokens = self.meta.cached_tokens;
        km.cache_write_tokens = self.meta.cache_write_tokens;
        km.output_tokens = self.meta.output_tokens;
        km.reasoning_tokens = self.meta.reasoning_tokens;
        km.last_context_tokens = self.meta.last_context_tokens;
        km.cost_usd = self.meta.cost_usd;
        km.cost_known = self.meta.cost_known;
        km.bash_calls = self.meta.bash_calls;
        km.tool_calls = self.meta.tool_calls;
        km.transcript_edits = self.meta.transcript_edits;
        km.compaction_usage = self.meta.compaction_usage.clone();
    }

    fn map_outcome(outcome: KernelTurnOutcome, interactive: bool) -> TurnOutcome {
        match outcome {
            KernelTurnOutcome::Completed(s) => {
                if interactive {
                    TurnOutcome::Replied(s)
                } else {
                    TurnOutcome::Done(s)
                }
            }
            KernelTurnOutcome::Cancelled => TurnOutcome::Cancelled,
            KernelTurnOutcome::Aborted(s) => TurnOutcome::StoppedRefusal(s),
            KernelTurnOutcome::StoppedMaxTurns(s) => TurnOutcome::StoppedMaxTurns(s),
            KernelTurnOutcome::StoppedMaxCost(s) => TurnOutcome::StoppedMaxCost(s),
            KernelTurnOutcome::ContextFull(s) => TurnOutcome::ContextFull(s),
            KernelTurnOutcome::Error(s) => TurnOutcome::Error(s),
        }
    }

    async fn fire_session_start_hooks(&self) {
        let mut payload = Map::new();
        payload.insert("session".into(), json!(self.meta.session_id));
        let _ = run_hooks(
            &self.cfg.hooks,
            HookEvent::OnSessionStart,
            payload,
            Some(&self.cfg.workdir),
            false,
        )
        .await;
    }

    fn log_line(&self, line: &str) {
        let _ = fs::create_dir_all(&self.log_dir);
        let ts = chrono::Local::now().format("%Y-%m-%d %H:%M:%S");
        if let Ok(mut f) = OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.log_dir.join("harness.log"))
        {
            let _ = writeln!(f, "[{ts}] {line}");
        }
        if let Ok(obs) = self.observer_slot.lock() {
            obs.on_event(AgentEvent::Log(line.to_string()));
        }
    }

    fn journal(&self, kind: &str, mut fields: Map<String, Value>) {
        let _ = fs::create_dir_all(&self.log_dir);
        fields.insert("ts".to_string(), json!(unix_now_secs()));
        fields.insert("kind".to_string(), json!(kind));
        if let Ok(line) = serde_json::to_string(&Value::Object(fields)) {
            if let Ok(mut f) = OpenOptions::new()
                .create(true)
                .append(true)
                .open(self.log_dir.join("journal.jsonl"))
            {
                let _ = writeln!(f, "{line}");
            }
        }
    }

    /// Headless run reading `<session>/task.md` until completion or stop condition.
    pub async fn run_headless(&mut self) -> Result<TurnOutcome, AgentError> {
        let _lock = self.acquire_session_lock()?;
        let resumed = self.start_locked()?;
        self.fire_session_start_hooks().await;
        self.ensure_kernel_ready().await?;

        let prompt_text = if !resumed || self.items.is_empty() {
            let tf = self.root.join("task.md");
            let task = fs::read_to_string(&tf).unwrap_or_else(|_| "No task given.".to_string());
            let preamble = self.environment_preamble(None);
            self.log_line(&format!(
                "start: model={} provider={} api={}",
                self.cfg.model, self.cfg.provider, self.cfg.api_base
            ));
            format!("{preamble}\n\n{task}")
        } else {
            self.log_line(&format!(
                "resumed at turn {} ({} items)",
                self.meta.turn,
                self.items.len()
            ));
            "Continue the task from where you left off.".to_string()
        };

        self.session
            .replace_wire_history(self.items.clone())
            .map_err(|e| AgentError::Other(e.to_string()))?;
        self.push_meta_to_kernel();

        let base_turn = self.meta.turn;
        let rounds_before = self.model_rounds.load(Ordering::SeqCst);
        let raw_outcome = self.session.submit_turn(&prompt_text, Vec::new()).await;
        let rounds_delta = self.model_rounds.load(Ordering::SeqCst).saturating_sub(rounds_before);
        let outcome = Self::map_outcome(raw_outcome, false);
        self.pull_state_from_kernel(base_turn, rounds_delta);

        if matches!(outcome, TurnOutcome::Cancelled) {
            let mut j = Map::new();
            j.insert("reason".into(), json!("user_cancelled"));
            self.journal("interrupt", j);
            self.meta.status = "idle".to_string();
        } else {
            self.meta.status = outcome.status_str().to_string();
            self.meta.finish_summary = Some(outcome.summary_text().to_string());
        }
        let _ = self.clear_tool_batch();
        self.write_transcript(true)?;
        self.write_meta()?;
        Ok(outcome)
    }

    /// Interactive submit: append user message + optional images and run one full agent turn
    /// via `flint_kernel::KernelSession` + `FreehandPreset`.
    pub async fn submit(
        &mut self,
        text: &str,
        images: Vec<Value>,
        mcp_note: Option<&str>,
    ) -> Result<TurnOutcome, AgentError> {
        let _lock = self.acquire_session_lock()?;
        self.sync_from_disk();
        self.recover_tool_batch()?;
        self.load_transcript_if_edited("between turns");

        let is_first_user_turn = self.items.is_empty();
        if is_first_user_turn {
            self.fire_session_start_hooks().await;
        }
        let user_text = if is_first_user_turn {
            let preamble = self.environment_preamble(mcp_note);
            format!("{preamble}\n\n{text}")
        } else {
            text.to_string()
        };

        let mut j = Map::new();
        j.insert("text".to_string(), json!(text));
        j.insert("images".to_string(), json!(images.len()));
        self.journal("user", j);

        self.ensure_kernel_ready().await?;
        self.session
            .replace_wire_history(self.items.clone())
            .map_err(|e| AgentError::Other(e.to_string()))?;
        self.push_meta_to_kernel();

        self.meta.status = "running".to_string();
        self.write_meta()?;

        let base_turn = self.meta.turn;
        let rounds_before = self.model_rounds.load(Ordering::SeqCst);
        let raw_outcome = self.session.submit_turn(&user_text, images).await;
        let rounds_delta = self.model_rounds.load(Ordering::SeqCst).saturating_sub(rounds_before);
        let outcome = Self::map_outcome(raw_outcome, true);
        self.pull_state_from_kernel(base_turn, rounds_delta);

        match &outcome {
            TurnOutcome::Cancelled => {
                let mut j = Map::new();
                j.insert("reason".into(), json!("user_cancelled"));
                self.journal("interrupt", j);
                let _ = self.clear_tool_batch();
                self.meta.status = "idle".to_string();
                self.meta.finish_summary = None;
            }
            TurnOutcome::Replied(_) | TurnOutcome::Done(_) => {
                let _ = self.clear_tool_batch();
                self.meta.status = "idle".to_string();
                self.meta.finish_summary = None;
            }
            other => {
                let _ = self.clear_tool_batch();
                self.meta.status = other.status_str().to_string();
                self.meta.finish_summary = Some(other.summary_text().to_string());
                let mut j = Map::new();
                j.insert("status".to_string(), json!(other.status_str()));
                j.insert("summary".to_string(), json!(other.summary_text()));
                self.journal("turn_end", j);
            }
        }

        self.write_transcript(true)?;
        self.write_meta()?;

        let mut hook_payload = Map::new();
        hook_payload.insert("session".to_string(), json!(self.meta.session_id));
        hook_payload.insert("status".to_string(), json!(outcome.status_str()));
        hook_payload.insert("turn".to_string(), json!(self.meta.turn));
        let _ = run_hooks(
            &self.cfg.hooks,
            HookEvent::PostTurn,
            hook_payload,
            Some(&self.cfg.workdir),
            false,
        )
        .await;

        Ok(outcome)
    }

    /// Manually invoke rolling context compaction (used by `/compact`) via `KernelSession`.
    pub async fn compact_now(&mut self) -> Result<String, AgentError> {
        let _lock = self.acquire_session_lock()?;
        self.recover_tool_batch()?;
        self.ensure_kernel_ready().await?;
        self.session
            .replace_wire_history(self.items.clone())
            .map_err(|e| AgentError::Other(e.to_string()))?;
        self.push_meta_to_kernel();

        let base_turn = self.meta.turn;
        let (summary, compacted) = self
            .session
            .compact_now(None, "manual")
            .await
            .map_err(|e| AgentError::Other(e.to_string()))?;
        self.pull_state_from_kernel(base_turn, 0);
        if compacted {
            self.write_transcript(true)?;
            self.write_meta()?;
            Ok(summary)
        } else {
            Ok("Compaction skipped (not enough history to compact or compaction did not shrink context).".to_string())
        }
    }
}

fn parse_transcript_bytes(raw: &[u8]) -> Result<Vec<Value>, String> {
    let doc: Value = serde_json::from_slice(raw).map_err(|e| e.to_string())?;
    let items = doc
        .get("items")
        .and_then(Value::as_array)
        .ok_or_else(|| "transcript.json missing top-level `items` array".to_string())?;
    Ok(items.clone())
}

fn tail_present_at_suffix(items: &[Value], tail: &[Value], max_trailing: usize) -> bool {
    if tail.is_empty() || items.len() < tail.len() {
        return false;
    }
    let max_drop = max_trailing.min(items.len() - tail.len());
    for drop in 0..=max_drop {
        let end = items.len() - drop;
        let start = end - tail.len();
        if items[start..end] == *tail {
            return true;
        }
    }
    false
}

/// Format an integer with thousands separators (e.g. `12000` -> `"12,000"`).
pub fn format_commas(n: u64) -> String {
    let s = n.to_string();
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len() + s.len() / 3);
    for (i, &b) in bytes.iter().enumerate() {
        if i > 0 && (bytes.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(b as char);
    }
    out
}
