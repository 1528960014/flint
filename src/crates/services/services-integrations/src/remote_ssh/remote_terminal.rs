//! Remote Terminal Session Management with PTY support
//!
//! Architecture:
//! - Each PTY has a single owner task that exclusively holds the russh Channel
//! - Reading: owner task calls `channel.wait()` and broadcasts output via `broadcast::Sender`
//! - Writing: callers send `PtyCommand::Write` via `mpsc::Sender` → owner task → `channel.data()`
//! - This eliminates Mutex deadlock between read and write operations

use crate::remote_ssh::manager::SSHConnectionManager;
use crate::remote_ssh::shell;
use anyhow::Context;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use terminal_core::{spawn_pty, PtyEvent, SessionSource, ShellConfig, ShellType};
use tokio::io::AsyncWriteExt;
use tokio::sync::{broadcast, mpsc, watch, RwLock};
use tokio::time::{timeout, Duration};

/// `pwd` can hang on some hosts (e.g. path resolution touching an unreachable `/`) while the shell still works;
/// treat timeout the same as error and fall back to `~` for the initial `cd`.
const REMOTE_PWD_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const REMOTE_SSH_IO_TIMEOUT: Duration = Duration::from_secs(15);

/// RFC 4254 reports either an unsigned exit status, a signal (no numeric
/// status), or neither. Never infer success from EOF or channel close.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PtyTermination {
    Status(u32),
    Signal,
    Unreported,
}

/// Stream data, or the terminal report after output has been drained.
#[derive(Debug, PartialEq, Eq)]
pub enum PtyReadEvent {
    Data(Vec<u8>),
    End(PtyTermination),
}

/// A single channel owns the read state, including across cancelled read
/// futures (the terminal owner selects between reading and input/resize).
pub(super) struct TerminalChannel {
    pub(super) inner: russh::Channel<russh::client::Msg>,
    output_eof: bool,
    ended: bool,
    termination: PtyTermination,
}

impl TerminalChannel {
    pub(super) fn new(inner: russh::Channel<russh::client::Msg>) -> Self {
        Self {
            inner,
            output_eof: false,
            ended: false,
            termination: PtyTermination::Unreported,
        }
    }

    pub(super) async fn read_event(&mut self) -> PtyReadEvent {
        use russh::ChannelMsg;
        while !self.ended {
            match self.inner.wait().await {
                Some(ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. }) => {
                    return PtyReadEvent::Data(data.to_vec());
                }
                // EOF only half-closes output. The peer can still report the
                // process exit later; conversely, status can precede final data.
                Some(ChannelMsg::Eof) => self.output_eof = true,
                Some(ChannelMsg::ExitStatus { exit_status }) => {
                    self.termination = PtyTermination::Status(exit_status);
                }
                Some(ChannelMsg::ExitSignal { .. })
                    if self.termination == PtyTermination::Unreported =>
                {
                    self.termination = PtyTermination::Signal;
                }
                Some(ChannelMsg::Close) | None => self.ended = true,
                Some(_) => continue,
            }
            self.ended |= self.output_eof && self.termination != PtyTermination::Unreported;
        }
        PtyReadEvent::End(self.termination)
    }
}

#[derive(Debug, Clone)]
pub struct RemoteTerminalSession {
    pub workspace_id: Option<String>,
    pub id: String,
    pub name: String,
    pub connection_id: String,
    pub cwd: String,
    pub pid: Option<u32>,
    pub status: SessionStatus,
    /// Exact SSH exit-status, if the server sent one.
    pub exit_status: Option<u32>,
    pub cols: u16,
    pub rows: u16,
    pub source: SessionSource,
    pub replay: terminal_core::session::TerminalReplayHistory,
}

#[derive(Debug, Clone, PartialEq)]
pub enum SessionStatus {
    Active,
    Inactive,
    Closed,
}

enum PtyCommand {
    Write(Vec<u8>),
    Resize(u32, u32),
    Close,
}

struct ActiveHandle {
    token: u64,
    output_tx: broadcast::Sender<Vec<u8>>,
    cmd_tx: mpsc::Sender<PtyCommand>,
    close_tx: watch::Sender<bool>,
}

pub struct CreateSessionResult {
    pub session: RemoteTerminalSession,
    pub output_rx: broadcast::Receiver<Vec<u8>>,
}

async fn wait_for_close(rx: &mut watch::Receiver<bool>) {
    let _ = rx.wait_for(|&closed| closed).await;
}

pub struct RemoteTerminalManager {
    sessions: Arc<RwLock<HashMap<String, RemoteTerminalSession>>>,
    session_tokens: Arc<RwLock<HashMap<String, u64>>>,
    ssh_manager: Arc<tokio::sync::RwLock<Option<SSHConnectionManager>>>,
    handles: Arc<RwLock<HashMap<String, ActiveHandle>>>,
    next_token: Arc<AtomicU64>,
}

impl RemoteTerminalManager {
    pub fn new(ssh_manager: SSHConnectionManager) -> Self {
        Self {
            sessions: Arc::new(RwLock::new(HashMap::new())),
            session_tokens: Arc::new(RwLock::new(HashMap::new())),
            ssh_manager: Arc::new(tokio::sync::RwLock::new(Some(ssh_manager))),
            handles: Arc::new(RwLock::new(HashMap::new())),
            next_token: Arc::new(AtomicU64::new(1)),
        }
    }

    pub async fn set_ssh_manager(&self, manager: SSHConnectionManager) {
        *self.ssh_manager.write().await = Some(manager);
    }

    /// Create a new remote terminal session.
    /// Returns a `CreateSessionResult` with a pre-subscribed output receiver.
    /// The owner task is spawned immediately — the output_rx is guaranteed to
    /// receive all data including the initial shell prompt.
    #[allow(clippy::too_many_arguments)]
    pub async fn create_session(
        &self,
        session_id: Option<String>,
        name: Option<String>,
        connection_id: &str,
        cols: u16,
        rows: u16,
        initial_cwd: Option<&str>,
        source: Option<SessionSource>,
    ) -> anyhow::Result<CreateSessionResult> {
        let manager = self
            .ssh_manager
            .read()
            .await
            .clone()
            .context("SSH manager not initialized")?;

        let session_id = session_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        if session_id.is_empty() || self.sessions.read().await.contains_key(&session_id) {
            anyhow::bail!("Terminal session ID is empty or already exists");
        }
        if cols == 0 || rows == 0 {
            anyhow::bail!("Terminal dimensions must be positive");
        }
        let name = name.unwrap_or_else(|| {
            format!(
                "Remote Terminal {}",
                session_id.chars().take(8).collect::<String>()
            )
        });

        manager.ensure_connected(connection_id).await?;
        if manager.is_local_process_connection(connection_id).await {
            let cwd = if let Some(dir) = initial_cwd {
                dir.to_string()
            } else {
                match timeout(
                    REMOTE_PWD_PROBE_TIMEOUT,
                    manager.execute_command(connection_id, "pwd"),
                )
                .await
                {
                    Ok(Ok((output, _, 0))) if !output.trim().is_empty() => {
                        output.trim().to_string()
                    }
                    _ => "~".to_string(),
                }
            };
            let spec = manager
                .local_process_shell_spec(connection_id, (cwd != "~").then_some(cwd.as_str()))
                .await?
                .ok_or_else(|| anyhow::anyhow!("Local workspace shell is unavailable"))?;
            return self
                .create_local_workspace_session(
                    session_id,
                    name,
                    connection_id,
                    cols,
                    rows,
                    cwd,
                    source.unwrap_or_default(),
                    spec,
                )
                .await;
        }

        // Open PTY via manager, then extract the raw Channel
        let pty = manager
            .open_pty(connection_id, cols as u32, rows as u32)
            .await?;
        let mut channel = pty.into_terminal_channel().ok_or_else(|| {
            anyhow::anyhow!("Failed to extract channel from PTYSession — multiple references exist")
        })?;

        let cwd = if let Some(dir) = initial_cwd {
            dir.to_string()
        } else {
            match timeout(
                REMOTE_PWD_PROBE_TIMEOUT,
                manager.execute_command(connection_id, "pwd"),
            )
            .await
            {
                Ok(Ok((output, _, status))) => {
                    let out = output.trim();
                    if status == 0 && !out.is_empty() {
                        out.to_string()
                    } else {
                        log::debug!(
                            "remote_terminal: pwd empty or non-zero exit (status={}); using ~, connection_id={}",
                            status,
                            connection_id
                        );
                        "~".to_string()
                    }
                }
                Ok(Err(e)) => {
                    log::debug!(
                        "remote_terminal: pwd error: {}; using ~, connection_id={}",
                        e,
                        connection_id
                    );
                    "~".to_string()
                }
                Err(_elapsed) => {
                    log::debug!(
                        "remote_terminal: pwd timed out after {:?}; using ~, connection_id={}",
                        REMOTE_PWD_PROBE_TIMEOUT,
                        connection_id
                    );
                    "~".to_string()
                }
            }
        };

        // broadcast for output, mpsc for commands to the owner task
        let (output_tx, output_rx) = broadcast::channel::<Vec<u8>>(1000);
        let (cmd_tx, mut cmd_rx) = mpsc::channel::<PtyCommand>(100);
        let (close_tx, mut close_rx) = watch::channel(false);
        let token = self.next_token.fetch_add(1, Ordering::Relaxed);

        let initial_cd = cwd.clone();

        let session = RemoteTerminalSession {
            workspace_id: None,
            id: session_id.clone(),
            name,
            connection_id: connection_id.to_string(),
            cwd,
            pid: None,
            status: SessionStatus::Active,
            exit_status: None,
            cols,
            rows,
            source: source.unwrap_or_default(),
            replay: Default::default(),
        };

        {
            let mut sessions = self.sessions.write().await;
            sessions.insert(session_id.clone(), session.clone());
        }
        {
            let mut tokens = self.session_tokens.write().await;
            tokens.insert(session_id.clone(), token);
        }
        {
            let mut handles = self.handles.write().await;
            handles.insert(
                session_id.clone(),
                ActiveHandle {
                    token,
                    output_tx: output_tx.clone(),
                    cmd_tx,
                    close_tx,
                },
            );
        }

        let mut writer = channel.inner.make_writer();

        let task_session_id = session_id.clone();
        let task_handles = self.handles.clone();
        let task_sessions = self.sessions.clone();
        let task_tokens = self.session_tokens.clone();

        tokio::spawn(async move {
            log::info!(
                "Remote PTY owner task started: session_id={}",
                task_session_id
            );

            // cd to workspace directory silently (avoid `/` default — some hosts block listing `/`)
            let mut aborted_by_close = false;
            if initial_cd != "/" && !initial_cd.is_empty() {
                let cd_arg = if initial_cd == "~" || initial_cd.starts_with("~/") {
                    initial_cd.clone()
                } else {
                    shell::escape_terminal_cwd(&initial_cd)
                };
                let cd_cmd = format!("cd {} && clear\n", cd_arg);
                tokio::select! {
                    biased;
                    _ = wait_for_close(&mut close_rx) => {
                        aborted_by_close = true;
                    }
                    res = timeout(REMOTE_SSH_IO_TIMEOUT, async {
                        writer.write_all(cd_cmd.as_bytes()).await?;
                        writer.flush().await
                    }) => {
                        if let Ok(Err(e)) = res {
                            log::warn!("Failed to cd to initial directory: {}", e);
                        } else if res.is_err() {
                            log::warn!("Timed out sending initial cd to remote PTY: session_id={}", task_session_id);
                        }
                    }
                }
            }

            if !aborted_by_close {
                loop {
                    tokio::select! {
                        biased; // prioritize cancellation & commands over reads to avoid starvation

                        _ = wait_for_close(&mut close_rx) => {
                            log::info!("PTY close signaled: session_id={}", task_session_id);
                            let _ = timeout(Duration::from_secs(1), channel.inner.eof()).await;
                            break;
                        }

                        cmd = cmd_rx.recv() => {
                            match cmd {
                                Some(PtyCommand::Write(data)) => {
                                    tokio::select! {
                                        biased;
                                        _ = wait_for_close(&mut close_rx) => {
                                            let _ = timeout(Duration::from_secs(1), channel.inner.eof()).await;
                                            break;
                                        }
                                        res = timeout(REMOTE_SSH_IO_TIMEOUT, async {
                                            writer.write_all(&data).await?;
                                            writer.flush().await
                                        }) => {
                                            match res {
                                                Ok(Err(e)) => log::warn!("PTY write failed: session_id={}, error={}", task_session_id, e),
                                                Err(_) => log::warn!("PTY write timed out: session_id={}", task_session_id),
                                                Ok(Ok(())) => {}
                                            }
                                        }
                                    }
                                }
                                Some(PtyCommand::Resize(cols, rows)) => {
                                    tokio::select! {
                                        biased;
                                        _ = wait_for_close(&mut close_rx) => {
                                            let _ = timeout(Duration::from_secs(1), channel.inner.eof()).await;
                                            break;
                                        }
                                        res = timeout(REMOTE_SSH_IO_TIMEOUT, channel.inner.window_change(cols, rows, 0, 0)) => {
                                            match res {
                                                Ok(Err(e)) => log::warn!("PTY resize failed: session_id={}, error={}", task_session_id, e),
                                                Err(_) => log::warn!("PTY resize timed out: session_id={}", task_session_id),
                                                Ok(Ok(())) => {}
                                            }
                                        }
                                    }
                                }
                                Some(PtyCommand::Close) | None => {
                                    log::info!("PTY close requested: session_id={}", task_session_id);
                                    let _ = timeout(Duration::from_secs(1), channel.inner.eof()).await;
                                    break;
                                }
                            }
                        }

                        event = channel.read_event() => match event {
                            PtyReadEvent::Data(data) => {
                                if task_tokens.read().await.get(&task_session_id).copied() == Some(token) {
                                    if let Some(session) = task_sessions.write().await.get_mut(&task_session_id) {
                                        session.replay.record_output(session.cols, session.rows, &String::from_utf8_lossy(&data));
                                    }
                                }
                                let _ = output_tx.send(data);
                            }
                            PtyReadEvent::End(_) => break,
                        }
                    }
                }
            } else {
                let _ = timeout(Duration::from_secs(1), channel.inner.eof()).await;
            }

            // EOF plus a report may precede the peer's CHANNEL_CLOSE.
            let _ = timeout(Duration::from_secs(1), channel.inner.close()).await;
            let exit_status = match channel.termination {
                PtyTermination::Status(code) => Some(code),
                _ => None,
            };
            // Clean up only if this owner task's generation token is still the active one,
            // so a close + recreate with the same session_id cannot have its new handle evicted.
            {
                let mut handles = task_handles.write().await;
                if handles
                    .get(&task_session_id)
                    .is_some_and(|h| h.token == token)
                {
                    handles.remove(&task_session_id);
                }
            }
            {
                let tokens = task_tokens.read().await;
                if tokens.get(&task_session_id).copied() == Some(token) {
                    let mut sessions = task_sessions.write().await;
                    if let Some(s) = sessions.get_mut(&task_session_id) {
                        s.exit_status = exit_status;
                        s.status = SessionStatus::Closed;
                    }
                }
            }
            log::info!(
                "Remote PTY owner task exited: session_id={}",
                task_session_id
            );
        });

        Ok(CreateSessionResult { session, output_rx })
    }

    #[allow(clippy::too_many_arguments)]
    async fn create_local_workspace_session(
        &self,
        session_id: String,
        name: String,
        connection_id: &str,
        cols: u16,
        rows: u16,
        cwd: String,
        source: SessionSource,
        (executable, args): (String, Vec<String>),
    ) -> anyhow::Result<CreateSessionResult> {
        let shell_type = ShellType::Custom(
            if executable == super::wsl::EXECUTABLE {
                "WSL"
            } else {
                "Docker"
            }
            .to_string(),
        );
        let shell_config = ShellConfig {
            executable,
            args,
            env: HashMap::new(),
            cwd: None,
            login: false,
        };
        let process_id = u32::from_le_bytes(
            uuid::Uuid::new_v4().as_bytes()[..4]
                .try_into()
                .expect("UUID prefix is four bytes"),
        );
        let spawned =
            spawn_pty(process_id, &shell_config, shell_type, cols, rows).map_err(|error| {
                anyhow::anyhow!("Failed to start local workspace terminal: {}", error)
            })?;

        let (output_tx, output_rx) = broadcast::channel::<Vec<u8>>(1000);
        let (cmd_tx, mut cmd_rx) = mpsc::channel::<PtyCommand>(100);
        let (close_tx, mut close_rx) = watch::channel(false);
        let token = self.next_token.fetch_add(1, Ordering::Relaxed);
        let pid = Some(spawned.info.pid);
        let mut events = spawned.events;
        let writer = spawned.writer;
        let controller = spawned.controller;
        let session = RemoteTerminalSession {
            workspace_id: None,
            id: session_id.clone(),
            name,
            connection_id: connection_id.to_string(),
            cwd,
            pid,
            status: SessionStatus::Active,
            exit_status: None,
            cols,
            rows,
            source,
            replay: Default::default(),
        };
        self.sessions
            .write()
            .await
            .insert(session_id.clone(), session.clone());
        self.session_tokens
            .write()
            .await
            .insert(session_id.clone(), token);
        self.handles.write().await.insert(
            session_id.clone(),
            ActiveHandle {
                token,
                output_tx: output_tx.clone(),
                cmd_tx,
                close_tx,
            },
        );

        let task_handles = self.handles.clone();
        let task_sessions = self.sessions.clone();
        let task_tokens = self.session_tokens.clone();
        tokio::spawn(async move {
            let mut exit_status: Option<u32> = None;
            loop {
                tokio::select! {
                    biased;
                    _ = wait_for_close(&mut close_rx) => {
                        let _ = controller.shutdown(true).await;
                        break;
                    }
                    command = cmd_rx.recv() => {
                        match command {
                            Some(PtyCommand::Write(data)) => {
                                if writer.write(&data).await.is_err() {
                                    break;
                                }
                            }
                            Some(PtyCommand::Resize(cols, rows)) => {
                                let _ = controller.resize(cols as u16, rows as u16).await;
                            }
                            Some(PtyCommand::Close) | None => {
                                let _ = controller.shutdown(true).await;
                                break;
                            }
                        }
                    }
                    event = events.recv() => {
                        match event {
                            Some(PtyEvent::Data(data)) => {
                                if task_tokens.read().await.get(&session_id).copied() == Some(token) {
                                    if let Some(session) = task_sessions.write().await.get_mut(&session_id) {
                                        session.replay.record_output(session.cols, session.rows, &String::from_utf8_lossy(&data));
                                    }
                                }
                                let _ = output_tx.send(data);
                            }
                            Some(PtyEvent::Exit { exit_code }) => {
                                exit_status = exit_code;
                                break;
                            }
                            None => break,
                            Some(_) => {}
                        }
                    }
                }
            }
            {
                let mut handles = task_handles.write().await;
                if handles.get(&session_id).is_some_and(|h| h.token == token) {
                    handles.remove(&session_id);
                }
            }
            if task_tokens.read().await.get(&session_id).copied() == Some(token) {
                if let Some(session) = task_sessions.write().await.get_mut(&session_id) {
                    session.exit_status = exit_status;
                    session.status = SessionStatus::Closed;
                }
            }
        });

        Ok(CreateSessionResult { session, output_rx })
    }

    pub async fn set_workspace_id(&self, session_id: &str, workspace_id: Option<String>) {
        if let Some(session) = self.sessions.write().await.get_mut(session_id) {
            session.workspace_id = workspace_id;
        }
    }

    pub async fn get_session(&self, session_id: &str) -> Option<RemoteTerminalSession> {
        self.sessions.read().await.get(session_id).cloned()
    }

    pub async fn replay_cursor(&self, session_id: &str) -> Option<u64> {
        self.sessions
            .read()
            .await
            .get(session_id)
            .map(|session| session.replay.cursor())
    }

    pub async fn replay_page(
        &self,
        session_id: &str,
        after: u64,
        max_bytes: usize,
    ) -> Option<terminal_core::session::TerminalReplayPage> {
        self.sessions.read().await.get(session_id).map(|session| {
            session
                .replay
                .page(after, max_bytes, session.cols, session.rows)
        })
    }

    pub async fn list_sessions(&self) -> Vec<RemoteTerminalSession> {
        self.sessions
            .read()
            .await
            .values()
            .filter(|s| s.status != SessionStatus::Closed)
            .cloned()
            .collect()
    }

    pub async fn write(&self, session_id: &str, data: &[u8]) -> anyhow::Result<()> {
        let cmd_tx = {
            let handles = self.handles.read().await;
            handles
                .get(session_id)
                .map(|handle| handle.cmd_tx.clone())
                .context("Session not found or PTY not active")?
        };
        cmd_tx
            .send(PtyCommand::Write(data.to_vec()))
            .await
            .map_err(|_| anyhow::anyhow!("PTY task has exited"))
    }

    /// Run a captured command on the session's SSH target and initial directory.
    /// Interactive shell state is accessed through `write`, not a separate exec channel.
    pub async fn execute(
        &self,
        session_id: &str,
        command: &str,
        timeout_ms: Option<u64>,
    ) -> anyhow::Result<terminal_core::ExecuteCommandResponse> {
        let session = self
            .get_session(session_id)
            .await
            .context("Terminal session is unavailable")?;
        let ssh = self
            .ssh_manager
            .read()
            .await
            .clone()
            .context("SSH manager is unavailable")?;
        let script = if session.cwd == "~" {
            command.to_string()
        } else {
            format!(
                "cd -- {} && {}",
                crate::remote_ssh::shell_quote_posix(&session.cwd),
                command
            )
        };
        let result = ssh
            .execute_command_with_options(
                &session.connection_id,
                &script,
                crate::remote_ssh::types::SSHCommandOptions {
                    timeout_ms,
                    cancellation_token: None,
                },
            )
            .await?;
        if result.interrupted {
            anyhow::bail!("Remote terminal command was interrupted; its effects may have occurred");
        }
        Ok(terminal_core::ExecuteCommandResponse {
            command: command.to_string(),
            command_id: uuid::Uuid::new_v4().to_string(),
            output: if result.stderr.is_empty() {
                result.stdout
            } else {
                format!("{}\n{}", result.stdout, result.stderr)
            },
            exit_code: (!result.timed_out).then_some(result.exit_code),
            completion_reason: if result.timed_out {
                terminal_core::CommandCompletionReason::TimedOut
            } else {
                terminal_core::CommandCompletionReason::Completed
            },
        })
    }

    pub async fn resize(&self, session_id: &str, cols: u16, rows: u16) -> anyhow::Result<()> {
        if cols == 0 || rows == 0 {
            anyhow::bail!("Terminal dimensions must be positive");
        }
        let sender = self
            .handles
            .read()
            .await
            .get(session_id)
            .map(|handle| handle.cmd_tx.clone())
            .context("Session not found or PTY not active")?;
        sender
            .send(PtyCommand::Resize(cols as u32, rows as u32))
            .await
            .map_err(|_| anyhow::anyhow!("PTY task has exited"))?;
        if let Some(session) = self.sessions.write().await.get_mut(session_id) {
            session.cols = cols;
            session.rows = rows;
            session.replay.record_resize(cols, rows);
        }
        Ok(())
    }

    pub async fn close_session(&self, session_id: &str) -> anyhow::Result<()> {
        // Signal close via watch channel (never blocks even if cmd_rx is full or SSH write is stalled)
        // and remove the handle immediately so a recreated session with the same ID starts clean.
        let handle = {
            let mut handles = self.handles.write().await;
            handles.remove(session_id)
        };
        if let Some(handle) = handle {
            let _ = handle.close_tx.send(true);
            let _ = handle.cmd_tx.try_send(PtyCommand::Close);
        }
        // Also remove from sessions and token maps immediately so it disappears from list
        {
            let mut tokens = self.session_tokens.write().await;
            tokens.remove(session_id);
        }
        {
            let mut sessions = self.sessions.write().await;
            sessions.remove(session_id);
        }
        Ok(())
    }

    pub async fn is_pty_active(&self, session_id: &str) -> bool {
        self.handles.read().await.contains_key(session_id)
    }

    pub async fn subscribe_output(
        &self,
        session_id: &str,
    ) -> anyhow::Result<broadcast::Receiver<Vec<u8>>> {
        let handles = self.handles.read().await;
        let handle = handles
            .get(session_id)
            .context("Session not found or PTY not active")?;
        Ok(handle.output_tx.subscribe())
    }
}

impl Clone for RemoteTerminalManager {
    fn clone(&self) -> Self {
        Self {
            sessions: self.sessions.clone(),
            session_tokens: self.session_tokens.clone(),
            ssh_manager: self.ssh_manager.clone(),
            handles: self.handles.clone(),
            next_token: self.next_token.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote_ssh::types::{SSHAuthMethod, SSHConnectionConfig};
    use russh::{
        server::{self, Auth, Session},
        ChannelId, CryptoVec,
    };
    use russh_keys::key::KeyPair;
    use tokio::net::TcpListener;

    // Real authenticated SSH packets, never an OS login or shell. The peer
    // follows a fixed protocol so both legal exit orderings are deterministic.
    struct WirePeer {
        password: String,
    }

    #[async_trait::async_trait]
    impl server::Handler for WirePeer {
        type Error = russh::Error;

        async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
            Ok(if user == "pty-test" && password == self.password {
                Auth::Accept
            } else {
                Auth::Reject {
                    proceed_with_methods: None,
                }
            })
        }

        async fn channel_open_session(
            &mut self,
            _: russh::Channel<server::Msg>,
            _: &mut Session,
        ) -> Result<bool, Self::Error> {
            Ok(true)
        }

        async fn exec_request(
            &mut self,
            ch: ChannelId,
            _: &[u8],
            s: &mut Session,
        ) -> Result<(), Self::Error> {
            // Connection manager's server metadata probe.
            s.channel_success(ch);
            s.data(
                ch,
                CryptoVec::from_slice(b"Linux\nfixture\n/home/fixture\n"),
            );
            s.exit_status_request(ch, 0);
            s.eof(ch);
            s.close(ch);
            Ok(())
        }

        async fn pty_request(
            &mut self,
            ch: ChannelId,
            _: &str,
            _: u32,
            _: u32,
            _: u32,
            _: u32,
            _: &[(russh::Pty, u32)],
            s: &mut Session,
        ) -> Result<(), Self::Error> {
            s.channel_success(ch);
            Ok(())
        }
        async fn shell_request(
            &mut self,
            ch: ChannelId,
            s: &mut Session,
        ) -> Result<(), Self::Error> {
            s.channel_success(ch);
            Ok(())
        }
        async fn data(
            &mut self,
            ch: ChannelId,
            data: &[u8],
            s: &mut Session,
        ) -> Result<(), Self::Error> {
            match data {
                b"half-close" => s.eof(ch),
                b"status-first" => {
                    s.exit_status_request(ch, u32::MAX);
                    s.data(ch, CryptoVec::from_slice(b"stdout tail"));
                    s.extended_data(ch, 1, CryptoVec::from_slice(b"stderr tail"));
                    s.close(ch);
                }
                b"no-report" => {
                    s.eof(ch);
                    s.close(ch);
                }
                b"zero" => {
                    s.eof(ch);
                    s.exit_status_request(ch, 0);
                    s.close(ch);
                }
                b"signal" => {
                    s.exit_signal_request(ch, russh::Sig::TERM, false, "", "");
                    s.eof(ch);
                    s.close(ch);
                }
                _ => panic!("unexpected wire fixture input"),
            }
            Ok(())
        }
        async fn window_change_request(
            &mut self,
            ch: ChannelId,
            _: u32,
            _: u32,
            _: u32,
            _: u32,
            s: &mut Session,
        ) -> Result<(), Self::Error> {
            // Deliberately issued *after* EOF on this channel.
            s.exit_status_request(ch, 37);
            s.close(ch);
            Ok(())
        }
    }

    #[tokio::test]
    async fn native_pty_reports_survive_eof_cancelled_reads_and_trailing_output() {
        timeout(Duration::from_secs(20), async {
            let temp = tempfile::tempdir().unwrap();
            let ssh = SSHConnectionManager::new(temp.path().into());
            let socket = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            let port = socket.local_addr().unwrap().port();
            let key = KeyPair::generate_ed25519().unwrap();
            ssh.add_known_host("127.0.0.1".into(), port, &key.clone_public_key().unwrap())
                .await
                .unwrap();
            let config = Arc::new(server::Config {
                keys: vec![key],
                ..Default::default()
            });
            let password = uuid::Uuid::new_v4().to_string();
            let peer = WirePeer {
                password: password.clone(),
            };
            let server = tokio::spawn(async move {
                let (stream, _) = socket.accept().await.unwrap();
                let _ = server::run_stream(config, stream, peer)
                    .await
                    .unwrap()
                    .await;
            });
            let id = "pty-wire";
            let connected = ssh
                .connect(SSHConnectionConfig {
                    id: id.into(),
                    name: "PTY test".into(),
                    host: "127.0.0.1".into(),
                    port,
                    username: "pty-test".into(),
                    auth: SSHAuthMethod::Password { password },
                    default_workspace: None,
                    proxy_jump: None,
                    proxy_command: None,
                    container: None,
                    wsl: None,
                    options: Default::default(),
                })
                .await
                .unwrap();
            assert!(connected.success);

            let pty = ssh.open_pty(id, 80, 24).await.unwrap();
            pty.write(b"half-close").await.unwrap();
            // Just as daemon select! cancels read to service a resize.
            assert!(timeout(Duration::from_millis(50), pty.read_event())
                .await
                .is_err());
            pty.resize(100, 30).await.unwrap();
            assert_eq!(
                pty.read_event().await,
                PtyReadEvent::End(PtyTermination::Status(37))
            );
            pty.close().await.unwrap();

            let pty = ssh.open_pty(id, 80, 24).await.unwrap();
            pty.write(b"status-first").await.unwrap();
            assert_eq!(pty.read().await.unwrap().unwrap(), b"stdout tail");
            assert_eq!(pty.read().await.unwrap().unwrap(), b"stderr tail");
            assert_eq!(pty.read().await.unwrap(), None);
            assert_eq!(
                pty.read_event().await,
                PtyReadEvent::End(PtyTermination::Status(u32::MAX))
            );
            pty.close().await.unwrap();

            for (command, expected) in [
                ("no-report", PtyTermination::Unreported),
                ("zero", PtyTermination::Status(0)),
                ("signal", PtyTermination::Signal),
            ] {
                let pty = ssh.open_pty(id, 80, 24).await.unwrap();
                pty.write(command.as_bytes()).await.unwrap();
                assert_eq!(pty.read_event().await, PtyReadEvent::End(expected));
                pty.close().await.unwrap();
            }

            // The service-level terminal owner uses the same decoder and
            // publishes its observed status before dropping the output sender.
            let manager = RemoteTerminalManager::new(ssh.clone());
            let mut terminal = manager
                .create_session(None, None, id, 80, 24, Some("/"), None)
                .await
                .unwrap();
            let sid = &terminal.session.id;
            manager.write(sid, b"status-first").await.unwrap();
            assert_eq!(terminal.output_rx.recv().await.unwrap(), b"stdout tail");
            assert_eq!(terminal.output_rx.recv().await.unwrap(), b"stderr tail");
            assert!(matches!(
                terminal.output_rx.recv().await,
                Err(broadcast::error::RecvError::Closed)
            ));
            let ended = manager.get_session(sid).await.unwrap();
            assert_eq!(ended.status, SessionStatus::Closed);
            assert_eq!(ended.exit_status, Some(u32::MAX));
            assert!(!manager.is_pty_active(sid).await);
            manager.close_session(sid).await.unwrap();

            let last = ssh.open_pty(id, 80, 24).await.unwrap();
            last.write(b"half-close").await.unwrap();
            assert!(timeout(Duration::from_millis(50), last.read_event())
                .await
                .is_err());
            let (end, disconnected) = tokio::join!(last.read_event(), ssh.disconnect(id));
            disconnected.unwrap();
            assert_eq!(end, PtyReadEvent::End(PtyTermination::Unreported));
            server.await.unwrap();
        })
        .await
        .expect("PTY wire regression timed out");
    }
}
