//! Host-managed detached background jobs bound to a Flint session (not a turn).
//!
//! Long-running shell commands (builds, remote syncs, test suites) execute here
//! independently of any active dialog turn. The assistant launches a job via
//! `job_start` and immediately ends its turn, leaving the conversation completely
//! free. When the job finishes, this manager politely wakes the owning session
//! through `turns::submit(..., Mode::Queue, Some("flint_bg_job"), ...)` so an
//! idle session reacts immediately while an active conversation is never
//! interrupted.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use tokio::fs::OpenOptions;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, Mutex};

use super::turns;

pub const UPDATED_EVENT: &str = "flint://bg-job-updated";
pub const WAKEUP_ORIGIN: &str = "flint_bg_job";

const MAX_TAIL_LINES: usize = 120;
const MAX_LINE_CHARS: usize = 4_000;
const MAX_FINISHED_JOBS: usize = 64;
const LIVE_EMIT_THROTTLE: Duration = Duration::from_millis(500);
const WAKEUP_TAIL_LINES: usize = 25;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BackgroundJobStatus {
    Running,
    Completed,
    Failed,
    Cancelled,
}

impl BackgroundJobStatus {
    pub fn is_active(self) -> bool {
        matches!(self, Self::Running)
    }

    pub fn as_str(self) -> &'static str {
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
pub struct FlintBackgroundJob {
    pub id: String,
    pub session_id: String,
    pub workspace_path: String,
    pub title: String,
    pub command: String,
    pub cwd: String,
    pub status: BackgroundJobStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    pub started_at: String,
    pub updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
    pub log_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_output_line: Option<String>,
    pub line_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub on_complete_prompt: Option<String>,
    pub wake_on_complete: bool,
    pub dismissed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlintBackgroundJobDetail {
    #[serde(flatten)]
    pub job: FlintBackgroundJob,
    pub tail_lines: Vec<String>,
}

struct LiveJob {
    view: FlintBackgroundJob,
    tail: VecDeque<String>,
    pid: Option<u32>,
    cancel_requested: bool,
    started_instant: Instant,
    wakeup_turn_id: Option<String>,
    wakeup_started: bool,
}

impl LiveJob {
    fn append_line(&mut self, raw: String) {
        let trimmed = truncate_chars(raw.trim_end_matches(&['\r', '\n'][..]), MAX_LINE_CHARS);
        self.view.line_count = self.view.line_count.saturating_add(1);
        self.view.updated_at = Utc::now().to_rfc3339();
        let clean = strip_ansi_codes(&trimmed);
        let clean_trimmed = clean.trim();
        if !clean_trimmed.is_empty() {
            self.view.last_output_line = Some(truncate_chars(clean_trimmed, 240));
        }
        if self.tail.len() >= MAX_TAIL_LINES {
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

#[derive(Default)]
pub(crate) struct BackgroundJobState {
    jobs: Mutex<HashMap<String, Arc<Mutex<LiveJob>>>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartJobRequest {
    pub session_id: String,
    #[serde(default)]
    pub workspace_path: String,
    pub title: String,
    pub command: String,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub on_complete_prompt: Option<String>,
    #[serde(default = "default_wake_on_complete")]
    pub wake_on_complete: bool,
}

fn default_wake_on_complete() -> bool {
    true
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListJobsRequest {
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub include_dismissed: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadJobRequest {
    pub job_id: String,
    #[serde(default)]
    pub tail_lines: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobTargetRequest {
    pub job_id: String,
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    text.chars().take(max_chars).collect()
}

/// Strip common ANSI CSI/OSC escape sequences so UI previews stay crisp.
pub(crate) fn strip_ansi_codes(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    for c in chars.by_ref() {
                        if ('@'..='~').contains(&c) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    while let Some(c) = chars.next() {
                        if c == '\x07' {
                            break;
                        }
                        if c == '\x1b' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                _ => {}
            }
        } else {
            out.push(ch);
        }
    }
    out
}

fn format_elapsed(elapsed: Duration) -> String {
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

fn build_wakeup_display_summary(job: &FlintBackgroundJob, elapsed: Duration) -> String {
    let duration = format_elapsed(elapsed);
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

fn build_wakeup_prompt(job: &FlintBackgroundJob, tail_lines: &[String], elapsed: Duration) -> String {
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
        duration = format_elapsed(elapsed),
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

fn resolve_log_path(job_id: &str) -> PathBuf {
    let base = openbitfun_core::infrastructure::try_get_path_manager_arc()
        .map(|pm| pm.user_data_dir().join("bg_jobs"))
        .unwrap_or_else(|_| {
            dirs::home_dir()
                .map(|home| home.join(".flint").join("bg_jobs"))
                .unwrap_or_else(|| std::env::temp_dir().join("flint_bg_jobs"))
        });
    let _ = std::fs::create_dir_all(&base);
    base.join(format!("{job_id}.log"))
}

fn build_shell_command(command: &str, cwd: &Path) -> Command {
    #[cfg(windows)]
    {
        let mut cmd = Command::new("powershell.exe");
        let utf8_wrapped = format!(
            "$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); {command}"
        );
        cmd.args(["-NoProfile", "-NonInteractive", "-Command", &utf8_wrapped]);
        cmd.current_dir(cwd);
        cmd.stdin(Stdio::null());
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::piped());
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd
    }
    #[cfg(not(windows))]
    {
        let mut cmd = Command::new("sh");
        cmd.args(["-lc", command]);
        cmd.current_dir(cwd);
        cmd.stdin(Stdio::null());
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::piped());
        cmd
    }
}

async fn kill_process_tree(pid: u32) {
    #[cfg(windows)]
    {
        let mut kill = Command::new("taskkill");
        kill.args(["/PID", &pid.to_string(), "/T", "/F"]);
        kill.stdin(Stdio::null());
        kill.stdout(Stdio::null());
        kill.stderr(Stdio::null());
        kill.creation_flags(CREATE_NO_WINDOW);
        let _ = kill.status().await;
    }
    #[cfg(not(windows))]
    {
        let mut kill = Command::new("kill");
        kill.args(["-TERM", &pid.to_string()]);
        let _ = kill.status().await;
    }
}

async fn prune_finished_jobs(state: &BackgroundJobState) {
    let mut map = state.jobs.lock().await;
    if map.len() <= MAX_FINISHED_JOBS {
        return;
    }
    let mut finished: Vec<(String, String)> = Vec::new();
    for (id, entry) in map.iter() {
        let guard = entry.lock().await;
        if !guard.view.status.is_active() {
            finished.push((id.clone(), guard.view.updated_at.clone()));
        }
    }
    if finished.len() <= MAX_FINISHED_JOBS {
        return;
    }
    finished.sort_by(|a, b| a.1.cmp(&b.1));
    let excess = finished.len() - MAX_FINISHED_JOBS;
    for (id, _) in finished.into_iter().take(excess) {
        map.remove(&id);
    }
}

async fn emit_job_update(app: &AppHandle, view: &FlintBackgroundJob) {
    super::emit(app, UPDATED_EVENT, view).await;
}

/// Start a detached host-managed background job bound to a session.
pub(crate) async fn start_job(
    app: AppHandle,
    request: StartJobRequest,
) -> Result<FlintBackgroundJob, String> {
    let command_text = request.command.trim();
    if command_text.is_empty() {
        return Err("command must not be empty".to_string());
    }
    let title = {
        let trimmed = request.title.trim();
        if trimmed.is_empty() {
            truncate_chars(command_text, 64)
        } else {
            truncate_chars(trimmed, 120)
        }
    };
    let cwd_raw = request
        .cwd
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(request.workspace_path.as_str());
    let cwd_path = PathBuf::from(cwd_raw);
    if !cwd_path.exists() {
        return Err(format!("Working directory does not exist: {cwd_raw}"));
    }

    let short_id = &uuid::Uuid::new_v4().simple().to_string()[..10];
    let job_id = format!("job-{short_id}");
    let log_path = resolve_log_path(&job_id);
    let now = Utc::now().to_rfc3339();

    let mut cmd = build_shell_command(command_text, &cwd_path);
    let mut child = cmd
        .spawn()
        .map_err(|error| format!("Failed to spawn background job: {error}"))?;
    let pid = child.id();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let view = FlintBackgroundJob {
        id: job_id.clone(),
        session_id: request.session_id.trim().to_string(),
        workspace_path: request.workspace_path.clone(),
        title,
        command: command_text.to_string(),
        cwd: cwd_path.to_string_lossy().to_string(),
        status: BackgroundJobStatus::Running,
        exit_code: None,
        started_at: now.clone(),
        updated_at: now,
        finished_at: None,
        log_path: log_path.to_string_lossy().to_string(),
        last_output_line: None,
        line_count: 0,
        on_complete_prompt: request
            .on_complete_prompt
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        wake_on_complete: request.wake_on_complete,
        dismissed: false,
    };

    let live = Arc::new(Mutex::new(LiveJob {
        view: view.clone(),
        tail: VecDeque::with_capacity(MAX_TAIL_LINES),
        pid,
        cancel_requested: false,
        started_instant: Instant::now(),
        wakeup_turn_id: None,
        wakeup_started: false,
    }));

    {
        let state = app.state::<BackgroundJobState>();
        state.jobs.lock().await.insert(job_id.clone(), Arc::clone(&live));
    }
    emit_job_update(&app, &view).await;

    let (line_tx, mut line_rx) = mpsc::unbounded_channel::<String>();
    if let Some(stdout) = stdout {
        let tx = line_tx.clone();
        tauri::async_runtime::spawn(async move {
            let mut reader = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
    }
    if let Some(stderr) = stderr {
        let tx = line_tx.clone();
        tauri::async_runtime::spawn(async move {
            let mut reader = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
    }
    drop(line_tx);

    let bg_app = app.clone();
    let bg_live = Arc::clone(&live);
    let bg_log_path = log_path.clone();
    tauri::async_runtime::spawn(async move {
        let mut log_file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&bg_log_path)
            .await
            .ok();

        let mut last_emit = Instant::now() - LIVE_EMIT_THROTTLE;

        // Drain all output lines until both stdout and stderr close.
        while let Some(line) = line_rx.recv().await {
            if let Some(file) = log_file.as_mut() {
                let _ = file.write_all(line.as_bytes()).await;
                let _ = file.write_all(b"\n").await;
            }
            let snapshot = {
                let mut guard = bg_live.lock().await;
                guard.append_line(line);
                if last_emit.elapsed() >= LIVE_EMIT_THROTTLE {
                    last_emit = Instant::now();
                    Some(guard.view.clone())
                } else {
                    None
                }
            };
            if let Some(snapshot) = snapshot {
                emit_job_update(&bg_app, &snapshot).await;
            }
        }

        if let Some(mut file) = log_file {
            let _ = file.flush().await;
        }

        let exit_status = child.wait().await;
        let (final_view, tail_for_wakeup, elapsed, wakeup_turn_id) = {
            let mut guard = bg_live.lock().await;
            let now = Utc::now().to_rfc3339();
            guard.pid = None;
            guard.view.updated_at = now.clone();
            guard.view.finished_at = Some(now);
            let elapsed = guard.started_instant.elapsed();
            if guard.cancel_requested {
                guard.view.status = BackgroundJobStatus::Cancelled;
            } else {
                match exit_status {
                    Ok(status) => {
                        guard.view.exit_code = status.code();
                        guard.view.status = if status.success() {
                            BackgroundJobStatus::Completed
                        } else {
                            BackgroundJobStatus::Failed
                        };
                    }
                    Err(error) => {
                        guard.append_line(format!("[flint] failed to wait on process: {error}"));
                        guard.view.status = BackgroundJobStatus::Failed;
                    }
                }
            }
            let wake_id = (!guard.cancel_requested
                && guard.view.wake_on_complete
                && !guard.view.session_id.is_empty())
            .then(|| uuid::Uuid::new_v4().to_string());
            guard.wakeup_turn_id = wake_id.clone();
            guard.wakeup_started = false;
            (
                guard.view.clone(),
                guard.tail_slice(WAKEUP_TAIL_LINES),
                elapsed,
                wake_id,
            )
        };

        emit_job_update(&bg_app, &final_view).await;

        if let Some(turn_id) = wakeup_turn_id {
            let wakeup_prompt = build_wakeup_prompt(&final_view, &tail_for_wakeup, elapsed);
            let display_summary = build_wakeup_display_summary(&final_view, elapsed);
            if let Err(error) = turns::submit_with_id(
                &bg_app,
                turn_id,
                final_view.session_id.clone(),
                wakeup_prompt,
                turns::Mode::Queue,
                Vec::new(),
                Some(WAKEUP_ORIGIN),
                Some(serde_json::json!({ "value": display_summary, "contexts": [], "pendingLargePastes": {} })),
            )
            .await
            {
                let mut guard = bg_live.lock().await;
                guard.wakeup_turn_id = None;
                guard.wakeup_started = false;
                log::warn!(
                    "Flint background job {} wakeup delivery failed for session {}: {}",
                    final_view.id,
                    final_view.session_id,
                    error
                );
            }
        }

        let state = bg_app.state::<BackgroundJobState>();
        prune_finished_jobs(&state).await;
    });

    Ok(view)
}

pub(crate) async fn list_jobs(
    app: &AppHandle,
    request: ListJobsRequest,
) -> Vec<FlintBackgroundJob> {
    let state = app.state::<BackgroundJobState>();
    let entries: Vec<Arc<Mutex<LiveJob>>> = state.jobs.lock().await.values().cloned().collect();
    let session_filter = request
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let workspace_filter = request
        .workspace_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut rows = Vec::new();
    for entry in entries {
        let guard = entry.lock().await;
        let view = &guard.view;
        if !request.include_dismissed && view.dismissed {
            continue;
        }
        if let Some(sid) = session_filter {
            if view.session_id != sid {
                continue;
            }
        }
        if let Some(ws) = workspace_filter {
            if !view.workspace_path.eq_ignore_ascii_case(ws) {
                continue;
            }
        }
        rows.push(view.clone());
    }
    rows.sort_by(|a, b| {
        b.status
            .is_active()
            .cmp(&a.status.is_active())
            .then_with(|| parse_ts(&b.started_at).cmp(&parse_ts(&a.started_at)))
    });
    rows
}

fn parse_ts(raw: &str) -> i64 {
    DateTime::parse_from_rfc3339(raw)
        .map(|dt| dt.timestamp_millis())
        .unwrap_or(0)
}

pub(crate) async fn read_job(
    app: &AppHandle,
    request: ReadJobRequest,
) -> Result<FlintBackgroundJobDetail, String> {
    let state = app.state::<BackgroundJobState>();
    let entry = state
        .jobs
        .lock()
        .await
        .get(request.job_id.trim())
        .cloned()
        .ok_or_else(|| format!("Background job not found: {}", request.job_id))?;
    let tail_limit = request.tail_lines.unwrap_or(60).clamp(1, MAX_TAIL_LINES);
    let guard = entry.lock().await;
    Ok(FlintBackgroundJobDetail {
        job: guard.view.clone(),
        tail_lines: guard.tail_slice(tail_limit),
    })
}

pub(crate) async fn cancel_job(
    app: &AppHandle,
    job_id: &str,
) -> Result<FlintBackgroundJob, String> {
    let state = app.state::<BackgroundJobState>();
    let entry = state
        .jobs
        .lock()
        .await
        .get(job_id.trim())
        .cloned()
        .ok_or_else(|| format!("Background job not found: {job_id}"))?;

    let (pid, snapshot) = {
        let mut guard = entry.lock().await;
        if !guard.view.status.is_active() {
            return Ok(guard.view.clone());
        }
        guard.cancel_requested = true;
        let now = Utc::now().to_rfc3339();
        guard.view.status = BackgroundJobStatus::Cancelled;
        guard.view.updated_at = now.clone();
        guard.view.finished_at = Some(now);
        (guard.pid.take(), guard.view.clone())
    };

    if let Some(pid) = pid {
        kill_process_tree(pid).await;
    }
    emit_job_update(app, &snapshot).await;

    // Auto-dismiss manually cancelled jobs after a brief confirmation window so
    // users don't have to click × a second time after stopping a job.
    let app_for_cleanup = app.clone();
    let entry_for_cleanup = Arc::clone(&entry);
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(4)).await;
        let dismissed_snapshot = {
            let mut guard = entry_for_cleanup.lock().await;
            if !guard.view.dismissed && guard.view.status == BackgroundJobStatus::Cancelled {
                guard.view.dismissed = true;
                guard.view.updated_at = Utc::now().to_rfc3339();
                Some(guard.view.clone())
            } else {
                None
            }
        };
        if let Some(snapshot) = dismissed_snapshot {
            emit_job_update(&app_for_cleanup, &snapshot).await;
        }
    });

    Ok(snapshot)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TurnEventAction {
    None,
    MarkWakeupStarted,
    AutoDismiss,
}

fn evaluate_turn_event(
    status: BackgroundJobStatus,
    dismissed: bool,
    wakeup_turn_id: Option<&str>,
    wakeup_started: bool,
    event_name: &str,
    event_turn_id: &str,
) -> TurnEventAction {
    if dismissed || status.is_active() {
        return TurnEventAction::None;
    }
    match event_name {
        "agentic://dialog-turn-started" => {
            if wakeup_turn_id == Some(event_turn_id) {
                TurnEventAction::MarkWakeupStarted
            } else if wakeup_turn_id.is_none() {
                TurnEventAction::AutoDismiss
            } else {
                TurnEventAction::None
            }
        }
        "agentic://dialog-turn-completed"
        | "agentic://dialog-turn-cancelled"
        | "agentic://dialog-turn-failed"
        | "agentic://dialog-turn-interrupted" => {
            if wakeup_turn_id == Some(event_turn_id) || wakeup_started {
                TurnEventAction::AutoDismiss
            } else {
                TurnEventAction::None
            }
        }
        _ => TurnEventAction::None,
    }
}

/// Auto-dismiss finished background jobs once their wakeup turn finishes (or when
/// the user moves on to a new turn for jobs without a pending wakeup turn).
pub(super) async fn on_event(app: &AppHandle, name: &str, event: &serde_json::Value) {
    let (Some(session_id), Some(turn_id)) = (
        event["sessionId"].as_str().map(str::trim).filter(|s| !s.is_empty()),
        event["turnId"].as_str().map(str::trim).filter(|s| !s.is_empty()),
    ) else {
        return;
    };

    let entries: Vec<Arc<Mutex<LiveJob>>> = {
        let state = app.state::<BackgroundJobState>();
        let collected = state.jobs.lock().await.values().cloned().collect();
        collected
    };

    let mut dismissed_snapshots = Vec::new();
    for entry in entries {
        let mut guard = entry.lock().await;
        if guard.view.session_id != session_id {
            continue;
        }
        match evaluate_turn_event(
            guard.view.status,
            guard.view.dismissed,
            guard.wakeup_turn_id.as_deref(),
            guard.wakeup_started,
            name,
            turn_id,
        ) {
            TurnEventAction::None => {}
            TurnEventAction::MarkWakeupStarted => {
                guard.wakeup_started = true;
            }
            TurnEventAction::AutoDismiss => {
                guard.view.dismissed = true;
                guard.view.updated_at = Utc::now().to_rfc3339();
                guard.wakeup_turn_id = None;
                guard.wakeup_started = false;
                dismissed_snapshots.push(guard.view.clone());
            }
        }
    }

    for snapshot in dismissed_snapshots {
        emit_job_update(app, &snapshot).await;
    }
}

pub(crate) async fn dismiss_job(
    app: &AppHandle,
    job_id: &str,
) -> Result<FlintBackgroundJob, String> {
    let state = app.state::<BackgroundJobState>();
    let entry = state
        .jobs
        .lock()
        .await
        .get(job_id.trim())
        .cloned()
        .ok_or_else(|| format!("Background job not found: {job_id}"))?;

    let snapshot = {
        let mut guard = entry.lock().await;
        if guard.view.status.is_active() {
            return Err("Cannot dismiss a running background job; cancel it first".to_string());
        }
        guard.view.dismissed = true;
        guard.view.updated_at = Utc::now().to_rfc3339();
        guard.view.clone()
    };
    emit_job_update(app, &snapshot).await;
    Ok(snapshot)
}

#[tauri::command]
pub async fn flint_bg_job_list(
    app: AppHandle,
    request: Option<ListJobsRequest>,
) -> Result<Vec<FlintBackgroundJob>, String> {
    Ok(list_jobs(&app, request.unwrap_or_default()).await)
}

#[tauri::command]
pub async fn flint_bg_job_read(
    app: AppHandle,
    request: ReadJobRequest,
) -> Result<FlintBackgroundJobDetail, String> {
    read_job(&app, request).await
}

#[tauri::command]
pub async fn flint_bg_job_cancel(
    app: AppHandle,
    request: JobTargetRequest,
) -> Result<FlintBackgroundJob, String> {
    cancel_job(&app, &request.job_id).await
}

#[tauri::command]
pub async fn flint_bg_job_dismiss(
    app: AppHandle,
    request: JobTargetRequest,
) -> Result<FlintBackgroundJob, String> {
    dismiss_job(&app, &request.job_id).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_ansi_removes_color_and_osc_sequences() {
        let raw = "\x1b[32mCompiling\x1b[0m openbitfun_core v0.1.0\x1b]0;title\x07";
        assert_eq!(strip_ansi_codes(raw), "Compiling openbitfun_core v0.1.0");
    }

    #[test]
    fn format_elapsed_formats_seconds_minutes_and_hours() {
        assert_eq!(format_elapsed(Duration::from_secs(9)), "9s");
        assert_eq!(format_elapsed(Duration::from_secs(134)), "2m 14s");
        assert_eq!(format_elapsed(Duration::from_secs(3665)), "1h 01m 05s");
    }

    #[test]
    fn live_job_ring_buffer_caps_tail_and_updates_preview() {
        let now = Utc::now().to_rfc3339();
        let mut live = LiveJob {
            view: FlintBackgroundJob {
                id: "job-1".into(),
                session_id: "sess-1".into(),
                workspace_path: "C:/ws".into(),
                title: "Build".into(),
                command: "echo hi".into(),
                cwd: "C:/ws".into(),
                status: BackgroundJobStatus::Running,
                exit_code: None,
                started_at: now.clone(),
                updated_at: now,
                finished_at: None,
                log_path: "C:/ws/job-1.log".into(),
                last_output_line: None,
                line_count: 0,
                on_complete_prompt: None,
                wake_on_complete: true,
                dismissed: false,
            },
            tail: VecDeque::new(),
            pid: None,
            cancel_requested: false,
            started_instant: Instant::now(),
            wakeup_turn_id: None,
            wakeup_started: false,
        };

        for idx in 0..(MAX_TAIL_LINES + 15) {
            live.append_line(format!("\x1b[36mline-{idx}\x1b[0m"));
        }
        assert_eq!(live.view.line_count, MAX_TAIL_LINES + 15);
        assert_eq!(live.tail.len(), MAX_TAIL_LINES);
        assert_eq!(
            live.view.last_output_line.as_deref(),
            Some("line-134")
        );
        let slice = live.tail_slice(3);
        assert_eq!(slice, vec!["line-132", "line-133", "line-134"]);
    }

    #[test]
    fn wakeup_prompt_includes_metadata_tail_and_followup_instruction() {
        let now = Utc::now().to_rfc3339();
        let job = FlintBackgroundJob {
            id: "job-abc123".into(),
            session_id: "sess-42".into(),
            workspace_path: "C:/ws".into(),
            title: "remote build node".into(),
            command: "python build.py --stage".into(),
            cwd: "C:/ws".into(),
            status: BackgroundJobStatus::Completed,
            exit_code: Some(0),
            started_at: now.clone(),
            updated_at: now.clone(),
            finished_at: Some(now),
            log_path: "C:/logs/job-abc123.log".into(),
            last_output_line: Some("staged successfully".into()),
            line_count: 42,
            on_complete_prompt: Some("向用户汇报编译结果并确认产物已暂存".into()),
            wake_on_complete: true,
            dismissed: false,
        };
        let prompt = build_wakeup_prompt(
            &job,
            &["Finished release".into(), "staged successfully".into()],
            Duration::from_secs(95),
        );
        assert!(prompt.contains("[Flint Background Job Completed]"));
        assert!(prompt.contains("remote build node"));
        assert!(prompt.contains("exit code: 0, duration: 1m 35s"));
        assert!(prompt.contains("staged successfully"));
        assert!(prompt.contains("向用户汇报编译结果并确认产物已暂存"));
    }

    #[test]
    fn auto_dismisses_finished_job_after_wakeup_turn_settles() {
        // Running job is never auto-dismissed
        assert_eq!(
            evaluate_turn_event(
                BackgroundJobStatus::Running,
                false,
                None,
                false,
                "agentic://dialog-turn-started",
                "turn-user",
            ),
            TurnEventAction::None
        );

        // Unrelated earlier turn completing does not dismiss a job waiting for its wakeup turn
        assert_eq!(
            evaluate_turn_event(
                BackgroundJobStatus::Failed,
                false,
                Some("turn-wake"),
                false,
                "agentic://dialog-turn-completed",
                "turn-user-1",
            ),
            TurnEventAction::None
        );

        // Wakeup turn starting marks it as in-progress without dismissing yet
        assert_eq!(
            evaluate_turn_event(
                BackgroundJobStatus::Failed,
                false,
                Some("turn-wake"),
                false,
                "agentic://dialog-turn-started",
                "turn-wake",
            ),
            TurnEventAction::MarkWakeupStarted
        );

        // Wakeup turn completing immediately auto-dismisses the failed/completed job
        assert_eq!(
            evaluate_turn_event(
                BackgroundJobStatus::Failed,
                false,
                Some("turn-wake"),
                true,
                "agentic://dialog-turn-completed",
                "turn-wake",
            ),
            TurnEventAction::AutoDismiss
        );

        // Finished job without wakeup turn is dismissed once user starts a new turn
        assert_eq!(
            evaluate_turn_event(
                BackgroundJobStatus::Completed,
                false,
                None,
                false,
                "agentic://dialog-turn-started",
                "turn-next",
            ),
            TurnEventAction::AutoDismiss
        );
    }
}
