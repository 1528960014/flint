//! System probing, runtime capability discovery, desktop shell event bridges,
//! and local account identity persistence for `flint-daemon`.
//!
//! Wire contracts mirror:
//! - `src/web-ui/src/infrastructure/api/service-api/SystemAPI.ts`
//! - `src/web-ui/src/infrastructure/api/service-api/AccountIdentityAPI.ts`
//! - `src/web-ui/src/infrastructure/api/service-api/GlobalAPI.ts`
//! - `src/apps/desktop/src/api/system_api.rs`
//! - `src/apps/desktop/src/api/account_identity_api.rs`
//! - `src/apps/desktop/src/api/runtime_api.rs`

use crate::config::{atomic_write_json, resolve_flint_data_dir, unwrap_request};
use crate::relay_bridge::DaemonRelayBridge;
use crate::{DaemonEventBus, DaemonRouter};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
#[cfg(target_os = "windows")]
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::Mutex;

const DEFAULT_RUNTIME_COMMANDS: &[&str] = &[
    "node", "npm", "npx", "python", "python3", "pandoc", "soffice", "pdftoppm",
];

const DEFAULT_AUTH_TTL_SECS: i64 = 300;
const DEFAULT_POLL_INTERVAL_SECS: u32 = 3;
const ACCOUNT_IDENTITY_CHANGED_EVENT: &str = "account-identity-changed";
const ACCOUNT_LOGIN_STATE_EVENT: &str = "account://login-state";

static AUTH_TX_SEQ: AtomicU64 = AtomicU64::new(0);

/// Resolves the persisted account identity JSON file path:
/// 1. `FLINT_ACCOUNT_IDENTITY_PATH` environment variable (if set and non-empty)
/// 2. `<FLINT_DATA_DIR>/account_identity.json`
pub fn resolve_account_identity_path() -> PathBuf {
    if let Some(custom) = std::env::var_os("FLINT_ACCOUNT_IDENTITY_PATH").filter(|v| !v.is_empty())
    {
        return PathBuf::from(custom);
    }
    resolve_flint_data_dir().join("account_identity.json")
}

/// Resolves the managed runtime root directory:
/// 1. `FLINT_RUNTIME_DIR` environment variable (if set and non-empty)
/// 2. `<FLINT_DATA_DIR>/runtimes`
pub fn resolve_managed_runtime_root() -> PathBuf {
    if let Some(custom) = std::env::var_os("FLINT_RUNTIME_DIR").filter(|v| !v.is_empty()) {
        return PathBuf::from(custom);
    }
    resolve_flint_data_dir().join("runtimes")
}

// ─── Wire DTOs ───────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckCommandResponse {
    pub exists: bool,
    pub path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvVar {
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunCommandRequest {
    #[serde(default)]
    pub controller_local: bool,
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub env: Option<Vec<EnvVar>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandOutputResponse {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub success: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuntimeSource {
    System,
    Managed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeCommandCapability {
    pub command: String,
    pub available: bool,
    pub source: Option<RuntimeSource>,
    pub resolved_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppStatusDto {
    pub is_initialized: bool,
    pub has_error: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
}

impl Default for AppStatusDto {
    fn default() -> Self {
        Self {
            is_initialized: true,
            has_error: false,
            error_message: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToggleMainWindowFullscreenResponse {
    pub is_fullscreen: bool,
    pub is_maximized: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum StartupWindowControlAction {
    GetState,
    Minimize,
    ToggleMaximize,
    Close,
}

impl StartupWindowControlAction {
    fn as_str(self) -> &'static str {
        match self {
            Self::GetState => "get_state",
            Self::Minimize => "minimize",
            Self::ToggleMaximize => "toggle_maximize",
            Self::Close => "close",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartupWindowControlResponse {
    pub is_maximized: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketUserSummary {
    pub github_id: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    pub login: String,
    pub avatar_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketMe {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    pub user: MarketUserSummary,
    #[serde(default)]
    pub is_admin: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopAuthStart {
    pub transaction_id: String,
    pub authorization_url: String,
    pub expires_at: i64,
    pub poll_interval_seconds: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubAuthPollResponse {
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccountHint {
    pub username: String,
    pub relay_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccountStatus {
    pub logged_in: bool,
    pub user_id: Option<String>,
}

// ─── Pure std PATH & Managed Runtime Probing ─────────────────────────────────

fn is_path_like_command(command: &str) -> bool {
    let path = Path::new(command);
    path.is_absolute()
        || command.contains('/')
        || command.contains('\\')
        || command.starts_with('.')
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

#[cfg(target_os = "windows")]
fn windows_pathext_entries() -> Vec<String> {
    let raw = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string());
    let mut exts = Vec::new();
    for part in raw.split(';') {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        let normalized = if trimmed.starts_with('.') {
            trimmed.to_string()
        } else {
            format!(".{trimmed}")
        };
        if !exts
            .iter()
            .any(|existing: &String| existing.eq_ignore_ascii_case(&normalized))
        {
            exts.push(normalized);
        }
    }
    if exts.is_empty() {
        exts.extend(
            [".COM", ".EXE", ".BAT", ".CMD"]
                .into_iter()
                .map(str::to_string),
        );
    }
    exts
}

#[cfg(target_os = "windows")]
fn probe_candidate_in_dir(dir: &Path, command: &str, pathexts: &[String]) -> Option<PathBuf> {
    let lower = command.to_ascii_lowercase();
    let has_pathext = pathexts
        .iter()
        .any(|ext| lower.ends_with(&ext.to_ascii_lowercase()));

    if has_pathext {
        let exact = dir.join(command);
        if is_executable_file(&exact) {
            return Some(exact);
        }
    }

    for ext in pathexts {
        let mut file_name = OsString::from(command);
        file_name.push(ext);
        let candidate = dir.join(file_name);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
    }

    if !has_pathext && Path::new(command).extension().is_some() {
        let exact = dir.join(command);
        if is_executable_file(&exact) {
            return Some(exact);
        }
    }

    None
}

#[cfg(not(target_os = "windows"))]
fn probe_candidate_in_dir(dir: &Path, command: &str) -> Option<PathBuf> {
    let candidate = dir.join(command);
    if is_executable_file(&candidate) {
        Some(candidate)
    } else {
        None
    }
}

fn probe_explicit_path_command(command: &str) -> Option<PathBuf> {
    let path = Path::new(command);
    if is_executable_file(path) {
        return Some(path.to_path_buf());
    }

    #[cfg(target_os = "windows")]
    {
        for ext in windows_pathext_entries() {
            let mut candidate = OsString::from(command);
            candidate.push(ext);
            let candidate_path = PathBuf::from(candidate);
            if is_executable_file(&candidate_path) {
                return Some(candidate_path);
            }
        }
    }

    None
}

fn system_path_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut seen = HashSet::new();

    if let Some(path_env) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_env) {
            if dir.as_os_str().is_empty() {
                continue;
            }
            let key = dir.to_string_lossy().into_owned();
            if seen.insert(key) {
                dirs.push(dir);
            }
        }
    }

    #[cfg(unix)]
    {
        let mut extras = vec![
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
            PathBuf::from("/usr/bin"),
            PathBuf::from("/bin"),
        ];
        if let Some(home) = std::env::var_os("HOME") {
            let home_path = PathBuf::from(home);
            extras.push(home_path.join(".cargo").join("bin"));
            extras.push(home_path.join(".local").join("bin"));
        }
        for dir in extras {
            if dir.is_dir() {
                let key = dir.to_string_lossy().into_owned();
                if seen.insert(key) {
                    dirs.push(dir);
                }
            }
        }
    }

    dirs
}

/// Probes whether `command` resolves to an executable inside `search_dirs`
/// (or directly on disk when `command` is path-like).
pub fn probe_command_in_dirs(command: &str, search_dirs: &[PathBuf]) -> CheckCommandResponse {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return CheckCommandResponse {
            exists: false,
            path: None,
        };
    }

    if is_path_like_command(trimmed) {
        return match probe_explicit_path_command(trimmed) {
            Some(path) => CheckCommandResponse {
                exists: true,
                path: Some(path.to_string_lossy().into_owned()),
            },
            None => CheckCommandResponse {
                exists: false,
                path: None,
            },
        };
    }

    #[cfg(target_os = "windows")]
    let pathexts = windows_pathext_entries();

    for dir in search_dirs {
        #[cfg(target_os = "windows")]
        let found = probe_candidate_in_dir(dir, trimmed, &pathexts);

        #[cfg(not(target_os = "windows"))]
        let found = probe_candidate_in_dir(dir, trimmed);

        if let Some(path) = found {
            return CheckCommandResponse {
                exists: true,
                path: Some(path.to_string_lossy().into_owned()),
            };
        }
    }

    CheckCommandResponse {
        exists: false,
        path: None,
    }
}

/// Probes whether `command` exists in the current process `PATH` (or as an explicit path).
pub fn check_command(command: &str) -> CheckCommandResponse {
    let dirs = system_path_dirs();
    probe_command_in_dirs(command, &dirs)
}

/// Probes multiple commands in order and returns `(command, CheckCommandResponse)` pairs.
pub fn check_commands(commands: &[String]) -> Vec<(String, CheckCommandResponse)> {
    let dirs = system_path_dirs();
    commands
        .iter()
        .map(|cmd| (cmd.clone(), probe_command_in_dirs(cmd, &dirs)))
        .collect()
}

struct ManagedCommandSpec {
    component: &'static str,
    candidates: &'static [&'static str],
}

fn normalize_managed_command_alias(command: &str) -> String {
    match command.trim().to_ascii_lowercase().as_str() {
        "node.exe" => "node".to_string(),
        "npm.cmd" | "npm.exe" => "npm".to_string(),
        "npx.cmd" | "npx.exe" => "npx".to_string(),
        "python.exe" => "python".to_string(),
        "python3.exe" => "python3".to_string(),
        "soffice.exe" => "soffice".to_string(),
        "pdftoppm.exe" => "pdftoppm".to_string(),
        other => other.to_string(),
    }
}

fn managed_command_spec(command: &str) -> Option<ManagedCommandSpec> {
    match command {
        "node" => Some(ManagedCommandSpec {
            component: "node",
            candidates: &["node", "node.exe", "bin/node", "bin/node.exe"],
        }),
        "npm" => Some(ManagedCommandSpec {
            component: "node",
            candidates: &["npm", "npm.cmd", "bin/npm", "bin/npm.cmd"],
        }),
        "npx" => Some(ManagedCommandSpec {
            component: "node",
            candidates: &["npx", "npx.cmd", "bin/npx", "bin/npx.cmd"],
        }),
        "python" => Some(ManagedCommandSpec {
            component: "python",
            candidates: &[
                "python",
                "python.exe",
                "bin/python",
                "bin/python.exe",
                "bin/python3",
                "bin/python3.exe",
            ],
        }),
        "python3" => Some(ManagedCommandSpec {
            component: "python",
            candidates: &[
                "python3",
                "python3.exe",
                "bin/python3",
                "bin/python3.exe",
                "python",
                "python.exe",
                "bin/python",
                "bin/python.exe",
            ],
        }),
        "pandoc" => Some(ManagedCommandSpec {
            component: "pandoc",
            candidates: &["pandoc", "pandoc.exe", "bin/pandoc", "bin/pandoc.exe"],
        }),
        "soffice" => Some(ManagedCommandSpec {
            component: "office",
            candidates: &[
                "soffice",
                "soffice.exe",
                "bin/soffice",
                "bin/soffice.exe",
                "program/soffice",
                "program/soffice.exe",
            ],
        }),
        "pdftoppm" => Some(ManagedCommandSpec {
            component: "poppler",
            candidates: &[
                "pdftoppm",
                "pdftoppm.exe",
                "bin/pdftoppm",
                "bin/pdftoppm.exe",
                "Library/bin/pdftoppm.exe",
            ],
        }),
        _ => None,
    }
}

fn find_managed_command_path(runtime_root: &Path, command: &str) -> Option<PathBuf> {
    let normalized = normalize_managed_command_alias(command);
    let spec = managed_command_spec(&normalized)?;
    let component_root = runtime_root.join(spec.component).join("current");

    for rel in spec.candidates {
        let candidate = rel
            .split('/')
            .fold(component_root.clone(), |acc, segment| acc.join(segment));
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn probe_runtime_capabilities_with_dirs(
    commands: Option<&[String]>,
    search_dirs: &[PathBuf],
    runtime_root: &Path,
) -> Vec<RuntimeCommandCapability> {
    let target_commands: Vec<&str> = match commands {
        Some(list) if !list.is_empty() => list.iter().map(String::as_str).collect(),
        _ => DEFAULT_RUNTIME_COMMANDS.to_vec(),
    };

    target_commands
        .into_iter()
        .map(|command| {
            let system_check = probe_command_in_dirs(command, search_dirs);
            if system_check.exists {
                return RuntimeCommandCapability {
                    command: command.to_string(),
                    available: true,
                    source: Some(RuntimeSource::System),
                    resolved_path: system_check.path,
                };
            }

            if !is_path_like_command(command) {
                if let Some(managed_path) = find_managed_command_path(runtime_root, command) {
                    return RuntimeCommandCapability {
                        command: command.to_string(),
                        available: true,
                        source: Some(RuntimeSource::Managed),
                        resolved_path: Some(managed_path.to_string_lossy().into_owned()),
                    };
                }
            }

            RuntimeCommandCapability {
                command: command.to_string(),
                available: false,
                source: None,
                resolved_path: None,
            }
        })
        .collect()
}

/// Probes runtime capabilities for the standard runtime command set (or custom `commands`),
/// checking system `PATH` first and then Flint's managed runtime directory.
pub fn probe_runtime_capabilities(
    commands: Option<&[String]>,
    runtime_root: &Path,
) -> Vec<RuntimeCommandCapability> {
    let dirs = system_path_dirs();
    probe_runtime_capabilities_with_dirs(commands, &dirs, runtime_root)
}

// ─── Subprocess Execution & HTML Validation ──────────────────────────────────

fn run_system_command_blocking(request: RunCommandRequest) -> Result<CommandOutputResponse, String> {
    let command_name = request.command.trim();
    if command_name.is_empty() {
        return Err("Command must not be empty".to_string());
    }

    let mut cmd = Command::new(command_name);
    cmd.args(&request.args);

    if let Some(cwd) = request
        .cwd
        .as_deref()
        .map(str::trim)
        .filter(|dir| !dir.is_empty())
    {
        cmd.current_dir(cwd);
    }

    if let Some(env_vars) = &request.env {
        for entry in env_vars {
            cmd.env(&entry.key, &entry.value);
        }
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    // Never let child processes inherit the JSON-RPC stdio pipe.
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    let output = cmd
        .output()
        .map_err(|err| format!("Failed to execute command '{command_name}': {err}"))?;

    Ok(CommandOutputResponse {
        exit_code: output.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        success: output.status.success(),
    })
}

fn is_html_file_path(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            extension.eq_ignore_ascii_case("html") || extension.eq_ignore_ascii_case("htm")
        })
}

// ─── Account Identity Persistence Store ──────────────────────────────────────

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredAccountIdentity {
    #[serde(default)]
    me: Option<MarketMe>,
    #[serde(default)]
    hint: Option<AccountHint>,
    #[serde(default)]
    token_expired: bool,
}

#[derive(Debug, Clone)]
struct PendingAuthTransaction {
    expires_at: i64,
    authorized_me: Option<MarketMe>,
}

struct AccountIdentityState {
    persisted: StoredAccountIdentity,
    pending_auth: HashMap<String, PendingAuthTransaction>,
}

fn current_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0)
}

fn generate_auth_transaction_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let seq = AUTH_TX_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("auth-{nanos:x}-{}-{seq}", std::process::id())
}

fn build_authorization_url(transaction_id: &str) -> String {
    let base = std::env::var("FLINT_ACCOUNT_API_URL")
        .ok()
        .or_else(|| std::env::var("OPENBITFUN_ACCOUNT_API_URL").ok())
        .map(|value| value.trim().trim_end_matches('/').to_string())
        .filter(|value| !value.is_empty());

    match base {
        Some(url) => format!("{url}/auth/desktop/authorize?transactionId={transaction_id}"),
        None => format!("https://github.com/login/oauth/authorize?state={transaction_id}"),
    }
}

fn load_identity_file(path: &Path) -> StoredAccountIdentity {
    match fs::read_to_string(path) {
        Ok(content) => match serde_json::from_str::<StoredAccountIdentity>(&content) {
            Ok(stored) => stored,
            Err(err) => {
                eprintln!(
                    "[flint-daemon] failed to parse account identity '{}': {err}; starting signed-out",
                    path.display()
                );
                StoredAccountIdentity::default()
            }
        },
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => StoredAccountIdentity::default(),
        Err(err) => {
            eprintln!(
                "[flint-daemon] failed to read account identity '{}': {err}; starting signed-out",
                path.display()
            );
            StoredAccountIdentity::default()
        }
    }
}

fn persist_identity_file(path: &Path, stored: &StoredAccountIdentity) -> Result<(), String> {
    let value = serde_json::to_value(stored)
        .map_err(|err| format!("Failed to serialize account identity: {err}"))?;
    atomic_write_json(path, &value)
}

fn derive_user_id(me: &MarketMe) -> Option<String> {
    if let Some(account_id) = me
        .user
        .account_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
    {
        return Some(account_id.to_string());
    }
    if me.user.github_id > 0 {
        return Some(me.user.github_id.to_string());
    }
    let login = me.user.login.trim();
    if !login.is_empty() {
        return Some(login.to_string());
    }
    None
}

/// Thread-safe, atomically persisted local account identity store.
pub struct AccountIdentityStore {
    path: PathBuf,
    state: Mutex<AccountIdentityState>,
}

impl AccountIdentityStore {
    /// Creates a store backed by an explicit JSON file path (ideal for hermetic tests).
    pub fn new(path: PathBuf) -> Self {
        let persisted = load_identity_file(&path);
        Self {
            path,
            state: Mutex::new(AccountIdentityState {
                persisted,
                pending_auth: HashMap::new(),
            }),
        }
    }

    /// Creates a store resolved from `FLINT_ACCOUNT_IDENTITY_PATH` / `FLINT_DATA_DIR` / OS defaults.
    pub fn from_env() -> Self {
        Self::new(resolve_account_identity_path())
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub async fn me(&self) -> Option<MarketMe> {
        self.state.lock().await.persisted.me.clone()
    }

    pub async fn status(&self) -> AccountStatus {
        let guard = self.state.lock().await;
        match guard.persisted.me.as_ref() {
            Some(me) => AccountStatus {
                logged_in: true,
                user_id: derive_user_id(me),
            },
            None => AccountStatus {
                logged_in: false,
                user_id: None,
            },
        }
    }

    pub async fn credential_hint(&self) -> Option<AccountHint> {
        self.state.lock().await.persisted.hint.clone()
    }

    pub async fn token_expired(&self) -> bool {
        self.state.lock().await.persisted.token_expired
    }

    /// Persists an authenticated account identity and broadcasts `account-identity-changed`.
    pub async fn set_identity(
        &self,
        me: MarketMe,
        events: &DaemonEventBus,
    ) -> Result<(), String> {
        let mut guard = self.state.lock().await;
        let mut next = guard.persisted.clone();
        next.me = Some(me);
        next.token_expired = false;
        persist_identity_file(&self.path, &next)?;
        guard.persisted = next;
        // Publish while this identity transition still owns the lock: a
        // concurrent logout cannot be followed by a stale signed-in event.
        events.emit(
            ACCOUNT_IDENTITY_CHANGED_EVENT,
            serde_json::json!({ "status": "signed-in" }),
        );
        events.emit(
            ACCOUNT_LOGIN_STATE_EVENT,
            serde_json::json!({ "logged_in": true }),
        );
        Ok(())
    }

    /// Updates the non-secret credential hint persisted on disk.
    pub async fn set_credential_hint(&self, hint: Option<AccountHint>) -> Result<(), String> {
        let mut guard = self.state.lock().await;
        let mut next = guard.persisted.clone();
        next.hint = hint;
        persist_identity_file(&self.path, &next)?;
        guard.persisted = next;
        Ok(())
    }

    /// Clears persisted identity, credential hint, and pending auth transactions, then
    /// broadcasts `account-identity-changed` (`signed-out`).
    pub async fn logout(&self, events: &DaemonEventBus) -> Result<(), String> {
        let bridge = DaemonRelayBridge::for_event_bus(events);
        self.logout_with_relay(events, bridge.as_deref()).await
    }

    pub(crate) async fn logout_with_relay(
        &self,
        events: &DaemonEventBus,
        bridge: Option<&DaemonRelayBridge>,
    ) -> Result<(), String> {
        let mut guard = self.state.lock().await;
        let mut finish = |revocation_pending: bool| {
            let next = StoredAccountIdentity::default();
            persist_identity_file(&self.path, &next)?;
            guard.persisted = next;
            guard.pending_auth.clear();
            events.emit(
                ACCOUNT_IDENTITY_CHANGED_EVENT,
                serde_json::json!({ "status": "signed-out" }),
            );
            events.emit(
                ACCOUNT_LOGIN_STATE_EVENT,
                serde_json::json!({ "logged_in": false, "revocation_pending": revocation_pending }),
            );
            Ok(())
        };
        match bridge {
            Some(bridge) => bridge.sign_out(true, finish).await,
            // The identity-only command pack has no Relay owner.
            None => finish(false),
        }
    }

    /// Starts a host-owned GitHub authorization transaction without exposing any secret fields.
    pub async fn start_github_auth(&self) -> DesktopAuthStart {
        let now = current_unix_secs();
        let transaction_id = generate_auth_transaction_id();
        let expires_at = now.saturating_add(DEFAULT_AUTH_TTL_SECS);
        let authorization_url = build_authorization_url(&transaction_id);

        let mut guard = self.state.lock().await;
        guard.pending_auth.retain(|_, tx| tx.expires_at > now);
        guard.pending_auth.insert(
            transaction_id.clone(),
            PendingAuthTransaction {
                expires_at,
                authorized_me: None,
            },
        );

        DesktopAuthStart {
            transaction_id,
            authorization_url,
            expires_at,
            poll_interval_seconds: DEFAULT_POLL_INTERVAL_SECS,
        }
    }

    /// Marks an active authorization transaction as authorized so the next
    /// `account_github_poll` call persists `me` and emits `account-identity-changed`.
    pub async fn authorize_github_transaction(
        &self,
        transaction_id: &str,
        me: MarketMe,
    ) -> Result<(), String> {
        let mut guard = self.state.lock().await;
        let tx = guard
            .pending_auth
            .get_mut(transaction_id)
            .ok_or_else(|| "GitHub authorization transaction was not found.".to_string())?;
        tx.authorized_me = Some(me);
        Ok(())
    }

    /// Polls a pending GitHub authorization transaction (`pending`, `authorized`, or `expired`).
    pub async fn poll_github_auth(
        &self,
        transaction_id: &str,
        events: &DaemonEventBus,
    ) -> Result<GitHubAuthPollResponse, String> {
        let trimmed = transaction_id.trim();
        if trimmed.is_empty() {
            return Err("Missing 'transactionId' parameter".to_string());
        }

        let now = current_unix_secs();
        let mut guard = self.state.lock().await;
        let (expires_at, authorized_me) = {
            let Some(tx) = guard.pending_auth.get(trimmed) else {
                return Err("GitHub authorization transaction was not found.".to_string());
            };
            (tx.expires_at, tx.authorized_me.clone())
        };

        if expires_at <= now {
            guard.pending_auth.remove(trimmed);
            return Ok(GitHubAuthPollResponse {
                status: "expired".to_string(),
            });
        }

        if let Some(me) = authorized_me {
            let mut next = guard.persisted.clone();
            next.me = Some(me);
            next.token_expired = false;
            persist_identity_file(&self.path, &next)?;
            guard.persisted = next;
            guard.pending_auth.remove(trimmed);
            events.emit(
                ACCOUNT_IDENTITY_CHANGED_EVENT,
                serde_json::json!({ "status": "signed-in" }),
            );
            events.emit(
                ACCOUNT_LOGIN_STATE_EVENT,
                serde_json::json!({ "logged_in": true }),
            );

            return Ok(GitHubAuthPollResponse {
                status: "authorized".to_string(),
            });
        }

        Ok(GitHubAuthPollResponse {
            status: "pending".to_string(),
        })
    }
}

// ─── Runtime Shell State (App Status & Window Controls) ──────────────────────

struct RuntimeShellState {
    started_at: Instant,
    app_status: AppStatusDto,
    is_fullscreen: bool,
    is_maximized: bool,
    restore_maximized_after_fullscreen: bool,
}

impl RuntimeShellState {
    fn new() -> Self {
        Self {
            started_at: Instant::now(),
            app_status: AppStatusDto::default(),
            is_fullscreen: false,
            is_maximized: false,
            restore_maximized_after_fullscreen: false,
        }
    }
}

fn parse_app_status(value: &Value) -> Result<AppStatusDto, String> {
    if let Some(label) = value.as_str() {
        return match label.trim().to_ascii_lowercase().as_str() {
            "initializing" => Ok(AppStatusDto {
                is_initialized: false,
                has_error: false,
                error_message: None,
            }),
            "error" => Ok(AppStatusDto {
                is_initialized: true,
                has_error: true,
                error_message: Some("Application error".to_string()),
            }),
            "running" | "ready" | "healthy" => Ok(AppStatusDto {
                is_initialized: true,
                has_error: false,
                error_message: None,
            }),
            other => Err(format!("Unsupported app status string: '{other}'")),
        };
    }

    serde_json::from_value::<AppStatusDto>(value.clone())
        .map_err(|err| format!("Invalid 'status' parameter: {err}"))
}

// ─── Router Registration ─────────────────────────────────────────────────────

fn register_command_probe_handlers(router: &mut DaemonRouter) {
    router.register("check_command_exists", |params, _events| async move {
        let req = unwrap_request(&params);
        let command = req
            .get("command")
            .and_then(Value::as_str)
            .ok_or_else(|| "Missing 'command' parameter".to_string())?
            .to_string();

        let response = tokio::task::spawn_blocking(move || check_command(&command))
            .await
            .map_err(|err| format!("Command availability probe failed: {err}"))?;

        serde_json::to_value(response)
            .map_err(|err| format!("Failed to serialize command check response: {err}"))
    });

    router.register("check_commands_exist", |params, _events| async move {
        let req = unwrap_request(&params);
        let commands = req
            .get("commands")
            .and_then(Value::as_array)
            .ok_or_else(|| "Missing 'commands' array parameter".to_string())?
            .iter()
            .map(|entry| {
                entry
                    .as_str()
                    .map(str::to_string)
                    .ok_or_else(|| "All entries in 'commands' must be strings".to_string())
            })
            .collect::<Result<Vec<_>, _>>()?;

        let results = tokio::task::spawn_blocking(move || check_commands(&commands))
            .await
            .map_err(|err| format!("Batch command availability probe failed: {err}"))?;

        serde_json::to_value(results)
            .map_err(|err| format!("Failed to serialize batch command check response: {err}"))
    });

    router.register("run_system_command", |params, _events| async move {
        let req = unwrap_request(&params);
        let parsed: RunCommandRequest = serde_json::from_value(req.clone())
            .map_err(|err| format!("Invalid run_system_command request: {err}"))?;

        let output = tokio::task::spawn_blocking(move || run_system_command_blocking(parsed))
            .await
            .map_err(|err| format!("System command task failed: {err}"))??;

        serde_json::to_value(output)
            .map_err(|err| format!("Failed to serialize command output: {err}"))
    });
}

fn register_runtime_and_shell_handlers(
    router: &mut DaemonRouter,
    shell_state: Arc<Mutex<RuntimeShellState>>,
) {
    router.register("get_runtime_capabilities", |params, _events| async move {
        let req = unwrap_request(&params);
        let custom_commands = match req.get("commands") {
            Some(Value::Array(items)) => Some(
                items
                    .iter()
                    .map(|item| {
                        item.as_str()
                            .map(str::to_string)
                            .ok_or_else(|| "All entries in 'commands' must be strings".to_string())
                    })
                    .collect::<Result<Vec<_>, _>>()?,
            ),
            Some(Value::Null) | None => None,
            Some(_) => return Err("'commands' parameter must be an array of strings".to_string()),
        };

        let runtime_root = resolve_managed_runtime_root();
        let capabilities = tokio::task::spawn_blocking(move || {
            probe_runtime_capabilities(custom_commands.as_deref(), &runtime_root)
        })
        .await
        .map_err(|err| format!("Runtime capability probe failed: {err}"))?;

        serde_json::to_value(capabilities)
            .map_err(|err| format!("Failed to serialize runtime capabilities: {err}"))
    });

    {
        let shell_state = Arc::clone(&shell_state);
        router.register("get_app_state", move |_params, _events| {
            let shell_state = Arc::clone(&shell_state);
            async move {
                let guard = shell_state.lock().await;
                let elapsed = guard.started_at.elapsed();
                let uptime_ms = elapsed.as_millis() as u64;
                let uptime_secs = elapsed.as_secs();

                Ok(serde_json::json!({
                    "status": guard.app_status,
                    "version": env!("CARGO_PKG_VERSION"),
                    "uptime": uptime_ms,
                    "uptime_seconds": uptime_secs,
                }))
            }
        });
    }

    {
        let shell_state = Arc::clone(&shell_state);
        router.register("update_app_status", move |params, events| {
            let shell_state = Arc::clone(&shell_state);
            async move {
                let req = unwrap_request(&params);
                let raw_status = req
                    .get("status")
                    .ok_or_else(|| "Missing 'status' parameter".to_string())?;
                let next_status = parse_app_status(raw_status)?;

                let mut guard = shell_state.lock().await;
                guard.app_status = next_status.clone();
                drop(guard);

                events.emit(
                    "app://status-changed",
                    serde_json::to_value(&next_status).unwrap_or(Value::Null),
                );
                Ok(Value::Null)
            }
        });
    }

    router.register("open_html_file_in_browser", |params, events| async move {
        let req = unwrap_request(&params);
        let raw_path = req
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| "Missing 'path' parameter".to_string())?;
        let path = Path::new(raw_path);

        if !is_html_file_path(path) {
            return Err("Only HTML files can be opened in the browser".to_string());
        }

        let metadata = fs::metadata(path)
            .map_err(|err| format!("Failed to read HTML file metadata: {err}"))?;
        if !metadata.is_file() {
            return Err("HTML path is not a file".to_string());
        }

        events.emit(
            "flint://open-html-file",
            serde_json::json!({ "path": raw_path }),
        );
        Ok(Value::Null)
    });

    router.register("set_macos_edit_menu_mode", |params, events| async move {
        let req = unwrap_request(&params);
        let mode = req
            .get("mode")
            .and_then(Value::as_str)
            .ok_or_else(|| "Missing 'mode' parameter".to_string())?;
        if !matches!(mode, "system" | "renderer") {
            return Err(format!("Unsupported edit menu mode: '{mode}'"));
        }

        events.emit(
            "flint://macos-edit-menu-mode",
            serde_json::json!({ "mode": mode }),
        );
        Ok(Value::Null)
    });

    router.register("send_system_notification", |params, events| async move {
        let req = unwrap_request(&params);
        let title = req
            .get("title")
            .and_then(Value::as_str)
            .ok_or_else(|| "Missing 'title' parameter".to_string())?;
        let body = req.get("body").and_then(Value::as_str);

        events.emit(
            "flint://system-notification",
            serde_json::json!({
                "title": title,
                "body": body,
            }),
        );
        Ok(Value::Null)
    });

    router.register("set_tray_unread_count", |params, events| async move {
        let req = unwrap_request(&params);
        let raw_count = req
            .get("count")
            .and_then(Value::as_u64)
            .ok_or_else(|| "Missing numeric 'count' parameter".to_string())?;
        let count = u32::try_from(raw_count)
            .map_err(|_| "Tray unread 'count' exceeds u32::MAX".to_string())?;

        events.emit(
            "flint://tray-unread-count",
            serde_json::json!({ "count": count }),
        );
        Ok(Value::Null)
    });

    router.register(
        "initialize_tray_after_startup",
        |_params, events| async move {
            events.emit("flint://tray-initialize", serde_json::json!({}));
            Ok(Value::Null)
        },
    );

    router.register(
        "set_main_window_transient_geometry",
        |params, events| async move {
            let req = unwrap_request(&params);
            let transient = req
                .get("transient")
                .and_then(Value::as_bool)
                .ok_or_else(|| "Missing boolean 'transient' parameter".to_string())?;

            events.emit(
                "flint://window-transient-geometry",
                serde_json::json!({ "transient": transient }),
            );
            Ok(Value::Null)
        },
    );

    {
        let shell_state = Arc::clone(&shell_state);
        router.register("toggle_main_window_fullscreen", move |_params, events| {
            let shell_state = Arc::clone(&shell_state);
            async move {
                let mut guard = shell_state.lock().await;
                let state = &mut *guard;
                if !state.is_fullscreen {
                    state.restore_maximized_after_fullscreen = state.is_maximized;
                    state.is_fullscreen = true;
                    state.is_maximized = false;
                } else {
                    state.is_fullscreen = false;
                    state.is_maximized = state.restore_maximized_after_fullscreen;
                    state.restore_maximized_after_fullscreen = false;
                }
                let response = ToggleMainWindowFullscreenResponse {
                    is_fullscreen: state.is_fullscreen,
                    is_maximized: state.is_maximized,
                };
                drop(guard);

                let value = serde_json::to_value(&response)
                    .map_err(|err| format!("Failed to serialize fullscreen state: {err}"))?;
                events.emit("flint://window-toggle-fullscreen", value.clone());
                Ok(value)
            }
        });
    }

    {
        let shell_state = Arc::clone(&shell_state);
        router.register("startup_window_control", move |params, events| {
            let shell_state = Arc::clone(&shell_state);
            async move {
                let req = unwrap_request(&params);
                let action_val = req
                    .get("action")
                    .ok_or_else(|| "Missing 'action' parameter".to_string())?;
                let action: StartupWindowControlAction =
                    serde_json::from_value(action_val.clone())
                        .map_err(|err| format!("Invalid startup window control action: {err}"))?;

                let mut guard = shell_state.lock().await;
                let state = &mut *guard;
                if action == StartupWindowControlAction::ToggleMaximize {
                    state.is_maximized = !state.is_maximized;
                }
                let response = StartupWindowControlResponse {
                    is_maximized: state.is_maximized,
                };
                drop(guard);

                events.emit(
                    "flint://startup-window-control",
                    serde_json::json!({
                        "action": action.as_str(),
                        "isMaximized": response.is_maximized,
                    }),
                );

                serde_json::to_value(response)
                    .map_err(|err| format!("Failed to serialize window control response: {err}"))
            }
        });
    }

    router.register("minimize_to_tray", |_params, events| async move {
        events.emit("flint://window-minimize-to-tray", serde_json::json!({}));
        Ok(Value::Null)
    });

    router.register("quit_app", |_params, events| async move {
        events.emit("flint://app-quit", serde_json::json!({}));
        Ok(Value::Null)
    });
}

fn register_account_identity_handlers(
    router: &mut DaemonRouter,
    identity_store: Arc<AccountIdentityStore>,
) {
    {
        let store = Arc::clone(&identity_store);
        router.register("account_github_start", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let started = store.start_github_auth().await;
                serde_json::to_value(started)
                    .map_err(|err| format!("Failed to serialize GitHub auth start: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&identity_store);
        router.register("account_github_poll", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let transaction_id = req
                    .get("transactionId")
                    .or_else(|| req.get("transaction_id"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| "Missing 'transactionId' parameter".to_string())?;
                let polled = store.poll_github_auth(transaction_id, &events).await?;
                serde_json::to_value(polled)
                    .map_err(|err| format!("Failed to serialize GitHub auth poll response: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&identity_store);
        router.register("account_github_info", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let me = store.me().await;
                serde_json::to_value(me)
                    .map_err(|err| format!("Failed to serialize account identity: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&identity_store);
        router.register("account_logout", move |_params, events| {
            let store = Arc::clone(&store);
            async move {
                store.logout(&events).await?;
                Ok(Value::Null)
            }
        });
    }

    {
        let store = Arc::clone(&identity_store);
        router.register("account_status", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let status = store.status().await;
                serde_json::to_value(status)
                    .map_err(|err| format!("Failed to serialize account status: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&identity_store);
        router.register("account_get_credential_hint", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let hint = store.credential_hint().await;
                serde_json::to_value(hint)
                    .map_err(|err| format!("Failed to serialize credential hint: {err}"))
            }
        });
    }

    {
        let store = Arc::clone(&identity_store);
        router.register("account_token_expired", move |_params, events| {
            let store = Arc::clone(&store);
            async move {
                let relay_expired = DaemonRelayBridge::for_event_bus(&events)
                    .is_some_and(|bridge| bridge.is_token_expired());
                Ok(Value::Bool(relay_expired || store.token_expired().await))
            }
        });
    }
}

/// Registers system probing, runtime capability, app status, desktop shell
/// event bridge, and account identity JSON-RPC commands on `router`.
pub fn register_system_commands(
    router: &mut DaemonRouter,
    identity_store: Arc<AccountIdentityStore>,
) {
    let shell_state = Arc::new(Mutex::new(RuntimeShellState::new()));
    register_command_probe_handlers(router);
    register_runtime_and_shell_handlers(router, shell_state);
    register_account_identity_handlers(router, identity_store);

    router.register("get_runtime_logging_info", |_params, _events| async move {
        let log_dir = crate::config::resolve_flint_data_dir().join("logs");
        let session_log_dir = std::env::var_os("FLINT_SESSION_LOG_DIR")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| log_dir.clone());
        let webview_log_path = session_log_dir.join("webview.log");
        Ok(serde_json::json!({
            "effectiveLevel": "info",
            "level": "info",
            "logDir": log_dir.to_string_lossy(),
            "sessionLogDir": session_log_dir.to_string_lossy(),
            "webviewLogPath": webview_log_path.to_string_lossy(),
            "enabled": true,
            "runtime": "flint-daemon",
        }))
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    static TEST_DIR_SEQ: AtomicUsize = AtomicUsize::new(0);

    fn fresh_temp_dir(label: &str) -> PathBuf {
        let seq = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "flint-daemon-rpc-system-{label}-{}-{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn create_fake_executable(dir: &Path, stem: &str) -> PathBuf {
        fs::create_dir_all(dir).unwrap();
        #[cfg(target_os = "windows")]
        let path = {
            let p = dir.join(format!("{stem}.cmd"));
            fs::write(&p, "@echo off\r\n").unwrap();
            p
        };

        #[cfg(unix)]
        let path = {
            use std::os::unix::fs::PermissionsExt;
            let p = dir.join(stem);
            fs::write(&p, "#!/bin/sh\nexit 0\n").unwrap();
            fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
            p
        };

        #[cfg(all(not(target_os = "windows"), not(unix)))]
        let path = {
            let p = dir.join(stem);
            fs::write(&p, b"bin").unwrap();
            p
        };

        path
    }

    fn sample_me() -> MarketMe {
        MarketMe {
            email: Some("dev@flint.local".to_string()),
            user: MarketUserSummary {
                github_id: 42_007,
                account_id: Some("acct-flint-42007".to_string()),
                login: "flint-dev".to_string(),
                avatar_url: "https://avatars.githubusercontent.com/u/42007".to_string(),
            },
            is_admin: false,
        }
    }

    #[tokio::test]
    async fn command_probing_detects_real_explicit_and_missing_commands() {
        let temp = fresh_temp_dir("cmd-probe");
        let bin_dir = temp.join("bin");
        let fake_bin = create_fake_executable(&bin_dir, "flint_fake_tool");

        // Pure directory probing finds fake executable and misses absent tool.
        let found = probe_command_in_dirs("flint_fake_tool", std::slice::from_ref(&bin_dir));
        assert!(found.exists);
        assert_eq!(
            found.path.as_deref(),
            Some(fake_bin.to_string_lossy().as_ref())
        );

        let missing = probe_command_in_dirs("flint_nonexistent_xyz_999", &[bin_dir]);
        assert!(!missing.exists);
        assert!(missing.path.is_none());

        // Router dispatch supports both flat `{ command }` and `{ request: { command } }`.
        let store = Arc::new(AccountIdentityStore::new(temp.join("account_identity.json")));
        let mut router = DaemonRouter::new();
        register_system_commands(&mut router, store);
        let events = DaemonEventBus::new(16);

        let explicit_str = fake_bin.to_string_lossy().into_owned();
        let single = router
            .dispatch(
                "check_command_exists",
                serde_json::json!({ "command": explicit_str }),
                events.clone(),
            )
            .await;
        assert!(single.error.is_none());
        assert_eq!(single.result.as_ref().unwrap()["exists"], true);
        assert_eq!(single.result.as_ref().unwrap()["path"], explicit_str);

        let batch = router
            .dispatch(
                "check_commands_exist",
                serde_json::json!({
                    "request": {
                        "commands": [explicit_str, "definitely_missing_binary_flint_12345"]
                    }
                }),
                events,
            )
            .await;
        assert!(batch.error.is_none());
        let rows = batch.result.unwrap();
        let entries = rows.as_array().unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0][1]["exists"], true);
        assert_eq!(entries[1][0], "definitely_missing_binary_flint_12345");
        assert_eq!(entries[1][1]["exists"], false);
        assert!(entries[1][1]["path"].is_null());

        let _ = fs::remove_dir_all(&temp);
    }

    #[tokio::test]
    async fn run_system_command_executes_and_captures_stdout_and_exit_code() {
        let temp = fresh_temp_dir("run-cmd");
        let store = Arc::new(AccountIdentityStore::new(temp.join("account_identity.json")));
        let mut router = DaemonRouter::new();
        register_system_commands(&mut router, store);
        let events = DaemonEventBus::new(16);

        #[cfg(target_os = "windows")]
        let (ok_cmd, ok_args, fail_args) = (
            "cmd",
            serde_json::json!(["/C", "echo", "flint-system-ok"]),
            serde_json::json!(["/C", "exit", "7"]),
        );

        #[cfg(not(target_os = "windows"))]
        let (ok_cmd, ok_args, fail_args) = (
            "sh",
            serde_json::json!(["-c", "printf flint-system-ok"]),
            serde_json::json!(["-c", "exit 7"]),
        );

        let ok_resp = router
            .dispatch(
                "run_system_command",
                serde_json::json!({
                    "request": {
                        "command": ok_cmd,
                        "args": ok_args,
                        "cwd": temp.to_string_lossy(),
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(ok_resp.error.is_none());
        let ok_val = ok_resp.result.unwrap();
        assert_eq!(ok_val["exitCode"], 0);
        assert_eq!(ok_val["success"], true);
        assert!(ok_val["stdout"].as_str().unwrap().contains("flint-system-ok"));

        let fail_resp = router
            .dispatch(
                "run_system_command",
                serde_json::json!({
                    "command": ok_cmd,
                    "args": fail_args,
                }),
                events,
            )
            .await;
        assert!(fail_resp.error.is_none());
        let fail_val = fail_resp.result.unwrap();
        assert_eq!(fail_val["exitCode"], 7);
        assert_eq!(fail_val["success"], false);

        let _ = fs::remove_dir_all(&temp);
    }

    #[tokio::test]
    async fn runtime_capabilities_resolves_system_and_managed_sources() {
        let temp = fresh_temp_dir("runtime-caps");
        let sys_dir = temp.join("sys-bin");
        let managed_root = temp.join("runtimes");

        let fake_node = create_fake_executable(&sys_dir, "node");
        let managed_pandoc = managed_root
            .join("pandoc")
            .join("current")
            .join("bin")
            .join("pandoc");
        fs::create_dir_all(managed_pandoc.parent().unwrap()).unwrap();
        fs::write(&managed_pandoc, b"managed-pandoc").unwrap();

        let requested = vec![
            "node".to_string(),
            "pandoc".to_string(),
            "pdftoppm".to_string(),
        ];
        let caps =
            probe_runtime_capabilities_with_dirs(Some(&requested), &[sys_dir], &managed_root);
        assert_eq!(caps.len(), 3);

        assert_eq!(caps[0].command, "node");
        assert!(caps[0].available);
        assert_eq!(caps[0].source, Some(RuntimeSource::System));
        assert_eq!(
            caps[0].resolved_path.as_deref(),
            Some(fake_node.to_string_lossy().as_ref())
        );

        assert_eq!(caps[1].command, "pandoc");
        assert!(caps[1].available);
        assert_eq!(caps[1].source, Some(RuntimeSource::Managed));
        assert_eq!(
            caps[1].resolved_path.as_deref(),
            Some(managed_pandoc.to_string_lossy().as_ref())
        );

        assert_eq!(caps[2].command, "pdftoppm");
        assert!(!caps[2].available);
        assert!(caps[2].source.is_none());
        assert!(caps[2].resolved_path.is_none());

        // Also verify RPC dispatch returns the 8 default runtime commands.
        let store = Arc::new(AccountIdentityStore::new(temp.join("account_identity.json")));
        let mut router = DaemonRouter::new();
        register_system_commands(&mut router, store);
        let events = DaemonEventBus::new(16);

        let rpc = router
            .dispatch("get_runtime_capabilities", serde_json::json!({}), events)
            .await;
        assert!(rpc.error.is_none());
        let list = rpc.result.unwrap();
        assert_eq!(list.as_array().unwrap().len(), DEFAULT_RUNTIME_COMMANDS.len());

        let _ = fs::remove_dir_all(&temp);
    }

    #[tokio::test]
    async fn app_state_and_shell_bridge_commands_update_state_and_emit_events() {
        let temp = fresh_temp_dir("app-state");
        let html_file = temp.join("preview.html");
        let txt_file = temp.join("notes.txt");
        fs::write(&html_file, "<html><body>ok</body></html>").unwrap();
        fs::write(&txt_file, "plain text").unwrap();

        let store = Arc::new(AccountIdentityStore::new(temp.join("account_identity.json")));
        let mut router = DaemonRouter::new();
        register_system_commands(&mut router, store);

        let events = DaemonEventBus::new(32);
        let mut rx = events.subscribe();

        // Initial app state matches GlobalAPI ApplicationState contract.
        let initial = router
            .dispatch("get_app_state", serde_json::json!({ "request": {} }), events.clone())
            .await;
        assert!(initial.error.is_none());
        let state_val = initial.result.unwrap();
        assert_eq!(state_val["status"]["isInitialized"], true);
        assert_eq!(state_val["status"]["hasError"], false);
        assert!(state_val["uptime"].is_u64());
        assert!(state_val["version"].is_string());

        // Update app status and verify reflection + event.
        let update = router
            .dispatch(
                "update_app_status",
                serde_json::json!({
                    "request": {
                        "status": {
                            "isInitialized": true,
                            "hasError": true,
                            "errorMessage": "offline"
                        }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(update.error.is_none());
        let evt = rx.recv().await.unwrap();
        assert_eq!(evt.event, "app://status-changed");
        assert_eq!(evt.payload["errorMessage"], "offline");

        let updated = router
            .dispatch("get_app_state", serde_json::json!({}), events.clone())
            .await;
        assert_eq!(updated.result.unwrap()["status"]["hasError"], true);

        // Fullscreen & startup window controls preserve maximize across fullscreen toggle.
        let max_on = router
            .dispatch(
                "startup_window_control",
                serde_json::json!({ "request": { "action": "toggle_maximize" } }),
                events.clone(),
            )
            .await;
        assert_eq!(max_on.result.unwrap()["isMaximized"], true);
        let _ = rx.recv().await.unwrap();

        let fs_on = router
            .dispatch(
                "toggle_main_window_fullscreen",
                serde_json::json!({ "request": {} }),
                events.clone(),
            )
            .await;
        let fs_on_val = fs_on.result.unwrap();
        assert_eq!(fs_on_val["isFullscreen"], true);
        assert_eq!(fs_on_val["isMaximized"], false);
        let _ = rx.recv().await.unwrap();

        let fs_off = router
            .dispatch(
                "toggle_main_window_fullscreen",
                serde_json::json!({ "request": {} }),
                events.clone(),
            )
            .await;
        let fs_off_val = fs_off.result.unwrap();
        assert_eq!(fs_off_val["isFullscreen"], false);
        assert_eq!(fs_off_val["isMaximized"], true);
        let _ = rx.recv().await.unwrap();

        // HTML validation matches system_api.rs.
        let bad_html = router
            .dispatch(
                "open_html_file_in_browser",
                serde_json::json!({ "request": { "path": txt_file.to_string_lossy() } }),
                events.clone(),
            )
            .await;
        assert_eq!(
            bad_html.error.as_ref().map(|e| e.message.as_str()),
            Some("Only HTML files can be opened in the browser")
        );

        let good_html = router
            .dispatch(
                "open_html_file_in_browser",
                serde_json::json!({ "request": { "path": html_file.to_string_lossy() } }),
                events.clone(),
            )
            .await;
        assert!(good_html.error.is_none());
        let html_evt = rx.recv().await.unwrap();
        assert_eq!(html_evt.event, "flint://open-html-file");

        // Shell bridge commands emit expected host events and return null.
        for (cmd, params, expected_event) in [
            (
                "set_macos_edit_menu_mode",
                serde_json::json!({ "request": { "mode": "renderer" } }),
                "flint://macos-edit-menu-mode",
            ),
            (
                "send_system_notification",
                serde_json::json!({ "request": { "title": "Build done", "body": "0 warnings" } }),
                "flint://system-notification",
            ),
            (
                "set_tray_unread_count",
                serde_json::json!({ "request": { "count": 3 } }),
                "flint://tray-unread-count",
            ),
            (
                "initialize_tray_after_startup",
                serde_json::json!({ "request": {} }),
                "flint://tray-initialize",
            ),
            (
                "set_main_window_transient_geometry",
                serde_json::json!({ "request": { "transient": true } }),
                "flint://window-transient-geometry",
            ),
            (
                "minimize_to_tray",
                serde_json::json!({ "request": {} }),
                "flint://window-minimize-to-tray",
            ),
            (
                "quit_app",
                serde_json::json!({ "request": {} }),
                "flint://app-quit",
            ),
        ] {
            let resp = router.dispatch(cmd, params, events.clone()).await;
            assert!(resp.error.is_none(), "command '{cmd}' failed: {:?}", resp.error);
            assert_eq!(resp.result, Some(Value::Null));
            let bridge_evt = rx.recv().await.unwrap();
            assert_eq!(bridge_evt.event, expected_event);
        }

        let _ = fs::remove_dir_all(&temp);
    }

    #[tokio::test]
    async fn account_identity_persists_across_reloads_handles_auth_flow_and_emits_events() {
        let temp = fresh_temp_dir("account-id");
        let id_path = temp.join("account_identity.json");
        let store = Arc::new(AccountIdentityStore::new(id_path.clone()));
        let mut router = DaemonRouter::new();
        register_system_commands(&mut router, Arc::clone(&store));

        let events = DaemonEventBus::new(32);
        let mut rx = events.subscribe();

        // Initially signed out.
        let info_initial = router
            .dispatch("account_github_info", serde_json::json!({}), events.clone())
            .await;
        assert!(info_initial.error.is_none());
        assert_eq!(info_initial.result, Some(Value::Null));

        let status_initial = router
            .dispatch("account_status", serde_json::json!({}), events.clone())
            .await;
        assert_eq!(
            status_initial.result,
            Some(serde_json::json!({ "logged_in": false, "user_id": null }))
        );

        // Start GitHub auth flow; ensure no OAuth secret fields leak.
        let started_resp = router
            .dispatch("account_github_start", serde_json::json!({}), events.clone())
            .await;
        assert!(started_resp.error.is_none());
        let started = started_resp.result.unwrap();
        let tx_id = started["transactionId"].as_str().unwrap().to_string();
        assert!(started["authorizationUrl"].as_str().unwrap().starts_with("http"));
        assert!(started.get("transactionSecret").is_none());

        // Polling while pending returns `{ status: "pending" }`.
        let poll_pending = router
            .dispatch(
                "account_github_poll",
                serde_json::json!({ "request": { "transactionId": tx_id } }),
                events.clone(),
            )
            .await;
        assert_eq!(
            poll_pending.result,
            Some(serde_json::json!({ "status": "pending" }))
        );

        // Authorize transaction, poll again -> persists identity & emits change event.
        store
            .authorize_github_transaction(&tx_id, sample_me())
            .await
            .unwrap();
        let poll_ok = router
            .dispatch(
                "account_github_poll",
                serde_json::json!({ "request": { "transactionId": tx_id } }),
                events.clone(),
            )
            .await;
        assert_eq!(
            poll_ok.result,
            Some(serde_json::json!({ "status": "authorized" }))
        );
        assert!(poll_ok.result.as_ref().unwrap().get("tokens").is_none());

        let signin_evt = rx.recv().await.unwrap();
        assert_eq!(signin_evt.event, ACCOUNT_IDENTITY_CHANGED_EVENT);
        assert_eq!(signin_evt.payload["status"], "signed-in");
        let login_state_evt = rx.recv().await.unwrap();
        assert_eq!(login_state_evt.event, ACCOUNT_LOGIN_STATE_EVENT);
        assert_eq!(login_state_evt.payload["logged_in"], true);

        // Verify persisted identity survives a fresh AccountIdentityStore reload.
        let reloaded = AccountIdentityStore::new(id_path.clone());
        assert_eq!(reloaded.me().await, Some(sample_me()));
        assert_eq!(
            reloaded.status().await,
            AccountStatus {
                logged_in: true,
                user_id: Some("acct-flint-42007".to_string()),
            }
        );

        // `account_github_info` returns camelCase MarketMe.
        let info_signed_in = router
            .dispatch("account_github_info", serde_json::json!({}), events.clone())
            .await;
        let me_val = info_signed_in.result.unwrap();
        assert_eq!(me_val["email"], "dev@flint.local");
        assert_eq!(me_val["user"]["githubId"], 42_007);
        assert_eq!(me_val["user"]["accountId"], "acct-flint-42007");
        assert_eq!(me_val["user"]["login"], "flint-dev");
        assert_eq!(me_val["isAdmin"], false);

        // Persist credential hint and query auxiliary account commands.
        store
            .set_credential_hint(Some(AccountHint {
                username: "flint-dev".to_string(),
                relay_url: "https://relay.flint.local".to_string(),
            }))
            .await
            .unwrap();
        let hint_resp = router
            .dispatch("account_get_credential_hint", serde_json::json!({}), events.clone())
            .await;
        assert_eq!(
            hint_resp.result,
            Some(serde_json::json!({
                "username": "flint-dev",
                "relay_url": "https://relay.flint.local"
            }))
        );
        let expired_flag = router
            .dispatch("account_token_expired", serde_json::json!({}), events.clone())
            .await;
        assert_eq!(expired_flag.result, Some(Value::Bool(false)));

        // Logout clears disk file and emits signed-out event.
        let logout_resp = router
            .dispatch("account_logout", serde_json::json!({}), events.clone())
            .await;
        assert!(logout_resp.error.is_none());
        assert_eq!(logout_resp.result, Some(Value::Null));

        let signout_evt = rx.recv().await.unwrap();
        assert_eq!(signout_evt.event, ACCOUNT_IDENTITY_CHANGED_EVENT);
        assert_eq!(signout_evt.payload["status"], "signed-out");
        let logout_state_evt = rx.recv().await.unwrap();
        assert_eq!(logout_state_evt.event, ACCOUNT_LOGIN_STATE_EVENT);
        assert_eq!(logout_state_evt.payload["logged_in"], false);

        let after_logout = AccountIdentityStore::new(id_path);
        assert!(after_logout.me().await.is_none());

        // Expired transaction returns `{ status: "expired" }`.
        let expired_tx = store.start_github_auth().await;
        {
            let mut guard = store.state.lock().await;
            guard
                .pending_auth
                .get_mut(&expired_tx.transaction_id)
                .unwrap()
                .expires_at = 0;
        }
        let poll_expired = router
            .dispatch(
                "account_github_poll",
                serde_json::json!({ "transactionId": expired_tx.transaction_id }),
                events,
            )
            .await;
        assert_eq!(
            poll_expired.result,
            Some(serde_json::json!({ "status": "expired" }))
        );

        let _ = fs::remove_dir_all(&temp);
    }

    #[tokio::test]
    async fn runtime_logging_info_returns_daemon_log_metadata() {
        let temp = fresh_temp_dir("logging-info");
        let store = Arc::new(AccountIdentityStore::new(temp.join("account_identity.json")));
        let mut router = DaemonRouter::new();
        register_system_commands(&mut router, store);
        let events = DaemonEventBus::new(8);

        let resp = router
            .dispatch("get_runtime_logging_info", serde_json::json!({}), events)
            .await;
        assert!(resp.error.is_none(), "unexpected error: {:?}", resp.error);
        let info = resp.result.unwrap();
        assert_eq!(info["effectiveLevel"], "info");
        assert_eq!(info["level"], "info");
        assert_eq!(info["enabled"], true);
        assert_eq!(info["runtime"], "flint-daemon");
        assert!(info["logDir"]
            .as_str()
            .is_some_and(|dir| dir.ends_with("logs")));

        let _ = fs::remove_dir_all(&temp);
    }
}
