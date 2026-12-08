//! Remote SSH, Remote Connect / Account Devices, Outbound Dispatch, Voice Input,
//! Sparks 2.0 Runtime, Desktop Cards, Computer Use / Slipwing, Fingerprint Browser,
//! and Peer Host command pack for `flint-daemon`.
//!
//! Zero-Tauri, host-agnostic JSON-RPC 2.0 handlers using only workspace crates
//! already declared in `flint-daemon-rpc`.

use crate::chat_ai::{BoundedLruMap, BoundedLruSet};
use crate::config::{atomic_write_json, unwrap_request, ConfigStore};
use crate::relay_bridge::{
    DaemonRelayBridge, ACCOUNT_DEVICE_PRESENCE_EVENT, ACCOUNT_LOGIN_STATE_EVENT,
    RELAY_SESSION_READY_EVENT,
};
use crate::spark_runtime_bridge::{
    DaemonSparkRuntimeBridge, SparkAiChatMessageInput, SparkAiChatParams, SparkAiCompleteParams,
    SparkWorkerCallContext,
};
use crate::{DaemonEventBus, DaemonRouter};
use chrono::Utc;
use flint_memory2::sha256_hex;
use flint_spark_runtime::model::{NpmDep, SparkPermissions};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::net::{TcpListener, UdpSocket};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::process::Command;
use tokio::sync::{oneshot, Mutex};
use uuid::Uuid;

// ============================================================================
// Event Constants
// ============================================================================

pub const DESKTOP_CARD_CHANGED_EVENT: &str = "desktop-card://changed";
pub const DESKTOP_CARD_STATE_EVENT: &str = "desktop-card://state";
pub const FINGERPRINT_BROWSER_PROGRESS_EVENT: &str = "fingerprint-browser:download-progress";
pub const SPARKS_CHANGED_EVENT: &str = "flint://sparks-changed";
pub const SPARK_CREATED_EVENT: &str = "spark-created";
pub const SPARK_UPDATED_EVENT: &str = "spark-updated";
pub const SPARK_DELETED_EVENT: &str = "spark-deleted";
pub const SPARK_RECOMPILED_EVENT: &str = "spark-recompiled";
pub const SPARK_WORKER_RESTARTED_EVENT: &str = "spark-worker-restarted";
pub const SPARK_WORKER_STOPPED_EVENT: &str = "spark-worker-stopped";
pub const SPARK_AI_STREAM_EVENT: &str = "spark://ai-stream";
pub const SPARK_PIP_CHANGED_EVENT: &str = "flint://spark-pip-changed";
pub const REMOTE_CONNECT_STATUS_EVENT: &str = "remote-connect://status-changed";
pub const DISPATCH_JOB_UPDATED_EVENT: &str = "dispatch://job-updated";
pub const VOICE_PREPARATION_PROGRESS_EVENT: &str = "flint://voice-preparation-progress";

const VOICE_MAX_TERMS: usize = 300;
const VOICE_MAX_TERM_LEN: usize = 64;
const VOICE_MAX_ALIASES: usize = 10;
const VOICE_MAX_AUDIO_SECONDS: f64 = 300.0;
const VOICE_MAX_AUDIO_BYTES: usize = 12 * 1024 * 1024;
const DISPATCH_TRANSCRIPT_MAX_BYTES: usize = 16 * 1024 * 1024;
const SLIPWING_VALID_MODES: [&str; 4] = ["background", "watch", "record", "direct"];
const SLIPWING_MIN_NODE_MAJOR: u32 = 22;
const MAX_CANCELLED_TRANSFERS: usize = 256;
const MAX_SESSION_SUBSCRIPTIONS: usize = 256;
const MAX_VOICE_PREPARATIONS: usize = 64;
const MAX_SPARK_REVIEWS: usize = 64;
const MAX_SPARK_AI_CANCELLED: usize = 512;
const MAX_SPARK_AGENT_SESSIONS: usize = 256;
const MAX_SPARK_AGENT_RUNS: usize = 256;
const MAX_PEER_PENDING_INVOKES: usize = 256;
const PEER_PENDING_INVOKE_TTL_SECS: u64 = 120;

const VOICE_STOP_WORDS: &[&str] = &[
    "src", "dist", "build", "target", "node_modules", "tests", "test", "docs", "scripts",
    "assets", "public", "static", "components", "utils", "types", "index", "main", "mod",
    "lib", "readme", "license", "package", "cargo", "tsconfig", "vite", "config", "common",
    "shared", "styles", "images", "icons", "fonts", "locales", "default", "internal",
];

// ============================================================================
// Shared Helpers
// ============================================================================

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn now_rfc3339() -> String {
    Utc::now().to_rfc3339()
}

fn to_json_value(value: impl Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|err| format!("Failed to serialize response: {err}"))
}

fn parse_request<T: for<'de> Deserialize<'de>>(params: &Value) -> Result<T, String> {
    let req = unwrap_request(params);
    serde_json::from_value(req.clone()).map_err(|err| format!("Invalid request parameters: {err}"))
}

fn extract_str<'a>(req: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for key in keys {
        if let Some(val) = req.get(*key).and_then(Value::as_str) {
            return Some(val);
        }
    }
    None
}

fn require_str(req: &Value, keys: &[&str], label: &str) -> Result<String, String> {
    extract_str(req, keys)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .ok_or_else(|| format!("Missing '{label}' parameter"))
}

fn sanitize_path_component(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.') {
                ch
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        "item".to_string()
    } else {
        cleaned
    }
}

fn validate_spark_id(id: &str) -> bool {
    let trimmed = id.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 128
        && !trimmed.starts_with('.')
        && trimmed != "."
        && trimmed != ".."
        && trimmed
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
}

fn slugify_spark_id(name: &str) -> String {
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in name.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
        if slug.len() >= 32 {
            break;
        }
    }
    let trimmed = slug.trim_matches('-');
    let short_uuid = Uuid::new_v4().simple().to_string();
    let suffix = &short_uuid[..8];
    if trimmed.is_empty() {
        format!("spark-{suffix}")
    } else {
        format!("{trimmed}-{suffix}")
    }
}

fn user_home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

fn host_machine_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Flint Desktop".to_string())
}

fn default_true() -> bool {
    true
}

fn shell_quote_posix(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = if chunk.len() > 1 {
            u32::from(chunk[1])
        } else {
            0
        };
        let b2 = if chunk.len() > 2 {
            u32::from(chunk[2])
        } else {
            0
        };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn base64_decoded_len(encoded: &str) -> Result<usize, String> {
    let trimmed: String = encoded.chars().filter(|c| !c.is_whitespace()).collect();
    if trimmed.is_empty() {
        return Ok(0);
    }
    let padding = trimmed.chars().rev().take_while(|&c| c == '=').count();
    if padding > 2 {
        return Err("Invalid base64 padding".to_string());
    }
    Ok((trimmed.len() / 4).saturating_mul(3).saturating_sub(padding))
}

fn allocate_local_port(requested: Option<u16>, expose_on_lan: bool) -> Result<(String, u16, Option<u16>), String> {
    let bind_host = if expose_on_lan { "0.0.0.0" } else { "127.0.0.1" };
    if let Some(port) = requested.filter(|&p| p > 0) {
        if let Ok(listener) = TcpListener::bind((bind_host, port)) {
            let bound = listener
                .local_addr()
                .map(|a| a.port())
                .unwrap_or(port);
            drop(listener);
            return Ok((bind_host.to_string(), bound, None));
        }
        // Requested port unavailable: fall back to an ephemeral port and record the move.
        let listener = TcpListener::bind((bind_host, 0))
            .map_err(|err| format!("Failed to bind fallback local port on {bind_host}: {err}"))?;
        let bound = listener
            .local_addr()
            .map_err(|err| format!("Failed to read bound port: {err}"))?
            .port();
        drop(listener);
        return Ok((bind_host.to_string(), bound, Some(port)));
    }
    let listener = TcpListener::bind((bind_host, 0))
        .map_err(|err| format!("Failed to allocate ephemeral local port on {bind_host}: {err}"))?;
    let bound = listener
        .local_addr()
        .map_err(|err| format!("Failed to read bound port: {err}"))?
        .port();
    drop(listener);
    Ok((bind_host.to_string(), bound, None))
}

fn detect_lan_ip() -> String {
    if let Ok(socket) = UdpSocket::bind("0.0.0.0:0") {
        if socket.connect("8.8.8.8:80").is_ok() {
            if let Ok(addr) = socket.local_addr() {
                let ip = addr.ip();
                if !ip.is_loopback() && !ip.is_unspecified() {
                    return ip.to_string();
                }
            }
        }
    }
    "127.0.0.1".to_string()
}

fn load_json_or_default<T: for<'de> Deserialize<'de> + Default>(path: &Path) -> T {
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<T>(&raw).ok())
        .unwrap_or_default()
}

fn save_json_struct<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let val = serde_json::to_value(value)
        .map_err(|err| format!("Failed to serialize {}: {err}", path.display()))?;
    atomic_write_json(path, &val)
}

fn resolve_safe_relative_path(base: &Path, rel: &str) -> Result<PathBuf, String> {
    let candidate = Path::new(rel);
    if candidate.is_absolute() {
        return Err(format!("Absolute path is not allowed: '{rel}'"));
    }
    let mut out = base.to_path_buf();
    for comp in candidate.components() {
        match comp {
            Component::Normal(part) => out.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!("Path traversal is not allowed: '{rel}'"));
            }
        }
    }
    Ok(out)
}

// ============================================================================
// Section 1 DTOs: SSH & Remote FS
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SshConnectionOptions {
    connect_timeout_secs: u64,
    auth_timeout_secs: u64,
    auth_attempts: u32,
    connect_attempts: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ContainerWorkspaceConfig {
    name: String,
    access: String,
    local: bool,
    docker_path: String,
    shell: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    user: Option<String>,
    interactive: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WslWorkspaceConfig {
    distribution: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    user: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
enum SshAuthMethod {
    Password {
        #[serde(default)]
        password: String,
    },
    PrivateKey {
        #[serde(rename = "keyPath")]
        key_path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        passphrase: Option<String>,
        #[serde(rename = "certificatePath", default, skip_serializing_if = "Option::is_none")]
        certificate_path: Option<String>,
    },
    Agent {
        #[serde(rename = "keyFingerprint", default, skip_serializing_if = "Option::is_none")]
        key_fingerprint: Option<String>,
        #[serde(rename = "fallbackKeyPath", default, skip_serializing_if = "Option::is_none")]
        fallback_key_path: Option<String>,
    },
    KeyboardInteractive {
        #[serde(default)]
        responses: Vec<String>,
    },
    None,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
enum SavedAuthType {
    Password,
    PrivateKey {
        #[serde(rename = "keyPath")]
        key_path: String,
        #[serde(rename = "certificatePath", default, skip_serializing_if = "Option::is_none")]
        certificate_path: Option<String>,
    },
    Agent {
        #[serde(rename = "keyFingerprint", default, skip_serializing_if = "Option::is_none")]
        key_fingerprint: Option<String>,
        #[serde(rename = "fallbackKeyPath", default, skip_serializing_if = "Option::is_none")]
        fallback_key_path: Option<String>,
    },
    KeyboardInteractive,
    None,
}

impl From<&SshAuthMethod> for SavedAuthType {
    fn from(auth: &SshAuthMethod) -> Self {
        match auth {
            SshAuthMethod::Password { .. } => Self::Password,
            SshAuthMethod::PrivateKey {
                key_path,
                certificate_path,
                ..
            } => Self::PrivateKey {
                key_path: key_path.clone(),
                certificate_path: certificate_path.clone(),
            },
            SshAuthMethod::Agent {
                key_fingerprint,
                fallback_key_path,
            } => Self::Agent {
                key_fingerprint: key_fingerprint.clone(),
                fallback_key_path: fallback_key_path.clone(),
            },
            SshAuthMethod::KeyboardInteractive { .. } => Self::KeyboardInteractive,
            SshAuthMethod::None => Self::None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SshConnectionConfig {
    #[serde(default)]
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    host: String,
    #[serde(default = "default_ssh_port")]
    port: u16,
    #[serde(default)]
    username: String,
    #[serde(default = "default_ssh_auth")]
    auth: SshAuthMethod,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    default_workspace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    proxy_jump: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    proxy_command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    container: Option<ContainerWorkspaceConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    wsl: Option<WslWorkspaceConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    options: Option<SshConnectionOptions>,
}

fn default_ssh_port() -> u16 {
    22
}

fn default_ssh_auth() -> SshAuthMethod {
    SshAuthMethod::None
}

impl SshConnectionConfig {
    fn uses_local_process(&self) -> bool {
        self.wsl.is_some()
            || self
                .container
                .as_ref()
                .is_some_and(|c| c.local && c.access != "sshd")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedConnection {
    id: String,
    name: String,
    host: String,
    port: u16,
    username: String,
    auth_type: SavedAuthType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    default_workspace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_connected: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    proxy_jump: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    proxy_command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    container: Option<ContainerWorkspaceConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    wsl: Option<WslWorkspaceConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    options: Option<SshConnectionOptions>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct PersistedSshConnections {
    connections: Vec<SavedConnection>,
    stored_password_ids: HashSet<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServerInfo {
    os_type: String,
    hostname: String,
    home_dir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SshConnectionResult {
    success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    connection_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    server_info: Option<ServerInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionTestStage {
    id: String,
    label: String,
    success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionTestReport {
    success: bool,
    stages: Vec<ConnectionTestStage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    server_info: Option<ServerInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    resolved_container_access: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DockerContainerInfo {
    id: String,
    name: String,
    image: String,
    status: String,
    state: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WslDistributions {
    supported: bool,
    distributions: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SshConfigEntry {
    host: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    hostname: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    user: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    identity_file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    certificate_file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    agent: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    proxy_jump: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SshConfigLookupResult {
    found: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    config: Option<SshConfigEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteFileEntry {
    name: String,
    path: String,
    is_dir: bool,
    is_file: bool,
    is_symlink: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    modified: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteTreeNode {
    name: String,
    path: String,
    is_dir: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    children: Option<Vec<RemoteTreeNode>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteWorkspace {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    workspace_id: Option<String>,
    connection_id: String,
    connection_name: String,
    remote_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ssh_host: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct PersistedRemoteWorkspaces {
    active: Option<RemoteWorkspace>,
    entries: Vec<RemoteWorkspace>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PortForwardRequest {
    connection_id: String,
    remote_port: u16,
    #[serde(default)]
    remote_host: Option<String>,
    #[serde(default)]
    local_port: Option<u16>,
    #[serde(default)]
    expose_on_lan: bool,
    #[serde(default)]
    label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PortForward {
    id: String,
    connection_id: String,
    direction: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<String>,
    local_host: String,
    local_port: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    requested_local_port: Option<u16>,
    remote_host: String,
    remote_port: u16,
    active_connections: u32,
    total_connections: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteListeningPort {
    port: u16,
    bind_address: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    process: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pid: Option<u32>,
}

#[derive(Debug, Clone)]
enum ActiveSshTransport {
    /// Local loopback / local-filesystem-backed session (for local workspaces or tests).
    Local,
    /// OpenSSH CLI transport using `ssh`.
    OpenSsh {
        host: String,
        port: u16,
        username: String,
        identity_file: Option<String>,
        proxy_jump: Option<String>,
    },
    /// Local Docker container via `docker exec`.
    LocalDocker {
        docker_path: String,
        container_name: String,
        user: Option<String>,
    },
    /// Local WSL distribution via `wsl.exe`.
    Wsl {
        distribution: String,
        user: Option<String>,
    },
}

#[derive(Debug, Clone)]
struct ActiveSshConnection {
    config: SshConnectionConfig,
    server_info: ServerInfo,
    transport: ActiveSshTransport,
}

// ============================================================================
// ~/.ssh/config Parser
// ============================================================================

fn ssh_pattern_matches(pattern: &str, host: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let s: Vec<char> = host.chars().collect();
    let mut dp = vec![vec![false; s.len() + 1]; p.len() + 1];
    dp[0][0] = true;
    for i in 1..=p.len() {
        if p[i - 1] == '*' {
            dp[i][0] = dp[i - 1][0];
        }
    }
    for i in 1..=p.len() {
        for j in 1..=s.len() {
            dp[i][j] = match p[i - 1] {
                '*' => dp[i - 1][j] || dp[i][j - 1],
                '?' => dp[i - 1][j - 1],
                ch => ch.eq_ignore_ascii_case(&s[j - 1]) && dp[i - 1][j - 1],
            };
        }
    }
    dp[p.len()][s.len()]
}

fn expand_tilde_path(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"');
    if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        if let Some(home) = user_home_dir() {
            return home.join(rest).to_string_lossy().into_owned();
        }
    }
    trimmed.to_string()
}

#[derive(Debug, Clone)]
struct SshConfigBlock {
    patterns: Vec<String>,
    hostname: Option<String>,
    port: Option<u16>,
    user: Option<String>,
    identity_file: Option<String>,
    certificate_file: Option<String>,
    agent: Option<bool>,
    proxy_jump: Option<String>,
}

fn parse_ssh_config_content(content: &str) -> Vec<SshConfigBlock> {
    let mut blocks: Vec<SshConfigBlock> = Vec::new();
    let mut current: Option<SshConfigBlock> = None;

    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        // Strip inline comments not inside quotes.
        let line = match line.find(" #") {
            Some(idx) => line[..idx].trim(),
            None => line,
        };
        let (key, value) = if let Some((k, v)) = line.split_once('=') {
            (k.trim(), v.trim())
        } else {
            let mut parts = line.splitn(2, char::is_whitespace);
            let k = parts.next().unwrap_or("").trim();
            let v = parts.next().unwrap_or("").trim();
            (k, v)
        };
        if key.is_empty() || value.is_empty() {
            continue;
        }

        match key.to_ascii_lowercase().as_str() {
            "host" => {
                if let Some(block) = current.take() {
                    blocks.push(block);
                }
                let patterns: Vec<String> = value
                    .split_whitespace()
                    .map(|p| p.trim_matches('"').to_string())
                    .filter(|p| !p.is_empty())
                    .collect();
                current = Some(SshConfigBlock {
                    patterns,
                    hostname: None,
                    port: None,
                    user: None,
                    identity_file: None,
                    certificate_file: None,
                    agent: None,
                    proxy_jump: None,
                });
            }
            "match" => {
                // End current Host block on Match directives.
                if let Some(block) = current.take() {
                    blocks.push(block);
                }
            }
            "hostname" => {
                if let Some(block) = current.as_mut() {
                    if block.hostname.is_none() {
                        block.hostname = Some(value.trim_matches('"').to_string());
                    }
                }
            }
            "port" => {
                if let Some(block) = current.as_mut() {
                    if block.port.is_none() {
                        block.port = value.trim_matches('"').parse::<u16>().ok();
                    }
                }
            }
            "user" => {
                if let Some(block) = current.as_mut() {
                    if block.user.is_none() {
                        block.user = Some(value.trim_matches('"').to_string());
                    }
                }
            }
            "identityfile" => {
                if let Some(block) = current.as_mut() {
                    if block.identity_file.is_none() {
                        block.identity_file = Some(expand_tilde_path(value));
                    }
                }
            }
            "certificatefile" => {
                if let Some(block) = current.as_mut() {
                    if block.certificate_file.is_none() {
                        block.certificate_file = Some(expand_tilde_path(value));
                    }
                }
            }
            "forwardagent" | "addkeystoagent" => {
                if let Some(block) = current.as_mut() {
                    if block.agent.is_none() {
                        let lower = value.trim_matches('"').to_ascii_lowercase();
                        block.agent = Some(matches!(lower.as_str(), "yes" | "true" | "1"));
                    }
                }
            }
            "proxyjump" => {
                if let Some(block) = current.as_mut() {
                    if block.proxy_jump.is_none() {
                        block.proxy_jump = Some(value.trim_matches('"').to_string());
                    }
                }
            }
            _ => {}
        }
    }

    if let Some(block) = current {
        blocks.push(block);
    }
    blocks
}

fn default_ssh_config_path() -> Option<PathBuf> {
    if let Ok(custom) = std::env::var("FLINT_SSH_CONFIG_PATH") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    user_home_dir().map(|home| home.join(".ssh").join("config"))
}

fn list_ssh_config_hosts_from_str(content: &str) -> Vec<SshConfigEntry> {
    let blocks = parse_ssh_config_content(content);
    let mut seen = HashSet::new();
    let mut entries = Vec::new();
    for block in &blocks {
        for pattern in &block.patterns {
            if pattern.starts_with('!') || pattern.contains('*') || pattern.contains('?') {
                continue;
            }
            if !seen.insert(pattern.clone()) {
                continue;
            }
            let resolved = resolve_ssh_config_from_blocks(&blocks, pattern);
            if let Some(entry) = resolved {
                entries.push(entry);
            }
        }
    }
    entries
}

fn resolve_ssh_config_from_blocks(blocks: &[SshConfigBlock], host: &str) -> Option<SshConfigEntry> {
    let mut matched_any = false;
    let mut entry = SshConfigEntry {
        host: host.to_string(),
        hostname: None,
        port: None,
        user: None,
        identity_file: None,
        certificate_file: None,
        agent: None,
        proxy_jump: None,
    };

    for block in blocks {
        let mut positive = false;
        let mut negated = false;
        for pattern in &block.patterns {
            if let Some(neg) = pattern.strip_prefix('!') {
                if ssh_pattern_matches(neg, host) {
                    negated = true;
                }
            } else if ssh_pattern_matches(pattern, host) {
                positive = true;
            }
        }
        if positive && !negated {
            matched_any = true;
            if entry.hostname.is_none() {
                entry.hostname = block.hostname.clone();
            }
            if entry.port.is_none() {
                entry.port = block.port;
            }
            if entry.user.is_none() {
                entry.user = block.user.clone();
            }
            if entry.identity_file.is_none() {
                entry.identity_file = block.identity_file.clone();
            }
            if entry.certificate_file.is_none() {
                entry.certificate_file = block.certificate_file.clone();
            }
            if entry.agent.is_none() {
                entry.agent = block.agent;
            }
            if entry.proxy_jump.is_none() {
                entry.proxy_jump = block.proxy_jump.clone();
            }
        }
    }

    if matched_any {
        Some(entry)
    } else {
        None
    }
}

fn read_ssh_config_content(override_path: Option<&Path>) -> Option<String> {
    let path = override_path
        .map(Path::to_path_buf)
        .or_else(default_ssh_config_path)?;
    fs::read_to_string(path).ok()
}

// ============================================================================
// Section 2 DTOs: Remote Connect & Account Devices (snake_case wire format)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
struct DeviceInfo {
    device_id: String,
    device_name: String,
    mac_address: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_alias: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_os: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_os_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_client_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    client_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_client_protocol: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    client_protocol: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    compatible: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ConnectionMethodInfo {
    id: String,
    name: String,
    available: bool,
    description: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum RemotePairingState {
    Idle,
    WaitingForScan,
    Handshaking,
    Verifying,
    Connected,
    Disconnected,
    Failed { reason: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum RemoteConnectionMethod {
    OpenbitfunServer,
    BotFeishu,
    BotTelegram,
    BotWeixin,
    Lan { ip: Option<String> },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ConnectionResult {
    method: RemoteConnectionMethod,
    qr_data: Option<String>,
    qr_svg: Option<String>,
    qr_url: Option<String>,
    bot_pairing_code: Option<String>,
    bot_link: Option<String>,
    pairing_state: RemotePairingState,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RemoteClientInfo {
    id: String,
    name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RemoteRouteStatus {
    method: String,
    relay_connected: bool,
    relay_url: Option<String>,
    clients: Vec<RemoteClientInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RemoteConnectStatus {
    remote_control_allowed: bool,
    connections: Vec<RemoteRouteStatus>,
    relay_connected: bool,
    relay_url: Option<String>,
    active_method: Option<RemoteConnectionMethod>,
    clients: Vec<RemoteClientInfo>,
    bot_connected: Option<String>,
    bot_verbose_mode: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct LanNetworkInterface {
    interface_name: String,
    ip: String,
    gateway_ip: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct LanNetworkInfo {
    local_ip: String,
    gateway_ip: Option<String>,
    available_ips: Vec<LanNetworkInterface>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct OnlineDeviceInfo {
    device_id: String,
    device_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_alias: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_os: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_os_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_client_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    client_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_client_protocol: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    client_protocol: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    compatible: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct AccountDeviceInfo {
    device_id: String,
    device_name: String,
    online: bool,
    last_seen_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_alias: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_os: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_os_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_client_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    client_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_client_protocol: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    client_protocol: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    compatible: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedRemoteConnectState {
    #[serde(default = "default_true")]
    remote_control_allowed: bool,
    #[serde(default)]
    lan_connected: bool,
    #[serde(default)]
    lan_url: Option<String>,
    #[serde(default)]
    server_connected: bool,
    #[serde(default)]
    server_url: Option<String>,
    #[serde(default)]
    active_method: Option<RemoteConnectionMethod>,
    #[serde(default)]
    bot_connected: Option<String>,
    #[serde(default)]
    bot_verbose_mode: bool,
}

impl Default for PersistedRemoteConnectState {
    fn default() -> Self {
        Self {
            remote_control_allowed: true,
            lan_connected: false,
            lan_url: None,
            server_connected: false,
            server_url: None,
            active_method: None,
            bot_connected: None,
            bot_verbose_mode: false,
        }
    }
}

#[derive(Debug, Clone)]
struct SessionSubscriptionRecord {
    target_device_id: String,
    session_id: String,
}

// ============================================================================
// Section 3 DTOs: Dispatch
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum DispatchTargetRequest {
    Local,
    Ssh {
        #[serde(rename = "connectionId")]
        connection_id: String,
        #[serde(rename = "workspacePath")]
        workspace_path: String,
    },
    Device {
        #[serde(rename = "deviceId")]
        device_id: String,
        #[serde(rename = "workspacePath")]
        workspace_path: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum DispatchTarget {
    Local,
    Ssh {
        #[serde(rename = "connectionId")]
        connection_id: String,
        #[serde(rename = "workspacePath")]
        workspace_path: String,
        #[serde(rename = "displayName")]
        display_name: String,
    },
    Device {
        #[serde(rename = "deviceId")]
        device_id: String,
        #[serde(rename = "workspacePath")]
        workspace_path: String,
        #[serde(rename = "displayName")]
        display_name: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OutboundDispatchRecord {
    job_id: String,
    target: DispatchTarget,
    session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_workspace_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    baseline_worktree_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    baseline_worktree_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    baseline_project_workspace_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    base_commit: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    remote_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    synced_head_commit: Option<String>,
    workspace_path: String,
    prompt_preview: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    agent_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    approval_policy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reasoning_preset: Option<String>,
    last_cursor: usize,
    last_state: String,
    created_at: String,
    updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DispatchSubmitRequest {
    target: DispatchTargetRequest,
    #[serde(default)]
    base_ref: Option<String>,
    #[serde(default)]
    include_uncommitted: bool,
    job_id: String,
    session_id: String,
    agent_type: String,
    prompt: String,
    approval_policy: String,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    reasoning_preset: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    source_workspace_path: Option<String>,
    #[serde(default)]
    source_workspace_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct DispatchJobEventLog {
    events: Vec<Value>,
    pending_permissions: Vec<Value>,
    last_error: Option<String>,
}

// ============================================================================
// Section 4 DTOs: Voice Input & Vocabulary
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VoicePreparationState {
    phase: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    step: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    resource: Option<String>,
    completed_bytes: u64,
    total_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VoiceLocalModelStatus {
    id: String,
    name: String,
    engine: String,
    languages: Vec<String>,
    ram_hint: String,
    description: String,
    recommended: bool,
    download_bytes: u64,
    preparation: VoicePreparationState,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VoiceCatalogResponse {
    supported: bool,
    platform_id: Option<String>,
    runtime_ready: bool,
    models: Vec<VoiceLocalModelStatus>,
    max_audio_seconds: f64,
    max_audio_bytes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VoiceVocabularyEntry {
    term: String,
    #[serde(default)]
    aliases: Vec<String>,
    #[serde(default = "default_vocab_source")]
    source: String,
    #[serde(default)]
    added_at: String,
}

fn default_vocab_source() -> String {
    "manual".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VoiceVocabularySnapshot {
    terms: Vec<VoiceVocabularyEntry>,
    max_terms: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VoiceVocabAddResponse {
    vocabulary: VoiceVocabularySnapshot,
    added: usize,
    merged: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedVoiceVocab {
    version: u32,
    terms: Vec<VoiceVocabularyEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VoiceCorrectionChange {
    from: String,
    to: String,
    in_vocabulary: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VoiceCorrectResponse {
    text: String,
    changes: Vec<VoiceCorrectionChange>,
    model_name: String,
    elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VoiceCloudTestResponse {
    success: bool,
    elapsed_ms: u64,
    message: String,
}

struct VoiceModelCatalogSpec {
    id: &'static str,
    name: &'static str,
    engine: &'static str,
    languages: &'static [&'static str],
    ram_hint: &'static str,
    description: &'static str,
    recommended: bool,
    download_bytes: u64,
}

const VOICE_CATALOG_MODELS: &[VoiceModelCatalogSpec] = &[
    VoiceModelCatalogSpec {
        id: "sensevoice-small-int8",
        name: "SenseVoice Small (INT8)",
        engine: "sense-voice",
        languages: &["auto", "zh", "en", "ja", "ko", "yue"],
        ram_hint: "~350 MB",
        description: "Fast CTC multilingual model (ZH/EN/JA/KO/YUE), ideal default for dictation.",
        recommended: true,
        download_bytes: 239_549_735,
    },
    VoiceModelCatalogSpec {
        id: "funasr-nano-int8",
        name: "Fun-ASR-Nano (INT8)",
        engine: "fun-asr-nano",
        languages: &["auto"],
        ram_hint: "~2.2 GB",
        description: "LLM-backed ASR with strong mixed Chinese/English technical term accuracy.",
        recommended: false,
        download_bytes: 1_009_604_761,
    },
    VoiceModelCatalogSpec {
        id: "qwen3-asr-0.6b-int8",
        name: "Qwen3-ASR 0.6B (INT8)",
        engine: "qwen3-asr",
        languages: &["auto"],
        ram_hint: "~2.7 GB",
        description: "High-accuracy multilingual LLM ASR with strong punctuation and long-form stability.",
        recommended: false,
        download_bytes: 987_015_347,
    },
];

fn current_voice_platform_id() -> Option<&'static str> {
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        Some("win-x64")
    }
    #[cfg(target_os = "macos")]
    {
        Some("osx-universal2")
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        Some("linux-x64")
    }
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    {
        Some("linux-aarch64")
    }
    #[cfg(not(any(
        all(target_os = "windows", target_arch = "x86_64"),
        target_os = "macos",
        all(target_os = "linux", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "aarch64")
    )))]
    {
        None
    }
}

fn normalize_vocab_term(raw: &str) -> Option<String> {
    if raw.contains('\n') || raw.contains('\r') {
        return None;
    }
    let cleaned = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let len = cleaned.chars().count();
    if (1..=VOICE_MAX_TERM_LEN).contains(&len) {
        Some(cleaned)
    } else {
        None
    }
}

fn normalize_vocab_aliases(raw: &[String], term_key: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    seen.insert(term_key.to_string());
    let mut out = Vec::new();
    for item in raw {
        if let Some(clean) = normalize_vocab_term(item) {
            let key = clean.to_ascii_lowercase();
            if seen.insert(key) {
                out.push(clean);
                if out.len() >= VOICE_MAX_ALIASES {
                    break;
                }
            }
        }
    }
    out
}

fn is_camel_case_ident(s: &str) -> bool {
    s.chars().any(|c| c.is_ascii_uppercase()) && s.chars().any(|c| c.is_ascii_lowercase())
}

fn scan_workspace_vocab_terms(workspace_path: &Path, limit: usize) -> Vec<String> {
    if !workspace_path.is_dir() {
        return Vec::new();
    }
    let stop: HashSet<&str> = VOICE_STOP_WORDS.iter().copied().collect();
    let mut counts: HashMap<String, (String, usize)> = HashMap::new();

    let mut bump = |candidate: &str, weight: usize| {
        let trimmed = candidate.trim();
        if trimmed.len() < 3 || trimmed.len() > 40 {
            return;
        }
        if !trimmed.chars().any(|c| c.is_ascii_alphabetic()) {
            return;
        }
        if !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return;
        }
        let lower = trimmed.to_ascii_lowercase();
        if stop.contains(lower.as_str()) {
            return;
        }
        counts
            .entry(lower)
            .and_modify(|(_, c)| *c += weight)
            .or_insert_with(|| (trimmed.to_string(), weight));
    };

    if let Some(root_name) = workspace_path.file_name().and_then(|n| n.to_str()) {
        bump(root_name, 5);
    }

    if let Ok(pkg_raw) = fs::read_to_string(workspace_path.join("package.json")) {
        if let Ok(val) = serde_json::from_str::<Value>(&pkg_raw) {
            if let Some(name) = val.get("name").and_then(Value::as_str) {
                let bare = name
                    .trim_start_matches('@')
                    .split('/')
                    .next_back()
                    .unwrap_or(name);
                bump(bare, 6);
            }
        }
    }

    if let Ok(cargo_raw) = fs::read_to_string(workspace_path.join("Cargo.toml")) {
        for line in cargo_raw.lines().take(80) {
            let trimmed = line.trim();
            if let Some(rest) = trimmed.strip_prefix("name = ") {
                let name = rest.trim().trim_matches('"');
                bump(name, 6);
            }
        }
    }

    let mut stack = vec![(workspace_path.to_path_buf(), 0usize)];
    let mut visited = 0usize;
    while let Some((dir, depth)) = stack.pop() {
        if depth > 4 || visited >= 600 {
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            visited += 1;
            if visited >= 600 {
                break;
            }
            let path = entry.path();
            let Some(name) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            if name.starts_with('.') {
                continue;
            }
            let lower = name.to_ascii_lowercase();
            if path.is_dir() {
                if matches!(
                    lower.as_str(),
                    "node_modules" | "target" | "dist" | "build" | ".git" | "vendor" | "__pycache__"
                ) {
                    continue;
                }
                if name.contains('-') || name.contains('_') || is_camel_case_ident(&name) {
                    bump(&name, 2);
                }
                stack.push((path, depth + 1));
            } else if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
                if is_camel_case_ident(stem) && stem.len() >= 5 {
                    bump(stem, 1);
                }
            }
        }
    }

    let mut ranked: Vec<(String, usize)> = counts.into_values().collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    ranked
        .into_iter()
        .take(limit)
        .map(|(term, _)| term)
        .collect()
}

fn replace_case_insensitive(haystack: &str, needle: &str, replacement: &str) -> (String, bool) {
    if needle.is_empty() {
        return (haystack.to_string(), false);
    }
    let hay_lower = haystack.to_ascii_lowercase();
    let needle_lower = needle.to_ascii_lowercase();
    if !hay_lower.contains(&needle_lower) {
        return (haystack.to_string(), false);
    }
    let mut result = String::with_capacity(haystack.len());
    let mut cursor = 0usize;
    let mut changed = false;
    while let Some(pos) = hay_lower[cursor..].find(&needle_lower) {
        let abs = cursor + pos;
        let end = abs + needle.len();
        if end <= haystack.len() && haystack.is_char_boundary(abs) && haystack.is_char_boundary(end)
        {
            result.push_str(&haystack[cursor..abs]);
            result.push_str(replacement);
            cursor = end;
            changed = true;
        } else {
            break;
        }
    }
    result.push_str(&haystack[cursor..]);
    (result, changed)
}

// ============================================================================
// Section 5 DTOs: Sparks 2.0 Runtime, DB, Snapshots, Bundles, Bus, Agent, PiP
// ============================================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct SparkSource {
    #[serde(default)]
    html: String,
    #[serde(default)]
    css: String,
    #[serde(default, alias = "uiJs")]
    ui_js: String,
    #[serde(default, alias = "esmDependencies")]
    esm_dependencies: Vec<Value>,
    #[serde(default, alias = "workerJs")]
    worker_js: String,
    #[serde(default, alias = "npmDependencies")]
    npm_dependencies: Vec<Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct SparkRuntimeState {
    source_revision: String,
    content_hash: String,
    deps_revision: String,
    deps_dirty: bool,
    worker_restart_required: bool,
    ui_recompile_required: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SparkRecord {
    id: String,
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default = "default_spark_icon")]
    icon: String,
    #[serde(default = "default_spark_category")]
    category: String,
    #[serde(default)]
    tags: Vec<String>,
    version: u32,
    created_at: i64,
    updated_at: i64,
    #[serde(default)]
    permissions: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    chrome: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    runtime: Option<SparkRuntimeState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    runtime_profile: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    i18n: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    spark_surfaces: Option<Value>,
    #[serde(default)]
    source: SparkSource,
    #[serde(default)]
    compiled_html: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ai_context: Option<Value>,
}

fn default_spark_icon() -> String {
    "sparkles".to_string()
}

fn default_spark_category() -> String {
    "utility".to_string()
}

impl SparkRecord {
    fn to_meta_value(&self) -> Value {
        let mut obj = Map::new();
        obj.insert("id".to_string(), json!(self.id));
        obj.insert("name".to_string(), json!(self.name));
        obj.insert("description".to_string(), json!(self.description));
        obj.insert("icon".to_string(), json!(self.icon));
        obj.insert("category".to_string(), json!(self.category));
        obj.insert("tags".to_string(), json!(self.tags));
        obj.insert("version".to_string(), json!(self.version));
        obj.insert("created_at".to_string(), json!(self.created_at));
        obj.insert("updated_at".to_string(), json!(self.updated_at));
        obj.insert("permissions".to_string(), self.permissions.clone());
        if let Some(chrome) = &self.chrome {
            obj.insert("chrome".to_string(), chrome.clone());
        }
        if let Some(rt) = &self.runtime {
            if let Ok(v) = serde_json::to_value(rt) {
                obj.insert("runtime".to_string(), v);
            }
        }
        if let Some(prof) = &self.runtime_profile {
            obj.insert("runtime_profile".to_string(), json!(prof));
        }
        if let Some(i18n) = &self.i18n {
            obj.insert("i18n".to_string(), i18n.clone());
        }
        if let Some(dn) = &self.display_name {
            obj.insert("display_name".to_string(), json!(dn));
        }
        if let Some(surfaces) = &self.spark_surfaces {
            obj.insert("spark_surfaces".to_string(), surfaces.clone());
        }
        Value::Object(obj)
    }
}

fn compile_spark_html(source: &SparkSource) -> String {
    let mut out = String::new();
    out.push_str("<!DOCTYPE html><html><head><meta charset=\"utf-8\">");
    if !source.css.is_empty() {
        out.push_str("<style>");
        out.push_str(&source.css);
        out.push_str("</style>");
    }
    out.push_str("</head><body>");
    out.push_str(&source.html);
    if !source.ui_js.is_empty() {
        out.push_str("<script type=\"module\">");
        out.push_str(&source.ui_js);
        out.push_str("</script>");
    }
    out.push_str("</body></html>");
    out
}

fn compute_spark_content_hash(source: &SparkSource) -> String {
    let serialized = serde_json::to_vec(source).unwrap_or_default();
    sha256_hex(&serialized)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkDraftRecord {
    app_id: String,
    draft_id: String,
    source_version: u32,
    status: String,
    created_at: i64,
    updated_at: i64,
    draft_root: String,
    app: SparkRecord,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
enum SparkPermission {
    #[serde(rename = "fs")]
    Fs,
    #[serde(rename = "shell")]
    Shell,
    #[serde(rename = "net")]
    Net,
    #[serde(rename = "flint.items")]
    FlintItems,
    #[serde(rename = "flint.workspace")]
    FlintWorkspace,
    #[serde(rename = "db")]
    Db,
    #[serde(rename = "schedule")]
    Schedule,
}

impl SparkPermission {
    fn description(self) -> &'static str {
        match self {
            Self::Fs => "Read or write local files allowed by the Spark.",
            Self::Shell => "Execute shell commands.",
            Self::Net => "Make outbound network requests.",
            Self::FlintItems => "Read or update durable Flint Items.",
            Self::FlintWorkspace => "Access active Flint workspace metadata and events.",
            Self::Db => "Use the Spark's local persistent database.",
            Self::Schedule => "Schedule background runs or timers.",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
enum FlintBusCapability {
    #[serde(rename = "items.read")]
    ItemsRead,
    #[serde(rename = "items.write")]
    ItemsWrite,
    #[serde(rename = "workspace.read")]
    WorkspaceRead,
    #[serde(rename = "workspace.subscribe")]
    WorkspaceSubscribe,
    #[serde(rename = "schedule.run")]
    ScheduleRun,
}

impl FlintBusCapability {
    fn required_permission(self) -> SparkPermission {
        match self {
            Self::ItemsRead | Self::ItemsWrite => SparkPermission::FlintItems,
            Self::WorkspaceRead | Self::WorkspaceSubscribe => SparkPermission::FlintWorkspace,
            Self::ScheduleRun => SparkPermission::Schedule,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum SparkSqlValue {
    Null,
    Integer { value: i64 },
    Real { value: f64 },
    Text { value: String },
    Blob { value: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkQueryResult {
    columns: Vec<String>,
    rows: Vec<Vec<SparkSqlValue>>,
    truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkManifest {
    format_version: u32,
    kind: String,
    id: String,
    name: String,
    version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    icon: Option<String>,
    entry: String,
    #[serde(default)]
    permissions: Vec<SparkPermission>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    metadata: BTreeMap<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_revision: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkSnapshotSummary {
    version_id: String,
    spark_id: String,
    revision: u32,
    reason: String,
    content_hash: String,
    created_at_ms: i64,
    file_count: usize,
    total_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkSnapshotFile {
    path: String,
    sha256: String,
    bytes: u64,
    mode: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkSnapshotVersion {
    version_id: String,
    spark_id: String,
    revision: u32,
    reason: String,
    content_hash: String,
    created_at_ms: i64,
    files: Vec<SparkSnapshotFile>,
    omitted: Vec<String>,
    total_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkRollbackResult {
    spark_id: String,
    target_version_id: String,
    safety_version_id: String,
    restored_files: Vec<String>,
    removed_files: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkImportFile {
    path: String,
    bytes: u64,
    mode: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkPermissionReview {
    permission: SparkPermission,
    description: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkImportReview {
    archive_path: String,
    archive_sha256: String,
    manifest: SparkManifest,
    files: Vec<SparkImportFile>,
    total_bytes: u64,
    permissions: Vec<SparkPermissionReview>,
    warnings: Vec<String>,
    requires_permission_approval: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkBundleExportResult {
    archive_path: String,
    archive_sha256: String,
    manifest: SparkManifest,
    file_count: usize,
    total_bytes: u64,
    stripped_paths: Vec<String>,
    warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkImportResult {
    spark_id: String,
    install_path: String,
    archive_sha256: String,
    files: Vec<String>,
    permissions: Vec<SparkPermission>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkBundleArchiveFile {
    path: String,
    content_base64: String,
    bytes: u64,
    mode: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkBundleArchive {
    format_version: u32,
    manifest: SparkManifest,
    files: Vec<SparkBundleArchiveFile>,
}

#[derive(Debug, Clone)]
struct ReviewedSparkBundle {
    review: SparkImportReview,
    archive: SparkBundleArchive,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct SparkDbTable {
    columns: Vec<String>,
    rows: Vec<Vec<SparkSqlValue>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct PersistedSparkDb {
    tables: BTreeMap<String, SparkDbTable>,
}

#[derive(Debug, Clone)]
struct SparkAgentRunRecord {
    app_id: String,
    session_id: String,
    turn_id: String,
    action_run_id: String,
    status: String,
    text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SparkPipState {
    app_id: String,
    title: String,
    url: String,
    corner: String,
    width: Option<u32>,
    height: Option<u32>,
    visible: bool,
}

// ============================================================================
// Section 6 DTOs: Desktop Cards
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopCardRecord {
    id: String,
    title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    subtitle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    accent: Option<String>,
    template: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    data: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    data_source: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    link: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    size: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    position: Option<Value>,
    visible: bool,
    always_on_top: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    desktop_pinned: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    desktop_pin_failure: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    desktop_pinning_supported: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    origin: Option<Value>,
    created_at_ms: i64,
    updated_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_data: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedDesktopCards {
    #[serde(default = "default_true")]
    enabled: bool,
    #[serde(default)]
    cards: Vec<DesktopCardRecord>,
}

impl Default for PersistedDesktopCards {
    fn default() -> Self {
        Self {
            enabled: true,
            cards: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopCardList {
    enabled: bool,
    cards: Vec<DesktopCardRecord>,
    desktop_pinning_supported: bool,
}

// ============================================================================
// Section 7 DTOs: Computer Use / Slipwing / Fingerprint Browser / Peer Host
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SlipwingStatusPayload {
    supported: bool,
    engine: String,
    bundled: bool,
    bundle_version: Option<String>,
    node_available: bool,
    node_supported: bool,
    node_version: Option<String>,
    running: bool,
    status: String,
    tool_count: usize,
    default_mode: String,
    share_with_acp: bool,
    data_dir: String,
    error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ComputerUseStatusResponse {
    computer_use_enabled: bool,
    accessibility_granted: bool,
    screen_capture_granted: bool,
    platform_note: Option<String>,
    slipwing: Option<SlipwingStatusPayload>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FingerprintProfile {
    id: String,
    name: String,
    #[serde(default)]
    description: String,
    seed: u32,
    #[serde(default)]
    platform: Option<String>,
    #[serde(default)]
    platform_version: Option<String>,
    #[serde(default = "default_fp_brand")]
    brand: String,
    #[serde(default)]
    brand_version: Option<String>,
    #[serde(default)]
    hardware_concurrency: Option<u32>,
    #[serde(default)]
    timezone: Option<String>,
    #[serde(default)]
    lang: Option<String>,
    #[serde(default)]
    accept_lang: Option<String>,
    #[serde(default)]
    proxy_server: Option<String>,
    #[serde(default)]
    disable_spoofing: Vec<String>,
    created_at: String,
    updated_at: String,
}

fn default_fp_brand() -> String {
    "Chrome".to_string()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FingerprintProfileUpsert {
    #[serde(default)]
    id: Option<String>,
    name: String,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    seed: Option<u32>,
    #[serde(default)]
    platform: Option<String>,
    #[serde(default)]
    platform_version: Option<String>,
    #[serde(default)]
    brand: Option<String>,
    #[serde(default)]
    brand_version: Option<String>,
    #[serde(default)]
    hardware_concurrency: Option<u32>,
    #[serde(default)]
    timezone: Option<String>,
    #[serde(default)]
    lang: Option<String>,
    #[serde(default)]
    accept_lang: Option<String>,
    #[serde(default)]
    proxy_server: Option<String>,
    #[serde(default)]
    disable_spoofing: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunningBrowserInstance {
    profile_id: String,
    profile_name: String,
    pid: u32,
    mode: String,
    headed: bool,
    cdp_port: Option<u16>,
    cdp_url: Option<String>,
    ws_endpoint: Option<String>,
    user_data_dir: String,
    started_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PreviewTargetInfo {
    profile_id: String,
    cdp_port: u16,
    cdp_url: String,
    target_id: String,
    page_ws_url: String,
    url: String,
    title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FingerprintBrowserStatus {
    enabled: bool,
    use_with_slipwing: bool,
    installed: bool,
    kernel_source: Option<String>,
    kernel_version: Option<String>,
    executable_path: Option<String>,
    custom_executable_path: Option<String>,
    download_mirror_prefix: Option<String>,
    runtime_dir: String,
    profiles_dir: String,
    default_profile_id: String,
    slipwing_injected: bool,
    installing: bool,
    profiles: Vec<FingerprintProfile>,
    running_instances: Vec<RunningBrowserInstance>,
    error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedFingerprintBrowserState {
    #[serde(default)]
    enabled: bool,
    #[serde(default = "default_true")]
    use_with_slipwing: bool,
    #[serde(default)]
    installed: bool,
    #[serde(default)]
    kernel_source: Option<String>,
    #[serde(default)]
    kernel_version: Option<String>,
    #[serde(default)]
    executable_path: Option<String>,
    #[serde(default)]
    custom_executable_path: Option<String>,
    #[serde(default)]
    download_mirror_prefix: Option<String>,
    #[serde(default = "default_fp_profile_id")]
    default_profile_id: String,
    #[serde(default)]
    profiles: Vec<FingerprintProfile>,
}

fn default_fp_profile_id() -> String {
    "default".to_string()
}

impl Default for PersistedFingerprintBrowserState {
    fn default() -> Self {
        let now = now_rfc3339();
        Self {
            enabled: false,
            use_with_slipwing: true,
            installed: false,
            kernel_source: None,
            kernel_version: None,
            executable_path: None,
            custom_executable_path: None,
            download_mirror_prefix: None,
            default_profile_id: "default".to_string(),
            profiles: vec![FingerprintProfile {
                id: "default".to_string(),
                name: "Default Profile".to_string(),
                description: "Default isolated fingerprint profile".to_string(),
                seed: 100_001,
                platform: Some(std::env::consts::OS.to_string()),
                platform_version: None,
                brand: "Chrome".to_string(),
                brand_version: None,
                hardware_concurrency: Some(8),
                timezone: None,
                lang: None,
                accept_lang: None,
                proxy_server: None,
                disable_spoofing: Vec::new(),
                created_at: now.clone(),
                updated_at: now,
            }],
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeerHostInvokeResult {
    ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    value: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

// ============================================================================
// Pure-Rust Base64 Decoder & Lightweight Spark SQL Engine
// ============================================================================

fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf = [0u8; 4];
    let mut count = 0usize;
    let mut pad = 0usize;

    for byte in input.bytes() {
        if byte.is_ascii_whitespace() {
            continue;
        }
        let val = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => {
                pad += 1;
                0
            }
            other => return Err(format!("Invalid base64 byte: 0x{other:02x}")),
        };
        buf[count] = val;
        count += 1;
        if count == 4 {
            let n = (u32::from(buf[0]) << 18)
                | (u32::from(buf[1]) << 12)
                | (u32::from(buf[2]) << 6)
                | u32::from(buf[3]);
            out.push(((n >> 16) & 0xFF) as u8);
            if pad < 2 {
                out.push(((n >> 8) & 0xFF) as u8);
            }
            if pad < 1 {
                out.push((n & 0xFF) as u8);
            }
            count = 0;
            pad = 0;
        }
    }
    if count != 0 {
        return Err("Invalid base64 input length".to_string());
    }
    Ok(out)
}

fn split_sql_csv(raw: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut cur = String::new();
    let mut in_single = false;
    let mut depth = 0usize;
    let chars: Vec<char> = raw.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '\'' {
            if in_single && i + 1 < chars.len() && chars[i + 1] == '\'' {
                cur.push('\'');
                cur.push('\'');
                i += 2;
                continue;
            }
            in_single = !in_single;
            cur.push(ch);
        } else if !in_single {
            match ch {
                '(' => {
                    depth += 1;
                    cur.push(ch);
                }
                ')' => {
                    depth = depth.saturating_sub(1);
                    cur.push(ch);
                }
                ',' if depth == 0 => {
                    parts.push(cur.trim().to_string());
                    cur.clear();
                }
                _ => cur.push(ch),
            }
        } else {
            cur.push(ch);
        }
        i += 1;
    }
    if !cur.trim().is_empty() {
        parts.push(cur.trim().to_string());
    }
    parts
}

fn parse_sql_literal(
    token: &str,
    params: &[SparkSqlValue],
    param_idx: &mut usize,
) -> Result<SparkSqlValue, String> {
    let trimmed = token.trim();
    if trimmed == "?" {
        let val = params
            .get(*param_idx)
            .cloned()
            .ok_or_else(|| format!("Missing SQL parameter at index {}", *param_idx))?;
        *param_idx += 1;
        return Ok(val);
    }
    if trimmed.eq_ignore_ascii_case("null") {
        return Ok(SparkSqlValue::Null);
    }
    if trimmed.starts_with('\'') && trimmed.ends_with('\'') && trimmed.len() >= 2 {
        let inner = &trimmed[1..trimmed.len() - 1];
        return Ok(SparkSqlValue::Text {
            value: inner.replace("''", "'"),
        });
    }
    if let Ok(int_val) = trimmed.parse::<i64>() {
        return Ok(SparkSqlValue::Integer { value: int_val });
    }
    if let Ok(float_val) = trimmed.parse::<f64>() {
        return Ok(SparkSqlValue::Real { value: float_val });
    }
    Ok(SparkSqlValue::Text {
        value: trimmed.trim_matches('"').to_string(),
    })
}

fn clean_sql_ident(raw: &str) -> String {
    raw.trim()
        .trim_matches('"')
        .trim_matches('`')
        .trim_matches('[')
        .trim_matches(']')
        .to_string()
}

fn parse_where_eq(
    where_clause: &str,
    params: &[SparkSqlValue],
    param_idx: &mut usize,
) -> Result<Option<(String, SparkSqlValue)>, String> {
    let trimmed = where_clause.trim().trim_end_matches(';').trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let Some((lhs, rhs)) = trimmed.split_once('=') else {
        return Err(format!("Unsupported WHERE clause: '{trimmed}'"));
    };
    let col = clean_sql_ident(lhs);
    let val = parse_sql_literal(rhs, params, param_idx)?;
    Ok(Some((col, val)))
}

fn spark_db_execute_sql(
    db: &mut PersistedSparkDb,
    sql: &str,
    params: &[SparkSqlValue],
) -> Result<usize, String> {
    let stmt = sql.trim().trim_end_matches(';').trim();
    if stmt.is_empty() {
        return Ok(0);
    }
    let upper = stmt.to_ascii_uppercase();
    let mut param_idx = 0usize;

    if upper.starts_with("CREATE TABLE") {
        let rest = stmt["CREATE TABLE".len()..].trim();
        let rest = if rest.to_ascii_uppercase().starts_with("IF NOT EXISTS") {
            rest["IF NOT EXISTS".len()..].trim()
        } else {
            rest
        };
        let open = rest
            .find('(')
            .ok_or_else(|| "CREATE TABLE missing column list".to_string())?;
        let close = rest
            .rfind(')')
            .ok_or_else(|| "CREATE TABLE missing closing parenthesis".to_string())?;
        let table_name = clean_sql_ident(&rest[..open]);
        let col_defs = split_sql_csv(&rest[open + 1..close]);
        let columns: Vec<String> = col_defs
            .into_iter()
            .filter_map(|def| {
                let first = def.split_whitespace().next()?;
                let upper_first = first.to_ascii_uppercase();
                if matches!(
                    upper_first.as_str(),
                    "PRIMARY" | "FOREIGN" | "UNIQUE" | "CHECK" | "CONSTRAINT"
                ) {
                    None
                } else {
                    Some(clean_sql_ident(first))
                }
            })
            .collect();
        db.tables
            .entry(table_name)
            .or_insert_with(|| SparkDbTable {
                columns,
                rows: Vec::new(),
            });
        return Ok(0);
    }

    if upper.starts_with("DROP TABLE") {
        let rest = stmt["DROP TABLE".len()..].trim();
        let rest = if rest.to_ascii_uppercase().starts_with("IF EXISTS") {
            rest["IF EXISTS".len()..].trim()
        } else {
            rest
        };
        let table_name = clean_sql_ident(rest);
        db.tables.remove(&table_name);
        return Ok(0);
    }

    if upper.starts_with("INSERT") {
        let into_pos = upper
            .find("INTO")
            .ok_or_else(|| "INSERT statement missing INTO".to_string())?;
        let after_into = stmt[into_pos + 4..].trim();
        let values_pos = after_into
            .to_ascii_uppercase()
            .find("VALUES")
            .ok_or_else(|| "INSERT statement missing VALUES".to_string())?;
        let target_part = after_into[..values_pos].trim();
        let values_part = after_into[values_pos + 6..].trim();

        let (table_name, explicit_cols) = if let Some(open) = target_part.find('(') {
            let close = target_part
                .rfind(')')
                .ok_or_else(|| "INSERT column list missing closing ')'".to_string())?;
            let cols: Vec<String> = split_sql_csv(&target_part[open + 1..close])
                .into_iter()
                .map(|c| clean_sql_ident(&c))
                .collect();
            (clean_sql_ident(&target_part[..open]), Some(cols))
        } else {
            (clean_sql_ident(target_part), None)
        };

        let table = db
            .tables
            .get_mut(&table_name)
            .ok_or_else(|| format!("no such table: {table_name}"))?;

        let open_v = values_part
            .find('(')
            .ok_or_else(|| "INSERT VALUES missing '('".to_string())?;
        let close_v = values_part
            .rfind(')')
            .ok_or_else(|| "INSERT VALUES missing ')'".to_string())?;
        let raw_vals = split_sql_csv(&values_part[open_v + 1..close_v]);
        let mut parsed_vals = Vec::with_capacity(raw_vals.len());
        for token in raw_vals {
            parsed_vals.push(parse_sql_literal(&token, params, &mut param_idx)?);
        }

        let mut row = vec![SparkSqlValue::Null; table.columns.len()];
        if let Some(cols) = explicit_cols {
            for (col_name, val) in cols.into_iter().zip(parsed_vals.into_iter()) {
                if let Some(pos) = table
                    .columns
                    .iter()
                    .position(|c| c.eq_ignore_ascii_case(&col_name))
                {
                    row[pos] = val;
                }
            }
        } else {
            for (idx, val) in parsed_vals.into_iter().enumerate() {
                if idx < row.len() {
                    row[idx] = val;
                }
            }
        }
        table.rows.push(row);
        return Ok(1);
    }

    if upper.starts_with("UPDATE") {
        let after_update = stmt["UPDATE".len()..].trim();
        let set_pos = after_update
            .to_ascii_uppercase()
            .find(" SET ")
            .ok_or_else(|| "UPDATE missing SET clause".to_string())?;
        let table_name = clean_sql_ident(&after_update[..set_pos]);
        let rest = after_update[set_pos + 5..].trim();
        let (set_part, where_part) = if let Some(w_pos) = rest.to_ascii_uppercase().find(" WHERE ")
        {
            (&rest[..w_pos], Some(&rest[w_pos + 7..]))
        } else {
            (rest, None)
        };

        let mut assignments = Vec::new();
        for item in split_sql_csv(set_part) {
            let (col, val_expr) = item
                .split_once('=')
                .ok_or_else(|| format!("Invalid UPDATE assignment: '{item}'"))?;
            let val = parse_sql_literal(val_expr, params, &mut param_idx)?;
            assignments.push((clean_sql_ident(col), val));
        }

        let filter = match where_part {
            Some(w) => parse_where_eq(w, params, &mut param_idx)?,
            None => None,
        };

        let table = db
            .tables
            .get_mut(&table_name)
            .ok_or_else(|| format!("no such table: {table_name}"))?;
        let filter_col_idx = match &filter {
            Some((col, _)) => Some(
                table
                    .columns
                    .iter()
                    .position(|c| c.eq_ignore_ascii_case(col))
                    .ok_or_else(|| format!("no such column: {col}"))?,
            ),
            None => None,
        };

        let mut updated = 0usize;
        for row in &mut table.rows {
            let matches = match (filter_col_idx, &filter) {
                (Some(idx), Some((_, expected))) => row.get(idx) == Some(expected),
                _ => true,
            };
            if matches {
                for (col, val) in &assignments {
                    if let Some(pos) = table
                        .columns
                        .iter()
                        .position(|c| c.eq_ignore_ascii_case(col))
                    {
                        row[pos] = val.clone();
                    }
                }
                updated += 1;
            }
        }
        return Ok(updated);
    }

    if upper.starts_with("DELETE") {
        let from_pos = upper
            .find("FROM")
            .ok_or_else(|| "DELETE missing FROM clause".to_string())?;
        let rest = stmt[from_pos + 4..].trim();
        let (table_raw, where_part) = if let Some(w_pos) = rest.to_ascii_uppercase().find(" WHERE ")
        {
            (&rest[..w_pos], Some(&rest[w_pos + 7..]))
        } else {
            (rest, None)
        };
        let table_name = clean_sql_ident(table_raw);
        let filter = match where_part {
            Some(w) => parse_where_eq(w, params, &mut param_idx)?,
            None => None,
        };
        let table = db
            .tables
            .get_mut(&table_name)
            .ok_or_else(|| format!("no such table: {table_name}"))?;
        let before = table.rows.len();
        if let Some((col, expected)) = filter {
            let idx = table
                .columns
                .iter()
                .position(|c| c.eq_ignore_ascii_case(&col))
                .ok_or_else(|| format!("no such column: {col}"))?;
            table.rows.retain(|row| row.get(idx) != Some(&expected));
        } else {
            table.rows.clear();
        }
        return Ok(before.saturating_sub(table.rows.len()));
    }

    Err(format!("Unsupported Spark SQL execute statement: '{stmt}'"))
}

fn spark_db_query_sql(
    db: &PersistedSparkDb,
    sql: &str,
    params: &[SparkSqlValue],
) -> Result<SparkQueryResult, String> {
    let stmt = sql.trim().trim_end_matches(';').trim();
    let upper = stmt.to_ascii_uppercase();
    if !upper.starts_with("SELECT") {
        return Err("Only SELECT statements are permitted in flint_spark_db_query".to_string());
    }
    let from_pos = upper
        .find(" FROM ")
        .ok_or_else(|| "SELECT statement missing FROM clause".to_string())?;
    let cols_part = stmt["SELECT".len()..from_pos].trim();
    let after_from = stmt[from_pos + 6..].trim();

    let (table_and_where, limit) =
        if let Some(l_pos) = after_from.to_ascii_uppercase().find(" LIMIT ") {
            let lim = after_from[l_pos + 7..]
                .trim()
                .parse::<usize>()
                .map_err(|_| "Invalid LIMIT value".to_string())?;
            (&after_from[..l_pos], Some(lim))
        } else {
            (after_from, None)
        };

    let (table_raw, where_part) =
        if let Some(w_pos) = table_and_where.to_ascii_uppercase().find(" WHERE ") {
            (&table_and_where[..w_pos], Some(&table_and_where[w_pos + 7..]))
        } else {
            (table_and_where, None)
        };

    let table_name = clean_sql_ident(table_raw);
    let table = db
        .tables
        .get(&table_name)
        .ok_or_else(|| format!("no such table: {table_name}"))?;

    let mut param_idx = 0usize;
    let filter = match where_part {
        Some(w) => parse_where_eq(w, params, &mut param_idx)?,
        None => None,
    };

    let filter_idx = match &filter {
        Some((col, _)) => Some(
            table
                .columns
                .iter()
                .position(|c| c.eq_ignore_ascii_case(col))
                .ok_or_else(|| format!("no such column: {col}"))?,
        ),
        None => None,
    };

    let (out_cols, col_indices): (Vec<String>, Vec<usize>) = if cols_part == "*" {
        let idxs = (0..table.columns.len()).collect();
        (table.columns.clone(), idxs)
    } else {
        let mut names = Vec::new();
        let mut idxs = Vec::new();
        for c in split_sql_csv(cols_part) {
            let name = clean_sql_ident(&c);
            let idx = table
                .columns
                .iter()
                .position(|tc| tc.eq_ignore_ascii_case(&name))
                .ok_or_else(|| format!("no such column: {name}"))?;
            names.push(table.columns[idx].clone());
            idxs.push(idx);
        }
        (names, idxs)
    };

    let max_rows = limit.unwrap_or(500).min(1000);
    let mut rows = Vec::new();
    let mut truncated = false;

    for row in &table.rows {
        let matches = match (filter_idx, &filter) {
            (Some(idx), Some((_, expected))) => row.get(idx) == Some(expected),
            _ => true,
        };
        if !matches {
            continue;
        }
        if rows.len() >= max_rows {
            truncated = true;
            break;
        }
        let projected: Vec<SparkSqlValue> = col_indices
            .iter()
            .map(|&idx| row.get(idx).cloned().unwrap_or(SparkSqlValue::Null))
            .collect();
        rows.push(projected);
    }

    Ok(SparkQueryResult {
        columns: out_cols,
        rows,
        truncated,
    })
}

// ============================================================================
// Runtime Probing Helpers (Node.js, Docker, WSL, Slipwing)
// ============================================================================

async fn probe_node_version() -> Option<(String, u32, String)> {
    let output = Command::new("node").arg("-v").output().await.ok()?;
    if !output.status.success() {
        return None;
    }
    let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let major = version
        .trim_start_matches('v')
        .split('.')
        .next()?
        .parse::<u32>()
        .ok()?;
    Some((version, major, "node".to_string()))
}

#[cfg(target_os = "windows")]
fn decode_wsl_output(bytes: &[u8]) -> String {
    // Windows `wsl.exe -l -q` outputs UTF-16LE with NUL bytes between ASCII chars.
    let has_nul = bytes.contains(&0);
    if has_nul && bytes.len() >= 2 {
        let start = if bytes.starts_with(&[0xFF, 0xFE]) { 2 } else { 0 };
        let u16s: Vec<u16> = bytes[start..]
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        String::from_utf16_lossy(&u16s)
    } else {
        String::from_utf8_lossy(bytes)
            .trim_start_matches('\u{feff}')
            .to_string()
    }
}

async fn discover_wsl_distributions() -> WslDistributions {
    #[cfg(not(target_os = "windows"))]
    {
        WslDistributions {
            supported: false,
            distributions: Vec::new(),
        }
    }
    #[cfg(target_os = "windows")]
    {
        match Command::new("wsl.exe").args(["-l", "-q"]).output().await {
            Ok(out) if out.status.success() => {
                let text = decode_wsl_output(&out.stdout);
                let distributions: Vec<String> = text
                    .lines()
                    .map(|l| l.trim().trim_matches('\0').to_string())
                    .filter(|l| !l.is_empty())
                    .collect();
                WslDistributions {
                    supported: true,
                    distributions,
                }
            }
            _ => WslDistributions {
                supported: true,
                distributions: Vec::new(),
            },
        }
    }
}

fn parse_docker_ps_output(stdout: &str) -> Vec<DockerContainerInfo> {
    stdout
        .lines()
        .filter_map(|line| {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                return None;
            }
            let cols: Vec<&str> = trimmed.split('\t').collect();
            if cols.len() < 5 {
                return None;
            }
            Some(DockerContainerInfo {
                id: cols[0].trim().to_string(),
                name: cols[1].trim().to_string(),
                image: cols[2].trim().to_string(),
                status: cols[3].trim().to_string(),
                state: cols[4].trim().to_string(),
            })
        })
        .collect()
}

fn build_ssh_base_args(
    host: &str,
    port: u16,
    username: &str,
    identity_file: Option<&str>,
    proxy_jump: Option<&str>,
) -> Vec<String> {
    let mut args = vec![
        "-o".to_string(),
        "BatchMode=yes".to_string(),
        "-o".to_string(),
        "ConnectTimeout=5".to_string(),
        "-o".to_string(),
        "StrictHostKeyChecking=accept-new".to_string(),
        "-p".to_string(),
        port.to_string(),
    ];
    if let Some(key) = identity_file.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("-i".to_string());
        args.push(key.to_string());
    }
    if let Some(jump) = proxy_jump.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("-J".to_string());
        args.push(jump.to_string());
    }
    let destination = if username.trim().is_empty() {
        host.trim().to_string()
    } else {
        format!("{}@{}", username.trim(), host.trim())
    };
    args.push(destination);
    args
}

async fn run_active_ssh_command(
    transport: &ActiveSshTransport,
    command: &str,
) -> Result<(String, String, i32), String> {
    match transport {
        ActiveSshTransport::Local => {
            #[cfg(target_os = "windows")]
            let output = Command::new("cmd")
                .args(["/C", command])
                .output()
                .await
                .map_err(|err| format!("Failed to execute local command: {err}"))?;
            #[cfg(not(target_os = "windows"))]
            let output = Command::new("sh")
                .args(["-c", command])
                .output()
                .await
                .map_err(|err| format!("Failed to execute local command: {err}"))?;
            Ok((
                String::from_utf8_lossy(&output.stdout).into_owned(),
                String::from_utf8_lossy(&output.stderr).into_owned(),
                output.status.code().unwrap_or(-1),
            ))
        }
        ActiveSshTransport::OpenSsh {
            host,
            port,
            username,
            identity_file,
            proxy_jump,
        } => {
            let mut args = build_ssh_base_args(
                host,
                *port,
                username,
                identity_file.as_deref(),
                proxy_jump.as_deref(),
            );
            args.push(command.to_string());
            let output = Command::new("ssh")
                .args(&args)
                .output()
                .await
                .map_err(|err| format!("Failed to launch ssh client: {err}"))?;
            Ok((
                String::from_utf8_lossy(&output.stdout).into_owned(),
                String::from_utf8_lossy(&output.stderr).into_owned(),
                output.status.code().unwrap_or(-1),
            ))
        }
        ActiveSshTransport::LocalDocker {
            docker_path,
            container_name,
            user,
        } => {
            let bin = if docker_path.trim().is_empty() {
                "docker"
            } else {
                docker_path.trim()
            };
            let mut cmd = Command::new(bin);
            cmd.arg("exec");
            if let Some(u) = user.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                cmd.args(["-u", u]);
            }
            cmd.args([container_name.as_str(), "sh", "-c", command]);
            let output = cmd
                .output()
                .await
                .map_err(|err| format!("Failed to run docker exec: {err}"))?;
            Ok((
                String::from_utf8_lossy(&output.stdout).into_owned(),
                String::from_utf8_lossy(&output.stderr).into_owned(),
                output.status.code().unwrap_or(-1),
            ))
        }
        ActiveSshTransport::Wsl { distribution, user } => {
            let mut cmd = Command::new("wsl.exe");
            cmd.args(["-d", distribution.as_str()]);
            if let Some(u) = user.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                cmd.args(["-u", u]);
            }
            cmd.args(["--", "sh", "-c", command]);
            let output = cmd
                .output()
                .await
                .map_err(|err| format!("Failed to run wsl.exe: {err}"))?;
            Ok((
                String::from_utf8_lossy(&output.stdout).into_owned(),
                String::from_utf8_lossy(&output.stderr).into_owned(),
                output.status.code().unwrap_or(-1),
            ))
        }
    }
}

fn read_local_tree(path: &Path, remaining_depth: usize) -> Result<RemoteTreeNode, String> {
    let meta = fs::metadata(path)
        .map_err(|err| format!("Failed to inspect '{}': {err}", path.display()))?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::to_string)
        .unwrap_or_else(|| path.to_string_lossy().into_owned());
    let is_dir = meta.is_dir();
    let children = if is_dir && remaining_depth > 0 {
        let mut items = Vec::new();
        if let Ok(entries) = fs::read_dir(path) {
            for entry in entries.flatten() {
                if let Ok(node) = read_local_tree(&entry.path(), remaining_depth - 1) {
                    items.push(node);
                }
            }
        }
        items.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.cmp(&b.name)));
        Some(items)
    } else if is_dir {
        Some(Vec::new())
    } else {
        None
    };

    Ok(RemoteTreeNode {
        name,
        path: path.to_string_lossy().into_owned(),
        is_dir,
        children,
    })
}

fn copy_dir_all(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst)
        .map_err(|err| format!("Failed to create directory '{}': {err}", dst.display()))?;
    for entry in fs::read_dir(src)
        .map_err(|err| format!("Failed to read directory '{}': {err}", src.display()))?
    {
        let entry = entry.map_err(|err| format!("Failed to read dir entry: {err}"))?;
        let target = dst.join(entry.file_name());
        if entry.path().is_dir() {
            copy_dir_all(&entry.path(), &target)?;
        } else {
            fs::copy(entry.path(), &target).map_err(|err| {
                format!(
                    "Failed to copy '{}' to '{}': {err}",
                    entry.path().display(),
                    target.display()
                )
            })?;
        }
    }
    Ok(())
}

// ============================================================================
// RemoteSparkVoiceStore
// ============================================================================

/// Thread-safe, zero-Tauri backing store for Remote SSH, Remote Connect / Account
/// Devices, Outbound Dispatch, Voice Input, Sparks 2.0 Runtime, Desktop Cards,
/// Computer Use / Slipwing, Fingerprint Browser, and Peer Host commands.
pub struct RemoteSparkVoiceStore {
    base_dir: PathBuf,
    sparks_dir: PathBuf,
    slipwing_dir: PathBuf,
    fp_dir: PathBuf,
    device_identity_file: PathBuf,
    config_store: Arc<ConfigStore>,
    ssh_config_override: Option<PathBuf>,

    // SSH & Remote FS state
    ssh_saved: Mutex<PersistedSshConnections>,
    ssh_active: Mutex<HashMap<String, ActiveSshConnection>>,
    ssh_forwards: Mutex<HashMap<String, PortForward>>,
    remote_workspaces: Mutex<PersistedRemoteWorkspaces>,
    cancelled_transfers: Mutex<BoundedLruSet<String>>,

    // Remote Connect & Account Devices state
    remote_connect: Mutex<PersistedRemoteConnectState>,
    session_subscriptions: Mutex<BoundedLruMap<String, SessionSubscriptionRecord>>,

    // Dispatch state
    dispatch_jobs: Mutex<Vec<OutboundDispatchRecord>>,
    dispatch_io_lock: Mutex<()>,

    // Voice Input state
    voice_preparations: Mutex<BoundedLruMap<String, VoicePreparationState>>,

    // Spark Runtime state
    spark_lock: Mutex<()>,
    spark_reviews: Mutex<BoundedLruMap<String, ReviewedSparkBundle>>,
    spark_ai_cancelled: Mutex<BoundedLruSet<String>>,
    spark_agent_sessions: Mutex<BoundedLruMap<String, (String, String)>>,
    spark_agent_runs: Mutex<BoundedLruMap<String, SparkAgentRunRecord>>,
    spark_pip: Mutex<Option<SparkPipState>>,

    // Desktop Cards state
    desktop_cards: Mutex<PersistedDesktopCards>,

    // Fingerprint Browser state
    fp_state: Mutex<PersistedFingerprintBrowserState>,
    fp_running: Mutex<HashMap<String, (RunningBrowserInstance, Option<tokio::process::Child>)>>,
    fp_preview_targets: Mutex<HashMap<(String, String), PreviewTargetInfo>>,

    // Peer Host state
    peer_bridge_ready: AtomicBool,
    peer_controller_active: AtomicBool,
    peer_controllers: Mutex<HashSet<String>>,
    peer_pending_invokes:
        Mutex<BoundedLruMap<String, (Instant, oneshot::Sender<PeerHostInvokeResult>)>>,

    // Live Spark Runtime (AI streaming + Bun/Node Worker Pool) & Cross-Device Relay Bridge
    events: std::sync::RwLock<Option<DaemonEventBus>>,
    spark_runtime: Arc<DaemonSparkRuntimeBridge>,
    relay_bridge: Arc<DaemonRelayBridge>,
}

impl Drop for RemoteSparkVoiceStore {
    fn drop(&mut self) {
        if let Ok(mut running) = self.fp_running.try_lock() {
            for (_, (_, child_opt)) in running.drain() {
                if let Some(mut child) = child_opt {
                    let _ = child.start_kill();
                    let _ = child.try_wait();
                }
            }
        }
    }
}

impl RemoteSparkVoiceStore {
    /// Creates a store rooted at `base_dir`, sharing `config_store` with the daemon.
    pub fn new(base_dir: PathBuf, config_store: Arc<ConfigStore>) -> Self {
        let sparks_dir = base_dir.join("sparks");
        let slipwing_dir = base_dir.join("slipwing");
        let fp_dir = base_dir.join("fingerprint_browser");
        let device_identity_file = base_dir.join("device_identity.json");
        Self::new_with_paths(
            base_dir,
            sparks_dir,
            slipwing_dir,
            fp_dir,
            device_identity_file,
            config_store,
            false,
        )
    }

    /// Creates a store aligned with Tauri Flint's canonical [`crate::config::FlintStorageRoots`].
    pub fn with_roots(
        roots: crate::config::FlintStorageRoots,
        config_store: Arc<ConfigStore>,
    ) -> Self {
        let sparks_dir = roots.sparks_dir();
        let slipwing_dir = roots.user_data_dir.join("slipwing");
        let fp_dir = roots.user_data_dir.join("fingerprint-browser");
        let device_identity_file = roots.product_home_dir.join("device_identity.json");
        Self::new_with_paths(
            roots.user_root,
            sparks_dir,
            slipwing_dir,
            fp_dir,
            device_identity_file,
            config_store,
            cfg!(not(test)),
        )
    }

    fn new_with_paths(
        base_dir: PathBuf,
        sparks_dir: PathBuf,
        slipwing_dir: PathBuf,
        fp_dir: PathBuf,
        device_identity_file: PathBuf,
        config_store: Arc<ConfigStore>,
        relay_auto_restore: bool,
    ) -> Self {
        let ssh_saved: PersistedSshConnections =
            load_json_or_default(&base_dir.join("ssh_connections.json"));
        let remote_workspaces: PersistedRemoteWorkspaces =
            load_json_or_default(&base_dir.join("remote_workspaces.json"));
        let remote_connect: PersistedRemoteConnectState =
            load_json_or_default(&base_dir.join("remote_connect_state.json"));
        let dispatch_jobs: Vec<OutboundDispatchRecord> =
            load_json_or_default(&base_dir.join("dispatch_jobs.json"));
        let desktop_cards: PersistedDesktopCards =
            load_json_or_default(&base_dir.join("desktop_cards.json"));
        let mut fp_state: PersistedFingerprintBrowserState =
            load_json_or_default(&fp_dir.join("state.json"));
        if fp_state.profiles.is_empty() {
            fp_state = PersistedFingerprintBrowserState::default();
        }
        let spark_runtime = Arc::new(DaemonSparkRuntimeBridge::new(
            sparks_dir.clone(),
            Arc::clone(&config_store),
        ));
        let relay_bridge = Arc::new(DaemonRelayBridge::new(
            Arc::clone(&config_store),
            relay_auto_restore,
        ));

        Self {
            base_dir,
            sparks_dir,
            slipwing_dir,
            fp_dir,
            device_identity_file,
            config_store,
            ssh_config_override: None,
            ssh_saved: Mutex::new(ssh_saved),
            ssh_active: Mutex::new(HashMap::new()),
            ssh_forwards: Mutex::new(HashMap::new()),
            remote_workspaces: Mutex::new(remote_workspaces),
            cancelled_transfers: Mutex::new(BoundedLruSet::new(MAX_CANCELLED_TRANSFERS)),
            remote_connect: Mutex::new(remote_connect),
            session_subscriptions: Mutex::new(BoundedLruMap::new(MAX_SESSION_SUBSCRIPTIONS)),
            dispatch_jobs: Mutex::new(dispatch_jobs),
            dispatch_io_lock: Mutex::new(()),
            voice_preparations: Mutex::new(BoundedLruMap::new(MAX_VOICE_PREPARATIONS)),
            spark_lock: Mutex::new(()),
            spark_reviews: Mutex::new(BoundedLruMap::new(MAX_SPARK_REVIEWS)),
            spark_ai_cancelled: Mutex::new(BoundedLruSet::new(MAX_SPARK_AI_CANCELLED)),
            spark_agent_sessions: Mutex::new(BoundedLruMap::new(MAX_SPARK_AGENT_SESSIONS)),
            spark_agent_runs: Mutex::new(BoundedLruMap::new(MAX_SPARK_AGENT_RUNS)),
            spark_pip: Mutex::new(None),
            desktop_cards: Mutex::new(desktop_cards),
            fp_state: Mutex::new(fp_state),
            fp_running: Mutex::new(HashMap::new()),
            fp_preview_targets: Mutex::new(HashMap::new()),
            peer_bridge_ready: AtomicBool::new(false),
            peer_controller_active: AtomicBool::new(false),
            peer_controllers: Mutex::new(HashSet::new()),
            peer_pending_invokes: Mutex::new(BoundedLruMap::new(MAX_PEER_PENDING_INVOKES)),
            events: std::sync::RwLock::new(None),
            spark_runtime,
            relay_bridge,
        }
    }

    /// Creates a store resolved from `FLINT_DATA_DIR` / OS defaults.
    pub fn from_env(config_store: Arc<ConfigStore>) -> Self {
        Self::with_roots(crate::config::FlintStorageRoots::from_env(), config_store)
    }

    /// Attaches the live [`DaemonEventBus`] and starts background Relay and
    /// Spark runtime hooks. Intended for `DaemonRouter::on_startup` in `lib.rs`.
    pub fn start_with_events(&self, events: DaemonEventBus) {
        {
            let mut guard = self.events.write().unwrap_or_else(|p| p.into_inner());
            *guard = Some(events.clone());
        }
        self.spark_runtime.attach_event_bus(events.clone());
        self.relay_bridge.start_with_events(events);
    }

    /// Cleanly terminates Relay connections/subscriptions, Spark AI streams,
    /// Spark JS Worker child processes, and running fingerprint browsers.
    /// Intended for `DaemonRouter::on_shutdown` in `lib.rs`.
    pub async fn shutdown(&self) {
        self.relay_bridge.shutdown().await;
        let events = self
            .events
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
            .unwrap_or_else(|| DaemonEventBus::new(16));
        self.spark_runtime.shutdown_all(&events).await;
        let mut running = self.fp_running.lock().await;
        for (_, (_, child_opt)) in running.drain() {
            if let Some(mut child) = child_opt {
                let _ = child.start_kill();
                let _ = child.try_wait();
            }
        }
    }

    /// Accessor for the live Spark AI streaming & Node/Bun worker pool bridge.
    pub fn spark_runtime_bridge(&self) -> &Arc<DaemonSparkRuntimeBridge> {
        &self.spark_runtime
    }

    /// Accessor for the live cross-device Relay bridge.
    pub fn relay_bridge(&self) -> &Arc<DaemonRelayBridge> {
        &self.relay_bridge
    }

    pub fn base_dir(&self) -> &Path {
        &self.base_dir
    }

    #[cfg(test)]
    fn with_ssh_config_path(mut self, path: PathBuf) -> Self {
        self.ssh_config_override = Some(path);
        self
    }

    fn ssh_connections_path(&self) -> PathBuf {
        self.base_dir.join("ssh_connections.json")
    }

    fn remote_workspaces_path(&self) -> PathBuf {
        self.base_dir.join("remote_workspaces.json")
    }

    fn device_identity_path(&self) -> PathBuf {
        self.device_identity_file.clone()
    }

    fn remote_connect_state_path(&self) -> PathBuf {
        self.base_dir.join("remote_connect_state.json")
    }

    fn account_devices_path(&self) -> PathBuf {
        self.base_dir.join("account_devices.json")
    }

    fn dispatch_jobs_path(&self) -> PathBuf {
        self.base_dir.join("dispatch_jobs.json")
    }

    fn dispatch_events_path(&self, job_id: &str) -> PathBuf {
        self.base_dir
            .join("dispatch_events")
            .join(format!("{}.json", sanitize_path_component(job_id)))
    }

    fn dispatch_transcript_path(&self, job_id: &str) -> PathBuf {
        self.base_dir
            .join("dispatch_transcripts")
            .join(format!("{}.json", sanitize_path_component(job_id)))
    }

    fn voice_vocab_path(&self) -> PathBuf {
        self.base_dir.join("voice_vocab.json")
    }

    fn voice_root_dir(&self) -> PathBuf {
        self.base_dir.join("voice")
    }

    fn sparks_root_dir(&self) -> PathBuf {
        self.sparks_dir.clone()
    }

    fn spark_dir(&self, spark_id: &str) -> Result<PathBuf, String> {
        if !validate_spark_id(spark_id) {
            return Err(format!("Invalid spark id: '{spark_id}'"));
        }
        Ok(self.sparks_root_dir().join(spark_id))
    }

    fn desktop_cards_path(&self) -> PathBuf {
        self.base_dir.join("desktop_cards.json")
    }

    fn slipwing_data_dir(&self) -> PathBuf {
        self.slipwing_dir.clone()
    }

    fn fp_runtime_dir(&self) -> PathBuf {
        self.fp_dir.clone()
    }

    fn fp_profiles_dir(&self) -> PathBuf {
        self.fp_runtime_dir().join("profiles")
    }

    fn fp_state_path(&self) -> PathBuf {
        self.fp_runtime_dir().join("state.json")
    }

    fn ensure_device_info(&self) -> DeviceInfo {
        let path = self.device_identity_path();
        if let Ok(raw) = fs::read_to_string(&path) {
            if let Ok(info) = serde_json::from_str::<DeviceInfo>(&raw) {
                if !info.device_id.trim().is_empty() {
                    return info;
                }
            }
        }
        let device_id = format!("dev-{}", Uuid::new_v4().simple());
        let hash = sha256_hex(device_id.as_bytes());
        let mac = format!(
            "02:{}:{}:{}:{}:{}",
            &hash[0..2],
            &hash[2..4],
            &hash[4..6],
            &hash[6..8],
            &hash[8..10]
        );
        let info = DeviceInfo {
            device_id,
            device_name: host_machine_name(),
            mac_address: mac,
            device_alias: None,
            device_model: Some(format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH)),
            device_os: Some(std::env::consts::OS.to_string()),
            device_os_version: None,
            device_kind: Some("desktop".to_string()),
            device_client_version: Some(env!("CARGO_PKG_VERSION").to_string()),
            client_version: Some(env!("CARGO_PKG_VERSION").to_string()),
            device_client_protocol: Some(1),
            client_protocol: Some(1),
            compatible: Some(true),
        };
        let _ = save_json_struct(&path, &info);
        info
    }

    fn load_account_devices(&self) -> Vec<AccountDeviceInfo> {
        let path = self.account_devices_path();
        if let Ok(raw) = fs::read_to_string(&path) {
            if let Ok(list) = serde_json::from_str::<Vec<AccountDeviceInfo>>(&raw) {
                return list;
            }
        }
        let self_dev = self.ensure_device_info();
        let initial = vec![AccountDeviceInfo {
            device_id: self_dev.device_id,
            device_name: self_dev.device_name,
            online: true,
            last_seen_at: Some(now_ms()),
            device_alias: self_dev.device_alias,
            device_model: self_dev.device_model,
            device_os: self_dev.device_os,
            device_os_version: self_dev.device_os_version,
            device_kind: self_dev.device_kind,
            device_client_version: self_dev.device_client_version,
            client_version: self_dev.client_version,
            device_client_protocol: self_dev.device_client_protocol,
            client_protocol: self_dev.client_protocol,
            compatible: self_dev.compatible,
        }];
        let _ = save_json_struct(&path, &initial);
        initial
    }

    async fn persist_dispatch_jobs(&self) -> Result<(), String> {
        let _io_guard = self.dispatch_io_lock.lock().await;
        let snapshot = self.dispatch_jobs.lock().await.clone();
        let path = self.dispatch_jobs_path();
        tokio::task::spawn_blocking(move || save_json_struct(&path, &snapshot))
            .await
            .map_err(|err| format!("Failed to join dispatch jobs write task: {err}"))?
    }

    async fn load_dispatch_events_async(&self, job_id: &str) -> DispatchJobEventLog {
        let path = self.dispatch_events_path(job_id);
        tokio::task::spawn_blocking(move || load_json_or_default(&path))
            .await
            .unwrap_or_default()
    }

    async fn save_dispatch_events_async(
        &self,
        job_id: &str,
        log: DispatchJobEventLog,
    ) -> Result<(), String> {
        let _io_guard = self.dispatch_io_lock.lock().await;
        let path = self.dispatch_events_path(job_id);
        tokio::task::spawn_blocking(move || save_json_struct(&path, &log))
            .await
            .map_err(|err| format!("Failed to join dispatch events write task: {err}"))?
    }

    async fn prune_peer_pending_invokes(&self) {
        let ttl = Duration::from_secs(PEER_PENDING_INVOKE_TTL_SECS);
        let mut guard = self.peer_pending_invokes.lock().await;
        guard.retain(|_, (created_at, tx)| !tx.is_closed() && created_at.elapsed() <= ttl);
    }

    #[cfg(test)]
    async fn insert_peer_pending_invoke_for_test(
        &self,
        id: String,
        created_at: Instant,
        tx: oneshot::Sender<PeerHostInvokeResult>,
    ) {
        self.prune_peer_pending_invokes().await;
        self.peer_pending_invokes
            .lock()
            .await
            .insert(id, (created_at, tx));
    }

    fn load_voice_vocab(&self) -> VoiceVocabularySnapshot {
        let primary = self.voice_vocab_path();
        let fallback = self.voice_root_dir().join("vocabulary.json");
        let path = if primary.is_file() { primary } else { fallback };
        let terms = fs::read_to_string(path)
            .ok()
            .and_then(|raw| serde_json::from_str::<PersistedVoiceVocab>(&raw).ok())
            .map(|p| p.terms)
            .unwrap_or_default();
        VoiceVocabularySnapshot {
            terms,
            max_terms: VOICE_MAX_TERMS,
        }
    }

    fn save_voice_vocab(&self, terms: &[VoiceVocabularyEntry]) -> Result<(), String> {
        let payload = PersistedVoiceVocab {
            version: 1,
            terms: terms.to_vec(),
        };
        save_json_struct(&self.voice_vocab_path(), &payload)
    }

    fn load_spark_record(&self, spark_id: &str) -> Result<SparkRecord, String> {
        let dir = self.spark_dir(spark_id)?;
        let spark_json = dir.join("spark.json");
        let meta_json = dir.join("meta.json");
        let path = if spark_json.is_file() {
            spark_json
        } else if meta_json.is_file() {
            meta_json
        } else {
            return Err(format!("Spark '{spark_id}' not found"));
        };
        let raw = fs::read_to_string(&path)
            .map_err(|err| format!("Spark '{spark_id}' not found: {err}"))?;
        let mut record: SparkRecord = serde_json::from_str(&raw)
            .map_err(|err| format!("Failed to parse spark '{spark_id}': {err}"))?;
        let source_dir = dir.join("source");
        if record.source.html.is_empty() {
            if let Ok(html) = fs::read_to_string(source_dir.join("index.html")) {
                record.source.html = html;
            }
        }
        if record.source.css.is_empty() {
            if let Ok(css) = fs::read_to_string(source_dir.join("styles.css")) {
                record.source.css = css;
            }
        }
        if record.source.ui_js.is_empty() {
            if let Ok(ui_js) = fs::read_to_string(source_dir.join("ui.js")) {
                record.source.ui_js = ui_js;
            }
        }
        if record.source.worker_js.is_empty() {
            if let Ok(worker_js) = fs::read_to_string(source_dir.join("worker.js")) {
                record.source.worker_js = worker_js;
            }
        }
        if record.compiled_html.is_empty() {
            if let Ok(compiled) = fs::read_to_string(dir.join("compiled.html")) {
                record.compiled_html = compiled;
            } else {
                record.compiled_html = compile_spark_html(&record.source);
            }
        }
        Ok(record)
    }

    fn save_spark_record(&self, record: &SparkRecord) -> Result<(), String> {
        let dir = self.spark_dir(&record.id)?;
        let source_dir = dir.join("source");
        fs::create_dir_all(&source_dir)
            .map_err(|err| format!("Failed to create spark directory '{}': {err}", dir.display()))?;
        fs::write(source_dir.join("index.html"), &record.source.html)
            .map_err(|err| format!("Failed to write spark index.html: {err}"))?;
        fs::write(source_dir.join("styles.css"), &record.source.css)
            .map_err(|err| format!("Failed to write spark styles.css: {err}"))?;
        fs::write(source_dir.join("ui.js"), &record.source.ui_js)
            .map_err(|err| format!("Failed to write spark ui.js: {err}"))?;
        fs::write(source_dir.join("worker.js"), &record.source.worker_js)
            .map_err(|err| format!("Failed to write spark worker.js: {err}"))?;
        save_json_struct(&dir.join("spark.json"), record)?;

        // Keep an M13 Sparks 2.0 manifest.json synchronized alongside spark.json.
        let manifest_path = dir.join("manifest.json");
        if !manifest_path.is_file() {
            let manifest = SparkManifest {
                format_version: 1,
                kind: "spark".to_string(),
                id: record.id.clone(),
                name: record.name.clone(),
                version: format!("{}.0.0", record.version),
                description: if record.description.is_empty() {
                    None
                } else {
                    Some(record.description.clone())
                },
                icon: Some(record.icon.clone()),
                entry: "source/index.html".to_string(),
                permissions: extract_declared_spark_permissions(&record.permissions),
                metadata: BTreeMap::new(),
                source_revision: record
                    .runtime
                    .as_ref()
                    .map(|r| r.source_revision.clone()),
            };
            save_json_struct(&manifest_path, &manifest)?;
        }

        let versions_dir = dir.join("versions");
        fs::create_dir_all(&versions_dir)
            .map_err(|err| format!("Failed to create versions dir: {err}"))?;
        save_json_struct(
            &versions_dir.join(format!("{}.json", record.version)),
            record,
        )?;
        Ok(())
    }

    fn spark_declared_permissions(&self, spark_id: &str) -> Result<HashSet<SparkPermission>, String> {
        let dir = self.spark_dir(spark_id)?;
        let manifest_path = dir.join("manifest.json");
        if manifest_path.is_file() {
            let raw = fs::read_to_string(&manifest_path)
                .map_err(|err| format!("Failed to read spark manifest for '{spark_id}': {err}"))?;
            let manifest: SparkManifest = serde_json::from_str(&raw)
                .map_err(|err| format!("Invalid spark manifest for '{spark_id}': {err}"))?;
            return Ok(manifest.permissions.into_iter().collect());
        }
        let record = self.load_spark_record(spark_id)?;
        Ok(extract_declared_spark_permissions(&record.permissions)
            .into_iter()
            .collect())
    }

    fn parse_spark_permissions(val: &Value) -> SparkPermissions {
        if let Ok(perms) = serde_json::from_value::<SparkPermissions>(val.clone()) {
            return perms;
        }
        let mut perms = SparkPermissions::default();
        if let Some(obj) = val.as_object() {
            if let Some(v) = obj.get("fs") {
                perms.fs = serde_json::from_value(v.clone()).ok();
            }
            if let Some(v) = obj.get("shell") {
                perms.shell = serde_json::from_value(v.clone()).ok();
            }
            if let Some(v) = obj.get("net") {
                perms.net = serde_json::from_value(v.clone()).ok();
            }
            if let Some(v) = obj.get("node") {
                perms.node = serde_json::from_value(v.clone()).ok();
            }
            if let Some(v) = obj.get("ai") {
                perms.ai = serde_json::from_value(v.clone()).ok();
            }
            if let Some(v) = obj.get("agent") {
                perms.agent = serde_json::from_value(v.clone()).ok();
            }
            if let Some(v) = obj.get("notifications") {
                perms.notifications = serde_json::from_value(v.clone()).ok();
            }
            if let Some(v) = obj.get("host") {
                perms.host = serde_json::from_value(v.clone()).ok();
            }
        }
        perms
    }

    fn parse_npm_dependencies(values: &[Value]) -> Vec<NpmDep> {
        values
            .iter()
            .filter_map(|v| serde_json::from_value::<NpmDep>(v.clone()).ok())
            .collect()
    }

    fn granted_paths_from_permissions(val: &Value) -> Vec<PathBuf> {
        let mut out = Vec::new();
        if let Some(arr) = val
            .get("fs")
            .and_then(|fs| fs.get("read"))
            .and_then(Value::as_array)
        {
            for item in arr {
                if let Some(s) = item.as_str() {
                    let trimmed = s.trim();
                    if !trimmed.is_empty() && !trimmed.starts_with('{') {
                        out.push(PathBuf::from(trimmed));
                    }
                }
            }
        }
        out
    }

    fn build_spark_worker_context(
        &self,
        record: &SparkRecord,
        workspace_path: Option<String>,
    ) -> Result<SparkWorkerCallContext, String> {
        let spark_dir = self.spark_dir(&record.id)?;
        let permissions = Self::parse_spark_permissions(&record.permissions);
        let npm_dependencies = Self::parse_npm_dependencies(&record.source.npm_dependencies);
        let granted_paths = Self::granted_paths_from_permissions(&record.permissions);
        let rt = record.runtime.as_ref();
        Ok(SparkWorkerCallContext {
            spark_id: record.id.clone(),
            name: record.name.clone(),
            version: record.version,
            updated_at: record.updated_at,
            spark_dir,
            permissions,
            npm_dependencies,
            source_revision: rt
                .map(|r| r.source_revision.clone())
                .unwrap_or_else(|| format!("rev-{}", record.version)),
            content_hash: rt
                .map(|r| r.content_hash.clone())
                .unwrap_or_else(|| compute_spark_content_hash(&record.source)),
            deps_revision: rt
                .map(|r| r.deps_revision.clone())
                .unwrap_or_else(|| format!("deps-{}", record.version)),
            deps_dirty: rt.is_some_and(|r| r.deps_dirty),
            worker_restart_required: rt.is_some_and(|r| r.worker_restart_required),
            ui_recompile_required: rt.is_some_and(|r| r.ui_recompile_required),
            market_strict: record
                .runtime_profile
                .as_deref()
                .is_some_and(|p| p.eq_ignore_ascii_case("market_strict")),
            workspace_path,
            granted_paths,
        })
    }

    async fn build_slipwing_status(&self) -> SlipwingStatusPayload {
        let ai_cfg = self
            .config_store
            .get_path(Some("ai"))
            .await
            .unwrap_or_else(|_| json!({}));
        let engine = ai_cfg
            .get("computer_use_engine")
            .and_then(Value::as_str)
            .unwrap_or("slipwing")
            .to_string();
        let default_mode = ai_cfg
            .get("slipwing_default_mode")
            .and_then(Value::as_str)
            .filter(|m| SLIPWING_VALID_MODES.contains(m))
            .unwrap_or("background")
            .to_string();
        let share_with_acp = ai_cfg
            .get("slipwing_share_with_acp")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let enabled = ai_cfg
            .get("computer_use_enabled")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let node = probe_node_version().await;
        let (node_available, node_supported, node_version) = match node {
            Some((ver, major, _)) => (true, major >= SLIPWING_MIN_NODE_MAJOR, Some(ver)),
            None => (false, false, None),
        };
        let data_dir = self.slipwing_data_dir();
        let supported = cfg!(target_os = "windows");
        let status = if !supported {
            "unsupported".to_string()
        } else if !enabled {
            "disabled".to_string()
        } else if !node_supported {
            "node_required".to_string()
        } else {
            "stopped".to_string()
        };

        SlipwingStatusPayload {
            supported,
            engine,
            bundled: false,
            bundle_version: None,
            node_available,
            node_supported,
            node_version,
            running: false,
            status,
            tool_count: 0,
            default_mode,
            share_with_acp,
            data_dir: data_dir.to_string_lossy().into_owned(),
            error: None,
        }
    }

    async fn reap_exited_fp_children(&self) {
        let mut running = self.fp_running.lock().await;
        running.retain(|_, (_, child_opt)| {
            if let Some(child) = child_opt.as_mut() {
                match child.try_wait() {
                    Ok(Some(_status)) => false,
                    Ok(None) => true,
                    Err(_) => false,
                }
            } else {
                true
            }
        });
    }

    async fn build_fp_status(&self, error: Option<String>) -> FingerprintBrowserStatus {
        self.reap_exited_fp_children().await;
        let state = self.fp_state.lock().await.clone();
        let running_guard = self.fp_running.lock().await;
        let running_instances: Vec<RunningBrowserInstance> = running_guard
            .values()
            .map(|(info, _)| info.clone())
            .collect();
        drop(running_guard);

        let installed = state.installed
            && state
                .executable_path
                .as_deref()
                .is_some_and(|p| Path::new(p).is_file());

        FingerprintBrowserStatus {
            enabled: state.enabled,
            use_with_slipwing: state.use_with_slipwing,
            installed,
            kernel_source: state.kernel_source,
            kernel_version: state.kernel_version,
            executable_path: state.executable_path,
            custom_executable_path: state.custom_executable_path,
            download_mirror_prefix: state.download_mirror_prefix,
            runtime_dir: self.fp_runtime_dir().to_string_lossy().into_owned(),
            profiles_dir: self.fp_profiles_dir().to_string_lossy().into_owned(),
            default_profile_id: state.default_profile_id,
            slipwing_injected: state.enabled && state.use_with_slipwing && installed,
            installing: false,
            profiles: state.profiles,
            running_instances,
            error,
        }
    }
}

fn extract_declared_spark_permissions(perms: &Value) -> Vec<SparkPermission> {
    let mut out = Vec::new();
    if let Some(arr) = perms.as_array() {
        for item in arr {
            if let Ok(p) = serde_json::from_value::<SparkPermission>(item.clone()) {
                if !out.contains(&p) {
                    out.push(p);
                }
            }
        }
        return out;
    }
    if let Some(obj) = perms.as_object() {
        let has_fs = obj
            .get("fs")
            .and_then(Value::as_object)
            .is_some_and(|fs_obj| {
                fs_obj
                    .get("read")
                    .and_then(Value::as_array)
                    .is_some_and(|a| !a.is_empty())
                    || fs_obj
                        .get("write")
                        .and_then(Value::as_array)
                        .is_some_and(|a| !a.is_empty())
            });
        if has_fs {
            out.push(SparkPermission::Fs);
        }
        if obj
            .get("shell")
            .and_then(|v| v.get("allow"))
            .and_then(Value::as_array)
            .is_some_and(|a| !a.is_empty())
        {
            out.push(SparkPermission::Shell);
        }
        if obj
            .get("net")
            .and_then(|v| v.get("allow"))
            .and_then(Value::as_array)
            .is_some_and(|a| !a.is_empty())
        {
            out.push(SparkPermission::Net);
        }
        if obj.get("db").and_then(Value::as_bool) == Some(true) {
            out.push(SparkPermission::Db);
        }
        if obj.get("flint.items").and_then(Value::as_bool) == Some(true) {
            out.push(SparkPermission::FlintItems);
        }
        if obj.get("flint.workspace").and_then(Value::as_bool) == Some(true) {
            out.push(SparkPermission::FlintWorkspace);
        }
        if obj.get("schedule").and_then(Value::as_bool) == Some(true) {
            out.push(SparkPermission::Schedule);
        }
    }
    out
}

fn flatten_permission_keys(perms: &Value) -> BTreeMap<String, Value> {
    let mut out = BTreeMap::new();
    if let Some(obj) = perms.as_object() {
        for (k, v) in obj {
            out.insert(k.clone(), v.clone());
        }
    }
    out
}

fn collect_spark_files(root: &Path) -> Result<Vec<(String, PathBuf, u64)>, String> {
    let mut out = Vec::new();
    if !root.is_dir() {
        return Ok(out);
    }
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let entries = fs::read_dir(&dir)
            .map_err(|err| format!("Failed to read '{}': {err}", dir.display()))?;
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            // Skip internal snapshot/draft/version metadata folders when capturing snapshots or bundles.
            if dir == root
                && matches!(
                    name.as_str(),
                    "snapshots" | "drafts" | "versions" | "workspaces" | "node_modules"
                )
            {
                continue;
            }
            if path.is_dir() {
                stack.push(path);
            } else if path.is_file() {
                let rel = path
                    .strip_prefix(root)
                    .map_err(|err| format!("Failed to strip prefix: {err}"))?
                    .to_string_lossy()
                    .replace('\\', "/");
                let bytes = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                out.push((rel, path, bytes));
            }
        }
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(out)
}

// ============================================================================
// Public Registration Entrypoint
// ============================================================================

/// Registers all 133 Remote SSH, Remote FS, Remote Connect / Account Devices,
/// Outbound Dispatch, Voice Input & Vocabulary, Sparks 2.0 Runtime / Agent / PiP,
/// Desktop Cards, Computer Use / Slipwing, Fingerprint Browser, and Peer Host
/// JSON-RPC commands on `router`.
pub fn register_remote_spark_voice_commands(
    router: &mut DaemonRouter,
    store: Arc<RemoteSparkVoiceStore>,
) {
    register_ssh_and_remote_fs_commands(router, Arc::clone(&store));
    register_remote_connect_and_account_commands(router, Arc::clone(&store));
    register_dispatch_commands(router, Arc::clone(&store));
    register_voice_commands(router, Arc::clone(&store));
    register_spark_commands(router, Arc::clone(&store));
    register_desktop_card_commands(router, Arc::clone(&store));
    register_computer_use_fp_peer_commands(router, store);
}

// ============================================================================
// Section 1: SSH & Remote FS (34 commands)
// ============================================================================

fn extract_ssh_config(params: &Value) -> Result<SshConnectionConfig, String> {
    let req = unwrap_request(params);
    let candidate = req.get("config").unwrap_or(req);
    serde_json::from_value(candidate.clone())
        .map_err(|err| format!("Invalid SSH connection config: {err}"))
}

fn register_ssh_and_remote_fs_commands(
    router: &mut DaemonRouter,
    store: Arc<RemoteSparkVoiceStore>,
) {
    // 1. ssh_list_saved_connections
    {
        let store = Arc::clone(&store);
        router.register("ssh_list_saved_connections", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let guard = store.ssh_saved.lock().await;
                to_json_value(&guard.connections)
            }
        });
    }

    // 2. ssh_save_connection
    {
        let store = Arc::clone(&store);
        router.register("ssh_save_connection", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let mut config = extract_ssh_config(&params)?;
                if config.id.trim().is_empty() {
                    config.id = format!("ssh-{}", Uuid::new_v4().simple());
                }
                let has_password = matches!(
                    &config.auth,
                    SshAuthMethod::Password { password } if !password.is_empty()
                );
                let mut guard = store.ssh_saved.lock().await;
                let existing_last = guard
                    .connections
                    .iter()
                    .find(|c| c.id == config.id)
                    .and_then(|c| c.last_connected);
                let saved = SavedConnection {
                    id: config.id.clone(),
                    name: if config.name.trim().is_empty() {
                        config.host.clone()
                    } else {
                        config.name.clone()
                    },
                    host: config.host.clone(),
                    port: config.port,
                    username: config.username.clone(),
                    auth_type: SavedAuthType::from(&config.auth),
                    default_workspace: config.default_workspace.clone(),
                    last_connected: existing_last,
                    proxy_jump: config.proxy_jump.clone(),
                    proxy_command: config.proxy_command.clone(),
                    container: config.container.clone(),
                    wsl: config.wsl.clone(),
                    options: config.options.clone(),
                };
                if let Some(slot) = guard.connections.iter_mut().find(|c| c.id == config.id) {
                    *slot = saved;
                } else {
                    guard.connections.push(saved);
                }
                if has_password {
                    guard.stored_password_ids.insert(config.id.clone());
                }
                save_json_struct(&store.ssh_connections_path(), &*guard)?;
                Ok(Value::Null)
            }
        });
    }

    // 3. ssh_delete_connection
    {
        let store = Arc::clone(&store);
        router.register("ssh_delete_connection", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                {
                    let mut saved = store.ssh_saved.lock().await;
                    saved.connections.retain(|c| c.id != id);
                    saved.stored_password_ids.remove(&id);
                    save_json_struct(&store.ssh_connections_path(), &*saved)?;
                }
                store.ssh_active.lock().await.remove(&id);
                store
                    .ssh_forwards
                    .lock()
                    .await
                    .retain(|_, f| f.connection_id != id);
                Ok(Value::Null)
            }
        });
    }

    // 4. ssh_has_stored_password
    {
        let store = Arc::clone(&store);
        router.register("ssh_has_stored_password", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let guard = store.ssh_saved.lock().await;
                Ok(Value::Bool(guard.stored_password_ids.contains(&id)))
            }
        });
    }

    // 5. ssh_connect
    {
        let store = Arc::clone(&store);
        router.register("ssh_connect", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let mut config = extract_ssh_config(&params)?;
                if config.id.trim().is_empty() {
                    config.id = format!("ssh-{}", Uuid::new_v4().simple());
                }

                let (transport, probe_cmd, fallback_host) = if let Some(wsl) = &config.wsl {
                    (
                        ActiveSshTransport::Wsl {
                            distribution: wsl.distribution.clone(),
                            user: wsl.user.clone(),
                        },
                        "uname -s; hostname; printf '%s\\n' \"$HOME\"".to_string(),
                        wsl.distribution.clone(),
                    )
                } else if let Some(container) = config.container.as_ref().filter(|c| c.local) {
                    (
                        ActiveSshTransport::LocalDocker {
                            docker_path: container.docker_path.clone(),
                            container_name: container.name.clone(),
                            user: container.user.clone(),
                        },
                        "uname -s; hostname; printf '%s\\n' \"$HOME\"".to_string(),
                        container.name.clone(),
                    )
                } else if config.host.eq_ignore_ascii_case("local")
                    || (matches!(config.auth, SshAuthMethod::None)
                        && matches!(config.host.as_str(), "127.0.0.1" | "localhost"))
                {
                    let server_info = ServerInfo {
                        os_type: std::env::consts::OS.to_string(),
                        hostname: host_machine_name(),
                        home_dir: user_home_dir()
                            .map(|p| p.to_string_lossy().into_owned())
                            .unwrap_or_else(|| "/".to_string()),
                    };
                    let conn_id = config.id.clone();
                    store.ssh_active.lock().await.insert(
                        conn_id.clone(),
                        ActiveSshConnection {
                            config: config.clone(),
                            server_info: server_info.clone(),
                            transport: ActiveSshTransport::Local,
                        },
                    );
                    let mut saved = store.ssh_saved.lock().await;
                    let entry = SavedConnection {
                        id: conn_id.clone(),
                        name: if config.name.trim().is_empty() {
                            config.host.clone()
                        } else {
                            config.name.clone()
                        },
                        host: config.host.clone(),
                        port: config.port,
                        username: config.username.clone(),
                        auth_type: SavedAuthType::from(&config.auth),
                        default_workspace: config.default_workspace.clone(),
                        last_connected: Some(now_secs()),
                        proxy_jump: config.proxy_jump.clone(),
                        proxy_command: config.proxy_command.clone(),
                        container: config.container.clone(),
                        wsl: config.wsl.clone(),
                        options: config.options.clone(),
                    };
                    if let Some(slot) = saved.connections.iter_mut().find(|c| c.id == conn_id) {
                        *slot = entry;
                    } else {
                        saved.connections.push(entry);
                    }
                    let _ = save_json_struct(&store.ssh_connections_path(), &*saved);
                    return to_json_value(SshConnectionResult {
                        success: true,
                        connection_id: Some(conn_id),
                        error: None,
                        server_info: Some(server_info),
                    });
                } else {
                    if config.host.trim().is_empty() {
                        return to_json_value(SshConnectionResult {
                            success: false,
                            connection_id: None,
                            error: Some("SSH host is required".to_string()),
                            server_info: None,
                        });
                    }
                    let identity_file = match &config.auth {
                        SshAuthMethod::PrivateKey { key_path, .. } => Some(key_path.clone()),
                        SshAuthMethod::Agent {
                            fallback_key_path, ..
                        } => fallback_key_path.clone(),
                        _ => None,
                    };
                    (
                        ActiveSshTransport::OpenSsh {
                            host: config.host.clone(),
                            port: config.port,
                            username: config.username.clone(),
                            identity_file,
                            proxy_jump: config.proxy_jump.clone(),
                        },
                        "uname -s; hostname; printf '%s\\n' \"$HOME\"".to_string(),
                        config.host.clone(),
                    )
                };

                match run_active_ssh_command(&transport, &probe_cmd).await {
                    Ok((stdout, stderr, code)) if code == 0 => {
                        let mut lines = stdout.lines();
                        let os_type = lines.next().unwrap_or("linux").trim().to_string();
                        let hostname = lines
                            .next()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or(&fallback_host)
                            .to_string();
                        let home_dir = lines
                            .next()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("/")
                            .to_string();
                        let server_info = ServerInfo {
                            os_type,
                            hostname,
                            home_dir,
                        };
                        let conn_id = config.id.clone();
                        store.ssh_active.lock().await.insert(
                            conn_id.clone(),
                            ActiveSshConnection {
                                config: config.clone(),
                                server_info: server_info.clone(),
                                transport,
                            },
                        );
                        let mut saved = store.ssh_saved.lock().await;
                        let entry = SavedConnection {
                            id: conn_id.clone(),
                            name: if config.name.trim().is_empty() {
                                config.host.clone()
                            } else {
                                config.name.clone()
                            },
                            host: config.host.clone(),
                            port: config.port,
                            username: config.username.clone(),
                            auth_type: SavedAuthType::from(&config.auth),
                            default_workspace: config.default_workspace.clone(),
                            last_connected: Some(now_secs()),
                            proxy_jump: config.proxy_jump.clone(),
                            proxy_command: config.proxy_command.clone(),
                            container: config.container.clone(),
                            wsl: config.wsl.clone(),
                            options: config.options.clone(),
                        };
                        if let Some(slot) = saved.connections.iter_mut().find(|c| c.id == conn_id) {
                            *slot = entry;
                        } else {
                            saved.connections.push(entry);
                        }
                        let _ = save_json_struct(&store.ssh_connections_path(), &*saved);
                        let _ = stderr;
                        to_json_value(SshConnectionResult {
                            success: true,
                            connection_id: Some(conn_id),
                            error: None,
                            server_info: Some(server_info),
                        })
                    }
                    Ok((_, stderr, code)) => to_json_value(SshConnectionResult {
                        success: false,
                        connection_id: None,
                        error: Some(if stderr.trim().is_empty() {
                            format!("SSH probe exited with status {code}")
                        } else {
                            stderr.trim().to_string()
                        }),
                        server_info: None,
                    }),
                    Err(err) => to_json_value(SshConnectionResult {
                        success: false,
                        connection_id: None,
                        error: Some(err),
                        server_info: None,
                    }),
                }
            }
        });
    }

    // 6. ssh_test_connection
    {
        router.register("ssh_test_connection", move |params, _events| async move {
            let config = extract_ssh_config(&params)?;
            let mut stages = Vec::new();
            let valid_target = config.uses_local_process() || !config.host.trim().is_empty();
            stages.push(ConnectionTestStage {
                id: "config".to_string(),
                label: "Validate connection configuration".to_string(),
                success: valid_target,
                error: if valid_target {
                    None
                } else {
                    Some("Host is required".to_string())
                },
            });
            if !valid_target {
                return to_json_value(ConnectionTestReport {
                    success: false,
                    stages,
                    server_info: None,
                    resolved_container_access: None,
                });
            }

            if config.host.eq_ignore_ascii_case("local")
                || (matches!(config.auth, SshAuthMethod::None)
                    && matches!(config.host.as_str(), "127.0.0.1" | "localhost"))
            {
                let info = ServerInfo {
                    os_type: std::env::consts::OS.to_string(),
                    hostname: host_machine_name(),
                    home_dir: user_home_dir()
                        .map(|p| p.to_string_lossy().into_owned())
                        .unwrap_or_else(|| "/".to_string()),
                };
                stages.push(ConnectionTestStage {
                    id: "transport".to_string(),
                    label: "Verify local transport".to_string(),
                    success: true,
                    error: None,
                });
                return to_json_value(ConnectionTestReport {
                    success: true,
                    stages,
                    server_info: Some(info),
                    resolved_container_access: config.container.as_ref().map(|c| c.access.clone()),
                });
            }

            let transport = if let Some(wsl) = &config.wsl {
                ActiveSshTransport::Wsl {
                    distribution: wsl.distribution.clone(),
                    user: wsl.user.clone(),
                }
            } else if let Some(container) = config.container.as_ref().filter(|c| c.local) {
                ActiveSshTransport::LocalDocker {
                    docker_path: container.docker_path.clone(),
                    container_name: container.name.clone(),
                    user: container.user.clone(),
                }
            } else {
                let identity_file = match &config.auth {
                    SshAuthMethod::PrivateKey { key_path, .. } => Some(key_path.clone()),
                    SshAuthMethod::Agent {
                        fallback_key_path, ..
                    } => fallback_key_path.clone(),
                    _ => None,
                };
                ActiveSshTransport::OpenSsh {
                    host: config.host.clone(),
                    port: config.port,
                    username: config.username.clone(),
                    identity_file,
                    proxy_jump: config.proxy_jump.clone(),
                }
            };

            match run_active_ssh_command(
                &transport,
                "uname -s; hostname; printf '%s\\n' \"$HOME\"",
            )
            .await
            {
                Ok((stdout, stderr, code)) if code == 0 => {
                    let mut lines = stdout.lines();
                    let info = ServerInfo {
                        os_type: lines.next().unwrap_or("linux").trim().to_string(),
                        hostname: lines.next().unwrap_or(&config.host).trim().to_string(),
                        home_dir: lines.next().unwrap_or("/").trim().to_string(),
                    };
                    stages.push(ConnectionTestStage {
                        id: "transport".to_string(),
                        label: "Connect to remote host".to_string(),
                        success: true,
                        error: None,
                    });
                    let _ = stderr;
                    to_json_value(ConnectionTestReport {
                        success: true,
                        stages,
                        server_info: Some(info),
                        resolved_container_access: config
                            .container
                            .as_ref()
                            .map(|c| {
                                if c.access == "auto" {
                                    "docker-exec".to_string()
                                } else {
                                    c.access.clone()
                                }
                            }),
                    })
                }
                Ok((_, stderr, code)) => {
                    stages.push(ConnectionTestStage {
                        id: "transport".to_string(),
                        label: "Connect to remote host".to_string(),
                        success: false,
                        error: Some(if stderr.trim().is_empty() {
                            format!("Connection probe exited with status {code}")
                        } else {
                            stderr.trim().to_string()
                        }),
                    });
                    to_json_value(ConnectionTestReport {
                        success: false,
                        stages,
                        server_info: None,
                        resolved_container_access: None,
                    })
                }
                Err(err) => {
                    stages.push(ConnectionTestStage {
                        id: "transport".to_string(),
                        label: "Connect to remote host".to_string(),
                        success: false,
                        error: Some(err),
                    });
                    to_json_value(ConnectionTestReport {
                        success: false,
                        stages,
                        server_info: None,
                        resolved_container_access: None,
                    })
                }
            }
        });
    }

    // 7. ssh_list_docker_containers
    {
        router.register("ssh_list_docker_containers", move |params, _events| async move {
            let config = extract_ssh_config(&params).ok();
            let docker_bin = config
                .as_ref()
                .and_then(|c| c.container.as_ref())
                .map(|c| c.docker_path.trim())
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| "docker".to_string());
            let format_arg = "{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Status}}\t{{.State}}";

            let is_local = config.as_ref().is_none_or(|c| {
                c.host.trim().is_empty()
                    || c.host.eq_ignore_ascii_case("local")
                    || c.container.as_ref().is_some_and(|ct| ct.local)
            });

            if is_local {
                let output = Command::new(&docker_bin)
                    .args(["ps", "-a", "--format", format_arg])
                    .output()
                    .await;
                let containers = match output {
                    Ok(out) if out.status.success() => {
                        parse_docker_ps_output(&String::from_utf8_lossy(&out.stdout))
                    }
                    _ => Vec::new(),
                };
                return to_json_value(containers);
            }

            let Some(cfg) = config else {
                return to_json_value(Vec::<DockerContainerInfo>::new());
            };
            let identity_file = match &cfg.auth {
                SshAuthMethod::PrivateKey { key_path, .. } => Some(key_path.clone()),
                SshAuthMethod::Agent {
                    fallback_key_path, ..
                } => fallback_key_path.clone(),
                _ => None,
            };
            let transport = ActiveSshTransport::OpenSsh {
                host: cfg.host,
                port: cfg.port,
                username: cfg.username,
                identity_file,
                proxy_jump: cfg.proxy_jump,
            };
            let cmd = format!(
                "{} ps -a --format {}",
                shell_quote_posix(&docker_bin),
                shell_quote_posix(format_arg)
            );
            let containers = match run_active_ssh_command(&transport, &cmd).await {
                Ok((stdout, _, 0)) => parse_docker_ps_output(&stdout),
                _ => Vec::new(),
            };
            to_json_value(containers)
        });
    }

    // 8. ssh_list_wsl_distributions
    {
        router.register("ssh_list_wsl_distributions", move |_params, _events| async move {
            to_json_value(discover_wsl_distributions().await)
        });
    }

    // 9. ssh_disconnect
    {
        let store = Arc::clone(&store);
        router.register("ssh_disconnect", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                store
                    .ssh_forwards
                    .lock()
                    .await
                    .retain(|_, f| f.connection_id != id);
                store.ssh_active.lock().await.remove(&id);
                Ok(Value::Null)
            }
        });
    }

    // 10. ssh_disconnect_all
    {
        let store = Arc::clone(&store);
        router.register("ssh_disconnect_all", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                store.ssh_forwards.lock().await.clear();
                store.ssh_active.lock().await.clear();
                Ok(Value::Null)
            }
        });
    }

    // 11. ssh_is_connected
    {
        let store = Arc::clone(&store);
        router.register("ssh_is_connected", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let connected = store.ssh_active.lock().await.contains_key(&id);
                Ok(Value::Bool(connected))
            }
        });
    }

    // 12. ssh_get_server_info
    {
        let store = Arc::clone(&store);
        router.register("ssh_get_server_info", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let info = store
                    .ssh_active
                    .lock()
                    .await
                    .get(&id)
                    .map(|c| c.server_info.clone());
                to_json_value(info)
            }
        });
    }

    // 13. ssh_get_config
    {
        let store = Arc::clone(&store);
        router.register("ssh_get_config", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let host = require_str(req, &["host"], "host")?;
                let content = read_ssh_config_content(store.ssh_config_override.as_deref());
                let lookup = match content {
                    Some(raw) => {
                        let blocks = parse_ssh_config_content(&raw);
                        match resolve_ssh_config_from_blocks(&blocks, &host) {
                            Some(entry) => SshConfigLookupResult {
                                found: true,
                                config: Some(entry),
                            },
                            None => SshConfigLookupResult {
                                found: false,
                                config: None,
                            },
                        }
                    }
                    None => SshConfigLookupResult {
                        found: false,
                        config: None,
                    },
                };
                to_json_value(lookup)
            }
        });
    }

    // 14. ssh_list_config_hosts
    {
        let store = Arc::clone(&store);
        router.register("ssh_list_config_hosts", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let entries = read_ssh_config_content(store.ssh_config_override.as_deref())
                    .map(|raw| list_ssh_config_hosts_from_str(&raw))
                    .unwrap_or_default();
                to_json_value(entries)
            }
        });
    }

    // 15. remote_read_file
    {
        let store = Arc::clone(&store);
        router.register("remote_read_file", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let conn_id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let path = require_str(req, &["path"], "path")?;
                let conn = store
                    .ssh_active
                    .lock()
                    .await
                    .get(&conn_id)
                    .cloned()
                    .ok_or_else(|| format!("SSH connection '{conn_id}' is not connected"))?;
                match &conn.transport {
                    ActiveSshTransport::Local => {
                        let text = fs::read_to_string(&path)
                            .map_err(|err| format!("Failed to read '{path}': {err}"))?;
                        Ok(Value::String(text))
                    }
                    other => {
                        let cmd = format!("cat -- {}", shell_quote_posix(&path));
                        let (stdout, stderr, code) = run_active_ssh_command(other, &cmd).await?;
                        if code == 0 {
                            Ok(Value::String(stdout))
                        } else {
                            Err(format!("Failed to read remote file '{path}': {}", stderr.trim()))
                        }
                    }
                }
            }
        });
    }

    // 16. remote_write_file
    {
        let store = Arc::clone(&store);
        router.register("remote_write_file", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let conn_id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let path = require_str(req, &["path"], "path")?;
                let content = extract_str(req, &["content"]).unwrap_or("");
                let conn = store
                    .ssh_active
                    .lock()
                    .await
                    .get(&conn_id)
                    .cloned()
                    .ok_or_else(|| format!("SSH connection '{conn_id}' is not connected"))?;
                match &conn.transport {
                    ActiveSshTransport::Local => {
                        let p = Path::new(&path);
                        if let Some(parent) = p.parent().filter(|d| !d.as_os_str().is_empty()) {
                            fs::create_dir_all(parent).map_err(|err| {
                                format!("Failed to create parent directory: {err}")
                            })?;
                        }
                        fs::write(p, content)
                            .map_err(|err| format!("Failed to write '{path}': {err}"))?;
                        Ok(Value::Null)
                    }
                    other => {
                        let b64 = base64_encode(content.as_bytes());
                        let cmd = format!(
                            "printf '%s' {} | base64 -d > {}",
                            shell_quote_posix(&b64),
                            shell_quote_posix(&path)
                        );
                        let (_, stderr, code) = run_active_ssh_command(other, &cmd).await?;
                        if code == 0 {
                            Ok(Value::Null)
                        } else {
                            Err(format!(
                                "Failed to write remote file '{path}': {}",
                                stderr.trim()
                            ))
                        }
                    }
                }
            }
        });
    }

    // 17. remote_exists
    {
        let store = Arc::clone(&store);
        router.register("remote_exists", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let conn_id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let path = require_str(req, &["path"], "path")?;
                let conn = store
                    .ssh_active
                    .lock()
                    .await
                    .get(&conn_id)
                    .cloned()
                    .ok_or_else(|| format!("SSH connection '{conn_id}' is not connected"))?;
                match &conn.transport {
                    ActiveSshTransport::Local => Ok(Value::Bool(Path::new(&path).exists())),
                    other => {
                        let cmd = format!("test -e {}", shell_quote_posix(&path));
                        let (_, _, code) = run_active_ssh_command(other, &cmd).await?;
                        Ok(Value::Bool(code == 0))
                    }
                }
            }
        });
    }

    // 18. remote_read_dir
    {
        let store = Arc::clone(&store);
        router.register("remote_read_dir", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let conn_id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let path = require_str(req, &["path"], "path")?;
                let conn = store
                    .ssh_active
                    .lock()
                    .await
                    .get(&conn_id)
                    .cloned()
                    .ok_or_else(|| format!("SSH connection '{conn_id}' is not connected"))?;
                match &conn.transport {
                    ActiveSshTransport::Local => {
                        let mut entries = Vec::new();
                        for entry in fs::read_dir(&path)
                            .map_err(|err| format!("Failed to read dir '{path}': {err}"))?
                        {
                            let entry = entry.map_err(|err| format!("Read dir error: {err}"))?;
                            let entry_path = entry.path();
                            let sym_meta = fs::symlink_metadata(&entry_path).ok();
                            let meta = fs::metadata(&entry_path).ok();
                            let is_symlink = sym_meta
                                .as_ref()
                                .is_some_and(|m| m.file_type().is_symlink());
                            let is_dir = meta.as_ref().is_some_and(|m| m.is_dir());
                            let is_file = meta.as_ref().is_some_and(|m| m.is_file());
                            let size = meta.as_ref().map(|m| m.len());
                            let modified = meta
                                .as_ref()
                                .and_then(|m| m.modified().ok())
                                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                                .map(|d| d.as_secs());
                            entries.push(RemoteFileEntry {
                                name: entry.file_name().to_string_lossy().into_owned(),
                                path: entry_path.to_string_lossy().into_owned(),
                                is_dir,
                                is_file,
                                is_symlink,
                                size,
                                modified,
                            });
                        }
                        entries.sort_by(|a, b| {
                            b.is_dir.cmp(&a.is_dir).then_with(|| a.name.cmp(&b.name))
                        });
                        to_json_value(entries)
                    }
                    other => {
                        let cmd = format!(
                            "ls -1Ap -- {}",
                            shell_quote_posix(&path)
                        );
                        let (stdout, stderr, code) = run_active_ssh_command(other, &cmd).await?;
                        if code != 0 {
                            return Err(format!(
                                "Failed to list remote dir '{path}': {}",
                                stderr.trim()
                            ));
                        }
                        let base = path.trim_end_matches('/');
                        let mut entries = Vec::new();
                        for line in stdout.lines().filter(|l| !l.trim().is_empty()) {
                            let is_dir = line.ends_with('/');
                            let name = line.trim_end_matches('/').to_string();
                            let full = if base.is_empty() {
                                format!("/{name}")
                            } else {
                                format!("{base}/{name}")
                            };
                            entries.push(RemoteFileEntry {
                                name,
                                path: full,
                                is_dir,
                                is_file: !is_dir,
                                is_symlink: false,
                                size: None,
                                modified: None,
                            });
                        }
                        to_json_value(entries)
                    }
                }
            }
        });
    }

    // 19. remote_get_tree
    {
        let store = Arc::clone(&store);
        router.register("remote_get_tree", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let conn_id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let path = require_str(req, &["path"], "path")?;
                let depth = req
                    .get("depth")
                    .and_then(Value::as_u64)
                    .unwrap_or(2)
                    .min(8) as usize;
                let conn = store
                    .ssh_active
                    .lock()
                    .await
                    .get(&conn_id)
                    .cloned()
                    .ok_or_else(|| format!("SSH connection '{conn_id}' is not connected"))?;
                match &conn.transport {
                    ActiveSshTransport::Local => {
                        let tree = read_local_tree(Path::new(&path), depth)?;
                        to_json_value(tree)
                    }
                    other => {
                        let cmd = format!("ls -1Ap -- {}", shell_quote_posix(&path));
                        let (stdout, stderr, code) = run_active_ssh_command(other, &cmd).await?;
                        if code != 0 {
                            return Err(format!(
                                "Failed to inspect remote tree '{path}': {}",
                                stderr.trim()
                            ));
                        }
                        let base = path.trim_end_matches('/');
                        let children: Vec<RemoteTreeNode> = stdout
                            .lines()
                            .filter(|l| !l.trim().is_empty())
                            .map(|line| {
                                let is_dir = line.ends_with('/');
                                let name = line.trim_end_matches('/').to_string();
                                let full = if base.is_empty() {
                                    format!("/{name}")
                                } else {
                                    format!("{base}/{name}")
                                };
                                RemoteTreeNode {
                                    name,
                                    path: full,
                                    is_dir,
                                    children: if is_dir { Some(Vec::new()) } else { None },
                                }
                            })
                            .collect();
                        let root_name = Path::new(&path)
                            .file_name()
                            .and_then(|n| n.to_str())
                            .unwrap_or(&path)
                            .to_string();
                        to_json_value(RemoteTreeNode {
                            name: root_name,
                            path,
                            is_dir: true,
                            children: Some(children),
                        })
                    }
                }
            }
        });
    }

    // 20. remote_create_dir
    {
        let store = Arc::clone(&store);
        router.register("remote_create_dir", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let conn_id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let path = require_str(req, &["path"], "path")?;
                let recursive = req
                    .get("recursive")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let conn = store
                    .ssh_active
                    .lock()
                    .await
                    .get(&conn_id)
                    .cloned()
                    .ok_or_else(|| format!("SSH connection '{conn_id}' is not connected"))?;
                match &conn.transport {
                    ActiveSshTransport::Local => {
                        if recursive {
                            fs::create_dir_all(&path)
                        } else {
                            fs::create_dir(&path)
                        }
                        .map_err(|err| format!("Failed to create dir '{path}': {err}"))?;
                        Ok(Value::Null)
                    }
                    other => {
                        let flag = if recursive { "-p " } else { "" };
                        let cmd = format!("mkdir {flag}-- {}", shell_quote_posix(&path));
                        let (_, stderr, code) = run_active_ssh_command(other, &cmd).await?;
                        if code == 0 {
                            Ok(Value::Null)
                        } else {
                            Err(format!(
                                "Failed to create remote dir '{path}': {}",
                                stderr.trim()
                            ))
                        }
                    }
                }
            }
        });
    }

    // 21. remote_remove
    {
        let store = Arc::clone(&store);
        router.register("remote_remove", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let conn_id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let path = require_str(req, &["path"], "path")?;
                let recursive = req
                    .get("recursive")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let conn = store
                    .ssh_active
                    .lock()
                    .await
                    .get(&conn_id)
                    .cloned()
                    .ok_or_else(|| format!("SSH connection '{conn_id}' is not connected"))?;
                match &conn.transport {
                    ActiveSshTransport::Local => {
                        let p = Path::new(&path);
                        let res = if p.is_dir() {
                            if recursive {
                                fs::remove_dir_all(p)
                            } else {
                                fs::remove_dir(p)
                            }
                        } else {
                            fs::remove_file(p)
                        };
                        res.map_err(|err| format!("Failed to remove '{path}': {err}"))?;
                        Ok(Value::Null)
                    }
                    other => {
                        let flag = if recursive { "-rf" } else { "-f" };
                        let cmd = format!("rm {flag} -- {}", shell_quote_posix(&path));
                        let (_, stderr, code) = run_active_ssh_command(other, &cmd).await?;
                        if code == 0 {
                            Ok(Value::Null)
                        } else {
                            Err(format!("Failed to remove '{path}': {}", stderr.trim()))
                        }
                    }
                }
            }
        });
    }

    // 22. remote_rename
    {
        let store = Arc::clone(&store);
        router.register("remote_rename", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let conn_id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let old_path = require_str(req, &["oldPath", "old_path"], "oldPath")?;
                let new_path = require_str(req, &["newPath", "new_path"], "newPath")?;
                let conn = store
                    .ssh_active
                    .lock()
                    .await
                    .get(&conn_id)
                    .cloned()
                    .ok_or_else(|| format!("SSH connection '{conn_id}' is not connected"))?;
                match &conn.transport {
                    ActiveSshTransport::Local => {
                        fs::rename(&old_path, &new_path)
                            .map_err(|err| format!("Failed to rename '{old_path}': {err}"))?;
                        Ok(Value::Null)
                    }
                    other => {
                        let cmd = format!(
                            "mv -- {} {}",
                            shell_quote_posix(&old_path),
                            shell_quote_posix(&new_path)
                        );
                        let (_, stderr, code) = run_active_ssh_command(other, &cmd).await?;
                        if code == 0 {
                            Ok(Value::Null)
                        } else {
                            Err(format!("Failed to rename '{old_path}': {}", stderr.trim()))
                        }
                    }
                }
            }
        });
    }

    // 23. remote_download_to_local_path
    {
        let store = Arc::clone(&store);
        router.register("remote_download_to_local_path", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let conn_id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let remote_path = require_str(req, &["remotePath", "remote_path"], "remotePath")?;
                let local_path = require_str(req, &["localPath", "local_path"], "localPath")?;
                let transfer_id = extract_str(req, &["transferId", "transfer_id"])
                    .map(str::to_string)
                    .unwrap_or_else(|| Uuid::new_v4().to_string());
                if store
                    .cancelled_transfers
                    .lock()
                    .await
                    .remove(&transfer_id)
                {
                    return Err("Transfer cancelled".to_string());
                }
                let conn = store
                    .ssh_active
                    .lock()
                    .await
                    .get(&conn_id)
                    .cloned()
                    .ok_or_else(|| format!("SSH connection '{conn_id}' is not connected"))?;
                let bytes = match &conn.transport {
                    ActiveSshTransport::Local => {
                        let rp = remote_path.clone();
                        tokio::task::spawn_blocking(move || {
                            fs::read(&rp).map_err(|err| format!("Failed to read '{rp}': {err}"))
                        })
                        .await
                        .map_err(|err| format!("Download read task failed: {err}"))??
                    }
                    other => {
                        let cmd = format!("base64 -- {}", shell_quote_posix(&remote_path));
                        let (stdout, stderr, code) = run_active_ssh_command(other, &cmd).await?;
                        if code != 0 {
                            return Err(format!(
                                "Failed to download '{remote_path}': {}",
                                stderr.trim()
                            ));
                        }
                        base64_decode(&stdout)?
                    }
                };
                let total = bytes.len() as u64;
                let lp = local_path.clone();
                tokio::task::spawn_blocking(move || -> Result<(), String> {
                    if let Some(parent) = Path::new(&lp)
                        .parent()
                        .filter(|d| !d.as_os_str().is_empty())
                    {
                        fs::create_dir_all(parent)
                            .map_err(|err| format!("Failed to create destination dir: {err}"))?;
                    }
                    fs::write(&lp, &bytes)
                        .map_err(|err| format!("Failed to write '{lp}': {err}"))
                })
                .await
                .map_err(|err| format!("Download write task failed: {err}"))??;
                events.emit(
                    "download_progress",
                    json!({ "transferId": transfer_id, "downloaded": total, "total": total }),
                );
                Ok(Value::Null)
            }
        });
    }

    // 24. remote_upload_from_local_path
    {
        let store = Arc::clone(&store);
        router.register("remote_upload_from_local_path", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let conn_id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let local_path = require_str(req, &["localPath", "local_path"], "localPath")?;
                let remote_path = require_str(req, &["remotePath", "remote_path"], "remotePath")?;
                let transfer_id = extract_str(req, &["transferId", "transfer_id"])
                    .map(str::to_string)
                    .unwrap_or_else(|| Uuid::new_v4().to_string());
                if store
                    .cancelled_transfers
                    .lock()
                    .await
                    .remove(&transfer_id)
                {
                    return Err("Transfer cancelled".to_string());
                }
                let conn = store
                    .ssh_active
                    .lock()
                    .await
                    .get(&conn_id)
                    .cloned()
                    .ok_or_else(|| format!("SSH connection '{conn_id}' is not connected"))?;
                let local_is_dir = {
                    let lp = local_path.clone();
                    tokio::task::spawn_blocking(move || Path::new(&lp).is_dir())
                        .await
                        .map_err(|err| format!("Upload stat task failed: {err}"))?
                };
                match &conn.transport {
                    ActiveSshTransport::Local => {
                        let lp = local_path.clone();
                        let rp = remote_path.clone();
                        let total = tokio::task::spawn_blocking(move || -> Result<u64, String> {
                            let local = Path::new(&lp);
                            if local_is_dir {
                                copy_dir_all(local, Path::new(&rp))?;
                                Ok(1)
                            } else {
                                let data = fs::read(local)
                                    .map_err(|err| format!("Failed to read '{lp}': {err}"))?;
                                if let Some(parent) = Path::new(&rp)
                                    .parent()
                                    .filter(|d| !d.as_os_str().is_empty())
                                {
                                    fs::create_dir_all(parent).map_err(|err| {
                                        format!("Failed to create destination dir: {err}")
                                    })?;
                                }
                                let total = data.len() as u64;
                                fs::write(&rp, &data)
                                    .map_err(|err| format!("Failed to write '{rp}': {err}"))?;
                                Ok(total)
                            }
                        })
                        .await
                        .map_err(|err| format!("Upload copy task failed: {err}"))??;
                        events.emit(
                            "upload_progress",
                            json!({ "transferId": transfer_id, "uploaded": total, "total": total }),
                        );
                        Ok(json!({ "wasDirectory": local_is_dir }))
                    }
                    other => {
                        if local_is_dir {
                            return Err(
                                "Directory upload over standalone SSH CLI requires local/SFTP transport"
                                    .to_string(),
                            );
                        }
                        let lp = local_path.clone();
                        let (total, b64) = tokio::task::spawn_blocking(move || -> Result<(u64, String), String> {
                            let data = fs::read(&lp)
                                .map_err(|err| format!("Failed to read '{lp}': {err}"))?;
                            let total = data.len() as u64;
                            Ok((total, base64_encode(&data)))
                        })
                        .await
                        .map_err(|err| format!("Upload read task failed: {err}"))??;
                        let cmd = format!(
                            "printf '%s' {} | base64 -d > {}",
                            shell_quote_posix(&b64),
                            shell_quote_posix(&remote_path)
                        );
                        let (_, stderr, code) = run_active_ssh_command(other, &cmd).await?;
                        if code != 0 {
                            return Err(format!(
                                "Failed to upload '{local_path}': {}",
                                stderr.trim()
                            ));
                        }
                        events.emit(
                            "upload_progress",
                            json!({ "transferId": transfer_id, "uploaded": total, "total": total }),
                        );
                        Ok(json!({ "wasDirectory": false }))
                    }
                }
            }
        });
    }

    // 25. cancel_transfer
    {
        let store = Arc::clone(&store);
        router.register("cancel_transfer", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let transfer_id = require_str(req, &["transferId", "transfer_id"], "transferId")?;
                let mut set = store.cancelled_transfers.lock().await;
                set.insert(transfer_id);
                Ok(Value::Null)
            }
        });
    }

    // 26. remote_execute
    {
        let store = Arc::clone(&store);
        router.register("remote_execute", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let conn_id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let command = require_str(req, &["command"], "command")?;
                let conn = store
                    .ssh_active
                    .lock()
                    .await
                    .get(&conn_id)
                    .cloned()
                    .ok_or_else(|| format!("SSH connection '{conn_id}' is not connected"))?;
                let (stdout, stderr, exit_code) =
                    run_active_ssh_command(&conn.transport, &command).await?;
                Ok(json!([stdout, stderr, exit_code]))
            }
        });
    }

    // 27. remote_open_workspace
    {
        let store = Arc::clone(&store);
        router.register("remote_open_workspace", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let conn_id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let remote_path = require_str(req, &["remotePath", "remote_path"], "remotePath")?;

                let (conn_name, ssh_host) = {
                    let active = store.ssh_active.lock().await;
                    if let Some(conn) = active.get(&conn_id) {
                        (
                            if conn.config.name.trim().is_empty() {
                                conn.config.host.clone()
                            } else {
                                conn.config.name.clone()
                            },
                            Some(conn.config.host.clone()),
                        )
                    } else {
                        drop(active);
                        let saved = store.ssh_saved.lock().await;
                        if let Some(s) = saved.connections.iter().find(|c| c.id == conn_id) {
                            (s.name.clone(), Some(s.host.clone()))
                        } else {
                            (conn_id.clone(), None)
                        }
                    }
                };

                let ws = RemoteWorkspace {
                    workspace_id: Some(format!("remote-ws-{}", Uuid::new_v4().simple())),
                    connection_id: conn_id.clone(),
                    connection_name: conn_name,
                    remote_path: remote_path.clone(),
                    ssh_host,
                };
                let mut guard = store.remote_workspaces.lock().await;
                guard
                    .entries
                    .retain(|e| !(e.connection_id == conn_id && e.remote_path == remote_path));
                guard.entries.push(ws.clone());
                guard.active = Some(ws);
                save_json_struct(&store.remote_workspaces_path(), &*guard)?;
                Ok(Value::Null)
            }
        });
    }

    // 28. remote_close_workspace
    {
        let store = Arc::clone(&store);
        router.register("remote_close_workspace", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let mut guard = store.remote_workspaces.lock().await;
                guard.active = None;
                save_json_struct(&store.remote_workspaces_path(), &*guard)?;
                Ok(Value::Null)
            }
        });
    }

    // 29. remote_remove_workspace
    {
        let store = Arc::clone(&store);
        router.register("remote_remove_workspace", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let conn_id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let remote_path = require_str(req, &["remotePath", "remote_path"], "remotePath")?;
                let mut guard = store.remote_workspaces.lock().await;
                guard
                    .entries
                    .retain(|e| !(e.connection_id == conn_id && e.remote_path == remote_path));
                if guard
                    .active
                    .as_ref()
                    .is_some_and(|a| a.connection_id == conn_id && a.remote_path == remote_path)
                {
                    guard.active = None;
                }
                save_json_struct(&store.remote_workspaces_path(), &*guard)?;
                Ok(Value::Null)
            }
        });
    }

    // 30. remote_get_workspace_info
    {
        let store = Arc::clone(&store);
        router.register("remote_get_workspace_info", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let guard = store.remote_workspaces.lock().await;
                to_json_value(&guard.active)
            }
        });
    }

    // 31. ssh_start_port_forward
    {
        let store = Arc::clone(&store);
        router.register("ssh_start_port_forward", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req: PortForwardRequest = parse_request(&params)?;
                if req.connection_id.trim().is_empty() {
                    return Err("Missing 'connectionId' parameter".to_string());
                }
                if req.remote_port == 0 {
                    return Err("remotePort must be greater than 0".to_string());
                }
                let (local_host, local_port, requested_local_port) =
                    allocate_local_port(req.local_port, req.expose_on_lan)?;
                let forward = PortForward {
                    id: format!("pf-{}", Uuid::new_v4().simple()),
                    connection_id: req.connection_id,
                    direction: "local".to_string(),
                    label: req.label,
                    local_host,
                    local_port,
                    requested_local_port,
                    remote_host: req
                        .remote_host
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or_else(|| "127.0.0.1".to_string()),
                    remote_port: req.remote_port,
                    active_connections: 0,
                    total_connections: 0,
                    last_error: None,
                };
                store
                    .ssh_forwards
                    .lock()
                    .await
                    .insert(forward.id.clone(), forward.clone());
                to_json_value(forward)
            }
        });
    }

    // 32. ssh_stop_port_forward
    {
        let store = Arc::clone(&store);
        router.register("ssh_stop_port_forward", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let forward_id = require_str(req, &["forwardId", "forward_id"], "forwardId")?;
                store.ssh_forwards.lock().await.remove(&forward_id);
                Ok(Value::Null)
            }
        });
    }

    // 33. ssh_list_port_forwards
    {
        let store = Arc::clone(&store);
        router.register("ssh_list_port_forwards", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let conn_filter = extract_str(req, &["connectionId", "connection_id"])
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let guard = store.ssh_forwards.lock().await;
                let mut list: Vec<PortForward> = guard
                    .values()
                    .filter(|f| conn_filter.is_none_or(|cid| f.connection_id == cid))
                    .cloned()
                    .collect();
                list.sort_by(|a, b| a.local_port.cmp(&b.local_port).then_with(|| a.id.cmp(&b.id)));
                to_json_value(list)
            }
        });
    }

    // 34. ssh_list_remote_listening_ports
    {
        let store = Arc::clone(&store);
        router.register("ssh_list_remote_listening_ports", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let conn_id = require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let conn = store.ssh_active.lock().await.get(&conn_id).cloned();
                let Some(conn) = conn else {
                    return to_json_value(Vec::<RemoteListeningPort>::new());
                };
                if matches!(conn.transport, ActiveSshTransport::Local) {
                    return to_json_value(Vec::<RemoteListeningPort>::new());
                }
                let probe = "ss -ltnH 2>/dev/null || netstat -ltn 2>/dev/null";
                let mut ports = Vec::new();
                if let Ok((stdout, _, 0)) = run_active_ssh_command(&conn.transport, probe).await {
                    let mut seen = HashSet::new();
                    for line in stdout.lines() {
                        let fields: Vec<&str> = line.split_whitespace().collect();
                        if fields.len() < 4 {
                            continue;
                        }
                        let addr_field = fields[3];
                        if let Some((bind, port_str)) = addr_field.rsplit_once(':') {
                            if let Ok(port) = port_str.parse::<u16>() {
                                let bind_clean =
                                    bind.trim_matches(|c| c == '[' || c == ']').to_string();
                                if seen.insert((bind_clean.clone(), port)) {
                                    ports.push(RemoteListeningPort {
                                        port,
                                        bind_address: bind_clean,
                                        process: None,
                                        pid: None,
                                    });
                                }
                            }
                        }
                    }
                }
                ports.sort_by_key(|p| p.port);
                to_json_value(ports)
            }
        });
    }
}

// ============================================================================
// Section 2: Remote Connect & Account Devices (20 commands)
// ============================================================================

fn build_remote_connect_status(state: &PersistedRemoteConnectState) -> RemoteConnectStatus {
    let connections = vec![
        RemoteRouteStatus {
            method: "lan".to_string(),
            relay_connected: state.lan_connected,
            relay_url: state.lan_url.clone(),
            clients: Vec::new(),
        },
        RemoteRouteStatus {
            method: "openbitfun_server".to_string(),
            relay_connected: state.server_connected,
            relay_url: state.server_url.clone(),
            clients: Vec::new(),
        },
    ];
    let relay_connected = state.lan_connected || state.server_connected;
    let relay_url = state
        .server_url
        .clone()
        .or_else(|| state.lan_url.clone());

    RemoteConnectStatus {
        remote_control_allowed: state.remote_control_allowed,
        connections,
        relay_connected,
        relay_url,
        active_method: state.active_method.clone(),
        clients: Vec::new(),
        bot_connected: state.bot_connected.clone(),
        bot_verbose_mode: state.bot_verbose_mode,
    }
}

fn register_remote_connect_and_account_commands(
    router: &mut DaemonRouter,
    store: Arc<RemoteSparkVoiceStore>,
) {
    // 1. remote_connect_get_device_info
    {
        let store = Arc::clone(&store);
        router.register("remote_connect_get_device_info", move |_params, _events| {
            let store = Arc::clone(&store);
            async move { to_json_value(store.ensure_device_info()) }
        });
    }

    // 2. remote_connect_get_lan_ip
    {
        router.register("remote_connect_get_lan_ip", move |_params, _events| async move {
            Ok(Value::String(detect_lan_ip()))
        });
    }

    // 3. remote_connect_get_lan_network_info
    {
        router.register(
            "remote_connect_get_lan_network_info",
            move |_params, _events| async move {
                let local_ip = detect_lan_ip();
                let info = LanNetworkInfo {
                    local_ip: local_ip.clone(),
                    gateway_ip: None,
                    available_ips: vec![LanNetworkInterface {
                        interface_name: "default".to_string(),
                        ip: local_ip,
                        gateway_ip: None,
                    }],
                };
                to_json_value(info)
            },
        );
    }

    // 4. remote_connect_get_methods
    {
        router.register("remote_connect_get_methods", move |_params, _events| async move {
            let methods = vec![
                ConnectionMethodInfo {
                    id: "lan".to_string(),
                    name: "Local Network (LAN)".to_string(),
                    available: true,
                    description: "Connect directly to devices on the same local network.".to_string(),
                },
                ConnectionMethodInfo {
                    id: "openbitfun_server".to_string(),
                    name: "Cloud Relay".to_string(),
                    available: true,
                    description: "Connect securely across networks via the Flint account relay."
                        .to_string(),
                },
                ConnectionMethodInfo {
                    id: "bot_telegram".to_string(),
                    name: "Telegram Bot".to_string(),
                    available: true,
                    description: "Control Flint remotely through a Telegram bot.".to_string(),
                },
                ConnectionMethodInfo {
                    id: "bot_feishu".to_string(),
                    name: "Feishu / Lark Bot".to_string(),
                    available: true,
                    description: "Control Flint remotely through a Feishu app bot.".to_string(),
                },
                ConnectionMethodInfo {
                    id: "bot_weixin".to_string(),
                    name: "Weixin Bot".to_string(),
                    available: true,
                    description: "Control Flint remotely through a Weixin bot.".to_string(),
                },
            ];
            to_json_value(methods)
        });
    }

    // 5. remote_connect_start
    {
        let store = Arc::clone(&store);
        router.register("remote_connect_start", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let method_str = require_str(req, &["method"], "method")?;
                let lan_ip = extract_str(req, &["lan_ip", "lanIp"]).map(str::to_string);
                store.relay_bridge.attach_event_bus(events.clone());

                // When authenticated to a live Relay and starting the official
                // server route, delegate to `DaemonRelayBridge` for real QR
                // invitation & WebSocket routing. Fall back gracefully offline.
                if method_str == "openbitfun_server" {
                    if let Ok(Some(live_res)) = store.relay_bridge.start_official_invitation().await
                    {
                        let mut guard = store.remote_connect.lock().await;
                        guard.server_connected = true;
                        guard.server_url = live_res.qr_url.clone();
                        guard.active_method = Some(RemoteConnectionMethod::OpenbitfunServer);
                        let _ = save_json_struct(&store.remote_connect_state_path(), &*guard);
                        let status = build_remote_connect_status(&guard);
                        drop(guard);
                        events.emit(
                            REMOTE_CONNECT_STATUS_EVENT,
                            serde_json::to_value(&status).unwrap_or(Value::Null),
                        );
                        return to_json_value(live_res);
                    }
                }

                let device = store.ensure_device_info();
                let mut guard = store.remote_connect.lock().await;

                let (method, qr_url, qr_data, bot_pairing_code, pairing_state) =
                    match method_str.as_str() {
                        "lan" => {
                            let ip = lan_ip.unwrap_or_else(detect_lan_ip);
                            let url = format!("http://{ip}:18080/pair/{}", device.device_id);
                            guard.lan_connected = true;
                            guard.lan_url = Some(url.clone());
                            guard.active_method = Some(RemoteConnectionMethod::Lan {
                                ip: Some(ip.clone()),
                            });
                            (
                                RemoteConnectionMethod::Lan { ip: Some(ip) },
                                Some(url.clone()),
                                Some(url),
                                None,
                                RemotePairingState::WaitingForScan,
                            )
                        }
                        "openbitfun_server" => {
                            let url = format!(
                                "https://relay.flint.local/pair/{}",
                                device.device_id
                            );
                            guard.server_connected = true;
                            guard.server_url = Some(url.clone());
                            guard.active_method = Some(RemoteConnectionMethod::OpenbitfunServer);
                            (
                                RemoteConnectionMethod::OpenbitfunServer,
                                Some(url.clone()),
                                Some(url),
                                None,
                                RemotePairingState::WaitingForScan,
                            )
                        }
                        "bot_feishu" => {
                            let code = Uuid::new_v4().simple().to_string()[..8].to_uppercase();
                            guard.active_method = Some(RemoteConnectionMethod::BotFeishu);
                            guard.bot_connected = Some("bot_feishu".to_string());
                            (
                                RemoteConnectionMethod::BotFeishu,
                                None,
                                None,
                                Some(code),
                                RemotePairingState::WaitingForScan,
                            )
                        }
                        "bot_telegram" => {
                            let code = Uuid::new_v4().simple().to_string()[..8].to_uppercase();
                            guard.active_method = Some(RemoteConnectionMethod::BotTelegram);
                            guard.bot_connected = Some("bot_telegram".to_string());
                            (
                                RemoteConnectionMethod::BotTelegram,
                                None,
                                None,
                                Some(code),
                                RemotePairingState::WaitingForScan,
                            )
                        }
                        "bot_weixin" => {
                            let code = Uuid::new_v4().simple().to_string()[..8].to_uppercase();
                            guard.active_method = Some(RemoteConnectionMethod::BotWeixin);
                            guard.bot_connected = Some("bot_weixin".to_string());
                            (
                                RemoteConnectionMethod::BotWeixin,
                                None,
                                None,
                                Some(code),
                                RemotePairingState::WaitingForScan,
                            )
                        }
                        other => {
                            return Err(format!("Unsupported remote connection method: '{other}'"));
                        }
                    };

                save_json_struct(&store.remote_connect_state_path(), &*guard)?;
                let status = build_remote_connect_status(&guard);
                drop(guard);

                events.emit(
                    REMOTE_CONNECT_STATUS_EVENT,
                    serde_json::to_value(&status).unwrap_or(Value::Null),
                );
                to_json_value(ConnectionResult {
                    method,
                    qr_data,
                    qr_svg: None,
                    qr_url,
                    bot_pairing_code,
                    bot_link: None,
                    pairing_state,
                })
            }
        });
    }

    // 6. remote_connect_stop
    {
        let store = Arc::clone(&store);
        router.register("remote_connect_stop", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let method = extract_str(req, &["method"]);
                store.relay_bridge.attach_event_bus(events.clone());
                if method.is_none() || method == Some("openbitfun_server") {
                    store.relay_bridge.stop_relay().await;
                }
                let mut guard = store.remote_connect.lock().await;
                match method {
                    Some("lan") => {
                        guard.lan_connected = false;
                        guard.lan_url = None;
                        if matches!(guard.active_method, Some(RemoteConnectionMethod::Lan { .. })) {
                            guard.active_method = if guard.server_connected {
                                Some(RemoteConnectionMethod::OpenbitfunServer)
                            } else {
                                None
                            };
                        }
                    }
                    Some("openbitfun_server") => {
                        guard.server_connected = false;
                        guard.server_url = None;
                        if matches!(
                            guard.active_method,
                            Some(RemoteConnectionMethod::OpenbitfunServer)
                        ) {
                            guard.active_method = None;
                        }
                    }
                    _ => {
                        guard.lan_connected = false;
                        guard.lan_url = None;
                        guard.server_connected = false;
                        guard.server_url = None;
                        guard.active_method = None;
                        guard.bot_connected = None;
                    }
                }
                save_json_struct(&store.remote_connect_state_path(), &*guard)?;
                let status = build_remote_connect_status(&guard);
                drop(guard);

                events.emit(
                    REMOTE_CONNECT_STATUS_EVENT,
                    serde_json::to_value(&status).unwrap_or(Value::Null),
                );
                Ok(Value::Null)
            }
        });
    }

    // 7. remote_connect_status
    {
        let store = Arc::clone(&store);
        router.register("remote_connect_status", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let live = store.relay_bridge.snapshot().await;
                let guard = store.remote_connect.lock().await;
                let mut status = build_remote_connect_status(&guard);
                drop(guard);
                if live.connected {
                    status.relay_connected = true;
                    if live.relay_url.is_some() {
                        status.relay_url = live.relay_url.clone();
                    }
                    if let Some(official) = status
                        .connections
                        .iter_mut()
                        .find(|c| c.method == "openbitfun_server")
                    {
                        official.relay_connected = true;
                        if live.relay_url.is_some() {
                            official.relay_url = live.relay_url;
                        }
                    }
                }
                to_json_value(status)
            }
        });
    }

    // 8. remote_connect_set_allowed
    {
        let store = Arc::clone(&store);
        router.register("remote_connect_set_allowed", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let allowed = req
                    .get("allowed")
                    .and_then(Value::as_bool)
                    .ok_or_else(|| "Missing 'allowed' boolean parameter".to_string())?;
                store.relay_bridge.set_remote_control_allowed(allowed).await;
                let mut guard = store.remote_connect.lock().await;
                guard.remote_control_allowed = allowed;
                save_json_struct(&store.remote_connect_state_path(), &*guard)?;
                let status = build_remote_connect_status(&guard);
                drop(guard);

                events.emit(
                    REMOTE_CONNECT_STATUS_EVENT,
                    serde_json::to_value(&status).unwrap_or(Value::Null),
                );
                Ok(Value::Null)
            }
        });
    }

    // 9. account_login
    {
        let store = Arc::clone(&store);
        router.register("account_login", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                store.relay_bridge.attach_event_bus(events.clone());
                let requested_relay_url =
                    extract_str(req, &["relay_url", "relayUrl"]).map(str::to_string);

                let identity_path = store.base_dir.join("account_identity.json");
                let existing_user = fs::read_to_string(&identity_path)
                    .ok()
                    .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
                    .and_then(|v| {
                        v.get("me")
                            .and_then(|m| {
                                m.get("id")
                                    .or_else(|| m.get("login"))
                                    .and_then(Value::as_str)
                            })
                            .map(str::to_string)
                    });
                let explicit_user = extract_str(req, &["user_id", "userId", "username"])
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);

                // Prefer live Relay login when no offline override user_id was supplied.
                if explicit_user.is_none() {
                    if let Ok(live_user_id) = store
                        .relay_bridge
                        .login_live(requested_relay_url)
                        .await
                    {
                        let _ = store.relay_bridge.connect_devices().await;
                        return Ok(json!({ "user_id": live_user_id }));
                    }
                }

                let user_id = existing_user
                    .or(explicit_user)
                    .ok_or_else(|| {
                        "Not authenticated: sign in with GitHub account identity first".to_string()
                    })?;

                events.emit(
                    ACCOUNT_LOGIN_STATE_EVENT,
                    json!({ "logged_in": true, "user_id": user_id }),
                );
                Ok(json!({ "user_id": user_id }))
            }
        });
    }

    // 10. account_connect_devices
    {
        let store = Arc::clone(&store);
        router.register("account_connect_devices", move |_params, events| {
            let store = Arc::clone(&store);
            async move {
                store.relay_bridge.attach_event_bus(events.clone());
                if store.relay_bridge.is_authenticated().await {
                    let live = store.relay_bridge.connect_devices().await?;
                    return to_json_value(live);
                }
                let devices: Vec<OnlineDeviceInfo> = store
                    .load_account_devices()
                    .into_iter()
                    .filter(|d| d.online)
                    .map(|d| OnlineDeviceInfo {
                        device_id: d.device_id,
                        device_name: d.device_name,
                        device_alias: d.device_alias,
                        device_model: d.device_model,
                        device_os: d.device_os,
                        device_os_version: d.device_os_version,
                        device_kind: d.device_kind,
                        device_client_version: d.device_client_version,
                        client_version: d.client_version,
                        device_client_protocol: d.device_client_protocol,
                        client_protocol: d.client_protocol,
                        compatible: d.compatible,
                    })
                    .collect();
                events.emit(
                    ACCOUNT_DEVICE_PRESENCE_EVENT,
                    json!({ "devices": devices, "controllerOnly": false }),
                );
                to_json_value(devices)
            }
        });
    }

    // 11. account_online_devices
    {
        let store = Arc::clone(&store);
        router.register("account_online_devices", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                if let Some(live) = store.relay_bridge.online_devices_if_live().await {
                    return to_json_value(live);
                }
                let devices: Vec<OnlineDeviceInfo> = store
                    .load_account_devices()
                    .into_iter()
                    .filter(|d| d.online)
                    .map(|d| OnlineDeviceInfo {
                        device_id: d.device_id,
                        device_name: d.device_name,
                        device_alias: d.device_alias,
                        device_model: d.device_model,
                        device_os: d.device_os,
                        device_os_version: d.device_os_version,
                        device_kind: d.device_kind,
                        device_client_version: d.device_client_version,
                        client_version: d.client_version,
                        device_client_protocol: d.device_client_protocol,
                        client_protocol: d.client_protocol,
                        compatible: d.compatible,
                    })
                    .collect();
                to_json_value(devices)
            }
        });
    }

    // 12. account_execute_on_device
    {
        let store = Arc::clone(&store);
        router.register("account_execute_on_device", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let target_device_id =
                    require_str(req, &["targetDeviceId", "target_device_id"], "targetDeviceId")?;
                let content = require_str(req, &["content"], "content")?;
                let session_id = extract_str(req, &["sessionId", "session_id"]).map(str::to_string);
                let agent_type = extract_str(req, &["agentType", "agent_type"]).map(str::to_string);
                let workspace_path =
                    extract_str(req, &["workspacePath", "workspace_path"]).map(str::to_string);
                let self_dev = store.ensure_device_info();
                if target_device_id == self_dev.device_id {
                    events.emit(
                        "account://execute-on-device",
                        json!({
                            "targetDeviceId": target_device_id,
                            "sessionId": session_id,
                            "content": content,
                            "agentType": agent_type,
                            "workspacePath": workspace_path,
                        }),
                    );
                    return Ok(Value::Null);
                }
                if store
                    .relay_bridge
                    .execute_on_device_if_live(
                        &target_device_id,
                        session_id,
                        content,
                        agent_type,
                        workspace_path,
                    )
                    .await?
                {
                    return Ok(Value::Null);
                }
                Err(format!(
                    "Target device '{target_device_id}' is not connected to the relay"
                ))
            }
        });
    }

    // 13. account_list_devices
    {
        let store = Arc::clone(&store);
        router.register("account_list_devices", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                if let Some(live) = store.relay_bridge.list_devices_if_live().await? {
                    return to_json_value(live);
                }
                to_json_value(store.load_account_devices())
            }
        });
    }

    // 14. account_update_device_alias
    {
        let store = Arc::clone(&store);
        router.register("account_update_device_alias", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let device_id = require_str(req, &["device_id", "deviceId"], "device_id")?;
                let alias = extract_str(req, &["device_alias", "deviceAlias"])
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);

                let updated_live = store
                    .relay_bridge
                    .update_device_alias_if_live(&device_id, alias.as_deref())
                    .await?;

                let mut devices = store.load_account_devices();
                if let Some(target) = devices.iter_mut().find(|d| d.device_id == device_id) {
                    target.device_alias = alias.clone();
                    save_json_struct(&store.account_devices_path(), &devices)?;
                } else if !updated_live {
                    return Err(format!("Account device '{device_id}' not found"));
                }

                let mut self_dev = store.ensure_device_info();
                if self_dev.device_id == device_id {
                    self_dev.device_alias = alias;
                    let _ = save_json_struct(&store.device_identity_path(), &self_dev);
                }
                Ok(Value::Null)
            }
        });
    }

    // 15. account_relay_capabilities
    {
        let store = Arc::clone(&store);
        router.register("account_relay_capabilities", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                if let Some(caps) = store.relay_bridge.relay_capabilities_if_live().await? {
                    return to_json_value(caps);
                }
                Ok(json!([
                    "device_directory_v1",
                    "peer_attachment_status_v1",
                    "session_subscription_v1",
                    "host_stream_v1"
                ]))
            }
        });
    }

    // 16. account_delete_device
    {
        let store = Arc::clone(&store);
        router.register("account_delete_device", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let device_id = require_str(
                    req,
                    &["targetDeviceId", "target_device_id", "device_id", "deviceId"],
                    "targetDeviceId",
                )?;
                let _ = store.relay_bridge.delete_device_if_live(&device_id).await?;
                let mut devices = store.load_account_devices();
                devices.retain(|d| d.device_id != device_id);
                save_json_struct(&store.account_devices_path(), &devices)?;
                Ok(Value::Null)
            }
        });
    }

    // 17. account_device_rpc
    {
        let store = Arc::clone(&store);
        router.register("account_device_rpc", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let target_device_id =
                    require_str(req, &["targetDeviceId", "target_device_id"], "targetDeviceId")?;
                let command_json =
                    require_str(req, &["commandJson", "command_json"], "commandJson")?;
                let _: Value = serde_json::from_str(&command_json)
                    .map_err(|err| format!("Invalid commandJson payload: {err}"))?;
                let timeout_ms = req
                    .get("timeoutMs")
                    .or_else(|| req.get("timeout_ms"))
                    .and_then(Value::as_u64);
                if let Some(response) = store
                    .relay_bridge
                    .device_rpc_if_live(&target_device_id, &command_json, timeout_ms)
                    .await?
                {
                    return Ok(Value::String(response));
                }
                Err(format!(
                    "Device RPC target '{target_device_id}' is not connected to relay"
                ))
            }
        });
    }

    // 18. account_subscribe_session
    {
        let store = Arc::clone(&store);
        router.register("account_subscribe_session", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let target_device_id =
                    require_str(req, &["target_device_id", "targetDeviceId"], "target_device_id")?;
                let session_id =
                    require_str(req, &["session_id", "sessionId"], "session_id")?;
                if let Some(sub_id) = store
                    .relay_bridge
                    .subscribe_session_if_live(
                        target_device_id.clone(),
                        session_id.clone(),
                        events.clone(),
                    )
                    .await?
                {
                    return Ok(Value::String(sub_id));
                }

                let sub_id = format!("sub-{}", Uuid::new_v4().simple());
                store.session_subscriptions.lock().await.insert(
                    sub_id.clone(),
                    SessionSubscriptionRecord {
                        target_device_id,
                        session_id: session_id.clone(),
                    },
                );
                events.emit(
                    RELAY_SESSION_READY_EVENT,
                    json!({
                        "sessionId": session_id,
                        "hasMore": false,
                        "oldestSeq": 0,
                        "cursor": 0,
                        "historyBatches": false,
                        "live": false,
                        "subscriptionId": sub_id,
                    }),
                );
                Ok(Value::String(sub_id))
            }
        });
    }

    // 19. account_unsubscribe_session
    {
        let store = Arc::clone(&store);
        router.register("account_unsubscribe_session", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let sub_id =
                    require_str(req, &["subscription_id", "subscriptionId"], "subscription_id")?;
                let _ = store
                    .relay_bridge
                    .unsubscribe_session_if_live(&sub_id)
                    .await;
                store.session_subscriptions.lock().await.remove(&sub_id);
                Ok(Value::Null)
            }
        });
    }

    // 20. account_load_older_session
    {
        let store = Arc::clone(&store);
        router.register("account_load_older_session", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let sub_id =
                    require_str(req, &["subscription_id", "subscriptionId"], "subscription_id")?;
                if store
                    .relay_bridge
                    .load_older_session_if_live(&sub_id)
                    .await?
                {
                    return Ok(Value::Null);
                }
                let guard = store.session_subscriptions.lock().await;
                let record = guard
                    .get(&sub_id)
                    .ok_or_else(|| format!("Unknown session subscription '{sub_id}'"))?;
                let _ = (&record.target_device_id, &record.session_id);
                Ok(Value::Null)
            }
        });
    }
}

// ============================================================================
// Section 3: Dispatch (12 commands; dispatch_list_jobs & dispatch_list_targets are in flint_native.rs)
// ============================================================================

fn register_dispatch_commands(router: &mut DaemonRouter, store: Arc<RemoteSparkVoiceStore>) {
    // 1. dispatch_probe_target
    {
        let store = Arc::clone(&store);
        router.register("dispatch_probe_target", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let target_val = req
                    .get("target")
                    .ok_or_else(|| "Missing 'target' parameter".to_string())?;
                let target: DispatchTargetRequest = serde_json::from_value(target_val.clone())
                    .map_err(|err| format!("Invalid dispatch target: {err}"))?;

                let ai_models: Vec<String> = store
                    .config_store
                    .get_path(Some("ai.models"))
                    .await
                    .ok()
                    .and_then(|v| v.as_array().cloned())
                    .unwrap_or_default()
                    .into_iter()
                    .filter_map(|m| {
                        m.get("id")
                            .or_else(|| m.get("model_name"))
                            .and_then(Value::as_str)
                            .map(str::to_string)
                    })
                    .collect();

                match target {
                    DispatchTargetRequest::Local => Ok(json!({
                        "cliInstalled": true,
                        "cliPath": std::env::current_exe().ok().map(|p| p.to_string_lossy().into_owned()),
                        "os": std::env::consts::OS,
                        "arch": std::env::consts::ARCH,
                        "installSupported": true,
                        "protocol": {
                            "productId": "flint",
                            "dataNamespace": "flint",
                            "protocolVersion": 4,
                            "cliVersion": env!("CARGO_PKG_VERSION"),
                            "os": std::env::consts::OS,
                            "arch": std::env::consts::ARCH,
                            "capabilities": ["dispatch_v4", "usageReport", "readFile", "readFileChunk"],
                            "modelConfigured": !ai_models.is_empty(),
                            "availableModels": ai_models,
                            "modelCatalog": { "models": [], "defaultModel": null },
                        }
                    })),
                    DispatchTargetRequest::Ssh {
                        connection_id,
                        workspace_path,
                    } => {
                        let active = store.ssh_active.lock().await.get(&connection_id).cloned();
                        match active {
                            Some(conn) => Ok(json!({
                                "cliInstalled": true,
                                "os": conn.server_info.os_type,
                                "arch": "unknown",
                                "installSupported": true,
                                "protocol": {
                                    "productId": "flint",
                                    "dataNamespace": "flint",
                                    "protocolVersion": 4,
                                    "cliVersion": env!("CARGO_PKG_VERSION"),
                                    "os": conn.server_info.os_type,
                                    "arch": "unknown",
                                    "capabilities": ["dispatch_v4"],
                                    "modelConfigured": !ai_models.is_empty(),
                                    "availableModels": ai_models,
                                    "modelCatalog": { "models": [], "defaultModel": null },
                                    "workspace": {
                                        "path": workspace_path,
                                        "exists": true,
                                        "isDirectory": true,
                                        "isGitRepository": false,
                                    }
                                }
                            })),
                            None => Ok(json!({
                                "cliInstalled": false,
                                "os": "unknown",
                                "arch": "unknown",
                                "installSupported": false,
                                "protocolError": format!("SSH connection '{connection_id}' is not connected"),
                            })),
                        }
                    }
                    DispatchTargetRequest::Device {
                        device_id,
                        workspace_path,
                    } => {
                        let self_dev = store.ensure_device_info();
                        if device_id == self_dev.device_id {
                            let path = Path::new(&workspace_path);
                            Ok(json!({
                                "cliInstalled": true,
                                "os": std::env::consts::OS,
                                "arch": std::env::consts::ARCH,
                                "installSupported": true,
                                "protocol": {
                                    "productId": "flint",
                                    "dataNamespace": "flint",
                                    "protocolVersion": 4,
                                    "cliVersion": env!("CARGO_PKG_VERSION"),
                                    "os": std::env::consts::OS,
                                    "arch": std::env::consts::ARCH,
                                    "capabilities": ["dispatch_v4"],
                                    "modelConfigured": !ai_models.is_empty(),
                                    "availableModels": ai_models,
                                    "modelCatalog": { "models": [], "defaultModel": null },
                                    "workspace": {
                                        "path": workspace_path,
                                        "exists": path.exists(),
                                        "isDirectory": path.is_dir(),
                                        "isGitRepository": path.join(".git").exists(),
                                    }
                                }
                            }))
                        } else {
                            Ok(json!({
                                "cliInstalled": false,
                                "os": "unknown",
                                "arch": "unknown",
                                "installSupported": false,
                                "protocolError": format!("Device '{device_id}' is offline"),
                            }))
                        }
                    }
                }
            }
        });
    }

    // 2. dispatch_sync_model_config
    {
        let store = Arc::clone(&store);
        router.register("dispatch_sync_model_config", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let connection_id =
                    require_str(req, &["connectionId", "connection_id"], "connectionId")?;
                let connected = store.ssh_active.lock().await.contains_key(&connection_id);
                if !connected {
                    return Err(format!("SSH connection '{connection_id}' is not connected"));
                }
                Ok(Value::Null)
            }
        });
    }

    // 3. dispatch_submit
    {
        let store = Arc::clone(&store);
        router.register("dispatch_submit", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req: DispatchSubmitRequest = parse_request(&params)?;
                if req.job_id.trim().is_empty() {
                    return Err("Missing 'jobId' parameter".to_string());
                }
                if req.session_id.trim().is_empty() {
                    return Err("Missing 'sessionId' parameter".to_string());
                }
                let now = now_rfc3339();
                let (target, workspace_path) = match req.target {
                    DispatchTargetRequest::Local => (
                        DispatchTarget::Local,
                        req.source_workspace_path.clone().unwrap_or_default(),
                    ),
                    DispatchTargetRequest::Ssh {
                        connection_id,
                        workspace_path,
                    } => {
                        let display = store
                            .ssh_saved
                            .lock()
                            .await
                            .connections
                            .iter()
                            .find(|c| c.id == connection_id)
                            .map(|c| c.name.clone())
                            .unwrap_or_else(|| connection_id.clone());
                        (
                            DispatchTarget::Ssh {
                                connection_id,
                                workspace_path: workspace_path.clone(),
                                display_name: display,
                            },
                            workspace_path,
                        )
                    }
                    DispatchTargetRequest::Device {
                        device_id,
                        workspace_path,
                    } => {
                        let display = store
                            .load_account_devices()
                            .into_iter()
                            .find(|d| d.device_id == device_id)
                            .map(|d| d.device_alias.unwrap_or(d.device_name))
                            .unwrap_or_else(|| device_id.clone());
                        (
                            DispatchTarget::Device {
                                device_id,
                                workspace_path: workspace_path.clone(),
                                display_name: display,
                            },
                            workspace_path,
                        )
                    }
                };

                let prompt_preview: String = req.prompt.chars().take(160).collect();
                let record = OutboundDispatchRecord {
                    job_id: req.job_id.clone(),
                    target,
                    session_id: req.session_id.clone(),
                    source_workspace_path: req.source_workspace_path,
                    source_workspace_id: req.source_workspace_id,
                    baseline_worktree_id: None,
                    baseline_worktree_path: None,
                    baseline_project_workspace_path: None,
                    base_commit: req.base_ref,
                    branch: None,
                    remote_url: None,
                    synced_head_commit: None,
                    workspace_path,
                    prompt_preview,
                    title: req.title,
                    agent_type: Some(req.agent_type),
                    approval_policy: Some(req.approval_policy),
                    model: req.model,
                    reasoning_preset: req.reasoning_preset,
                    last_cursor: 1,
                    last_state: "queued".to_string(),
                    created_at: now.clone(),
                    updated_at: now.clone(),
                };

                {
                    let mut jobs = store.dispatch_jobs.lock().await;
                    jobs.retain(|j| j.job_id != record.job_id);
                    jobs.push(record);
                }
                store.persist_dispatch_jobs().await?;

                let mut log = store.load_dispatch_events_async(&req.job_id).await;
                log.events.push(json!({
                    "type": "jobState",
                    "timestamp": now,
                    "state": "queued",
                    "message": "Job submitted to daemon dispatch queue",
                }));
                store.save_dispatch_events_async(&req.job_id, log).await?;

                events.emit(
                    DISPATCH_JOB_UPDATED_EVENT,
                    json!({ "jobId": req.job_id, "state": "queued" }),
                );

                Ok(json!({
                    "accepted": true,
                    "jobId": req.job_id,
                    "sessionId": req.session_id,
                    "state": "queued",
                }))
            }
        });
    }

    // 4. dispatch_status
    {
        let store = Arc::clone(&store);
        router.register("dispatch_status", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let job_id = require_str(req, &["jobId", "job_id"], "jobId")?;
                let cursor = req.get("cursor").and_then(Value::as_u64).unwrap_or(0) as usize;
                let job = {
                    let jobs = store.dispatch_jobs.lock().await;
                    jobs.iter()
                        .find(|j| j.job_id == job_id)
                        .cloned()
                        .ok_or_else(|| format!("Dispatch job '{job_id}' not found"))?
                };
                let log = store.load_dispatch_events_async(&job_id).await;
                let total = log.events.len();
                let (slice, cursor_reset) = if cursor > total {
                    (log.events.clone(), true)
                } else {
                    (log.events[cursor..].to_vec(), false)
                };
                Ok(json!({
                    "state": job.last_state,
                    "cursor": total,
                    "events": slice,
                    "pendingPermissions": log.pending_permissions,
                    "cursorReset": cursor_reset,
                    "historyTruncated": false,
                    "eventLogComplete": true,
                    "omittedEventCount": 0,
                    "lastError": log.last_error,
                }))
            }
        });
    }

    // 5. dispatch_cancel
    {
        let store = Arc::clone(&store);
        router.register("dispatch_cancel", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let job_id = require_str(req, &["jobId", "job_id"], "jobId")?;
                let now = now_rfc3339();
                let (found, already_terminal) = {
                    let mut jobs = store.dispatch_jobs.lock().await;
                    if let Some(job) = jobs.iter_mut().find(|j| j.job_id == job_id) {
                        let terminal = matches!(
                            job.last_state.as_str(),
                            "succeeded" | "failed" | "cancelled"
                        );
                        if !terminal {
                            job.last_state = "cancelled".to_string();
                            job.updated_at = now.clone();
                        }
                        (true, terminal)
                    } else {
                        (false, false)
                    }
                };
                if !found || already_terminal {
                    return Ok(json!({ "cancelled": false }));
                }
                store.persist_dispatch_jobs().await?;

                let mut log = store.load_dispatch_events_async(&job_id).await;
                log.events.push(json!({
                    "type": "jobState",
                    "timestamp": now,
                    "state": "cancelled",
                    "message": "Cancelled by controller",
                }));
                log.pending_permissions.clear();
                store.save_dispatch_events_async(&job_id, log).await?;

                events.emit(
                    DISPATCH_JOB_UPDATED_EVENT,
                    json!({ "jobId": job_id, "state": "cancelled" }),
                );
                Ok(json!({ "cancelled": true }))
            }
        });
    }

    // 6. dispatch_sync_result
    {
        let store = Arc::clone(&store);
        router.register("dispatch_sync_result", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let job_id = require_str(req, &["jobId", "job_id"], "jobId")?;
                let job = {
                    let jobs = store.dispatch_jobs.lock().await;
                    jobs.iter()
                        .find(|j| j.job_id == job_id)
                        .cloned()
                        .ok_or_else(|| format!("Dispatch job '{job_id}' not found"))?
                };
                let base_commit = job
                    .base_commit
                    .clone()
                    .unwrap_or_else(|| "HEAD".to_string());
                let branch = job
                    .branch
                    .clone()
                    .unwrap_or_else(|| format!("dispatch/{job_id}"));
                Ok(json!({
                    "changed": false,
                    "branch": branch,
                    "baseCommit": base_commit,
                    "headCommit": base_commit,
                    "commitCount": 0,
                    "changes": [],
                    "truncatedChanges": false,
                    "baselineWorktreePath": job.baseline_worktree_path,
                    "syncedHeadCommit": job.synced_head_commit,
                }))
            }
        });
    }

    // 7. dispatch_answer
    {
        let store = Arc::clone(&store);
        router.register("dispatch_answer", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let job_id = require_str(req, &["jobId", "job_id"], "jobId")?;
                let request_id = require_str(req, &["requestId", "request_id"], "requestId")?;
                let reply = require_str(req, &["reply"], "reply")?;
                let feedback = extract_str(req, &["feedback"]).map(str::to_string);
                let mut log = store.load_dispatch_events_async(&job_id).await;
                let before = log.pending_permissions.len();
                log.pending_permissions.retain(|p| {
                    p.get("requestId")
                        .or_else(|| p.get("id"))
                        .and_then(Value::as_str)
                        != Some(request_id.as_str())
                });
                let resolved = log.pending_permissions.len() < before;
                log.events.push(json!({
                    "type": "audit",
                    "timestamp": now_rfc3339(),
                    "action": "permission_reply",
                    "details": {
                        "requestId": request_id,
                        "reply": reply,
                        "feedback": feedback,
                        "resolved": resolved,
                    }
                }));
                store.save_dispatch_events_async(&job_id, log).await?;
                Ok(json!({ "resolved": resolved }))
            }
        });
    }

    // 8. dispatch_append
    {
        let store = Arc::clone(&store);
        router.register("dispatch_append", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let job_id = require_str(req, &["jobId", "job_id"], "jobId")?;
                let content = require_str(req, &["content"], "content")?;
                let message_id = extract_str(req, &["messageId", "message_id"])
                    .map(str::to_string)
                    .unwrap_or_else(|| Uuid::new_v4().to_string());
                let exists = store
                    .dispatch_jobs
                    .lock()
                    .await
                    .iter()
                    .any(|j| j.job_id == job_id);
                if !exists {
                    return Err(format!("Dispatch job '{job_id}' not found"));
                }
                let mut log = store.load_dispatch_events_async(&job_id).await;
                log.events.push(json!({
                    "type": "audit",
                    "timestamp": now_rfc3339(),
                    "action": "append_message",
                    "details": {
                        "messageId": message_id,
                        "content": content,
                    }
                }));
                store.save_dispatch_events_async(&job_id, log).await?;
                Ok(json!({ "accepted": true, "messageId": message_id }))
            }
        });
    }

    // 9. dispatch_continue
    {
        let store = Arc::clone(&store);
        router.register("dispatch_continue", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let job_id = require_str(req, &["jobId", "job_id"], "jobId")?;
                let turn_id = require_str(req, &["turnId", "turn_id"], "turnId")?;
                let prompt = require_str(req, &["prompt"], "prompt")?;
                let now = now_rfc3339();
                let session_id = {
                    let mut jobs = store.dispatch_jobs.lock().await;
                    let job = jobs
                        .iter_mut()
                        .find(|j| j.job_id == job_id)
                        .ok_or_else(|| format!("Dispatch job '{job_id}' not found"))?;
                    if let Some(model) = extract_str(req, &["model"]) {
                        job.model = Some(model.to_string());
                    }
                    if let Some(preset) = extract_str(req, &["reasoningPreset", "reasoning_preset"]) {
                        job.reasoning_preset = if preset == "auto" {
                            None
                        } else {
                            Some(preset.to_string())
                        };
                    }
                    if let Some(policy) = extract_str(req, &["approvalPolicy", "approval_policy"]) {
                        job.approval_policy = Some(policy.to_string());
                    }
                    job.last_state = "queued".to_string();
                    job.updated_at = now.clone();
                    job.session_id.clone()
                };
                store.persist_dispatch_jobs().await?;

                let mut log = store.load_dispatch_events_async(&job_id).await;
                log.events.push(json!({
                    "type": "audit",
                    "timestamp": now.clone(),
                    "action": "continue_turn",
                    "details": { "turnId": turn_id, "promptPreview": prompt.chars().take(120).collect::<String>() }
                }));
                log.events.push(json!({
                    "type": "jobState",
                    "timestamp": now,
                    "state": "queued",
                }));
                store.save_dispatch_events_async(&job_id, log).await?;

                events.emit(
                    DISPATCH_JOB_UPDATED_EVENT,
                    json!({ "jobId": job_id, "state": "queued" }),
                );
                Ok(json!({
                    "accepted": true,
                    "jobId": job_id,
                    "sessionId": session_id,
                    "turnId": turn_id,
                    "state": "queued",
                }))
            }
        });
    }

    // 10. dispatch_query
    {
        let store = Arc::clone(&store);
        router.register("dispatch_query", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let job_id = require_str(req, &["jobId", "job_id"], "jobId")?;
                let kind = require_str(req, &["kind"], "kind")?;
                let job = {
                    let jobs = store.dispatch_jobs.lock().await;
                    jobs.iter()
                        .find(|j| j.job_id == job_id)
                        .cloned()
                        .ok_or_else(|| format!("Dispatch job '{job_id}' not found"))?
                };

                match kind.as_str() {
                    "usageReport" => Ok(json!({
                        "kind": "usageReport",
                        "report": {
                            "totalTokens": 0,
                            "promptTokens": 0,
                            "completionTokens": 0,
                            "turns": 0,
                        }
                    })),
                    "readFile" => {
                        let file_path = require_str(req, &["filePath", "file_path"], "filePath")?;
                        let full = if Path::new(&file_path).is_absolute() {
                            PathBuf::from(&file_path)
                        } else {
                            resolve_safe_relative_path(Path::new(&job.workspace_path), &file_path)?
                        };
                        let full_for_task = full.clone();
                        let content = tokio::task::spawn_blocking(move || {
                            fs::read_to_string(&full_for_task).map_err(|err| {
                                format!("Failed to read '{}': {err}", full_for_task.display())
                            })
                        })
                        .await
                        .map_err(|err| format!("Dispatch readFile task failed: {err}"))??;
                        Ok(json!({
                            "kind": "readFile",
                            "jobId": job.job_id,
                            "sessionId": job.session_id,
                            "filePath": file_path,
                            "content": content,
                        }))
                    }
                    "readFileChunk" => {
                        let file_path = require_str(req, &["filePath", "file_path"], "filePath")?;
                        let chunk = req.get("fileChunk").unwrap_or(&Value::Null);
                        let offset = chunk.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
                        let limit = chunk
                            .get("limit")
                            .and_then(Value::as_u64)
                            .unwrap_or(65_536)
                            .min(4 * 1024 * 1024) as usize;
                        let full = if Path::new(&file_path).is_absolute() {
                            PathBuf::from(&file_path)
                        } else {
                            resolve_safe_relative_path(Path::new(&job.workspace_path), &file_path)?
                        };
                        let full_for_task = full.clone();
                        let bytes = tokio::task::spawn_blocking(move || {
                            fs::read(&full_for_task).map_err(|err| {
                                format!("Failed to read '{}': {err}", full_for_task.display())
                            })
                        })
                        .await
                        .map_err(|err| format!("Dispatch readFileChunk task failed: {err}"))??;
                        let total_size = bytes.len();
                        let start = offset.min(total_size);
                        let end = start.saturating_add(limit).min(total_size);
                        let slice = &bytes[start..end];
                        let revision = sha256_hex(&bytes);
                        let name = full
                            .file_name()
                            .and_then(|n| n.to_str())
                            .unwrap_or(&file_path)
                            .to_string();
                        Ok(json!({
                            "kind": "readFileChunk",
                            "jobId": job.job_id,
                            "sessionId": job.session_id,
                            "filePath": file_path,
                            "name": name,
                            "mimeType": "application/octet-stream",
                            "totalSize": total_size,
                            "offset": start,
                            "chunkSize": slice.len(),
                            "contentBase64": base64_encode(slice),
                            "revision": revision,
                        }))
                    }
                    other => Err(format!("Unsupported dispatch query kind: '{other}'")),
                }
            }
        });
    }

    // 11. dispatch_load_transcript
    {
        let store = Arc::clone(&store);
        router.register("dispatch_load_transcript", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let job_id = require_str(req, &["jobId", "job_id"], "jobId")?;
                let path = store.dispatch_transcript_path(&job_id);
                if !path.is_file() {
                    return Ok(Value::Null);
                }
                let raw = fs::read_to_string(&path)
                    .map_err(|err| format!("Failed to read dispatch transcript: {err}"))?;
                let val: Value = serde_json::from_str(&raw)
                    .map_err(|err| format!("Corrupt dispatch transcript: {err}"))?;
                Ok(val)
            }
        });
    }

    // 12. dispatch_save_transcript
    {
        let store = Arc::clone(&store);
        router.register("dispatch_save_transcript", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let job_id = require_str(req, &["jobId", "job_id"], "jobId")?;
                let path = store.dispatch_transcript_path(&job_id);
                let transcript = req.get("transcript").cloned().unwrap_or(Value::Null);
                if transcript.is_null() {
                    if path.exists() {
                        let _ = fs::remove_file(&path);
                    }
                    return Ok(Value::Bool(true));
                }
                let serialized = serde_json::to_vec(&transcript)
                    .map_err(|err| format!("Failed to serialize transcript: {err}"))?;
                if serialized.len() > DISPATCH_TRANSCRIPT_MAX_BYTES {
                    return Ok(Value::Bool(false));
                }
                atomic_write_json(&path, &transcript)?;
                Ok(Value::Bool(true))
            }
        });
    }
}

// ============================================================================
// Section 4: Voice Input & Vocabulary (11 commands)
// ============================================================================

fn voice_model_ready_on_disk(voice_root: &Path, model_id: &str) -> bool {
    let dir = voice_root.join("models").join(model_id);
    dir.is_dir()
        && fs::read_dir(&dir)
            .ok()
            .is_some_and(|mut it| it.next().is_some())
}

fn voice_runtime_ready_on_disk(voice_root: &Path) -> bool {
    let bin_name = if cfg!(target_os = "windows") {
        "sherpa-onnx-offline.exe"
    } else {
        "sherpa-onnx-offline"
    };
    voice_root.join("runtime").join(bin_name).is_file()
}

fn register_voice_commands(router: &mut DaemonRouter, store: Arc<RemoteSparkVoiceStore>) {
    // 1. flint_voice_get_catalog
    {
        let store = Arc::clone(&store);
        router.register("flint_voice_get_catalog", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let platform_id = current_voice_platform_id();
                let voice_root = store.voice_root_dir();
                let runtime_ready = voice_runtime_ready_on_disk(&voice_root);
                let preps = store.voice_preparations.lock().await;

                let models: Vec<VoiceLocalModelStatus> = VOICE_CATALOG_MODELS
                    .iter()
                    .map(|spec| {
                        let preparation = if let Some(state) = preps.get(spec.id) {
                            state.clone()
                        } else if voice_model_ready_on_disk(&voice_root, spec.id) {
                            VoicePreparationState {
                                phase: "ready".to_string(),
                                step: None,
                                resource: None,
                                completed_bytes: spec.download_bytes,
                                total_bytes: spec.download_bytes,
                                source: None,
                                error: None,
                            }
                        } else {
                            VoicePreparationState {
                                phase: "unprepared".to_string(),
                                step: None,
                                resource: None,
                                completed_bytes: 0,
                                total_bytes: spec.download_bytes,
                                source: None,
                                error: None,
                            }
                        };
                        VoiceLocalModelStatus {
                            id: spec.id.to_string(),
                            name: spec.name.to_string(),
                            engine: spec.engine.to_string(),
                            languages: spec.languages.iter().map(|s| (*s).to_string()).collect(),
                            ram_hint: spec.ram_hint.to_string(),
                            description: spec.description.to_string(),
                            recommended: spec.recommended,
                            download_bytes: spec.download_bytes,
                            preparation,
                        }
                    })
                    .collect();

                to_json_value(VoiceCatalogResponse {
                    supported: platform_id.is_some(),
                    platform_id: platform_id.map(str::to_string),
                    runtime_ready,
                    models,
                    max_audio_seconds: VOICE_MAX_AUDIO_SECONDS,
                    max_audio_bytes: VOICE_MAX_AUDIO_BYTES,
                })
            }
        });
    }

    // 2. flint_voice_prepare_model
    {
        let store = Arc::clone(&store);
        router.register("flint_voice_prepare_model", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let model_id = require_str(req, &["modelId", "model_id"], "modelId")?;
                let source = extract_str(req, &["downloadSource", "download_source"])
                    .unwrap_or("auto")
                    .to_string();
                let spec = VOICE_CATALOG_MODELS
                    .iter()
                    .find(|m| m.id == model_id)
                    .ok_or_else(|| format!("Unknown voice model '{model_id}'"))?;

                let voice_root = store.voice_root_dir();
                let state = if voice_model_ready_on_disk(&voice_root, spec.id) {
                    VoicePreparationState {
                        phase: "ready".to_string(),
                        step: None,
                        resource: None,
                        completed_bytes: spec.download_bytes,
                        total_bytes: spec.download_bytes,
                        source: Some(source),
                        error: None,
                    }
                } else {
                    VoicePreparationState {
                        phase: "failed".to_string(),
                        step: Some("model".to_string()),
                        resource: Some(spec.id.to_string()),
                        completed_bytes: 0,
                        total_bytes: spec.download_bytes,
                        source: Some(source),
                        error: Some(
                            "Offline local voice model downloader is unavailable in standalone flint-daemon; place model files in voice/models or configure cloud ASR"
                                .to_string(),
                        ),
                    }
                };
                store
                    .voice_preparations
                    .lock()
                    .await
                    .insert(spec.id.to_string(), state.clone());
                events.emit(
                    VOICE_PREPARATION_PROGRESS_EVENT,
                    json!({ "modelId": spec.id, "preparation": state }),
                );
                to_json_value(state)
            }
        });
    }

    // 3. flint_voice_cancel_download
    {
        let store = Arc::clone(&store);
        router.register("flint_voice_cancel_download", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let model_id = require_str(req, &["modelId", "model_id"], "modelId")?;
                let total_bytes = VOICE_CATALOG_MODELS
                    .iter()
                    .find(|m| m.id == model_id)
                    .map(|m| m.download_bytes)
                    .unwrap_or(0);
                let state = VoicePreparationState {
                    phase: "cancelled".to_string(),
                    step: None,
                    resource: None,
                    completed_bytes: 0,
                    total_bytes,
                    source: None,
                    error: None,
                };
                store
                    .voice_preparations
                    .lock()
                    .await
                    .insert(model_id.clone(), state.clone());
                events.emit(
                    VOICE_PREPARATION_PROGRESS_EVENT,
                    json!({ "modelId": model_id, "preparation": state }),
                );
                Ok(Value::Null)
            }
        });
    }

    // 4. flint_voice_remove_model
    {
        let store = Arc::clone(&store);
        router.register("flint_voice_remove_model", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let model_id = require_str(req, &["modelId", "model_id"], "modelId")?;
                let safe_id = sanitize_path_component(&model_id);
                let model_dir = store.voice_root_dir().join("models").join(safe_id);
                if model_dir.exists() {
                    fs::remove_dir_all(&model_dir)
                        .map_err(|err| format!("Failed to remove voice model '{model_id}': {err}"))?;
                }
                store.voice_preparations.lock().await.remove(&model_id);
                Ok(Value::Null)
            }
        });
    }

    // 5. flint_voice_transcribe
    {
        let store = Arc::clone(&store);
        router.register("flint_voice_transcribe", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let wav_base64 = require_str(req, &["wavBase64", "wav_base64"], "wavBase64")?;
                let decoded_len = base64_decoded_len(&wav_base64)?;
                if decoded_len == 0 {
                    return Err("Audio payload is empty".to_string());
                }
                if decoded_len > VOICE_MAX_AUDIO_BYTES {
                    return Err(format!(
                        "Audio payload exceeds maximum size of {} bytes",
                        VOICE_MAX_AUDIO_BYTES
                    ));
                }
                let model_id = extract_str(req, &["modelId", "model_id"])
                    .unwrap_or("sensevoice-small-int8");
                let provider = extract_str(req, &["provider"]).unwrap_or("local");
                let _pcm_seconds = decoded_len.saturating_sub(44) as f64 / 32_000.0;
                let voice_root = store.voice_root_dir();
                if provider == "local"
                    && (!voice_runtime_ready_on_disk(&voice_root)
                        || !voice_model_ready_on_disk(&voice_root, model_id))
                {
                    return Err(format!(
                        "Local voice model '{model_id}' is not prepared; prepare the model or configure a cloud ASR provider"
                    ));
                }
                Err(format!(
                    "Voice transcription provider '{provider}' requires active ASR engine invocation"
                ))
            }
        });
    }

    // 6. flint_voice_test_cloud
    {
        router.register("flint_voice_test_cloud", move |params, _events| async move {
            let started = Instant::now();
            let req = unwrap_request(&params);
            let base_url = extract_str(req, &["baseUrl", "base_url"])
                .unwrap_or("")
                .trim();
            let api_key = extract_str(req, &["apiKey", "api_key"])
                .unwrap_or("")
                .trim();

            if !(base_url.starts_with("http://") || base_url.starts_with("https://")) {
                return to_json_value(VoiceCloudTestResponse {
                    success: false,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                    message: "Base URL must start with http:// or https://".to_string(),
                });
            }
            if api_key.is_empty() {
                return to_json_value(VoiceCloudTestResponse {
                    success: false,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                    message: "API key is required".to_string(),
                });
            }
            to_json_value(VoiceCloudTestResponse {
                success: true,
                elapsed_ms: started.elapsed().as_millis() as u64,
                message: format!("Cloud ASR endpoint '{base_url}' configuration is valid"),
            })
        });
    }

    // 7. flint_voice_correct
    {
        let store = Arc::clone(&store);
        router.register("flint_voice_correct", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let started = Instant::now();
                let req = unwrap_request(&params);
                let text = extract_str(req, &["text"]).unwrap_or("").to_string();
                let model_name = extract_str(req, &["modelId", "model_id"])
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("vocabulary-rules")
                    .to_string();
                let vocab = store.load_voice_vocab();
                let mut current = text;
                let mut changes = Vec::new();

                for entry in &vocab.terms {
                    for alias in &entry.aliases {
                        let (next, changed) =
                            replace_case_insensitive(&current, alias, &entry.term);
                        if changed {
                            current = next;
                            changes.push(VoiceCorrectionChange {
                                from: alias.clone(),
                                to: entry.term.clone(),
                                in_vocabulary: true,
                            });
                        }
                    }
                }

                to_json_value(VoiceCorrectResponse {
                    text: current,
                    changes,
                    model_name,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                })
            }
        });
    }

    // 8. flint_voice_vocab_list
    {
        let store = Arc::clone(&store);
        router.register("flint_voice_vocab_list", move |_params, _events| {
            let store = Arc::clone(&store);
            async move { to_json_value(store.load_voice_vocab()) }
        });
    }

    // 9. flint_voice_vocab_add
    {
        let store = Arc::clone(&store);
        router.register("flint_voice_vocab_add", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let raw_entries = req
                    .get("entries")
                    .and_then(Value::as_array)
                    .ok_or_else(|| "Missing 'entries' array parameter".to_string())?;

                let mut snapshot = store.load_voice_vocab();
                let mut added = 0usize;
                let mut merged = 0usize;

                for item in raw_entries {
                    let Some(raw_term) = item.get("term").and_then(Value::as_str) else {
                        continue;
                    };
                    let Some(term) = normalize_vocab_term(raw_term) else {
                        continue;
                    };
                    let raw_aliases: Vec<String> = item
                        .get("aliases")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(Value::as_str)
                                .map(str::to_string)
                                .collect()
                        })
                        .unwrap_or_default();
                    let source = item
                        .get("source")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("manual")
                        .to_string();

                    let key = term.to_ascii_lowercase();
                    let aliases = normalize_vocab_aliases(&raw_aliases, &key);

                    if let Some(existing) = snapshot
                        .terms
                        .iter_mut()
                        .find(|e| e.term.to_ascii_lowercase() == key)
                    {
                        let mut changed = false;
                        for alias in aliases {
                            let alias_key = alias.to_ascii_lowercase();
                            if !existing
                                .aliases
                                .iter()
                                .any(|a| a.to_ascii_lowercase() == alias_key)
                                && existing.aliases.len() < VOICE_MAX_ALIASES
                            {
                                existing.aliases.push(alias);
                                changed = true;
                            }
                        }
                        if changed {
                            merged += 1;
                        }
                    } else if snapshot.terms.len() < VOICE_MAX_TERMS {
                        snapshot.terms.push(VoiceVocabularyEntry {
                            term,
                            aliases,
                            source,
                            added_at: now_rfc3339(),
                        });
                        added += 1;
                    }
                }

                store.save_voice_vocab(&snapshot.terms)?;
                to_json_value(VoiceVocabAddResponse {
                    vocabulary: snapshot,
                    added,
                    merged,
                })
            }
        });
    }

    // 10. flint_voice_vocab_remove
    {
        let store = Arc::clone(&store);
        router.register("flint_voice_vocab_remove", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let term = require_str(req, &["term"], "term")?;
                let key = term.to_ascii_lowercase();
                let mut snapshot = store.load_voice_vocab();
                snapshot
                    .terms
                    .retain(|entry| entry.term.to_ascii_lowercase() != key);
                store.save_voice_vocab(&snapshot.terms)?;
                to_json_value(snapshot)
            }
        });
    }

    // 11. flint_voice_vocab_scan_workspace
    {
        router.register("flint_voice_vocab_scan_workspace", move |params, _events| async move {
            let req = unwrap_request(&params);
            let workspace_path =
                require_str(req, &["workspacePath", "workspace_path"], "workspacePath")?;
            let limit = req
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(24)
                .clamp(1, 200) as usize;
            let terms = scan_workspace_vocab_terms(Path::new(&workspace_path), limit);
            Ok(json!({ "terms": terms }))
        });
    }
}

// ============================================================================
// Section 5: Spark Apps / Runtime / Agent / PiP / Export (26 commands)
// ============================================================================

fn capture_spark_snapshot_impl(
    spark_dir: &Path,
    spark_id: &str,
    reason: &str,
) -> Result<SparkSnapshotVersion, String> {
    if !spark_dir.is_dir() {
        return Err(format!("Spark '{spark_id}' directory does not exist"));
    }
    let snapshots_dir = spark_dir.join("snapshots");
    fs::create_dir_all(&snapshots_dir)
        .map_err(|err| format!("Failed to create snapshots dir: {err}"))?;

    let mut existing_rev = 0u32;
    if let Ok(entries) = fs::read_dir(&snapshots_dir) {
        for entry in entries.flatten() {
            let meta_path = entry.path().join("meta.json");
            if let Ok(raw) = fs::read_to_string(&meta_path) {
                if let Ok(ver) = serde_json::from_str::<SparkSnapshotVersion>(&raw) {
                    existing_rev = existing_rev.max(ver.revision);
                }
            }
        }
    }

    let revision = existing_rev + 1;
    let version_id = format!("v{revision}-{}", &Uuid::new_v4().simple().to_string()[..8]);
    let snap_dir = snapshots_dir.join(&version_id);
    let files_dir = snap_dir.join("files");
    fs::create_dir_all(&files_dir)
        .map_err(|err| format!("Failed to create snapshot files dir: {err}"))?;

    let collected = collect_spark_files(spark_dir)?;
    let mut files = Vec::with_capacity(collected.len());
    let mut total_bytes = 0u64;
    let mut hash_input = String::new();

    for (rel, full_path, bytes) in collected {
        let data = fs::read(&full_path)
            .map_err(|err| format!("Failed to read spark file '{rel}': {err}"))?;
        let digest = sha256_hex(&data);
        let dest = resolve_safe_relative_path(&files_dir, &rel)?;
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent)
                .map_err(|err| format!("Failed to create snapshot parent dir: {err}"))?;
        }
        fs::write(&dest, &data)
            .map_err(|err| format!("Failed to store snapshot file '{rel}': {err}"))?;
        total_bytes = total_bytes.saturating_add(bytes);
        hash_input.push_str(&rel);
        hash_input.push(':');
        hash_input.push_str(&digest);
        hash_input.push('\n');
        files.push(SparkSnapshotFile {
            path: rel,
            sha256: digest,
            bytes,
            mode: 0o644,
        });
    }

    let version = SparkSnapshotVersion {
        version_id: version_id.clone(),
        spark_id: spark_id.to_string(),
        revision,
        reason: reason.to_string(),
        content_hash: sha256_hex(hash_input.as_bytes()),
        created_at_ms: now_ms(),
        files,
        omitted: Vec::new(),
        total_bytes,
    };
    save_json_struct(&snap_dir.join("meta.json"), &version)?;
    Ok(version)
}

fn register_spark_commands(router: &mut DaemonRouter, store: Arc<RemoteSparkVoiceStore>) {
    // 1. flint_spark_get
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_get", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let spark_id = require_str(req, &["sparkId", "spark_id", "appId", "id"], "sparkId")?;
                let _lock = store.spark_lock.lock().await;
                let record = store.load_spark_record(&spark_id)?;
                to_json_value(record)
            }
        });
    }

    // 2. flint_spark_create
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_create", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let name = require_str(req, &["name"], "name")?;
                let description = extract_str(req, &["description"]).unwrap_or("").to_string();
                let icon = extract_str(req, &["icon"])
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("sparkles")
                    .to_string();
                let category = extract_str(req, &["category"])
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("utility")
                    .to_string();
                let tags: Vec<String> = req
                    .get("tags")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .map(str::to_string)
                            .collect()
                    })
                    .unwrap_or_default();
                let source: SparkSource = req
                    .get("source")
                    .cloned()
                    .map(serde_json::from_value)
                    .transpose()
                    .map_err(|err| format!("Invalid spark source: {err}"))?
                    .unwrap_or_default();
                let permissions = req.get("permissions").cloned().unwrap_or_else(|| json!({}));
                let chrome = req.get("chrome").cloned();
                let ai_context = req
                    .get("ai_context")
                    .or_else(|| req.get("aiContext"))
                    .cloned();

                let _lock = store.spark_lock.lock().await;
                let id = extract_str(req, &["id", "sparkId", "spark_id"])
                    .filter(|s| validate_spark_id(s))
                    .map(str::to_string)
                    .unwrap_or_else(|| slugify_spark_id(&name));
                let now = now_ms();
                let content_hash = compute_spark_content_hash(&source);
                let compiled_html = compile_spark_html(&source);
                let record = SparkRecord {
                    id: id.clone(),
                    name,
                    description,
                    icon,
                    category,
                    tags,
                    version: 1,
                    created_at: now,
                    updated_at: now,
                    permissions,
                    chrome,
                    runtime: Some(SparkRuntimeState {
                        source_revision: "rev-1".to_string(),
                        content_hash,
                        deps_revision: "deps-1".to_string(),
                        deps_dirty: false,
                        worker_restart_required: false,
                        ui_recompile_required: false,
                    }),
                    runtime_profile: Some("compatibility".to_string()),
                    i18n: None,
                    display_name: None,
                    spark_surfaces: None,
                    source,
                    compiled_html,
                    ai_context,
                };
                store.save_spark_record(&record)?;
                let payload = json!({ "id": id, "sparkId": id, "action": "created" });
                events.emit(SPARKS_CHANGED_EVENT, payload.clone());
                events.emit(SPARK_CREATED_EVENT, payload);
                to_json_value(record)
            }
        });
    }

    // 3. flint_spark_update
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_update", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let spark_id = require_str(req, &["sparkId", "spark_id", "id"], "sparkId")?;
                let _lock = store.spark_lock.lock().await;
                let mut record = store.load_spark_record(&spark_id)?;

                if let Some(name) = extract_str(req, &["name"]) {
                    record.name = name.to_string();
                }
                if let Some(desc) = extract_str(req, &["description"]) {
                    record.description = desc.to_string();
                }
                if let Some(icon) = extract_str(req, &["icon"]) {
                    record.icon = icon.to_string();
                }
                if let Some(cat) = extract_str(req, &["category"]) {
                    record.category = cat.to_string();
                }
                if let Some(tags) = req.get("tags").and_then(Value::as_array) {
                    record.tags = tags
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect();
                }
                if let Some(src_val) = req.get("source") {
                    record.source = serde_json::from_value(src_val.clone())
                        .map_err(|err| format!("Invalid spark source: {err}"))?;
                }
                if let Some(perms) = req.get("permissions") {
                    record.permissions = perms.clone();
                }
                if let Some(chrome) = req.get("chrome") {
                    record.chrome = Some(chrome.clone());
                }

                let source_or_perms_changed =
                    req.get("source").is_some() || req.get("permissions").is_some();
                record.version = record.version.saturating_add(1);
                record.updated_at = now_ms();
                record.compiled_html = compile_spark_html(&record.source);
                let hash = compute_spark_content_hash(&record.source);
                record.runtime = Some(SparkRuntimeState {
                    source_revision: format!("rev-{}", record.version),
                    content_hash: hash,
                    deps_revision: format!("deps-{}", record.version),
                    deps_dirty: false,
                    worker_restart_required: source_or_perms_changed,
                    ui_recompile_required: false,
                });

                store.save_spark_record(&record)?;
                drop(_lock);
                if source_or_perms_changed {
                    let _ = store
                        .spark_runtime
                        .worker_stop(&spark_id, "pending-restart", &events)
                        .await;
                }
                let payload = json!({ "id": spark_id, "sparkId": spark_id, "action": "updated" });
                events.emit(SPARKS_CHANGED_EVENT, payload.clone());
                events.emit(SPARK_UPDATED_EVENT, payload);
                to_json_value(record)
            }
        });
    }

    // 4. flint_spark_delete
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_delete", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let spark_id = require_str(req, &["sparkId", "spark_id", "id"], "sparkId")?;
                store.spark_runtime.cancel_spark_streams(&spark_id);
                let _ = store
                    .spark_runtime
                    .worker_stop(&spark_id, "spark-deleted", &events)
                    .await;
                let _lock = store.spark_lock.lock().await;
                let dir = store.spark_dir(&spark_id)?;
                if dir.exists() {
                    fs::remove_dir_all(&dir)
                        .map_err(|err| format!("Failed to delete spark '{spark_id}': {err}"))?;
                }
                let payload = json!({ "id": spark_id, "sparkId": spark_id, "action": "deleted" });
                events.emit(SPARKS_CHANGED_EVENT, payload.clone());
                events.emit(SPARK_DELETED_EVENT, payload);
                Ok(Value::Null)
            }
        });
    }

    // 5. flint_spark_manage
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_manage", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let op = require_str(req, &["op"], "op")?;
                match op.as_str() {
                    "runtimeStatus" => {
                        let status = store.spark_runtime.runtime_status().await;
                        to_json_value(status)
                    }
                    "rename" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let display_name = extract_str(req, &["displayName", "display_name"])
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string);
                        let _lock = store.spark_lock.lock().await;
                        let mut record = store.load_spark_record(&spark_id)?;
                        record.display_name = display_name;
                        record.updated_at = now_ms();
                        store.save_spark_record(&record)?;
                        let payload =
                            json!({ "id": spark_id, "sparkId": spark_id, "action": "renamed" });
                        events.emit(SPARKS_CHANGED_EVENT, payload.clone());
                        events.emit(SPARK_UPDATED_EVENT, payload);
                        Ok(record.to_meta_value())
                    }
                    "setIcon" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let icon = require_str(req, &["icon"], "icon")?;
                        let _lock = store.spark_lock.lock().await;
                        let mut record = store.load_spark_record(&spark_id)?;
                        record.icon = icon;
                        record.updated_at = now_ms();
                        store.save_spark_record(&record)?;
                        let payload =
                            json!({ "id": spark_id, "sparkId": spark_id, "action": "iconUpdated" });
                        events.emit(SPARKS_CHANGED_EVENT, payload.clone());
                        events.emit(SPARK_UPDATED_EVENT, payload);
                        Ok(record.to_meta_value())
                    }
                    "versions" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let _lock = store.spark_lock.lock().await;
                        let versions_dir = store.spark_dir(&spark_id)?.join("versions");
                        let mut versions = Vec::new();
                        if let Ok(entries) = fs::read_dir(&versions_dir) {
                            for entry in entries.flatten() {
                                if let Some(stem) = entry.path().file_stem().and_then(|s| s.to_str())
                                {
                                    if let Ok(v) = stem.parse::<u32>() {
                                        versions.push(v);
                                    }
                                }
                            }
                        }
                        versions.sort_unstable();
                        to_json_value(versions)
                    }
                    "rollback" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let target_ver = req
                            .get("version")
                            .and_then(Value::as_u64)
                            .ok_or_else(|| "Missing 'version' parameter".to_string())?
                            as u32;
                        let _lock = store.spark_lock.lock().await;
                        let ver_path = store
                            .spark_dir(&spark_id)?
                            .join("versions")
                            .join(format!("{target_ver}.json"));
                        let raw = fs::read_to_string(&ver_path).map_err(|err| {
                            format!("Spark '{spark_id}' version {target_ver} not found: {err}")
                        })?;
                        let mut restored: SparkRecord = serde_json::from_str(&raw)
                            .map_err(|err| format!("Failed to parse spark version: {err}"))?;
                        let current = store.load_spark_record(&spark_id)?;
                        restored.version = current.version.saturating_add(1);
                        restored.updated_at = now_ms();
                        restored.compiled_html = compile_spark_html(&restored.source);
                        store.save_spark_record(&restored)?;
                        drop(_lock);
                        let _ = store
                            .spark_runtime
                            .worker_stop(&spark_id, "pending-restart", &events)
                            .await;
                        let payload = json!({
                            "id": spark_id,
                            "sparkId": spark_id,
                            "action": "rolledBack",
                            "version": restored.version
                        });
                        events.emit(SPARKS_CHANGED_EVENT, payload.clone());
                        events.emit(SPARK_UPDATED_EVENT, payload);
                        to_json_value(restored)
                    }
                    "grantWorkspace" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let _lock = store.spark_lock.lock().await;
                        let mut record = store.load_spark_record(&spark_id)?;
                        if !record.permissions.is_object() {
                            record.permissions = json!({});
                        }
                        if let Some(obj) = record.permissions.as_object_mut() {
                            obj.insert("flint.workspace".to_string(), Value::Bool(true));
                        }
                        record.updated_at = now_ms();
                        store.save_spark_record(&record)?;
                        Ok(Value::Null)
                    }
                    "grantPath" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let grant_path = require_str(req, &["path"], "path")?;
                        let _lock = store.spark_lock.lock().await;
                        let mut record = store.load_spark_record(&spark_id)?;
                        if !record.permissions.is_object() {
                            record.permissions = json!({});
                        }
                        if let Some(obj) = record.permissions.as_object_mut() {
                            let fs_obj = obj
                                .entry("fs".to_string())
                                .or_insert_with(|| json!({ "read": [], "write": [] }));
                            if let Some(arr) = fs_obj.as_object_mut().and_then(|o| {
                                o.entry("read".to_string())
                                    .or_insert_with(|| json!([]))
                                    .as_array_mut()
                            }) {
                                if !arr.iter().any(|v| v.as_str() == Some(grant_path.as_str())) {
                                    arr.push(Value::String(grant_path));
                                }
                            }
                        }
                        record.updated_at = now_ms();
                        store.save_spark_record(&record)?;
                        Ok(Value::Null)
                    }
                    "installDeps" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let (spark_dir, deps) = {
                            let _lock = store.spark_lock.lock().await;
                            let record = store.load_spark_record(&spark_id)?;
                            (
                                store.spark_dir(&spark_id)?,
                                RemoteSparkVoiceStore::parse_npm_dependencies(
                                    &record.source.npm_dependencies,
                                ),
                            )
                        };
                        let install = store
                            .spark_runtime
                            .worker_install_deps(&spark_id, &spark_dir, &deps)
                            .await?;
                        if install.success {
                            let _lock = store.spark_lock.lock().await;
                            if let Ok(mut record) = store.load_spark_record(&spark_id) {
                                if let Some(rt) = record.runtime.as_mut() {
                                    rt.deps_dirty = false;
                                }
                                record.updated_at = now_ms();
                                let _ = store.save_spark_record(&record);
                            }
                            let payload = json!({
                                "id": spark_id,
                                "sparkId": spark_id,
                                "action": "deps-installed"
                            });
                            events.emit(SPARKS_CHANGED_EVENT, payload.clone());
                            events.emit(SPARK_UPDATED_EVENT, payload);
                        }
                        to_json_value(install)
                    }
                    "recompile" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let _lock = store.spark_lock.lock().await;
                        let mut record = store.load_spark_record(&spark_id)?;
                        record.compiled_html = compile_spark_html(&record.source);
                        record.updated_at = now_ms();
                        store.save_spark_record(&record)?;
                        let payload =
                            json!({ "id": spark_id, "sparkId": spark_id, "action": "recompiled" });
                        events.emit(SPARKS_CHANGED_EVENT, payload.clone());
                        events.emit(SPARK_RECOMPILED_EVENT, payload.clone());
                        events.emit(SPARK_UPDATED_EVENT, payload);
                        Ok(json!({ "success": true, "warnings": [] }))
                    }
                    "syncFromFs" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let _lock = store.spark_lock.lock().await;
                        let mut record = store.load_spark_record(&spark_id)?;
                        let src_dir = store.spark_dir(&spark_id)?.join("source");
                        if let Ok(html) = fs::read_to_string(src_dir.join("index.html")) {
                            record.source.html = html;
                        }
                        if let Ok(css) = fs::read_to_string(src_dir.join("styles.css")) {
                            record.source.css = css;
                        }
                        if let Ok(ui_js) = fs::read_to_string(src_dir.join("ui.js")) {
                            record.source.ui_js = ui_js;
                        }
                        if let Ok(worker_js) = fs::read_to_string(src_dir.join("worker.js")) {
                            record.source.worker_js = worker_js;
                        }
                        record.compiled_html = compile_spark_html(&record.source);
                        record.updated_at = now_ms();
                        store.save_spark_record(&record)?;
                        drop(_lock);
                        let _ = store
                            .spark_runtime
                            .worker_stop(&spark_id, "pending-restart", &events)
                            .await;
                        let payload =
                            json!({ "id": spark_id, "sparkId": spark_id, "action": "synced" });
                        events.emit(SPARKS_CHANGED_EVENT, payload.clone());
                        events.emit(SPARK_RECOMPILED_EVENT, payload.clone());
                        events.emit(SPARK_UPDATED_EVENT, payload);
                        to_json_value(record)
                    }
                    "importFromPath" => {
                        let import_path = require_str(req, &["path"], "path")?;
                        let src = Path::new(&import_path);
                        if !src.is_dir() {
                            return Err(format!("Spark import directory not found: '{import_path}'"));
                        }
                        let _lock = store.spark_lock.lock().await;
                        let mut record: SparkRecord = if src.join("spark.json").is_file() {
                            let raw = fs::read_to_string(src.join("spark.json"))
                                .map_err(|err| format!("Failed to read spark.json: {err}"))?;
                            serde_json::from_str(&raw)
                                .map_err(|err| format!("Invalid spark.json: {err}"))?
                        } else {
                            let folder_name = src
                                .file_name()
                                .and_then(|n| n.to_str())
                                .unwrap_or("imported-spark")
                                .to_string();
                            let html = fs::read_to_string(src.join("source").join("index.html"))
                                .or_else(|_| fs::read_to_string(src.join("index.html")))
                                .unwrap_or_default();
                            let css = fs::read_to_string(src.join("source").join("styles.css"))
                                .or_else(|_| fs::read_to_string(src.join("styles.css")))
                                .unwrap_or_default();
                            let ui_js = fs::read_to_string(src.join("source").join("ui.js"))
                                .or_else(|_| fs::read_to_string(src.join("ui.js")))
                                .unwrap_or_default();
                            let worker_js = fs::read_to_string(src.join("source").join("worker.js"))
                                .or_else(|_| fs::read_to_string(src.join("worker.js")))
                                .unwrap_or_default();
                            let source = SparkSource {
                                html,
                                css,
                                ui_js,
                                esm_dependencies: Vec::new(),
                                worker_js,
                                npm_dependencies: Vec::new(),
                            };
                            let now = now_ms();
                            let compiled_html = compile_spark_html(&source);
                            SparkRecord {
                                id: slugify_spark_id(&folder_name),
                                name: folder_name,
                                description: String::new(),
                                icon: default_spark_icon(),
                                category: default_spark_category(),
                                tags: Vec::new(),
                                version: 1,
                                created_at: now,
                                updated_at: now,
                                permissions: json!({}),
                                chrome: None,
                                runtime: None,
                                runtime_profile: Some("compatibility".to_string()),
                                i18n: None,
                                display_name: None,
                                spark_surfaces: None,
                                source,
                                compiled_html,
                                ai_context: None,
                            }
                        };
                        if !validate_spark_id(&record.id) {
                            record.id = slugify_spark_id(&record.name);
                        }
                        store.save_spark_record(&record)?;
                        let payload = json!({
                            "id": record.id,
                            "sparkId": record.id,
                            "action": "imported"
                        });
                        events.emit(SPARKS_CHANGED_EVENT, payload.clone());
                        events.emit(SPARK_CREATED_EVENT, payload);
                        to_json_value(record)
                    }
                    "customizationMetadata" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let path = store.spark_dir(&spark_id)?.join("customization.json");
                        if !path.is_file() {
                            return Ok(Value::Null);
                        }
                        let raw = fs::read_to_string(&path)
                            .map_err(|err| format!("Failed to read customization metadata: {err}"))?;
                        serde_json::from_str(&raw)
                            .map_err(|err| format!("Corrupt customization metadata: {err}"))
                    }
                    "declineBuiltinUpdate" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let builtin_version = req
                            .get("builtinVersion")
                            .or_else(|| req.get("builtin_version"))
                            .and_then(Value::as_u64)
                            .unwrap_or(1);
                        let source_hash = extract_str(req, &["sourceHash", "source_hash"])
                            .unwrap_or("")
                            .to_string();
                        let path = store.spark_dir(&spark_id)?.join("customization.json");
                        let mut meta: Value = fs::read_to_string(&path)
                            .ok()
                            .and_then(|raw| serde_json::from_str(&raw).ok())
                            .unwrap_or_else(|| {
                                json!({
                                    "origin": { "kind": "builtin", "builtin_id": spark_id, "builtin_version": builtin_version },
                                    "local_override": true,
                                    "declined_builtin_updates": [],
                                    "updated_at": now_ms(),
                                })
                            });
                        if let Some(arr) = meta
                            .as_object_mut()
                            .and_then(|o| o.entry("declined_builtin_updates".to_string()).or_insert_with(|| json!([])).as_array_mut())
                        {
                            arr.push(json!({
                                "builtin_version": builtin_version,
                                "source_hash": source_hash,
                                "declined_at": now_ms(),
                            }));
                        }
                        if let Some(o) = meta.as_object_mut() {
                            o.insert("updated_at".to_string(), json!(now_ms()));
                        }
                        atomic_write_json(&path, &meta)?;
                        Ok(meta)
                    }
                    other => Err(format!("Unsupported flint_spark_manage op: '{other}'")),
                }
            }
        });
    }

    // 6. flint_spark_storage
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_storage", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let op = require_str(req, &["op"], "op")?;
                let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                let key = require_str(req, &["key"], "key")?;
                let _lock = store.spark_lock.lock().await;
                let storage_path = match op.as_str() {
                    "get" | "set" => store.spark_dir(&spark_id)?.join("storage.json"),
                    "draftGet" | "draftSet" => {
                        let draft_id = require_str(req, &["draftId", "draft_id"], "draftId")?;
                        store
                            .spark_dir(&spark_id)?
                            .join("drafts")
                            .join(sanitize_path_component(&draft_id))
                            .join("storage.json")
                    }
                    other => return Err(format!("Unsupported flint_spark_storage op: '{other}'")),
                };

                let mut map: Map<String, Value> = fs::read_to_string(&storage_path)
                    .ok()
                    .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
                    .and_then(|v| v.as_object().cloned())
                    .unwrap_or_default();

                match op.as_str() {
                    "get" | "draftGet" => Ok(map.get(&key).cloned().unwrap_or(Value::Null)),
                    "set" | "draftSet" => {
                        let val = req.get("value").cloned().unwrap_or(Value::Null);
                        if val.is_null() {
                            map.remove(&key);
                        } else {
                            map.insert(key, val);
                        }
                        atomic_write_json(&storage_path, &Value::Object(map))?;
                        Ok(Value::Null)
                    }
                    _ => unreachable!(),
                }
            }
        });
    }

    // 7. flint_spark_draft
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_draft", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let op = require_str(req, &["op"], "op")?;
                let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                let _lock = store.spark_lock.lock().await;
                let spark_dir = store.spark_dir(&spark_id)?;

                match op.as_str() {
                    "create" => {
                        let app = store.load_spark_record(&spark_id)?;
                        let draft_id = format!("draft-{}", &Uuid::new_v4().simple().to_string()[..10]);
                        let draft_dir = spark_dir.join("drafts").join(&draft_id);
                        fs::create_dir_all(draft_dir.join("source"))
                            .map_err(|err| format!("Failed to create draft dir: {err}"))?;
                        fs::write(draft_dir.join("source").join("index.html"), &app.source.html).ok();
                        fs::write(draft_dir.join("source").join("styles.css"), &app.source.css).ok();
                        fs::write(draft_dir.join("source").join("ui.js"), &app.source.ui_js).ok();
                        fs::write(draft_dir.join("source").join("worker.js"), &app.source.worker_js).ok();
                        let now = now_ms();
                        let draft = SparkDraftRecord {
                            app_id: spark_id,
                            draft_id: draft_id.clone(),
                            source_version: app.version,
                            status: "active".to_string(),
                            created_at: now,
                            updated_at: now,
                            draft_root: draft_dir.to_string_lossy().into_owned(),
                            app,
                        };
                        save_json_struct(&draft_dir.join("draft.json"), &draft)?;
                        to_json_value(draft)
                    }
                    "get" => {
                        let draft_id = require_str(req, &["draftId", "draft_id"], "draftId")?;
                        let path = spark_dir
                            .join("drafts")
                            .join(sanitize_path_component(&draft_id))
                            .join("draft.json");
                        let raw = fs::read_to_string(&path)
                            .map_err(|err| format!("Draft '{draft_id}' not found: {err}"))?;
                        let draft: SparkDraftRecord = serde_json::from_str(&raw)
                            .map_err(|err| format!("Corrupt draft '{draft_id}': {err}"))?;
                        to_json_value(draft)
                    }
                    "syncFromFs" => {
                        let draft_id = require_str(req, &["draftId", "draft_id"], "draftId")?;
                        let draft_dir = spark_dir
                            .join("drafts")
                            .join(sanitize_path_component(&draft_id));
                        let path = draft_dir.join("draft.json");
                        let raw = fs::read_to_string(&path)
                            .map_err(|err| format!("Draft '{draft_id}' not found: {err}"))?;
                        let mut draft: SparkDraftRecord = serde_json::from_str(&raw)
                            .map_err(|err| format!("Corrupt draft '{draft_id}': {err}"))?;
                        let src_dir = draft_dir.join("source");
                        if let Ok(html) = fs::read_to_string(src_dir.join("index.html")) {
                            draft.app.source.html = html;
                        }
                        if let Ok(css) = fs::read_to_string(src_dir.join("styles.css")) {
                            draft.app.source.css = css;
                        }
                        if let Ok(ui_js) = fs::read_to_string(src_dir.join("ui.js")) {
                            draft.app.source.ui_js = ui_js;
                        }
                        if let Ok(worker_js) = fs::read_to_string(src_dir.join("worker.js")) {
                            draft.app.source.worker_js = worker_js;
                        }
                        draft.app.compiled_html = compile_spark_html(&draft.app.source);
                        draft.updated_at = now_ms();
                        save_json_struct(&path, &draft)?;
                        to_json_value(draft)
                    }
                    "setPermissions" => {
                        let draft_id = require_str(req, &["draftId", "draft_id"], "draftId")?;
                        let permissions = req
                            .get("permissions")
                            .cloned()
                            .ok_or_else(|| "Missing 'permissions' parameter".to_string())?;
                        let path = spark_dir
                            .join("drafts")
                            .join(sanitize_path_component(&draft_id))
                            .join("draft.json");
                        let raw = fs::read_to_string(&path)
                            .map_err(|err| format!("Draft '{draft_id}' not found: {err}"))?;
                        let mut draft: SparkDraftRecord = serde_json::from_str(&raw)
                            .map_err(|err| format!("Corrupt draft '{draft_id}': {err}"))?;
                        draft.app.permissions = permissions;
                        draft.updated_at = now_ms();
                        save_json_struct(&path, &draft)?;
                        to_json_value(draft)
                    }
                    "permissionDiff" => {
                        let draft_id = require_str(req, &["draftId", "draft_id"], "draftId")?;
                        let live = store.load_spark_record(&spark_id)?;
                        let path = spark_dir
                            .join("drafts")
                            .join(sanitize_path_component(&draft_id))
                            .join("draft.json");
                        let raw = fs::read_to_string(&path)
                            .map_err(|err| format!("Draft '{draft_id}' not found: {err}"))?;
                        let draft: SparkDraftRecord = serde_json::from_str(&raw)
                            .map_err(|err| format!("Corrupt draft '{draft_id}': {err}"))?;

                        let old_map = flatten_permission_keys(&live.permissions);
                        let new_map = flatten_permission_keys(&draft.app.permissions);
                        let mut added = Vec::new();
                        let mut expanded = Vec::new();
                        let mut removed = Vec::new();
                        for (k, v) in &new_map {
                            match old_map.get(k) {
                                None => added.push(k.clone()),
                                Some(old_v) if old_v != v => expanded.push(k.clone()),
                                _ => {}
                            }
                        }
                        for k in old_map.keys() {
                            if !new_map.contains_key(k) {
                                removed.push(k.clone());
                            }
                        }
                        let high_risk = added
                            .iter()
                            .chain(expanded.iter())
                            .any(|k| matches!(k.as_str(), "shell" | "fs" | "net" | "node"));
                        Ok(json!({
                            "high_risk": high_risk,
                            "added": added,
                            "expanded": expanded,
                            "removed": removed,
                        }))
                    }
                    "apply" => {
                        let draft_id = require_str(req, &["draftId", "draft_id"], "draftId")?;
                        let draft_dir = spark_dir
                            .join("drafts")
                            .join(sanitize_path_component(&draft_id));
                        let path = draft_dir.join("draft.json");
                        let raw = fs::read_to_string(&path)
                            .map_err(|err| format!("Draft '{draft_id}' not found: {err}"))?;
                        let draft: SparkDraftRecord = serde_json::from_str(&raw)
                            .map_err(|err| format!("Corrupt draft '{draft_id}': {err}"))?;
                        let current = store.load_spark_record(&spark_id)?;
                        let mut updated = draft.app;
                        updated.version = current.version.saturating_add(1);
                        updated.updated_at = now_ms();
                        updated.compiled_html = compile_spark_html(&updated.source);
                        store.save_spark_record(&updated)?;
                        let _ = fs::remove_dir_all(&draft_dir);
                        drop(_lock);
                        store
                            .spark_runtime
                            .draft_worker_stop(&spark_id, &draft_id)
                            .await;
                        let _ = store
                            .spark_runtime
                            .worker_stop(&spark_id, "pending-restart", &events)
                            .await;
                        let payload = json!({
                            "id": spark_id,
                            "sparkId": spark_id,
                            "action": "draftApplied"
                        });
                        events.emit(SPARKS_CHANGED_EVENT, payload.clone());
                        events.emit(SPARK_RECOMPILED_EVENT, payload.clone());
                        events.emit(SPARK_UPDATED_EVENT, payload);
                        to_json_value(updated)
                    }
                    "discard" => {
                        let draft_id = require_str(req, &["draftId", "draft_id"], "draftId")?;
                        let draft_dir = spark_dir
                            .join("drafts")
                            .join(sanitize_path_component(&draft_id));
                        if draft_dir.exists() {
                            let _ = fs::remove_dir_all(&draft_dir);
                        }
                        drop(_lock);
                        store
                            .spark_runtime
                            .draft_worker_stop(&spark_id, &draft_id)
                            .await;
                        Ok(Value::Null)
                    }
                    other => Err(format!("Unsupported flint_spark_draft op: '{other}'")),
                }
            }
        });
    }

    // 8. flint_spark_ai
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_ai", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let op = require_str(req, &["op"], "op")?;
                let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;

                match op.as_str() {
                    "listModels" => {
                        let perms = {
                            let _lock = store.spark_lock.lock().await;
                            store
                                .load_spark_record(&spark_id)
                                .ok()
                                .map(|r| RemoteSparkVoiceStore::parse_spark_permissions(&r.permissions))
                        };
                        let models = store
                            .spark_runtime
                            .ai_list_models(perms.as_ref())
                            .await?;
                        to_json_value(models)
                    }
                    "cancel" => {
                        let stream_id =
                            require_str(req, &["streamId", "stream_id"], "streamId")?;
                        store
                            .spark_ai_cancelled
                            .lock()
                            .await
                            .insert(stream_id.clone());
                        let _ = store.spark_runtime.ai_cancel(&spark_id, &stream_id, &events);
                        Ok(Value::Null)
                    }
                    "complete" => {
                        let prompt = require_str(req, &["prompt"], "prompt")?;
                        let system_prompt =
                            extract_str(req, &["systemPrompt", "system_prompt"]).map(str::to_string);
                        let model = extract_str(req, &["model"]).map(str::to_string);
                        let max_tokens = req
                            .get("maxTokens")
                            .or_else(|| req.get("max_tokens"))
                            .and_then(Value::as_u64)
                            .and_then(|v| u32::try_from(v).ok());
                        let temperature = req.get("temperature").and_then(Value::as_f64);
                        let stream_id = extract_str(
                            req,
                            &["streamId", "stream_id", "requestId", "request_id"],
                        )
                        .map(str::to_string);

                        let perms = {
                            let _lock = store.spark_lock.lock().await;
                            let record = store.load_spark_record(&spark_id)?;
                            RemoteSparkVoiceStore::parse_spark_permissions(&record.permissions)
                        };
                        let output = store
                            .spark_runtime
                            .ai_complete(
                                &perms,
                                SparkAiCompleteParams {
                                    spark_id,
                                    prompt,
                                    system_prompt,
                                    model,
                                    max_tokens,
                                    temperature,
                                    stream_id,
                                },
                                &events,
                            )
                            .await?;
                        to_json_value(output)
                    }
                    "chat" => {
                        let stream_id = require_str(
                            req,
                            &["streamId", "stream_id", "requestId", "request_id"],
                            "streamId",
                        )?;
                        let messages_val = req
                            .get("messages")
                            .cloned()
                            .ok_or_else(|| "Missing 'messages' parameter".to_string())?;
                        let messages: Vec<SparkAiChatMessageInput> =
                            serde_json::from_value(messages_val)
                                .map_err(|err| format!("Invalid 'messages' array: {err}"))?;
                        let system_prompt =
                            extract_str(req, &["systemPrompt", "system_prompt"]).map(str::to_string);
                        let model = extract_str(req, &["model"]).map(str::to_string);
                        let max_tokens = req
                            .get("maxTokens")
                            .or_else(|| req.get("max_tokens"))
                            .and_then(Value::as_u64)
                            .and_then(|v| u32::try_from(v).ok());
                        let temperature = req.get("temperature").and_then(Value::as_f64);

                        let perms = {
                            let _lock = store.spark_lock.lock().await;
                            let record = store.load_spark_record(&spark_id)?;
                            RemoteSparkVoiceStore::parse_spark_permissions(&record.permissions)
                        };
                        let started_id = store
                            .spark_runtime
                            .ai_chat_start(
                                &perms,
                                SparkAiChatParams {
                                    spark_id,
                                    messages,
                                    stream_id,
                                    system_prompt,
                                    model,
                                    max_tokens,
                                    temperature,
                                },
                                events,
                            )
                            .await?;
                        Ok(json!({ "streamId": started_id }))
                    }
                    other => Err(format!("Unsupported flint_spark_ai op: '{other}'")),
                }
            }
        });
    }

    // 8b. flint_spark_worker (supersedes standalone stub in flint_native.rs)
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_worker", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let op = require_str(req, &["op"], "op")?;
                match op.as_str() {
                    "listRunning" => {
                        let running = store.spark_runtime.worker_list_running().await;
                        to_json_value(running)
                    }
                    "status" => {
                        let status = store.spark_runtime.worker_pool_status().await;
                        to_json_value(status)
                    }
                    "stop" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let _ = store
                            .spark_runtime
                            .worker_stop(&spark_id, "manual-stop", &events)
                            .await;
                        Ok(Value::Null)
                    }
                    "restart" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let workspace_path =
                            extract_str(req, &["workspacePath", "workspace_path"])
                                .map(str::to_string);
                        let ctx = {
                            let _lock = store.spark_lock.lock().await;
                            let record = store.load_spark_record(&spark_id)?;
                            store.build_spark_worker_context(&record, workspace_path)?
                        };
                        store.spark_runtime.worker_restart(ctx, &events).await
                    }
                    "call" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let method = require_str(req, &["method"], "method")?;
                        let call_params = req.get("params").cloned().unwrap_or_else(|| json!({}));
                        let workspace_path =
                            extract_str(req, &["workspacePath", "workspace_path"])
                                .map(str::to_string);
                        let ctx = {
                            let _lock = store.spark_lock.lock().await;
                            let record = store.load_spark_record(&spark_id)?;
                            store.build_spark_worker_context(&record, workspace_path)?
                        };
                        let (result, cleared_runtime) = store
                            .spark_runtime
                            .worker_call(ctx, &method, call_params, &events)
                            .await?;
                        if cleared_runtime {
                            let _lock = store.spark_lock.lock().await;
                            if let Ok(mut record) = store.load_spark_record(&spark_id) {
                                if let Some(rt) = record.runtime.as_mut() {
                                    rt.worker_restart_required = false;
                                    rt.deps_dirty = false;
                                }
                                let _ = store.save_spark_record(&record);
                            }
                        }
                        Ok(result)
                    }
                    "hostCall" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let method = require_str(req, &["method"], "method")?;
                        let call_params = req.get("params").cloned().unwrap_or_else(|| json!({}));
                        let workspace_path =
                            extract_str(req, &["workspacePath", "workspace_path"])
                                .map(str::to_string);
                        let (spark_dir, perms, market_strict, granted) = {
                            let _lock = store.spark_lock.lock().await;
                            let record = store.load_spark_record(&spark_id)?;
                            (
                                store.spark_dir(&spark_id)?,
                                RemoteSparkVoiceStore::parse_spark_permissions(&record.permissions),
                                record
                                    .runtime_profile
                                    .as_deref()
                                    .is_some_and(|p| p.eq_ignore_ascii_case("market_strict")),
                                RemoteSparkVoiceStore::granted_paths_from_permissions(
                                    &record.permissions,
                                ),
                            )
                        };
                        store
                            .spark_runtime
                            .worker_host_call(
                                &spark_id,
                                &spark_dir,
                                &perms,
                                market_strict,
                                workspace_path.as_deref(),
                                &granted,
                                &method,
                                call_params,
                            )
                            .await
                    }
                    "draftCall" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let draft_id = require_str(req, &["draftId", "draft_id"], "draftId")?;
                        let method = require_str(req, &["method"], "method")?;
                        let call_params = req.get("params").cloned().unwrap_or_else(|| json!({}));
                        let workspace_path =
                            extract_str(req, &["workspacePath", "workspace_path"])
                                .map(str::to_string);
                        let (draft_dir, perms, src_rev, deps_rev, granted) = {
                            let _lock = store.spark_lock.lock().await;
                            let draft_dir = store
                                .spark_dir(&spark_id)?
                                .join("drafts")
                                .join(sanitize_path_component(&draft_id));
                            let raw = fs::read_to_string(draft_dir.join("draft.json"))
                                .map_err(|err| format!("Draft '{draft_id}' not found: {err}"))?;
                            let draft: SparkDraftRecord = serde_json::from_str(&raw)
                                .map_err(|err| format!("Corrupt draft '{draft_id}': {err}"))?;
                            let perms = RemoteSparkVoiceStore::parse_spark_permissions(
                                &draft.app.permissions,
                            );
                            let granted = RemoteSparkVoiceStore::granted_paths_from_permissions(
                                &draft.app.permissions,
                            );
                            let src_rev = draft
                                .app
                                .runtime
                                .as_ref()
                                .map(|r| r.source_revision.clone())
                                .unwrap_or_else(|| format!("rev-{}", draft.app.version));
                            let deps_rev = draft
                                .app
                                .runtime
                                .as_ref()
                                .map(|r| r.deps_revision.clone())
                                .unwrap_or_else(|| format!("deps-{}", draft.app.version));
                            (draft_dir, perms, src_rev, deps_rev, granted)
                        };
                        store
                            .spark_runtime
                            .draft_worker_call(
                                &spark_id,
                                &draft_id,
                                &draft_dir,
                                &perms,
                                &src_rev,
                                &deps_rev,
                                workspace_path.as_deref(),
                                &granted,
                                &method,
                                call_params,
                                &events,
                            )
                            .await
                    }
                    "draftHostCall" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let draft_id = require_str(req, &["draftId", "draft_id"], "draftId")?;
                        let method = require_str(req, &["method"], "method")?;
                        let call_params = req.get("params").cloned().unwrap_or_else(|| json!({}));
                        let workspace_path =
                            extract_str(req, &["workspacePath", "workspace_path"])
                                .map(str::to_string);
                        let (draft_dir, perms, granted) = {
                            let _lock = store.spark_lock.lock().await;
                            let draft_dir = store
                                .spark_dir(&spark_id)?
                                .join("drafts")
                                .join(sanitize_path_component(&draft_id));
                            let raw = fs::read_to_string(draft_dir.join("draft.json"))
                                .map_err(|err| format!("Draft '{draft_id}' not found: {err}"))?;
                            let draft: SparkDraftRecord = serde_json::from_str(&raw)
                                .map_err(|err| format!("Corrupt draft '{draft_id}': {err}"))?;
                            (
                                draft_dir,
                                RemoteSparkVoiceStore::parse_spark_permissions(
                                    &draft.app.permissions,
                                ),
                                RemoteSparkVoiceStore::granted_paths_from_permissions(
                                    &draft.app.permissions,
                                ),
                            )
                        };
                        store
                            .spark_runtime
                            .worker_host_call(
                                &spark_id,
                                &draft_dir,
                                &perms,
                                false,
                                workspace_path.as_deref(),
                                &granted,
                                &method,
                                call_params,
                            )
                            .await
                    }
                    "draftStop" => {
                        let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                        let draft_id = require_str(req, &["draftId", "draft_id"], "draftId")?;
                        store
                            .spark_runtime
                            .draft_worker_stop(&spark_id, &draft_id)
                            .await;
                        Ok(Value::Null)
                    }
                    other => Err(format!("Unsupported flint_spark_worker op: '{other}'")),
                }
            }
        });
    }

    // 8c. flint_spark_worker_call (direct shorthand for Spark JS Worker RPC)
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_worker_call", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let spark_id = require_str(req, &["sparkId", "spark_id", "appId"], "sparkId")?;
                let method = require_str(req, &["method"], "method")?;
                let call_params = req.get("params").cloned().unwrap_or_else(|| json!({}));
                let workspace_path =
                    extract_str(req, &["workspacePath", "workspace_path"]).map(str::to_string);
                let ctx = {
                    let _lock = store.spark_lock.lock().await;
                    let record = store.load_spark_record(&spark_id)?;
                    store.build_spark_worker_context(&record, workspace_path)?
                };
                let (result, cleared_runtime) = store
                    .spark_runtime
                    .worker_call(ctx, &method, call_params, &events)
                    .await?;
                if cleared_runtime {
                    let _lock = store.spark_lock.lock().await;
                    if let Ok(mut record) = store.load_spark_record(&spark_id) {
                        if let Some(rt) = record.runtime.as_mut() {
                            rt.worker_restart_required = false;
                            rt.deps_dirty = false;
                        }
                        let _ = store.save_spark_record(&record);
                    }
                }
                Ok(result)
            }
        });
    }

    // 9. flint_spark_db_execute
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_db_execute", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                let sql = require_str(req, &["sql"], "sql")?;
                let sql_params: Vec<SparkSqlValue> = req
                    .get("params")
                    .cloned()
                    .map(serde_json::from_value)
                    .transpose()
                    .map_err(|err| format!("Invalid SQL params: {err}"))?
                    .unwrap_or_default();

                let _lock = store.spark_lock.lock().await;
                let perms = store.spark_declared_permissions(&spark_id)?;
                if !perms.contains(&SparkPermission::Db) {
                    return Err(format!(
                        "spark {spark_id} does not declare required permission `db`"
                    ));
                }
                let db_path = store.spark_dir(&spark_id)?.join("spark_db.json");
                let mut db: PersistedSparkDb = load_json_or_default(&db_path);
                let affected = spark_db_execute_sql(&mut db, &sql, &sql_params)?;
                save_json_struct(&db_path, &db)?;
                Ok(json!(affected))
            }
        });
    }

    // 10. flint_spark_db_query
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_db_query", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                let sql = require_str(req, &["sql"], "sql")?;
                let sql_params: Vec<SparkSqlValue> = req
                    .get("params")
                    .cloned()
                    .map(serde_json::from_value)
                    .transpose()
                    .map_err(|err| format!("Invalid SQL params: {err}"))?
                    .unwrap_or_default();

                let _lock = store.spark_lock.lock().await;
                let perms = store.spark_declared_permissions(&spark_id)?;
                if !perms.contains(&SparkPermission::Db) {
                    return Err(format!(
                        "spark {spark_id} does not declare required permission `db`"
                    ));
                }
                let db_path = store.spark_dir(&spark_id)?.join("spark_db.json");
                let db: PersistedSparkDb = load_json_or_default(&db_path);
                let res = spark_db_query_sql(&db, &sql, &sql_params)?;
                to_json_value(res)
            }
        });
    }

    // 11. flint_spark_snapshot_list
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_snapshot_list", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                let _lock = store.spark_lock.lock().await;
                let snapshots_dir = store.spark_dir(&spark_id)?.join("snapshots");
                let mut summaries = Vec::new();
                if let Ok(entries) = fs::read_dir(&snapshots_dir) {
                    for entry in entries.flatten() {
                        let meta_path = entry.path().join("meta.json");
                        if let Ok(raw) = fs::read_to_string(&meta_path) {
                            if let Ok(ver) = serde_json::from_str::<SparkSnapshotVersion>(&raw) {
                                summaries.push(SparkSnapshotSummary {
                                    version_id: ver.version_id,
                                    spark_id: ver.spark_id,
                                    revision: ver.revision,
                                    reason: ver.reason,
                                    content_hash: ver.content_hash,
                                    created_at_ms: ver.created_at_ms,
                                    file_count: ver.files.len(),
                                    total_bytes: ver.total_bytes,
                                });
                            }
                        }
                    }
                }
                summaries.sort_by(|a, b| b.revision.cmp(&a.revision));
                to_json_value(summaries)
            }
        });
    }

    // 12. flint_spark_snapshot_capture
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_snapshot_capture", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                let reason = extract_str(req, &["reason"]).unwrap_or("manual");
                let _lock = store.spark_lock.lock().await;
                let spark_dir = store.spark_dir(&spark_id)?;
                let version = capture_spark_snapshot_impl(&spark_dir, &spark_id, reason)?;
                to_json_value(version)
            }
        });
    }

    // 13. flint_spark_snapshot_rollback
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_snapshot_rollback", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                let version_id = require_str(req, &["versionId", "version_id"], "versionId")?;
                let _lock = store.spark_lock.lock().await;
                let spark_dir = store.spark_dir(&spark_id)?;
                let target_dir = spark_dir
                    .join("snapshots")
                    .join(sanitize_path_component(&version_id));
                let meta_raw = fs::read_to_string(target_dir.join("meta.json"))
                    .map_err(|err| format!("Snapshot '{version_id}' not found: {err}"))?;
                let target_ver: SparkSnapshotVersion = serde_json::from_str(&meta_raw)
                    .map_err(|err| format!("Corrupt snapshot '{version_id}': {err}"))?;

                let safety = capture_spark_snapshot_impl(
                    &spark_dir,
                    &spark_id,
                    &format!("pre-rollback:{version_id}"),
                )?;

                let target_set: HashSet<String> =
                    target_ver.files.iter().map(|f| f.path.clone()).collect();
                let current_files = collect_spark_files(&spark_dir)?;
                let mut removed_files = Vec::new();
                for (rel, full_path, _) in current_files {
                    if !target_set.contains(&rel) && fs::remove_file(&full_path).is_ok() {
                        removed_files.push(rel);
                    }
                }

                let mut restored_files = Vec::new();
                let files_root = target_dir.join("files");
                for file in &target_ver.files {
                    let src = resolve_safe_relative_path(&files_root, &file.path)?;
                    let dst = resolve_safe_relative_path(&spark_dir, &file.path)?;
                    if let Some(parent) = dst.parent() {
                        fs::create_dir_all(parent).ok();
                    }
                    let bytes = fs::read(&src).map_err(|err| {
                        format!("Snapshot file '{}' missing: {err}", file.path)
                    })?;
                    fs::write(&dst, &bytes).map_err(|err| {
                        format!("Failed to restore '{}': {err}", file.path)
                    })?;
                    restored_files.push(file.path.clone());
                }

                let payload = json!({
                    "id": spark_id,
                    "sparkId": spark_id,
                    "action": "snapshotRolledBack",
                    "versionId": version_id
                });
                events.emit(SPARKS_CHANGED_EVENT, payload.clone());
                events.emit(SPARK_UPDATED_EVENT, payload);
                to_json_value(SparkRollbackResult {
                    spark_id,
                    target_version_id: version_id,
                    safety_version_id: safety.version_id,
                    restored_files,
                    removed_files,
                })
            }
        });
    }

    // 14. flint_spark_bundle_export
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_bundle_export", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                let archive_path =
                    require_str(req, &["archivePath", "archive_path"], "archivePath")?;
                let name = require_str(req, &["name"], "name")?;
                let version = require_str(req, &["version"], "version")?;
                let entry = require_str(req, &["entry"], "entry")?;
                let description = extract_str(req, &["description"]).map(str::to_string);
                let icon = extract_str(req, &["icon"]).map(str::to_string);
                let source_revision =
                    extract_str(req, &["sourceRevision", "source_revision"]).map(str::to_string);
                let permissions: Vec<SparkPermission> = req
                    .get("permissions")
                    .cloned()
                    .map(serde_json::from_value)
                    .transpose()
                    .map_err(|err| format!("Invalid permissions: {err}"))?
                    .unwrap_or_default();
                let metadata: BTreeMap<String, Value> = req
                    .get("metadata")
                    .cloned()
                    .map(serde_json::from_value)
                    .transpose()
                    .map_err(|err| format!("Invalid metadata: {err}"))?
                    .unwrap_or_default();

                let _lock = store.spark_lock.lock().await;
                let spark_dir = store.spark_dir(&spark_id)?;
                if !spark_dir.is_dir() {
                    return Err(format!("Spark '{spark_id}' does not exist"));
                }

                let manifest = SparkManifest {
                    format_version: 1,
                    kind: "spark".to_string(),
                    id: spark_id.clone(),
                    name,
                    version,
                    description,
                    icon,
                    entry,
                    permissions,
                    metadata,
                    source_revision,
                };

                let collected = collect_spark_files(&spark_dir)?;
                let mut archive_files = Vec::new();
                let mut stripped_paths = Vec::new();
                let mut total_bytes = 0u64;

                for (rel, full_path, bytes) in collected {
                    if rel == "storage.json" || rel == "spark_db.json" {
                        stripped_paths.push(rel);
                        continue;
                    }
                    let data = fs::read(&full_path)
                        .map_err(|err| format!("Failed to read '{rel}': {err}"))?;
                    total_bytes = total_bytes.saturating_add(bytes);
                    archive_files.push(SparkBundleArchiveFile {
                        path: rel,
                        content_base64: base64_encode(&data),
                        bytes,
                        mode: 0o644,
                    });
                }

                let file_count = archive_files.len();
                let archive = SparkBundleArchive {
                    format_version: 1,
                    manifest: manifest.clone(),
                    files: archive_files,
                };
                let bytes = serde_json::to_vec_pretty(&archive)
                    .map_err(|err| format!("Failed to encode spark bundle: {err}"))?;
                let archive_sha256 = sha256_hex(&bytes);
                let out_path = Path::new(&archive_path);
                if let Some(parent) = out_path.parent().filter(|p| !p.as_os_str().is_empty()) {
                    fs::create_dir_all(parent)
                        .map_err(|err| format!("Failed to create bundle dir: {err}"))?;
                }
                fs::write(out_path, &bytes)
                    .map_err(|err| format!("Failed to write bundle '{archive_path}': {err}"))?;

                to_json_value(SparkBundleExportResult {
                    archive_path,
                    archive_sha256,
                    manifest,
                    file_count,
                    total_bytes,
                    stripped_paths,
                    warnings: Vec::new(),
                })
            }
        });
    }

    // 15. flint_spark_bundle_inspect
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_bundle_inspect", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let archive_path =
                    require_str(req, &["archivePath", "archive_path"], "archivePath")?;
                let bytes = fs::read(&archive_path)
                    .map_err(|err| format!("Failed to read bundle '{archive_path}': {err}"))?;
                let archive_sha256 = sha256_hex(&bytes);
                let archive: SparkBundleArchive = serde_json::from_slice(&bytes)
                    .map_err(|err| format!("Invalid spark bundle archive: {err}"))?;
                if !validate_spark_id(&archive.manifest.id) {
                    return Err(format!("Invalid spark id in bundle: '{}'", archive.manifest.id));
                }

                let mut total_bytes = 0u64;
                let files: Vec<SparkImportFile> = archive
                    .files
                    .iter()
                    .map(|f| {
                        total_bytes = total_bytes.saturating_add(f.bytes);
                        SparkImportFile {
                            path: f.path.clone(),
                            bytes: f.bytes,
                            mode: f.mode,
                        }
                    })
                    .collect();
                let permissions: Vec<SparkPermissionReview> = archive
                    .manifest
                    .permissions
                    .iter()
                    .map(|&p| SparkPermissionReview {
                        permission: p,
                        description: p.description().to_string(),
                    })
                    .collect();
                let requires_permission_approval = !permissions.is_empty();
                let review = SparkImportReview {
                    archive_path,
                    archive_sha256,
                    manifest: archive.manifest.clone(),
                    files,
                    total_bytes,
                    permissions,
                    warnings: Vec::new(),
                    requires_permission_approval,
                };

                let review_id = Uuid::new_v4().to_string();
                let mut reg = store.spark_reviews.lock().await;
                reg.insert(
                    review_id.clone(),
                    ReviewedSparkBundle {
                        review: review.clone(),
                        archive,
                    },
                );
                Ok(json!({
                    "reviewId": review_id,
                    "review": review,
                }))
            }
        });
    }

    // 16. flint_spark_bundle_import
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_bundle_import", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let review_id = require_str(req, &["reviewId", "review_id"], "reviewId")?;
                let approved: Vec<SparkPermission> = req
                    .get("approved")
                    .cloned()
                    .map(serde_json::from_value)
                    .transpose()
                    .map_err(|err| format!("Invalid approved permissions: {err}"))?
                    .unwrap_or_default();

                let reviewed = store
                    .spark_reviews
                    .lock()
                    .await
                    .remove(&review_id)
                    .ok_or_else(|| format!("spark import review not found or expired: {review_id}"))?;

                let approved_set: HashSet<SparkPermission> = approved.iter().copied().collect();
                for req_perm in &reviewed.review.manifest.permissions {
                    if !approved_set.contains(req_perm) {
                        return Err(format!(
                            "Spark bundle requires unapproved permission: {:?}",
                            req_perm
                        ));
                    }
                }

                let _lock = store.spark_lock.lock().await;
                let spark_id = reviewed.review.manifest.id.clone();
                let install_dir = store.spark_dir(&spark_id)?;
                fs::create_dir_all(&install_dir)
                    .map_err(|err| format!("Failed to create install dir: {err}"))?;

                let mut written_files = Vec::new();
                for file in &reviewed.archive.files {
                    let dst = resolve_safe_relative_path(&install_dir, &file.path)?;
                    if let Some(parent) = dst.parent() {
                        fs::create_dir_all(parent)
                            .map_err(|err| format!("Failed to create dir: {err}"))?;
                    }
                    let data = base64_decode(&file.content_base64)?;
                    fs::write(&dst, &data)
                        .map_err(|err| format!("Failed to unpack '{}': {err}", file.path))?;
                    written_files.push(file.path.clone());
                }

                save_json_struct(&install_dir.join("manifest.json"), &reviewed.review.manifest)?;
                if !install_dir.join("spark.json").is_file() {
                    let now = now_ms();
                    let html = fs::read_to_string(install_dir.join(&reviewed.review.manifest.entry))
                        .unwrap_or_default();
                    let source = SparkSource {
                        html,
                        ..SparkSource::default()
                    };
                    let compiled_html = compile_spark_html(&source);
                    let record = SparkRecord {
                        id: spark_id.clone(),
                        name: reviewed.review.manifest.name.clone(),
                        description: reviewed
                            .review
                            .manifest
                            .description
                            .clone()
                            .unwrap_or_default(),
                        icon: reviewed
                            .review
                            .manifest
                            .icon
                            .clone()
                            .unwrap_or_else(default_spark_icon),
                        category: default_spark_category(),
                        tags: Vec::new(),
                        version: 1,
                        created_at: now,
                        updated_at: now,
                        permissions: json!(approved),
                        chrome: None,
                        runtime: None,
                        runtime_profile: Some("market_strict".to_string()),
                        i18n: None,
                        display_name: None,
                        spark_surfaces: None,
                        source,
                        compiled_html,
                        ai_context: None,
                    };
                    save_json_struct(&install_dir.join("spark.json"), &record)?;
                }

                let payload = json!({
                    "id": spark_id,
                    "sparkId": spark_id,
                    "action": "bundleImported"
                });
                events.emit(SPARKS_CHANGED_EVENT, payload.clone());
                events.emit(SPARK_CREATED_EVENT, payload);
                to_json_value(SparkImportResult {
                    spark_id,
                    install_path: install_dir.to_string_lossy().into_owned(),
                    archive_sha256: reviewed.review.archive_sha256,
                    files: written_files,
                    permissions: approved,
                })
            }
        });
    }

    // 17. flint_spark_bus_authorize
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_bus_authorize", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let spark_id = require_str(req, &["sparkId", "spark_id"], "sparkId")?;
                let cap_val = req
                    .get("capability")
                    .cloned()
                    .ok_or_else(|| "Missing 'capability' parameter".to_string())?;
                let capability: FlintBusCapability = serde_json::from_value(cap_val)
                    .map_err(|err| format!("Invalid Flint Bus capability: {err}"))?;
                let required = capability.required_permission();
                let perms = store.spark_declared_permissions(&spark_id)?;
                if !perms.contains(&required) {
                    return Err(format!(
                        "spark {spark_id} does not declare required permission for capability {:?}",
                        capability
                    ));
                }
                Ok(json!({
                    "capability": capability,
                    "permission": required,
                }))
            }
        });
    }

    // 18. flint_spark_agent_ensure_session
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_agent_ensure_session", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let app_id = require_str(req, &["appId", "app_id", "sparkId"], "appId")?;
                let workspace_key = require_str(
                    req,
                    &["appDataWorkspace", "app_data_workspace"],
                    "appDataWorkspace",
                )?;
                let requested_sid = extract_str(req, &["sessionId", "session_id"])
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);

                let ws_dir = store
                    .spark_dir(&app_id)?
                    .join("workspaces")
                    .join(sanitize_path_component(&workspace_key));
                fs::create_dir_all(&ws_dir)
                    .map_err(|err| format!("Failed to create spark workspace dir: {err}"))?;
                let ws_path = ws_dir.to_string_lossy().into_owned();
                let cache_key = format!("{app_id}::{workspace_key}");

                let mut sessions = store.spark_agent_sessions.lock().await;
                if let Some((existing_sid, existing_ws_id)) = sessions.get(&cache_key) {
                    if requested_sid.is_none()
                        || requested_sid.as_deref() == Some(existing_sid.as_str())
                    {
                        return Ok(json!({
                            "sessionId": existing_sid,
                            "workspaceId": existing_ws_id,
                            "workspacePath": ws_path,
                            "created": false,
                        }));
                    }
                }
                let session_id =
                    requested_sid.unwrap_or_else(|| format!("spark-sess-{}", Uuid::new_v4().simple()));
                let workspace_id = format!("spark-ws-{}", Uuid::new_v4().simple());
                sessions.insert(cache_key, (session_id.clone(), workspace_id.clone()));
                Ok(json!({
                    "sessionId": session_id,
                    "workspaceId": workspace_id,
                    "workspacePath": ws_path,
                    "created": true,
                }))
            }
        });
    }

    // 19. flint_spark_agent_run
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_agent_run", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let app_id = require_str(req, &["appId", "app_id", "sparkId"], "appId")?;
                let prompt = require_str(req, &["prompt"], "prompt")?;
                let session_id = extract_str(req, &["sessionId", "session_id"])
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("spark-sess-{}", Uuid::new_v4().simple()));
                let turn_id = format!("turn-{}", Uuid::new_v4().simple());
                let action_run_id = extract_str(req, &["runId", "run_id"])
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("run-{}", Uuid::new_v4().simple()));

                let key = format!("{app_id}:{session_id}:{turn_id}");
                store.spark_agent_runs.lock().await.insert_with_prefer_evict(
                    key,
                    SparkAgentRunRecord {
                        app_id,
                        session_id: session_id.clone(),
                        turn_id: turn_id.clone(),
                        action_run_id: action_run_id.clone(),
                        status: "running".to_string(),
                        text: format!("Accepted prompt ({} chars)", prompt.chars().count()),
                    },
                    |run| run.status != "running",
                );
                Ok(json!({
                    "sessionId": session_id,
                    "turnId": turn_id,
                    "actionRunId": action_run_id,
                    "status": "running",
                }))
            }
        });
    }

    // 20. flint_spark_agent_cancel
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_agent_cancel", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let app_id = require_str(req, &["appId", "app_id", "sparkId"], "appId")?;
                let session_id = require_str(req, &["sessionId", "session_id"], "sessionId")?;
                let turn_id = require_str(req, &["turnId", "turn_id"], "turnId")?;
                let key = format!("{app_id}:{session_id}:{turn_id}");
                if let Some(run) = store.spark_agent_runs.lock().await.get_mut(&key) {
                    run.status = "cancelled".to_string();
                }
                Ok(Value::Null)
            }
        });
    }

    // 21. flint_spark_agent_turn_text
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_agent_turn_text", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let app_id = require_str(req, &["appId", "app_id", "sparkId"], "appId")?;
                let session_id = require_str(req, &["sessionId", "session_id"], "sessionId")?;
                let turn_id = require_str(req, &["turnId", "turn_id"], "turnId")?;
                let key = format!("{app_id}:{session_id}:{turn_id}");
                let text = store
                    .spark_agent_runs
                    .lock()
                    .await
                    .get(&key)
                    .map(|r| r.text.clone())
                    .unwrap_or_default();
                Ok(json!({ "text": text }))
            }
        });
    }

    // 22. flint_spark_agent_cancel_stale_runs
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_agent_cancel_stale_runs", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let app_id = require_str(req, &["appId", "app_id", "sparkId"], "appId")?;
                let mut cancelled = 0usize;
                let mut runs = store.spark_agent_runs.lock().await;
                for run in runs.values_mut() {
                    if run.app_id == app_id && run.status == "running" {
                        let _ = (&run.session_id, &run.turn_id, &run.action_run_id);
                        run.status = "cancelled".to_string();
                        cancelled += 1;
                    }
                }
                Ok(json!({ "cancelledRuns": cancelled }))
            }
        });
    }

    // 23. flint_spark_pip_open
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_pip_open", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let app_id = require_str(req, &["appId", "app_id", "sparkId"], "appId")?;
                let title = extract_str(req, &["title"])
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or(&app_id)
                    .to_string();
                let url = extract_str(req, &["url"])
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("spark://{app_id}.localhost/?surface=pip"));
                let corner = extract_str(req, &["corner"]).unwrap_or("br").to_string();
                let width = req.get("width").and_then(Value::as_u64).map(|v| v as u32);
                let height = req.get("height").and_then(Value::as_u64).map(|v| v as u32);

                let state = SparkPipState {
                    app_id,
                    title,
                    url,
                    corner,
                    width,
                    height,
                    visible: true,
                };
                *store.spark_pip.lock().await = Some(state.clone());
                events.emit(
                    SPARK_PIP_CHANGED_EVENT,
                    serde_json::to_value(&state).unwrap_or(Value::Null),
                );
                Ok(Value::Null)
            }
        });
    }

    // 24. flint_spark_pip_snap
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_pip_snap", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let corner = require_str(req, &["corner"], "corner")?;
                let mut guard = store.spark_pip.lock().await;
                if let Some(state) = guard.as_mut() {
                    state.corner = corner;
                    let payload = serde_json::to_value(state).unwrap_or(Value::Null);
                    events.emit(SPARK_PIP_CHANGED_EVENT, payload);
                }
                Ok(Value::Null)
            }
        });
    }

    // 25. flint_spark_pip_close
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_pip_close", move |_params, events| {
            let store = Arc::clone(&store);
            async move {
                *store.spark_pip.lock().await = None;
                events.emit(SPARK_PIP_CHANGED_EVENT, Value::Null);
                Ok(Value::Null)
            }
        });
    }

    // 26. flint_spark_render_slide_page
    {
        router.register("flint_spark_render_slide_page", move |params, _events| async move {
            let req = unwrap_request(&params);
            let html = require_str(req, &["html"], "html")?;
            let format = extract_str(req, &["format"])
                .unwrap_or("svg")
                .to_ascii_lowercase();
            let width = req.get("width").and_then(Value::as_u64).unwrap_or(1280);
            let height = req.get("height").and_then(Value::as_u64).unwrap_or(720);

            match format.as_str() {
                "svg" => {
                    let svg = format!(
                        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{width}\" height=\"{height}\"><foreignObject width=\"100%\" height=\"100%\"><div xmlns=\"http://www.w3.org/1999/xhtml\">{html}</div></foreignObject></svg>"
                    );
                    Ok(Value::String(format!(
                        "data:image/svg+xml;base64,{}",
                        base64_encode(svg.as_bytes())
                    )))
                }
                "html" => Ok(Value::String(format!(
                    "data:text/html;base64,{}",
                    base64_encode(html.as_bytes())
                ))),
                other => Err(format!(
                    "Slide raster export format '{other}' requires an Electron/Chromium renderer"
                )),
            }
        });
    }
}

// ============================================================================
// Section 6: Desktop Cards (7 commands)
// ============================================================================

fn annotate_card_pinning(mut card: DesktopCardRecord) -> DesktopCardRecord {
    card.desktop_pinning_supported = Some(cfg!(target_os = "windows"));
    card
}

fn register_desktop_card_commands(router: &mut DaemonRouter, store: Arc<RemoteSparkVoiceStore>) {
    // 1. desktop_card_list
    {
        let store = Arc::clone(&store);
        router.register("desktop_card_list", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let guard = store.desktop_cards.lock().await;
                let cards = guard
                    .cards
                    .iter()
                    .cloned()
                    .map(annotate_card_pinning)
                    .collect();
                to_json_value(DesktopCardList {
                    enabled: guard.enabled,
                    cards,
                    desktop_pinning_supported: cfg!(target_os = "windows"),
                })
            }
        });
    }

    // 2. desktop_card_get
    {
        let store = Arc::clone(&store);
        router.register("desktop_card_get", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let card_id = require_str(req, &["cardId", "card_id", "id"], "cardId")?;
                let guard = store.desktop_cards.lock().await;
                let card = guard
                    .cards
                    .iter()
                    .find(|c| c.id == card_id)
                    .cloned()
                    .map(annotate_card_pinning)
                    .ok_or_else(|| format!("Desktop card '{card_id}' not found"))?;
                to_json_value(card)
            }
        });
    }

    // 3. desktop_card_set_visible
    {
        let store = Arc::clone(&store);
        router.register("desktop_card_set_visible", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let card_id = require_str(req, &["cardId", "card_id", "id"], "cardId")?;
                let visible = req
                    .get("visible")
                    .and_then(Value::as_bool)
                    .ok_or_else(|| "Missing 'visible' boolean parameter".to_string())?;
                let mut guard = store.desktop_cards.lock().await;
                let card = guard
                    .cards
                    .iter_mut()
                    .find(|c| c.id == card_id)
                    .ok_or_else(|| format!("Desktop card '{card_id}' not found"))?;
                card.visible = visible;
                card.updated_at_ms = now_ms();
                let updated = annotate_card_pinning(card.clone());
                save_json_struct(&store.desktop_cards_path(), &*guard)?;
                drop(guard);

                events.emit(
                    DESKTOP_CARD_CHANGED_EVENT,
                    json!({ "cardId": card_id, "card": updated, "deleted": false }),
                );
                to_json_value(updated)
            }
        });
    }

    // 4. desktop_card_delete
    {
        let store = Arc::clone(&store);
        router.register("desktop_card_delete", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let card_id = require_str(req, &["cardId", "card_id", "id"], "cardId")?;
                let mut guard = store.desktop_cards.lock().await;
                let before = guard.cards.len();
                guard.cards.retain(|c| c.id != card_id);
                if guard.cards.len() == before {
                    return Err(format!("Desktop card '{card_id}' not found"));
                }
                save_json_struct(&store.desktop_cards_path(), &*guard)?;
                drop(guard);

                events.emit(
                    DESKTOP_CARD_CHANGED_EVENT,
                    json!({ "cardId": card_id, "card": Value::Null, "deleted": true }),
                );
                Ok(Value::Null)
            }
        });
    }

    // 5. desktop_card_refresh
    {
        let store = Arc::clone(&store);
        router.register("desktop_card_refresh", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let card_id = require_str(req, &["cardId", "card_id", "id"], "cardId")?;
                let data_source = {
                    let guard = store.desktop_cards.lock().await;
                    let card = guard
                        .cards
                        .iter()
                        .find(|c| c.id == card_id)
                        .ok_or_else(|| format!("Desktop card '{card_id}' not found"))?;
                    card.data_source.clone()
                };

                let mut snapshot = json!({ "fetchedAtMs": now_ms() });
                if let Some(ds) = data_source {
                    if ds.get("kind").and_then(Value::as_str) == Some("command") {
                        if let Some(cmd_str) = ds.get("command").and_then(Value::as_str) {
                            let parse_json = ds.get("parse").and_then(Value::as_str) == Some("json");
                            match run_active_ssh_command(&ActiveSshTransport::Local, cmd_str).await {
                                Ok((stdout, stderr, 0)) => {
                                    let val = if parse_json {
                                        serde_json::from_str::<Value>(stdout.trim())
                                            .unwrap_or_else(|_| Value::String(stdout.trim().to_string()))
                                    } else {
                                        Value::String(stdout.trim().to_string())
                                    };
                                    snapshot["value"] = val;
                                    if !stderr.trim().is_empty() {
                                        snapshot["warning"] = Value::String(stderr.trim().to_string());
                                    }
                                }
                                Ok((_, stderr, code)) => {
                                    snapshot["error"] = Value::String(if stderr.trim().is_empty() {
                                        format!("Command exited with code {code}")
                                    } else {
                                        stderr.trim().to_string()
                                    });
                                }
                                Err(err) => {
                                    snapshot["error"] = Value::String(err);
                                }
                            }
                        }
                    }
                }

                let mut guard = store.desktop_cards.lock().await;
                let card = guard
                    .cards
                    .iter_mut()
                    .find(|c| c.id == card_id)
                    .ok_or_else(|| format!("Desktop card '{card_id}' not found"))?;
                card.last_data = Some(snapshot);
                card.updated_at_ms = now_ms();
                let updated = annotate_card_pinning(card.clone());
                save_json_struct(&store.desktop_cards_path(), &*guard)?;
                drop(guard);

                events.emit(
                    DESKTOP_CARD_CHANGED_EVENT,
                    json!({ "cardId": card_id, "card": updated, "deleted": false }),
                );
                to_json_value(updated)
            }
        });
    }

    // 6. desktop_card_set_checklist_item
    {
        let store = Arc::clone(&store);
        router.register("desktop_card_set_checklist_item", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let card_id = require_str(req, &["cardId", "card_id", "id"], "cardId")?;
                let item_id = require_str(req, &["itemId", "item_id"], "itemId")?;
                let done = req
                    .get("done")
                    .and_then(Value::as_bool)
                    .ok_or_else(|| "Missing 'done' boolean parameter".to_string())?;
                let mut guard = store.desktop_cards.lock().await;
                let card = guard
                    .cards
                    .iter_mut()
                    .find(|c| c.id == card_id)
                    .ok_or_else(|| format!("Desktop card '{card_id}' not found"))?;
                if card.template.get("kind").and_then(Value::as_str) != Some("checklist") {
                    return Err(format!("Desktop card '{card_id}' is not a checklist card"));
                }
                let items = card
                    .template
                    .get_mut("items")
                    .and_then(Value::as_array_mut)
                    .ok_or_else(|| format!("Checklist card '{card_id}' has no items array"))?;
                let item = items
                    .iter_mut()
                    .find(|it| it.get("id").and_then(Value::as_str) == Some(item_id.as_str()))
                    .ok_or_else(|| format!("Checklist item '{item_id}' not found"))?;
                if let Some(obj) = item.as_object_mut() {
                    obj.insert("done".to_string(), Value::Bool(done));
                }
                card.updated_at_ms = now_ms();
                let updated = annotate_card_pinning(card.clone());
                save_json_struct(&store.desktop_cards_path(), &*guard)?;
                drop(guard);

                events.emit(
                    DESKTOP_CARD_CHANGED_EVENT,
                    json!({ "cardId": card_id, "card": updated, "deleted": false }),
                );
                to_json_value(updated)
            }
        });
    }

    // 7. desktop_card_set_always_on_top
    {
        let store = Arc::clone(&store);
        router.register("desktop_card_set_always_on_top", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let card_id = require_str(req, &["cardId", "card_id", "id"], "cardId")?;
                let always_on_top = req
                    .get("alwaysOnTop")
                    .or_else(|| req.get("always_on_top"))
                    .and_then(Value::as_bool)
                    .ok_or_else(|| "Missing 'alwaysOnTop' boolean parameter".to_string())?;
                let desktop_pinned = req
                    .get("desktopPinned")
                    .or_else(|| req.get("desktop_pinned"))
                    .and_then(Value::as_bool);

                let mut guard = store.desktop_cards.lock().await;
                let card = guard
                    .cards
                    .iter_mut()
                    .find(|c| c.id == card_id)
                    .ok_or_else(|| format!("Desktop card '{card_id}' not found"))?;
                card.always_on_top = always_on_top;
                if always_on_top {
                    card.desktop_pinned = Some(false);
                } else if let Some(pinned) = desktop_pinned {
                    card.desktop_pinned = Some(pinned);
                }
                card.desktop_pin_failure = None;
                card.updated_at_ms = now_ms();
                let updated = annotate_card_pinning(card.clone());
                save_json_struct(&store.desktop_cards_path(), &*guard)?;
                drop(guard);

                events.emit(
                    DESKTOP_CARD_CHANGED_EVENT,
                    json!({ "cardId": card_id, "card": updated, "deleted": false }),
                );
                to_json_value(updated)
            }
        });
    }
}

// ============================================================================
// Section 7: Computer Use / Slipwing / Fingerprint Browser / Peer Host (23 commands)
// ============================================================================

fn register_computer_use_fp_peer_commands(
    router: &mut DaemonRouter,
    store: Arc<RemoteSparkVoiceStore>,
) {
    // ---- Computer Use & Slipwing (4 commands) ----

    // 1. computer_use_get_status
    {
        let store = Arc::clone(&store);
        router.register("computer_use_get_status", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let enabled = store
                    .config_store
                    .get_path(Some("ai.computer_use_enabled"))
                    .await
                    .ok()
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let slipwing = store.build_slipwing_status().await;
                to_json_value(ComputerUseStatusResponse {
                    computer_use_enabled: enabled,
                    accessibility_granted: false,
                    screen_capture_granted: false,
                    platform_note: None,
                    slipwing: Some(slipwing),
                })
            }
        });
    }

    // 2. slipwing_sync_runtime
    {
        let store = Arc::clone(&store);
        router.register("slipwing_sync_runtime", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let _ = fs::create_dir_all(store.slipwing_data_dir());
                to_json_value(store.build_slipwing_status().await)
            }
        });
    }

    // 3. slipwing_set_default_mode
    {
        let store = Arc::clone(&store);
        router.register("slipwing_set_default_mode", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let mode = require_str(req, &["mode"], "mode")?;
                if !SLIPWING_VALID_MODES.contains(&mode.as_str()) {
                    return Err(format!(
                        "Invalid Slipwing mode '{mode}'; expected one of: {}",
                        SLIPWING_VALID_MODES.join(", ")
                    ));
                }
                store
                    .config_store
                    .set_path("ai.slipwing_default_mode", Value::String(mode), &events)
                    .await?;
                to_json_value(store.build_slipwing_status().await)
            }
        });
    }

    // 4. slipwing_open_data_dir
    {
        let store = Arc::clone(&store);
        router.register("slipwing_open_data_dir", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let dir = store.slipwing_data_dir();
                fs::create_dir_all(&dir)
                    .map_err(|err| format!("Failed to create Slipwing data dir: {err}"))?;
                Ok(Value::String(dir.to_string_lossy().into_owned()))
            }
        });
    }

    // ---- Fingerprint Browser (13 commands) ----

    // 5. fingerprint_browser_get_status
    {
        let store = Arc::clone(&store);
        router.register("fingerprint_browser_get_status", move |_params, _events| {
            let store = Arc::clone(&store);
            async move { to_json_value(store.build_fp_status(None).await) }
        });
    }

    // 6. fingerprint_browser_install
    {
        let store = Arc::clone(&store);
        router.register("fingerprint_browser_install", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                if let Some(mirror) = extract_str(req, &["mirrorPrefix", "mirror_prefix"]) {
                    let mut guard = store.fp_state.lock().await;
                    guard.download_mirror_prefix = Some(mirror.to_string());
                    save_json_struct(&store.fp_state_path(), &*guard)?;
                }
                let already_installed = {
                    let guard = store.fp_state.lock().await;
                    guard.installed
                        && guard
                            .executable_path
                            .as_deref()
                            .is_some_and(|p| Path::new(p).is_file())
                };
                if already_installed {
                    events.emit(
                        FINGERPRINT_BROWSER_PROGRESS_EVENT,
                        json!({
                            "phase": "completed",
                            "downloadedBytes": 0,
                            "percent": 100,
                            "message": "Fingerprint browser kernel already installed",
                        }),
                    );
                    return to_json_value(store.build_fp_status(None).await);
                }
                let msg = "Managed kernel download requires the desktop installer; use fingerprint_browser_import_local to attach an existing Chromium executable".to_string();
                events.emit(
                    FINGERPRINT_BROWSER_PROGRESS_EVENT,
                    json!({
                        "phase": "error",
                        "downloadedBytes": 0,
                        "message": msg,
                    }),
                );
                to_json_value(store.build_fp_status(Some(msg)).await)
            }
        });
    }

    // 7. fingerprint_browser_import_local
    {
        let store = Arc::clone(&store);
        router.register("fingerprint_browser_import_local", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let path_str = require_str(req, &["path"], "path")?;
                let path = Path::new(&path_str);
                if !path.is_file() {
                    return Err(format!(
                        "Fingerprint browser executable not found at '{path_str}'"
                    ));
                }
                let mut guard = store.fp_state.lock().await;
                guard.installed = true;
                guard.kernel_source = Some("localImport".to_string());
                guard.executable_path = Some(path_str.clone());
                guard.custom_executable_path = Some(path_str);
                save_json_struct(&store.fp_state_path(), &*guard)?;
                drop(guard);
                to_json_value(store.build_fp_status(None).await)
            }
        });
    }

    // 8. fingerprint_browser_uninstall
    {
        let store = Arc::clone(&store);
        router.register("fingerprint_browser_uninstall", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let clear_custom = req
                    .get("clearCustomPath")
                    .or_else(|| req.get("clear_custom_path"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);

                {
                    let mut running = store.fp_running.lock().await;
                    for (_, (_, child)) in running.drain() {
                        if let Some(mut proc) = child {
                            let _ = proc.kill().await;
                        }
                    }
                }
                store.fp_preview_targets.lock().await.clear();

                let mut guard = store.fp_state.lock().await;
                guard.installed = false;
                guard.kernel_source = None;
                guard.kernel_version = None;
                guard.executable_path = None;
                if clear_custom {
                    guard.custom_executable_path = None;
                }
                save_json_struct(&store.fp_state_path(), &*guard)?;
                drop(guard);
                to_json_value(store.build_fp_status(None).await)
            }
        });
    }

    // 9. fingerprint_browser_update_settings
    {
        let store = Arc::clone(&store);
        router.register("fingerprint_browser_update_settings", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let mut guard = store.fp_state.lock().await;
                if let Some(enabled) = req.get("enabled").and_then(Value::as_bool) {
                    guard.enabled = enabled;
                }
                if let Some(use_sw) = req
                    .get("useWithSlipwing")
                    .or_else(|| req.get("use_with_slipwing"))
                    .and_then(Value::as_bool)
                {
                    guard.use_with_slipwing = use_sw;
                }
                if let Some(mirror_val) = req
                    .get("downloadMirrorPrefix")
                    .or_else(|| req.get("download_mirror_prefix"))
                {
                    guard.download_mirror_prefix = mirror_val
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string);
                }
                save_json_struct(&store.fp_state_path(), &*guard)?;
                drop(guard);
                to_json_value(store.build_fp_status(None).await)
            }
        });
    }

    // 10. fingerprint_browser_upsert_profile
    {
        let store = Arc::clone(&store);
        router.register("fingerprint_browser_upsert_profile", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req: FingerprintProfileUpsert = parse_request(&params)?;
                let name = req.name.trim().to_string();
                if name.is_empty() {
                    return Err("Profile name must not be empty".to_string());
                }
                let now = now_rfc3339();
                let mut guard = store.fp_state.lock().await;
                let profile_id = req
                    .id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("fp-{}", &Uuid::new_v4().simple().to_string()[..8]));

                let result = if let Some(existing) =
                    guard.profiles.iter_mut().find(|p| p.id == profile_id)
                {
                    existing.name = name;
                    if let Some(d) = req.description {
                        existing.description = d;
                    }
                    if let Some(s) = req.seed {
                        existing.seed = s;
                    }
                    if req.platform.is_some() {
                        existing.platform = req.platform;
                    }
                    if req.platform_version.is_some() {
                        existing.platform_version = req.platform_version;
                    }
                    if let Some(b) = req.brand {
                        existing.brand = b;
                    }
                    if req.brand_version.is_some() {
                        existing.brand_version = req.brand_version;
                    }
                    if req.hardware_concurrency.is_some() {
                        existing.hardware_concurrency = req.hardware_concurrency;
                    }
                    if req.timezone.is_some() {
                        existing.timezone = req.timezone;
                    }
                    if req.lang.is_some() {
                        existing.lang = req.lang;
                    }
                    if req.accept_lang.is_some() {
                        existing.accept_lang = req.accept_lang;
                    }
                    if req.proxy_server.is_some() {
                        existing.proxy_server = req.proxy_server;
                    }
                    if let Some(ds) = req.disable_spoofing {
                        existing.disable_spoofing = ds;
                    }
                    existing.updated_at = now;
                    existing.clone()
                } else {
                    let seed = req.seed.unwrap_or_else(|| {
                        let bytes = Uuid::new_v4().into_bytes();
                        u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) % 900_000
                            + 100_000
                    });
                    let profile = FingerprintProfile {
                        id: profile_id.clone(),
                        name,
                        description: req.description.unwrap_or_default(),
                        seed,
                        platform: req.platform,
                        platform_version: req.platform_version,
                        brand: req.brand.unwrap_or_else(default_fp_brand),
                        brand_version: req.brand_version,
                        hardware_concurrency: req.hardware_concurrency,
                        timezone: req.timezone,
                        lang: req.lang,
                        accept_lang: req.accept_lang,
                        proxy_server: req.proxy_server,
                        disable_spoofing: req.disable_spoofing.unwrap_or_default(),
                        created_at: now.clone(),
                        updated_at: now,
                    };
                    guard.profiles.push(profile.clone());
                    profile
                };

                let profile_dir = store
                    .fp_profiles_dir()
                    .join(sanitize_path_component(&result.id));
                let _ = fs::create_dir_all(&profile_dir);
                save_json_struct(&store.fp_state_path(), &*guard)?;
                to_json_value(result)
            }
        });
    }

    // 11. fingerprint_browser_delete_profile
    {
        let store = Arc::clone(&store);
        router.register("fingerprint_browser_delete_profile", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let profile_id = require_str(req, &["profileId", "profile_id"], "profileId")?;
                let remove_data_dir = req
                    .get("removeDataDir")
                    .or_else(|| req.get("remove_data_dir"))
                    .and_then(Value::as_bool)
                    .unwrap_or(true);

                if let Some((_, Some(mut proc))) = store.fp_running.lock().await.remove(&profile_id)
                {
                    let _ = proc.kill().await;
                }
                store
                    .fp_preview_targets
                    .lock()
                    .await
                    .retain(|(pid, _), _| pid != &profile_id);

                let mut guard = store.fp_state.lock().await;
                guard.profiles.retain(|p| p.id != profile_id);
                if guard.profiles.is_empty() {
                    let fallback = PersistedFingerprintBrowserState::default();
                    guard.profiles = fallback.profiles;
                    guard.default_profile_id = fallback.default_profile_id;
                } else if guard.default_profile_id == profile_id {
                    guard.default_profile_id = guard.profiles[0].id.clone();
                }
                if remove_data_dir {
                    let dir = store
                        .fp_profiles_dir()
                        .join(sanitize_path_component(&profile_id));
                    if dir.exists() {
                        let _ = fs::remove_dir_all(&dir);
                    }
                }
                save_json_struct(&store.fp_state_path(), &*guard)?;
                drop(guard);
                to_json_value(store.build_fp_status(None).await)
            }
        });
    }

    // 12. fingerprint_browser_set_default_profile
    {
        let store = Arc::clone(&store);
        router.register("fingerprint_browser_set_default_profile", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let profile_id = require_str(req, &["profileId", "profile_id"], "profileId")?;
                let mut guard = store.fp_state.lock().await;
                if !guard.profiles.iter().any(|p| p.id == profile_id) {
                    return Err(format!("Fingerprint profile '{profile_id}' not found"));
                }
                guard.default_profile_id = profile_id;
                save_json_struct(&store.fp_state_path(), &*guard)?;
                drop(guard);
                to_json_value(store.build_fp_status(None).await)
            }
        });
    }

    // 13. fingerprint_browser_launch_profile
    {
        let store = Arc::clone(&store);
        router.register("fingerprint_browser_launch_profile", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let mode = extract_str(req, &["mode"]).unwrap_or("cdp").to_string();
                let headed = req.get("headed").and_then(Value::as_bool).unwrap_or(mode == "login");
                let requested_profile = extract_str(req, &["profileId", "profile_id"]).map(str::to_string);

                let (profile, exe_path) = {
                    let guard = store.fp_state.lock().await;
                    let pid = requested_profile.unwrap_or_else(|| guard.default_profile_id.clone());
                    let profile = guard
                        .profiles
                        .iter()
                        .find(|p| p.id == pid)
                        .cloned()
                        .ok_or_else(|| format!("Fingerprint profile '{pid}' not found"))?;
                    let exe = guard
                        .executable_path
                        .clone()
                        .filter(|p| Path::new(p).is_file())
                        .ok_or_else(|| {
                            "Fingerprint browser kernel is not installed; import a local Chromium executable first"
                                .to_string()
                        })?;
                    (profile, exe)
                };

                store.reap_exited_fp_children().await;
                if let Some((existing, _)) = store.fp_running.lock().await.get(&profile.id) {
                    return to_json_value(existing.clone());
                }

                let user_data_dir = store
                    .fp_profiles_dir()
                    .join(sanitize_path_component(&profile.id));
                let dir_for_task = user_data_dir.clone();
                tokio::task::spawn_blocking(move || fs::create_dir_all(&dir_for_task))
                    .await
                    .map_err(|err| format!("Failed to join profile data dir task: {err}"))?
                    .map_err(|err| format!("Failed to create profile data dir: {err}"))?;

                let (_, cdp_port, _) = allocate_local_port(None, false)?;
                let mut cmd = Command::new(&exe_path);
                cmd.kill_on_drop(true);
                cmd.arg(format!("--user-data-dir={}", user_data_dir.display()));
                cmd.arg(format!("--remote-debugging-port={cdp_port}"));
                if !headed {
                    cmd.arg("--headless=new");
                }
                if let Some(url) = extract_str(req, &["url"]).filter(|s| !s.trim().is_empty()) {
                    cmd.arg(url);
                }

                let child = cmd.spawn().map_err(|err| {
                    format!("Failed to launch fingerprint browser '{exe_path}': {err}")
                })?;
                let pid = child.id().unwrap_or(0);
                let cdp_url = format!("http://127.0.0.1:{cdp_port}");
                let ws_endpoint = format!("ws://127.0.0.1:{cdp_port}/devtools/browser");
                let instance = RunningBrowserInstance {
                    profile_id: profile.id.clone(),
                    profile_name: profile.name,
                    pid,
                    mode,
                    headed,
                    cdp_port: Some(cdp_port),
                    cdp_url: Some(cdp_url),
                    ws_endpoint: Some(ws_endpoint),
                    user_data_dir: user_data_dir.to_string_lossy().into_owned(),
                    started_at: now_rfc3339(),
                };
                store
                    .fp_running
                    .lock()
                    .await
                    .insert(profile.id, (instance.clone(), Some(child)));
                to_json_value(instance)
            }
        });
    }

    // 14. fingerprint_browser_stop_profile
    {
        let store = Arc::clone(&store);
        router.register("fingerprint_browser_stop_profile", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let profile_id = require_str(req, &["profileId", "profile_id"], "profileId")?;
                let removed = store.fp_running.lock().await.remove(&profile_id);
                store
                    .fp_preview_targets
                    .lock()
                    .await
                    .retain(|(pid, _), _| pid != &profile_id);
                match removed {
                    Some((_, Some(mut child))) => {
                        let _ = child.kill().await;
                        Ok(Value::Bool(true))
                    }
                    Some((_, None)) => Ok(Value::Bool(true)),
                    None => Ok(Value::Bool(false)),
                }
            }
        });
    }

    // 15. fingerprint_browser_open_runtime_dir
    {
        let store = Arc::clone(&store);
        router.register("fingerprint_browser_open_runtime_dir", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let dir = store.fp_runtime_dir();
                fs::create_dir_all(&dir)
                    .map_err(|err| format!("Failed to create fingerprint runtime dir: {err}"))?;
                Ok(Value::String(dir.to_string_lossy().into_owned()))
            }
        });
    }

    // 16. fingerprint_browser_open_preview_target
    {
        let store = Arc::clone(&store);
        router.register("fingerprint_browser_open_preview_target", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let url = require_str(req, &["url"], "url")?;
                let target_id = extract_str(req, &["targetId", "target_id"])
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("target-{}", &Uuid::new_v4().simple().to_string()[..12]));
                let profile_id = match extract_str(req, &["profileId", "profile_id"]) {
                    Some(pid) if !pid.trim().is_empty() => pid.to_string(),
                    _ => store.fp_state.lock().await.default_profile_id.clone(),
                };
                store.reap_exited_fp_children().await;
                let cdp_port = store
                    .fp_running
                    .lock()
                    .await
                    .get(&profile_id)
                    .and_then(|(inst, _)| inst.cdp_port)
                    .unwrap_or(9222);
                let cdp_url = format!("http://127.0.0.1:{cdp_port}");
                let page_ws_url = format!("ws://127.0.0.1:{cdp_port}/devtools/page/{target_id}");
                let info = PreviewTargetInfo {
                    profile_id: profile_id.clone(),
                    cdp_port,
                    cdp_url,
                    target_id: target_id.clone(),
                    page_ws_url,
                    url: url.clone(),
                    title: url,
                };
                store
                    .fp_preview_targets
                    .lock()
                    .await
                    .insert((profile_id, target_id), info.clone());
                to_json_value(info)
            }
        });
    }

    // 17. fingerprint_browser_close_preview_target
    {
        let store = Arc::clone(&store);
        router.register("fingerprint_browser_close_preview_target", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let profile_id = require_str(req, &["profileId", "profile_id"], "profileId")?;
                let target_id = require_str(req, &["targetId", "target_id"], "targetId")?;
                let removed = store
                    .fp_preview_targets
                    .lock()
                    .await
                    .remove(&(profile_id, target_id))
                    .is_some();
                Ok(Value::Bool(removed))
            }
        });
    }

    // ---- Peer Host (6 commands) ----

    // 18. peer_host_invoke_complete
    {
        let store = Arc::clone(&store);
        router.register("peer_host_invoke_complete", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let id = require_str(req, &["id"], "id")?;
                let ok = req.get("ok").and_then(Value::as_bool).unwrap_or(false);
                let value = req.get("value").cloned();
                let error = extract_str(req, &["error"]).map(str::to_string);
                store.prune_peer_pending_invokes().await;
                let sender = store.peer_pending_invokes.lock().await.remove(&id);
                if let Some((_, tx)) = sender {
                    let _ = tx.send(PeerHostInvokeResult { ok, value, error });
                    Ok(Value::Null)
                } else {
                    Err(format!("unknown peer host invoke id: {id}"))
                }
            }
        });
    }

    // 19. peer_host_bridge_ready
    {
        let store = Arc::clone(&store);
        router.register("peer_host_bridge_ready", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let ready = req
                    .get("ready")
                    .and_then(Value::as_bool)
                    .ok_or_else(|| "Missing 'ready' boolean parameter".to_string())?;
                store.peer_bridge_ready.store(ready, Ordering::SeqCst);
                events.emit("peer-host://bridge-ready", json!({ "ready": ready }));
                Ok(Value::Null)
            }
        });
    }

    // 20. peer_control_attach
    {
        let store = Arc::clone(&store);
        router.register("peer_control_attach", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let controller_id = require_str(
                    req,
                    &["controllerDeviceId", "controller_device_id"],
                    "controllerDeviceId",
                )?;
                let mut controllers = store.peer_controllers.lock().await;
                controllers.insert(controller_id.clone());
                let count = controllers.len();
                drop(controllers);
                events.emit(
                    "peer-host://controllers-changed",
                    json!({ "action": "attach", "controllerDeviceId": controller_id, "count": count }),
                );
                Ok(Value::Null)
            }
        });
    }

    // 21. peer_control_detach
    {
        let store = Arc::clone(&store);
        router.register("peer_control_detach", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let controller_id = require_str(
                    req,
                    &["controllerDeviceId", "controller_device_id"],
                    "controllerDeviceId",
                )?;
                let mut controllers = store.peer_controllers.lock().await;
                controllers.remove(&controller_id);
                let count = controllers.len();
                drop(controllers);
                events.emit(
                    "peer-host://controllers-changed",
                    json!({ "action": "detach", "controllerDeviceId": controller_id, "count": count }),
                );
                Ok(Value::Null)
            }
        });
    }

    // 22. peer_mode_ping
    {
        let store = Arc::clone(&store);
        router.register("peer_mode_ping", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let device = store.ensure_device_info();
                let host_ui_ready = store.peer_bridge_ready.load(Ordering::SeqCst);
                Ok(json!({
                    "ok": true,
                    "peer": true,
                    "device_id": device.device_id,
                    "host_type": "desktop",
                    "capabilities": {
                        "cancel_tool": true,
                        "tool_catalog": true,
                        "peer_attachment_status_v1": true,
                    },
                    "surface_registry_digest": "flint-daemon-v1",
                    "host_ui_ready": host_ui_ready,
                }))
            }
        });
    }

    // 23. peer_controller_set_active
    {
        let store = Arc::clone(&store);
        router.register("peer_controller_set_active", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let active = req
                    .get("active")
                    .and_then(Value::as_bool)
                    .ok_or_else(|| "Missing 'active' boolean parameter".to_string())?;
                store.peer_controller_active.store(active, Ordering::SeqCst);
                Ok(Value::Null)
            }
        });
    }
}

// ============================================================================
// Unit Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DaemonEventBus;
    use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};

    static TEST_SEQ: AtomicUsize = AtomicUsize::new(0);

    fn fresh_temp_dir(label: &str) -> PathBuf {
        let seq = TEST_SEQ.fetch_add(1, AtomicOrdering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "flint-daemon-rpc-rsv-{label}-{}-{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create isolated test dir");
        dir
    }

    fn setup_router(
        label: &str,
    ) -> (
        PathBuf,
        Arc<RemoteSparkVoiceStore>,
        DaemonRouter,
        DaemonEventBus,
    ) {
        let dir = fresh_temp_dir(label);
        let config_store = Arc::new(ConfigStore::new(dir.join("config").join("app.json")));
        let ssh_cfg = dir.join("ssh_config");
        fs::write(
            &ssh_cfg,
            r#"
Host prod-app
    HostName 10.0.0.42
    Port 2222
    User deploy
    IdentityFile ~/.ssh/id_ed25519
    ForwardAgent yes
    ProxyJump bastion

Host *.internal
    User ops
    Port 2200

Host *
    User fallback
"#,
        )
        .expect("write test ssh config");

        let store = Arc::new(
            RemoteSparkVoiceStore::new(dir.clone(), config_store).with_ssh_config_path(ssh_cfg),
        );
        let mut router = DaemonRouter::new();
        register_remote_spark_voice_commands(&mut router, Arc::clone(&store));
        let events = DaemonEventBus::new(128);
        (dir, store, router, events)
    }

    #[tokio::test]
    async fn registers_exact_135_commands_without_duplicates() {
        let (dir, _store, router, _events) = setup_router("count");
        let commands = router.registered_commands();
        assert_eq!(commands.len(), 135, "expected exactly 135 commands");
        assert!(
            commands.iter().any(|c| c == "flint_spark_worker"),
            "flint_spark_worker should be registered to supersede flint_native stub"
        );
        assert!(
            commands.iter().any(|c| c == "flint_spark_worker_call"),
            "flint_spark_worker_call should be registered"
        );

        // Ensure commands already owned by flint_native.rs (other than flint_spark_worker)
        // are NOT duplicated here.
        for excluded in [
            "flint_spark_list",
            "flint_spark_surface_mark_ready",
            "flint_spark_surface_report_result",
            "dispatch_list_jobs",
            "dispatch_list_targets",
        ] {
            assert!(
                !commands.iter().any(|c| c == excluded),
                "unexpected duplicate command: {excluded}"
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn ssh_config_saved_connections_remote_fs_and_port_forwards() {
        let (dir, _store, router, events) = setup_router("ssh");

        // ~/.ssh/config parsing
        let hosts = router
            .dispatch("ssh_list_config_hosts", json!({}), events.clone())
            .await;
        assert!(hosts.error.is_none(), "{:?}", hosts.error);
        let host_arr = hosts.result.as_ref().unwrap().as_array().unwrap();
        assert_eq!(host_arr.len(), 1);
        assert_eq!(host_arr[0]["host"], "prod-app");
        assert_eq!(host_arr[0]["port"], 2222);
        assert_eq!(host_arr[0]["proxyJump"], "bastion");

        let lookup = router
            .dispatch(
                "ssh_get_config",
                json!({ "host": "db.internal" }),
                events.clone(),
            )
            .await;
        assert_eq!(lookup.result.as_ref().unwrap()["found"], true);
        assert_eq!(lookup.result.as_ref().unwrap()["config"]["user"], "ops");
        assert_eq!(lookup.result.as_ref().unwrap()["config"]["port"], 2200);

        // Save connection (never leaks plaintext password to disk)
        let save_res = router
            .dispatch(
                "ssh_save_connection",
                json!({
                    "config": {
                        "id": "conn-1",
                        "name": "Local Test",
                        "host": "local",
                        "port": 22,
                        "username": "dev",
                        "auth": { "type": "Password", "password": "super-secret-password" }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(save_res.error.is_none(), "{:?}", save_res.error);
        let raw_saved = fs::read_to_string(dir.join("ssh_connections.json")).unwrap();
        assert!(!raw_saved.contains("super-secret-password"));

        let has_pw = router
            .dispatch(
                "ssh_has_stored_password",
                json!({ "connectionId": "conn-1" }),
                events.clone(),
            )
            .await;
        assert_eq!(has_pw.result, Some(Value::Bool(true)));

        let saved_list = router
            .dispatch("ssh_list_saved_connections", json!({}), events.clone())
            .await;
        assert_eq!(
            saved_list.result.as_ref().unwrap().as_array().unwrap().len(),
            1
        );

        // Connect local session & exercise remote FS commands
        let connected = router
            .dispatch(
                "ssh_connect",
                json!({
                    "config": {
                        "id": "conn-1",
                        "name": "Local Test",
                        "host": "local",
                        "port": 22,
                        "username": "dev",
                        "auth": { "type": "None" }
                    }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(connected.result.as_ref().unwrap()["success"], true);

        let is_conn = router
            .dispatch(
                "ssh_is_connected",
                json!({ "connectionId": "conn-1" }),
                events.clone(),
            )
            .await;
        assert_eq!(is_conn.result, Some(Value::Bool(true)));

        let sample_dir = dir.join("remote_root");
        let sample_file = sample_dir.join("hello.txt");
        let moved_file = sample_dir.join("renamed.txt");
        let dl_file = dir.join("downloaded.txt");

        let mk = router
            .dispatch(
                "remote_create_dir",
                json!({
                    "connectionId": "conn-1",
                    "path": sample_dir.to_string_lossy(),
                    "recursive": true
                }),
                events.clone(),
            )
            .await;
        assert!(mk.error.is_none(), "{:?}", mk.error);

        let wr = router
            .dispatch(
                "remote_write_file",
                json!({
                    "connectionId": "conn-1",
                    "path": sample_file.to_string_lossy(),
                    "content": "hello-remote"
                }),
                events.clone(),
            )
            .await;
        assert!(wr.error.is_none(), "{:?}", wr.error);

        let rd = router
            .dispatch(
                "remote_read_file",
                json!({
                    "connectionId": "conn-1",
                    "path": sample_file.to_string_lossy()
                }),
                events.clone(),
            )
            .await;
        assert_eq!(rd.result, Some(Value::String("hello-remote".to_string())));

        let dl = router
            .dispatch(
                "remote_download_to_local_path",
                json!({
                    "connectionId": "conn-1",
                    "remotePath": sample_file.to_string_lossy(),
                    "localPath": dl_file.to_string_lossy(),
                    "transferId": "tx-1"
                }),
                events.clone(),
            )
            .await;
        assert!(dl.error.is_none(), "{:?}", dl.error);
        assert_eq!(fs::read_to_string(&dl_file).unwrap(), "hello-remote");

        let rn = router
            .dispatch(
                "remote_rename",
                json!({
                    "connectionId": "conn-1",
                    "oldPath": sample_file.to_string_lossy(),
                    "newPath": moved_file.to_string_lossy()
                }),
                events.clone(),
            )
            .await;
        assert!(rn.error.is_none());

        let exists = router
            .dispatch(
                "remote_exists",
                json!({
                    "connectionId": "conn-1",
                    "path": moved_file.to_string_lossy()
                }),
                events.clone(),
            )
            .await;
        assert_eq!(exists.result, Some(Value::Bool(true)));

        // Port forwards
        let pf = router
            .dispatch(
                "ssh_start_port_forward",
                json!({
                    "request": {
                        "connectionId": "conn-1",
                        "remotePort": 8080,
                        "label": "API"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(pf.error.is_none(), "{:?}", pf.error);
        let pf_id = pf.result.as_ref().unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(pf.result.as_ref().unwrap()["localPort"].as_u64().unwrap() > 0);

        let pf_list = router
            .dispatch(
                "ssh_list_port_forwards",
                json!({ "connectionId": "conn-1" }),
                events.clone(),
            )
            .await;
        assert_eq!(pf_list.result.as_ref().unwrap().as_array().unwrap().len(), 1);

        let pf_stop = router
            .dispatch(
                "ssh_stop_port_forward",
                json!({ "forwardId": pf_id }),
                events.clone(),
            )
            .await;
        assert!(pf_stop.error.is_none());

        // Remote workspace open/get/close
        let open_ws = router
            .dispatch(
                "remote_open_workspace",
                json!({
                    "connectionId": "conn-1",
                    "remotePath": sample_dir.to_string_lossy()
                }),
                events.clone(),
            )
            .await;
        assert!(open_ws.error.is_none());
        let ws_info = router
            .dispatch("remote_get_workspace_info", json!({}), events.clone())
            .await;
        assert_eq!(ws_info.result.as_ref().unwrap()["connectionId"], "conn-1");

        let _ = router
            .dispatch("ssh_disconnect", json!({ "connectionId": "conn-1" }), events)
            .await;
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn remote_connect_account_devices_and_dispatch_lifecycle() {
        let (dir, _store, router, events) = setup_router("rc-dispatch");

        let dev = router
            .dispatch("remote_connect_get_device_info", json!({}), events.clone())
            .await;
        assert!(dev.error.is_none());
        let dev_id = dev.result.as_ref().unwrap()["device_id"]
            .as_str()
            .unwrap()
            .to_string();

        let started = router
            .dispatch(
                "remote_connect_start",
                json!({ "request": { "method": "lan", "lan_ip": "192.168.1.50" } }),
                events.clone(),
            )
            .await;
        assert!(started.error.is_none(), "{:?}", started.error);
        assert_eq!(started.result.as_ref().unwrap()["pairing_state"], "waiting_for_scan");

        let status = router
            .dispatch("remote_connect_status", json!({}), events.clone())
            .await;
        assert_eq!(status.result.as_ref().unwrap()["relay_connected"], true);

        let _ = router
            .dispatch(
                "account_update_device_alias",
                json!({ "request": { "device_id": dev_id, "device_alias": "Workstation" } }),
                events.clone(),
            )
            .await;
        let devices = router
            .dispatch("account_list_devices", json!({}), events.clone())
            .await;
        assert_eq!(devices.result.as_ref().unwrap()[0]["device_alias"], "Workstation");

        // Dispatch submit -> status -> append -> continue -> transcript -> cancel
        let ws_dir = dir.join("ws");
        fs::create_dir_all(&ws_dir).unwrap();
        fs::write(ws_dir.join("readme.md"), "flint-dispatch").unwrap();

        let sub = router
            .dispatch(
                "dispatch_submit",
                json!({
                    "request": {
                        "target": { "kind": "local" },
                        "includeUncommitted": false,
                        "jobId": "job-1",
                        "sessionId": "sess-1",
                        "agentType": "Standard",
                        "prompt": "Run checks",
                        "approvalPolicy": "auto",
                        "sourceWorkspacePath": ws_dir.to_string_lossy()
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(sub.error.is_none(), "{:?}", sub.error);
        assert_eq!(sub.result.as_ref().unwrap()["accepted"], true);

        let q_file = router
            .dispatch(
                "dispatch_query",
                json!({ "request": { "jobId": "job-1", "kind": "readFile", "filePath": "readme.md" } }),
                events.clone(),
            )
            .await;
        assert_eq!(q_file.result.as_ref().unwrap()["content"], "flint-dispatch");

        let saved_tr = router
            .dispatch(
                "dispatch_save_transcript",
                json!({
                    "request": {
                        "jobId": "job-1",
                        "transcript": { "schemaVersion": 5, "jobId": "job-1", "sessionId": "sess-1", "cursor": 1, "dialogTurns": [], "appliedEventIds": [], "eventLogComplete": true, "historyTruncated": false, "omittedEventCount": 0 }
                    }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(saved_tr.result, Some(Value::Bool(true)));

        let loaded_tr = router
            .dispatch(
                "dispatch_load_transcript",
                json!({ "request": { "jobId": "job-1" } }),
                events.clone(),
            )
            .await;
        assert_eq!(loaded_tr.result.as_ref().unwrap()["schemaVersion"], 5);

        let cancelled = router
            .dispatch(
                "dispatch_cancel",
                json!({ "request": { "jobId": "job-1" } }),
                events,
            )
            .await;
        assert_eq!(cancelled.result.as_ref().unwrap()["cancelled"], true);

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn voice_catalog_vocab_persistence_correction_and_workspace_scan() {
        let (dir, _store, router, events) = setup_router("voice");

        let cat = router
            .dispatch("flint_voice_get_catalog", json!({ "request": {} }), events.clone())
            .await;
        assert!(cat.error.is_none());
        let models = cat.result.as_ref().unwrap()["models"].as_array().unwrap();
        assert_eq!(models.len(), 3);
        assert_eq!(models[0]["id"], "sensevoice-small-int8");
        assert_eq!(models[0]["recommended"], true);

        let added = router
            .dispatch(
                "flint_voice_vocab_add",
                json!({
                    "request": {
                        "entries": [
                            { "term": "SenseVoice", "aliases": ["sans voice"], "source": "manual" }
                        ]
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(added.error.is_none(), "{:?}", added.error);
        assert_eq!(added.result.as_ref().unwrap()["added"], 1);
        assert!(dir.join("voice_vocab.json").is_file());

        let corrected = router
            .dispatch(
                "flint_voice_correct",
                json!({ "request": { "text": "we use sans voice locally" } }),
                events.clone(),
            )
            .await;
        assert_eq!(
            corrected.result.as_ref().unwrap()["text"],
            "we use SenseVoice locally"
        );
        assert_eq!(
            corrected.result.as_ref().unwrap()["changes"]
                .as_array()
                .unwrap()
                .len(),
            1
        );

        // Scan workspace terms
        let project_dir = dir.join("FlintDaemonRepo");
        fs::create_dir_all(&project_dir).unwrap();
        fs::write(
            project_dir.join("Cargo.toml"),
            "[package]\nname = \"flint-daemon-rpc\"\n",
        )
        .unwrap();
        let scanned = router
            .dispatch(
                "flint_voice_vocab_scan_workspace",
                json!({ "request": { "workspacePath": project_dir.to_string_lossy(), "limit": 10 } }),
                events.clone(),
            )
            .await;
        let terms = scanned.result.as_ref().unwrap()["terms"].as_array().unwrap();
        assert!(terms.iter().any(|t| t == "flint-daemon-rpc"));

        let removed = router
            .dispatch(
                "flint_voice_vocab_remove",
                json!({ "request": { "term": "sensevoice" } }),
                events,
            )
            .await;
        assert!(removed.result.as_ref().unwrap()["terms"]
            .as_array()
            .unwrap()
            .is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn spark_crud_db_snapshots_bundle_bus_agent_and_pip() {
        let (dir, _store, router, events) = setup_router("spark");

        let created = router
            .dispatch(
                "flint_spark_create",
                json!({
                    "request": {
                        "name": "Budget Tracker",
                        "description": "Tracks monthly expenses",
                        "source": {
                            "html": "<h1>Budget</h1>",
                            "css": "body { color: white; }",
                            "ui_js": "console.log('hi');",
                            "esm_dependencies": [],
                            "worker_js": "",
                            "npm_dependencies": []
                        },
                        "permissions": { "db": true, "flint.items": true }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(created.error.is_none(), "{:?}", created.error);
        let spark_id = created.result.as_ref().unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();

        // Storage get/set
        let _ = router
            .dispatch(
                "flint_spark_storage",
                json!({ "request": { "op": "set", "sparkId": spark_id, "key": "theme", "value": "dark" } }),
                events.clone(),
            )
            .await;
        let got_kv = router
            .dispatch(
                "flint_spark_storage",
                json!({ "request": { "op": "get", "sparkId": spark_id, "key": "theme" } }),
                events.clone(),
            )
            .await;
        assert_eq!(got_kv.result, Some(Value::String("dark".to_string())));

        // Spark DB execute & query
        let _ = router
            .dispatch(
                "flint_spark_db_execute",
                json!({ "request": { "sparkId": spark_id, "sql": "CREATE TABLE items (id INTEGER, title TEXT)" } }),
                events.clone(),
            )
            .await;
        let inserted = router
            .dispatch(
                "flint_spark_db_execute",
                json!({
                    "request": {
                        "sparkId": spark_id,
                        "sql": "INSERT INTO items (id, title) VALUES (?, ?)",
                        "params": [{ "type": "integer", "value": 1 }, { "type": "text", "value": "Coffee" }]
                    }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(inserted.result, Some(json!(1)));

        let queried = router
            .dispatch(
                "flint_spark_db_query",
                json!({ "request": { "sparkId": spark_id, "sql": "SELECT id, title FROM items WHERE id = ?", "params": [{ "type": "integer", "value": 1 }] } }),
                events.clone(),
            )
            .await;
        assert!(queried.error.is_none(), "{:?}", queried.error);
        assert_eq!(queried.result.as_ref().unwrap()["rows"][0][1]["value"], "Coffee");

        // Flint Bus authorization
        let bus_ok = router
            .dispatch(
                "flint_spark_bus_authorize",
                json!({ "request": { "sparkId": spark_id, "capability": "items.read" } }),
                events.clone(),
            )
            .await;
        assert_eq!(bus_ok.result.as_ref().unwrap()["permission"], "flint.items");

        let bus_denied = router
            .dispatch(
                "flint_spark_bus_authorize",
                json!({ "request": { "sparkId": spark_id, "capability": "schedule.run" } }),
                events.clone(),
            )
            .await;
        assert!(bus_denied.error.is_some());

        // Snapshot capture & list
        let snap = router
            .dispatch(
                "flint_spark_snapshot_capture",
                json!({ "request": { "sparkId": spark_id, "reason": "initial" } }),
                events.clone(),
            )
            .await;
        assert!(snap.error.is_none(), "{:?}", snap.error);
        let snap_list = router
            .dispatch(
                "flint_spark_snapshot_list",
                json!({ "request": { "sparkId": spark_id } }),
                events.clone(),
            )
            .await;
        assert_eq!(snap_list.result.as_ref().unwrap().as_array().unwrap().len(), 1);

        // Bundle export -> inspect -> import
        let bundle_path = dir.join("budget.spark");
        let exported = router
            .dispatch(
                "flint_spark_bundle_export",
                json!({
                    "request": {
                        "sparkId": spark_id,
                        "archivePath": bundle_path.to_string_lossy(),
                        "name": "Budget Tracker",
                        "version": "1.0.0",
                        "entry": "source/index.html",
                        "permissions": ["db"]
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(exported.error.is_none(), "{:?}", exported.error);
        let inspected = router
            .dispatch(
                "flint_spark_bundle_inspect",
                json!({ "request": { "archivePath": bundle_path.to_string_lossy() } }),
                events.clone(),
            )
            .await;
        assert!(inspected.error.is_none(), "{:?}", inspected.error);
        let review_id = inspected.result.as_ref().unwrap()["reviewId"]
            .as_str()
            .unwrap()
            .to_string();
        let imported = router
            .dispatch(
                "flint_spark_bundle_import",
                json!({ "request": { "reviewId": review_id, "approved": ["db"] } }),
                events.clone(),
            )
            .await;
        assert!(imported.error.is_none(), "{:?}", imported.error);

        // Agent session + run + stale cancel + PiP + slide render
        let ensured = router
            .dispatch(
                "flint_spark_agent_ensure_session",
                json!({ "request": { "appId": spark_id, "appDataWorkspace": "default" } }),
                events.clone(),
            )
            .await;
        assert_eq!(ensured.result.as_ref().unwrap()["created"], true);

        let run = router
            .dispatch(
                "flint_spark_agent_run",
                json!({ "request": { "appId": spark_id, "prompt": "Summarize expenses" } }),
                events.clone(),
            )
            .await;
        assert_eq!(run.result.as_ref().unwrap()["status"], "running");

        let stale = router
            .dispatch(
                "flint_spark_agent_cancel_stale_runs",
                json!({ "request": { "appId": spark_id } }),
                events.clone(),
            )
            .await;
        assert_eq!(stale.result.as_ref().unwrap()["cancelledRuns"], 1);

        let rendered = router
            .dispatch(
                "flint_spark_render_slide_page",
                json!({ "request": { "html": "<div>Slide 1</div>", "format": "svg" } }),
                events,
            )
            .await;
        assert!(rendered
            .result
            .as_ref()
            .unwrap()
            .as_str()
            .unwrap()
            .starts_with("data:image/svg+xml;base64,"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn desktop_cards_computer_use_fingerprint_browser_and_peer_host() {
        let (dir, store, router, events) = setup_router("cards-fp-peer");

        // Seed a checklist card and exercise Desktop Card commands
        {
            let mut cards = store.desktop_cards.lock().await;
            cards.cards.push(DesktopCardRecord {
                id: "card-1".to_string(),
                title: "Daily Checklist".to_string(),
                subtitle: None,
                icon: None,
                accent: Some("accent".to_string()),
                template: json!({
                    "kind": "checklist",
                    "items": [{ "id": "i1", "text": "Ship daemon", "done": false }]
                }),
                data: None,
                data_source: None,
                link: None,
                size: None,
                position: None,
                visible: true,
                always_on_top: false,
                desktop_pinned: Some(false),
                desktop_pin_failure: None,
                desktop_pinning_supported: None,
                origin: None,
                created_at_ms: now_ms(),
                updated_at_ms: now_ms(),
                last_data: None,
            });
            save_json_struct(&store.desktop_cards_path(), &*cards).unwrap();
        }

        let toggled = router
            .dispatch(
                "desktop_card_set_checklist_item",
                json!({ "request": { "cardId": "card-1", "itemId": "i1", "done": true } }),
                events.clone(),
            )
            .await;
        assert_eq!(toggled.result.as_ref().unwrap()["template"]["items"][0]["done"], true);

        let pinned = router
            .dispatch(
                "desktop_card_set_always_on_top",
                json!({ "request": { "cardId": "card-1", "alwaysOnTop": true } }),
                events.clone(),
            )
            .await;
        assert_eq!(pinned.result.as_ref().unwrap()["alwaysOnTop"], true);
        assert_eq!(pinned.result.as_ref().unwrap()["desktopPinned"], false);

        // Computer Use & Slipwing
        let sw_mode = router
            .dispatch(
                "slipwing_set_default_mode",
                json!({ "request": { "mode": "watch" } }),
                events.clone(),
            )
            .await;
        assert_eq!(sw_mode.result.as_ref().unwrap()["defaultMode"], "watch");

        let cu_status = router
            .dispatch("computer_use_get_status", json!({}), events.clone())
            .await;
        assert_eq!(
            cu_status.result.as_ref().unwrap()["slipwing"]["defaultMode"],
            "watch"
        );

        // Fingerprint Browser
        let fp_profile = router
            .dispatch(
                "fingerprint_browser_upsert_profile",
                json!({ "request": { "name": "Research Profile", "seed": 424242 } }),
                events.clone(),
            )
            .await;
        let prof_id = fp_profile.result.as_ref().unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();
        let fp_default = router
            .dispatch(
                "fingerprint_browser_set_default_profile",
                json!({ "request": { "profileId": prof_id } }),
                events.clone(),
            )
            .await;
        assert_eq!(fp_default.result.as_ref().unwrap()["defaultProfileId"], prof_id);

        // Peer Host
        let _ = router
            .dispatch(
                "peer_host_bridge_ready",
                json!({ "request": { "ready": true } }),
                events.clone(),
            )
            .await;
        let _ = router
            .dispatch(
                "peer_control_attach",
                json!({ "controllerDeviceId": "ctrl-1" }),
                events.clone(),
            )
            .await;
        let ping = router
            .dispatch("peer_mode_ping", json!({}), events.clone())
            .await;
        assert_eq!(ping.result.as_ref().unwrap()["ok"], true);
        assert_eq!(ping.result.as_ref().unwrap()["host_ui_ready"], true);

        let _ = router
            .dispatch(
                "peer_controller_set_active",
                json!({ "active": true }),
                events,
            )
            .await;
        assert!(store.peer_controller_active.load(Ordering::SeqCst));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn fingerprint_reaping_transfer_eviction_dispatch_peer_account_and_ssh_discovery_work() {
        let (dir, store, router, events) = setup_router("reap-evict-more");

        // 1. Fingerprint browser reaping & relaunch: insert an already-exited child and verify get_status reaps it
        let mut child = if cfg!(windows) {
            let mut c = Command::new("cmd");
            c.args(["/c", "exit", "0"]);
            c.kill_on_drop(true);
            c.spawn().unwrap()
        } else {
            let mut c = Command::new("sh");
            c.args(["-c", "exit 0"]);
            c.kill_on_drop(true);
            c.spawn().unwrap()
        };
        let _ = child.wait().await;
        {
            let guard = store.fp_state.lock().await;
            let pid_name = guard.default_profile_id.clone();
            drop(guard);
            store.fp_running.lock().await.insert(
                pid_name.clone(),
                (
                    RunningBrowserInstance {
                        profile_id: pid_name,
                        profile_name: "Default".to_string(),
                        pid: 999_999,
                        mode: "cdp".to_string(),
                        headed: false,
                        cdp_port: Some(9222),
                        cdp_url: Some("http://127.0.0.1:9222".to_string()),
                        ws_endpoint: Some("ws://127.0.0.1:9222/devtools/browser".to_string()),
                        user_data_dir: dir.to_string_lossy().into_owned(),
                        started_at: now_rfc3339(),
                    },
                    Some(child),
                ),
            );
        }
        let fp_status = router
            .dispatch("fingerprint_browser_get_status", json!({}), events.clone())
            .await
            .result
            .unwrap();
        assert!(
            fp_status["runningInstances"].as_array().unwrap().is_empty(),
            "exited child must be reaped from fp_running"
        );

        // Also test fingerprint_browser_open_preview_target -> close_preview_target -> delete_profile -> uninstall
        let preview = router
            .dispatch(
                "fingerprint_browser_open_preview_target",
                json!({ "request": { "url": "https://example.com" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        let target_id = preview["targetId"].as_str().unwrap().to_string();
        let profile_id = preview["profileId"].as_str().unwrap().to_string();
        assert_eq!(
            router
                .dispatch(
                    "fingerprint_browser_close_preview_target",
                    json!({ "request": { "profileId": profile_id, "targetId": target_id } }),
                    events.clone(),
                )
                .await
                .result
                .unwrap(),
            Value::Bool(true)
        );

        // 2. cancel_transfer uses FIFO eviction (does NOT wipe active entries at 256!)
        for i in 0..260 {
            assert!(router
                .dispatch(
                    "cancel_transfer",
                    json!({ "request": { "transferId": format!("tx-{i}") } }),
                    events.clone(),
                )
                .await
                .error
                .is_none());
        }
        {
            let cancelled = store.cancelled_transfers.lock().await;
            assert_eq!(cancelled.len(), MAX_CANCELLED_TRANSFERS);
            assert!(!cancelled.contains("tx-0"), "oldest entry should be evicted");
            assert!(
                cancelled.contains("tx-259"),
                "newest entry must NOT be wiped by abrupt clear()"
            );
            assert!(cancelled.contains("tx-4"));
        }

        // 3. Dispatch probe_target, status, append, answer, continue, sync_result
        let probed = router
            .dispatch(
                "dispatch_probe_target",
                json!({ "request": { "target": { "kind": "local" } } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(probed["cliInstalled"], true);

        let ws_dir = dir.join("dispatch_ws");
        fs::create_dir_all(&ws_dir).unwrap();
        let _ = router
            .dispatch(
                "dispatch_submit",
                json!({
                    "request": {
                        "jobId": "job-test-2",
                        "target": { "kind": "local" },
                        "sessionId": "ds-2",
                        "sourceWorkspacePath": ws_dir.to_string_lossy(),
                        "prompt": "Run checks",
                        "agentType": "Standard",
                        "approvalPolicy": "ask"
                    }
                }),
                events.clone(),
            )
            .await;

        let status = router
            .dispatch(
                "dispatch_status",
                json!({ "request": { "jobId": "job-test-2", "cursor": 0 } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(status["state"], "queued");

        let appended = router
            .dispatch(
                "dispatch_append",
                json!({ "request": { "jobId": "job-test-2", "content": "note" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(appended["accepted"], true);

        let answered = router
            .dispatch(
                "dispatch_answer",
                json!({
                    "request": {
                        "jobId": "job-test-2",
                        "requestId": "perm-1",
                        "reply": "allow"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(answered.error.is_none());

        let cont = router
            .dispatch(
                "dispatch_continue",
                json!({
                    "request": {
                        "jobId": "job-test-2",
                        "turnId": "turn-2",
                        "prompt": "next step"
                    }
                }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(cont["accepted"], true);

        let synced = router
            .dispatch(
                "dispatch_sync_result",
                json!({ "request": { "jobId": "job-test-2" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(synced["branch"], "dispatch/job-test-2");

        // 4. Account session subscription roundtrip
        let sub = router
            .dispatch(
                "account_subscribe_session",
                json!({ "request": { "targetDeviceId": "dev-1", "sessionId": "s-acct" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        let sub_id = sub.as_str().unwrap().to_string();
        assert!(router
            .dispatch(
                "account_load_older_session",
                json!({ "request": { "subscriptionId": sub_id } }),
                events.clone(),
            )
            .await
            .error
            .is_none());
        assert!(router
            .dispatch(
                "account_unsubscribe_session",
                json!({ "request": { "subscriptionId": sub_id } }),
                events.clone(),
            )
            .await
            .error
            .is_none());

        // 5. Peer host pending invoke completion & stale/expired pruning
        let (tx_live, rx_live) = oneshot::channel();
        let (tx_stale, _rx_stale) = oneshot::channel();
        store
            .insert_peer_pending_invoke_for_test(
                "inv-stale".to_string(),
                Instant::now() - Duration::from_secs(PEER_PENDING_INVOKE_TTL_SECS + 10),
                tx_stale,
            )
            .await;
        store
            .insert_peer_pending_invoke_for_test("inv-live".to_string(), Instant::now(), tx_live)
            .await;
        let stale_res = router
            .dispatch(
                "peer_host_invoke_complete",
                json!({ "request": { "id": "inv-stale", "ok": true } }),
                events.clone(),
            )
            .await;
        assert!(stale_res.error.is_some(), "expired invoke should be pruned");

        let live_res = router
            .dispatch(
                "peer_host_invoke_complete",
                json!({ "request": { "id": "inv-live", "ok": true, "value": 42 } }),
                events.clone(),
            )
            .await;
        assert!(live_res.error.is_none());
        let received = rx_live.await.unwrap();
        assert!(received.ok);
        assert_eq!(received.value, Some(json!(42)));

        // 6. Desktop cards list/get/set_visible/delete
        {
            let mut cards = store.desktop_cards.lock().await;
            cards.cards.push(DesktopCardRecord {
                id: "card-2".to_string(),
                title: "Card Two".to_string(),
                subtitle: None,
                icon: None,
                accent: None,
                template: json!({ "kind": "note" }),
                data: None,
                data_source: None,
                link: None,
                size: None,
                position: None,
                visible: true,
                always_on_top: false,
                desktop_pinned: None,
                desktop_pin_failure: None,
                desktop_pinning_supported: None,
                origin: None,
                created_at_ms: now_ms(),
                updated_at_ms: now_ms(),
                last_data: None,
            });
            save_json_struct(&store.desktop_cards_path(), &*cards).unwrap();
        }
        let cards_list = router
            .dispatch("desktop_card_list", json!({}), events.clone())
            .await
            .result
            .unwrap();
        assert_eq!(cards_list["cards"].as_array().unwrap().len(), 1);
        assert!(router
            .dispatch(
                "desktop_card_set_visible",
                json!({ "request": { "cardId": "card-2", "visible": false } }),
                events.clone(),
            )
            .await
            .error
            .is_none());
        assert!(router
            .dispatch(
                "desktop_card_delete",
                json!({ "request": { "cardId": "card-2" } }),
                events.clone(),
            )
            .await
            .error
            .is_none());

        // 7. SSH discovery commands: ssh_list_wsl_distributions & ssh_list_docker_containers
        let wsl_res = router
            .dispatch("ssh_list_wsl_distributions", json!({}), events.clone())
            .await;
        assert!(wsl_res.error.is_none());
        assert!(wsl_res.result.unwrap()["distributions"].is_array());

        let docker_res = router
            .dispatch(
                "ssh_list_docker_containers",
                json!({ "request": { "host": "local", "container": { "local": true, "dockerPath": "nonexistent-docker-bin-flint-test" } } }),
                events,
            )
            .await;
        // Either returns Ok([]) or a clean command error without panicking
        assert!(docker_res.error.is_some() || docker_res.result.as_ref().is_some_and(Value::is_array));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn spark_ai_real_sse_streaming_chat_and_complete_with_loopback_server() {
        use axum::http::header::CONTENT_TYPE;
        use axum::routing::post;
        use axum::Router;

        let (dir, store, router, events) = setup_router("spark-ai-sse");

        // Spin up a real loopback HTTP SSE server supporting both OpenAI Chat and Anthropic Messages.
        let app = Router::new()
            .route(
                "/v1/chat/completions",
                post(|| async {
                    let body = concat!(
                        "data: {\"id\":\"cmpl-1\",\"choices\":[{\"delta\":{\"content\":\"Hello \"}}]}\n\n",
                        "data: {\"id\":\"cmpl-1\",\"choices\":[{\"delta\":{\"content\":\"Spark\"}}]}\n\n",
                        "data: {\"id\":\"cmpl-1\",\"choices\":[{\"delta\":{\"content\":\"!\",\"reasoning_content\":\"think\"}}]}\n\n",
                        "data: {\"id\":\"cmpl-1\",\"choices\":[],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":4,\"total_tokens\":14}}\n\n",
                        "data: [DONE]\n\n"
                    );
                    ([(CONTENT_TYPE, "text/event-stream")], body)
                }),
            )
            .route(
                "/v1/messages",
                post(|| async {
                    let body = concat!(
                        "event: message_start\n",
                        "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":7}}}\n\n",
                        "event: content_block_delta\n",
                        "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"Claude \"}}\n\n",
                        "event: content_block_delta\n",
                        "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"OK\"}}\n\n",
                        "event: message_delta\n",
                        "data: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":3}}\n\n",
                        "event: message_stop\n",
                        "data: {\"type\":\"message_stop\"}\n\n"
                    );
                    ([(CONTENT_TYPE, "text/event-stream")], body)
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback mock sse server");
        let addr = listener.local_addr().unwrap();
        let server_task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        // Seed OpenAI-compatible and Anthropic models into ConfigStore.
        let openai_base = format!("http://{addr}/v1");
        let anthropic_base = format!("http://{addr}");
        store
            .config_store
            .set_path(
                "ai.models",
                json!([
                    {
                        "id": "m-openai",
                        "name": "Local OpenAI",
                        "model_name": "gpt-mock",
                        "provider": "openai",
                        "base_url": openai_base,
                        "api_key": "sk-mock-openai",
                        "enabled": true
                    },
                    {
                        "id": "m-anthropic",
                        "name": "Local Claude",
                        "model_name": "claude-mock",
                        "provider": "anthropic",
                        "base_url": anthropic_base,
                        "api_key": "sk-mock-anthropic",
                        "enabled": true
                    }
                ]),
                &events,
            )
            .await
            .unwrap();
        store
            .config_store
            .set_path("ai.default_models.primary", json!("m-openai"), &events)
            .await
            .unwrap();

        // Create a Spark with AI permission enabled.
        let created = router
            .dispatch(
                "flint_spark_create",
                json!({
                    "request": {
                        "name": "AI Spark",
                        "description": "Tests real SSE streaming",
                        "source": { "html": "<div>AI</div>", "css": "", "ui_js": "", "worker_js": "" },
                        "permissions": { "ai": { "enabled": true } }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(created.error.is_none(), "{:?}", created.error);
        let spark_id = created.result.as_ref().unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();

        // 1. listModels reflects configured models + default flag
        let models_res = router
            .dispatch(
                "flint_spark_ai",
                json!({ "request": { "op": "listModels", "sparkId": spark_id } }),
                events.clone(),
            )
            .await;
        assert!(models_res.error.is_none(), "{:?}", models_res.error);
        let models = models_res.result.as_ref().unwrap().as_array().unwrap();
        assert_eq!(models.len(), 2);
        assert!(models
            .iter()
            .any(|m| m["id"] == "m-openai" && m["isDefault"] == true));

        // 2. complete (OpenAI-compatible SSE -> assembled text + usage)
        let complete_res = router
            .dispatch(
                "flint_spark_ai",
                json!({
                    "request": {
                        "op": "complete",
                        "sparkId": spark_id,
                        "prompt": "Say hello"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(complete_res.error.is_none(), "{:?}", complete_res.error);
        let complete_val = complete_res.result.unwrap();
        assert_eq!(complete_val["text"], "Hello Spark!");
        assert_eq!(complete_val["usage"]["promptTokens"], 10);
        assert_eq!(complete_val["usage"]["completionTokens"], 4);
        assert_eq!(complete_val["usage"]["totalTokens"], 14);

        // 3. complete (Anthropic SSE -> assembled text + usage)
        let anth_res = router
            .dispatch(
                "flint_spark_ai",
                json!({
                    "request": {
                        "op": "complete",
                        "sparkId": spark_id,
                        "prompt": "Ping",
                        "model": "m-anthropic"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(anth_res.error.is_none(), "{:?}", anth_res.error);
        let anth_val = anth_res.result.unwrap();
        assert_eq!(anth_val["text"], "Claude OK");
        assert_eq!(anth_val["usage"]["promptTokens"], 7);
        assert_eq!(anth_val["usage"]["completionTokens"], 3);
        assert_eq!(anth_val["usage"]["totalTokens"], 10);

        // 4. chat streaming emits real `spark://ai-stream` delta chunks + done event
        let mut rx = events.subscribe();
        let chat_res = router
            .dispatch(
                "flint_spark_ai",
                json!({
                    "request": {
                        "op": "chat",
                        "sparkId": spark_id,
                        "streamId": "stream-sse-1",
                        "messages": [{ "role": "user", "content": "Stream hello" }]
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(chat_res.error.is_none(), "{:?}", chat_res.error);
        assert_eq!(chat_res.result.unwrap()["streamId"], "stream-sse-1");

        let mut chunks = Vec::new();
        let mut done_payload: Option<Value> = None;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline {
            match tokio::time::timeout(Duration::from_millis(500), rx.recv()).await {
                Ok(Ok(env)) if env.event == SPARK_AI_STREAM_EVENT => {
                    if env.payload["streamId"] != "stream-sse-1" {
                        continue;
                    }
                    match env.payload["type"].as_str() {
                        Some("chunk") => chunks.push(env.payload.clone()),
                        Some("done") => {
                            done_payload = Some(env.payload.clone());
                            break;
                        }
                        Some("error") => {
                            panic!("unexpected spark://ai-stream error: {}", env.payload);
                        }
                        _ => {}
                    }
                }
                Ok(Ok(_)) => continue,
                _ => break,
            }
        }
        assert!(
            chunks.len() >= 3,
            "expected >=3 delta chunks on spark://ai-stream, got {chunks:?}"
        );
        let joined_deltas: String = chunks
            .iter()
            .filter_map(|c| c["data"]["text"].as_str())
            .collect();
        assert_eq!(joined_deltas, "Hello Spark!");
        let done = done_payload.expect("expected terminal done frame on spark://ai-stream");
        assert_eq!(done["appId"], spark_id);
        assert_eq!(done["data"]["fullText"], "Hello Spark!");
        assert_eq!(done["data"]["usage"]["totalTokens"], 14);

        server_task.abort();
        store.shutdown().await;
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn spark_worker_pool_real_execution_and_lifecycle_events() {
        let (dir, store, router, events) = setup_router("spark-worker-pool");
        store.start_with_events(events.clone());

        let created = router
            .dispatch(
                "flint_spark_create",
                json!({
                    "request": {
                        "name": "Worker Math Spark",
                        "description": "Exercises real Node/Bun worker pool",
                        "source": {
                            "html": "<div>Worker</div>",
                            "css": "",
                            "ui_js": "",
                            "worker_js": "module.exports = { add: ({ a, b }) => ({ sum: a + b }), notify: () => { global.rpcEmit('tick', { n: 7 }); return { ok: true }; } };"
                        },
                        "permissions": {
                            "node": { "enabled": true, "timeout_ms": 10000 }
                        }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(created.error.is_none(), "{:?}", created.error);
        let spark_id = created.result.as_ref().unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();

        // Host primitive `os.info` always executes without requiring Node/Bun.
        let host_os = router
            .dispatch(
                "flint_spark_worker",
                json!({
                    "request": {
                        "op": "hostCall",
                        "sparkId": spark_id,
                        "method": "os.info",
                        "params": {}
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(host_os.error.is_none(), "{:?}", host_os.error);
        assert!(host_os.result.as_ref().unwrap()["platform"].is_string());

        // Subscribe before lifecycle & worker execution calls.
        let mut rx = events.subscribe();

        // Explicit restart & stop must emit `spark-worker-restarted` and `spark-worker-stopped`.
        let restarted = router
            .dispatch(
                "flint_spark_worker",
                json!({ "request": { "op": "restart", "sparkId": spark_id } }),
                events.clone(),
            )
            .await;
        assert!(restarted.error.is_none(), "{:?}", restarted.error);
        assert_eq!(restarted.result.as_ref().unwrap()["id"], spark_id);

        let stopped = router
            .dispatch(
                "flint_spark_worker",
                json!({ "request": { "op": "stop", "sparkId": spark_id } }),
                events.clone(),
            )
            .await;
        assert!(stopped.error.is_none(), "{:?}", stopped.error);

        let mut saw_restarted = false;
        let mut saw_stopped = false;
        while let Ok(env) = rx.try_recv() {
            if env.event == SPARK_WORKER_RESTARTED_EVENT && env.payload["id"] == spark_id {
                saw_restarted = true;
            }
            if env.event == SPARK_WORKER_STOPPED_EVENT && env.payload["id"] == spark_id {
                saw_stopped = true;
            }
        }
        assert!(saw_restarted, "expected spark-worker-restarted event");
        assert!(saw_stopped, "expected spark-worker-stopped event");

        // When Node or Bun is installed in the test environment, run real JSON-RPC calls!
        if flint_spark_runtime::detect_runtime().is_some() {
            let sum_res = router
                .dispatch(
                    "flint_spark_worker",
                    json!({
                        "request": {
                            "op": "call",
                            "sparkId": spark_id,
                            "method": "add",
                            "params": { "a": 19, "b": 23 }
                        }
                    }),
                    events.clone(),
                )
                .await;
            assert!(sum_res.error.is_none(), "{:?}", sum_res.error);
            assert_eq!(sum_res.result.as_ref().unwrap()["sum"], 42);

            let notify_res = router
                .dispatch(
                    "flint_spark_worker_call",
                    json!({
                        "request": {
                            "sparkId": spark_id,
                            "method": "notify",
                            "params": {}
                        }
                    }),
                    events.clone(),
                )
                .await;
            assert!(notify_res.error.is_none(), "{:?}", notify_res.error);
            assert_eq!(notify_res.result.as_ref().unwrap()["ok"], true);

            let running = router
                .dispatch(
                    "flint_spark_worker",
                    json!({ "request": { "op": "listRunning" } }),
                    events.clone(),
                )
                .await;
            assert!(running
                .result
                .as_ref()
                .unwrap()
                .as_array()
                .unwrap()
                .iter()
                .any(|id| id == &spark_id));

            // Shutdown must terminate the running worker and emit `spark-worker-stopped`.
            store.shutdown().await;
            let running_after = router
                .dispatch(
                    "flint_spark_worker",
                    json!({ "request": { "op": "listRunning" } }),
                    events.clone(),
                )
                .await;
            assert!(running_after
                .result
                .as_ref()
                .unwrap()
                .as_array()
                .unwrap()
                .is_empty());

            let worker_push_event = format!("spark://worker-event:{spark_id}");
            let mut saw_push = false;
            let mut saw_shutdown_stop = false;
            while let Ok(env) = rx.try_recv() {
                if env.event == worker_push_event && env.payload["event"] == "tick" {
                    assert_eq!(env.payload["data"]["n"], 7);
                    saw_push = true;
                }
                if env.event == SPARK_WORKER_STOPPED_EVENT
                    && env.payload["id"] == spark_id
                    && env.payload["reason"] == "daemon-shutdown"
                {
                    saw_shutdown_stop = true;
                }
            }
            assert!(saw_push, "expected worker push event on {worker_push_event}");
            assert!(
                saw_shutdown_stop,
                "expected spark-worker-stopped on daemon shutdown"
            );
        } else {
            store.shutdown().await;
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn relay_bridge_events_and_state_transitions() {
        use crate::relay_bridge::{
            ACCOUNT_DEVICE_PRESENCE_EVENT, ACCOUNT_SESSION_SYNC_ERROR_EVENT,
            ACCOUNT_SETTINGS_APPLIED_EVENT, PEER_EVENT_SOURCE_KEY, RELAY_SESSION_GAP_EVENT,
            SESSION_INTERACTION_CHANGED_EVENT, SESSION_RECORD_EVENT,
        };
        use openbitfun_core::service::remote_connect::relay_client::DevicePresenceEntry;

        let (dir, store, _router, events) = setup_router("relay-bridge");
        store.start_with_events(events.clone());
        let mut rx = events.subscribe();

        let bridge = store.relay_bridge();

        // 1. Presence update -> `account://device-presence`
        bridge
            .update_presence(vec![DevicePresenceEntry {
                device_id: "peer-mac".to_string(),
                device_name: "Studio Mac".to_string(),
                device_alias: Some("Studio".to_string()),
                device_os: Some("macos".to_string()),
                ..Default::default()
            }])
            .await;
        assert_eq!(bridge.snapshot().await.online_count, 1);

        // 2. Session record -> `session-record`
        bridge.emit_session_record(
            "peer-mac",
            Some("sub-1"),
            json!({ "sessionId": "s-relay-1", "id": "rec-1", "kind": "text" }),
        );

        // 3. Session gap -> `relay://session-gap`
        bridge.emit_session_gap("peer-mac", "s-relay-1", "evicted", true);

        // 4. Interaction change -> `session-interaction-changed`
        bridge.emit_session_interaction_changed("peer-mac", "s-relay-1", 4);

        // 5. Sync error -> `account://session-sync-error`
        bridge.emit_session_sync_error(
            "peer-mac",
            "s-relay-1",
            Some("sub-1"),
            "temporary relay timeout",
            true,
        );

        // 6. Incoming synced settings -> updates ConfigStore & emits `account://settings-applied`
        bridge
            .handle_incoming_device_event(
                "peer-mac",
                ACCOUNT_SETTINGS_APPLIED_EVENT,
                json!({ "patch": { "app.language": "zh-CN" } }),
            )
            .await;

        let lang = store
            .config_store
            .get_path(Some("app.language"))
            .await
            .unwrap();
        assert_eq!(lang, json!("zh-CN"));

        let mut seen = HashMap::<String, Value>::new();
        while let Ok(env) = rx.try_recv() {
            seen.insert(env.event, env.payload);
        }

        let presence = seen
            .get(ACCOUNT_DEVICE_PRESENCE_EVENT)
            .expect("missing account://device-presence");
        assert_eq!(presence["controllerOnly"], false);
        assert_eq!(presence["devices"][0]["device_id"], "peer-mac");

        let rec = seen
            .get(SESSION_RECORD_EVENT)
            .expect("missing session-record");
        assert_eq!(rec["sessionId"], "s-relay-1");
        assert_eq!(rec["subscriptionId"], "sub-1");
        assert_eq!(rec[PEER_EVENT_SOURCE_KEY], "peer-mac");

        let gap = seen
            .get(RELAY_SESSION_GAP_EVENT)
            .expect("missing relay://session-gap");
        assert_eq!(gap["sessionId"], "s-relay-1");
        assert_eq!(gap["reason"], "evicted");
        assert_eq!(gap["resync"], true);
        assert_eq!(gap[PEER_EVENT_SOURCE_KEY], "peer-mac");

        let inter = seen
            .get(SESSION_INTERACTION_CHANGED_EVENT)
            .expect("missing session-interaction-changed");
        assert_eq!(inter["sessionId"], "s-relay-1");
        assert_eq!(inter["userQuestionsRevision"], 4);
        assert_eq!(inter[PEER_EVENT_SOURCE_KEY], "peer-mac");

        let sync_err = seen
            .get(ACCOUNT_SESSION_SYNC_ERROR_EVENT)
            .expect("missing account://session-sync-error");
        assert_eq!(sync_err["targetDeviceId"], "peer-mac");
        assert_eq!(sync_err["sessionId"], "s-relay-1");
        assert_eq!(sync_err["subscriptionId"], "sub-1");
        assert_eq!(sync_err["retrying"], true);

        let settings = seen
            .get(ACCOUNT_SETTINGS_APPLIED_EVENT)
            .expect("missing account://settings-applied");
        assert_eq!(settings["applied"], true);
        assert_eq!(settings[PEER_EVENT_SOURCE_KEY], "peer-mac");

        // Shutdown clears presence & active state cleanly.
        store.shutdown().await;
        let snap = bridge.snapshot().await;
        assert!(!snap.connected);
        assert_eq!(snap.online_count, 0);
        assert_eq!(snap.active_subscriptions, 0);

        let _ = fs::remove_dir_all(&dir);
    }
}
