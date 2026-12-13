//! Safe auto-wiring of the local Flint orchestration MCP server into the
//! built-in runtime and external ACP harnesses.
//!
//! Security rules encoded here:
//!
//! - The per-session auth token travels in the environment, never in argv
//!   (argv is visible in process listings and shell history).
//! - The workspace root is scoped per session and validated before env/config
//!   generation; `..` traversal is rejected rather than normalized silently.
//! - The HTTP transport is loopback-only: a non-loopback URL would expose the
//!   orchestration surface (workers, items, file edits) beyond this machine.
//! - Rendering a config snippet never mutates the user's files. The caller
//!   writes it through the harness's own config path.

use std::collections::BTreeMap;
use std::path::{Component, Path};

use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use thiserror::Error;

/// Environment variable carrying the local server endpoint for HTTP transport.
pub const ENV_SERVER_URL: &str = "FLINT_MCP_URL";
/// Environment variable carrying the per-session bearer token.
pub const ENV_AUTH_TOKEN: &str = "FLINT_MCP_TOKEN";
/// Environment variable carrying the scoped workspace root.
pub const ENV_WORKSPACE_ROOT: &str = "FLINT_MCP_WORKSPACE";
/// Environment variable naming the transport (`stdio` or `http`).
pub const ENV_TRANSPORT: &str = "FLINT_MCP_TRANSPORT";
/// Environment variable identifying the ACP harness being wired.
pub const ENV_HARNESS: &str = "FLINT_MCP_HARNESS";
/// Default server name registered with every harness.
pub const DEFAULT_SERVER_NAME: &str = "flint-orchestration";
/// Default executable that serves the local orchestration MCP surface.
pub const DEFAULT_COMMAND: &str = "flint";

/// External ACP engines that receive an injected MCP server entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AcpHarness {
    /// Built-in Flint runtime; consumes environment variables directly.
    Flint,
    Antigravity,
    ClaudeCode,
    Omp,
    Codex,
    Opencode,
}

impl AcpHarness {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Flint => "flint",
            Self::Antigravity => "antigravity",
            Self::ClaudeCode => "claude-code",
            Self::Omp => "omp",
            Self::Codex => "codex",
            Self::Opencode => "opencode",
        }
    }

    /// The five external harnesses the built-in runtime injects into.
    pub fn external() -> [Self; 5] {
        [
            Self::Antigravity,
            Self::ClaudeCode,
            Self::Omp,
            Self::Codex,
            Self::Opencode,
        ]
    }

    pub fn all() -> [Self; 6] {
        [
            Self::Flint,
            Self::Antigravity,
            Self::ClaudeCode,
            Self::Omp,
            Self::Codex,
            Self::Opencode,
        ]
    }
}

/// Transport used between the harness and the local orchestration server.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FlintMcpTransport {
    /// Child process over newline-delimited stdio. Preferred for local work.
    Stdio,
    /// Loopback HTTP/SSE endpoint owned by the running product host.
    Http,
}

impl FlintMcpTransport {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stdio => "stdio",
            Self::Http => "http",
        }
    }
}

/// Shape of the config entry a harness expects.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InjectionFormat {
    /// Environment only; the adapter builds its own transport.
    EnvOnly,
    /// `{ "mcpServers": { name: { command, args, env } } }`.
    JsonMcpServers,
    /// OpenCode `{ "mcp": { name: { type: "local", ... } } }`.
    JsonOpencode,
    /// `[mcp_servers.<name>]` table in `config.toml`.
    TomlMcpServers,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum InjectionError {
    #[error("workspace root must be an absolute path: {0}")]
    WorkspaceNotAbsolute(String),
    #[error("workspace root must not contain '..' components: {0}")]
    WorkspaceTraversal(String),
    #[error("workspace root contains an interior NUL byte")]
    WorkspaceNul,
    #[error("http transport requires an explicit loopback URL in httpUrl")]
    MissingHttpUrl,
    #[error("http transport is loopback-only; refused URL: {0}")]
    NonLoopbackHttpUrl(String),
    #[error("server name must be non-empty and contain no whitespace")]
    InvalidServerName,
    #[error("command must not be empty")]
    EmptyCommand,
}

/// Input for one injection; the caller supplies the per-session token.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InjectionRequest {
    pub harness: AcpHarness,
    pub workspace_root: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default)]
    pub transport: Option<FlintMcpTransport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
}

impl InjectionRequest {
    pub fn new(harness: AcpHarness, workspace_root: impl Into<String>) -> Self {
        Self {
            harness,
            workspace_root: workspace_root.into(),
            server_name: None,
            command: None,
            transport: None,
            http_url: None,
            token: None,
        }
    }
}

/// A harness-ready server entry plus the environment it needs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpInjection {
    pub harness: AcpHarness,
    pub server_name: String,
    pub transport: FlintMcpTransport,
    pub command: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    /// Config file to edit, relative to the workspace root, when the harness
    /// reads MCP servers from a file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_path: Option<String>,
    pub format: InjectionFormat,
}

impl AcpInjection {
    /// `command` plus `args`, ready for a stdio spawn.
    pub fn stdio_command(&self) -> Vec<String> {
        let mut argv = Vec::with_capacity(self.args.len() + 1);
        argv.push(self.command.clone());
        argv.extend(self.args.iter().cloned());
        argv
    }

    /// Full harness environment after applying this injection.
    pub fn apply_to_env(&self, env: &mut BTreeMap<String, String>) {
        for (key, value) in &self.env {
            env.insert(key.clone(), value.clone());
        }
    }

    /// Render the config snippet for [`Self::config_path`].
    pub fn render_config(&self) -> String {
        match self.format {
            InjectionFormat::EnvOnly => self
                .env
                .iter()
                .map(|(key, value)| format!("{key}={value}"))
                .collect::<Vec<_>>()
                .join("\n"),
            InjectionFormat::JsonMcpServers => {
                let entry = serde_json::json!({
                    "command": self.command,
                    "args": self.args,
                    "env": self.env,
                });
                let mut servers = serde_json::Map::new();
                servers.insert(self.server_name.clone(), entry);
                let payload = serde_json::json!({ "mcpServers": servers });
                serde_json::to_string_pretty(&payload).unwrap_or_default()
            }
            InjectionFormat::JsonOpencode => {
                let mut command = vec![self.command.clone()];
                command.extend(self.args.iter().cloned());
                let entry = serde_json::json!({
                    "type": "local",
                    "command": command,
                    "environment": self.env,
                    "enabled": true,
                });
                let mut servers = serde_json::Map::new();
                servers.insert(self.server_name.clone(), entry);
                let payload = serde_json::json!({ "mcp": servers });
                serde_json::to_string_pretty(&payload).unwrap_or_default()
            }
            InjectionFormat::TomlMcpServers => {
                let mut text = format!(
                    "[mcp_servers.{}]\ncommand = {}\nargs = [{}]\n",
                    self.server_name,
                    toml_quote(&self.command),
                    self.args
                        .iter()
                        .map(|arg| toml_quote(arg))
                        .collect::<Vec<_>>()
                        .join(", ")
                );
                text.push_str(&format!("[mcp_servers.{}.env]\n", self.server_name));
                for (key, value) in &self.env {
                    text.push_str(&format!("{key} = {}\n", toml_quote(value)));
                }
                text
            }
        }
    }
}

fn toml_quote(value: &str) -> String {
    format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\""))
}

/// Generate a fresh per-session bearer token.
pub fn generate_session_token() -> String {
    format!("flt_{}", uuid::Uuid::new_v4().simple())
}

fn validate_workspace_root(root: &str) -> Result<(), InjectionError> {
    if root.contains('\0') {
        return Err(InjectionError::WorkspaceNul);
    }
    if root.trim().is_empty() || !Path::new(root).is_absolute() {
        return Err(InjectionError::WorkspaceNotAbsolute(root.to_string()));
    }
    if Path::new(root)
        .components()
        .any(|component| component == Component::ParentDir)
    {
        return Err(InjectionError::WorkspaceTraversal(root.to_string()));
    }
    Ok(())
}

/// True only for `http://`/`https://` URLs whose host is this machine
/// (`127.0.0.1`, `localhost`, `[::1]`). Used to refuse exposing the
/// orchestration surface beyond the local host.
pub fn is_loopback_url(url: &str) -> bool {
    let url = url.trim();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return false;
    }
    let authority = url
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or_default();
    let host_port = authority
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default()
        .rsplit('@')
        .next()
        .unwrap_or_default();
    let host = if let Some(rest) = host_port.strip_prefix('[') {
        // IPv6 literal: keep the bracketed form.
        match rest.split_once(']') {
            Some((address, _)) => format!("[{address}]"),
            None => String::new(),
        }
    } else {
        host_port.split(':').next().unwrap_or_default().to_string()
    };
    matches!(host.as_str(), "127.0.0.1" | "localhost" | "[::1]")
}

fn harness_conventions(harness: AcpHarness) -> (Option<&'static str>, InjectionFormat) {
    match harness {
        // The built-in runtime consumes env vars and spawns the server itself.
        AcpHarness::Flint => (None, InjectionFormat::EnvOnly),
        // Antigravity exposes no documented MCP config schema in this tree;
        // pass the endpoint through its environment and let the adapter wire it.
        AcpHarness::Antigravity => (None, InjectionFormat::EnvOnly),
        AcpHarness::ClaudeCode => (Some(".mcp.json"), InjectionFormat::JsonMcpServers),
        AcpHarness::Omp => (Some(".omp/mcp.json"), InjectionFormat::JsonMcpServers),
        AcpHarness::Codex => (Some("config.toml"), InjectionFormat::TomlMcpServers),
        AcpHarness::Opencode => (Some("opencode.json"), InjectionFormat::JsonOpencode),
    }
}

/// Build one harness injection. Pure: no filesystem or process side effects.
pub fn build_injection(request: InjectionRequest) -> Result<AcpInjection, InjectionError> {
    validate_workspace_root(&request.workspace_root)?;

    let server_name = request
        .server_name
        .unwrap_or_else(|| DEFAULT_SERVER_NAME.to_string());
    if server_name.trim().is_empty() || server_name.chars().any(char::is_whitespace) {
        return Err(InjectionError::InvalidServerName);
    }

    let command = request
        .command
        .unwrap_or_else(|| DEFAULT_COMMAND.to_string());
    if command.trim().is_empty() {
        return Err(InjectionError::EmptyCommand);
    }

    let transport = request.transport.unwrap_or(FlintMcpTransport::Stdio);
    let url = match transport {
        FlintMcpTransport::Stdio => request.http_url,
        FlintMcpTransport::Http => {
            let url = request
                .http_url
                .filter(|value| !value.trim().is_empty())
                .ok_or(InjectionError::MissingHttpUrl)?;
            if !is_loopback_url(&url) {
                return Err(InjectionError::NonLoopbackHttpUrl(url));
            }
            Some(url)
        }
    };

    let token = request.token.unwrap_or_else(generate_session_token);
    let (config_path, format) = harness_conventions(request.harness);

    let mut env = BTreeMap::new();
    env.insert(ENV_TRANSPORT.to_string(), transport.as_str().to_string());
    env.insert(ENV_AUTH_TOKEN.to_string(), token);
    env.insert(
        ENV_WORKSPACE_ROOT.to_string(),
        request.workspace_root.clone(),
    );
    env.insert(
        ENV_HARNESS.to_string(),
        request.harness.as_str().to_string(),
    );
    if let Some(url) = &url {
        env.insert(ENV_SERVER_URL.to_string(), url.clone());
    }

    let mut args = vec!["mcp".to_string(), "serve".to_string()];
    if transport == FlintMcpTransport::Http {
        // The stdio default is implied; HTTP needs the explicit listener.
        args.push("--transport".to_string());
        args.push("http".to_string());
    }

    Ok(AcpInjection {
        harness: request.harness,
        server_name,
        transport,
        command,
        args,
        env,
        config_path: config_path.map(str::to_string),
        format,
    })
}

/// Build injections for every external harness with one shared session.
pub fn build_external_injections(
    workspace_root: &str,
    token: &str,
) -> Result<Vec<AcpInjection>, InjectionError> {
    AcpHarness::external()
        .into_iter()
        .map(|harness| {
            build_injection(
                InjectionRequest::new(harness, workspace_root).with_token(token.to_string()),
            )
        })
        .collect()
}

impl InjectionRequest {
    pub fn with_server_name(mut self, server_name: impl Into<String>) -> Self {
        self.server_name = Some(server_name.into());
        self
    }

    pub fn with_command(mut self, command: impl Into<String>) -> Self {
        self.command = Some(command.into());
        self
    }

    pub fn with_transport(mut self, transport: FlintMcpTransport) -> Self {
        self.transport = Some(transport);
        self
    }

    pub fn with_http_url(mut self, url: impl Into<String>) -> Self {
        self.http_url = Some(url.into());
        self
    }

    pub fn with_token(mut self, token: impl Into<String>) -> Self {
        self.token = Some(token.into());
        self
    }
}

/// Redact a token for logs: keep a stable prefix only.
pub fn redact_token(token: &str) -> String {
    let prefix: String = token.chars().take(4).collect();
    format!("{prefix}...redacted")
}

/// Active loopback HTTP MCP server published by the desktop/CLI host so
/// external ACP client spawns can receive automatic Flint MCP wiring.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveLoopbackEndpoint {
    pub url: String,
    pub token: String,
}

/// Token prefix for workspace-scoped bearer tokens.
const WORKSPACE_TOKEN_PREFIX: &str = "flint1.";

struct ActiveLoopbackBase {
    url: String,
    secret: Vec<u8>,
}

static ACTIVE_LOOPBACK_BASE: std::sync::LazyLock<std::sync::RwLock<Option<ActiveLoopbackBase>>> =
    std::sync::LazyLock::new(|| std::sync::RwLock::new(None));

fn loopback_slot() -> &'static std::sync::RwLock<Option<ActiveLoopbackBase>> {
    &ACTIVE_LOOPBACK_BASE
}

/// Canonical key for a local workspace root. Remote (POSIX on another host)
/// and relative roots have no local loopback endpoint, so they return `None`
/// instead of silently matching another workspace.
fn loopback_workspace_key(workspace_root: &str) -> Option<String> {
    let root = workspace_root.trim();
    if root.is_empty() || !Path::new(root).is_absolute() {
        return None;
    }
    if Path::new(root)
        .components()
        .any(|component| component == Component::ParentDir)
    {
        return None;
    }
    let canonical = dunce::canonicalize(root).ok()?;
    Some(canonical.to_string_lossy().into_owned())
}

fn workspace_token(secret: &[u8], workspace: &str) -> Option<String> {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret).ok()?;
    mac.update(workspace.as_bytes());
    let tag = mac.finalize().into_bytes();
    Some(format!(
        "{WORKSPACE_TOKEN_PREFIX}{}.{}",
        hex::encode(workspace.as_bytes()),
        hex::encode(tag)
    ))
}

/// Publish the local Flint Orchestration MCP loopback URL and the host secret
/// that mints one bearer token per workspace. Tokens are never stored: the
/// server verifies a signature and recovers the workspace it was minted for.
pub fn register_loopback_base(url: impl Into<String>, secret: impl AsRef<[u8]>) {
    let url = url.into();
    if !is_loopback_url(&url) {
        return;
    }
    if let Ok(mut guard) = loopback_slot().write() {
        *guard = Some(ActiveLoopbackBase {
            url,
            secret: secret.as_ref().to_vec(),
        });
    }
}

/// Read the active loopback endpoint for exactly this workspace, if started.
/// The token is minted for the canonical root, so a harness spawned in one
/// workspace can never present a token that authorizes another.
pub fn loopback_server_for_workspace(workspace_root: &str) -> Option<ActiveLoopbackEndpoint> {
    let key = loopback_workspace_key(workspace_root)?;
    let guard = loopback_slot().read().ok()?;
    let base = guard.as_ref()?;
    let token = workspace_token(&base.secret, &key)?;
    Some(ActiveLoopbackEndpoint {
        url: base.url.clone(),
        token,
    })
}

/// Bind an ACP child to its host session as well as its execution directory.
/// Domain separation prevents reinterpreting a legacy path as a session claim.
pub fn loopback_server_for_session(root: &str, session_id: &str) -> Option<ActiveLoopbackEndpoint> {
    if session_id.trim().is_empty() {
        return None;
    }
    let claim = serde_json::to_vec(&(loopback_workspace_key(root)?, session_id)).ok()?;
    let guard = loopback_slot().read().ok()?;
    let base = guard.as_ref()?;
    let mut mac = Hmac::<Sha256>::new_from_slice(&base.secret).ok()?;
    mac.update(b"flint2\0");
    mac.update(&claim);
    Some(ActiveLoopbackEndpoint {
        url: base.url.clone(),
        token: format!("flint2.{}.{}", hex::encode(claim), hex::encode(mac.finalize().into_bytes())),
    })
}

pub fn authenticate_loopback_token(token: &str) -> Option<String> {
    authenticate_loopback_caller(token).map(|(workspace, _)| workspace)
}

/// Only signed session tokens can supply a return address. Legacy callers
/// retain workspace access but cannot claim any session via tool arguments.
pub fn authenticate_loopback_caller(token: &str) -> Option<(String, Option<String>)> {
    let token = token.trim();
    let session = token.strip_prefix("flint2.");
    let encoded = session.or_else(|| token.strip_prefix(WORKSPACE_TOKEN_PREFIX))?;
    let (workspace_hex, tag_hex) = encoded.split_once('.')?;
    let workspace_bytes = hex::decode(workspace_hex).ok()?;
    let presented_tag = hex::decode(tag_hex).ok()?;
    let guard = loopback_slot().read().ok()?;
    let base = guard.as_ref()?;
    let mut mac = Hmac::<Sha256>::new_from_slice(&base.secret).ok()?;
    if session.is_some() {
        mac.update(b"flint2\0");
    }
    mac.update(&workspace_bytes);
    mac.verify_slice(&presented_tag).ok()?;
    if session.is_some() {
        let (root, sid): (String, String) = serde_json::from_slice(&workspace_bytes).ok()?;
        Some((root, Some(sid)))
    } else {
        Some((String::from_utf8(workspace_bytes).ok()?, None))
    }
}

/// Resolve the [`AcpHarness`] variant for an ACP client ID and optional command.
pub fn harness_for_acp_client(client_id: &str, command: Option<&str>) -> Option<AcpHarness> {
    let id = client_id.trim().to_ascii_lowercase();
    let cmd = command
        .and_then(|value| value.rsplit(['/', '\\']).next())
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let cmd = cmd.strip_suffix(".exe").unwrap_or(&cmd);
    if id.contains("antigravity") || id == "agy" || cmd == "agy" {
        return Some(AcpHarness::Antigravity);
    }
    if id.contains("claude") || cmd == "claude" {
        return Some(AcpHarness::ClaudeCode);
    }
    if id == "omp" || id.contains("oh-my-pi") || cmd == "omp" {
        return Some(AcpHarness::Omp);
    }
    if id.contains("codex") || cmd == "codex" {
        return Some(AcpHarness::Codex);
    }
    if id.contains("opencode") || cmd == "opencode" {
        return Some(AcpHarness::Opencode);
    }
    if id == "dsh" || id == "flint" || cmd == "dsh" {
        return Some(AcpHarness::Flint);
    }
    None
}
