//! Interactive terminal session management and shell execution JSON-RPC command
//! pack for `flint-daemon`.
//!
//! Wire contracts mirror:
//! - `src/apps/desktop/src/api/terminal_api.rs`
//! - `src/web-ui/src/tools/terminal/services/TerminalService.ts`
//! - `src/web-ui/src/tools/terminal/services/PeerTerminalReplay.ts`
//! - `src/web-ui/src/tools/terminal/types/session.ts`
//! - `src/crates/services/terminal/src/events.rs`
//! - `src/crates/services/terminal/src/session/replay.rs`

use crate::config::unwrap_request;
use crate::workspace::WorkspaceStore;
use crate::{DaemonEventBus, DaemonRouter};
use chrono::Utc;
use openbitfun_core::service::remote_ssh::remote_terminal::{
    PtyReadEvent as SshPtyEvent, PtyTermination,
};
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot, Mutex, Notify};
use tokio::time::timeout;
use uuid::Uuid;

/// Host event channel emitted for all terminal lifecycle and output updates.
pub const TERMINAL_EVENT_NAME: &str = "terminal_event";
/// PeerTerminalReplay-compatible incremental output hint event.
pub const TERMINAL_OUTPUT_EVENT_NAME: &str = "terminal-output";
/// PeerTerminalReplay-compatible PTY exit lifecycle event.
pub const TERMINAL_EXIT_EVENT_NAME: &str = "terminal-exit";
/// PeerTerminalReplay-compatible PTY session closed event.
pub const TERMINAL_CLOSED_EVENT_NAME: &str = "terminal-closed";

const DEFAULT_COLS: u16 = 80;
const DEFAULT_ROWS: u16 = 24;
const DEFAULT_EXECUTE_TIMEOUT_MS: u64 = 30_000;
const MAX_REPLAY_BYTES: usize = 4 * 1024 * 1024;
const MAX_REPLAY_EVENTS: usize = 2_000;
const INCREMENTAL_HISTORY_LIMIT: usize = 64 * 1024;
const GRACEFUL_CLOSE_WAIT: Duration = Duration::from_millis(200);
const KILL_EXIT_WAIT: Duration = Duration::from_millis(500);
const STREAM_DRAIN_WAIT: Duration = Duration::from_millis(250);
const READ_CHUNK_SIZE: usize = 4096;
const PTY_CHANNEL_CAPACITY: usize = 256;
const MAX_OSC_SEQUENCE_BYTES: usize = 16 * 1024;
const MAX_RETAINED_EXITED_SESSIONS: usize = 32;
const EXITED_SESSION_MAX_AGE_MS: i64 = 10 * 60 * 1000;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

// ─── Shell Types & Discovery ─────────────────────────────────────────────────

/// Supported local shell families.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ShellType {
    Bash,
    Zsh,
    Fish,
    PowerShell,
    PowerShellCore,
    Cmd,
    Sh,
    Ksh,
    Csh,
    Custom(String),
}

impl ShellType {
    /// Parses a shell type name (case-insensitive).
    pub fn parse(raw: &str) -> Option<Self> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return None;
        }
        match trimmed.to_ascii_lowercase().as_str() {
            "powershell" | "windows-powershell" => Some(Self::PowerShell),
            "powershellcore" | "pwsh" | "powershell7" | "powershell-core" => {
                Some(Self::PowerShellCore)
            }
            "cmd" | "cmd.exe" | "command-prompt" => Some(Self::Cmd),
            "bash" | "gitbash" | "git-bash" => Some(Self::Bash),
            "zsh" => Some(Self::Zsh),
            "fish" => Some(Self::Fish),
            "sh" => Some(Self::Sh),
            "ksh" => Some(Self::Ksh),
            "csh" | "tcsh" => Some(Self::Csh),
            _ => None,
        }
    }

    /// Infers a `ShellType` from an executable path or basename.
    pub fn from_executable(path: &str) -> Self {
        let stem = Path::new(path)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(path)
            .to_ascii_lowercase();
        match stem.as_str() {
            "bash" => Self::Bash,
            "zsh" => Self::Zsh,
            "fish" => Self::Fish,
            "powershell" => Self::PowerShell,
            "pwsh" => Self::PowerShellCore,
            "cmd" => Self::Cmd,
            "sh" | "dash" | "ash" => Self::Sh,
            "ksh" => Self::Ksh,
            "csh" | "tcsh" => Self::Csh,
            _ => Self::Custom(stem),
        }
    }

    /// Human-readable display name shown in UI shell pickers.
    pub fn display_name(&self) -> &str {
        match self {
            #[cfg(windows)]
            Self::Bash => "Git Bash",
            #[cfg(not(windows))]
            Self::Bash => "Bash",
            Self::Zsh => "Zsh",
            Self::Fish => "Fish",
            Self::PowerShell => "Windows PowerShell",
            Self::PowerShellCore => "PowerShell 7",
            Self::Cmd => "Command Prompt",
            Self::Sh => "sh",
            Self::Ksh => "Ksh",
            Self::Csh => "Csh",
            Self::Custom(name) => name.as_str(),
        }
    }

    /// Wire string matching desktop `format!("{:?}", shell_type)`.
    pub fn wire_name(&self) -> String {
        match self {
            Self::Bash => "Bash".to_string(),
            Self::Zsh => "Zsh".to_string(),
            Self::Fish => "Fish".to_string(),
            Self::PowerShell => "PowerShell".to_string(),
            Self::PowerShellCore => "PowerShellCore".to_string(),
            Self::Cmd => "Cmd".to_string(),
            Self::Sh => "Sh".to_string(),
            Self::Ksh => "Ksh".to_string(),
            Self::Csh => "Csh".to_string(),
            Self::Custom(name) => name.clone(),
        }
    }

    fn id_prefix(&self) -> &str {
        match self {
            Self::Bash => "bash",
            Self::Zsh => "zsh",
            Self::Fish => "fish",
            Self::PowerShell => "powershell",
            Self::PowerShellCore => "pwsh",
            Self::Cmd => "cmd",
            Self::Sh => "sh",
            Self::Ksh => "ksh",
            Self::Csh => "csh",
            Self::Custom(name) => name.as_str(),
        }
    }
}

/// Discovered local shell descriptor matching `ShellInfo` in `session.ts` & `terminal_api.rs`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellInfo {
    pub id: String,
    pub shell_type: String,
    pub name: String,
    pub path: String,
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub discovery_source: Option<String>,
    pub available: bool,
}

fn fnv1a_64(input: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in input.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(metadata) = fs::metadata(path) else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    }

    #[cfg(not(unix))]
    {
        true
    }
}

fn normalize_shell_key(path: &Path) -> String {
    let canonical = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let rendered = canonical.to_string_lossy().into_owned();
    #[cfg(windows)]
    {
        rendered.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        rendered
    }
}

fn make_shell_info(
    shell_type: &ShellType,
    path: PathBuf,
    discovery_source: &'static str,
) -> ShellInfo {
    let path_str = path.to_string_lossy().into_owned();
    let key = normalize_shell_key(&path);
    ShellInfo {
        id: format!("{}-{:016x}", shell_type.id_prefix(), fnv1a_64(&key)),
        shell_type: shell_type.wire_name(),
        name: shell_type.display_name().to_string(),
        path: path_str,
        version: None,
        discovery_source: Some(discovery_source.to_string()),
        available: true,
    }
}

fn find_in_path(names: &[&str]) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let Some(path_env) = std::env::var_os("PATH") else {
        return found;
    };
    for dir in std::env::split_paths(&path_env) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        for name in names {
            let candidate = dir.join(name);
            if is_executable_file(&candidate) {
                found.push(candidate);
            }
        }
    }
    found
}

fn push_shell_if_new(
    shells: &mut Vec<ShellInfo>,
    seen: &mut HashSet<String>,
    shell_type: ShellType,
    path: PathBuf,
    discovery_source: &'static str,
) -> bool {
    if !is_executable_file(&path) {
        return false;
    }
    let key = normalize_shell_key(&path);
    if seen.insert(key) {
        shells.push(make_shell_info(&shell_type, path, discovery_source));
        return true;
    }
    false
}

/// Returns true when a Windows `bash.exe` candidate points to the WSL
/// compatibility launcher or a Microsoft Store execution alias rather than Git Bash.
#[cfg(any(windows, test))]
fn is_windows_wsl_bash_path(path: &Path) -> bool {
    let normalized = path
        .to_string_lossy()
        .replace('\\', "/")
        .to_ascii_lowercase();
    normalized
        .split('/')
        .any(|segment| matches!(segment, "system32" | "syswow64" | "windowsapps"))
}

/// Selects at most one Git Bash executable from prioritized Windows candidates,
/// skipping WSL launchers (`System32`, `SysWOW64`, `WindowsApps`) and avoiding
/// duplicate entries for `Git\bin\bash.exe` vs `Git\usr\bin\bash.exe`.
#[cfg(any(windows, test))]
fn select_windows_git_bash(
    candidates: impl IntoIterator<Item = (PathBuf, &'static str)>,
    is_exec: impl Fn(&Path) -> bool,
) -> Option<(PathBuf, &'static str)> {
    candidates
        .into_iter()
        .find(|(path, _)| !is_windows_wsl_bash_path(path) && is_exec(path))
}

#[cfg(windows)]
fn push_first_valid_shell(
    shells: &mut Vec<ShellInfo>,
    seen: &mut HashSet<String>,
    shell_type: ShellType,
    candidates: impl IntoIterator<Item = (PathBuf, &'static str)>,
) {
    for (path, source) in candidates {
        if push_shell_if_new(shells, seen, shell_type.clone(), path, source) {
            break;
        }
    }
}

/// Detects available shells on the current host OS in priority order.
pub fn detect_available_shells() -> Vec<ShellInfo> {
    let mut shells = Vec::new();
    let mut seen = HashSet::new();

    #[cfg(windows)]
    {
        // 1. PowerShell 7 (pwsh)
        let mut pwsh_candidates: Vec<(PathBuf, &'static str)> = find_in_path(&["pwsh.exe", "pwsh"])
            .into_iter()
            .map(|path| (path, "path"))
            .collect();
        for env_key in ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"] {
            if let Some(root) = std::env::var_os(env_key) {
                pwsh_candidates.push((
                    PathBuf::from(root)
                        .join("PowerShell")
                        .join("7")
                        .join("pwsh.exe"),
                    "systemInstall",
                ));
            }
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            let local_path = PathBuf::from(local);
            pwsh_candidates.push((
                local_path
                    .join("Programs")
                    .join("PowerShell")
                    .join("7")
                    .join("pwsh.exe"),
                "userInstall",
            ));
            pwsh_candidates.push((
                local_path
                    .join("Microsoft")
                    .join("WindowsApps")
                    .join("pwsh.exe"),
                "windowsAppExecutionAlias",
            ));
        }
        push_first_valid_shell(
            &mut shells,
            &mut seen,
            ShellType::PowerShellCore,
            pwsh_candidates,
        );

        // 2. Windows PowerShell
        let mut powershell_candidates = Vec::new();
        if let Some(sysroot) = std::env::var_os("SYSTEMROOT") {
            powershell_candidates.push((
                PathBuf::from(sysroot)
                    .join("System32")
                    .join("WindowsPowerShell")
                    .join("v1.0")
                    .join("powershell.exe"),
                "systemInstall",
            ));
        }
        powershell_candidates.extend(
            find_in_path(&["powershell.exe"])
                .into_iter()
                .map(|path| (path, "path")),
        );
        push_first_valid_shell(
            &mut shells,
            &mut seen,
            ShellType::PowerShell,
            powershell_candidates,
        );

        // 3. Command Prompt (cmd.exe)
        let mut cmd_candidates = Vec::new();
        if let Some(comspec) = std::env::var_os("COMSPEC") {
            cmd_candidates.push((PathBuf::from(comspec), "systemInstall"));
        }
        if let Some(sysroot) = std::env::var_os("SYSTEMROOT") {
            cmd_candidates.push((
                PathBuf::from(sysroot).join("System32").join("cmd.exe"),
                "systemInstall",
            ));
        }
        cmd_candidates.extend(
            find_in_path(&["cmd.exe"])
                .into_iter()
                .map(|path| (path, "path")),
        );
        push_first_valid_shell(&mut shells, &mut seen, ShellType::Cmd, cmd_candidates);

        // 4. Git Bash (pick at most one valid non-WSL Git Bash executable;
        //    prefer Git\bin\bash.exe over Git\usr\bin\bash.exe and exclude
        //    WSL's System32 / SysWOW64 / WindowsApps bash.exe launchers).
        let mut git_bash_candidates: Vec<(PathBuf, &'static str)> = Vec::new();
        for git_path in find_in_path(&["git.exe"]) {
            if let Some(parent) = git_path.parent() {
                if parent
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| {
                        name.eq_ignore_ascii_case("cmd") || name.eq_ignore_ascii_case("bin")
                    })
                {
                    if let Some(install) = parent.parent() {
                        git_bash_candidates.push((install.join("bin").join("bash.exe"), "path"));
                        git_bash_candidates
                            .push((install.join("usr").join("bin").join("bash.exe"), "path"));
                    }
                }
            }
        }
        for env_key in ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"] {
            if let Some(root) = std::env::var_os(env_key) {
                let root_path = PathBuf::from(root);
                git_bash_candidates.push((
                    root_path.join("Git").join("bin").join("bash.exe"),
                    "systemInstall",
                ));
                git_bash_candidates.push((
                    root_path
                        .join("Git")
                        .join("usr")
                        .join("bin")
                        .join("bash.exe"),
                    "systemInstall",
                ));
            }
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            let git_root = PathBuf::from(local).join("Programs").join("Git");
            git_bash_candidates.push((git_root.join("bin").join("bash.exe"), "userInstall"));
            git_bash_candidates.push((
                git_root.join("usr").join("bin").join("bash.exe"),
                "userInstall",
            ));
        }
        if let Some(user) = std::env::var_os("USERPROFILE") {
            let apps = PathBuf::from(user).join("scoop").join("apps");
            git_bash_candidates.push((
                apps.join("git")
                    .join("current")
                    .join("bin")
                    .join("bash.exe"),
                "packageManager",
            ));
            git_bash_candidates.push((
                apps.join("git")
                    .join("current")
                    .join("usr")
                    .join("bin")
                    .join("bash.exe"),
                "packageManager",
            ));
            git_bash_candidates.push((
                apps.join("git-with-openssh")
                    .join("current")
                    .join("bin")
                    .join("bash.exe"),
                "packageManager",
            ));
        }
        git_bash_candidates.extend(
            find_in_path(&["bash.exe"])
                .into_iter()
                .map(|path| (path, "path")),
        );
        if let Some((path, source)) =
            select_windows_git_bash(git_bash_candidates, is_executable_file)
        {
            push_shell_if_new(&mut shells, &mut seen, ShellType::Bash, path, source);
        }
    }

    #[cfg(not(windows))]
    {
        // 1. User's configured $SHELL takes top priority.
        if let Some(env_shell) = std::env::var_os("SHELL").filter(|v| !v.is_empty()) {
            let shell_path = PathBuf::from(env_shell);
            let shell_type = ShellType::from_executable(&shell_path.to_string_lossy());
            push_shell_if_new(&mut shells, &mut seen, shell_type, shell_path, "env");
        }

        // 2. Standard POSIX/Unix shells via PATH and well-known system directories.
        let candidates: [(&str, ShellType); 7] = [
            ("zsh", ShellType::Zsh),
            ("bash", ShellType::Bash),
            ("fish", ShellType::Fish),
            ("sh", ShellType::Sh),
            ("pwsh", ShellType::PowerShellCore),
            ("ksh", ShellType::Ksh),
            ("csh", ShellType::Csh),
        ];
        let system_dirs = ["/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"];

        for (binary, shell_type) in candidates {
            for path in find_in_path(&[binary]) {
                push_shell_if_new(&mut shells, &mut seen, shell_type.clone(), path, "path");
            }
            for dir in system_dirs {
                let candidate = Path::new(dir).join(binary);
                push_shell_if_new(
                    &mut shells,
                    &mut seen,
                    shell_type.clone(),
                    candidate,
                    "systemInstall",
                );
            }
        }
    }

    shells
}

fn resolve_shell(
    shell_id: Option<&str>,
    shell_type: Option<&str>,
) -> Result<(ShellType, String), String> {
    let discovered = detect_available_shells();

    if let Some(id) = shell_id.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(found) = discovered.iter().find(|shell| shell.id == id) {
            let kind = ShellType::parse(&found.shell_type)
                .unwrap_or_else(|| ShellType::from_executable(&found.path));
            return Ok((kind, found.path.clone()));
        }
        return Err(format!("Unknown terminal shell ID '{id}'"));
    }

    if let Some(requested) = shell_type.map(str::trim).filter(|s| !s.is_empty()) {
        // Accept direct executable paths when explicitly specified.
        let requested_path = Path::new(requested);
        if (requested_path.is_absolute() || requested.contains('/') || requested.contains('\\'))
            && is_executable_file(requested_path)
        {
            return Ok((ShellType::from_executable(requested), requested.to_string()));
        }

        let target = ShellType::parse(requested)
            .ok_or_else(|| format!("Unsupported shell type '{requested}'"))?;
        let target_wire = target.wire_name();

        if let Some(found) = discovered
            .iter()
            .find(|shell| shell.shell_type.eq_ignore_ascii_case(&target_wire))
        {
            return Ok((target, found.path.clone()));
        }

        return Err(format!(
            "Requested shell '{}' is not available on this system",
            target.display_name()
        ));
    }

    if let Some(first) = discovered.into_iter().next() {
        let kind = ShellType::parse(&first.shell_type)
            .unwrap_or_else(|| ShellType::from_executable(&first.path));
        return Ok((kind, first.path));
    }

    #[cfg(windows)]
    {
        Ok((ShellType::Cmd, "cmd.exe".to_string()))
    }
    #[cfg(not(windows))]
    {
        Ok((ShellType::Sh, "/bin/sh".to_string()))
    }
}

// ─── Wire DTOs & Events ──────────────────────────────────────────────────────

/// Snapshot of the workspace owning a host terminal request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostTerminalWorkspaceTarget {
    #[serde(alias = "root_path")]
    pub root_path: String,
    #[serde(default, alias = "connection_id")]
    pub connection_id: Option<String>,
}

/// Request payload for `terminal_create`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionRequest {
    #[serde(default, alias = "workspace_id")]
    pub workspace_id: Option<String>,
    #[serde(
        default,
        alias = "host_workspace_target",
        skip_serializing_if = "Option::is_none"
    )]
    pub host_workspace_target: Option<HostTerminalWorkspaceTarget>,
    #[serde(default, alias = "session_id")]
    pub session_id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default, alias = "shell_type", alias = "shell")]
    pub shell_type: Option<String>,
    #[serde(default, alias = "shell_id")]
    pub shell_id: Option<String>,
    #[serde(default, alias = "working_directory", alias = "cwd")]
    pub working_directory: Option<String>,
    #[serde(default, alias = "connection_id")]
    pub connection_id: Option<String>,
    #[serde(default)]
    pub env: Option<HashMap<String, String>>,
    #[serde(default)]
    pub cols: Option<u16>,
    #[serde(default)]
    pub rows: Option<u16>,
    #[serde(default)]
    pub source: Option<String>,
}

/// Wire snapshot of a terminal session returned by `terminal_create`, `terminal_get`, `terminal_list`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    pub id: String,
    pub name: String,
    pub shell_type: String,
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initial_cwd: Option<String>,
    pub pid: Option<u32>,
    pub status: String,
    pub cols: u16,
    pub rows: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<String>,
    pub source: String,
}

/// Runtime metrics tracked for an active terminal session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSessionMetrics {
    pub exit_code: Option<i64>,
    pub acknowledged_chars: usize,
    pub history_bytes: usize,
    pub cursor: u64,
}

/// Request payload for `terminal_write`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteRequest {
    #[serde(alias = "session_id", alias = "id")]
    pub session_id: String,
    pub data: String,
}

/// Request payload for `terminal_resize`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResizeRequest {
    #[serde(alias = "session_id", alias = "id")]
    pub session_id: String,
    pub cols: u16,
    pub rows: u16,
}

/// Request payload for `terminal_close` and `terminal_kill`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloseSessionRequest {
    #[serde(alias = "session_id", alias = "id")]
    pub session_id: String,
    #[serde(default)]
    pub immediate: Option<bool>,
}

/// Request payload for `terminal_signal` and `terminal_send_signal`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignalRequest {
    #[serde(alias = "session_id", alias = "id")]
    pub session_id: String,
    pub signal: String,
}

/// Request payload for `terminal_ack` and `terminal_acknowledge_data`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcknowledgeRequest {
    #[serde(alias = "session_id", alias = "id")]
    pub session_id: String,
    #[serde(default, alias = "char_count")]
    pub char_count: usize,
}

/// Request payload for `terminal_execute` and `terminal_execute_command`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecuteCommandRequest {
    #[serde(
        default,
        alias = "connection_id",
        skip_serializing_if = "Option::is_none"
    )]
    pub connection_id: Option<String>,
    #[serde(default, alias = "session_id", alias = "id")]
    pub session_id: Option<String>,
    pub command: String,
    #[serde(default, alias = "timeout_ms")]
    pub timeout_ms: Option<u64>,
    #[serde(default, alias = "prevent_history")]
    pub prevent_history: Option<bool>,
    #[serde(default, alias = "working_directory")]
    pub cwd: Option<String>,
    #[serde(default, alias = "shell_type", alias = "shell")]
    pub shell_type: Option<String>,
    #[serde(default, alias = "shell_id")]
    pub shell_id: Option<String>,
    #[serde(default)]
    pub env: Option<HashMap<String, String>>,
}

/// Response payload for `terminal_execute` and `terminal_execute_command`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecuteCommandResponse {
    pub command: String,
    pub command_id: String,
    pub output: String,
    pub exit_code: Option<i32>,
    pub completion_reason: String,
}

/// Request payload for `terminal_send_command`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendCommandRequest {
    #[serde(alias = "session_id", alias = "id")]
    pub session_id: String,
    pub command: String,
}

/// One replay step recording geometry + output data.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalReplayEvent {
    pub cols: u16,
    pub rows: u16,
    #[serde(default)]
    pub data: String,
}

impl TerminalReplayEvent {
    fn data(cols: u16, rows: u16, data: String) -> Self {
        Self { cols, rows, data }
    }

    fn resize_marker(cols: u16, rows: u16) -> Self {
        Self {
            cols,
            rows,
            data: String::new(),
        }
    }

    fn is_resize_marker(&self) -> bool {
        self.data.is_empty()
    }
}

/// Response payload for `terminal_get_history`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetHistoryResponse {
    pub session_id: String,
    pub events: Vec<TerminalReplayEvent>,
    pub data: String,
    pub history_size: usize,
    pub next_offset: u64,
    pub cursor: u64,
    pub truncated: bool,
    pub cols: u16,
    pub rows: u16,
}

/// Terminal event payload emitted on `DaemonEventBus` under [`TERMINAL_EVENT_NAME`].
///
/// Uses `#[serde(tag = "type", content = "payload")]` with `snake_case` payload fields
/// to match `openbitfun_core::service::terminal::TerminalEvent` and
/// `TerminalService.handleTerminalEvent` 1-to-1.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", content = "payload")]
pub enum TerminalEvent {
    SessionCreated {
        session_id: String,
        pid: Option<u32>,
        cwd: String,
    },
    Data {
        session_id: String,
        data: String,
    },
    Ready {
        session_id: String,
        pid: u32,
        cwd: String,
    },
    Exit {
        session_id: String,
        // Preserve both signed local statuses and RFC 4254 uint32 values as JSON numbers.
        exit_code: Option<i64>,
    },
    TitleChanged {
        session_id: String,
        title: String,
    },
    CwdChanged {
        session_id: String,
        cwd: String,
    },
    CommandStarted {
        session_id: String,
        command: String,
        command_id: String,
    },
    CommandFinished {
        session_id: String,
        command_id: String,
        exit_code: i32,
    },
    Error {
        session_id: Option<String>,
        message: String,
        code: Option<String>,
    },
    Resized {
        session_id: String,
        cols: u16,
        rows: u16,
    },
    SessionDestroyed {
        session_id: String,
    },
}

fn emit_terminal_event(events: &DaemonEventBus, event: &TerminalEvent) {
    if let Ok(payload) = serde_json::to_value(event) {
        events.emit(TERMINAL_EVENT_NAME, payload);
    }
    match event {
        TerminalEvent::Data { session_id, .. } => {
            events.emit(
                TERMINAL_OUTPUT_EVENT_NAME,
                serde_json::json!({ "terminal_id": session_id }),
            );
        }
        TerminalEvent::Exit {
            session_id,
            exit_code,
        } => {
            events.emit(
                TERMINAL_EXIT_EVENT_NAME,
                serde_json::json!({
                    "terminal_id": session_id,
                    "exit_code": exit_code,
                }),
            );
        }
        TerminalEvent::SessionDestroyed { session_id } => {
            events.emit(
                TERMINAL_CLOSED_EVENT_NAME,
                serde_json::json!({ "terminal_id": session_id }),
            );
        }
        _ => {}
    }
}

// ─── Bounded UTF-8 Safe Replay History ───────────────────────────────────────

#[derive(Debug, Clone)]
struct TerminalReplayHistory {
    events: VecDeque<TerminalReplayEvent>,
    total_bytes: u64,
    max_bytes: usize,
    max_events: usize,
}

impl Default for TerminalReplayHistory {
    fn default() -> Self {
        Self {
            events: VecDeque::new(),
            total_bytes: 0,
            max_bytes: MAX_REPLAY_BYTES,
            max_events: MAX_REPLAY_EVENTS,
        }
    }
}

impl TerminalReplayHistory {
    fn record_output(&mut self, cols: u16, rows: u16, data: &str) {
        if data.is_empty() {
            return;
        }
        self.total_bytes = self.total_bytes.saturating_add(data.len() as u64);

        match self.events.back_mut() {
            Some(last) if last.cols == cols && last.rows == rows => {
                last.data.push_str(data);
            }
            _ => {
                self.events
                    .push_back(TerminalReplayEvent::data(cols, rows, data.to_string()));
            }
        }
        self.trim();
    }

    fn record_resize(&mut self, cols: u16, rows: u16) {
        match self.events.back_mut() {
            Some(last) if last.cols == cols && last.rows == rows => {}
            Some(last) if last.is_resize_marker() => {
                last.cols = cols;
                last.rows = rows;
            }
            _ => {
                self.events
                    .push_back(TerminalReplayEvent::resize_marker(cols, rows));
            }
        }
        self.trim();
    }

    fn clear(&mut self) {
        self.events.clear();
    }

    fn cursor(&self) -> u64 {
        self.total_bytes
    }

    fn size_bytes(&self) -> usize {
        self.events.iter().map(|ev| ev.data.len()).sum()
    }

    fn read_after(&self, after: u64, max_bytes: usize) -> (String, u64, bool) {
        let start = self.total_bytes.saturating_sub(self.size_bytes() as u64);
        let requested = after.clamp(start, self.total_bytes);
        let mut skip = (requested - start) as usize;
        let mut data = String::new();
        let mut next = requested;
        let mut remaining = max_bytes.max(4);

        for event in &self.events {
            if skip >= event.data.len() {
                skip -= event.data.len();
                continue;
            }
            let mut offset = skip;
            while !event.data.is_char_boundary(offset) {
                offset += 1;
            }
            next += (offset - skip) as u64;
            skip = 0;

            let mut end = offset.saturating_add(remaining).min(event.data.len());
            while !event.data.is_char_boundary(end) {
                end -= 1;
            }
            data.push_str(&event.data[offset..end]);
            next += (end - offset) as u64;
            remaining -= end - offset;
            if end < event.data.len() || remaining == 0 {
                break;
            }
        }

        (data, next, after < start || after > self.total_bytes)
    }

    fn page(
        &self,
        session_id: String,
        after: u64,
        max_bytes: usize,
        cols: u16,
        rows: u16,
    ) -> GetHistoryResponse {
        let (data, next_offset, truncated) = self.read_after(after, max_bytes);
        GetHistoryResponse {
            session_id,
            events: self.events.iter().cloned().collect(),
            data,
            history_size: self.size_bytes(),
            next_offset,
            cursor: self.cursor(),
            truncated,
            cols,
            rows,
        }
    }

    fn trim(&mut self) {
        while self.events.len() > self.max_events {
            self.events.pop_front();
        }

        let mut total_size = self.size_bytes();
        while total_size > self.max_bytes && !self.events.is_empty() {
            let excess = total_size - self.max_bytes;
            if let Some(oldest) = self.events.front_mut() {
                if oldest.data.len() > excess {
                    let mut cut = excess;
                    while !oldest.data.is_char_boundary(cut) {
                        cut += 1;
                    }
                    oldest.data.drain(..cut);
                    total_size -= cut;
                } else if let Some(popped) = self.events.pop_front() {
                    total_size -= popped.data.len();
                }
            }
        }

        while self.events.len() > 1
            && self
                .events
                .front()
                .is_some_and(TerminalReplayEvent::is_resize_marker)
        {
            self.events.pop_front();
        }
    }
}

// ─── Streaming UTF-8 & OSC Shell Integration Parser ──────────────────────────

/// Streaming UTF-8 decoder that buffers incomplete trailing multi-byte sequences across PTY reads.
#[derive(Debug, Default)]
struct Utf8StreamDecoder {
    pending: Vec<u8>,
}

impl Utf8StreamDecoder {
    fn new() -> Self {
        Self::default()
    }

    fn decode_chunk(&mut self, bytes: &[u8]) -> String {
        if bytes.is_empty() {
            return String::new();
        }
        let mut combined;
        let slice = if self.pending.is_empty() {
            bytes
        } else {
            combined = std::mem::take(&mut self.pending);
            combined.extend_from_slice(bytes);
            combined.as_slice()
        };

        let mut out = String::new();
        let mut offset = 0usize;
        while offset < slice.len() {
            match std::str::from_utf8(&slice[offset..]) {
                Ok(valid) => {
                    out.push_str(valid);
                    break;
                }
                Err(err) => {
                    let valid_len = err.valid_up_to();
                    if valid_len > 0 {
                        if let Ok(valid) = std::str::from_utf8(&slice[offset..offset + valid_len]) {
                            out.push_str(valid);
                        }
                        offset += valid_len;
                    }
                    match err.error_len() {
                        Some(invalid_len) => {
                            out.push(char::REPLACEMENT_CHARACTER);
                            offset += invalid_len;
                        }
                        None => {
                            self.pending.extend_from_slice(&slice[offset..]);
                            break;
                        }
                    }
                }
            }
        }
        out
    }

    fn flush(&mut self) -> String {
        if self.pending.is_empty() {
            return String::new();
        }
        let flushed = String::from_utf8_lossy(&self.pending).into_owned();
        self.pending.clear();
        flushed
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum OscParsedEvent {
    TitleChanged(String),
    CwdChanged(String),
    ShellIntegrationActive,
    CommandStarted { command: String, command_id: String },
    CommandFinished { command_id: String, exit_code: i32 },
}

#[derive(Debug, Default)]
struct OscStreamParser {
    in_osc: bool,
    after_esc: bool,
    osc_buf: String,
    pending_command: Option<String>,
    active_command_id: Option<String>,
}

impl OscStreamParser {
    fn new() -> Self {
        Self::default()
    }

    fn feed(&mut self, text: &str) -> Vec<OscParsedEvent> {
        let mut events = Vec::new();
        for ch in text.chars() {
            if self.in_osc {
                if ch == '\x07' {
                    let payload = std::mem::take(&mut self.osc_buf);
                    self.in_osc = false;
                    self.after_esc = false;
                    self.parse_osc_payload(&payload, &mut events);
                    continue;
                }
                if self.after_esc {
                    self.after_esc = false;
                    if ch == '\\' {
                        let payload = std::mem::take(&mut self.osc_buf);
                        self.in_osc = false;
                        self.parse_osc_payload(&payload, &mut events);
                        continue;
                    }
                    if ch == '\x1b' {
                        self.after_esc = true;
                        continue;
                    }
                    // Unterminated ESC inside OSC; abort OSC mode to avoid swallowing output.
                    self.osc_buf.clear();
                    self.in_osc = false;
                    continue;
                }
                if ch == '\x1b' {
                    self.after_esc = true;
                    continue;
                }
                if self.osc_buf.len() + ch.len_utf8() > MAX_OSC_SEQUENCE_BYTES {
                    self.osc_buf.clear();
                    self.in_osc = false;
                    self.after_esc = false;
                    continue;
                }
                self.osc_buf.push(ch);
            } else if self.after_esc {
                self.after_esc = false;
                if ch == ']' {
                    self.in_osc = true;
                    self.osc_buf.clear();
                } else if ch == '\x1b' {
                    self.after_esc = true;
                }
            } else if ch == '\x1b' {
                self.after_esc = true;
            }
        }
        events
    }

    fn parse_osc_payload(&mut self, raw: &str, out: &mut Vec<OscParsedEvent>) {
        let Some((code, body)) = raw.split_once(';') else {
            return;
        };
        match code {
            "0" | "2" => {
                let title = body.trim();
                if !title.is_empty() {
                    out.push(OscParsedEvent::TitleChanged(title.to_string()));
                }
            }
            "7" => {
                if let Some(cwd) = decode_osc7_uri(body) {
                    out.push(OscParsedEvent::CwdChanged(cwd));
                }
            }
            "633" => {
                out.push(OscParsedEvent::ShellIntegrationActive);
                let parts: Vec<&str> = body.splitn(3, ';').collect();
                match parts.first().copied() {
                    Some("E") => {
                        let cmd = parts.get(1).map(|s| unescape_osc633(s)).unwrap_or_default();
                        self.pending_command = Some(cmd);
                    }
                    Some("C") => {
                        let command_id = Uuid::new_v4().to_string();
                        self.active_command_id = Some(command_id.clone());
                        if let Some(command) = self.pending_command.take().filter(|c| !c.is_empty())
                        {
                            out.push(OscParsedEvent::CommandStarted {
                                command,
                                command_id,
                            });
                        }
                    }
                    Some("D") => {
                        let exit_code = parts
                            .get(1)
                            .and_then(|s| s.parse::<i32>().ok())
                            .unwrap_or(0);
                        if let Some(command_id) = self.active_command_id.take() {
                            out.push(OscParsedEvent::CommandFinished {
                                command_id,
                                exit_code,
                            });
                        }
                    }
                    Some("P") => {
                        if let Some(("Cwd", value)) =
                            parts.get(1).and_then(|prop| prop.split_once('='))
                        {
                            let cwd = unescape_osc633(value);
                            if !cwd.is_empty() {
                                out.push(OscParsedEvent::CwdChanged(cwd));
                            }
                        }
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_nibble(bytes[i + 1]), hex_nibble(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn decode_osc7_uri(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if !trimmed
        .get(..7)
        .is_some_and(|p| p.eq_ignore_ascii_case("file://"))
    {
        return None;
    }
    let after_scheme = &trimmed[7..];
    let slash_idx = after_scheme.find('/')?;
    let decoded = percent_decode(&after_scheme[slash_idx..]);
    let bytes = decoded.as_bytes();
    let normalized = if bytes.len() >= 3
        && bytes[0] == b'/'
        && bytes[1].is_ascii_alphabetic()
        && bytes[2] == b':'
    {
        decoded[1..].to_string()
    } else {
        decoded
    };
    if normalized.is_empty() {
        None
    } else {
        Some(normalized)
    }
}

fn unescape_osc633(value: &str) -> String {
    let mut result = String::new();
    let mut chars = value.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\\' {
            match chars.peek() {
                Some('\\') => {
                    chars.next();
                    result.push('\\');
                }
                Some('x') => {
                    chars.next();
                    let hex: String = chars.by_ref().take(2).collect();
                    if let Ok(byte) = u8::from_str_radix(&hex, 16) {
                        result.push(byte as char);
                    }
                }
                _ => result.push(ch),
            }
        } else {
            result.push(ch);
        }
    }
    result
}

// ─── Session Runtime & Manager ───────────────────────────────────────────────

type SharedPtyMaster = Arc<StdMutex<Option<Box<dyn MasterPty + Send>>>>;
type SharedPtyWriter = Arc<StdMutex<Option<Box<dyn Write + Send>>>>;
type SharedChildKiller = Arc<StdMutex<Option<Box<dyn ChildKiller + Send + Sync>>>>;

struct PtySpawnSpec<'a> {
    session_id: &'a str,
    shell_type: &'a ShellType,
    shell_path: &'a str,
    cwd: &'a Path,
    cols: u16,
    rows: u16,
    env: &'a HashMap<String, String>,
}

struct PtySpawnOutput {
    pty: InteractivePtySession,
    pid: Option<u32>,
    data_rx: mpsc::Receiver<Vec<u8>>,
    exit_rx: oneshot::Receiver<Option<i32>>,
}

#[cfg(windows)]
fn kill_windows_process_tree(pid: u32) {
    use std::os::windows::process::CommandExt;
    let _ = std::process::Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

fn graceful_exit_bytes_for_platform(shell_type: &ShellType, is_windows: bool) -> &'static [u8] {
    if is_windows
        && matches!(
            shell_type,
            ShellType::PowerShell | ShellType::PowerShellCore
        )
    {
        b"exit\r"
    } else {
        b"exit\r\n"
    }
}

fn graceful_exit_bytes(shell_type: &ShellType) -> &'static [u8] {
    graceful_exit_bytes_for_platform(shell_type, cfg!(windows))
}

struct InteractivePtySession {
    session_id: String,
    #[cfg(any(windows, unix))]
    pid: Option<u32>,
    master: SharedPtyMaster,
    writer: SharedPtyWriter,
    write_gate: Mutex<()>,
    killer: SharedChildKiller,
    cols: AtomicU16,
    rows: AtomicU16,
    killed: AtomicBool,
}

impl InteractivePtySession {
    /// Spawns a real ConPTY (Windows) or Unix PTY interactive shell session via `portable-pty`.
    fn spawn(spec: PtySpawnSpec<'_>) -> Result<PtySpawnOutput, String> {
        let cols = spec.cols.max(1);
        let rows = spec.rows.max(1);
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|err| {
                format!(
                    "Failed to open PTY for shell '{}' ({}): {err}",
                    spec.shell_type.display_name(),
                    spec.shell_path
                )
            })?;

        let cmd = configure_pty_command(
            spec.shell_type,
            spec.shell_path,
            spec.cwd,
            cols,
            rows,
            spec.env,
        );
        let mut child = pair.slave.spawn_command(cmd).map_err(|err| {
            format!(
                "Failed to spawn shell '{}' ({}): {err}",
                spec.shell_type.display_name(),
                spec.shell_path
            )
        })?;
        // Drop slave immediately in the parent so EOF propagates cleanly when the child exits.
        drop(pair.slave);

        let pid = child.process_id();
        let mut killer = child.clone_killer();
        let mut reader = pair.master.try_clone_reader().map_err(|err| {
            let _ = killer.kill();
            format!(
                "Failed to clone PTY reader for session '{}': {err}",
                spec.session_id
            )
        })?;
        let writer = pair.master.take_writer().map_err(|err| {
            let _ = killer.kill();
            format!(
                "Failed to take PTY writer for session '{}': {err}",
                spec.session_id
            )
        })?;

        let (data_tx, data_rx) = mpsc::channel::<Vec<u8>>(PTY_CHANNEL_CAPACITY);
        let (exit_tx, exit_rx) = oneshot::channel::<Option<i32>>();

        let read_thread_name = format!("flint-pty-read-{}", spec.session_id);
        std::thread::Builder::new()
            .name(read_thread_name)
            .spawn(move || {
                let mut buf = [0u8; READ_CHUNK_SIZE];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            if data_tx.blocking_send(buf[..n].to_vec()).is_err() {
                                break;
                            }
                        }
                        Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(_) => break,
                    }
                }
            })
            .map_err(|err| {
                let _ = killer.kill();
                format!(
                    "Failed to spawn PTY reader thread for session '{}': {err}",
                    spec.session_id
                )
            })?;

        let wait_thread_name = format!("flint-pty-wait-{}", spec.session_id);
        std::thread::Builder::new()
            .name(wait_thread_name)
            .spawn(move || {
                let code = child.wait().ok().map(|status| {
                    i32::try_from(status.exit_code()).unwrap_or(status.exit_code() as i32)
                });
                let _ = exit_tx.send(code);
            })
            .map_err(|err| {
                let _ = killer.kill();
                format!(
                    "Failed to spawn PTY waiter thread for session '{}': {err}",
                    spec.session_id
                )
            })?;

        Ok(PtySpawnOutput {
            pty: Self {
                session_id: spec.session_id.to_string(),
                #[cfg(any(windows, unix))]
                pid,
                master: Arc::new(StdMutex::new(Some(pair.master))),
                writer: Arc::new(StdMutex::new(Some(writer))),
                write_gate: Mutex::new(()),
                killer: Arc::new(StdMutex::new(Some(killer))),
                cols: AtomicU16::new(cols),
                rows: AtomicU16::new(rows),
                killed: AtomicBool::new(false),
            },
            pid,
            data_rx,
            exit_rx,
        })
    }

    async fn write_bytes(&self, bytes: &[u8]) -> Result<(), String> {
        if bytes.is_empty() {
            return Ok(());
        }
        let _gate = self.write_gate.lock().await;
        let writer = Arc::clone(&self.writer);
        let sid = self.session_id.clone();
        let payload = bytes.to_vec();
        tokio::task::spawn_blocking(move || {
            let mut guard = writer
                .lock()
                .map_err(|_| format!("Terminal session '{sid}' writer lock poisoned"))?;
            let handle = guard
                .as_mut()
                .ok_or_else(|| format!("Terminal session '{sid}' is not accepting input"))?;
            handle
                .write_all(&payload)
                .map_err(|err| format!("Failed to write to terminal session '{sid}': {err}"))?;
            handle
                .flush()
                .map_err(|err| format!("Failed to flush terminal session '{sid}': {err}"))?;
            Ok(())
        })
        .await
        .map_err(|err| {
            format!(
                "Terminal write task failed for '{}': {err}",
                self.session_id
            )
        })?
    }

    async fn resize(&self, cols: u16, rows: u16) -> Result<(u16, u16), String> {
        let cols = cols.max(1);
        let rows = rows.max(1);
        let master = Arc::clone(&self.master);
        let sid = self.session_id.clone();
        tokio::task::spawn_blocking(move || {
            let guard = master
                .lock()
                .map_err(|_| format!("Terminal session '{sid}' PTY master lock poisoned"))?;
            if let Some(pty_master) = guard.as_ref() {
                pty_master
                    .resize(PtySize {
                        rows,
                        cols,
                        pixel_width: 0,
                        pixel_height: 0,
                    })
                    .map_err(|err| format!("Failed to resize PTY for session '{sid}': {err}"))?;
            }
            Ok::<(), String>(())
        })
        .await
        .map_err(|err| {
            format!(
                "Terminal resize task failed for '{}': {err}",
                self.session_id
            )
        })??;

        self.cols.store(cols, Ordering::Relaxed);
        self.rows.store(rows, Ordering::Relaxed);
        Ok((cols, rows))
    }

    #[cfg(test)]
    fn size(&self) -> (u16, u16) {
        (
            self.cols.load(Ordering::Relaxed),
            self.rows.load(Ordering::Relaxed),
        )
    }

    async fn drop_handles(&self) {
        let writer = Arc::clone(&self.writer);
        let killer = Arc::clone(&self.killer);
        let master = Arc::clone(&self.master);
        let _ = tokio::task::spawn_blocking(move || {
            if let Ok(mut guard) = writer.lock() {
                guard.take();
            }
            if let Ok(mut guard) = killer.lock() {
                guard.take();
            }
            if let Ok(mut guard) = master.lock() {
                guard.take();
            }
        })
        .await;
    }

    async fn terminate(
        &self,
        shell_type: &ShellType,
        immediate: bool,
        exited: &AtomicBool,
        exit_notify: &Notify,
    ) {
        if exited.load(Ordering::Acquire) {
            self.drop_handles().await;
            return;
        }

        if !immediate {
            let _ = self.write_bytes(graceful_exit_bytes(shell_type)).await;
            if wait_for_exit_flag(exited, exit_notify, GRACEFUL_CLOSE_WAIT).await {
                self.drop_handles().await;
                return;
            }
        }

        self.killed.store(true, Ordering::Release);
        if let Ok(mut guard) = self.writer.lock() {
            guard.take();
        }

        let killer = Arc::clone(&self.killer);
        #[cfg(any(windows, unix))]
        let child_pid = self.pid;
        let _ = tokio::task::spawn_blocking(move || {
            #[cfg(windows)]
            if let Some(pid) = child_pid {
                kill_windows_process_tree(pid);
            }
            if let Ok(mut guard) = killer.lock() {
                if let Some(mut handle) = guard.take() {
                    let _ = handle.kill();
                }
            }
        })
        .await;

        if wait_for_exit_flag(exited, exit_notify, KILL_EXIT_WAIT).await {
            self.drop_handles().await;
            return;
        }

        // On Unix, portable-pty's ChildKiller::kill only sends SIGHUP; escalate to
        // SIGKILL for shells/processes that ignore SIGHUP so handles & waiter threads
        // are not leaked.
        #[cfg(unix)]
        if let Some(pid) = child_pid
            .and_then(|p| i32::try_from(p).ok())
            .filter(|&p| p > 0)
        {
            // SAFETY: signal only the child PID returned by portable-pty.
            unsafe {
                libc::kill(pid, libc::SIGKILL);
            }
            if wait_for_exit_flag(exited, exit_notify, KILL_EXIT_WAIT).await {
                self.drop_handles().await;
                return;
            }
        }

        // Dropping master closes ConPTY / PTY master handles so any blocked reader exits cleanly.
        self.drop_handles().await;
        let _ = wait_for_exit_flag(exited, exit_notify, KILL_EXIT_WAIT).await;
    }
}

impl Drop for InteractivePtySession {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.writer.lock() {
            guard.take();
        }
        if let Ok(mut guard) = self.killer.lock() {
            if let Some(mut handle) = guard.take() {
                #[cfg(windows)]
                if let Some(pid) = self.pid {
                    kill_windows_process_tree(pid);
                }
                let _ = handle.kill();
            }
        }
        if let Ok(mut guard) = self.master.lock() {
            guard.take();
        }
    }
}

// The RPC router transports handler failures as strings. Keep SSH failure classes
// stable at that boundary and on the structured terminal Error event. Never
// forward transport errors: they can contain host, command or credential details.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SshPtyError {
    NotConnected,
    ConflictingTarget,
    InvalidCwd,
    OpenFailed,
    Disconnected,
    MissingExitStatus,
    ExitSignal,
    Closed,
    CaptureUnsupported,
}

impl SshPtyError {
    fn detail(self) -> (&'static str, &'static str) {
        match self {
            Self::NotConnected => (
                "SSH_NOT_CONNECTED",
                "No authenticated SSH transport is active for this connection",
            ),
            Self::ConflictingTarget => (
                "SSH_TARGET_MISMATCH",
                "Specify either an SSH connection or a host terminal target",
            ),
            Self::InvalidCwd => (
                "SSH_INVALID_CWD",
                "The remote working directory contains terminal control characters",
            ),
            Self::OpenFailed => (
                "SSH_PTY_OPEN_FAILED",
                "Could not start the remote pseudo-terminal",
            ),
            Self::Disconnected => (
                "SSH_PTY_DISCONNECTED",
                "The SSH terminal channel was disconnected",
            ),
            Self::ExitSignal => (
                "SSH_PTY_EXIT_SIGNAL",
                "The remote process was terminated by a signal without a numeric exit status",
            ),
            Self::MissingExitStatus => (
                "SSH_PTY_NO_EXIT_STATUS",
                "The SSH terminal channel ended without a reported exit status",
            ),
            Self::Closed => (
                "SSH_PTY_CLOSED",
                "The SSH terminal is no longer accepting requests",
            ),
            Self::CaptureUnsupported => (
                "SSH_PTY_CAPTURE_UNSUPPORTED",
                "Use terminal_send_command or terminal_write on this SSH session",
            ),
        }
    }

    fn emit(self, events: &DaemonEventBus, session_id: &str) {
        let (code, message) = self.detail();
        emit_terminal_event(
            events,
            &TerminalEvent::Error {
                session_id: Some(session_id.to_owned()),
                code: Some(code.to_owned()),
                message: message.to_owned(),
            },
        );
    }
}

impl std::fmt::Display for SshPtyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let (code, message) = self.detail();
        write!(f, "{code}: {message}")
    }
}

/// The string-only JSON-RPC edge preserves the SSH error code as a stable prefix.
#[derive(Debug, PartialEq, Eq)]
pub enum TerminalCreateError {
    Local(String),
    Ssh(SshPtyError),
}
impl From<String> for TerminalCreateError {
    fn from(message: String) -> Self {
        Self::Local(message)
    }
}
impl std::fmt::Display for TerminalCreateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Local(message) => f.write_str(message),
            Self::Ssh(error) => error.fmt(f),
        }
    }
}
impl std::error::Error for TerminalCreateError {}

#[async_trait::async_trait]
trait SshPtyChannel: Send {
    async fn read(&mut self) -> Result<SshPtyEvent, SshPtyError>;
    async fn write(&mut self, data: &[u8]) -> Result<(), SshPtyError>;
    async fn resize(&mut self, cols: u16, rows: u16) -> Result<(), SshPtyError>;
    async fn close(self: Box<Self>, force: bool);
}

#[async_trait::async_trait]
trait SshPtyProvider: Send + Sync {
    async fn open(
        &self,
        id: &str,
        cols: u16,
        rows: u16,
        cwd: Option<&str>,
    ) -> Result<(Box<dyn SshPtyChannel>, String), SshPtyError>;
}

struct ConnectedSsh;

struct ConnectedChannel {
    pty: Option<openbitfun_core::service::remote_ssh::PTYSession>,
    manager: openbitfun_core::service::remote_ssh::SSHConnectionManager,
}

impl ConnectedChannel {
    fn pty(&self) -> &openbitfun_core::service::remote_ssh::PTYSession {
        self.pty.as_ref().expect("live SSH channel")
    }

    async fn release(pty: openbitfun_core::service::remote_ssh::PTYSession, force: bool) {
        if let Some(channel) = pty.into_channel().await {
            // Graceful close half-closes stdin first. Kill/drop closes the
            // channel immediately without typing into the foreground program.
            if !force {
                let _ = timeout(KILL_EXIT_WAIT, channel.eof()).await;
            }
            let _ = timeout(KILL_EXIT_WAIT, channel.close()).await;
        }
    }
}

impl Drop for ConnectedChannel {
    fn drop(&mut self) {
        // Cancellation during initialization or publication must not strand a
        // shell on the authenticated transport. Normal exits await release.
        if let (Some(pty), Ok(runtime)) = (self.pty.take(), tokio::runtime::Handle::try_current()) {
            runtime.spawn(Self::release(pty, true));
        }
    }
}

// Only accept path data here, not terminal control input. Quote the suffix
// of ~/ as data too; never expand a remote home from the daemon environment.
fn remote_cd(cwd: &str) -> Result<String, SshPtyError> {
    use openbitfun_core::service::remote_ssh::shell_quote_posix;
    if cwd.chars().any(char::is_control) {
        return Err(SshPtyError::InvalidCwd);
    }
    let path = if cwd == "~" {
        "\"$HOME\"".into()
    } else if let Some(rest) = cwd.strip_prefix("~/") {
        format!("\"$HOME\"/{}", shell_quote_posix(rest))
    } else if cwd.starts_with('/') {
        shell_quote_posix(cwd)
    } else {
        shell_quote_posix(&format!("./{cwd}"))
    };
    Ok(format!("cd {path} || exit 1\n"))
}

#[async_trait::async_trait]
impl SshPtyProvider for ConnectedSsh {
    async fn open(
        &self,
        id: &str,
        cols: u16,
        rows: u16,
        cwd: Option<&str>,
    ) -> Result<(Box<dyn SshPtyChannel>, String), SshPtyError> {
        let state = openbitfun_core::service::remote_ssh::get_remote_workspace_manager()
            .ok_or(SshPtyError::NotConnected)?;
        let manager = state
            .get_ssh_manager()
            .await
            .ok_or(SshPtyError::NotConnected)?;
        if manager.is_local_process_connection(id).await || !manager.is_connected(id).await {
            return Err(SshPtyError::NotConnected);
        }
        let initial_cd = cwd.map(remote_cd).transpose()?;
        let cwd = match cwd {
            Some(dir) => dir.to_owned(),
            None => manager
                .get_server_info(id)
                .await
                .map(|info| info.home_dir)
                .filter(|home| !home.is_empty())
                .unwrap_or_else(|| "~".into()),
        };
        // open_pty only opens a channel on the current live handle and checks
        // its identity again before returning. Never ensure_connected/reconnect
        // from a saved profile or use the legacy local/Docker/WSL surrogate.
        let pty = match manager.open_pty(id, cols.into(), rows.into()).await {
            Ok(pty) => pty,
            Err(_) if !manager.is_connected(id).await => return Err(SshPtyError::NotConnected),
            Err(_) => return Err(SshPtyError::OpenFailed),
        };
        let mut channel = Box::new(ConnectedChannel {
            pty: Some(pty),
            manager,
        });
        if let Some(cmd) = initial_cd {
            if !matches!(
                timeout(Duration::from_secs(5), channel.write(cmd.as_bytes())).await,
                Ok(Ok(()))
            ) {
                channel.close(true).await;
                return Err(SshPtyError::OpenFailed);
            }
        }
        Ok((channel, cwd))
    }
}

#[async_trait::async_trait]
impl SshPtyChannel for ConnectedChannel {
    async fn read(&mut self) -> Result<SshPtyEvent, SshPtyError> {
        let event = self.pty().read_event().await;
        if matches!(event, SshPtyEvent::End(PtyTermination::Unreported))
            && !self.manager.is_connected(self.pty().connection_id()).await
        {
            return Err(SshPtyError::Disconnected);
        }
        Ok(event)
    }
    async fn write(&mut self, data: &[u8]) -> Result<(), SshPtyError> {
        self.pty()
            .write(data)
            .await
            .map_err(|_| SshPtyError::Disconnected)
    }
    async fn resize(&mut self, cols: u16, rows: u16) -> Result<(), SshPtyError> {
        self.pty()
            .resize(cols.into(), rows.into())
            .await
            .map_err(|_| SshPtyError::Disconnected)
    }
    async fn close(mut self: Box<Self>, force: bool) {
        if let Some(pty) = self.pty.take() {
            Self::release(pty, force).await;
        }
    }
}

enum SshPtyOp {
    Write(Vec<u8>),
    Resize(u16, u16),
}
type SshPtyRequest = (SshPtyOp, oneshot::Sender<Result<(), SshPtyError>>);

struct SshPtyHandle {
    connection_id: String,
    tx: mpsc::Sender<SshPtyRequest>,
    stop: tokio_util::sync::CancellationToken,
    force: Arc<AtomicBool>,
    close_lease: tokio::sync::Semaphore,
}

impl SshPtyHandle {
    async fn request(&self, op: SshPtyOp) -> Result<(), String> {
        let (reply, done) = oneshot::channel();
        self.tx
            .send((op, reply))
            .await
            .map_err(|_| SshPtyError::Closed.to_string())?;
        done.await
            .unwrap_or(Err(SshPtyError::Closed))
            .map_err(|e| e.to_string())
    }
}

impl Drop for SshPtyHandle {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

async fn wait_for_exit_flag(exited: &AtomicBool, exit_notify: &Notify, limit: Duration) -> bool {
    if exited.load(Ordering::Acquire) {
        return true;
    }
    let notified = exit_notify.notified();
    tokio::pin!(notified);
    // Register in Notify's waiter queue BEFORE re-checking `exited` so a concurrent
    // `notify_waiters()` cannot fire in the gap and be lost forever.
    notified.as_mut().enable();
    if exited.load(Ordering::Acquire) {
        return true;
    }
    timeout(limit, notified).await.is_ok()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SessionStatus {
    Running,
    Stopped,
    Exited,
}

impl SessionStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Running => "Running",
            Self::Stopped => "Stopped",
            Self::Exited => "Exited",
        }
    }
}

struct SessionMeta {
    cwd: String,
    status: SessionStatus,
    exit_code: Option<i64>,
    exited_at_ms: Option<i64>,
    cols: u16,
    rows: u16,
    acknowledged_chars: usize,
    history: TerminalReplayHistory,
}

enum SessionPty {
    Local(InteractivePtySession),
    Ssh(SshPtyHandle),
}

impl SessionPty {
    async fn write_bytes(&self, data: &[u8]) -> Result<(), String> {
        match self {
            Self::Local(pty) => pty.write_bytes(data).await,
            Self::Ssh(pty) => pty.request(SshPtyOp::Write(data.to_vec())).await,
        }
    }

    async fn resize(&self, cols: u16, rows: u16) -> Result<(u16, u16), String> {
        match self {
            Self::Local(pty) => pty.resize(cols, rows).await,
            Self::Ssh(pty) => {
                pty.request(SshPtyOp::Resize(cols, rows)).await?;
                Ok((cols, rows))
            }
        }
    }
}

enum SessionPump {
    Local(mpsc::Receiver<Vec<u8>>, oneshot::Receiver<Option<i32>>),
    Ssh(
        Box<dyn SshPtyChannel>,
        mpsc::Receiver<SshPtyRequest>,
        tokio_util::sync::CancellationToken,
        Arc<AtomicBool>,
    ),
}

struct ManagedSession {
    id: String,
    name: String,
    workspace_id: Option<String>,
    shell_type: ShellType,
    shell_path: String,
    initial_cwd: String,
    source: String,
    env: HashMap<String, String>,
    pid: Option<u32>,
    created_at_ms: i64,
    meta: Mutex<SessionMeta>,
    resize_gate: Mutex<()>,
    pty: Option<SessionPty>,
    has_shell_integration: AtomicBool,
    exited: AtomicBool,
    exit_notify: Notify,
}

impl ManagedSession {
    fn connection_id(&self) -> Option<&str> {
        match &self.pty {
            Some(SessionPty::Ssh(ssh)) => Some(&ssh.connection_id),
            _ => None,
        }
    }

    async fn snapshot(&self) -> SessionResponse {
        let meta = self.meta.lock().await;
        SessionResponse {
            workspace_id: self.workspace_id.clone(),
            id: self.id.clone(),
            name: self.name.clone(),
            shell_type: self.shell_type.wire_name(),
            cwd: meta.cwd.clone(),
            initial_cwd: Some(self.initial_cwd.clone()),
            pid: self.pid,
            status: meta.status.as_str().to_string(),
            cols: meta.cols,
            rows: meta.rows,
            connection_id: self.connection_id().map(str::to_owned),
            source: self.source.clone(),
        }
    }

    async fn record_output_and_emit(&self, events: &DaemonEventBus, data: String) {
        if data.is_empty() {
            return;
        }
        {
            let mut meta = self.meta.lock().await;
            let cols = meta.cols;
            let rows = meta.rows;
            meta.history.record_output(cols, rows, &data);
        }
        emit_terminal_event(
            events,
            &TerminalEvent::Data {
                session_id: self.id.clone(),
                data,
            },
        );
    }

    #[cfg(test)]
    async fn wait_for_exit(&self, limit: Duration) -> bool {
        wait_for_exit_flag(&self.exited, &self.exit_notify, limit).await
    }

    async fn terminate(&self, immediate: bool) {
        match &self.pty {
            Some(SessionPty::Local(pty)) => {
                pty.terminate(&self.shell_type, immediate, &self.exited, &self.exit_notify)
                    .await;
            }
            Some(SessionPty::Ssh(pty)) => {
                if immediate {
                    pty.force.store(true, Ordering::Release);
                }
                pty.stop.cancel();
                loop {
                    let done = self.exit_notify.notified();
                    tokio::pin!(done);
                    done.as_mut().enable();
                    if self.exited.load(Ordering::Acquire) {
                        break;
                    }
                    done.await;
                }
            }
            None => {}
        }
    }
}

fn configure_pty_command(
    shell_type: &ShellType,
    shell_path: &str,
    cwd: &Path,
    cols: u16,
    rows: u16,
    env: &HashMap<String, String>,
) -> CommandBuilder {
    let mut cmd = CommandBuilder::new(shell_path);

    match shell_type {
        ShellType::PowerShell | ShellType::PowerShellCore => {
            cmd.arg("-NoLogo");
            cmd.arg("-NoProfile");
        }
        ShellType::Cmd => {
            cmd.arg("/K");
        }
        ShellType::Bash => {
            #[cfg(windows)]
            {
                cmd.arg("--login");
                cmd.arg("-i");
            }
            #[cfg(not(windows))]
            {
                cmd.arg("-i");
            }
        }
        ShellType::Zsh | ShellType::Sh | ShellType::Fish | ShellType::Ksh | ShellType::Csh => {
            cmd.arg("-i");
        }
        ShellType::Custom(_) => {}
    }

    cmd.cwd(cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("COLUMNS", cols.to_string());
    cmd.env("LINES", rows.to_string());

    for (key, value) in env {
        cmd.env(key, value);
    }

    cmd
}

fn configure_oneshot_shell_command(
    shell_type: &ShellType,
    shell_path: &str,
    command: &str,
    cwd: &Path,
    env: &HashMap<String, String>,
) -> Command {
    let mut cmd = Command::new(shell_path);

    match shell_type {
        ShellType::Cmd => {
            cmd.args(["/C", command]);
        }
        ShellType::PowerShell | ShellType::PowerShellCore => {
            cmd.args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                command,
            ]);
        }
        _ => {
            cmd.args(["-c", command]);
        }
    }

    cmd.current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    for (key, value) in env {
        cmd.env(key, value);
    }

    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd
}

fn resolve_working_directory(requested: Option<&str>) -> Result<PathBuf, String> {
    if let Some(raw) = requested.map(str::trim).filter(|dir| !dir.is_empty()) {
        let path = PathBuf::from(raw);
        if !path.is_dir() {
            return Err(format!("Working directory does not exist: '{raw}'"));
        }
        return Ok(path);
    }

    if let Ok(current) = std::env::current_dir() {
        if current.is_dir() {
            return Ok(current);
        }
    }

    if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
        let home_path = PathBuf::from(home);
        if home_path.is_dir() {
            return Ok(home_path);
        }
    }

    Ok(PathBuf::from("."))
}

fn normalize_session_source(source: Option<&str>) -> String {
    if source.is_some_and(|s| s.trim().eq_ignore_ascii_case("agent")) {
        "agent".to_string()
    } else {
        "manual".to_string()
    }
}

fn maybe_resolve_simple_cd(current_cwd: &str, command: &str) -> Option<String> {
    let trimmed = command.trim();
    let rest = trimmed
        .strip_prefix("cd ")
        .or_else(|| trimmed.strip_prefix("cd\t"))?
        .trim();
    if rest.is_empty()
        || rest.contains("&&")
        || rest.contains("||")
        || rest.contains(';')
        || rest.contains('|')
        || rest.contains('>')
        || rest.contains('<')
        || rest.contains('$')
        || rest.contains('`')
    {
        return None;
    }

    let unquoted = rest
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .or_else(|| rest.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')))
        .unwrap_or(rest);

    let candidate = if unquoted == "~" {
        std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from)?
    } else {
        let raw_path = Path::new(unquoted);
        if raw_path.is_absolute() {
            raw_path.to_path_buf()
        } else {
            Path::new(current_cwd).join(raw_path)
        }
    };

    if candidate.is_dir() {
        let resolved = fs::canonicalize(&candidate).unwrap_or(candidate);
        return Some(resolved.to_string_lossy().into_owned());
    }
    None
}

async fn process_pty_text(
    session: &ManagedSession,
    events: &DaemonEventBus,
    osc: &mut OscStreamParser,
    text: String,
) {
    let osc_events = osc.feed(&text);
    session.record_output_and_emit(events, text).await;

    for osc_event in osc_events {
        match osc_event {
            OscParsedEvent::TitleChanged(title) => {
                emit_terminal_event(
                    events,
                    &TerminalEvent::TitleChanged {
                        session_id: session.id.clone(),
                        title,
                    },
                );
            }
            OscParsedEvent::CwdChanged(cwd) => {
                let changed = {
                    let mut meta = session.meta.lock().await;
                    if meta.cwd != cwd {
                        meta.cwd = cwd.clone();
                        true
                    } else {
                        false
                    }
                };
                if changed {
                    emit_terminal_event(
                        events,
                        &TerminalEvent::CwdChanged {
                            session_id: session.id.clone(),
                            cwd,
                        },
                    );
                }
            }
            OscParsedEvent::ShellIntegrationActive => {
                session.has_shell_integration.store(true, Ordering::Release);
            }
            OscParsedEvent::CommandStarted {
                command,
                command_id,
            } => {
                emit_terminal_event(
                    events,
                    &TerminalEvent::CommandStarted {
                        session_id: session.id.clone(),
                        command,
                        command_id,
                    },
                );
            }
            OscParsedEvent::CommandFinished {
                command_id,
                exit_code,
            } => {
                emit_terminal_event(
                    events,
                    &TerminalEvent::CommandFinished {
                        session_id: session.id.clone(),
                        command_id,
                        exit_code,
                    },
                );
            }
        }
    }
}

async fn pump_pty_session(
    session: Arc<ManagedSession>,
    events: DaemonEventBus,
    mut data_rx: mpsc::Receiver<Vec<u8>>,
    mut exit_rx: oneshot::Receiver<Option<i32>>,
) {
    let mut utf8 = Utf8StreamDecoder::new();
    let mut osc = OscStreamParser::new();
    let mut exit_code: Option<i32> = None;
    let mut child_exited = false;

    loop {
        tokio::select! {
            biased;
            maybe_chunk = data_rx.recv() => {
                match maybe_chunk {
                    Some(bytes) => {
                        let text = utf8.decode_chunk(&bytes);
                        if !text.is_empty() {
                            process_pty_text(&session, &events, &mut osc, text).await;
                        }
                    }
                    None => {
                        break;
                    }
                }
            }
            res = &mut exit_rx, if !child_exited => {
                exit_code = res.ok().flatten();
                child_exited = true;
                break;
            }
        }
    }

    if child_exited {
        let deadline = tokio::time::Instant::now() + STREAM_DRAIN_WAIT;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                break;
            }
            match timeout(remaining, data_rx.recv()).await {
                Ok(Some(bytes)) => {
                    let text = utf8.decode_chunk(&bytes);
                    if !text.is_empty() {
                        process_pty_text(&session, &events, &mut osc, text).await;
                    }
                }
                Ok(None) | Err(_) => break,
            }
        }
        while let Ok(bytes) = data_rx.try_recv() {
            let text = utf8.decode_chunk(&bytes);
            if !text.is_empty() {
                process_pty_text(&session, &events, &mut osc, text).await;
            }
        }
    } else {
        exit_code = (&mut exit_rx).await.ok().flatten();
    }

    let tail = utf8.flush();
    if !tail.is_empty() {
        process_pty_text(&session, &events, &mut osc, tail).await;
    }

    // Keep draining `data_rx` while dropping PTY handles so Windows ConPTY's
    // `ClosePseudoConsole` never deadlocks on a full output pipe whose reader exited early.
    let killed = if let Some(SessionPty::Local(pty)) = &session.pty {
        let drop_done = AtomicBool::new(false);
        let drain_remaining = async {
            while !drop_done.load(Ordering::Acquire) {
                match timeout(Duration::from_millis(20), data_rx.recv()).await {
                    Ok(Some(_)) => {}
                    Ok(None) => break,
                    Err(_) => {}
                }
            }
        };
        let drop_task = async {
            pty.drop_handles().await;
            drop_done.store(true, Ordering::Release);
        };
        tokio::join!(drop_task, drain_remaining);
        drop(data_rx);
        pty.killed.load(Ordering::Acquire)
    } else {
        drop(data_rx);
        false
    };
    finish_pty_session(&session, &events, exit_code.map(i64::from), killed).await;
}

async fn finish_pty_session(
    session: &ManagedSession,
    events: &DaemonEventBus,
    exit_code: Option<i64>,
    killed: bool,
) {
    {
        let mut meta = session.meta.lock().await;
        meta.exit_code = exit_code;
        if meta.status == SessionStatus::Running {
            meta.status = if killed {
                SessionStatus::Stopped
            } else {
                SessionStatus::Exited
            };
        }
        if meta.exited_at_ms.is_none() {
            meta.exited_at_ms = Some(Utc::now().timestamp_millis());
        }
    }

    emit_terminal_event(
        events,
        &TerminalEvent::Exit {
            session_id: session.id.clone(),
            exit_code,
        },
    );
    session.exited.store(true, Ordering::Release);
    session.exit_notify.notify_waiters();
}

// One owner per SSH channel. No manager locks across reads/writes and no
// detached reader retaining the session map. Cancellation also wins if a
// full SSH window has stalled an in-flight write.
async fn pump_ssh_session(
    session: std::sync::Weak<ManagedSession>,
    events: DaemonEventBus,
    mut channel: Box<dyn SshPtyChannel>,
    mut requests: mpsc::Receiver<SshPtyRequest>,
    stop: tokio_util::sync::CancellationToken,
    force: Arc<AtomicBool>,
) {
    let mut decoder = Utf8StreamDecoder::new();
    let mut osc = OscStreamParser::new();
    let result = loop {
        tokio::select! {
            _ = stop.cancelled() => break Ok(None),
            req = requests.recv() => {
                let Some((op, ack)) = req else { break Ok(None) };
                let result = tokio::select! {
                    _ = stop.cancelled() => break Ok(None),
                    r = timeout(Duration::from_secs(15), async {
                        match op {
                            SshPtyOp::Write(data) => channel.write(&data).await,
                            SshPtyOp::Resize(cols, rows) => channel.resize(cols, rows).await,
                        }
                    }) => r.unwrap_or(Err(SshPtyError::Disconnected)),
                };
                let _ = ack.send(result);
                if let Err(err) = result { break Err(err) }
            }
            event = channel.read() => match event {
                Ok(SshPtyEvent::Data(bytes)) => {
                    let Some(session) = session.upgrade() else { break Ok(None) };
                    let text = decoder.decode_chunk(&bytes);
                    if !text.is_empty() {
                        process_pty_text(&session, &events, &mut osc, text).await;
                    }
                }
                Ok(SshPtyEvent::End(PtyTermination::Status(code))) => break Ok(Some(i64::from(code))),
                Ok(SshPtyEvent::End(PtyTermination::Signal)) => break Err(SshPtyError::ExitSignal),
                Ok(SshPtyEvent::End(PtyTermination::Unreported)) => break Ok(None),
                Err(error) => break Err(error),
            }
        }
    };
    drop(requests); // resolve pending callers even if transport cleanup takes time
    channel.close(force.load(Ordering::Acquire)).await;
    if let Some(session) = session.upgrade() {
        let tail = decoder.flush();
        if !tail.is_empty() {
            process_pty_text(&session, &events, &mut osc, tail).await;
        }
        match result {
            Err(error) => error.emit(&events, &session.id),
            Ok(None) if !stop.is_cancelled() => {
                SshPtyError::MissingExitStatus.emit(&events, &session.id)
            }
            _ => {}
        }
        finish_pty_session(
            &session,
            &events,
            result.ok().flatten(),
            stop.is_cancelled(),
        )
        .await;
    }
}

async fn drain_reader_to_bytes<R>(mut reader: R) -> Vec<u8>
where
    R: AsyncRead + Unpin,
{
    let mut out = Vec::new();
    let mut buf = [0u8; READ_CHUNK_SIZE];
    loop {
        match reader.read(&mut buf).await {
            Ok(0) => break,
            Ok(n) => out.extend_from_slice(&buf[..n]),
            Err(_) => break,
        }
    }
    out
}

/// Manager for local and authenticated SSH interactive sessions and local one-shot execution.
pub struct TerminalManager {
    sessions: Mutex<HashMap<String, Arc<ManagedSession>>>,
    workspaces: Option<Arc<WorkspaceStore>>,
    ssh: Arc<dyn SshPtyProvider>,
}

impl Default for TerminalManager {
    fn default() -> Self {
        Self::new()
    }
}

impl TerminalManager {
    /// Creates a new empty `TerminalManager`.
    pub fn new() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            workspaces: None,
            ssh: Arc::new(ConnectedSsh),
        }
    }

    /// Creates a new `TerminalManager` wired to a `WorkspaceStore` so
    /// `terminal_create` can resolve `workspaceId` roots when `workingDirectory`
    /// is omitted.
    pub fn with_workspace_store(workspaces: Arc<WorkspaceStore>) -> Self {
        Self {
            workspaces: Some(workspaces),
            ..Self::new()
        }
    }

    async fn resolve_create_working_directory(
        &self,
        request: &CreateSessionRequest,
    ) -> Result<PathBuf, String> {
        if let Some(raw) = request
            .working_directory
            .as_deref()
            .map(str::trim)
            .filter(|dir| !dir.is_empty())
        {
            return resolve_working_directory(Some(raw));
        }

        if let Some(target_root) = request
            .host_workspace_target
            .as_ref()
            .map(|target| target.root_path.trim())
            .filter(|dir| !dir.is_empty())
        {
            let candidate = PathBuf::from(target_root);
            if candidate.is_dir() {
                return Ok(candidate);
            }
        }

        if let Some(ws_id) = request
            .workspace_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        {
            if let Some(workspaces) = &self.workspaces {
                if let Some(root) = workspaces.get_workspace_root(ws_id).await {
                    if root.is_dir() {
                        return Ok(root);
                    }
                }
            }
        }

        resolve_working_directory(None)
    }

    /// Discovers local shells installed on this machine.
    pub fn available_shells(&self) -> Vec<ShellInfo> {
        detect_available_shells()
    }

    /// Spawns a new interactive shell session and starts background stdout/stderr streaming tasks.
    pub async fn create_session(
        &self,
        request: CreateSessionRequest,
        events: DaemonEventBus,
    ) -> Result<SessionResponse, TerminalCreateError> {
        self.prune_exited_sessions().await;

        let session_id = request
            .session_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| Uuid::new_v4().to_string());

        {
            let guard = self.sessions.lock().await;
            if guard.contains_key(&session_id) {
                return Err(format!("Terminal session '{session_id}' already exists").into());
            }
        }

        let cols = request.cols.filter(|&c| c > 0).unwrap_or(DEFAULT_COLS);
        let rows = request.rows.filter(|&r| r > 0).unwrap_or(DEFAULT_ROWS);
        let source = normalize_session_source(request.source.as_deref());
        // The empty string is the existing explicit-local sentinel. A nonempty
        // but malformed ID (including just whitespace) is never a local request.
        let connection = request
            .connection_id
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(str::trim);
        // hostWorkspaceTarget describes the owner of an explicitly *host* PTY.
        // Its nested connection ID is not a request to run the shell on SSH.
        if connection.is_some() && request.host_workspace_target.is_some() {
            SshPtyError::ConflictingTarget.emit(&events, &session_id);
            return Err(TerminalCreateError::Ssh(SshPtyError::ConflictingTarget));
        }
        let (pty, pump, shell_type, shell_path, cwd, env, pid) = if let Some(id) = connection {
            // Remote paths are target data: never resolve/canonicalize on the daemon.
            let cwd = request
                .working_directory
                .as_deref()
                .filter(|p| !p.is_empty());
            let (channel, cwd) = self.ssh.open(id, cols, rows, cwd).await.map_err(|e| {
                e.emit(&events, &session_id);
                TerminalCreateError::Ssh(e)
            })?;
            let (tx, rx) = mpsc::channel(32);
            let stop = tokio_util::sync::CancellationToken::new();
            let force = Arc::new(AtomicBool::new(false));
            (
                SessionPty::Ssh(SshPtyHandle {
                    connection_id: id.to_owned(),
                    tx,
                    stop: stop.clone(),
                    force: force.clone(),
                    close_lease: tokio::sync::Semaphore::new(1),
                }),
                SessionPump::Ssh(channel, rx, stop, force),
                ShellType::Custom("Remote".into()),
                String::new(),
                cwd,
                HashMap::new(),
                None,
            )
        } else {
            let (shell_type, shell_path) =
                resolve_shell(request.shell_id.as_deref(), request.shell_type.as_deref())?;
            let cwd_path = self.resolve_create_working_directory(&request).await?;
            let cwd = cwd_path.to_string_lossy().into_owned();
            let env = request.env.unwrap_or_default();
            let sid = session_id.clone();
            let st = shell_type.clone();
            let sp = shell_path.clone();
            let child_env = env.clone();
            let out = tokio::task::spawn_blocking(move || {
                InteractivePtySession::spawn(PtySpawnSpec {
                    session_id: &sid,
                    shell_type: &st,
                    shell_path: &sp,
                    cwd: &cwd_path,
                    cols,
                    rows,
                    env: &child_env,
                })
            })
            .await
            .map_err(|err| format!("Terminal PTY spawn task failed: {err}"))??;
            (
                SessionPty::Local(out.pty),
                SessionPump::Local(out.data_rx, out.exit_rx),
                shell_type,
                shell_path,
                cwd,
                env,
                out.pid,
            )
        };
        let name = request
            .name
            .as_deref()
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| shell_type.display_name().to_string());

        let session = Arc::new(ManagedSession {
            id: session_id.clone(),
            name,
            workspace_id: request
                .workspace_id
                .as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .map(str::to_string),
            shell_type,
            shell_path,
            initial_cwd: cwd.clone(),
            source,
            env,
            pid,
            created_at_ms: Utc::now().timestamp_millis(),
            meta: Mutex::new(SessionMeta {
                cwd: cwd.clone(),
                status: SessionStatus::Running,
                exit_code: None,
                exited_at_ms: None,
                cols,
                rows,
                acknowledged_chars: 0,
                history: TerminalReplayHistory::default(),
            }),
            resize_gate: Mutex::new(()),
            pty: Some(pty),
            has_shell_integration: AtomicBool::new(false),
            exited: AtomicBool::new(false),
            exit_notify: Notify::new(),
        });

        let duplicate = {
            let mut guard = self.sessions.lock().await;
            if guard.contains_key(&session_id) {
                true
            } else {
                guard.insert(session_id.clone(), Arc::clone(&session));
                false
            }
        };
        if duplicate {
            match pump {
                SessionPump::Ssh(channel, ..) => channel.close(true).await,
                SessionPump::Local(data, exit) => {
                    drop((data, exit));
                    session.terminate(true).await;
                }
            }
            return Err(format!("Terminal session '{session_id}' already exists").into());
        }

        emit_terminal_event(
            &events,
            &TerminalEvent::SessionCreated {
                session_id: session_id.clone(),
                pid,
                cwd: cwd.clone(),
            },
        );
        emit_terminal_event(
            &events,
            &TerminalEvent::Ready {
                session_id,
                pid: pid.unwrap_or(0),
                cwd,
            },
        );

        match pump {
            SessionPump::Local(data, exit) => {
                tokio::spawn(pump_pty_session(Arc::clone(&session), events, data, exit));
            }
            SessionPump::Ssh(channel, requests, stop, force) => {
                tokio::spawn(pump_ssh_session(
                    Arc::downgrade(&session),
                    events,
                    channel,
                    requests,
                    stop,
                    force,
                ));
            }
        }

        Ok(session.snapshot().await)
    }

    async fn require_session(&self, session_id: &str) -> Result<Arc<ManagedSession>, String> {
        let guard = self.sessions.lock().await;
        guard
            .get(session_id)
            .cloned()
            .ok_or_else(|| format!("Terminal session '{session_id}' not found"))
    }

    /// Returns a snapshot of an active terminal session by ID.
    pub async fn get_session(&self, session_id: &str) -> Result<SessionResponse, String> {
        let session = self.require_session(session_id).await?;
        Ok(session.snapshot().await)
    }

    /// Returns internal flow-control and replay metrics for an active terminal session.
    pub async fn session_metrics(
        &self,
        session_id: &str,
    ) -> Result<TerminalSessionMetrics, String> {
        let session = self.require_session(session_id).await?;
        let meta = session.meta.lock().await;
        Ok(TerminalSessionMetrics {
            exit_code: meta.exit_code,
            acknowledged_chars: meta.acknowledged_chars,
            history_bytes: meta.history.size_bytes(),
            cursor: meta.history.cursor(),
        })
    }

    /// Lists active terminal sessions in creation order, optionally filtered by `workspace_id`.
    pub async fn list_sessions(&self, workspace_id: Option<&str>) -> Vec<SessionResponse> {
        let mut sessions: Vec<Arc<ManagedSession>> = {
            let guard = self.sessions.lock().await;
            guard.values().cloned().collect()
        };
        sessions.sort_by(|a, b| {
            a.created_at_ms
                .cmp(&b.created_at_ms)
                .then_with(|| a.id.cmp(&b.id))
        });

        let filter = workspace_id.map(str::trim).filter(|id| !id.is_empty());
        let mut out = Vec::with_capacity(sessions.len());
        for session in sessions {
            if let Some(target_ws) = filter {
                if session.workspace_id.as_deref() != Some(target_ws) {
                    continue;
                }
            }
            out.push(session.snapshot().await);
        }
        out
    }

    /// Writes raw UTF-8 bytes directly to the session's PTY input.
    pub async fn write(&self, session_id: &str, data: &str) -> Result<(), String> {
        let session = self.require_session(session_id).await?;
        if session.exited.load(Ordering::Acquire) {
            return Err(format!(
                "Terminal session '{session_id}' is not accepting input"
            ));
        }
        let pty = session
            .pty
            .as_ref()
            .ok_or_else(|| format!("Terminal session '{session_id}' is not accepting input"))?;
        pty.write_bytes(data.as_bytes()).await
    }

    /// Sends a command line to the session's interactive shell without waiting for completion.
    pub async fn send_command(
        &self,
        session_id: &str,
        command: &str,
        events: &DaemonEventBus,
    ) -> Result<(), String> {
        let session = self.require_session(session_id).await?;
        if session.exited.load(Ordering::Acquire) {
            return Err(format!(
                "Terminal session '{session_id}' is not accepting input"
            ));
        }
        let mut payload = command.to_string();
        if !payload.ends_with('\n') {
            if session.connection_id().is_none() && cfg!(windows) {
                payload.push_str("\r\n");
            } else {
                payload.push('\n');
            }
        }

        let pty = session
            .pty
            .as_ref()
            .ok_or_else(|| format!("Terminal session '{session_id}' is not accepting input"))?;
        pty.write_bytes(payload.as_bytes()).await?;
        if session.connection_id().is_some() {
            // Only target shell integration can authoritatively report a remote cd.
            return Ok(());
        }

        let new_cwd = {
            let mut meta = session.meta.lock().await;
            if let Some(next_dir) = maybe_resolve_simple_cd(&meta.cwd, command) {
                if next_dir != meta.cwd {
                    meta.cwd = next_dir.clone();
                    Some(next_dir)
                } else {
                    None
                }
            } else {
                None
            }
        };

        if let Some(cwd) = new_cwd {
            emit_terminal_event(
                events,
                &TerminalEvent::CwdChanged {
                    session_id: session.id.clone(),
                    cwd,
                },
            );
        }

        Ok(())
    }

    /// Resizes the real PTY and updates stored terminal dimensions + replay history boundary.
    pub async fn resize(
        &self,
        session_id: &str,
        cols: u16,
        rows: u16,
        events: &DaemonEventBus,
    ) -> Result<(), String> {
        if cols == 0 || rows == 0 {
            return Err("Terminal dimensions cols and rows must be greater than 0".to_string());
        }
        let session = self.require_session(session_id).await?;
        let _resize_guard = session.resize_gate.lock().await;
        let (cols, rows) = if let Some(pty) = &session.pty {
            pty.resize(cols, rows).await?
        } else {
            (cols, rows)
        };
        {
            let mut meta = session.meta.lock().await;
            meta.cols = cols;
            meta.rows = rows;
            meta.history.record_resize(cols, rows);
        }
        emit_terminal_event(
            events,
            &TerminalEvent::Resized {
                session_id: session_id.to_string(),
                cols,
                rows,
            },
        );
        Ok(())
    }

    /// Sends a control signal to a terminal session.
    pub async fn signal(&self, session_id: &str, signal: &str) -> Result<(), String> {
        let session = self.require_session(session_id).await?;
        let normalized = signal.trim().to_ascii_uppercase();
        if matches!(normalized.as_str(), "SIGTERM" | "TERM" | "SIGKILL" | "KILL") {
            session.terminate(true).await;
            return Ok(());
        }

        if session.exited.load(Ordering::Acquire) {
            return Err(format!(
                "Terminal session '{session_id}' is not accepting input"
            ));
        }
        let pty = session
            .pty
            .as_ref()
            .ok_or_else(|| format!("Terminal session '{session_id}' is not accepting input"))?;

        match normalized.as_str() {
            "SIGINT" | "INT" => pty.write_bytes(&[0x03]).await,
            "SIGTSTP" | "TSTP" => pty.write_bytes(&[0x1a]).await,
            "SIGQUIT" | "QUIT" => pty.write_bytes(&[0x1c]).await,
            "EOF" => pty.write_bytes(&[0x04]).await,
            _ => Err(format!("Unsupported terminal signal: '{}'", signal.trim())),
        }
    }

    /// Acknowledges flow-control characters processed by the frontend terminal renderer.
    pub async fn acknowledge(&self, session_id: &str, char_count: usize) -> Result<(), String> {
        let session = self.require_session(session_id).await?;
        let mut meta = session.meta.lock().await;
        meta.acknowledged_chars = meta.acknowledged_chars.saturating_add(char_count);
        Ok(())
    }

    /// Reads full or incremental replay history for a terminal session.
    pub async fn get_history(
        &self,
        session_id: &str,
        after_offset: Option<u64>,
    ) -> Result<GetHistoryResponse, String> {
        let session = self.require_session(session_id).await?;
        let after = after_offset.unwrap_or(0);
        let limit = if after_offset.is_some() {
            INCREMENTAL_HISTORY_LIMIT
        } else {
            usize::MAX
        };
        let meta = session.meta.lock().await;
        Ok(meta
            .history
            .page(session_id.to_string(), after, limit, meta.cols, meta.rows))
    }

    /// Clears buffered replay output for a session while preserving its monotonic cursor.
    pub async fn clear_history(&self, session_id: &str) -> Result<(), String> {
        let session = self.require_session(session_id).await?;
        let mut meta = session.meta.lock().await;
        meta.history.clear();
        Ok(())
    }

    /// Reports whether OSC 633 shell integration sequences have been observed on this session.
    pub async fn has_shell_integration(&self, session_id: &str) -> Result<bool, String> {
        let session = self.require_session(session_id).await?;
        Ok(session.has_shell_integration.load(Ordering::Acquire))
    }

    /// Executes a command to completion (or timeout) either in the context of an existing
    /// terminal session or as a standalone one-shot shell invocation.
    pub async fn execute_command(
        &self,
        request: ExecuteCommandRequest,
        events: &DaemonEventBus,
    ) -> Result<ExecuteCommandResponse, String> {
        // Never interpret an explicitly SSH-scoped one-shot as a host command,
        // even when the caller did not supply an interactive session ID.
        if request
            .connection_id
            .as_deref()
            .is_some_and(|id| !id.is_empty())
        {
            return Err(SshPtyError::CaptureUnsupported.to_string());
        }
        let command_text = request.command.trim();
        if command_text.is_empty() {
            return Err("Command must not be empty".to_string());
        }

        let target_session = match request
            .session_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        {
            Some(sid) => Some(self.require_session(sid).await?),
            None => None,
        };

        if target_session
            .as_ref()
            .is_some_and(|s| s.connection_id().is_some())
        {
            return Err(SshPtyError::CaptureUnsupported.to_string());
        }
        let (shell_type, shell_path, cwd_path, mut env) = if let Some(session) = &target_session {
            let cwd = session.meta.lock().await.cwd.clone();
            (
                session.shell_type.clone(),
                session.shell_path.clone(),
                PathBuf::from(cwd),
                session.env.clone(),
            )
        } else {
            let (shell_type, shell_path) =
                resolve_shell(request.shell_id.as_deref(), request.shell_type.as_deref())?;
            let cwd_path = resolve_working_directory(request.cwd.as_deref())?;
            (shell_type, shell_path, cwd_path, HashMap::new())
        };

        if let Some(extra_env) = request.env {
            env.extend(extra_env);
        }

        let command_id = Uuid::new_v4().to_string();
        if let Some(session) = &target_session {
            emit_terminal_event(
                events,
                &TerminalEvent::CommandStarted {
                    session_id: session.id.clone(),
                    command: request.command.clone(),
                    command_id: command_id.clone(),
                },
            );
        }

        let mut cmd = configure_oneshot_shell_command(
            &shell_type,
            &shell_path,
            &request.command,
            &cwd_path,
            &env,
        );
        let mut child = cmd
            .spawn()
            .map_err(|err| format!("Failed to spawn command via '{shell_path}': {err}"))?;

        let stdout_task = child
            .stdout
            .take()
            .map(|reader| tokio::spawn(drain_reader_to_bytes(reader)));
        let stderr_task = child
            .stderr
            .take()
            .map(|reader| tokio::spawn(drain_reader_to_bytes(reader)));

        let timeout_ms = request
            .timeout_ms
            .filter(|&ms| ms > 0)
            .unwrap_or(DEFAULT_EXECUTE_TIMEOUT_MS);

        let (exit_code, completion_reason) =
            match timeout(Duration::from_millis(timeout_ms), child.wait()).await {
                Ok(Ok(status)) => (status.code(), "completed".to_string()),
                Ok(Err(err)) => {
                    if let Some(handle) = stdout_task {
                        handle.abort();
                    }
                    if let Some(handle) = stderr_task {
                        handle.abort();
                    }
                    return Err(format!("Failed waiting for command execution: {err}"));
                }
                Err(_) => {
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    (None, "timedOut".to_string())
                }
            };

        let mut combined = Vec::new();
        if let Some(mut handle) = stdout_task {
            match timeout(STREAM_DRAIN_WAIT, &mut handle).await {
                Ok(Ok(bytes)) => combined.extend_from_slice(&bytes),
                Ok(Err(_)) => {}
                Err(_) => handle.abort(),
            }
        }
        if let Some(mut handle) = stderr_task {
            match timeout(STREAM_DRAIN_WAIT, &mut handle).await {
                Ok(Ok(bytes)) => combined.extend_from_slice(&bytes),
                Ok(Err(_)) => {}
                Err(_) => handle.abort(),
            }
        }

        let output = String::from_utf8_lossy(&combined).into_owned();
        let prevent_history = request.prevent_history.unwrap_or(false);

        if let Some(session) = &target_session {
            if !output.is_empty() && !prevent_history {
                session.record_output_and_emit(events, output.clone()).await;
            }
            emit_terminal_event(
                events,
                &TerminalEvent::CommandFinished {
                    session_id: session.id.clone(),
                    command_id: command_id.clone(),
                    exit_code: exit_code.unwrap_or(-1),
                },
            );
        }

        Ok(ExecuteCommandResponse {
            command: request.command,
            command_id,
            output,
            exit_code,
            completion_reason,
        })
    }

    /// Closes (or force-kills when `immediate == true`) a terminal session and removes it.
    pub async fn close_session(
        &self,
        session_id: &str,
        immediate: bool,
        events: &DaemonEventBus,
    ) -> Result<(), String> {
        let session = {
            let mut guard = self.sessions.lock().await;
            let session = guard
                .get(session_id)
                .cloned()
                .ok_or_else(|| format!("Terminal session '{session_id}' not found"))?;
            if session.connection_id().is_none() {
                guard.remove(session_id);
            }
            session
        };
        // Reserve the ID through Exit/Destroyed. Cancellation releases the lease
        // so an ended session can still be pruned or explicitly closed.
        let _lease = match &session.pty {
            Some(SessionPty::Ssh(ssh)) => Some(
                ssh.close_lease
                    .try_acquire()
                    .map_err(|_| SshPtyError::Closed.to_string())?,
            ),
            _ => None,
        };
        session.terminate(immediate).await;
        let destroyed = TerminalEvent::SessionDestroyed {
            session_id: session_id.to_owned(),
        };
        if session.connection_id().is_some() {
            let mut guard = self.sessions.lock().await;
            if guard
                .get(session_id)
                .is_some_and(|s| Arc::ptr_eq(s, &session))
            {
                guard.remove(session_id);
                emit_terminal_event(events, &destroyed);
            }
        } else {
            emit_terminal_event(events, &destroyed);
        }
        Ok(())
    }

    /// Terminates and removes every active terminal session owned by this manager.
    pub async fn shutdown_all(&self, events: &DaemonEventBus) {
        let sessions: Vec<Arc<ManagedSession>> = {
            let mut guard = self.sessions.lock().await;
            guard.drain().map(|(_, session)| session).collect()
        };

        for session in sessions {
            session.terminate(true).await;
            emit_terminal_event(
                events,
                &TerminalEvent::SessionDestroyed {
                    session_id: session.id.clone(),
                },
            );
        }
    }

    /// Prunes exited/stopped sessions beyond the default retention cap or max age.
    pub async fn prune_exited_sessions(&self) -> usize {
        self.prune_exited_sessions_with(MAX_RETAINED_EXITED_SESSIONS, EXITED_SESSION_MAX_AGE_MS)
            .await
    }

    /// Prunes exited/stopped sessions older than `max_age_ms` or exceeding `max_retained`
    /// (oldest exited first), so replay buffers do not accumulate unboundedly.
    pub async fn prune_exited_sessions_with(&self, max_retained: usize, max_age_ms: i64) -> usize {
        let snapshot: Vec<(String, Arc<ManagedSession>)> = {
            let guard = self.sessions.lock().await;
            guard
                .iter()
                .map(|(id, session)| (id.clone(), Arc::clone(session)))
                .collect()
        };

        let now_ms = Utc::now().timestamp_millis();
        let mut to_remove: Vec<(String, Arc<ManagedSession>)> = Vec::new();
        let mut retained_candidates: Vec<(i64, String, Arc<ManagedSession>)> = Vec::new();

        for (id, session) in snapshot {
            if !session.exited.load(Ordering::Acquire) {
                continue;
            }
            let meta = session.meta.lock().await;
            if meta.status == SessionStatus::Running {
                continue;
            }
            let exited_at = meta.exited_at_ms.unwrap_or(session.created_at_ms);
            drop(meta);

            if max_age_ms >= 0 && now_ms.saturating_sub(exited_at) >= max_age_ms {
                to_remove.push((id, session));
            } else {
                retained_candidates.push((exited_at, id, session));
            }
        }

        if retained_candidates.len() > max_retained {
            retained_candidates.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
            let excess = retained_candidates.len() - max_retained;
            for (_, id, session) in retained_candidates.into_iter().take(excess) {
                to_remove.push((id, session));
            }
        }

        if to_remove.is_empty() {
            return 0;
        }

        let mut removed = 0usize;
        let mut guard = self.sessions.lock().await;
        for (id, target) in to_remove {
            let should_remove = guard
                .get(&id)
                .is_some_and(|cur| Arc::ptr_eq(cur, &target) && cur.exited.load(Ordering::Acquire)
                    && !matches!(&cur.pty, Some(SessionPty::Ssh(ssh)) if ssh.close_lease.available_permits() == 0));
            if should_remove {
                guard.remove(&id);
                removed += 1;
            }
        }
        removed
    }
}

// ─── Parameter Helpers & Router Registration ─────────────────────────────────

fn extract_session_id(params: &Value) -> Result<String, String> {
    let req = unwrap_request(params);
    req.get("sessionId")
        .or_else(|| req.get("session_id"))
        .or_else(|| req.get("id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .ok_or_else(|| "Missing 'sessionId' parameter".to_string())
}

fn extract_optional_u64(req: &Value, keys: &[&str]) -> Result<Option<u64>, String> {
    for key in keys {
        if let Some(value) = req.get(*key) {
            return match value {
                Value::Null => Ok(None),
                Value::Number(num) => num
                    .as_u64()
                    .map(Some)
                    .ok_or_else(|| format!("Parameter '{key}' must be a non-negative integer")),
                _ => Err(format!("Parameter '{key}' must be a non-negative integer")),
            };
        }
    }
    Ok(None)
}

fn parse_create_request(params: &Value) -> Result<CreateSessionRequest, String> {
    let req = unwrap_request(params);
    if req.is_null() {
        return Ok(CreateSessionRequest::default());
    }
    serde_json::from_value(req.clone())
        .map_err(|err| format!("Invalid terminal_create request: {err}"))
}

fn parse_execute_request(params: &Value) -> Result<ExecuteCommandRequest, String> {
    let req = unwrap_request(params);
    serde_json::from_value(req.clone())
        .map_err(|err| format!("Invalid terminal_execute request: {err}"))
}

fn serialize_result<T: Serialize>(value: &T, label: &str) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|err| format!("Failed to serialize {label}: {err}"))
}

/// Registers all terminal session and shell execution JSON-RPC commands on `router`.
pub fn register_terminal_commands(router: &mut DaemonRouter, manager: Arc<TerminalManager>) {
    // 1. terminal_get_shells
    {
        let manager = Arc::clone(&manager);
        router.register("terminal_get_shells", move |_params, _events| {
            let manager = Arc::clone(&manager);
            async move {
                let shells = tokio::task::spawn_blocking(move || manager.available_shells())
                    .await
                    .map_err(|err| format!("Shell discovery task failed: {err}"))?;
                serialize_result(&shells, "shell list")
            }
        });
    }

    // 2. terminal_create
    {
        let manager = Arc::clone(&manager);
        router.register("terminal_create", move |params, events| {
            let manager = Arc::clone(&manager);
            async move {
                let request = parse_create_request(&params)?;
                let session = manager
                    .create_session(request, events)
                    .await
                    .map_err(|e| e.to_string())?;
                serialize_result(&session, "terminal session")
            }
        });
    }

    // 3. terminal_get
    {
        let manager = Arc::clone(&manager);
        router.register("terminal_get", move |params, _events| {
            let manager = Arc::clone(&manager);
            async move {
                let session_id = extract_session_id(&params)?;
                let session = manager.get_session(&session_id).await?;
                serialize_result(&session, "terminal session")
            }
        });
    }

    // 4. terminal_list
    {
        let manager = Arc::clone(&manager);
        router.register("terminal_list", move |params, _events| {
            let manager = Arc::clone(&manager);
            async move {
                let req = unwrap_request(&params);
                let workspace_id = req
                    .get("workspaceId")
                    .or_else(|| req.get("workspace_id"))
                    .and_then(Value::as_str);
                let sessions = manager.list_sessions(workspace_id).await;
                serialize_result(&sessions, "terminal session list")
            }
        });
    }

    // 5. terminal_write
    {
        let manager = Arc::clone(&manager);
        router.register("terminal_write", move |params, _events| {
            let manager = Arc::clone(&manager);
            async move {
                let req = unwrap_request(&params);
                let parsed: WriteRequest = serde_json::from_value(req.clone())
                    .map_err(|err| format!("Invalid terminal_write request: {err}"))?;
                manager.write(&parsed.session_id, &parsed.data).await?;
                Ok(Value::Null)
            }
        });
    }

    // 6. terminal_resize
    {
        let manager = Arc::clone(&manager);
        router.register("terminal_resize", move |params, events| {
            let manager = Arc::clone(&manager);
            async move {
                let req = unwrap_request(&params);
                let parsed: ResizeRequest = serde_json::from_value(req.clone())
                    .map_err(|err| format!("Invalid terminal_resize request: {err}"))?;
                manager
                    .resize(&parsed.session_id, parsed.cols, parsed.rows, &events)
                    .await?;
                Ok(Value::Null)
            }
        });
    }

    // 7. terminal_close
    {
        let manager = Arc::clone(&manager);
        router.register("terminal_close", move |params, events| {
            let manager = Arc::clone(&manager);
            async move {
                let req = unwrap_request(&params);
                let parsed: CloseSessionRequest = serde_json::from_value(req.clone())
                    .map_err(|err| format!("Invalid terminal_close request: {err}"))?;
                manager
                    .close_session(
                        &parsed.session_id,
                        parsed.immediate.unwrap_or(false),
                        &events,
                    )
                    .await?;
                Ok(Value::Null)
            }
        });
    }

    // 8. terminal_kill (force-close alias)
    {
        let manager = Arc::clone(&manager);
        router.register("terminal_kill", move |params, events| {
            let manager = Arc::clone(&manager);
            async move {
                let session_id = extract_session_id(&params)?;
                manager.close_session(&session_id, true, &events).await?;
                Ok(Value::Null)
            }
        });
    }

    // 9. terminal_signal & 10. terminal_send_signal
    for command_name in ["terminal_signal", "terminal_send_signal"] {
        let manager = Arc::clone(&manager);
        router.register(command_name, move |params, _events| {
            let manager = Arc::clone(&manager);
            async move {
                let req = unwrap_request(&params);
                let parsed: SignalRequest = serde_json::from_value(req.clone())
                    .map_err(|err| format!("Invalid terminal_signal request: {err}"))?;
                manager.signal(&parsed.session_id, &parsed.signal).await?;
                Ok(Value::Null)
            }
        });
    }

    // 11. terminal_interrupt
    {
        let manager = Arc::clone(&manager);
        router.register("terminal_interrupt", move |params, _events| {
            let manager = Arc::clone(&manager);
            async move {
                let session_id = extract_session_id(&params)?;
                manager.signal(&session_id, "SIGINT").await?;
                Ok(Value::Null)
            }
        });
    }

    // 12. terminal_ack & 13. terminal_acknowledge_data
    for command_name in ["terminal_ack", "terminal_acknowledge_data"] {
        let manager = Arc::clone(&manager);
        router.register(command_name, move |params, _events| {
            let manager = Arc::clone(&manager);
            async move {
                let req = unwrap_request(&params);
                let parsed: AcknowledgeRequest = serde_json::from_value(req.clone())
                    .map_err(|err| format!("Invalid terminal_ack request: {err}"))?;
                manager
                    .acknowledge(&parsed.session_id, parsed.char_count)
                    .await?;
                Ok(Value::Null)
            }
        });
    }

    // 14. terminal_execute & 15. terminal_execute_command
    for command_name in ["terminal_execute", "terminal_execute_command"] {
        let manager = Arc::clone(&manager);
        router.register(command_name, move |params, events| {
            let manager = Arc::clone(&manager);
            async move {
                let request = parse_execute_request(&params)?;
                let response = manager.execute_command(request, &events).await?;
                serialize_result(&response, "command execution response")
            }
        });
    }

    // 16. terminal_send_command
    {
        let manager = Arc::clone(&manager);
        router.register("terminal_send_command", move |params, events| {
            let manager = Arc::clone(&manager);
            async move {
                let req = unwrap_request(&params);
                let parsed: SendCommandRequest = serde_json::from_value(req.clone())
                    .map_err(|err| format!("Invalid terminal_send_command request: {err}"))?;
                manager
                    .send_command(&parsed.session_id, &parsed.command, &events)
                    .await?;
                Ok(Value::Null)
            }
        });
    }

    // 17. terminal_has_shell_integration
    {
        let manager = Arc::clone(&manager);
        router.register("terminal_has_shell_integration", move |params, _events| {
            let manager = Arc::clone(&manager);
            async move {
                let session_id = extract_session_id(&params)?;
                let has_integration = manager.has_shell_integration(&session_id).await?;
                Ok(Value::Bool(has_integration))
            }
        });
    }

    // 18. terminal_get_history
    {
        let manager = Arc::clone(&manager);
        router.register("terminal_get_history", move |params, _events| {
            let manager = Arc::clone(&manager);
            async move {
                let req = unwrap_request(&params);
                let session_id = extract_session_id(&params)?;
                let after_offset = extract_optional_u64(req, &["afterOffset", "after_offset"])?;
                let history = manager.get_history(&session_id, after_offset).await?;
                serialize_result(&history, "terminal history")
            }
        });
    }

    // 19. terminal_clear
    {
        let manager = Arc::clone(&manager);
        router.register("terminal_clear", move |params, _events| {
            let manager = Arc::clone(&manager);
            async move {
                let session_id = extract_session_id(&params)?;
                manager.clear_history(&session_id).await?;
                Ok(Value::Null)
            }
        });
    }

    // 20. terminal_shutdown_all
    {
        let manager = Arc::clone(&manager);
        router.register("terminal_shutdown_all", move |_params, events| {
            let manager = Arc::clone(&manager);
            async move {
                manager.shutdown_all(&events).await;
                Ok(Value::Null)
            }
        });
    }
}

// ─── Unit Tests ──────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use crate::HostEventEnvelope;
    use serde_json::json;
    use tokio::sync::broadcast;

    #[tokio::test]
    async fn ssh_unknown_connection_fails_before_local_shell_or_cwd_resolution() {
        let manager = TerminalManager::new();
        let events = DaemonEventBus::new(32);
        let mut rx = events.subscribe();
        let request = CreateSessionRequest {
            session_id: Some("unknown-target".into()),
            connection_id: Some("not-a-live-ssh-transport".into()),
            shell_id: Some("not-a-local-shell".into()),
            working_directory: Some("/remote/only/not-on-the-controller".into()),
            ..Default::default()
        };
        let error = manager.create_session(request, events).await.unwrap_err();
        assert_eq!(error, TerminalCreateError::Ssh(SshPtyError::NotConnected));
        assert!(manager.list_sessions(None).await.is_empty());
        let event: TerminalEvent = serde_json::from_value(rx.try_recv().unwrap().payload).unwrap();
        assert!(
            matches!(event, TerminalEvent::Error { code: Some(code), .. } if code == "SSH_NOT_CONNECTED")
        );
        assert!(rx.try_recv().is_err(), "no Ready, Created, or local output");
        let request =
            parse_execute_request(&json!({"connection_id":"missing","command":"echo never-local"}))
                .unwrap();
        assert_eq!(
            manager
                .execute_command(request, &DaemonEventBus::new(32))
                .await
                .unwrap_err(),
            SshPtyError::CaptureUnsupported.to_string()
        );
    }

    #[test]
    fn ssh_cwd_is_posix_data_not_interactive_input() {
        assert_eq!(remote_cd("/").unwrap(), "cd / || exit 1\n");
        assert_eq!(remote_cd("~").unwrap(), "cd \"$HOME\" || exit 1\n");
        assert_eq!(
            remote_cd("~/a'b $(test)").unwrap(),
            "cd \"$HOME\"/'a'\\''b $(test)' || exit 1\n"
        );
        assert_eq!(remote_cd("-").unwrap(), "cd ./- || exit 1\n");
        for path in ["/tmp/bad\ncommand", "/tmp/\r", "/tmp/\x03", "/tmp/\x7f"] {
            assert_eq!(remote_cd(path), Err(SshPtyError::InvalidCwd));
        }
    }

    #[derive(Debug, PartialEq, Eq)]
    enum ObservedSshOp {
        Write(Vec<u8>),
        Resize(u16, u16),
        Close(bool),
    }

    struct FixtureChannel {
        rx: mpsc::UnboundedReceiver<Result<SshPtyEvent, SshPtyError>>,
        ops: mpsc::UnboundedSender<ObservedSshOp>,
    }
    #[async_trait::async_trait]
    impl SshPtyChannel for FixtureChannel {
        async fn read(&mut self) -> Result<SshPtyEvent, SshPtyError> {
            self.rx
                .recv()
                .await
                .unwrap_or(Err(SshPtyError::Disconnected))
        }
        async fn write(&mut self, bytes: &[u8]) -> Result<(), SshPtyError> {
            self.ops.send(ObservedSshOp::Write(bytes.to_vec())).unwrap();
            if bytes == b"stall" {
                return std::future::pending().await;
            }
            Ok(())
        }
        async fn resize(&mut self, cols: u16, rows: u16) -> Result<(), SshPtyError> {
            self.ops.send(ObservedSshOp::Resize(cols, rows)).unwrap();
            Ok(())
        }
        async fn close(self: Box<Self>, force: bool) {
            let _ = self.ops.send(ObservedSshOp::Close(force));
        }
    }

    struct OpenedChannel {
        id: String,
        cols: u16,
        rows: u16,
        cwd: String,
        frames: mpsc::UnboundedSender<Result<SshPtyEvent, SshPtyError>>,
        ops: mpsc::UnboundedReceiver<ObservedSshOp>,
    }
    struct FixtureSsh(mpsc::UnboundedSender<OpenedChannel>);
    #[async_trait::async_trait]
    impl SshPtyProvider for FixtureSsh {
        async fn open(
            &self,
            id: &str,
            cols: u16,
            rows: u16,
            cwd: Option<&str>,
        ) -> Result<(Box<dyn SshPtyChannel>, String), SshPtyError> {
            let (frames, rx) = mpsc::unbounded_channel();
            let (tx, ops) = mpsc::unbounded_channel();
            let cwd = cwd.unwrap_or("/remote/home").to_owned();
            self.0
                .send(OpenedChannel {
                    id: id.into(),
                    cols,
                    rows,
                    cwd: cwd.clone(),
                    frames,
                    ops,
                })
                .unwrap();
            Ok((Box::new(FixtureChannel { rx, ops: tx }), cwd))
        }
    }

    fn ssh_fixture() -> (
        Arc<TerminalManager>,
        DaemonEventBus,
        mpsc::UnboundedReceiver<OpenedChannel>,
    ) {
        let (tx, rx) = mpsc::unbounded_channel();
        (
            Arc::new(TerminalManager {
                ssh: Arc::new(FixtureSsh(tx)),
                ..TerminalManager::new()
            }),
            DaemonEventBus::new(128),
            rx,
        )
    }

    async fn open_fixture(
        manager: &TerminalManager,
        events: &DaemonEventBus,
        id: &str,
    ) -> SessionResponse {
        manager
            .create_session(
                CreateSessionRequest {
                    session_id: Some(id.into()),
                    connection_id: Some("same-transport".into()),
                    cols: Some(111),
                    rows: Some(37),
                    working_directory: Some("/remote/only path".into()),
                    shell_id: Some("must-not-resolve-a-local-shell".into()),
                    ..Default::default()
                },
                events.clone(),
            )
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn ssh_sessions_share_transport_not_input_resize_history_or_exit() {
        let (manager, events, mut opens) = ssh_fixture();
        let mut bus = events.subscribe();
        let a = open_fixture(&manager, &events, "a").await;
        open_fixture(&manager, &events, "b").await;
        let mut first = opens.try_recv().unwrap();
        let mut second = opens.try_recv().unwrap();
        assert_eq!(
            (
                first.id.as_str(),
                first.cols,
                first.rows,
                first.cwd.as_str()
            ),
            ("same-transport", 111, 37, "/remote/only path")
        );
        assert_eq!(a.connection_id.as_deref(), Some(first.id.as_str()));
        assert_eq!(a.initial_cwd.as_deref(), Some(first.cwd.as_str()));
        assert_eq!(a.pid, None);

        manager.write("a", "input").await.unwrap();
        manager.resize("a", 153, 55, &events).await.unwrap();
        manager.send_command("a", "cd /", &events).await.unwrap();
        assert_eq!(
            first.ops.try_recv().unwrap(),
            ObservedSshOp::Write(b"input".to_vec())
        );
        assert_eq!(
            first.ops.try_recv().unwrap(),
            ObservedSshOp::Resize(153, 55)
        );
        assert_eq!(
            first.ops.try_recv().unwrap(),
            ObservedSshOp::Write(b"cd /\n".to_vec())
        );
        assert!(second.ops.try_recv().is_err());
        assert_eq!(
            manager.get_session("a").await.unwrap().cwd,
            "/remote/only path"
        );
        assert_eq!(manager.get_session("b").await.unwrap().cols, 111);
        let scoped_exec = parse_execute_request(
            &json!({"sessionId":"a","command":"echo should-not-run-locally"}),
        )
        .unwrap();
        assert_eq!(
            manager
                .execute_command(scoped_exec, &events)
                .await
                .unwrap_err(),
            SshPtyError::CaptureUnsupported.to_string()
        );

        first
            .frames
            .send(Ok(SshPtyEvent::Data(vec![0xe4, 0xb8])))
            .unwrap();
        first
            .frames
            .send(Ok(SshPtyEvent::Data(vec![0xad, b'\n'])))
            .unwrap();
        first
            .frames
            .send(Ok(SshPtyEvent::End(PtyTermination::Status(37))))
            .unwrap();
        let emitted = collect_terminal_events_until(&mut bus, Duration::from_secs(3), |evts| {
            evts.iter()
                .any(|e| matches!(e, TerminalEvent::Exit { session_id, .. } if session_id == "a"))
        })
        .await;
        assert!(matches!(
            emitted.last(),
            Some(TerminalEvent::Exit {
                exit_code: Some(37),
                ..
            })
        ));
        assert!(emitted.iter().any(|e| matches!(e, TerminalEvent::Data {session_id, data} if session_id == "a" && data == "中\n")));
        assert_eq!(
            manager.session_metrics("a").await.unwrap().exit_code,
            Some(37)
        );
        assert_eq!(manager.get_history("a", None).await.unwrap().data, "中\n");
        assert!(manager
            .get_history("b", None)
            .await
            .unwrap()
            .data
            .is_empty());
        assert_eq!(first.ops.try_recv().unwrap(), ObservedSshOp::Close(false));
        assert!(first.frames.is_closed());
        manager.write("b", "still live").await.unwrap();
        assert_eq!(
            second.ops.try_recv().unwrap(),
            ObservedSshOp::Write(b"still live".to_vec())
        );

        drop(second.frames); // transport disappears without any further RPC
        let ended = collect_terminal_events_until(&mut bus, Duration::from_secs(3), |evts| {
            evts.iter()
                .any(|e| matches!(e, TerminalEvent::Exit {session_id, ..} if session_id == "b"))
        })
        .await;
        assert!(ended.iter().any(|e| matches!(e, TerminalEvent::Error {code: Some(code), ..} if code == "SSH_PTY_DISCONNECTED")));
        assert!(matches!(
            ended.last(),
            Some(TerminalEvent::Exit {
                exit_code: None,
                ..
            })
        ));
        assert_eq!(second.ops.try_recv().unwrap(), ObservedSshOp::Close(false));
        assert!(manager.write("b", "late").await.is_err());
        assert_eq!(manager.prune_exited_sessions_with(0, -1).await, 2);
    }

    #[tokio::test]
    async fn ssh_exit_events_preserve_uint32_without_inventing_status_on_signal_or_close() {
        let (manager, events, mut opens) = ssh_fixture();
        for (id, report, code, error) in [
            (
                "wide",
                PtyTermination::Status(u32::MAX),
                Some(i64::from(u32::MAX)),
                None,
            ),
            (
                "signal",
                PtyTermination::Signal,
                None,
                Some("SSH_PTY_EXIT_SIGNAL"),
            ),
            (
                "no-report",
                PtyTermination::Unreported,
                None,
                Some("SSH_PTY_NO_EXIT_STATUS"),
            ),
        ] {
            let mut bus = events.subscribe();
            open_fixture(&manager, &events, id).await;
            let channel = opens.try_recv().unwrap();
            channel.frames.send(Ok(SshPtyEvent::End(report))).unwrap();
            let emitted = collect_terminal_events_until(&mut bus, Duration::from_secs(2), |evts| {
                matches!(evts.last(), Some(TerminalEvent::Exit { .. }))
            })
            .await;
            assert!(
                matches!(emitted.last(), Some(TerminalEvent::Exit {session_id, exit_code}) if session_id == id && *exit_code == code)
            );
            assert_eq!(manager.session_metrics(id).await.unwrap().exit_code, code);
            let actual_error = emitted.iter().find_map(|e| match e {
                TerminalEvent::Error { code, .. } => code.as_deref(),
                _ => None,
            });
            assert_eq!(actual_error, error);
        }
    }

    #[tokio::test]
    async fn ssh_close_and_kill_release_channel_even_with_stalled_write() {
        for immediate in [false, true] {
            let (manager, events, mut opens) = ssh_fixture();
            let mut bus = events.subscribe();
            open_fixture(&manager, &events, "busy").await;
            let mut channel = opens.try_recv().unwrap();
            let writer = tokio::spawn({
                let manager = Arc::clone(&manager);
                async move { manager.write("busy", "stall").await }
            });
            assert_eq!(
                channel.ops.recv().await,
                Some(ObservedSshOp::Write(b"stall".to_vec()))
            );
            timeout(
                Duration::from_secs(2),
                manager.close_session("busy", immediate, &events),
            )
            .await
            .unwrap()
            .unwrap();
            assert!(writer.await.unwrap().is_err());
            assert_eq!(
                channel.ops.try_recv().unwrap(),
                ObservedSshOp::Close(immediate)
            );
            assert!(channel.frames.is_closed());
            assert!(manager.list_sessions(None).await.is_empty());
            let ended = collect_terminal_events_until(&mut bus, Duration::from_secs(1), |evts| {
                matches!(evts.last(), Some(TerminalEvent::SessionDestroyed { .. }))
            })
            .await;
            assert!(matches!(
                ended.as_slice(),
                [
                    ..,
                    TerminalEvent::Exit { .. },
                    TerminalEvent::SessionDestroyed { .. }
                ]
            ));
        }
    }

    #[tokio::test]
    async fn host_workspace_snapshot_does_not_turn_an_explicit_local_pty_into_ssh() {
        let (manager, events, mut opens) = ssh_fixture();
        let session = manager
            .create_session(
                CreateSessionRequest {
                    connection_id: Some(String::new()),
                    host_workspace_target: Some(HostTerminalWorkspaceTarget {
                        root_path: "/fixture/ssh-workspace".into(),
                        connection_id: Some("workspace-owner".into()),
                    }),
                    shell_type: Some(test_shell_type().into()),
                    ..Default::default()
                },
                events.clone(),
            )
            .await
            .unwrap();
        assert!(session.connection_id.is_none());
        assert!(opens.try_recv().is_err());
        manager
            .close_session(&session.id, true, &events)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn ssh_dropping_the_owner_reaps_an_idle_channel() {
        let (manager, events, mut opens) = ssh_fixture();
        open_fixture(&manager, &events, "idle").await;
        let mut channel = opens.try_recv().unwrap();
        drop(manager);
        assert!(matches!(
            timeout(Duration::from_secs(2), channel.ops.recv()).await,
            Ok(Some(ObservedSshOp::Close(_)))
        ));
        timeout(Duration::from_secs(2), channel.frames.closed())
            .await
            .unwrap();
    }

    fn test_shell_type() -> &'static str {
        if cfg!(windows) {
            "cmd"
        } else {
            "sh"
        }
    }

    fn test_line_ending() -> &'static str {
        if cfg!(windows) {
            "\r\n"
        } else {
            "\n"
        }
    }

    fn build_test_router() -> (DaemonRouter, Arc<TerminalManager>, DaemonEventBus) {
        let mut router = DaemonRouter::new();
        let manager = Arc::new(TerminalManager::new());
        register_terminal_commands(&mut router, Arc::clone(&manager));
        let events = DaemonEventBus::new(128);
        (router, manager, events)
    }

    async fn collect_terminal_events_until<F>(
        rx: &mut broadcast::Receiver<HostEventEnvelope>,
        deadline: Duration,
        mut predicate: F,
    ) -> Vec<TerminalEvent>
    where
        F: FnMut(&[TerminalEvent]) -> bool,
    {
        let mut collected = Vec::new();
        let start = tokio::time::Instant::now();
        while start.elapsed() < deadline {
            if predicate(&collected) {
                break;
            }
            let remaining = deadline.saturating_sub(start.elapsed());
            match timeout(remaining, rx.recv()).await {
                Ok(Ok(envelope)) if envelope.event == TERMINAL_EVENT_NAME => {
                    if let Ok(parsed) = serde_json::from_value::<TerminalEvent>(envelope.payload) {
                        collected.push(parsed);
                    }
                }
                Ok(Ok(_)) => continue,
                Ok(Err(broadcast::error::RecvError::Lagged(_))) => continue,
                Ok(Err(broadcast::error::RecvError::Closed)) | Err(_) => break,
            }
        }
        collected
    }

    #[tokio::test]
    async fn registers_all_expected_terminal_commands_and_discovers_shells() {
        let (router, _manager, events) = build_test_router();
        let registered = router.registered_commands();

        let expected = [
            "terminal_ack",
            "terminal_acknowledge_data",
            "terminal_clear",
            "terminal_close",
            "terminal_create",
            "terminal_execute",
            "terminal_execute_command",
            "terminal_get",
            "terminal_get_history",
            "terminal_get_shells",
            "terminal_has_shell_integration",
            "terminal_interrupt",
            "terminal_kill",
            "terminal_list",
            "terminal_resize",
            "terminal_send_command",
            "terminal_send_signal",
            "terminal_shutdown_all",
            "terminal_signal",
            "terminal_write",
        ];
        assert_eq!(registered.len(), expected.len());
        for cmd in expected {
            assert!(
                registered.iter().any(|name| name == cmd),
                "missing expected command '{cmd}'"
            );
        }

        let resp = router
            .dispatch("terminal_get_shells", Value::Null, events)
            .await;
        assert!(resp.error.is_none(), "unexpected error: {:?}", resp.error);
        let shells: Vec<ShellInfo> = serde_json::from_value(resp.result.unwrap()).unwrap();
        assert!(!shells.is_empty(), "expected at least one local shell");
        for shell in &shells {
            assert!(!shell.id.is_empty());
            assert!(!shell.shell_type.is_empty());
            assert!(!shell.name.is_empty());
            assert!(!shell.path.is_empty());
            assert!(shell.available);
        }
    }

    #[tokio::test]
    async fn executes_oneshot_commands_and_handles_timeouts() {
        let (router, _manager, events) = build_test_router();

        // Standalone one-shot execution via `terminal_execute_command` (nested request envelope).
        let ok_resp = router
            .dispatch(
                "terminal_execute_command",
                json!({
                    "request": {
                        "command": "echo flint-oneshot-ok",
                        "shellType": test_shell_type(),
                        "timeoutMs": 5000
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(
            ok_resp.error.is_none(),
            "unexpected error: {:?}",
            ok_resp.error
        );
        let parsed: ExecuteCommandResponse =
            serde_json::from_value(ok_resp.result.unwrap()).unwrap();
        assert_eq!(parsed.completion_reason, "completed");
        assert_eq!(parsed.exit_code, Some(0));
        assert!(
            parsed.output.contains("flint-oneshot-ok"),
            "unexpected output: {:?}",
            parsed.output
        );
        assert!(!parsed.command_id.is_empty());

        // Timeout handling (flat parameters).
        let sleep_cmd = if cfg!(windows) {
            "ping -n 6 127.0.0.1 > nul"
        } else {
            "sleep 5"
        };
        let timeout_resp = router
            .dispatch(
                "terminal_execute",
                json!({
                    "command": sleep_cmd,
                    "shellType": test_shell_type(),
                    "timeoutMs": 150
                }),
                events,
            )
            .await;
        assert!(
            timeout_resp.error.is_none(),
            "unexpected error: {:?}",
            timeout_resp.error
        );
        let timed_out: ExecuteCommandResponse =
            serde_json::from_value(timeout_resp.result.unwrap()).unwrap();
        assert_eq!(timed_out.completion_reason, "timedOut");
        assert_eq!(timed_out.exit_code, None);
    }

    #[tokio::test]
    async fn interactive_session_streams_output_tracks_history_resizes_and_closes() {
        let (router, manager, events) = build_test_router();
        let mut rx = events.subscribe();

        let create_resp = router
            .dispatch(
                "terminal_create",
                json!({
                    "request": {
                        "name": "Test Shell",
                        "shellType": test_shell_type(),
                        "cols": 100,
                        "rows": 30,
                        "source": "manual"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(
            create_resp.error.is_none(),
            "create failed: {:?}",
            create_resp.error
        );
        let session: SessionResponse = serde_json::from_value(create_resp.result.unwrap()).unwrap();
        assert_eq!(session.name, "Test Shell");
        assert_eq!(session.status, "Running");
        assert_eq!(session.cols, 100);
        assert_eq!(session.rows, 30);
        assert_eq!(session.source, "manual");
        assert!(session.pid.is_some());

        // Verify terminal_get and terminal_list.
        let get_resp = router
            .dispatch(
                "terminal_get",
                json!({ "sessionId": session.id }),
                events.clone(),
            )
            .await;
        assert!(get_resp.error.is_none());
        let fetched: SessionResponse = serde_json::from_value(get_resp.result.unwrap()).unwrap();
        assert_eq!(fetched.id, session.id);

        let list_resp = router
            .dispatch("terminal_list", Value::Null, events.clone())
            .await;
        assert!(list_resp.error.is_none());
        let listed: Vec<SessionResponse> =
            serde_json::from_value(list_resp.result.unwrap()).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, session.id);

        // Write a command whose output marker does not appear literally in the echoed input.
        let marker = "flint-live-stream-42";
        let write_data = if cfg!(windows) {
            format!("echo flint-live-stream-4^2{}", test_line_ending())
        } else {
            format!(
                "printf '%s-%s\\n' flint-live-stream 42{}",
                test_line_ending()
            )
        };
        let write_resp = router
            .dispatch(
                "terminal_write",
                json!({
                    "request": {
                        "sessionId": session.id,
                        "data": write_data
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(
            write_resp.error.is_none(),
            "write failed: {:?}",
            write_resp.error
        );

        let collected = collect_terminal_events_until(&mut rx, Duration::from_secs(5), |evts| {
            let mut combined = String::new();
            for ev in evts {
                if let TerminalEvent::Data { session_id, data } = ev {
                    if session_id == &session.id {
                        combined.push_str(data);
                    }
                }
            }
            combined.contains(marker)
        })
        .await;

        assert!(
            collected.iter().any(|ev| matches!(
                ev,
                TerminalEvent::SessionCreated { session_id, .. } if session_id == &session.id
            )),
            "expected SessionCreated event"
        );
        assert!(
            collected.iter().any(|ev| matches!(
                ev,
                TerminalEvent::Ready { session_id, .. } if session_id == &session.id
            )),
            "expected Ready event"
        );
        let streamed_output: String = collected
            .iter()
            .filter_map(|ev| match ev {
                TerminalEvent::Data { session_id, data } if session_id == &session.id => {
                    Some(data.as_str())
                }
                _ => None,
            })
            .collect();
        assert!(
            streamed_output.contains(marker),
            "expected streamed output to contain '{marker}', got '{streamed_output}'"
        );

        // Allow trailing prompt bytes from the PTY shell to settle before checking incremental tail.
        tokio::time::sleep(Duration::from_millis(100)).await;

        // Inspect replay history (full + incremental).
        let history_resp = router
            .dispatch(
                "terminal_get_history",
                json!({ "sessionId": session.id }),
                events.clone(),
            )
            .await;
        assert!(history_resp.error.is_none());
        let history: GetHistoryResponse =
            serde_json::from_value(history_resp.result.unwrap()).unwrap();
        assert!(history.data.contains(marker));
        assert!(history.history_size > 0);
        assert_eq!(history.next_offset, history.cursor);
        assert_eq!(history.cols, 100);
        assert_eq!(history.rows, 30);

        let tail_resp = router
            .dispatch(
                "terminal_get_history",
                json!({ "sessionId": session.id, "afterOffset": history.cursor }),
                events.clone(),
            )
            .await;
        assert!(tail_resp.error.is_none());
        let tail: GetHistoryResponse = serde_json::from_value(tail_resp.result.unwrap()).unwrap();
        assert!(tail.data.is_empty());
        assert!(!tail.truncated);

        // Resize, acknowledge, shell integration probe, and clear history.
        let resize_resp = router
            .dispatch(
                "terminal_resize",
                json!({ "request": { "sessionId": session.id, "cols": 132, "rows": 42 } }),
                events.clone(),
            )
            .await;
        assert!(resize_resp.error.is_none());

        // ConPTY may emit a resize redraw frame; let it flush before clearing history.
        tokio::time::sleep(Duration::from_millis(100)).await;

        let ack_resp = router
            .dispatch(
                "terminal_ack",
                json!({ "request": { "sessionId": session.id, "charCount": 64 } }),
                events.clone(),
            )
            .await;
        assert!(ack_resp.error.is_none());

        let metrics = manager.session_metrics(&session.id).await.unwrap();
        assert_eq!(metrics.acknowledged_chars, 64);
        assert_eq!(metrics.exit_code, None);
        assert!(metrics.history_bytes > 0);
        assert!(metrics.cursor >= history.cursor);

        let integ_resp = router
            .dispatch(
                "terminal_has_shell_integration",
                json!({ "sessionId": session.id }),
                events.clone(),
            )
            .await;
        assert_eq!(integ_resp.result, Some(Value::Bool(false)));

        let clear_resp = router
            .dispatch(
                "terminal_clear",
                json!({ "sessionId": session.id }),
                events.clone(),
            )
            .await;
        assert!(clear_resp.error.is_none());

        let cleared_history: GetHistoryResponse = serde_json::from_value(
            router
                .dispatch(
                    "terminal_get_history",
                    json!({ "sessionId": session.id }),
                    events.clone(),
                )
                .await
                .result
                .unwrap(),
        )
        .unwrap();
        assert!(cleared_history.data.is_empty());
        assert_eq!(cleared_history.history_size, 0);
        assert_eq!(cleared_history.cols, 132);
        assert_eq!(cleared_history.rows, 42);
        assert!(cleared_history.cursor >= history.cursor);

        // Close session and confirm SessionDestroyed event and removal.
        let close_resp = router
            .dispatch(
                "terminal_close",
                json!({ "request": { "sessionId": session.id, "immediate": true } }),
                events.clone(),
            )
            .await;
        assert!(close_resp.error.is_none());

        let close_events = collect_terminal_events_until(&mut rx, Duration::from_secs(2), |evts| {
            evts.iter().any(|ev| {
                matches!(
                    ev,
                    TerminalEvent::SessionDestroyed { session_id } if session_id == &session.id
                )
            })
        })
        .await;
        assert!(close_events.iter().any(|ev| matches!(
            ev,
            TerminalEvent::Resized { session_id, cols: 132, rows: 42 } if session_id == &session.id
        )));
        assert!(close_events.iter().any(|ev| matches!(
            ev,
            TerminalEvent::SessionDestroyed { session_id } if session_id == &session.id
        )));

        let after_close = router
            .dispatch("terminal_get", json!({ "sessionId": session.id }), events)
            .await;
        assert!(after_close.error.is_some());
    }

    #[tokio::test]
    async fn send_command_signals_kill_and_shutdown_all_manage_multiple_sessions() {
        let (router, _manager, events) = build_test_router();
        let mut rx = events.subscribe();

        let s1: SessionResponse = serde_json::from_value(
            router
                .dispatch(
                    "terminal_create",
                    json!({ "sessionId": "term-a", "shellType": test_shell_type() }),
                    events.clone(),
                )
                .await
                .result
                .unwrap(),
        )
        .unwrap();
        let s2: SessionResponse = serde_json::from_value(
            router
                .dispatch(
                    "terminal_create",
                    json!({ "sessionId": "term-b", "shellType": test_shell_type() }),
                    events.clone(),
                )
                .await
                .result
                .unwrap(),
        )
        .unwrap();
        assert_eq!(s1.id, "term-a");
        assert_eq!(s2.id, "term-b");

        // Send a command via terminal_send_command and verify streamed output.
        let send_cmd = if cfg!(windows) {
            "echo flint-send-o^k"
        } else {
            "printf '%s-%s\\n' flint-send ok"
        };
        let send_resp = router
            .dispatch(
                "terminal_send_command",
                json!({ "request": { "sessionId": "term-a", "command": send_cmd } }),
                events.clone(),
            )
            .await;
        assert!(send_resp.error.is_none());

        let out_events = collect_terminal_events_until(&mut rx, Duration::from_secs(5), |evts| {
            let combined: String = evts
                .iter()
                .filter_map(|ev| match ev {
                    TerminalEvent::Data { session_id, data } if session_id == "term-a" => {
                        Some(data.as_str())
                    }
                    _ => None,
                })
                .collect();
            combined.contains("flint-send-ok")
        })
        .await;
        let combined_out: String = out_events
            .iter()
            .filter_map(|ev| match ev {
                TerminalEvent::Data { session_id, data } if session_id == "term-a" => {
                    Some(data.as_str())
                }
                _ => None,
            })
            .collect();
        assert!(
            combined_out.contains("flint-send-ok"),
            "expected 'flint-send-ok' in output, got '{combined_out}'"
        );

        // Execute within session context (also emits CommandStarted / CommandFinished).
        let exec_resp = router
            .dispatch(
                "terminal_execute",
                json!({
                    "request": {
                        "sessionId": "term-a",
                        "command": "echo flint-in-session"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(exec_resp.error.is_none());
        let exec_parsed: ExecuteCommandResponse =
            serde_json::from_value(exec_resp.result.unwrap()).unwrap();
        assert_eq!(exec_parsed.completion_reason, "completed");
        assert!(exec_parsed.output.contains("flint-in-session"));

        // Interrupt and invalid signal check.
        let int_resp = router
            .dispatch(
                "terminal_interrupt",
                json!({ "sessionId": "term-a" }),
                events.clone(),
            )
            .await;
        assert!(int_resp.error.is_none());

        let bad_sig = router
            .dispatch(
                "terminal_send_signal",
                json!({ "sessionId": "term-a", "signal": "SIGBOGUS" }),
                events.clone(),
            )
            .await;
        assert!(bad_sig.error.is_some());

        // Kill term-a; term-b remains active.
        let kill_resp = router
            .dispatch(
                "terminal_kill",
                json!({ "sessionId": "term-a" }),
                events.clone(),
            )
            .await;
        assert!(kill_resp.error.is_none());

        let remaining: Vec<SessionResponse> = serde_json::from_value(
            router
                .dispatch("terminal_list", Value::Null, events.clone())
                .await
                .result
                .unwrap(),
        )
        .unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id, "term-b");

        // Shutdown all removes remaining sessions.
        let shutdown_resp = router
            .dispatch("terminal_shutdown_all", Value::Null, events.clone())
            .await;
        assert!(shutdown_resp.error.is_none());

        let after_shutdown: Vec<SessionResponse> = serde_json::from_value(
            router
                .dispatch("terminal_list", Value::Null, events)
                .await
                .result
                .unwrap(),
        )
        .unwrap();
        assert!(after_shutdown.is_empty());
    }

    #[test]
    fn replay_history_enforces_bounds_and_utf8_boundaries() {
        let mut history = TerminalReplayHistory {
            max_bytes: 8,
            ..TerminalReplayHistory::default()
        };
        history.record_output(80, 24, "abcdefgh你好世界");
        // "abcdefgh" (8) + "你好" (6) + "世界" (6) = 20 bytes total; tail 8 bytes keeps "世界" (6 bytes).
        assert_eq!(history.cursor(), 20);
        assert_eq!(history.size_bytes(), 6);

        let (chunk1, next1, truncated1) = history.read_after(0, 4);
        assert_eq!(chunk1, "世");
        assert_eq!(next1, 17);
        assert!(truncated1);

        let (chunk2, next2, truncated2) = history.read_after(next1, 4);
        assert_eq!(chunk2, "界");
        assert_eq!(next2, 20);
        assert!(!truncated2);

        // Coalesce consecutive resize markers.
        let mut sized = TerminalReplayHistory::default();
        sized.record_output(80, 24, "hi");
        sized.record_resize(90, 25);
        sized.record_resize(100, 30);
        let page = sized.page("s1".to_string(), 0, usize::MAX, 100, 30);
        assert_eq!(page.events.len(), 2);
        assert_eq!(page.events[1], TerminalReplayEvent::resize_marker(100, 30));
    }

    #[tokio::test]
    async fn execute_command_honors_prevent_history_and_aborts_hung_drain_tasks() {
        let (router, manager, events) = build_test_router();
        let mut rx = events.subscribe();

        let _created: SessionResponse = serde_json::from_value(
            router
                .dispatch(
                    "terminal_create",
                    json!({ "sessionId": "term-hist", "shellType": test_shell_type() }),
                    events.clone(),
                )
                .await
                .result
                .unwrap(),
        )
        .unwrap();

        // Drain initial creation events.
        while rx.try_recv().is_ok() {}

        // 1. `preventHistory: true` must return output in RPC response without recording history
        // or emitting `TerminalEvent::Data`.
        let hidden_resp = router
            .dispatch(
                "terminal_execute",
                json!({
                    "request": {
                        "sessionId": "term-hist",
                        "command": "echo secret-ephemeral-line",
                        "preventHistory": true
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(hidden_resp.error.is_none());
        let hidden_parsed: ExecuteCommandResponse =
            serde_json::from_value(hidden_resp.result.unwrap()).unwrap();
        assert!(hidden_parsed.output.contains("secret-ephemeral-line"));

        // Small yield to ensure any emitted events would be queued.
        tokio::task::yield_now().await;
        let mut saw_hidden_data = false;
        while let Ok(env) = rx.try_recv() {
            if env.event == TERMINAL_EVENT_NAME {
                if let Ok(TerminalEvent::Data { data, .. }) =
                    serde_json::from_value::<TerminalEvent>(env.payload)
                {
                    if data.contains("secret-ephemeral-line") {
                        saw_hidden_data = true;
                    }
                }
            }
        }
        assert!(
            !saw_hidden_data,
            "preventHistory=true must not emit TerminalEvent::Data"
        );

        let history_after_hidden = manager.get_history("term-hist", None).await.unwrap();
        assert!(
            !history_after_hidden.data.contains("secret-ephemeral-line"),
            "preventHistory=true must not record output into session history"
        );

        // 2. `prevent_history: false` (default) records into history.
        let recorded_resp = router
            .dispatch(
                "terminal_execute",
                json!({
                    "request": {
                        "sessionId": "term-hist",
                        "command": "echo visible-recorded-line",
                        "prevent_history": false
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(recorded_resp.error.is_none());
        let history_after_visible = manager.get_history("term-hist", None).await.unwrap();
        assert!(history_after_visible.data.contains("visible-recorded-line"));

        // 3. Drain timeout task abort: verify `execute_command` completes promptly even if
        // a spawned grandchild inherits stdout and sleeps past `STREAM_DRAIN_WAIT`.
        let grandchild_cmd = if cfg!(windows) {
            "start /b ping -n 6 127.0.0.1 > nul & echo parent-done"
        } else {
            "(sleep 5) & echo parent-done"
        };
        let started = std::time::Instant::now();
        let drain_resp = router
            .dispatch(
                "terminal_execute",
                json!({
                    "request": {
                        "command": grandchild_cmd,
                        "shellType": test_shell_type(),
                        "timeoutMs": 3000
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(drain_resp.error.is_none());
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "drain timeout must abort hung reader tasks promptly instead of waiting 5s"
        );

        let _ = manager.close_session("term-hist", true, &events).await;
    }

    #[tokio::test]
    async fn terminal_acknowledge_signal_and_exited_session_pruning() {
        let (router, manager, events) = build_test_router();

        // Acknowledge & valid signal dispatch over router.
        let _s: SessionResponse = serde_json::from_value(
            router
                .dispatch(
                    "terminal_create",
                    json!({ "sessionId": "term-sig", "shellType": test_shell_type() }),
                    events.clone(),
                )
                .await
                .result
                .unwrap(),
        )
        .unwrap();

        let ack_resp = router
            .dispatch(
                "terminal_acknowledge_data",
                json!({ "request": { "sessionId": "term-sig", "charCount": 128 } }),
                events.clone(),
            )
            .await;
        assert!(ack_resp.error.is_none());
        assert_eq!(
            manager
                .session_metrics("term-sig")
                .await
                .unwrap()
                .acknowledged_chars,
            128
        );

        let sig_resp = router
            .dispatch(
                "terminal_send_signal",
                json!({ "request": { "sessionId": "term-sig", "signal": "SIGTERM" } }),
                events.clone(),
            )
            .await;
        assert!(sig_resp.error.is_none());
        // Wait for term-sig to exit cleanly.
        let sess_arc = manager.require_session("term-sig").await.unwrap();
        assert!(sess_arc.wait_for_exit(Duration::from_secs(3)).await);

        // Insert synthetic exited and running sessions to deterministically test count + age pruning.
        let running_id = "term-running-keep".to_string();
        let _running = router
            .dispatch(
                "terminal_create",
                json!({ "sessionId": running_id, "shellType": test_shell_type() }),
                events.clone(),
            )
            .await;

        let now = Utc::now().timestamp_millis();
        {
            let mut guard = manager.sessions.lock().await;
            for idx in 0..35 {
                let id = format!("exited-synthetic-{idx:02}");
                let sess = Arc::new(ManagedSession {
                    id: id.clone(),
                    name: id.clone(),
                    workspace_id: None,
                    shell_type: ShellType::Sh,
                    shell_path: "sh".to_string(),
                    initial_cwd: ".".to_string(),
                    source: "terminal".to_string(),
                    env: HashMap::new(),
                    pid: None,
                    created_at_ms: now - (40 - idx as i64) * 1000,
                    meta: Mutex::new(SessionMeta {
                        cwd: ".".to_string(),
                        status: if idx % 2 == 0 {
                            SessionStatus::Exited
                        } else {
                            SessionStatus::Stopped
                        },
                        exit_code: Some(0),
                        exited_at_ms: Some(now - (40 - idx as i64) * 1000),
                        cols: 80,
                        rows: 24,
                        acknowledged_chars: 0,
                        history: TerminalReplayHistory::default(),
                    }),
                    resize_gate: Mutex::new(()),
                    pty: None,
                    has_shell_integration: AtomicBool::new(false),
                    exited: AtomicBool::new(true),
                    exit_notify: Notify::new(),
                });
                guard.insert(id, sess);
            }
        }

        // Default prune retains at most 32 exited/stopped sessions (35 + 1 term-sig = 36 -> 32),
        // and never removes the running session.
        let pruned_count = manager.prune_exited_sessions().await;
        assert_eq!(pruned_count, 4);
        assert!(manager.require_session("term-running-keep").await.is_ok());

        let remaining_exited = manager
            .list_sessions(None)
            .await
            .into_iter()
            .filter(|s| s.id != "term-running-keep")
            .count();
        assert_eq!(remaining_exited, 32);

        // Age-based prune removes exited sessions older than max_age_ms while keeping running one.
        let pruned_by_age = manager.prune_exited_sessions_with(32, 0).await;
        assert_eq!(pruned_by_age, 32);
        let remaining_all = manager.list_sessions(None).await;
        assert_eq!(remaining_all.len(), 1);
        assert_eq!(remaining_all[0].id, "term-running-keep");

        manager.shutdown_all(&events).await;
    }

    #[test]
    fn utf8_stream_decoder_handles_split_multibyte_sequences_and_invalid_bytes() {
        let mut decoder = Utf8StreamDecoder::new();
        let sample = "hello 你好世界 🚀!";
        let bytes = sample.as_bytes();

        // Feed one byte at a time so every multi-byte character is split across chunks.
        let mut reconstructed = String::new();
        for chunk in bytes.chunks(1) {
            reconstructed.push_str(&decoder.decode_chunk(chunk));
        }
        reconstructed.push_str(&decoder.flush());
        assert_eq!(reconstructed, sample);

        // Invalid middle byte yields replacement char while preserving surrounding text.
        let mut mixed = Vec::from(b"ok-".as_slice());
        mixed.push(0xFF);
        mixed.extend_from_slice("界".as_bytes());
        let decoded = decoder.decode_chunk(&mixed);
        assert_eq!(decoded, "ok-\u{FFFD}界");
        assert!(decoder.flush().is_empty());

        // Trailing incomplete sequence flushes lossily on EOF.
        let partial = &"🚀".as_bytes()[..2];
        assert_eq!(decoder.decode_chunk(partial), "");
        assert_eq!(decoder.flush(), "\u{FFFD}");
    }

    #[test]
    fn osc_stream_parser_extracts_title_cwd_and_shell_integration_across_chunks() {
        let mut parser = OscStreamParser::new();

        // Split OSC 0 title, OSC 7 CWD, and OSC 633 command lifecycle across chunks.
        let chunks = [
            "pre\x1b]0;Flint",
            " Shell\x07\x1b]7;file://localhost/tmp/my%20dir\x1b\\",
            "\x1b]633;P;Cwd=/tmp/next\\x20ws\x07",
            "\x1b]633;E;echo hi\x07\x1b]633;C\x07out\x1b]633;D;0\x07",
        ];

        let mut all = Vec::new();
        for chunk in chunks {
            all.extend(parser.feed(chunk));
        }

        assert!(all.contains(&OscParsedEvent::TitleChanged("Flint Shell".to_string())));
        assert!(all.contains(&OscParsedEvent::CwdChanged("/tmp/my dir".to_string())));
        assert!(all.contains(&OscParsedEvent::CwdChanged("/tmp/next ws".to_string())));
        assert!(all.contains(&OscParsedEvent::ShellIntegrationActive));

        let started_id = all.iter().find_map(|ev| match ev {
            OscParsedEvent::CommandStarted {
                command,
                command_id,
            } if command == "echo hi" => Some(command_id.clone()),
            _ => None,
        });
        let started_id = started_id.expect("expected OSC 633 CommandStarted");
        assert!(all.contains(&OscParsedEvent::CommandFinished {
            command_id: started_id,
            exit_code: 0,
        }));

        assert_eq!(
            decode_osc7_uri("file://DESKTOP/C:/Users/alice%20b/repo").as_deref(),
            Some("C:/Users/alice b/repo")
        );
    }

    #[tokio::test]
    async fn real_pty_interrupt_terminates_foreground_command_and_keeps_shell_alive() {
        let (router, manager, events) = build_test_router();
        let mut rx = events.subscribe();

        let created: SessionResponse = serde_json::from_value(
            router
                .dispatch(
                    "terminal_create",
                    json!({
                        "sessionId": "term-int",
                        "shellType": test_shell_type(),
                        "cols": 90,
                        "rows": 28
                    }),
                    events.clone(),
                )
                .await
                .result
                .unwrap(),
        )
        .unwrap();
        assert_eq!(created.status, "Running");

        let start_cmd = if cfg!(windows) {
            format!(
                "echo fg-start^ed & ping -n 30 127.0.0.1 > nul{}",
                test_line_ending()
            )
        } else {
            format!("printf 'fg-%s\\n' started; sleep 30{}", test_line_ending())
        };
        let write_fg = router
            .dispatch(
                "terminal_write",
                json!({ "sessionId": "term-int", "data": start_cmd }),
                events.clone(),
            )
            .await;
        assert!(write_fg.error.is_none());

        let started_events =
            collect_terminal_events_until(&mut rx, Duration::from_secs(5), |evts| {
                let combined: String = evts
                    .iter()
                    .filter_map(|ev| match ev {
                        TerminalEvent::Data { session_id, data } if session_id == "term-int" => {
                            Some(data.as_str())
                        }
                        _ => None,
                    })
                    .collect();
                combined.contains("fg-started")
            })
            .await;
        let started_text: String = started_events
            .iter()
            .filter_map(|ev| match ev {
                TerminalEvent::Data { session_id, data } if session_id == "term-int" => {
                    Some(data.as_str())
                }
                _ => None,
            })
            .collect();
        assert!(
            started_text.contains("fg-started"),
            "expected foreground command marker before interrupt, got '{started_text}'"
        );

        // Give the foreground process a moment to attach before sending Ctrl+C (\x03).
        tokio::time::sleep(Duration::from_millis(120)).await;
        let int_resp = router
            .dispatch(
                "terminal_interrupt",
                json!({ "sessionId": "term-int" }),
                events.clone(),
            )
            .await;
        assert!(
            int_resp.error.is_none(),
            "interrupt failed: {:?}",
            int_resp.error
        );

        tokio::time::sleep(Duration::from_millis(150)).await;
        let after_cmd = if cfg!(windows) {
            format!("echo after-int-o^k{}", test_line_ending())
        } else {
            format!("printf 'after-int-%s\\n' ok{}", test_line_ending())
        };
        let write_after = router
            .dispatch(
                "terminal_write",
                json!({ "sessionId": "term-int", "data": after_cmd }),
                events.clone(),
            )
            .await;
        assert!(write_after.error.is_none());

        let after_events = collect_terminal_events_until(&mut rx, Duration::from_secs(5), |evts| {
            let combined: String = evts
                .iter()
                .filter_map(|ev| match ev {
                    TerminalEvent::Data { session_id, data } if session_id == "term-int" => {
                        Some(data.as_str())
                    }
                    _ => None,
                })
                .collect();
            combined.contains("after-int-ok")
        })
        .await;
        let after_text: String = after_events
            .iter()
            .filter_map(|ev| match ev {
                TerminalEvent::Data { session_id, data } if session_id == "term-int" => {
                    Some(data.as_str())
                }
                _ => None,
            })
            .collect();
        assert!(
            after_text.contains("after-int-ok"),
            "shell should recover after Ctrl+C and execute follow-up command, got '{after_text}'"
        );

        let history = manager.get_history("term-int", None).await.unwrap();
        assert!(history.data.contains("after-int-ok"));

        let close_resp = router
            .dispatch(
                "terminal_close",
                json!({ "sessionId": "term-int", "immediate": true }),
                events,
            )
            .await;
        assert!(close_resp.error.is_none());
    }

    #[tokio::test]
    async fn real_pty_resize_and_graceful_close_exit_cleanly() {
        let (router, manager, events) = build_test_router();
        let mut rx = events.subscribe();

        let created: SessionResponse = serde_json::from_value(
            router
                .dispatch(
                    "terminal_create",
                    json!({
                        "sessionId": "term-graceful",
                        "shellType": test_shell_type(),
                        "cols": 80,
                        "rows": 24
                    }),
                    events.clone(),
                )
                .await
                .result
                .unwrap(),
        )
        .unwrap();
        assert_eq!(created.cols, 80);
        assert_eq!(created.rows, 24);

        let resize_resp = router
            .dispatch(
                "terminal_resize",
                json!({ "sessionId": "term-graceful", "cols": 140, "rows": 48 }),
                events.clone(),
            )
            .await;
        assert!(
            resize_resp.error.is_none(),
            "resize failed: {:?}",
            resize_resp.error
        );

        let snap: SessionResponse = serde_json::from_value(
            router
                .dispatch(
                    "terminal_get",
                    json!({ "sessionId": "term-graceful" }),
                    events.clone(),
                )
                .await
                .result
                .unwrap(),
        )
        .unwrap();
        assert_eq!(snap.cols, 140);
        assert_eq!(snap.rows, 48);
        let sess_arc = manager.require_session("term-graceful").await.unwrap();
        let Some(SessionPty::Local(pty)) = &sess_arc.pty else {
            panic!("expected a local PTY")
        };
        assert_eq!(pty.size(), (140, 48));

        let close_resp = router
            .dispatch(
                "terminal_close",
                json!({ "sessionId": "term-graceful", "immediate": false }),
                events.clone(),
            )
            .await;
        assert!(
            close_resp.error.is_none(),
            "graceful close failed: {:?}",
            close_resp.error
        );

        let close_events = collect_terminal_events_until(&mut rx, Duration::from_secs(3), |evts| {
            let saw_exit = evts.iter().any(|ev| {
                matches!(
                    ev,
                    TerminalEvent::Exit { session_id, .. } if session_id == "term-graceful"
                )
            });
            let saw_destroyed = evts.iter().any(|ev| {
                matches!(
                    ev,
                    TerminalEvent::SessionDestroyed { session_id } if session_id == "term-graceful"
                )
            });
            saw_exit && saw_destroyed
        })
        .await;

        assert!(close_events.iter().any(|ev| matches!(
            ev,
            TerminalEvent::Exit { session_id, .. } if session_id == "term-graceful"
        )));
        assert!(close_events.iter().any(|ev| matches!(
            ev,
            TerminalEvent::SessionDestroyed { session_id } if session_id == "term-graceful"
        )));
    }

    #[tokio::test]
    async fn emit_terminal_event_emits_peer_replay_lifecycle_channels() {
        let events = DaemonEventBus::new(32);
        let mut rx = events.subscribe();

        emit_terminal_event(
            &events,
            &TerminalEvent::Data {
                session_id: "term-1".to_string(),
                data: "hello\n".to_string(),
            },
        );
        emit_terminal_event(
            &events,
            &TerminalEvent::Exit {
                session_id: "term-1".to_string(),
                exit_code: Some(0),
            },
        );
        emit_terminal_event(
            &events,
            &TerminalEvent::SessionDestroyed {
                session_id: "term-1".to_string(),
            },
        );

        let mut received = Vec::new();
        while let Ok(env) = rx.try_recv() {
            received.push(env);
        }

        assert!(received.iter().any(|e| {
            e.event == TERMINAL_OUTPUT_EVENT_NAME && e.payload["terminal_id"] == "term-1"
        }));
        assert!(received.iter().any(|e| {
            e.event == TERMINAL_EXIT_EVENT_NAME
                && e.payload["terminal_id"] == "term-1"
                && e.payload["exit_code"] == 0
        }));
        assert!(received.iter().any(|e| {
            e.event == TERMINAL_CLOSED_EVENT_NAME && e.payload["terminal_id"] == "term-1"
        }));
    }

    #[test]
    fn graceful_exit_bytes_uses_cr_only_for_windows_powershell() {
        assert_eq!(
            graceful_exit_bytes_for_platform(&ShellType::PowerShell, true),
            b"exit\r"
        );
        assert_eq!(
            graceful_exit_bytes_for_platform(&ShellType::PowerShellCore, true),
            b"exit\r"
        );
        assert_eq!(
            graceful_exit_bytes_for_platform(&ShellType::Cmd, true),
            b"exit\r\n"
        );
        assert_eq!(
            graceful_exit_bytes_for_platform(&ShellType::Bash, false),
            b"exit\r\n"
        );
        assert_eq!(
            graceful_exit_bytes_for_platform(&ShellType::PowerShellCore, false),
            b"exit\r\n"
        );
    }

    #[tokio::test]
    async fn terminal_create_working_directory_resolves_target_and_workspace_store() {
        let base = std::env::temp_dir().join(format!("flint-term-cwd-{}", Uuid::new_v4()));
        let explicit_dir = base.join("explicit");
        let target_dir = base.join("host-target");
        let ws_dir = base.join("ws-root");
        fs::create_dir_all(&explicit_dir).unwrap();
        fs::create_dir_all(&target_dir).unwrap();
        fs::create_dir_all(&ws_dir).unwrap();

        let ws_store = Arc::new(WorkspaceStore::new(base.join("workspaces.json")));
        let opened = ws_store
            .open_path(&ws_dir.to_string_lossy())
            .await
            .expect("open workspace");
        let manager = TerminalManager::with_workspace_store(Arc::clone(&ws_store));

        // 1. Explicit working_directory wins over everything.
        let resolved_explicit = manager
            .resolve_create_working_directory(&CreateSessionRequest {
                working_directory: Some(explicit_dir.to_string_lossy().into_owned()),
                host_workspace_target: Some(HostTerminalWorkspaceTarget {
                    root_path: target_dir.to_string_lossy().into_owned(),
                    connection_id: None,
                }),
                workspace_id: Some(opened.id.clone()),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(resolved_explicit, explicit_dir);

        // 2. Omitted working_directory falls back to host_workspace_target.root_path.
        let resolved_target = manager
            .resolve_create_working_directory(&CreateSessionRequest {
                working_directory: Some("   ".to_string()),
                host_workspace_target: Some(HostTerminalWorkspaceTarget {
                    root_path: target_dir.to_string_lossy().into_owned(),
                    connection_id: None,
                }),
                workspace_id: Some(opened.id.clone()),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(resolved_target, target_dir);

        // 3. Omitted working_directory & host_workspace_target falls back to WorkspaceStore root_path.
        let resolved_ws = manager
            .resolve_create_working_directory(&CreateSessionRequest {
                workspace_id: Some(opened.id.clone()),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(
            fs::canonicalize(&resolved_ws).unwrap(),
            fs::canonicalize(&ws_dir).unwrap()
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn windows_git_bash_selection_excludes_wsl_and_deduplicates_git_installs() {
        assert!(is_windows_wsl_bash_path(Path::new(
            r"C:\Windows\System32\bash.exe"
        )));
        assert!(is_windows_wsl_bash_path(Path::new(
            r"C:\Windows\SysWOW64\bash.exe"
        )));
        assert!(is_windows_wsl_bash_path(Path::new(
            r"C:\Users\alice\AppData\Local\Microsoft\WindowsApps\bash.exe"
        )));
        assert!(!is_windows_wsl_bash_path(Path::new(
            r"C:\Program Files\Git\bin\bash.exe"
        )));
        assert!(!is_windows_wsl_bash_path(Path::new(
            r"C:\Program Files\Git\usr\bin\bash.exe"
        )));

        // Prefers Git\bin\bash.exe over Git\usr\bin\bash.exe and skips WSL bash.exe.
        let picked = select_windows_git_bash(
            vec![
                (PathBuf::from(r"C:\Windows\System32\bash.exe"), "path"),
                (
                    PathBuf::from(r"C:\Users\alice\AppData\Local\Microsoft\WindowsApps\bash.exe"),
                    "path",
                ),
                (
                    PathBuf::from(r"C:\Program Files\Git\bin\bash.exe"),
                    "systemInstall",
                ),
                (
                    PathBuf::from(r"C:\Program Files\Git\usr\bin\bash.exe"),
                    "systemInstall",
                ),
            ],
            |_| true,
        );
        assert_eq!(
            picked,
            Some((
                PathBuf::from(r"C:\Program Files\Git\bin\bash.exe"),
                "systemInstall"
            ))
        );

        // Returns None when only WSL bash launchers exist.
        let wsl_only = select_windows_git_bash(
            vec![
                (PathBuf::from(r"C:\Windows\System32\bash.exe"), "path"),
                (
                    PathBuf::from(r"C:\Users\alice\AppData\Local\Microsoft\WindowsApps\bash.exe"),
                    "path",
                ),
            ],
            |_| true,
        );
        assert_eq!(wsl_only, None);
    }

    #[cfg(windows)]
    #[test]
    fn detect_available_shells_returns_at_most_one_non_wsl_git_bash() {
        let shells = detect_available_shells();
        let bash_shells: Vec<&ShellInfo> = shells
            .iter()
            .filter(|shell| shell.shell_type == "Bash")
            .collect();
        assert!(
            bash_shells.len() <= 1,
            "expected at most one Git Bash entry, got: {bash_shells:?}"
        );
        for shell in bash_shells {
            assert!(
                !is_windows_wsl_bash_path(Path::new(&shell.path)),
                "WSL bash should never be reported as Git Bash: {}",
                shell.path
            );
        }
    }

    #[tokio::test]
    async fn wait_for_exit_flag_does_not_miss_concurrent_notification() {
        // Repeat many times to catch lost-wakeup races between checking `exited`
        // and registering on `exit_notify`.
        for _ in 0..200 {
            let exited = Arc::new(AtomicBool::new(false));
            let notify = Arc::new(Notify::new());
            let exited_bg = Arc::clone(&exited);
            let notify_bg = Arc::clone(&notify);
            let setter = tokio::spawn(async move {
                tokio::task::yield_now().await;
                exited_bg.store(true, Ordering::Release);
                notify_bg.notify_waiters();
            });
            let woke = wait_for_exit_flag(&exited, &notify, Duration::from_secs(2)).await;
            setter.await.unwrap();
            assert!(
                woke,
                "wait_for_exit_flag missed a concurrent exit notification"
            );
        }
    }

    #[tokio::test]
    async fn concurrent_resize_serializes_pty_and_metadata_updates() {
        let (router, manager, events) = build_test_router();
        let created = router
            .dispatch(
                "terminal_create",
                json!({
                    "sessionId": "term-resize-race",
                    "shellType": test_shell_type(),
                    "cols": 80,
                    "rows": 24
                }),
                events.clone(),
            )
            .await;
        assert!(
            created.error.is_none(),
            "create failed: {:?}",
            created.error
        );

        let sizes = [(90u16, 28u16), (110, 34), (132, 42), (100, 30)];
        let mut join_set = tokio::task::JoinSet::new();
        for &(cols, rows) in &sizes {
            let manager = Arc::clone(&manager);
            let events = events.clone();
            join_set.spawn(async move {
                manager
                    .resize("term-resize-race", cols, rows, &events)
                    .await
            });
        }
        while let Some(joined) = join_set.join_next().await {
            let res = joined.expect("resize task panicked");
            assert!(res.is_ok(), "concurrent resize failed: {res:?}");
        }

        let snap = manager.get_session("term-resize-race").await.unwrap();
        let sess_arc = manager.require_session("term-resize-race").await.unwrap();
        let Some(SessionPty::Local(pty)) = &sess_arc.pty else {
            panic!("expected a local PTY");
        };
        assert_eq!(
            pty.size(),
            (snap.cols, snap.rows),
            "PTY size must match session metadata after concurrent resizes"
        );

        let close_resp = router
            .dispatch(
                "terminal_close",
                json!({ "sessionId": "term-resize-race", "immediate": true }),
                events,
            )
            .await;
        assert!(close_resp.error.is_none());
    }
}
