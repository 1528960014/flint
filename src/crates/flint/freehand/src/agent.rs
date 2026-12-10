//! Core `FreehandAgent` ReAct execution engine.
//!
//! Faithfully implements Microsoft FreeHand's minimal high-autonomy architecture in native Rust:
//! - Immutable minimal system prompt (`prompt.md`) + maximal prompt caching
//! - Native wire-format `transcript.json` with SHA-256 edit detection (pre-call & mid-turn)
//!   and automatic `transcript.last_good.json` rollback on API rejection
//! - Single universal `bash` tool with Windows Git Bash priority, `win32job` / `killpg`
//!   process-tree kill, output archival, middle truncation, lifecycle hooks, and pluggable
//!   Desktop Smart Approval (`BashApprovalGate`)
//! - Every-turn resource meter, out-of-band lossless `CallTrace`, multi-layer retries,
//!   cross-provider live model switching, opt-in rolling compaction, live cancellation, and
//!   mid-turn steering.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use fs2::FileExt;
use futures_util::future::join_all;
use rand::Rng;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

use crate::calltrace::{trace_dir_for_session, CallTrace};
use crate::compaction::{
    build_summary_prompt, effective_threshold, estimate_context_tokens, estimate_tokens,
    is_context_overflow, make_usage_checkpoint, prepare_compaction, resolve_settings,
    SUMMARY_PREFIX, SUMMARY_SUFFIX, SUMMARY_SYSTEM,
};
use crate::config::{
    bash_tool_specs, unix_now_secs, BashPermissionPolicy, FreehandConfig, ProviderKind, SessionMeta,
    DEFAULT_SYSTEM_PROMPT,
};
use crate::hooks::{run_hooks, HookEvent};
use crate::pricing::{compute_cost_usd, TurnUsage};
use crate::progress::{ProgressReminder, PROGRESS_PROMPT_ADDENDUM};
use crate::providers::{
    error_detail, is_image_input_error, is_non_retryable_code, is_unpaired_tool_error, ModelError,
    ModelHttpPool, NormalizedResponse, Provider, ProviderError, ResponseStatus, SendContext,
    StreamEvent,
};
use crate::read_files;
use crate::shell::{
    classify_command_safety, detect_shell, filter_env, run_shell_command, CommandSafety,
    ResolvedShell, ShellRunRequest,
};
use crate::transcript::{
    convert_transcript, detect_viewed_images, estimate_tokens_after_edit, sha256_hex,
    write_bytes_atomic, write_json_atomic, write_transcript_atomic, ViewedImageInfo,
    NO_RESULT_MARKER,
};

const RETRY_DELAY_S: f64 = 0.2;
const CONNECTION_RETRY_DELAY_S: f64 = 5.0;
const LOCAL_REFUSED_TRIES: u32 = 3;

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
#[derive(Clone, Default)]
pub struct AgentControlHandle {
    inbox: Arc<Mutex<Vec<(String, Vec<Value>)>>>,
    cancel: Arc<Mutex<CancellationToken>>,
}

impl AgentControlHandle {
    pub fn new() -> Self {
        Self {
            inbox: Arc::new(Mutex::new(Vec::new())),
            cancel: Arc::new(Mutex::new(CancellationToken::new())),
        }
    }

    /// Queue a mid-turn steering message (delivered before the next model call).
    pub fn queue_message(&self, text: String, images: Vec<Value>) {
        if let Ok(mut q) = self.inbox.lock() {
            q.push((text, images));
        }
    }

    /// Immediately cancel the active model call or running shell command.
    pub fn cancel(&self) {
        if let Ok(tok) = self.cancel.lock() {
            tok.cancel();
        }
    }

    /// Reset cancellation token at the start of a new interactive turn.
    pub fn reset_cancel(&self) -> CancellationToken {
        let fresh = CancellationToken::new();
        if let Ok(mut tok) = self.cancel.lock() {
            *tok = fresh.clone();
        }
        fresh
    }

    pub fn current_token(&self) -> CancellationToken {
        self.cancel
            .lock()
            .map(|t| t.clone())
            .unwrap_or_default()
    }

    fn take_pending(&self) -> Vec<(String, Vec<Value>)> {
        self.inbox
            .lock()
            .map(|mut q| std::mem::take(&mut *q))
            .unwrap_or_default()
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

/// Save only this turn's tail, not another copy of the entire transcript.
#[derive(Serialize, Deserialize)]
struct ToolBatchCheckpoint {
    provider: ProviderKind,
    turn: u64,
    base_sha: String,
    calls: Vec<String>,
    /// Completed results are a prefix in execution order.
    completed: usize,
    /// Recorded before execution; a crash can leave the side effects ambiguous.
    in_flight: bool,
    items: Vec<Value>,
}

const CACHE_BREAK_MIN_PREV_TOKENS: u64 = 2_048;
const CACHE_BREAK_MIN_DROP_TOKENS: u64 = 2_000;
const CACHE_TTL_ASSUMED_SECS: f64 = 300.0;

#[derive(Debug, Default)]
struct CacheBreakTracker {
    prev_cached_tokens: u64,
    prev_prompt_sha: String,
    prev_tools_sha: String,
    prev_model: String,
    prev_provider: Option<ProviderKind>,
    prev_call_unix_s: Option<f64>,
    expected_reset: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct CacheBreakReport {
    prev_cached_tokens: u64,
    curr_cached_tokens: u64,
    drop_tokens: u64,
    reason: String,
    elapsed_since_prev_s: Option<u64>,
}

impl CacheBreakTracker {
    fn mark_expected_reset(&mut self) {
        self.expected_reset = true;
    }

    fn observe(
        &mut self,
        prompt_sha: String,
        tools_sha: String,
        model: &str,
        provider: ProviderKind,
        input_tokens: u64,
        cached_tokens: u64,
        now_unix_s: f64,
    ) -> Option<CacheBreakReport> {
        let mut report = None;
        let elapsed_s = self
            .prev_call_unix_s
            .map(|prev| (now_unix_s - prev).max(0.0));

        if !self.expected_reset
            && self.prev_cached_tokens >= CACHE_BREAK_MIN_PREV_TOKENS
            && input_tokens >= self.prev_cached_tokens
            && cached_tokens < self.prev_cached_tokens / 2
        {
            let drop_tokens = self.prev_cached_tokens.saturating_sub(cached_tokens);
            if drop_tokens >= CACHE_BREAK_MIN_DROP_TOKENS {
                let reason = if !self.prev_prompt_sha.is_empty() && self.prev_prompt_sha != prompt_sha {
                    "system_prompt_changed"
                } else if !self.prev_tools_sha.is_empty() && self.prev_tools_sha != tools_sha {
                    "tools_schema_changed"
                } else if !self.prev_model.is_empty()
                    && (self.prev_model != model || self.prev_provider != Some(provider))
                {
                    "model_or_provider_changed"
                } else if elapsed_s.is_some_and(|s| s >= CACHE_TTL_ASSUMED_SECS) {
                    "cache_ttl_expired"
                } else {
                    "unexpected_prefix_invalidation"
                };
                report = Some(CacheBreakReport {
                    prev_cached_tokens: self.prev_cached_tokens,
                    curr_cached_tokens: cached_tokens,
                    drop_tokens,
                    reason: reason.to_string(),
                    elapsed_since_prev_s: elapsed_s.map(|s| s.round() as u64),
                });
            }
        }

        self.prev_cached_tokens = cached_tokens;
        self.prev_prompt_sha = prompt_sha;
        self.prev_tools_sha = tools_sha;
        self.prev_model = model.to_string();
        self.prev_provider = Some(provider);
        self.prev_call_unix_s = Some(now_unix_s);
        self.expected_reset = false;
        report
    }
}

/// The Rust-native Flint-Freehand agent runtime.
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
    edited_pending: bool,
    context_est: Option<u64>,
    notes: Vec<String>,
    request_ends: Vec<usize>,
    no_stream_options: bool,
    unsupported_reasoning_fields: HashSet<String>,
    cache_tracker: CacheBreakTracker,
    shell: ResolvedShell,
    user_name: String,
    extra_path_dirs: Vec<PathBuf>,
    extra_env: HashMap<String, String>,
    trace: CallTrace,
    model_http: ModelHttpPool,
    control: AgentControlHandle,
    observer: Arc<dyn AgentObserver>,
    approval_gate: Arc<dyn BashApprovalGate>,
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
        let trace = CallTrace::open(trace_dir_for_session(&root))?;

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
            edited_pending: false,
            context_est: None,
            notes: Vec::new(),
            request_ends: Vec::new(),
            no_stream_options: false,
            unsupported_reasoning_fields: HashSet::new(),
            cache_tracker: CacheBreakTracker::default(),
            shell,
            user_name,
            extra_path_dirs: Vec::new(),
            extra_env: HashMap::new(),
            trace,
            model_http: ModelHttpPool::default(),
            control: AgentControlHandle::new(),
            observer: Arc::new(NoopObserver),
            approval_gate: Arc::new(AutoApproveGate),
        };
        agent.start()?;
        Ok(agent)
    }

    pub fn control_handle(&self) -> AgentControlHandle {
        self.control.clone()
    }

    pub fn set_observer(&mut self, observer: Arc<dyn AgentObserver>) {
        self.observer = observer;
    }

    pub fn set_approval_gate(&mut self, gate: Arc<dyn BashApprovalGate>) {
        self.approval_gate = gate;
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

    fn load_or_init_config(&mut self) {
        let p = self.root.join("config.json");
        if p.exists() {
            if let Ok(raw) = fs::read_to_string(&p) {
                match serde_json::from_str::<FreehandConfig>(&raw) {
                    Ok(mut loaded) => {
                        // Only inherit transient credentials and proxy settings for the same binding.
                        // Reloading config.json after a model switch must never leak the prior model's secrets.
                        if loaded.provider == self.cfg.provider
                            && loaded.model == self.cfg.model
                            && loaded.api_base == self.cfg.api_base
                            && loaded.request_url == self.cfg.request_url
                            && loaded.metadata.get("acp_catalog_model_id")
                                == self.cfg.metadata.get("acp_catalog_model_id")
                        {
                            if loaded.api_key.is_none() {
                                loaded.api_key.clone_from(&self.cfg.api_key);
                            }
                            if loaded.custom_headers.is_empty() && !self.cfg.custom_headers.is_empty()
                            {
                                loaded.custom_headers.clone_from(&self.cfg.custom_headers);
                            }
                            loaded.catalog_request.clone_from(&self.cfg.catalog_request);
                            if loaded.proxy_url.is_none() {
                                loaded.proxy_url.clone_from(&self.cfg.proxy_url);
                            }
                            if loaded.proxy_username.is_none() {
                                loaded.proxy_username.clone_from(&self.cfg.proxy_username);
                            }
                            if loaded.proxy_password.is_none() {
                                loaded.proxy_password.clone_from(&self.cfg.proxy_password);
                            }
                        }
                        self.cfg = loaded;
                    }
                    Err(err) => {
                        self.notes.push(format!(
                            "[harness] config.json is not valid JSON ({err}); the previous settings stay in effect."
                        ));
                    }
                }
            }
        } else if let Ok(val) = serde_json::to_value(&self.cfg) {
            let _ = write_json_atomic(&p, &val);
        }
    }

    /// Persist updated config (never serializing `api_key`) and refresh derived prompt/shell.
    pub fn save_config(&mut self) {
        if let Ok(val) = serde_json::to_value(&self.cfg) {
            let _ = write_json_atomic(&self.root.join("config.json"), &val);
        }
        self.shell = detect_shell(self.cfg.shell_executable.as_deref());
        self.load_or_init_prompt();
    }

    pub fn load_or_init_prompt(&mut self) {
        let p = self.root.join("prompt.md");
        let raw = if p.exists() {
            fs::read_to_string(&p).unwrap_or_else(|_| DEFAULT_SYSTEM_PROMPT.to_string())
        } else {
            let _ = fs::write(&p, DEFAULT_SYSTEM_PROMPT);
            DEFAULT_SYSTEM_PROMPT.to_string()
        };
        let transcript_path = self.root.join("transcript.json");
        let mut rendered = raw
            .replace("{transcript_path}", &transcript_path.to_string_lossy())
            .replace("{image_part}", self.cfg.provider.image_part_phrase());
        if self.cfg.progress_updates {
            rendered.push_str(PROGRESS_PROMPT_ADDENDUM);
        }
        self.prompt = rendered;
    }

    fn load_state(&mut self) -> bool {
        let meta_path = self.state_dir.join("meta.json");
        let Ok(raw_meta) = fs::read_to_string(&meta_path) else {
            return false;
        };
        let Ok(meta) = serde_json::from_str::<SessionMeta>(&raw_meta) else {
            return false;
        };
        self.meta = meta;
        self.edited_pending = self.meta.transcript_edit_pending;

        if let Ok((parsed, sha, bytes, used_backup)) = self.load_transcript_or_backup() {
            self.items = parsed;
            if used_backup {
                self.transcript_sha.clear();
            } else {
                self.transcript_sha = sha;
                self.saved_bytes = bytes;
            }
            self.saved_len = self.items.len();
        }
        true
    }

    fn load_transcript_or_backup(
        &self,
    ) -> Result<(Vec<Value>, String, usize, bool), String> {
        let primary_err = match fs::read(self.root.join("transcript.json")) {
            Ok(raw) => match parse_transcript_bytes(&raw) {
                Ok(items) => return Ok((items, sha256_hex(&raw), raw.len(), false)),
                Err(err) => err,
            },
            Err(err) => err.to_string(),
        };
        let backup_raw = fs::read(self.state_dir.join("transcript.last_good.json"))
            .map_err(|_| primary_err.clone())?;
        let items = parse_transcript_bytes(&backup_raw).map_err(|_| primary_err)?;
        Ok((items, sha256_hex(&backup_raw), backup_raw.len(), true))
    }

    pub fn sync_from_disk(&mut self) -> bool {
        let Ok(raw_meta) = fs::read_to_string(self.state_dir.join("meta.json")) else {
            return false;
        };
        let Ok(disk_meta) = serde_json::from_str::<SessionMeta>(&raw_meta) else {
            return false;
        };
        if disk_meta.transcript_sha.is_empty() || disk_meta.transcript_sha == self.transcript_sha {
            return false;
        }
        let Ok(raw) = fs::read(self.root.join("transcript.json")) else {
            return false;
        };
        if sha256_hex(&raw) != disk_meta.transcript_sha {
            return false;
        }
        self.load_state();
        self.context_est = None;
        true
    }

    pub fn save_transcript(&mut self, good: bool) {
        let _ = self.write_transcript(good);
    }

    fn write_transcript(&mut self, good: bool) -> std::io::Result<()> {
        self.meta.transcript_edit_pending = self.edited_pending;
        let raw = write_transcript_atomic(&self.root.join("transcript.json"), &self.items)?;
        self.saved_bytes = raw.len();
        self.transcript_sha = sha256_hex(&raw);
        self.saved_len = self.items.len();
        self.meta.transcript_sha = self.transcript_sha.clone();
        if good && !self.edited_pending {
            // Save exactly the accepted bytes; an editor may already have changed the live file.
            let _ = write_bytes_atomic(&self.state_dir.join("transcript.last_good.json"), &raw);
        }
        Ok(())
    }

    pub fn save_meta(&mut self) {
        let _ = self.write_meta();
    }

    fn write_meta(&mut self) -> std::io::Result<()> {
        self.meta.elapsed_s = ((unix_now_secs() - self.meta.t0) * 10.0).round() / 10.0;
        write_json_atomic(&self.state_dir.join("meta.json"), &serde_json::to_value(&self.meta)?)?;
        Ok(())
    }

    fn write_tool_batch(&self, batch: &ToolBatchCheckpoint) -> std::io::Result<()> {
        write_json_atomic(&self.state_dir.join(TOOL_CHECKPOINT), &serde_json::to_value(batch)?)?;
        Ok(())
    }

    fn clear_tool_batch(&self) -> std::io::Result<()> {
        match fs::remove_file(self.state_dir.join(TOOL_CHECKPOINT)) {
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            result => result,
        }
    }

    fn quarantine_tool_batch(&mut self, reason: &str, mut fields: Map<String, Value>) {
        let src = self.state_dir.join(TOOL_CHECKPOINT);
        let stamp_ms = (unix_now_secs() * 1000.0) as u64;
        let dst = self
            .state_dir
            .join(format!("tool-batch.quarantined-{stamp_ms}.json"));
        let moved = fs::rename(&src, &dst).is_ok();
        if !moved {
            let _ = self.clear_tool_batch();
        }
        fields.insert("reason".to_string(), json!(reason));
        if moved {
            fields.insert(
                "quarantined_path".to_string(),
                json!(dst.to_string_lossy()),
            );
        }
        self.journal("tool_batch_quarantined", fields);
        self.notes.push(format!(
            "[harness] an incompatible or damaged tool recovery checkpoint was quarantined ({reason}); inspect the workspace before deciding whether to re-run interrupted tools."
        ));
    }

    fn recover_tool_batch(&mut self) -> Result<(), AgentError> {
        let raw = match fs::read(self.state_dir.join(TOOL_CHECKPOINT)) {
            Ok(raw) => raw,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(err.into()),
        };
        let batch: ToolBatchCheckpoint = match serde_json::from_slice(&raw) {
            Ok(batch) => batch,
            Err(err) => {
                let mut f = Map::new();
                f.insert("error".to_string(), json!(err.to_string()));
                self.quarantine_tool_batch("invalid_json", f);
                return Ok(());
            }
        };
        if batch.provider != self.cfg.provider {
            let mut f = Map::new();
            f.insert(
                "checkpoint_provider".to_string(),
                json!(batch.provider.as_str()),
            );
            f.insert(
                "session_provider".to_string(),
                json!(self.cfg.provider.as_str()),
            );
            self.quarantine_tool_batch("provider_mismatch", f);
            return Ok(());
        }
        if batch.items.is_empty()
            || batch.calls.is_empty()
            || batch.completed > batch.calls.len()
            || (batch.in_flight && batch.completed == batch.calls.len())
        {
            self.quarantine_tool_batch("invalid_checkpoint_state", Map::new());
            return Ok(());
        }
        // Use the on-disk transcript (falling back to transcript.last_good.json if missing or
        // unreadable), not an in-memory tail left by a canceled turn.
        let (mut items, base_disk_sha, used_backup) = match self.load_transcript_or_backup() {
            Ok((items, sha, _bytes, used_backup)) => (items, sha, used_backup),
            Err(err) => {
                let mut f = Map::new();
                f.insert("error".to_string(), json!(err));
                self.quarantine_tool_batch("unreadable_transcript", f);
                return Ok(());
            }
        };
        let provider = self.provider();
        let mut tail = batch.items;
        for (index, id) in batch.calls.iter().enumerate().skip(batch.completed) {
            let text = if index == batch.completed && batch.in_flight {
                TOOL_MAY_HAVE_RUN
            } else {
                TOOL_NOT_STARTED
            };
            tail.push(provider.tool_result(id, text));
        }
        // If the process died between publishing the transcript and removing the checkpoint,
        // the batch tail is already at the end of the updated transcript (optionally followed
        // by at most two end-of-turn notes/status_line items when finalized normally).
        let max_trailing = if batch.completed == batch.calls.len() && !batch.in_flight {
            2
        } else {
            0
        };
        let already_applied =
            base_disk_sha != batch.base_sha && tail_present_at_suffix(&items, &tail, max_trailing);
        if !already_applied {
            if !used_backup {
                self.edited_pending |= batch.base_sha != base_disk_sha;
            }
            items.extend(tail);
        }
        self.items = items;
        self.meta.turn = self.meta.turn.max(batch.turn);
        self.write_transcript(true)?;
        self.write_meta()?;
        self.clear_tool_batch()?;
        self.journal("tool_batch_recovered", Map::from_iter([
            ("completed".into(), json!(batch.completed)),
            ("in_flight".into(), json!(batch.in_flight)),
            ("total".into(), json!(batch.calls.len())),
            ("used_backup".into(), json!(used_backup)),
        ]));
        Ok(())
    }

    fn log_line(&self, msg: &str) {
        let ts = chrono::Local::now().format("%H:%M:%S");
        let line = format!("{ts} {msg}");
        if let Ok(mut f) = OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.log_dir.join("harness.log"))
        {
            let _ = writeln!(f, "{line}");
        }
        self.observer.on_event(AgentEvent::Log(msg.to_string()));
    }

    fn journal(&self, kind: &str, mut fields: Map<String, Value>) {
        fields.insert(
            "ts".to_string(),
            json!((unix_now_secs() * 1000.0).round() / 1000.0),
        );
        fields.insert("turn".to_string(), json!(self.meta.turn));
        fields.insert("kind".to_string(), json!(kind));
        if let Ok(mut f) = OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.log_dir.join("journal.jsonl"))
        {
            if let Ok(line) = serde_json::to_string(&Value::Object(fields)) {
                let _ = writeln!(f, "{line}");
            }
        }
    }

    fn append_note(&mut self, text: &str) {
        let model = self.cfg.model.clone();
        self.provider().append_note(&mut self.items, &model, text);
    }

    fn flush_notes(&mut self) {
        if !self.notes.is_empty() {
            let joined = std::mem::take(&mut self.notes).join("\n");
            self.append_note(&joined);
        }
    }

    /// Detect and adopt any external / model edit to `transcript.json`.
    pub fn load_transcript_if_edited(&mut self, when: &str) {
        let p = self.root.join("transcript.json");
        let Ok(raw) = fs::read(&p) else {
            return;
        };
        let disk_sha = sha256_hex(&raw);
        if disk_sha == self.transcript_sha {
            return;
        }
        let tail = if self.saved_len <= self.items.len() {
            self.items[self.saved_len..].to_vec()
        } else {
            Vec::new()
        };
        let parsed = match parse_transcript_bytes(&raw) {
            Ok(v) => v,
            Err(err) => {
                self.notes.push(format!(
                    "[harness] transcript.json was edited but could not be loaded ({err}); the previous transcript is used."
                ));
                self.transcript_sha = disk_sha;
                return;
            }
        };

        let before_len = self.saved_len.min(self.items.len());
        let old = self.items[..before_len].to_vec();
        self.trace.record_edit(self.meta.turn, when, &old, &parsed);

        let after_len = parsed.len();
        let mut combined = parsed.clone();
        combined.extend(tail.clone());
        self.items = combined;
        self.saved_len = after_len;
        self.transcript_sha = disk_sha;
        self.edited_pending = true;
        self.cache_tracker.mark_expected_reset();
        self.meta.transcript_edits += 1;

        let kept_note = if !tail.is_empty() {
            format!(
                "; the {} items of the current turn were appended after them",
                tail.len()
            )
        } else {
            String::new()
        };
        self.notes.push(format!(
            "[harness] loaded your edited transcript.json ({before_len} -> {after_len} items{kept_note})."
        ));

        let t0 = self.context_est.unwrap_or(self.meta.last_context_tokens);
        let (t1, i0, i1) = estimate_tokens_after_edit(t0, &old, &parsed);
        self.context_est = t1;
        let viewed = if when != "between turns" {
            detect_viewed_images(&old, &parsed)
        } else {
            None
        };

        let mut j = Map::new();
        j.insert("when".to_string(), json!(when));
        j.insert("items_before".to_string(), json!(before_len));
        j.insert("items_after".to_string(), json!(after_len));
        j.insert("tail".to_string(), json!(tail.len()));
        j.insert("bytes_before".to_string(), json!(self.saved_bytes));
        j.insert("bytes_after".to_string(), json!(raw.len()));
        j.insert("tokens_before".to_string(), json!((t0 > 0).then_some(t0)));
        j.insert("tokens_after_est".to_string(), json!(t1));
        j.insert("images_before".to_string(), json!(i0));
        j.insert("images_after".to_string(), json!(i1));
        j.insert("viewed".to_string(), json!(viewed));
        self.journal("transcript_edit", j);

        self.observer.on_event(AgentEvent::TranscriptEdited {
            when: when.to_string(),
            items_before: before_len,
            items_after: after_len,
            tokens_before: (t0 > 0).then_some(t0),
            tokens_after_est: t1,
            viewed_images: viewed,
        });
        if let Some(est) = t1 {
            self.observer.on_event(AgentEvent::UsageUpdated {
                context_tokens: est,
                context_window: self.cfg.context_window,
                total_cost_usd: self.meta.cost_usd,
                cost_known: self.meta.cost_known,
            });
        }
    }

    pub fn repair_tool_pairs(&mut self) -> usize {
        let added = self.provider().pair_calls(&mut self.items, NO_RESULT_MARKER);
        if added > 0 {
            self.notes.push(format!(
                "[harness] {added} tool call(s) had no result because the agent process stopped before they returned; each got an error result. Inspect the workspace before deciding whether to run them again."
            ));
            let mut j = Map::new();
            j.insert("added".to_string(), json!(added));
            self.journal("tool_result_repair", j);
            self.save_transcript(true);
            self.save_meta();
        }
        added
    }

    /// Live cross-provider model switch between turns.
    pub fn switch_model(&mut self, new_cfg: FreehandConfig) {
        self.load_transcript_if_edited("between turns");
        let old_provider = self.cfg.provider;
        let old_model = self.cfg.model.clone();
        let new_provider = new_cfg.provider;
        let new_model = new_cfg.model.clone();
        let before_items = self.items.len();

        if old_provider != new_provider && !self.items.is_empty() {
            self.items = convert_transcript(&self.items, old_provider, new_provider);
        }
        self.cfg = new_cfg;
        self.request_ends.clear();
        self.no_stream_options = false;
        self.unsupported_reasoning_fields.clear();
        self.cache_tracker.mark_expected_reset();
        self.edited_pending = false;
        self.save_config();

        if before_items > 0 && (old_provider != new_provider || old_model != new_model) {
            let mut note = format!(
                "[harness] the person switched the model from {old_model} to {new_model}."
            );
            if old_provider != new_provider {
                note.push_str(&format!(
                    " {} was converted to the {} API format; earlier reasoning could not be carried over.",
                    self.root.join("transcript.json").display(),
                    new_provider.display_name()
                ));
            }
            self.notes.push(note);
            let mut j = Map::new();
            j.insert("model".to_string(), json!(new_model));
            j.insert("before".to_string(), json!(old_provider.as_str()));
            j.insert("after".to_string(), json!(new_provider.as_str()));
            j.insert("items_before".to_string(), json!(before_items));
            j.insert("items_after".to_string(), json!(self.items.len()));
            self.journal("api_switch", j);
            self.save_transcript(true);
            self.save_meta();
        }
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

    /// Headless run reading `<session>/task.md` until completion or stop condition.
    pub async fn run_headless(&mut self) -> Result<TurnOutcome, AgentError> {
        let _lock = self.acquire_session_lock()?;
        let cancel = self.control.reset_cancel();
        let resumed = self.start_locked()?;
        self.fire_session_start_hooks().await;

        if !resumed || self.items.is_empty() {
            let tf = self.root.join("task.md");
            let task = fs::read_to_string(&tf).unwrap_or_else(|_| "No task given.".to_string());
            let preamble = self.environment_preamble(None);
            let full_first = format!("{preamble}\n\n{task}");
            let msg = self
                .provider()
                .user_message(&[json!({ "type": "input_text", "text": full_first })]);
            self.items = vec![msg];
            self.write_transcript(true)?;
            self.write_meta()?;
            self.log_line(&format!(
                "start: model={} provider={} api={}",
                self.cfg.model, self.cfg.provider, self.cfg.api_base
            ));
        } else {
            self.log_line(&format!(
                "resumed at turn {} ({} items)",
                self.meta.turn,
                self.items.len()
            ));
        }

        let outcome = self.run_turn_loop(false, cancel).await;
        match &outcome {
            TurnOutcome::Cancelled => {
                let open = self.provider().open_calls(&self.items);
                for cid in open {
                    let res = self
                        .provider()
                        .tool_result(&cid, "[interrupted by the user before this finished]");
                    self.items.push(res);
                }
                if self.finish_headless(&outcome) {
                    let _ = self.clear_tool_batch();
                }
            }
            _ => {
                if let Err(err) = self.recover_tool_batch() {
                    self.log_line(&format!(
                        "tool batch recovery on headless finish failed: {err}"
                    ));
                }
                self.finish_headless(&outcome);
            }
        }
        Ok(outcome)
    }

    /// Interactive submit: append user message + optional images and run one full agent turn.
    pub async fn submit(
        &mut self,
        text: &str,
        images: Vec<Value>,
        mcp_note: Option<&str>,
    ) -> Result<TurnOutcome, AgentError> {
        let _lock = self.acquire_session_lock()?;
        let cancel = self.control.reset_cancel();
        self.sync_from_disk();
        self.recover_tool_batch()?;
        self.load_transcript_if_edited("between turns");
        self.flush_notes();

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

        let mut parts = vec![json!({ "type": "input_text", "text": user_text })];
        let image_count = images.len();
        parts.extend(images);
        let msg = self.provider().user_message(&parts);
        self.items.push(msg);

        let mut j = Map::new();
        j.insert("text".to_string(), json!(text));
        j.insert("images".to_string(), json!(image_count));
        self.journal("user", j);

        self.meta.status = "running".to_string();
        self.write_transcript(true)?;
        self.write_meta()?;

        let outcome = self.run_turn_loop(true, cancel).await;
        match &outcome {
            TurnOutcome::Cancelled => {
                if self.handle_interrupted() {
                    let _ = self.clear_tool_batch();
                }
            }
            TurnOutcome::Replied(_) | TurnOutcome::Done(_) => {
                let _ = self.clear_tool_batch();
                self.meta.status = "idle".to_string();
                self.meta.finish_summary = None;
                self.save_meta();
            }
            other => {
                if let Err(err) = self.recover_tool_batch() {
                    self.log_line(&format!("tool batch recovery after turn error failed: {err}"));
                }
                self.meta.status = other.status_str().to_string();
                self.meta.finish_summary = Some(other.summary_text().to_string());
                let mut j = Map::new();
                j.insert("status".to_string(), json!(other.status_str()));
                j.insert("summary".to_string(), json!(other.summary_text()));
                self.journal("turn_end", j);
                self.save_meta();
            }
        }

        // Fire observational post_turn hooks.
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

    /// Manually invoke rolling context compaction (used by `/compact`).
    pub async fn compact_now(&mut self) -> Result<String, AgentError> {
        let _lock = self.acquire_session_lock()?;
        let cancel = self.control.reset_cancel();
        self.recover_tool_batch()?;
        let before = estimate_context_tokens(
            &self.cfg,
            &self.prompt,
            &self.tools(),
            &self.items,
            self.meta.compaction_usage.as_ref(),
        );
        let ok = self.compact_context_inner(true, true, &cancel).await;
        if ok {
            let after = self.context_est.unwrap_or(0);
            let saved = before.saturating_sub(after);
            Ok(format!(
                "Compaction complete. Tokens: {before} -> {after} (saved {saved})."
            ))
        } else {
            Ok("Compaction skipped (not enough history to compact or compaction did not shrink context).".to_string())
        }
    }

    async fn fire_session_start_hooks(&self) {
        let mut payload = Map::new();
        payload.insert("session".to_string(), json!(self.meta.session_id));
        payload.insert(
            "cwd".to_string(),
            json!(self.cfg.workdir.to_string_lossy()),
        );
        let _ = run_hooks(
            &self.cfg.hooks,
            HookEvent::OnSessionStart,
            payload,
            Some(&self.cfg.workdir),
            false,
        )
        .await;
    }

    fn handle_interrupted(&mut self) -> bool {
        let open = self.provider().open_calls(&self.items);
        for cid in open {
            let res = self
                .provider()
                .tool_result(&cid, "[interrupted by the user before this finished]");
            self.items.push(res);
        }
        self.notes
            .push("[harness] the user interrupted your previous turn.".to_string());
        self.journal("interrupt", Map::new());
        self.meta.status = "idle".to_string();
        let saved = self.write_transcript(true).is_ok();
        self.save_meta();
        saved
    }

    fn finish_headless(&mut self, outcome: &TurnOutcome) -> bool {
        self.meta.status = outcome.status_str().to_string();
        self.meta.finish_summary = Some(outcome.summary_text().to_string());
        let _ = fs::write(
            self.log_dir.join("result.md"),
            format!("# {}\n\n{}\n", outcome.status_str(), outcome.summary_text()),
        );
        let mut j = Map::new();
        j.insert("status".to_string(), json!(outcome.status_str()));
        let short_sum: String = outcome.summary_text().chars().take(2000).collect();
        j.insert("summary".to_string(), json!(short_sum));
        self.journal("finish", j);
        let saved = self.write_transcript(true).is_ok();
        self.save_meta();
        let cost = if self.meta.cost_known {
            format!("${:.2}", self.meta.cost_usd)
        } else {
            "cost unknown".to_string()
        };
        self.log_line(&format!(
            "finished: {} after {} turns, {cost}",
            outcome.status_str(),
            self.meta.turn
        ));
        saved
    }

    async fn run_turn_loop(&mut self, interactive: bool, cancel: CancellationToken) -> TurnOutcome {
        let start_turn = self.meta.turn;
        let mut empty_replies = 0u32;
        let mut progress = self.cfg.progress_updates.then(ProgressReminder::new);
        let mut overflow_compacted = false;

        loop {
            if let Some(max_turns) = self.cfg.max_turns {
                if self.meta.turn.saturating_sub(start_turn) >= max_turns {
                    return TurnOutcome::StoppedMaxTurns(format!("max_turns={max_turns} reached"));
                }
            }
            if let Some(max_cost) = self.cfg.max_cost_usd {
                if self.meta.cost_usd >= max_cost {
                    return TurnOutcome::StoppedMaxCost(format!(
                        "max_cost_usd={max_cost} reached"
                    ));
                }
            }
            if cancel.is_cancelled() {
                return TurnOutcome::Cancelled;
            }

            self.load_transcript_if_edited("before the call");
            self.flush_notes();

            // Deliver any mid-turn steering messages queued in the inbox.
            for (text, images) in self.control.take_pending() {
                let mut parts = vec![json!({ "type": "input_text", "text": text })];
                let img_n = images.len();
                parts.extend(images);
                let msg = self.provider().user_message(&parts);
                self.items.push(msg);
                let mut j = Map::new();
                j.insert("text".to_string(), json!(text));
                j.insert("queued".to_string(), json!(true));
                j.insert("images".to_string(), json!(img_n));
                self.journal("user", j);
                self.observer
                    .on_event(AgentEvent::SteeringDelivered { text });
            }

            self.meta.turn += 1;

            if !overflow_compacted && self.cfg.compaction.enabled {
                let _ = self.compact_context_inner(false, false, &cancel).await;
                if cancel.is_cancelled() {
                    return TurnOutcome::Cancelled;
                }
            }
            if let Some(max_cost) = self.cfg.max_cost_usd {
                if self.meta.cost_usd >= max_cost {
                    return TurnOutcome::StoppedMaxCost(format!(
                        "max_cost_usd={max_cost} reached"
                    ));
                }
            }

            if let Some(ref mut reminder) = progress {
                if let Some(note) = reminder.next_note() {
                    let count = reminder.sent;
                    self.append_note(note);
                    let mut j = Map::new();
                    j.insert("count".to_string(), json!(count));
                    self.journal("progress_reminder", j);
                    self.save_transcript(true);
                }
            }

            self.observer.on_event(AgentEvent::ModelCallStarted {
                turn: self.meta.turn,
            });

            let tools = self.tools();
            let compaction_cp = self.cfg.compaction.enabled.then(|| {
                make_usage_checkpoint(&self.cfg, &self.prompt, &tools, &self.items, 0)
            });

            let resp = match self
                .call_model_with_retries(
                    &self.cfg.clone(),
                    &self.prompt.clone(),
                    &self.items.clone(),
                    &tools,
                    false,
                    &cancel,
                )
                .await
            {
                Ok(r) => r,
                Err(CallOutcome::Cancelled) => return TurnOutcome::Cancelled,
                Err(CallOutcome::Failed(exc)) => {
                    // Reasoning effort validation errors cannot be repaired by rewriting transcript.
                    if exc.status == 400 && is_effort_validation_error(&exc.body) {
                        return TurnOutcome::Error(self.format_failure_text(&exc));
                    }
                    // Emergency overflow rescue: even when proactive compaction is disabled
                    // by default, compact once if the remote API rejects the request as too long.
                    if is_context_overflow(&exc) {
                        if !overflow_compacted
                            && self.compact_context_inner(true, true, &cancel).await
                        {
                            overflow_compacted = true;
                            continue;
                        }
                        return TurnOutcome::ContextFull(self.format_context_full());
                    }
                    // Rollback edited transcript on API rejection.
                    let last_good = self.state_dir.join("transcript.last_good.json");
                    if self.edited_pending && exc.rejects_transcript_edit() && last_good.is_file() {
                        if let Ok(raw_good) = fs::read(&last_good) {
                            if let Ok(good_items) = parse_transcript_bytes(&raw_good) {
                                self.items = good_items;
                                let reason = if matches!(exc.status, 400 | 422) {
                                    format!("HTTP {}", exc.status)
                                } else {
                                    "stream validation".to_string()
                                };
                                let short_err: String = exc.body.chars().take(1500).collect();
                                self.append_note(&format!(
                                    "[harness] the API rejected your edited transcript ({reason}); the last accepted transcript was restored. Error: {short_err}"
                                ));
                                let mut j = Map::new();
                                j.insert("error".to_string(), json!(short_err));
                                self.journal("transcript_revert", j);
                                self.edited_pending = false;
                                self.save_transcript(true);
                                self.save_meta();
                                continue;
                            }
                        }
                    }
                    // Repair unpaired tool calls.
                    if exc.status == 400
                        && is_unpaired_tool_error(&exc.body)
                        && self.repair_tool_pairs() > 0
                    {
                        continue;
                    }
                    // Strip invalid/rejected images.
                    if ((matches!(exc.status, 400 | 422) && is_image_word_error(&exc.body))
                        || (exc.status == 200 && is_image_input_error(&exc.body)))
                        && self.provider().strip_images(&mut self.items) > 0
                    {
                        let short_err: String = exc.body.chars().take(1000).collect();
                        if matches!(exc.status, 400 | 422) {
                            self.append_note(&format!(
                                "[harness] the API rejected an attached image (HTTP {}), so every image attached so far was removed from your transcript. Inspect such files with bash before viewing them. Error: {short_err}",
                                exc.status
                            ));
                        }
                        let mut j = Map::new();
                        j.insert("error".to_string(), json!(short_err));
                        self.journal("image_strip", j);
                        self.save_transcript(true);
                        self.save_meta();
                        continue;
                    }
                    // Strip stale reasoning items/signatures.
                    if exc.status == 400
                        && is_reasoning_error(&exc.body)
                        && self.provider().strip_reasoning(&mut self.items) > 0
                    {
                        let short_err: String = exc.body.chars().take(1000).collect();
                        self.append_note(&format!(
                            "[harness] the API rejected earlier reasoning items (HTTP 400), so they were removed from your transcript. Error: {short_err}"
                        ));
                        let mut j = Map::new();
                        j.insert("error".to_string(), json!(short_err));
                        self.journal("reasoning_strip", j);
                        self.save_transcript(true);
                        self.save_meta();
                        continue;
                    }
                    if is_context_overflow(&exc) {
                        return TurnOutcome::ContextFull(self.format_context_full());
                    }
                    return TurnOutcome::Error(self.format_failure_text(&exc));
                }
            };

            // The API accepted what we sent!
            self.edited_pending = false;
            self.account_usage(&resp, false);
            overflow_compacted = false;
            if let Some(mut cp) = compaction_cp {
                cp.tokens = self.meta.last_context_tokens;
                self.meta.compaction_usage = Some(cp);
            }

            if let Some(refusal_msg) = self.handle_refusal(&resp) {
                self.save_transcript(true);
                self.save_meta();
                return TurnOutcome::StoppedRefusal(refusal_msg);
            }

            let (new_items, calls, reply) = self
                .provider()
                .digest(&resp, self.cfg.keep_reasoning_items);

            // Retry silent empty replies up to 2 times without polluting the transcript.
            if calls.is_empty() && reply.trim().is_empty() && resp.status != ResponseStatus::Incomplete {
                empty_replies += 1;
                for item in new_items {
                    if item.get("role").and_then(Value::as_str) == Some("user") {
                        self.items.push(item);
                    }
                }
                self.save_transcript(true);
                self.save_meta();
                if empty_replies >= 3 {
                    return TurnOutcome::Error(
                        "the model returned no assistant text or tool calls in 3 consecutive responses; no final answer was received".to_string(),
                    );
                }
                self.log_line(&format!(
                    "model returned no assistant text or tool calls; retrying in {RETRY_DELAY_S}s ({empty_replies}/2)"
                ));
                self.observer.on_event(AgentEvent::Retry {
                    reason: "the model sent an empty reply".to_string(),
                    status: None,
                    wait_s: RETRY_DELAY_S,
                    attempt: empty_replies,
                    max_retries: Some(2),
                    layer: "empty".to_string(),
                });
                if sleep_cancelable(RETRY_DELAY_S, &cancel).await {
                    return TurnOutcome::Cancelled;
                }
                continue;
            }
            empty_replies = 0;

            if let Some(ref mut reminder) = progress {
                reminder.observe(&reply);
            }
            let mut batch = (!calls.is_empty()).then(|| ToolBatchCheckpoint {
                provider: self.cfg.provider,
                turn: self.meta.turn,
                base_sha: self.transcript_sha.clone(),
                calls: calls.iter().map(|call| call.call_id.clone()).collect(),
                completed: 0,
                in_flight: false,
                // Also preserve notes and steering since the latest transcript save.
                items: self.items[self.saved_len.min(self.items.len())..]
                    .iter()
                    .chain(&new_items)
                    .cloned()
                    .collect(),
            });
            self.items.extend(new_items);

            if resp.status == ResponseStatus::Incomplete {
                let details = resp
                    .incomplete_details
                    .as_ref()
                    .map(Value::to_string)
                    .unwrap_or_else(|| "null".to_string());
                self.notes.push(format!(
                    "[harness] the model response was cut off: {details}"
                ));
            }
            if !reply.is_empty() {
                let mut j = Map::new();
                j.insert("text".to_string(), json!(reply));
                self.journal("assistant", j);
            }
            if let Some(it) = &resp.input_transformations {
                let mut j = Map::new();
                j.insert("entries".to_string(), it.clone());
                self.journal("input_transformations", j);
            }

            if let Some(batch) = &batch {
                if let Err(err) = self.write_meta().and_then(|_| self.write_tool_batch(batch)) {
                    return TurnOutcome::Error(format!("Cannot save tool batch: {err}"));
                }
            }

            // Execute tool calls: consecutive strictly read-only calls run concurrently
            // (bounded by `max_concurrent_tools`) while mutating/unknown calls act as
            // exclusive serial barriers. Results are always committed in exact model order.
            if let Some(early) = self
                .execute_tool_calls(&calls, &mut batch, &cancel)
                .await
            {
                return early;
            }

            // Adopt mid-turn transcript edits performed through bash (keeping current turn's tail).
            self.load_transcript_if_edited("mid-turn");
            self.flush_notes();
            if self.cfg.status_line {
                let status_line = self.status_line();
                self.append_note(&status_line);
            }
            if batch.is_some() {
                if let Err(err) = self
                    .write_transcript(true)
                    .and_then(|_| self.write_meta())
                    .and_then(|_| self.clear_tool_batch())
                {
                    return TurnOutcome::Error(format!("Cannot finalize tool checkpoint: {err}"));
                }
            } else {
                self.save_transcript(true);
                self.save_meta();
            }

            let sl = self.status_line();
            let trimmed_sl = sl.strip_prefix("[harness] ").unwrap_or(&sl);
            self.log_line(&format!(
                "{trimmed_sl} | {} tool calls | {} items",
                calls.len(),
                self.items.len()
            ));

            if calls.is_empty() && resp.status != ResponseStatus::Incomplete {
                return if interactive {
                    TurnOutcome::Replied(reply)
                } else {
                    TurnOutcome::Done(reply)
                };
            }
        }
    }

    fn out_path(&self, k: usize) -> PathBuf {
        self.out_dir
            .join(format!("t{:03}_c{k}.txt", self.meta.turn))
    }

    fn build_shell_env(&self) -> HashMap<String, String> {
        let base_env: HashMap<String, String> = std::env::vars().collect();
        let mut env = filter_env(&base_env, self.cfg.shell_environment_policy.as_ref());
        env.insert(
            "FREEHAND_SESSION".to_string(),
            self.root.to_string_lossy().into_owned(),
        );
        for (ek, ev) in &self.extra_env {
            env.insert(ek.clone(), ev.clone());
        }
        if !self.extra_path_dirs.is_empty() {
            let path_key = env
                .keys()
                .find(|k| k.eq_ignore_ascii_case("PATH"))
                .cloned()
                .unwrap_or_else(|| "PATH".to_string());
            let mut dirs = self.extra_path_dirs.clone();
            if let Some(existing) = env.get(&path_key) {
                dirs.extend(std::env::split_paths(existing));
            }
            if let Ok(joined) = std::env::join_paths(dirs) {
                env.insert(path_key, joined.to_string_lossy().into_owned());
            }
        }
        env
    }

    fn prepare_tool_call(&self, idx: usize, call: &crate::providers::ExtractedToolCall) -> PreparedToolCall {
        let k = idx + 1;
        let parsed_args: Result<Value, String> = serde_json::from_str(&call.arguments)
            .map_err(|e| format!("{}: arguments are not valid JSON ({e})", call.name));
        let (args_obj, mut validation_err) = match parsed_args {
            Ok(val) => {
                let invalid = call
                    .invalid
                    .clone()
                    .or_else(|| validate_tool_args(&call.name, &val));
                (val, invalid)
            }
            Err(err_msg) => (json!({}), Some(err_msg)),
        };

        let read_paths = if call.name == read_files::NAME && validation_err.is_none() {
            if !self.cfg.batch_read_files {
                validation_err = Some("read_files: disabled in this session".into());
                None
            } else {
                match read_files::parse(&args_obj) {
                    Ok(paths) => Some(paths),
                    Err(err) => {
                        validation_err = Some(err.into());
                        None
                    }
                }
            }
        } else {
            None
        };

        let cmd_str = if let Some(paths) = &read_paths {
            format!("read_files {}", json!(paths))
        } else {
            args_obj
                .get("command")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string()
        };
        let desc_str = args_obj
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| {
                if cmd_str.is_empty() {
                    format!("Run {}", call.name)
                } else {
                    let short: String = cmd_str.chars().take(80).collect();
                    format!("Run `{short}`")
                }
            });
        let timeout_s = extract_timeout_arg(&args_obj);
        let effective_timeout_s = timeout_s.unwrap_or(self.cfg.bash_timeout_s.max(1));
        let out_path = if call.name == "bash" && validation_err.is_none() {
            Some(self.out_path(k))
        } else {
            None
        };
        let is_read_only_concurrent = self.cfg.parallel_tool_calls
            && validation_err.is_none()
            && (read_paths.is_some()
                || (call.name == "bash"
                    && (1..=86_400).contains(&effective_timeout_s)
                    && classify_command_safety(&cmd_str) == CommandSafety::SafeReadOnly));

        PreparedToolCall {
            k,
            call_id: call.call_id.clone(),
            name: call.name.clone(),
            args_json: args_obj.to_string(),
            cmd_str,
            desc_str,
            timeout_s,
            effective_timeout_s,
            out_path,
            read_paths,
            validation_err,
            is_read_only_concurrent,
        }
    }

    async fn execute_tool_calls(
        &mut self,
        calls: &[crate::providers::ExtractedToolCall],
        batch: &mut Option<ToolBatchCheckpoint>,
        cancel: &CancellationToken,
    ) -> Option<TurnOutcome> {
        if calls.is_empty() {
            return None;
        }
        let prepared: Vec<PreparedToolCall> = calls
            .iter()
            .enumerate()
            .map(|(idx, call)| self.prepare_tool_call(idx, call))
            .collect();

        let mut i = 0usize;
        while i < prepared.len() {
            if cancel.is_cancelled() {
                return Some(TurnOutcome::Cancelled);
            }
            if prepared[i].is_read_only_concurrent {
                let start = i;
                while i < prepared.len() && prepared[i].is_read_only_concurrent {
                    i += 1;
                }
                if i - start > 1 {
                    if let Some(early) = self
                        .execute_readonly_wave(&prepared[start..i], batch, cancel)
                        .await
                    {
                        return Some(early);
                    }
                    continue;
                }
                // Single read-only call: run via standard path with minimal overhead.
                if let Some(early) = self
                    .execute_single_tool_call(&prepared[start], batch, cancel)
                    .await
                {
                    return Some(early);
                }
            } else {
                if let Some(early) = self
                    .execute_single_tool_call(&prepared[i], batch, cancel)
                    .await
                {
                    return Some(early);
                }
                i += 1;
            }
        }
        None
    }

    async fn execute_single_tool_call(
        &mut self,
        prep: &PreparedToolCall,
        batch: &mut Option<ToolBatchCheckpoint>,
        cancel: &CancellationToken,
    ) -> Option<TurnOutcome> {
        if cancel.is_cancelled() {
            return Some(TurnOutcome::Cancelled);
        }
        self.meta.tool_calls += 1;
        let mut jc = Map::new();
        jc.insert("tool".to_string(), json!(prep.name));
        jc.insert("args".to_string(), json!(prep.args_json));
        self.journal("tool_call", jc);

        self.observer.on_event(AgentEvent::ToolStart {
            call_id: prep.call_id.clone(),
            name: prep.name.clone(),
            command: prep.cmd_str.clone(),
            description: prep.desc_str.clone(),
            timeout_s: prep.timeout_s,
            output_path: prep.out_path.clone(),
        });

        if let Some(batch) = batch.as_mut() {
            batch.in_flight = true;
            if let Err(err) = self.write_tool_batch(batch) {
                return Some(TurnOutcome::Error(format!(
                    "Cannot checkpoint before tool execution: {err}"
                )));
            }
        }

        let (result_text, exit_code, duration_s, blocked) = if let Some(err) =
            prep.validation_err.as_ref()
        {
            (err.clone(), None, 0.0, false)
        } else if let Some(paths) = prep.read_paths.as_ref() {
            let start = std::time::Instant::now();
            let decision = self
                .approval_gate
                .check_bash(
                    &prep.call_id,
                    &prep.cmd_str,
                    &prep.desc_str,
                    &self.cfg.workdir,
                    CommandSafety::SafeReadOnly,
                    self.cfg.permission_policy,
                )
                .await;
            if let ApprovalDecision::Deny(reason) = decision {
                (format!("read_files: rejected: {reason}"), None, 0.0, true)
            } else {
                let Some(result) =
                    read_files::run(self.cfg.workdir.clone(), paths.clone(), cancel).await
                else {
                    return Some(TurnOutcome::Cancelled);
                };
                let code = i32::from(
                    result.get("error").is_some()
                        || result["files"]
                            .as_array()
                            .is_some_and(|files| files.iter().all(|f| f.get("error").is_some())),
                );
                (
                    result.to_string(),
                    Some(code),
                    start.elapsed().as_secs_f64(),
                    false,
                )
            }
        } else if prep.name == "bash" {
            match self
                .execute_bash_tool(
                    &prep.call_id,
                    &prep.cmd_str,
                    &prep.desc_str,
                    prep.timeout_s,
                    prep.k,
                    cancel,
                )
                .await
            {
                BashExecOutcome::Finished {
                    output,
                    exit_code,
                    duration_s,
                    blocked,
                } => (output, exit_code, duration_s, blocked),
                BashExecOutcome::Cancelled => return Some(TurnOutcome::Cancelled),
            }
        } else {
            (format!("unknown tool {}", prep.name), None, 0.0, false)
        };

        let tool_item = self.provider().tool_result(&prep.call_id, &result_text);
        if let Some(batch) = batch.as_mut() {
            batch.items.push(tool_item.clone());
            batch.completed += 1;
            batch.in_flight = false;
            if let Err(err) = self.write_tool_batch(batch) {
                return Some(TurnOutcome::Error(format!(
                    "Cannot checkpoint tool result; inspect the workspace before retrying: {err}"
                )));
            }
        }
        self.items.push(tool_item);
        self.observer.on_event(AgentEvent::ToolEnd {
            call_id: prep.call_id.clone(),
            name: prep.name.clone(),
            command: prep.cmd_str.clone(),
            description: prep.desc_str.clone(),
            exit_code,
            duration_s,
            result: result_text,
            output_path: prep.out_path.clone(),
            blocked,
        });
        None
    }

    /// Execute a contiguous wave of strictly read-only tool calls concurrently,
    /// preserving ordered approval prompts, ordered transcript commits, and
    /// crash-recovery checkpoint integrity.
    async fn execute_readonly_wave(
        &mut self,
        wave: &[PreparedToolCall],
        batch: &mut Option<ToolBatchCheckpoint>,
        cancel: &CancellationToken,
    ) -> Option<TurnOutcome> {
        enum WaveTaskPlan {
            Denied(String),
            ReadFiles(Vec<String>),
            Bash {
                command: String,
                outfile: PathBuf,
                timeout_s: u64,
            },
        }

        enum WaveTaskOutcome {
            Blocked(String),
            ReadFiles {
                output: String,
                exit_code: i32,
                duration_s: f64,
            },
            BashSuccess(crate::shell::ShellRunResult),
            BashSpawnError(String),
            Cancelled,
        }

        // Phase 1: Journal, emit ToolStart, and run approval/pre_bash gates in deterministic order.
        let mut plans = Vec::with_capacity(wave.len());
        for prep in wave {
            if cancel.is_cancelled() {
                return Some(TurnOutcome::Cancelled);
            }
            self.meta.tool_calls += 1;
            let mut jc = Map::new();
            jc.insert("tool".to_string(), json!(prep.name));
            jc.insert("args".to_string(), json!(prep.args_json));
            self.journal("tool_call", jc);

            self.observer.on_event(AgentEvent::ToolStart {
                call_id: prep.call_id.clone(),
                name: prep.name.clone(),
                command: prep.cmd_str.clone(),
                description: prep.desc_str.clone(),
                timeout_s: prep.timeout_s,
                output_path: prep.out_path.clone(),
            });

            let decision = self
                .approval_gate
                .check_bash(
                    &prep.call_id,
                    &prep.cmd_str,
                    &prep.desc_str,
                    &self.cfg.workdir,
                    CommandSafety::SafeReadOnly,
                    self.cfg.permission_policy,
                )
                .await;
            if let ApprovalDecision::Deny(reason) = decision {
                let prefix = if prep.read_paths.is_some() {
                    "read_files: rejected"
                } else {
                    "bash: command rejected"
                };
                plans.push(WaveTaskPlan::Denied(format!("{prefix}: {reason}")));
                continue;
            }

            if let Some(paths) = prep.read_paths.as_ref() {
                plans.push(WaveTaskPlan::ReadFiles(paths.clone()));
            } else {
                let mut hook_payload = Map::new();
                hook_payload.insert("session".to_string(), json!(self.meta.session_id));
                hook_payload.insert(
                    "cwd".to_string(),
                    json!(self.cfg.workdir.to_string_lossy()),
                );
                hook_payload.insert("command".to_string(), json!(prep.cmd_str));
                if let Some(reason) = run_hooks(
                    &self.cfg.hooks,
                    HookEvent::PreBash,
                    hook_payload,
                    Some(&self.cfg.workdir),
                    true,
                )
                .await
                {
                    plans.push(WaveTaskPlan::Denied(format!(
                        "bash: blocked by hook: {reason}"
                    )));
                } else {
                    plans.push(WaveTaskPlan::Bash {
                        command: prep.cmd_str.clone(),
                        outfile: prep.out_path.clone().unwrap_or_else(|| self.out_path(prep.k)),
                        timeout_s: prep.effective_timeout_s,
                    });
                }
            }
        }

        if let Some(batch) = batch.as_mut() {
            batch.in_flight = true;
            if let Err(err) = self.write_tool_batch(batch) {
                return Some(TurnOutcome::Error(format!(
                    "Cannot checkpoint before concurrent tool wave: {err}"
                )));
            }
        }

        // Phase 2: Execute all approved read-only tasks concurrently with bounded parallelism.
        let concurrency = self.cfg.max_concurrent_tools.max(1);
        let semaphore = Arc::new(Semaphore::new(concurrency));
        let shared_env = self.build_shell_env();
        let workdir = self.cfg.workdir.clone();
        let max_output_chars = self.cfg.tool_output_max_chars;
        let shell = self.shell.clone();

        let futures = plans.into_iter().map(|plan| {
            let sem = semaphore.clone();
            let env = shared_env.clone();
            let workdir = workdir.clone();
            let shell = shell.clone();
            let cancel = cancel.clone();
            async move {
                match plan {
                    WaveTaskPlan::Denied(msg) => WaveTaskOutcome::Blocked(msg),
                    WaveTaskPlan::ReadFiles(paths) => {
                        let Ok(_permit) = sem.acquire_owned().await else {
                            return WaveTaskOutcome::Cancelled;
                        };
                        let start = std::time::Instant::now();
                        match read_files::run(workdir, paths, &cancel).await {
                            Some(result) => {
                                let code = i32::from(
                                    result.get("error").is_some()
                                        || result["files"].as_array().is_some_and(|files| {
                                            files.iter().all(|f| f.get("error").is_some())
                                        }),
                                );
                                WaveTaskOutcome::ReadFiles {
                                    output: result.to_string(),
                                    exit_code: code,
                                    duration_s: start.elapsed().as_secs_f64(),
                                }
                            }
                            None => WaveTaskOutcome::Cancelled,
                        }
                    }
                    WaveTaskPlan::Bash {
                        command,
                        outfile,
                        timeout_s,
                    } => {
                        let Ok(_permit) = sem.acquire_owned().await else {
                            return WaveTaskOutcome::Cancelled;
                        };
                        let req = ShellRunRequest {
                            command: &command,
                            workdir: &workdir,
                            outfile: &outfile,
                            timeout_s,
                            max_output_chars,
                            shell: &shell,
                            env,
                            cancel: cancel.clone(),
                        };
                        match run_shell_command(req).await {
                            Ok(res) if res.cancelled || cancel.is_cancelled() => {
                                WaveTaskOutcome::Cancelled
                            }
                            Ok(res) => WaveTaskOutcome::BashSuccess(res),
                            Err(err) => WaveTaskOutcome::BashSpawnError(format!(
                                "bash: failed to execute command ({err})"
                            )),
                        }
                    }
                }
            }
        });

        let outcomes = join_all(futures).await;
        if cancel.is_cancelled()
            || outcomes
                .iter()
                .any(|o| matches!(o, WaveTaskOutcome::Cancelled))
        {
            return Some(TurnOutcome::Cancelled);
        }

        // Phase 3: Commit results strictly in original model call order.
        for (prep, outcome) in wave.iter().zip(outcomes) {
            let (result_text, exit_code, duration_s, blocked) = match outcome {
                WaveTaskOutcome::Blocked(msg) => (msg, None, 0.0, true),
                WaveTaskOutcome::ReadFiles {
                    output,
                    exit_code,
                    duration_s,
                } => (output, Some(exit_code), duration_s, false),
                WaveTaskOutcome::BashSpawnError(msg) => {
                    let mut je = Map::new();
                    je.insert("tool".to_string(), json!("bash"));
                    je.insert("error".to_string(), json!(msg));
                    self.journal("tool_error", je);
                    (msg, None, 0.0, false)
                }
                WaveTaskOutcome::BashSuccess(res) => {
                    let mut post_payload = Map::new();
                    post_payload.insert("session".to_string(), json!(self.meta.session_id));
                    post_payload.insert(
                        "cwd".to_string(),
                        json!(self.cfg.workdir.to_string_lossy()),
                    );
                    post_payload.insert("command".to_string(), json!(prep.cmd_str));
                    post_payload.insert("exit_code".to_string(), json!(res.exit_code));
                    post_payload.insert(
                        "duration_s".to_string(),
                        json!((res.duration_s * 1000.0).round() / 1000.0),
                    );
                    let _ = run_hooks(
                        &self.cfg.hooks,
                        HookEvent::PostBash,
                        post_payload,
                        Some(&self.cfg.workdir),
                        false,
                    )
                    .await;

                    self.meta.bash_calls += 1;
                    let mut jr = Map::new();
                    jr.insert("tool".to_string(), json!("bash"));
                    jr.insert("exit_code".to_string(), json!(res.exit_code));
                    jr.insert("killed".to_string(), json!(res.killed_by_timeout));
                    jr.insert(
                        "duration_s".to_string(),
                        json!((res.duration_s * 10.0).round() / 10.0),
                    );
                    jr.insert("chars".to_string(), json!(res.total_chars));
                    jr.insert(
                        "output".to_string(),
                        json!(prep
                            .out_path
                            .as_ref()
                            .map(|p| p.to_string_lossy().into_owned())
                            .unwrap_or_default()),
                    );
                    jr.insert("concurrent_wave".to_string(), json!(true));
                    self.journal("tool_result", jr);
                    (res.formatted_output, Some(res.exit_code), res.duration_s, false)
                }
                WaveTaskOutcome::Cancelled => return Some(TurnOutcome::Cancelled),
            };

            let tool_item = self.provider().tool_result(&prep.call_id, &result_text);
            if let Some(batch) = batch.as_mut() {
                batch.items.push(tool_item.clone());
                batch.completed += 1;
            }
            self.items.push(tool_item);
            self.observer.on_event(AgentEvent::ToolEnd {
                call_id: prep.call_id.clone(),
                name: prep.name.clone(),
                command: prep.cmd_str.clone(),
                description: prep.desc_str.clone(),
                exit_code,
                duration_s,
                result: result_text,
                output_path: prep.out_path.clone(),
                blocked,
            });
        }

        if let Some(batch) = batch.as_mut() {
            batch.in_flight = false;
            if let Err(err) = self.write_tool_batch(batch) {
                return Some(TurnOutcome::Error(format!(
                    "Cannot checkpoint concurrent tool wave results; inspect the workspace before retrying: {err}"
                )));
            }
        }
        None
    }

    async fn execute_bash_tool(
        &mut self,
        call_id: &str,
        command: &str,
        description: &str,
        explicit_timeout_s: Option<u64>,
        k: usize,
        cancel: &CancellationToken,
    ) -> BashExecOutcome {
        let timeout_s = explicit_timeout_s.unwrap_or(self.cfg.bash_timeout_s.max(1));
        if !(1..=86_400).contains(&timeout_s) {
            return BashExecOutcome::Finished {
                output: format!(
                    "bash: timeout_s must be between 1 and 86400 seconds, got {timeout_s}; the command was not run"
                ),
                exit_code: None,
                duration_s: 0.0,
                blocked: true,
            };
        }

        // Check Desktop permission gate (Smart / AlwaysAsk / AutoApprove).
        let safety = classify_command_safety(command);
        let decision = self
            .approval_gate
            .check_bash(
                call_id,
                command,
                description,
                &self.cfg.workdir,
                safety,
                self.cfg.permission_policy,
            )
            .await;
        if let ApprovalDecision::Deny(reason) = decision {
            return BashExecOutcome::Finished {
                output: format!("bash: command rejected: {reason}"),
                exit_code: None,
                duration_s: 0.0,
                blocked: true,
            };
        }

        // Run user-configured blocking `pre_bash` hooks.
        let mut hook_payload = Map::new();
        hook_payload.insert("session".to_string(), json!(self.meta.session_id));
        hook_payload.insert("cwd".to_string(), json!(self.cfg.workdir.to_string_lossy()));
        hook_payload.insert("command".to_string(), json!(command));
        if let Some(reason) = run_hooks(
            &self.cfg.hooks,
            HookEvent::PreBash,
            hook_payload,
            Some(&self.cfg.workdir),
            true,
        )
        .await
        {
            return BashExecOutcome::Finished {
                output: format!("bash: blocked by hook: {reason}"),
                exit_code: None,
                duration_s: 0.0,
                blocked: true,
            };
        }

        let env = self.build_shell_env();

        let outfile = self.out_path(k);
        let run_req = ShellRunRequest {
            command,
            workdir: &self.cfg.workdir,
            outfile: &outfile,
            timeout_s,
            max_output_chars: self.cfg.tool_output_max_chars,
            shell: &self.shell,
            env,
            cancel: cancel.clone(),
        };

        let res = match run_shell_command(run_req).await {
            Ok(r) => r,
            Err(err) => {
                let msg = format!("bash: failed to execute command ({err})");
                let mut je = Map::new();
                je.insert("tool".to_string(), json!("bash"));
                je.insert("error".to_string(), json!(msg));
                self.journal("tool_error", je);
                return BashExecOutcome::Finished {
                    output: msg,
                    exit_code: None,
                    duration_s: 0.0,
                    blocked: false,
                };
            }
        };

        if res.cancelled || cancel.is_cancelled() {
            return BashExecOutcome::Cancelled;
        }

        // Fire observational `post_bash` hooks.
        let mut post_payload = Map::new();
        post_payload.insert("session".to_string(), json!(self.meta.session_id));
        post_payload.insert("cwd".to_string(), json!(self.cfg.workdir.to_string_lossy()));
        post_payload.insert("command".to_string(), json!(command));
        post_payload.insert("exit_code".to_string(), json!(res.exit_code));
        post_payload.insert(
            "duration_s".to_string(),
            json!((res.duration_s * 1000.0).round() / 1000.0),
        );
        let _ = run_hooks(
            &self.cfg.hooks,
            HookEvent::PostBash,
            post_payload,
            Some(&self.cfg.workdir),
            false,
        )
        .await;

        self.meta.bash_calls += 1;
        let mut jr = Map::new();
        jr.insert("tool".to_string(), json!("bash"));
        jr.insert("exit_code".to_string(), json!(res.exit_code));
        jr.insert("killed".to_string(), json!(res.killed_by_timeout));
        jr.insert(
            "duration_s".to_string(),
            json!((res.duration_s * 10.0).round() / 10.0),
        );
        jr.insert("chars".to_string(), json!(res.total_chars));
        jr.insert("output".to_string(), json!(outfile.to_string_lossy()));
        self.journal("tool_result", jr);

        BashExecOutcome::Finished {
            output: res.formatted_output,
            exit_code: Some(res.exit_code),
            duration_s: res.duration_s,
            blocked: false,
        }
    }

    async fn compact_context_inner(
        &mut self,
        force: bool,
        bypass_enabled_flag: bool,
        cancel: &CancellationToken,
    ) -> bool {
        let opts = resolve_settings(&self.cfg);
        if !opts.enabled && !bypass_enabled_flag {
            return false;
        }
        let tools = self.tools();
        let before = estimate_context_tokens(
            &self.cfg,
            &self.prompt,
            &tools,
            &self.items,
            self.meta.compaction_usage.as_ref(),
        );
        let limit = effective_threshold(&self.cfg, &opts);
        if !force && limit.is_none_or(|lim| before <= lim) {
            return false;
        }
        let Some(prepared) = prepare_compaction(&self.items, opts.keep_recent_tokens) else {
            return false;
        };
        if cancel.is_cancelled() {
            return false;
        }

        let original_items = self.items.clone();
        let original_sha = self.transcript_sha.clone();
        let prev_last_ctx = self.meta.last_context_tokens;
        let prev_est = self.context_est;
        let reason = if force { "overflow" } else { "threshold" };
        self.observer.on_event(AgentEvent::CompactionStart {
            tokens_before: before,
            reason: reason.to_string(),
        });

        let mut parts = Vec::new();
        let mut tasks: Vec<(Vec<Value>, String, bool)> =
            vec![(prepared.history.clone(), prepared.previous_summary.clone(), false)];
        if !prepared.split_prefix.is_empty() {
            tasks.push((prepared.split_prefix.clone(), String::new(), true));
        }

        for (messages, previous, split) in tasks {
            if messages.is_empty() && previous.is_empty() {
                continue;
            }
            let content = build_summary_prompt(&messages, self.cfg.provider, &previous, split);
            let req_items = vec![self
                .provider()
                .user_message(&[json!({ "type": "input_text", "text": content })])];
            let mut cap = self.cfg.max_output_tokens.unwrap_or(16_384) as i64;
            if let Some(window) = self.cfg.context_window {
                let used_est = estimate_tokens(&Value::Array(req_items.clone()))
                    + estimate_tokens(&json!(SUMMARY_SYSTEM))
                    + 1024;
                cap = cap.min((window as i64) - (used_est as i64));
            }
            if cap < 256 {
                self.emit_compaction_failed("not enough context space to generate a summary");
                return false;
            }

            // Skip heavy reasoning on compaction calls (confirmed Flint design decision).
            let mut sum_cfg = self.cfg.clone();
            sum_cfg.max_output_tokens = Some(cap as u32);
            sum_cfg.reasoning_effort = sum_cfg.catalog_request.is_none().then(|| "off".into());
            sum_cfg.reasoning_summary = None;
            sum_cfg.parallel_tool_calls = true;
            if let Some(ref mut extra) = sum_cfg.request_extra {
                for k in [
                    "tools",
                    "tool_choice",
                    "parallel_tool_calls",
                    "messages",
                    "input",
                    "system",
                    "instructions",
                    "max_tokens",
                    "max_completion_tokens",
                    "max_output_tokens",
                    "response_format",
                    "text",
                ] {
                    extra.remove(k);
                }
            }

            let resp = match self
                .call_model_with_retries(
                    &sum_cfg,
                    SUMMARY_SYSTEM,
                    &req_items,
                    &[],
                    true,
                    cancel,
                )
                .await
            {
                Ok(r) => r,
                Err(CallOutcome::Cancelled) => return false,
                Err(CallOutcome::Failed(exc)) => {
                    let msg = self.format_failure_text(&exc);
                    self.emit_compaction_failed(&msg);
                    return false;
                }
            };

            self.account_usage(&resp, true);
            self.meta.last_context_tokens = prev_last_ctx;
            self.context_est = prev_est;
            self.save_meta();

            let (_, calls, reply) = self.provider().digest(&resp, false);
            if resp.status != ResponseStatus::Completed
                || !calls.is_empty()
                || reply.trim().is_empty()
                || resp.refusal.is_some()
                || resp.stop_reason.as_deref() == Some("refusal")
            {
                self.emit_compaction_failed(
                    "the summary was empty, incomplete, refused, or contained tool calls",
                );
                return false;
            }
            let heading = if split {
                "## Current Task (Early Messages)\n"
            } else {
                ""
            };
            parts.push(format!("{heading}{}", reply.trim()));
        }

        let summary = parts.join("\n\n");
        let mut replacement = vec![self.provider().user_message(&[json!({
            "type": "input_text",
            "text": format!("{SUMMARY_PREFIX}{summary}{SUMMARY_SUFFIX}")
        })])];
        replacement.extend(prepared.kept);

        if summary.is_empty()
            || estimate_tokens(&Value::Array(replacement.clone()))
                >= estimate_tokens(&Value::Array(original_items.clone()))
        {
            self.emit_compaction_failed("the summary would not reduce the context");
            return false;
        }

        // Concurrent model edit wins over stale compaction summary.
        self.load_transcript_if_edited("before compaction commit");
        if self.transcript_sha != original_sha {
            self.emit_compaction_failed("the transcript changed while summarizing; kept the edit");
            return false;
        }

        let short_id = &uuid::Uuid::new_v4().simple().to_string()[..8];
        let archive = self
            .out_dir
            .join(format!("compaction-{:04}-{short_id}.json", self.meta.turn));
        let _ = write_transcript_atomic(&archive, &original_items);
        self.trace
            .record_edit(self.meta.turn, "compaction", &original_items, &replacement);
        self.items = replacement;
        self.request_ends.clear();
        self.cache_tracker.mark_expected_reset();
        self.meta.compaction_usage = None;
        let after_est = estimate_context_tokens(&self.cfg, &self.prompt, &tools, &self.items, None);
        self.context_est = Some(after_est);
        self.edited_pending = true;
        self.save_transcript(true);
        self.save_meta();

        let mut j = Map::new();
        j.insert("tokens_before".to_string(), json!(before));
        j.insert("estimated_tokens_after".to_string(), json!(after_est));
        j.insert("old_items".to_string(), json!(original_items.len()));
        j.insert("new_items".to_string(), json!(self.items.len()));
        j.insert("archive".to_string(), json!(archive.to_string_lossy()));
        j.insert("reason".to_string(), json!(reason));
        self.journal("compaction", j);

        self.observer.on_event(AgentEvent::CompactionComplete {
            tokens_before: before,
            tokens_after_est: after_est,
            old_items: original_items.len(),
            new_items: self.items.len(),
            archive,
        });
        self.observer.on_event(AgentEvent::UsageUpdated {
            context_tokens: after_est,
            context_window: self.cfg.context_window,
            total_cost_usd: self.meta.cost_usd,
            cost_known: self.meta.cost_known,
        });
        true
    }

    fn emit_compaction_failed(&self, error: &str) {
        let mut j = Map::new();
        j.insert("error".to_string(), json!(error));
        self.journal("compaction_failed", j);
        self.observer.on_event(AgentEvent::CompactionFailed {
            error: error.to_string(),
        });
    }

    fn handle_refusal(&mut self, resp: &NormalizedResponse) -> Option<String> {
        let mut details = resp.refusal.clone();
        if details.is_none() {
            if let Some(arr) = resp.output.as_array() {
                for item in arr {
                    if item.get("type").and_then(Value::as_str) == Some("message") {
                        if let Some(parts) = item.get("content").and_then(Value::as_array) {
                            if parts
                                .iter()
                                .any(|p| p.get("type").and_then(Value::as_str) == Some("refusal"))
                            {
                                details = Some(json!({ "type": "refusal" }));
                                break;
                            }
                        }
                    }
                }
            }
        }
        let details = details?;
        let category = details
            .get("category")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let discarded = resp.output.as_array().map(Vec::len).unwrap_or(1);
        let mut j = Map::new();
        j.insert("details".to_string(), details);
        j.insert("discarded_blocks".to_string(), json!(discarded));
        self.journal("refusal", j);
        self.log_line(&format!(
            "classifier refusal [{}] on {}: stopped",
            category.as_deref().unwrap_or("unknown"),
            self.cfg.model
        ));
        let cat_suffix = category
            .map(|c| format!(" ({c})"))
            .unwrap_or_default();
        Some(format!(
            "the model's safety classifier declined this turn{cat_suffix}; nothing from that response was kept or run"
        ))
    }

    fn account_usage(&mut self, resp: &NormalizedResponse, compacting: bool) {
        let u: &TurnUsage = &resp.usage;
        let cost_opt = compute_cost_usd(
            &self.cfg.model,
            self.cfg.pricing_per_token.as_ref(),
            u,
        );
        let cost = match cost_opt {
            Some(c) => c,
            None => {
                self.meta.cost_known = false;
                0.0
            }
        };
        self.meta.model_calls += 1;
        self.meta.input_tokens += u.input_tokens;
        self.meta.cached_tokens += u.cached_tokens;
        self.meta.cache_write_tokens += u.cache_write_tokens;
        self.meta.output_tokens += u.output_tokens;
        self.meta.reasoning_tokens += u.reasoning_tokens;
        self.meta.cost_usd = ((self.meta.cost_usd + cost) * 1_000_000.0).round() / 1_000_000.0;
        self.meta.last_context_tokens = u.input_tokens;
        self.context_est = None;
        self.meta.model_latency_s =
            ((self.meta.model_latency_s + resp.latency_s) * 10.0).round() / 10.0;

        let mut j = Map::new();
        j.insert("model".to_string(), json!(resp.model));
        j.insert("request_model".to_string(), json!(self.cfg.model));
        if compacting {
            j.insert("purpose".to_string(), json!("compaction"));
        }
        j.insert("status".to_string(), json!(resp.status.as_str()));
        j.insert("input_tokens".to_string(), json!(u.input_tokens));
        j.insert("cached_tokens".to_string(), json!(u.cached_tokens));
        j.insert("cache_write_tokens".to_string(), json!(u.cache_write_tokens));
        j.insert("output_tokens".to_string(), json!(u.output_tokens));
        j.insert("reasoning_tokens".to_string(), json!(u.reasoning_tokens));
        j.insert(
            "cost_usd".to_string(),
            json!(cost_opt.map(|c| (c * 1_000_000.0).round() / 1_000_000.0)),
        );
        j.insert(
            "latency_s".to_string(),
            json!((resp.latency_s * 10.0).round() / 10.0),
        );
        self.journal("model_call", j);

        if !compacting {
            let prompt_sha = sha256_hex(self.prompt.as_bytes());
            let tools_bytes = serde_json::to_vec(&self.tools()).unwrap_or_default();
            let tools_sha = sha256_hex(&tools_bytes);
            if let Some(report) = self.cache_tracker.observe(
                prompt_sha,
                tools_sha,
                &self.cfg.model,
                self.cfg.provider,
                u.input_tokens,
                u.cached_tokens,
                unix_now_secs(),
            ) {
                let mut cb = Map::new();
                cb.insert("prev_cached_tokens".to_string(), json!(report.prev_cached_tokens));
                cb.insert("curr_cached_tokens".to_string(), json!(report.curr_cached_tokens));
                cb.insert("drop_tokens".to_string(), json!(report.drop_tokens));
                cb.insert("reason".to_string(), json!(report.reason));
                cb.insert("elapsed_since_prev_s".to_string(), json!(report.elapsed_since_prev_s));
                self.journal("cache_break", cb);
                self.log_line(&format!(
                    "prompt cache break detected ({}): cached {} -> {} (-{} tokens)",
                    report.reason,
                    format_commas(report.prev_cached_tokens),
                    format_commas(report.curr_cached_tokens),
                    format_commas(report.drop_tokens),
                ));
                self.observer.on_event(AgentEvent::CacheBreak {
                    turn: self.meta.turn,
                    prev_cached_tokens: report.prev_cached_tokens,
                    curr_cached_tokens: report.curr_cached_tokens,
                    drop_tokens: report.drop_tokens,
                    reason: report.reason,
                });
            }

            self.observer.on_event(AgentEvent::UsageUpdated {
                context_tokens: self.meta.last_context_tokens,
                context_window: self.cfg.context_window,
                total_cost_usd: self.meta.cost_usd,
                cost_known: self.meta.cost_known,
            });
        }
    }

    async fn call_model_with_retries(
        &mut self,
        cfg: &FreehandConfig,
        prompt: &str,
        items: &[Value],
        tools: &[Value],
        compacting: bool,
        cancel: &CancellationToken,
    ) -> Result<NormalizedResponse, CallOutcome> {
        let req_limit = cfg.request_max_retries.min(100);
        let stream_limit = cfg.stream_max_retries.min(100);
        let mut stream_retries = 0u32;
        let mut connection_retries = 0u32;
        let mut waited_s = 0.0f64;

        loop {
            if cancel.is_cancelled() {
                return Err(CallOutcome::Cancelled);
            }

            // Inner request retry loop for 5xx and pre-header network failures.
            let attempt_res = {
                let mut req_attempt = 0u32;
                loop {
                    if cancel.is_cancelled() {
                        break Err(ProviderError::Cancelled);
                    }
                    let res = self
                        .send_once(cfg, prompt, items, tools, compacting, cancel)
                        .await;
                    match res {
                        Ok(ok) => break Ok(ok),
                        Err(ProviderError::HttpStatus {
                            status,
                            body,
                            retry_after_s,
                        }) => {
                            let me = ModelError::new(status, body.clone());
                            if status < 500
                                || is_non_retryable_code(me.code.as_deref())
                                || req_attempt >= req_limit
                            {
                                break Err(ProviderError::HttpStatus {
                                    status,
                                    body,
                                    retry_after_s,
                                });
                            }
                            let wait = retry_after_s.unwrap_or_else(|| retry_delay_s(req_attempt));
                            if !self
                                .do_backoff(
                                    cfg,
                                    &mut waited_s,
                                    wait,
                                    &format!("HTTP {status}"),
                                    req_attempt,
                                    Some(status),
                                    "request",
                                    Some(req_limit),
                                    cancel,
                                )
                                .await?
                            {
                                let mut err = ModelError::new(status, body);
                                err.retried_s = waited_s;
                                return Err(CallOutcome::Failed(err));
                            }
                            req_attempt += 1;
                        }
                        Err(ProviderError::Network {
                            message,
                            is_connection_failure,
                            is_localhost_refused,
                            is_ssl_cert,
                        }) => {
                            if is_ssl_cert {
                                return Err(CallOutcome::Failed(ModelError::new(0, message)));
                            }
                            if is_localhost_refused && req_attempt + 1 >= LOCAL_REFUSED_TRIES {
                                let mut err = ModelError::new(
                                    0,
                                    format!(
                                        "nothing is listening at {} (the connection was refused). Start the local server or check api_base.",
                                        cfg.api_base
                                    ),
                                );
                                err.retried_s = waited_s;
                                return Err(CallOutcome::Failed(err));
                            }
                            if req_attempt >= req_limit {
                                break Err(ProviderError::Network {
                                    message,
                                    is_connection_failure,
                                    is_localhost_refused,
                                    is_ssl_cert,
                                });
                            }
                            let wait = retry_delay_s(req_attempt);
                            let capped = if is_localhost_refused {
                                req_limit.min(2)
                            } else {
                                req_limit
                            };
                            if !self
                                .do_backoff(
                                    cfg,
                                    &mut waited_s,
                                    wait,
                                    &message,
                                    req_attempt,
                                    None,
                                    "request",
                                    Some(capped),
                                    cancel,
                                )
                                .await?
                            {
                                let mut err = ModelError::new(0, message);
                                err.retried_s = waited_s;
                                return Err(CallOutcome::Failed(err));
                            }
                            req_attempt += 1;
                        }
                        other_err => break other_err,
                    }
                }
            };

            match attempt_res {
                Ok(resp) => return Ok(resp),
                Err(ProviderError::Cancelled) => return Err(CallOutcome::Cancelled),
                Err(ProviderError::RequestEncoding(msg)) => {
                    let mut err = ModelError::new(0, format!("could not encode model request: {msg}"));
                    err.retried_s = waited_s;
                    return Err(CallOutcome::Failed(err));
                }
                Err(ProviderError::HttpStatus {
                    status,
                    body,
                    retry_after_s,
                }) => {
                    let mut err = ModelError::new(status, body);
                    err.retried_s = waited_s;
                    if is_non_retryable_code(err.code.as_deref()) {
                        return Err(CallOutcome::Failed(err));
                    }
                    let retryable = matches!(status, 408 | 409 | 429)
                        || (status >= 500 && retry_after_s.is_some());
                    if !retryable || stream_retries >= stream_limit {
                        return Err(CallOutcome::Failed(err));
                    }
                    let wait = retry_after_s.unwrap_or_else(|| retry_delay_s(stream_retries));
                    if !self
                        .do_backoff(
                            cfg,
                            &mut waited_s,
                            wait,
                            &format!("HTTP {status}"),
                            stream_retries,
                            Some(status),
                            "stream",
                            Some(stream_limit),
                            cancel,
                        )
                        .await?
                    {
                        err.retried_s = waited_s;
                        return Err(CallOutcome::Failed(err));
                    }
                    stream_retries += 1;
                }
                Err(ProviderError::StreamFailure {
                    code,
                    body,
                    retry_after_s,
                }) => {
                    let status = if code.as_deref() == Some("subscription_sharing_usage_limit_exceeded") {
                        429
                    } else {
                        200
                    };
                    let mut err = ModelError::with_code(status, code.clone(), body.clone());
                    err.retried_s = waited_s;
                    if is_non_retryable_code(code.as_deref())
                        || is_image_input_error(&body)
                        || (self.edited_pending && err.rejects_transcript_edit())
                        || (matches!(
                            code.as_deref(),
                            Some("server_overloaded" | "policy_capacity_unavailable")
                        ) && retry_after_s.is_none())
                        || stream_retries >= stream_limit
                    {
                        return Err(CallOutcome::Failed(err));
                    }
                    let wait = retry_after_s.unwrap_or_else(|| retry_delay_s(stream_retries));
                    if !self
                        .do_backoff(
                            cfg,
                            &mut waited_s,
                            wait,
                            &format!(
                                "the stream failed ({})",
                                code.as_deref().unwrap_or("error")
                            ),
                            stream_retries,
                            Some(status),
                            "stream",
                            Some(stream_limit),
                            cancel,
                        )
                        .await?
                    {
                        err.retried_s = waited_s;
                        return Err(CallOutcome::Failed(err));
                    }
                    stream_retries += 1;
                }
                Err(ProviderError::StreamInterrupted(msg)) => {
                    if stream_retries >= stream_limit {
                        let mut err = ModelError::new(0, msg);
                        err.retried_s = waited_s;
                        return Err(CallOutcome::Failed(err));
                    }
                    let wait = retry_delay_s(stream_retries);
                    if !self
                        .do_backoff(
                            cfg,
                            &mut waited_s,
                            wait,
                            &msg,
                            stream_retries,
                            None,
                            "stream",
                            Some(stream_limit),
                            cancel,
                        )
                        .await?
                    {
                        let mut err = ModelError::new(0, msg);
                        err.retried_s = waited_s;
                        return Err(CallOutcome::Failed(err));
                    }
                    stream_retries += 1;
                }
                Err(ProviderError::Network {
                    message,
                    is_connection_failure,
                    ..
                }) => {
                    if is_connection_failure && cfg.unbounded_connection_retries {
                        let wait = (CONNECTION_RETRY_DELAY_S
                            * 2.0f64.powi(connection_retries.min(4) as i32))
                        .min(60.0);
                        if !self
                            .do_backoff(
                                cfg,
                                &mut waited_s,
                                wait,
                                &message,
                                connection_retries,
                                None,
                                "connection",
                                None,
                                cancel,
                            )
                            .await?
                        {
                            let mut err = ModelError::new(0, message);
                            err.retried_s = waited_s;
                            return Err(CallOutcome::Failed(err));
                        }
                        connection_retries += 1;
                    } else if stream_retries < stream_limit {
                        let wait = retry_delay_s(stream_retries);
                        if !self
                            .do_backoff(
                                cfg,
                                &mut waited_s,
                                wait,
                                &message,
                                stream_retries,
                                None,
                                "stream",
                                Some(stream_limit),
                                cancel,
                            )
                            .await?
                        {
                            let mut err = ModelError::new(0, message);
                            err.retried_s = waited_s;
                            return Err(CallOutcome::Failed(err));
                        }
                        stream_retries += 1;
                    } else {
                        let mut err = ModelError::new(0, message);
                        err.retried_s = waited_s;
                        return Err(CallOutcome::Failed(err));
                    }
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn do_backoff(
        &mut self,
        cfg: &FreehandConfig,
        waited_s: &mut f64,
        wait: f64,
        reason: &str,
        attempt: u32,
        status: Option<u16>,
        layer: &str,
        max_retries: Option<u32>,
        cancel: &CancellationToken,
    ) -> Result<bool, CallOutcome> {
        if let Some(budget) = cfg.retry_budget_s {
            if *waited_s + wait > budget {
                return Ok(false);
            }
        }
        self.log_line(&format!(
            "model call failed ({reason}); retrying in {wait:.1}s ({layer} retry {})",
            attempt + 1
        ));
        self.observer.on_event(AgentEvent::Retry {
            reason: reason.to_string(),
            status,
            wait_s: wait,
            attempt: attempt + 1,
            max_retries,
            layer: layer.to_string(),
        });
        if sleep_cancelable(wait, cancel).await {
            return Err(CallOutcome::Cancelled);
        }
        *waited_s += wait;
        if status == Some(429) || status.is_some_and(|s| s >= 500) {
            self.meta.throttle_waits += 1;
            self.meta.throttle_wait_s += wait;
        }
        Ok(true)
    }

    async fn send_once(
        &mut self,
        cfg: &FreehandConfig,
        prompt: &str,
        items: &[Value],
        tools: &[Value],
        compacting: bool,
        cancel: &CancellationToken,
    ) -> Result<NormalizedResponse, ProviderError> {
        let api_key = cfg.resolve_api_key();
        let turn = self.meta.turn;
        let session_id = self.meta.session_id.clone();
        let observer = self.observer.clone();
        let mut req_num: Option<u64> = None;
        let mut reasoning_summary_buf = String::new();
        let mut pending_summaries: Vec<String> = Vec::new();
        let trace = &mut self.trace;

        let mut before_send = |info: &crate::providers::OutgoingRequestInfo<'_>| {
            req_num = Some(trace.record_encoded_request(
                info.body,
                info.items_key,
                turn,
                info.cache_points,
                info.wire_bytes,
            ));
        };

        let mut on_stream = |ev: StreamEvent| {
            if compacting {
                return;
            }
            match &ev {
                StreamEvent::ReasoningDelta(delta) => reasoning_summary_buf.push_str(delta),
                StreamEvent::ReasoningPartDone => {
                    if !reasoning_summary_buf.is_empty() {
                        let taken = std::mem::take(&mut reasoning_summary_buf);
                        let capped: String = taken.chars().take(20_000).collect();
                        pending_summaries.push(capped);
                    }
                }
                _ => {}
            }
            observer.on_event(AgentEvent::Stream(ev));
        };

        let mut request_ends = if compacting {
            Vec::new()
        } else {
            self.request_ends.clone()
        };
        let mut no_stream_options = self.no_stream_options;
        let mut unsupported_reasoning_fields = self.unsupported_reasoning_fields.clone();

        let mut send_ctx = SendContext {
            cfg,
            prompt,
            items,
            tools,
            session_id: &session_id,
            api_key: api_key.as_deref(),
            request_ends: &mut request_ends,
            no_stream_options: &mut no_stream_options,
            unsupported_reasoning_fields: &mut unsupported_reasoning_fields,
            cancel: cancel.clone(),
            before_send: &mut before_send,
            on_stream: &mut on_stream,
        };

        let result = Provider::new(cfg.provider)
            .send_with_pool(&mut send_ctx, &mut self.model_http)
            .await;

        if !compacting {
            self.request_ends = request_ends;
        }
        self.no_stream_options = no_stream_options;
        self.unsupported_reasoning_fields = unsupported_reasoning_fields;

        match result {
            Ok(resp) => {
                if let Some(n) = req_num {
                    let mut fields = Map::new();
                    fields.insert(
                        "latency_s".to_string(),
                        json!((resp.latency_s * 1000.0).round() / 1000.0),
                    );
                    fields.insert("status".to_string(), json!(resp.status.as_str()));
                    fields.insert("output".to_string(), resp.output.clone());
                    fields.insert(
                        "usage".to_string(),
                        json!({
                            "input_tokens": resp.usage.input_tokens,
                            "cached_tokens": resp.usage.cached_tokens,
                            "cache_write_tokens": resp.usage.cache_write_tokens,
                            "output_tokens": resp.usage.output_tokens,
                            "reasoning_tokens": resp.usage.reasoning_tokens
                        }),
                    );
                    if let Some(ref sr) = resp.stop_reason {
                        fields.insert("stop_reason".to_string(), json!(sr));
                    }
                    self.trace.record_response(n, true, fields);
                    for s in &pending_summaries {
                        let mut nf = Map::new();
                        nf.insert("text".to_string(), json!(s));
                        self.trace.record_note(Some(n), "summary", nf);
                    }
                }
                for s in pending_summaries {
                    let mut jf = Map::new();
                    jf.insert("text".to_string(), json!(s));
                    self.journal("reasoning", jf);
                }
                Ok(resp)
            }
            Err(err) => {
                if let Some(n) = req_num {
                    let mut fields = Map::new();
                    fields.insert("error".to_string(), json!(err.to_string()));
                    if let ProviderError::HttpStatus { status, .. } = &err {
                        fields.insert("status".to_string(), json!(status));
                    }
                    self.trace.record_response(n, false, fields);
                }
                Err(err)
            }
        }
    }

    fn format_context_full(&self) -> String {
        let window = match self.cfg.context_window {
            Some(w) if w > 0 => format!(" of {}", format_commas(w)),
            _ => String::new(),
        };
        format!(
            "the context no longer fits the model's window{window} tokens (last request: {} tokens before this turn)",
            format_commas(self.meta.last_context_tokens)
        )
    }

    fn format_failure_text(&self, exc: &ModelError) -> String {
        let host = url::Url::parse(&self.cfg.api_base)
            .ok()
            .and_then(|u| u.host_str().map(ToString::to_string))
            .unwrap_or_else(|| "the service".to_string());
        let detail = if exc.status != 0 {
            error_detail(&exc.body)
        } else {
            exc.body.clone()
        };
        let retried = if exc.retried_s > 0.0 {
            format!(", still after retrying for {:.0}s", exc.retried_s)
        } else {
            String::new()
        };
        match exc.status {
            0 => format!("No answer from {host}{retried}: {detail}"),
            401 => format!(
                "{host} did not accept the API key (HTTP 401): {detail} Check your model API key configuration."
            ),
            402 => format!("{host} says the account has no credit or quota left (HTTP 402): {detail}"),
            403 => format!("{host} refused the request (HTTP 403): {detail}"),
            404 => format!(
                "{host} does not know the model '{}' or endpoint (HTTP 404): {detail}",
                self.cfg.model
            ),
            413 => format!("The request is too large for {host} (HTTP 413): {detail}"),
            429 => format!("{host} is limiting requests from this account (HTTP 429){retried}: {detail}"),
            s if s >= 500 => format!("{host} is failing (HTTP {s}){retried}: {detail}"),
            200 => format!("{host} sent a reply that could not be read{retried}: {detail}"),
            s => format!("{host} answered HTTP {s}: {detail}"),
        }
    }
}

struct PreparedToolCall {
    k: usize,
    call_id: String,
    name: String,
    args_json: String,
    cmd_str: String,
    desc_str: String,
    timeout_s: Option<u64>,
    effective_timeout_s: u64,
    out_path: Option<PathBuf>,
    read_paths: Option<Vec<String>>,
    validation_err: Option<String>,
    is_read_only_concurrent: bool,
}

enum CallOutcome {
    Cancelled,
    Failed(ModelError),
}

enum BashExecOutcome {
    Finished {
        output: String,
        exit_code: Option<i32>,
        duration_s: f64,
        blocked: bool,
    },
    Cancelled,
}

fn parse_transcript_bytes(raw: &[u8]) -> Result<Vec<Value>, String> {
    let val: Value = serde_json::from_slice(raw).map_err(|e| e.to_string())?;
    let items = match val {
        Value::Object(mut map) => map
            .remove("items")
            .and_then(|v| v.as_array().cloned())
            .ok_or_else(|| "expected {\"items\": [ {...}, ... ]}".to_string())?,
        Value::Array(arr) => arr,
        _ => return Err("expected {\"items\": [ {...}, ... ]}".to_string()),
    };
    if !items.iter().all(Value::is_object) {
        return Err("every item in transcript.json must be a JSON object".to_string());
    }
    Ok(items)
}

fn validate_tool_args(name: &str, args: &Value) -> Option<String> {
    let Some(obj) = args.as_object() else {
        return Some(format!("{name}: arguments must be a JSON object; nothing was run"));
    };
    if name == "bash" {
        if !obj.get("command").is_some_and(Value::is_string) {
            return Some(format!(
                "bash: missing or invalid argument(s) command; nothing was run. Received: {}",
                args.to_string().chars().take(500).collect::<String>()
            ));
        }
        if let Some(t) = obj.get("timeout_s").filter(|v| !v.is_null()) {
            let valid = t.is_i64()
                || t.is_u64()
                || t.is_f64()
                || t.as_str().is_some_and(|s| s.trim().parse::<u64>().is_ok());
            if !valid {
                return Some("bash: timeout_s must be a number of seconds; nothing was run".into());
            }
        }
    }
    None
}

fn extract_timeout_arg(args: &Value) -> Option<u64> {
    let v = args.get("timeout_s")?;
    if let Some(u) = v.as_u64() {
        return Some(u);
    }
    if let Some(i) = v.as_i64() {
        return (i > 0).then_some(i as u64);
    }
    if let Some(f) = v.as_f64() {
        return (f.is_finite() && f >= 1.0).then_some(f as u64);
    }
    v.as_str()?.trim().parse::<u64>().ok()
}

fn retry_delay_s(attempt: u32) -> f64 {
    let jitter: f64 = rand::thread_rng().gen_range(0.9..=1.1);
    RETRY_DELAY_S * 2.0f64.powi(attempt.min(12) as i32) * jitter
}

async fn sleep_cancelable(seconds: f64, cancel: &CancellationToken) -> bool {
    let dur = Duration::from_secs_f64(seconds.max(0.0));
    tokio::select! {
        biased;
        _ = cancel.cancelled() => true,
        _ = tokio::time::sleep(dur) => false,
    }
}

fn is_effort_validation_error(body: &str) -> bool {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)\beffort\b|\breasoning_effort\b").expect("valid"))
        .is_match(body)
}

fn is_image_word_error(body: &str) -> bool {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)image|vision|multimodal").expect("valid"))
        .is_match(body)
}

fn is_reasoning_error(body: &str) -> bool {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)reasoning|encrypted|thinking|signature|thought").expect("valid"))
        .is_match(body)
}

fn tail_present_at_suffix(items: &[Value], tail: &[Value], max_trailing: usize) -> bool {
    if tail.is_empty() || items.len() < tail.len() {
        return false;
    }
    let max_skip = max_trailing.min(items.len() - tail.len());
    for skip in 0..=max_skip {
        let end = items.len() - skip;
        let start = end - tail.len();
        if items[start..end] == *tail {
            return true;
        }
    }
    false
}

pub fn format_commas(n: u64) -> String {
    let s = n.to_string();
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len() + s.len() / 3);
    for (i, &b) in bytes.iter().enumerate() {
        if i > 0 && (bytes.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(b as char);
    }
    out
}

#[cfg(test)]
mod physical_layer_tests {
    use super::*;

    #[test]
    fn cache_break_tracker_distinguishes_expected_resets_from_unexpected_drops() {
        let mut tracker = CacheBreakTracker::default();
        // Turn 1: establishes cache baseline.
        assert!(tracker
            .observe(
                "p1".into(),
                "t1".into(),
                "claude-sonnet".into(),
                ProviderKind::Anthropic,
                10_000,
                8_000,
                100.0,
            )
            .is_none());

        // Turn 2: healthy cache growth -> no break.
        assert!(tracker
            .observe(
                "p1".into(),
                "t1".into(),
                "claude-sonnet".into(),
                ProviderKind::Anthropic,
                12_000,
                9_500,
                110.0,
            )
            .is_none());

        // Turn 3: unexpected drop within TTL -> unexpected_prefix_invalidation.
        let report = tracker
            .observe(
                "p1".into(),
                "t1".into(),
                "claude-sonnet".into(),
                ProviderKind::Anthropic,
                13_000,
                500,
                120.0,
            )
            .expect("expected unexpected cache break");
        assert_eq!(report.reason, "unexpected_prefix_invalidation");
        assert_eq!(report.drop_tokens, 9_000);

        // Turn 4: rebuild cache, then mark expected reset (e.g. compaction/edit/switch).
        assert!(tracker
            .observe(
                "p1".into(),
                "t1".into(),
                "claude-sonnet".into(),
                ProviderKind::Anthropic,
                14_000,
                10_000,
                130.0,
            )
            .is_none());
        tracker.mark_expected_reset();
        assert!(tracker
            .observe(
                "p1".into(),
                "t1".into(),
                "claude-sonnet".into(),
                ProviderKind::Anthropic,
                14_000,
                0,
                140.0,
            )
            .is_none());

        // Turn 5: rebuild cache, then drop after >300s -> cache_ttl_expired.
        assert!(tracker
            .observe(
                "p1".into(),
                "t1".into(),
                "claude-sonnet".into(),
                ProviderKind::Anthropic,
                14_000,
                6_000,
                150.0,
            )
            .is_none());
        let ttl = tracker
            .observe(
                "p1".into(),
                "t1".into(),
                "claude-sonnet".into(),
                ProviderKind::Anthropic,
                14_500,
                0,
                500.0,
            )
            .expect("expected ttl cache break");
        assert_eq!(ttl.reason, "cache_ttl_expired");
    }
}
