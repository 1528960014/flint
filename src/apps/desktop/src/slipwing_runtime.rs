//! Managed bundled Slipwing MCP runtime for Windows desktop + browser automation.
//!
//! Slipwing is bundled under `resources/slipwing/` and started as a runtime-only
//! (ephemeral) stdio MCP server (`flint-slipwing`) when:
//! - Running on Windows,
//! - `ai.computer_use_enabled == true`,
//! - `ai.computer_use_engine == "slipwing"`,
//! - Node.js >= 22 is available.
//!
//! All Slipwing state (routines, jobs, preferences) is isolated inside Flint's
//! own user data directory via `AGENT_DESKTOP_HOME`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use log::{info, warn};
use openbitfun_acp::client::{AcpClientService, AcpExtraStdioMcpServer};
use openbitfun_core::infrastructure::try_get_path_manager_arc;
use openbitfun_core::service::config::types::AIConfig;
use openbitfun_core::service::config::ConfigService;
use openbitfun_core::service::mcp::{
    ConfigLocation, MCPServerConfig, MCPServerStatus, MCPServerTimeouts, MCPServerTransport,
    MCPServerType, MCPService,
};
use openbitfun_core::util::process_manager;
use serde::Serialize;

pub const SLIPWING_MCP_SERVER_ID: &str = "flint-slipwing";
pub const SLIPWING_MCP_SERVER_NAME: &str = "slipwing";
pub const SLIPWING_MIN_NODE_MAJOR: u32 = 22;

const VALID_MODES: [&str; 4] = ["background", "watch", "record", "direct"];
const VALID_BROWSERS: [&str; 4] = ["clean", "chrome", "edge", "space"];
const SLIPWING_WEB_SESSION: &str = "agent-desktop-web";
const SLIPWING_EDGE_BROWSER: &str = "edge";
const EDGE_REMOTE_DEBUGGING_GUIDE: &str = "Microsoft Edge is not reachable with remote debugging. Open edge://inspect/#remote-debugging in Edge, enable remote debugging, then connect again. 请在 Edge 地址栏打开 edge://inspect/#remote-debugging 并开启远程调试后再连接。";

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SlipwingBrowserConnectionStatus {
    pub status: String,
    pub connected: bool,
    pub route_saved: bool,
    /// Present only on a disconnect receipt.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub route_forgotten: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_released: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disconnect_note: Option<String>,
    pub session: Option<String>,
    pub cdp_url: Option<String>,
    /// Present only when the saved route is a Wisp BiDi engine route.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bidi_url: Option<String>,
    pub tabs: Option<usize>,
    pub chrome_installed: bool,
    pub chrome_running: bool,
    pub remote_debugging_ready: bool,
    /// Microsoft Edge probe results (additive, defaults to `false` on older hosts).
    #[serde(default)]
    pub edge_installed: bool,
    #[serde(default)]
    pub edge_running: bool,
    #[serde(default)]
    pub edge_remote_debugging_ready: bool,
    /// `"chrome"` (auto-connect), `"edge"`, `"wisp"` (BiDi engine), or `None`
    /// for a custom CDP endpoint of unknown kind.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connected_browser: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SlipwingStatusPayload {
    pub supported: bool,
    pub engine: String,
    pub bundled: bool,
    pub bundle_version: Option<String>,
    pub node_available: bool,
    pub node_supported: bool,
    pub node_version: Option<String>,
    /// Node.js 运行时来源：`"bundled"` | `"system"` | `None`（旧版宿主省略时兼容为 None）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_source: Option<String>,
    pub running: bool,
    pub status: String,
    pub tool_count: usize,
    pub default_mode: String,
    pub default_browser: String,
    pub share_with_acp: bool,
    pub data_dir: String,
    pub error: Option<String>,
    pub browser_connection: SlipwingBrowserConnectionStatus,
}

pub(crate) fn web_route_file(data_dir: &Path) -> PathBuf {
    let mut os = data_dir.as_os_str().to_os_string();
    os.push("-web-route.json");
    PathBuf::from(os)
}

struct ParsedWebRoute {
    session: String,
    cdp_url: Option<String>,
    bidi_url: Option<String>,
    connected_browser: Option<String>,
    auto_connect: bool,
}

fn read_saved_web_route(data_dir: &Path) -> Option<ParsedWebRoute> {
    let raw = std::fs::read_to_string(web_route_file(data_dir)).ok()?;
    let json: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let session = json
        .get("session")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(SLIPWING_WEB_SESSION)
        .to_string();
    let flags: Vec<&str> = json
        .get("flags")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|v| v.as_str()).collect())
        .unwrap_or_default();
    let auto_connect = flags.contains(&"--auto-connect");
    let cdp_url = flags.iter().enumerate().find_map(|(idx, flag)| {
        if *flag == "--cdp" { flags.get(idx + 1).copied() }
        else { flag.strip_prefix("--cdp=") }
    }).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    // A Wisp route carries the engine address instead of CDP flags; only a
    // loopback BiDi address is ever surfaced, an unsafe one is ignored.
    let bidi_url = json
        .get("bidi")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|raw| validate_loopback_ws_url(raw).ok());
    let engine = json.get("engine").and_then(|v| v.as_str()).map(str::trim);
    let browser = json.get("browser").and_then(|v| v.as_str()).map(str::trim);
    let connected_browser = if engine == Some("wisp") || bidi_url.is_some() {
        Some("wisp".to_string())
    } else if browser == Some("edge") {
        Some("edge".to_string())
    } else if auto_connect {
        Some("chrome".to_string())
    } else {
        None
    };
    Some(ParsedWebRoute { session, cdp_url, bidi_url, connected_browser, auto_connect })
}

/// 使用标准 `reqwest::Url` 校验显式 Slipwing CDP 地址（覆盖 `http`/`https`/`ws`/`wss`）：
/// - 在 `trim()` 之前拒绝控制字符，拒绝 `-` 开头与空白；
/// - 拒绝内嵌凭据、非 loopback 主机（含八进制 `0127.0.0.1`）以及越界端口；
/// - `ws`/`wss` 要求显式端口；返回规范化 URL 字符串供 `--cdp` 使用。
fn validate_loopback_cdp_url(raw: &str) -> Result<String, String> {
    if raw.chars().any(char::is_control) {
        return Err("Slipwing CDP URL must not contain control characters or whitespace".to_string());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Slipwing CDP URL must not be empty".to_string());
    }
    if trimmed.starts_with('-') {
        return Err("Slipwing CDP URL must not start with '-'".to_string());
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("Slipwing CDP URL must not contain control characters or whitespace".to_string());
    }
    let parsed = reqwest::Url::parse(trimmed)
        .map_err(|_| "Slipwing CDP URL is not a valid URL".to_string())?;
    let scheme = parsed.scheme();
    if !matches!(scheme, "http" | "https" | "ws" | "wss") {
        return Err(format!("Slipwing CDP URL scheme '{scheme}' is not allowed"));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Slipwing CDP URL must not contain credentials".to_string());
    }
    if matches!(scheme, "ws" | "wss") && parsed.port().is_none() {
        return Err("Slipwing CDP URL needs an explicit numeric port".to_string());
    }
    let is_loopback = match parsed.host_str() {
        Some(host) => {
            let clean = host.trim_end_matches('.');
            if clean.eq_ignore_ascii_case("localhost") {
                true
            } else if let Ok(ip) = clean.trim_matches(['[', ']']).parse::<std::net::IpAddr>() {
                ip.is_loopback()
            } else {
                false
            }
        }
        None => false,
    };
    if !is_loopback {
        return Err(
            "Slipwing CDP URL must target a loopback host (127.0.0.0/8, localhost, or [::1])"
                .to_string(),
        );
    }
    Ok(parsed.to_string())
}

/// 判断 URL 是否为 Wisp WebDriver BiDi 端点（`ws://`/`wss://` 且路径不以 `/devtools/` 开头），
/// 与 `slipwing/lib/web-page.js` 中的 `bidiTarget()` 保持一致。
fn is_wisp_bidi_url(raw: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(raw.trim()) else {
        return false;
    };
    if !matches!(parsed.scheme(), "ws" | "wss") {
        return false;
    }
    !parsed.path().to_ascii_lowercase().starts_with("/devtools/")
}

/// 组装 `workflow.js connect` CLI 参数：
/// - 仅当调用方省略 `browser` 且传入 Wisp BiDi 端点时允许自动走 Wisp（省略 `--browser`）；
/// - 显式指定 `chrome` / `edge` 时若端点为 Wisp BiDi（如 `/session`）直接拒错，否则始终透传 `--browser`。
fn build_connect_cli_args(
    explicit_browser: Option<&str>,
    target: &str,
    resolved_cdp_url: Option<&str>,
) -> Result<Vec<String>, String> {
    if let (Some(explicit), Some(url)) = (explicit_browser, resolved_cdp_url) {
        if is_wisp_bidi_url(url) {
            return Err(format!(
                "connect --browser {explicit} takes a DevTools address, not a Wisp BiDi engine address."
            ));
        }
    }
    let mut args = match resolved_cdp_url {
        Some(url) => vec!["connect".to_string(), "--cdp".to_string(), url.to_string()],
        None => vec!["connect".to_string()],
    };
    let keep_implicit_wisp =
        explicit_browser.is_none() && resolved_cdp_url.is_some_and(is_wisp_bidi_url);
    if !keep_implicit_wisp {
        args.push("--browser".to_string());
        args.push(target.to_string());
    }
    Ok(args)
}

/// Validates a Wisp BiDi WebSocket endpoint without pulling in a URL crate:
/// `ws://` or `wss://`, no credentials, no whitespace, an explicit numeric port,
/// and a loopback host (127.0.0.0/8, localhost, or [::1]). Returns the trimmed address.
fn validate_loopback_ws_url(raw: &str) -> Result<String, String> {
    if raw.chars().any(char::is_control) {
        return Err("Slipwing BiDi URL must not contain control characters or whitespace".to_string());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Slipwing BiDi URL must not be empty".to_string());
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("Slipwing BiDi URL must not contain control characters or whitespace".to_string());
    }
    let lowered = trimmed.to_ascii_lowercase();
    let rest = lowered
        .strip_prefix("ws://")
        .or_else(|| lowered.strip_prefix("wss://"))
        .ok_or_else(|| format!("Slipwing BiDi URL '{trimmed}' is not a ws:// or wss:// address"))?;
    if rest.contains('@') {
        return Err("Slipwing BiDi URL must not contain credentials".to_string());
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = match authority.strip_prefix('[') {
        Some(body) => {
            let (ipv6, tail) = body
                .split_once(']')
                .ok_or_else(|| "Slipwing BiDi URL has an unterminated IPv6 host".to_string())?;
            if !tail
                .strip_prefix(':')
                .is_some_and(|port| !port.is_empty() && port.chars().all(|c| c.is_ascii_digit()))
            {
                return Err("Slipwing BiDi URL needs an explicit numeric port".to_string());
            }
            ipv6.to_string()
        }
        None => {
            let (host, port) = authority
                .rsplit_once(':')
                .ok_or_else(|| "Slipwing BiDi URL needs an explicit port".to_string())?;
            if port.is_empty() || !port.chars().all(|c| c.is_ascii_digit()) {
                return Err("Slipwing BiDi URL needs an explicit numeric port".to_string());
            }
            host.to_string()
        }
    };
    let is_ipv4_loopback = |value: &str| -> bool {
        let parts: Vec<&str> = value.split('.').collect();
        parts.len() == 4
            && parts.iter().all(|part| {
                !part.is_empty() && part.chars().all(|c| c.is_ascii_digit()) && part.parse::<u8>().is_ok()
            })
            && parts[0].parse::<u8>().map(|first| first == 127).unwrap_or(false)
    };
    let loopback = host == "localhost" || host == "::1" || is_ipv4_loopback(&host);
    if !loopback {
        return Err(format!(
            "Slipwing BiDi URL must target a loopback host (127.0.0.0/8, localhost, or [::1]), not '{host}'"
        ));
    }
    Ok(trimmed.to_string())
}

fn read_slipwing_prefs_browser(data_dir: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(data_dir.join("preferences.json")).ok()?;
    let trimmed = raw.trim_start_matches('\u{feff}');
    let json: serde_json::Value = serde_json::from_str(trimmed).ok()?;
    let browser = json
        .get("everywhere")
        .and_then(|v| v.get("browser"))
        .and_then(|v| v.as_str())
        .map(str::trim)?;
    if VALID_BROWSERS.contains(&browser) {
        Some(browser.to_string())
    } else {
        None
    }
}

fn probe_local_chrome_environment() -> (bool, bool, bool) {
    #[cfg(target_os = "windows")]
    {
        let mut candidates = Vec::new();
        for env_key in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
            if let Ok(base) = std::env::var(env_key) {
                if !base.is_empty() {
                    candidates.push(
                        PathBuf::from(base)
                            .join("Google")
                            .join("Chrome")
                            .join("Application")
                            .join("chrome.exe"),
                    );
                }
            }
        }
        let chrome_installed = candidates.iter().any(|p| p.is_file());
        let remote_debugging_ready = std::env::var("LOCALAPPDATA")
            .ok()
            .filter(|s| !s.is_empty())
            .map(|local| {
                PathBuf::from(local)
                    .join("Google")
                    .join("Chrome")
                    .join("User Data")
                    .join("DevToolsActivePort")
            })
            .and_then(|p| std::fs::read_to_string(p).ok())
            .is_some_and(|content| !content.trim().is_empty());
        let chrome_running = process_manager::create_command("tasklist")
            .args(["/FI", "IMAGENAME eq chrome.exe", "/FO", "CSV", "/NH"])
            .output()
            .ok()
            .filter(|out| out.status.success())
            .is_some_and(|out| {
                String::from_utf8_lossy(&out.stdout)
                    .to_ascii_lowercase()
                    .contains("chrome.exe")
            });
        (chrome_installed, chrome_running, remote_debugging_ready)
    }
    #[cfg(not(target_os = "windows"))]
    {
        (false, false, false)
    }
}

/// Parses `%LOCALAPPDATA%\Microsoft\Edge\User Data\DevToolsActivePort`:
/// line 1 is the debug port, line 2 the browser WebSocket path.
#[allow(dead_code)] // live behind the Windows probe and unit tests on other hosts
fn parse_devtools_active_port(content: &str) -> Result<(u16, String), String> {
    let mut lines = content.lines().map(str::trim).filter(|line| !line.is_empty());
    let port_line = lines
        .next()
        .ok_or_else(|| "DevToolsActivePort file is empty".to_string())?;
    let port: u16 = port_line
        .parse()
        .map_err(|_| format!("DevToolsActivePort port '{port_line}' is not a valid port"))?;
    if port == 0 {
        return Err("DevToolsActivePort port must not be 0".to_string());
    }
    let ws_path = lines
        .next()
        .ok_or_else(|| "DevToolsActivePort file is missing the browser WebSocket path".to_string())?;
    if !ws_path.starts_with('/') {
        return Err(format!(
            "DevToolsActivePort WebSocket path '{ws_path}' must start with '/'"
        ));
    }
    if ws_path.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("DevToolsActivePort WebSocket path must not contain whitespace or control characters".to_string());
    }
    Ok((port, ws_path.to_string()))
}

#[allow(dead_code)]
fn edge_devtools_active_port_path(local_app_data: &Path) -> PathBuf {
    local_app_data
        .join("Microsoft")
        .join("Edge")
        .join("User Data")
        .join("DevToolsActivePort")
}

#[allow(dead_code)]
fn edge_cdp_url_from_local_app_data(local_app_data: &str) -> Result<String, String> {
    let base = local_app_data.trim();
    if base.is_empty() {
        return Err(EDGE_REMOTE_DEBUGGING_GUIDE.to_string());
    }
    let path = edge_devtools_active_port_path(Path::new(base));
    let content = std::fs::read_to_string(&path).map_err(|err| {
        format!(
            "{EDGE_REMOTE_DEBUGGING_GUIDE} (read {}: {err})",
            path.display()
        )
    })?;
    let (port, ws_path) = parse_devtools_active_port(&content)?;
    let url = format!("ws://127.0.0.1:{port}{ws_path}");
    validate_loopback_ws_url(&url).map_err(|err| format!("{EDGE_REMOTE_DEBUGGING_GUIDE} ({err})"))?;
    Ok(url)
}

fn probe_local_edge_environment() -> (bool, bool, bool) {
    #[cfg(target_os = "windows")]
    {
        let mut candidates = Vec::new();
        for env_key in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
            if let Ok(base) = std::env::var(env_key) {
                if !base.is_empty() {
                    candidates.push(
                        PathBuf::from(base)
                            .join("Microsoft")
                            .join("Edge")
                            .join("Application")
                            .join("msedge.exe"),
                    );
                }
            }
        }
        let edge_installed = candidates.iter().any(|p| p.is_file());
        let edge_remote_debugging_ready = std::env::var("LOCALAPPDATA")
            .ok()
            .filter(|s| !s.is_empty())
            .map(|local| edge_devtools_active_port_path(Path::new(&local)))
            .and_then(|p| std::fs::read_to_string(p).ok())
            .is_some_and(|content| parse_devtools_active_port(&content).is_ok());
        let edge_running = process_manager::create_command("tasklist")
            .args(["/FI", "IMAGENAME eq msedge.exe", "/FO", "CSV", "/NH"])
            .output()
            .ok()
            .filter(|out| out.status.success())
            .is_some_and(|out| {
                String::from_utf8_lossy(&out.stdout)
                    .to_ascii_lowercase()
                    .contains("msedge.exe")
            });
        (edge_installed, edge_running, edge_remote_debugging_ready)
    }
    #[cfg(not(target_os = "windows"))]
    {
        (false, false, false)
    }
}

fn resolve_connect_target(
    cdp_url: Option<&str>,
    browser: Option<&str>,
    effective_default_browser: &str,
) -> Result<&'static str, String> {
    let has_cdp = cdp_url.map(str::trim).filter(|s| !s.is_empty()).is_some();
    match browser.map(str::trim).filter(|s| !s.is_empty()) {
        Some("chrome") => Ok("chrome"),
        Some("edge") => Ok(SLIPWING_EDGE_BROWSER),
        Some(other) => Err(format!("Unsupported Slipwing browser target: {other}")),
        None if has_cdp => Ok("chrome"),
        None if effective_default_browser == SLIPWING_EDGE_BROWSER => Ok(SLIPWING_EDGE_BROWSER),
        None => Ok("chrome"),
    }
}

fn should_reset_default_browser_on_disconnect(browser: &str) -> bool {
    matches!(browser, "chrome" | "edge")
}

async fn run_command_with_timeout(
    std_cmd: std::process::Command,
    timeout: Duration,
) -> Result<std::process::Output, String> {
    let mut cmd = tokio::process::Command::from(std_cmd);
    cmd.kill_on_drop(true);
    match tokio::time::timeout(timeout, cmd.output()).await {
        Ok(Ok(out)) => Ok(out),
        Ok(Err(err)) => Err(err.to_string()),
        Err(_) => Err(format!("Command timed out after {}s", timeout.as_secs())),
    }
}

async fn probe_browser_connection(
    data_dir: &Path,
    root: Option<&Path>,
) -> SlipwingBrowserConnectionStatus {
    let dir_clone = data_dir.to_path_buf();
    let saved = tokio::task::spawn_blocking(move || read_saved_web_route(&dir_clone))
        .await
        .ok()
        .flatten();
    let (chrome_installed, chrome_running, remote_debugging_ready) =
        tokio::task::spawn_blocking(probe_local_chrome_environment)
            .await
            .unwrap_or((false, false, false));
    let (edge_installed, edge_running, edge_remote_debugging_ready) =
        tokio::task::spawn_blocking(probe_local_edge_environment)
            .await
            .unwrap_or((false, false, false));

    let Some(ParsedWebRoute { session, cdp_url, bidi_url, connected_browser, auto_connect }) = saved else {
        return SlipwingBrowserConnectionStatus {
            status: "disconnected".to_string(),
            connected: false,
            route_saved: false,
            route_forgotten: None,
            connection_released: None,
            disconnect_note: None,
            session: None,
            cdp_url: None,
            bidi_url: None,
            tabs: None,
            chrome_installed,
            chrome_running,
            remote_debugging_ready,
            edge_installed,
            edge_running,
            edge_remote_debugging_ready,
            connected_browser: None,
            error: None,
        };
    };

    let mut status = SlipwingBrowserConnectionStatus {
        status: "stale".to_string(),
        connected: false,
        route_saved: true,
        route_forgotten: None,
        connection_released: None,
        disconnect_note: None,
        session: Some(session.clone()),
        cdp_url,
        bidi_url,
        tabs: None,
        chrome_installed,
        chrome_running,
        remote_debugging_ready,
        edge_installed,
        edge_running,
        edge_remote_debugging_ready,
        connected_browser: connected_browser.clone(),
        error: None,
    };

    // A Wisp route has no agent-browser session; probing it as Chrome would
    // report a live BiDi engine as a dead Chrome session.
    if connected_browser.as_deref() == Some("wisp") {
        return status;
    }

    #[cfg(target_os = "windows")]
    if let Some(ab) = root
        .map(|r| r.join("browser").join("bin").join("agent-browser-win32-x64.exe"))
        .filter(|p| p.is_file())
    {
        let mut list_cmd = process_manager::create_command(&ab);
        list_cmd.args(["--json", "session", "list"]);
        if let Ok(out) = run_command_with_timeout(list_cmd, Duration::from_secs(3)).await {
            let stdout = String::from_utf8_lossy(&out.stdout);
            let has_session = serde_json::from_str::<serde_json::Value>(stdout.trim())
                .ok()
                .and_then(|j| j.get("data").and_then(|d| d.get("sessions")).and_then(|s| s.as_array()).cloned())
                .is_some_and(|arr| {
                    arr.iter().any(|entry| {
                        entry
                            .as_str()
                            .or_else(|| entry.get("name").and_then(|v| v.as_str()))
                            .or_else(|| entry.get("session").and_then(|v| v.as_str()))
                            .is_some_and(|name| name == session)
                    })
                });
            if has_session {
                let mut tab_cmd = process_manager::create_command(&ab);
                if session != SLIPWING_WEB_SESSION { return status; }
                tab_cmd.args(["--session", &session]);
                if let Some(cdp) = status.cdp_url.as_deref().and_then(|s| validate_loopback_cdp_url(s).ok()) {
                    tab_cmd.args(["--cdp", &cdp]);
                } else if auto_connect {
                    tab_cmd.arg("--auto-connect");
                } else { return status; }
                tab_cmd.env("AGENT_BROWSER_IDLE_TIMEOUT_MS", "180000").args(["--json", "tab", "list"]);
                if let Ok(tab_out) = run_command_with_timeout(tab_cmd, Duration::from_secs(3)).await {
                    let tab_stdout = String::from_utf8_lossy(&tab_out.stdout);
                    if let Ok(j) = serde_json::from_str::<serde_json::Value>(tab_stdout.trim()) {
                        let ok = j
                            .get("success")
                            .or_else(|| j.get("ok"))
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        if ok {
                            if let Some(tabs) = j
                                .get("data")
                                .and_then(|d| d.get("tabs"))
                                .and_then(|t| t.as_array())
                            {
                                status.connected = true;
                                status.status = "connected".to_string();
                                status.tabs = Some(tabs.len());
                            }
                        }
                    }
                }
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    let _ = root;

    status
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NodeRuntimeSource {
    Bundled,
    System,
}

impl NodeRuntimeSource {
    fn as_str(self) -> &'static str {
        match self {
            Self::Bundled => "bundled",
            Self::System => "system",
        }
    }
}

#[derive(Debug, Clone)]
struct NodeRuntimeProbe {
    command: PathBuf,
    version: String,
    major: u32,
    source: NodeRuntimeSource,
}

/// Resolves the bundled Slipwing root directory (`resources/slipwing`).
pub fn resolve_slipwing_root() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            candidates.push(exe_dir.join("resources").join("slipwing"));
            candidates.push(exe_dir.join("slipwing"));
        }
    }
    candidates.push(
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("resources")
            .join("slipwing"),
    );

    candidates
        .into_iter()
        .find(|dir| dir.join("bin").join("workflow.js").is_file())
}

pub fn resolve_slipwing_data_dir() -> PathBuf {
    if let Ok(pm) = try_get_path_manager_arc() {
        return pm.user_data_dir().join("slipwing");
    }
    dirs::config_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("flint")
        .join("slipwing")
}

fn read_bundle_version(root: &PathBuf) -> Option<String> {
    let raw = std::fs::read_to_string(root.join("bundle.json")).ok()?;
    let json: serde_json::Value = serde_json::from_str(&raw).ok()?;
    json.get("version")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
}

fn parse_node_major(version_str: &str) -> Option<u32> {
    let trimmed = version_str.trim().trim_start_matches('v');
    trimmed.split('.').next()?.parse::<u32>().ok()
}

/// 解析随包内置独立 Node.js 22+ 的候选路径（显式 env 覆盖 -> 内置目录 -> 开发目录）。
fn resolve_bundled_node_candidates_from(
    current_exe: Option<&Path>,
    manifest_dir: Option<&Path>,
    env_override: Option<&Path>,
) -> Vec<PathBuf> {
    let binary_name = if cfg!(target_os = "windows") {
        "node.exe"
    } else {
        "node"
    };
    let mut raw_candidates = Vec::new();
    if let Some(explicit) = env_override {
        raw_candidates.push(explicit.to_path_buf());
    }
    if let Some(exe_dir) = current_exe.and_then(Path::parent) {
        // 仅在 Electron `resources/bin/flint-daemon(.exe)` 布局下向上一级寻找资源，
        // 防止桌面同级布局误探测并标记安装目录父级中的同名 Node 可执行文件。
        let is_electron_bin_layout = exe_dir.file_name().is_some_and(|n| n == "bin")
            && exe_dir
                .parent()
                .and_then(Path::file_name)
                .is_some_and(|n| n == "resources");
        if is_electron_bin_layout {
            if let Some(parent) = exe_dir.parent() {
                raw_candidates.push(parent.join("node").join(binary_name));
                raw_candidates.push(parent.join("resources").join("node").join(binary_name));
            }
        }
        raw_candidates.push(exe_dir.join("resources").join("node").join(binary_name));
        raw_candidates.push(exe_dir.join("node").join(binary_name));
    }
    if let Some(dir) = manifest_dir {
        let target_key = if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
            Some("win32-x64")
        } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
            Some("darwin-arm64")
        } else {
            None
        };
        if let Some(key) = target_key {
            raw_candidates.push(
                dir.join("..")
                    .join("..")
                    .join("..")
                    .join("resources")
                    .join("node")
                    .join(key)
                    .join(binary_name),
            );
        }
    }

    let mut result = Vec::new();
    for candidate in raw_candidates {
        if candidate.is_file() && !result.contains(&candidate) {
            result.push(candidate);
        }
    }
    result
}

fn resolve_bundled_node_candidates() -> Vec<PathBuf> {
    let env_override = std::env::var_os("FLINT_NODE_BIN")
        .filter(|v| !v.is_empty())
        .or_else(|| std::env::var_os("FLINT_BUNDLED_NODE_PATH").filter(|v| !v.is_empty()))
        .map(PathBuf::from);
    let exe = std::env::current_exe().ok();
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    resolve_bundled_node_candidates_from(exe.as_deref(), Some(manifest_dir), env_override.as_deref())
}

fn node_runtime_candidates() -> Vec<(PathBuf, NodeRuntimeSource)> {
    let mut candidates: Vec<(PathBuf, NodeRuntimeSource)> = resolve_bundled_node_candidates()
        .into_iter()
        .map(|p| (p, NodeRuntimeSource::Bundled))
        .collect();

    let mut system_candidates: Vec<PathBuf> = vec![PathBuf::from("node")];
    #[cfg(target_os = "windows")]
    {
        if let Ok(pf) = std::env::var("ProgramFiles") {
            system_candidates.push(PathBuf::from(&pf).join("nodejs").join("node.exe"));
        }
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            system_candidates.push(
                PathBuf::from(&local)
                    .join("Programs")
                    .join("nodejs")
                    .join("node.exe"),
            );
        }
        if let Ok(profile) = std::env::var("USERPROFILE") {
            system_candidates.push(
                PathBuf::from(&profile)
                    .join("scoop")
                    .join("shims")
                    .join("node.exe"),
            );
        }
    }

    for path in system_candidates {
        if !candidates.iter().any(|(existing, _)| existing == &path) {
            candidates.push((path, NodeRuntimeSource::System));
        }
    }
    candidates
}

fn select_node_runtime_from_candidates<F>(
    candidates: Vec<(PathBuf, NodeRuntimeSource)>,
    mut probe_version: F,
) -> Option<NodeRuntimeProbe>
where
    F: FnMut(&Path) -> Option<String>,
{
    let mut best_old: Option<NodeRuntimeProbe> = None;
    for (candidate, source) in candidates {
        let Some(version) = probe_version(&candidate) else {
            continue;
        };
        let Some(major) = parse_node_major(&version) else {
            continue;
        };
        let probe = NodeRuntimeProbe {
            command: candidate,
            version,
            major,
            source,
        };
        if probe.major >= SLIPWING_MIN_NODE_MAJOR {
            return Some(probe);
        }
        if best_old.as_ref().is_none_or(|prev| probe.major > prev.major) {
            best_old = Some(probe);
        }
    }
    best_old
}

fn probe_node_runtime() -> Option<NodeRuntimeProbe> {
    select_node_runtime_from_candidates(node_runtime_candidates(), |candidate| {
        let output = process_manager::create_command(candidate)
            .arg("-v")
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        Some(String::from_utf8_lossy(&output.stdout).trim().to_string())
    })
}

fn build_slipwing_mcp_config(
    node_cmd: &PathBuf,
    workflow_js: &PathBuf,
    data_dir: &PathBuf,
    extra_browser_env: &[(String, String)],
) -> MCPServerConfig {
    let mut env = HashMap::new();
    env.insert(
        "AGENT_DESKTOP_HOME".to_string(),
        data_dir.to_string_lossy().to_string(),
    );
    for (key, value) in extra_browser_env {
        env.insert(key.clone(), value.clone());
    }

    MCPServerConfig {
        id: SLIPWING_MCP_SERVER_ID.to_string(),
        name: SLIPWING_MCP_SERVER_NAME.to_string(),
        server_type: MCPServerType::Local,
        transport: Some(MCPServerTransport::Stdio),
        command: Some(node_cmd.to_string_lossy().to_string()),
        args: vec![
            workflow_js.to_string_lossy().to_string(),
            "mcp".to_string(),
        ],
        env,
        working_directory: None,
        inherit_parent_environment: Some(true),
        headers: HashMap::new(),
        url: None,
        auto_start: true,
        enabled: true,
        location: ConfigLocation::BuiltIn,
        capabilities: Vec::new(),
        settings: HashMap::new(),
        oauth: None,
        oauth_enabled: None,
        xaa: None,
        timeouts: MCPServerTimeouts {
            startup_ms: Some(30_000),
            catalog_ms: Some(20_000),
            ..Default::default()
        },
    }
}

async fn count_slipwing_registered_tools(mcp_service: Option<&Arc<MCPService>>) -> usize {
    let Some(mcp) = mcp_service else {
        return 0;
    };
    let manager = mcp.server_manager();
    let Some(conn) = manager.get_connection(SLIPWING_MCP_SERVER_ID).await else {
        return 0;
    };
    match conn.list_tools(None).await {
        Ok(result) => result.tools.len(),
        Err(_) => 0,
    }
}

/// Synchronizes the bundled Slipwing MCP sidecar and ACP passthrough with current config.
pub async fn sync_slipwing_runtime(
    config_service: &Arc<ConfigService>,
    mcp_service: Option<&Arc<MCPService>>,
    acp_client_service: Option<&Arc<AcpClientService>>,
    restart: bool,
) -> Result<SlipwingStatusPayload, String> {
    let ai: AIConfig = config_service
        .get_config(Some("ai"))
        .await
        .map_err(|e| e.to_string())?;

    let supported = cfg!(target_os = "windows");
    let want_active =
        supported && ai.computer_use_enabled && ai.computer_use_engine.eq_ignore_ascii_case("slipwing");

    #[cfg(windows)]
    if restart || !want_active { flint_kernel::browser_guard::retire_runtime(); }
    if !want_active {
        if let Some(mcp) = mcp_service {
            let manager = mcp.server_manager();
            if manager.get_server_status(SLIPWING_MCP_SERVER_ID).await.is_ok() {
                if let Err(err) = manager.remove_ephemeral_server(SLIPWING_MCP_SERVER_ID).await {
                    warn!("Failed to stop Slipwing MCP server: {}", err);
                } else {
                    info!("Stopped managed Slipwing MCP server");
                }
            }
        }
        if let Some(acp) = acp_client_service {
            acp.set_extra_stdio_mcp_servers(Vec::new()).await;
        }
        return get_slipwing_status(config_service, mcp_service).await;
    }

    let Some(root) = resolve_slipwing_root() else {
        if let Some(acp) = acp_client_service {
            acp.set_extra_stdio_mcp_servers(Vec::new()).await;
        }
        return get_slipwing_status(config_service, mcp_service).await;
    };

    let workflow_js = root.join("bin").join("workflow.js");
    let data_dir = resolve_slipwing_data_dir();
    // Let workflow.js / initialize-state.ps1 initialize the private state directory with protected ACLs.

    let Some(node) = tokio::task::spawn_blocking(probe_node_runtime)
        .await
        .ok()
        .flatten()
    else {
        if let Some(acp) = acp_client_service {
            acp.set_extra_stdio_mcp_servers(Vec::new()).await;
        }
        return get_slipwing_status(config_service, mcp_service).await;
    };

    if node.major < SLIPWING_MIN_NODE_MAJOR {
        if let Some(acp) = acp_client_service {
            acp.set_extra_stdio_mcp_servers(Vec::new()).await;
        }
        return get_slipwing_status(config_service, mcp_service).await;
    }

    let mut extra_browser_env =
        crate::fingerprint_browser_runtime::resolve_slipwing_env_for_config(&ai);
    extra_browser_env.push(("SLIPWING_GUARD".into(), std::env::current_exe()
        .map_err(|e| e.to_string())?.to_string_lossy().into_owned()));
    extra_browser_env.push(("SLIPWING_OWNER_PID".into(), std::process::id().to_string()));
    #[cfg(windows)]
    extra_browser_env.push(flint_kernel::browser_guard::runtime_epoch().map_err(|e| e.to_string())?);

    // Sync ACP extra MCP servers first so new ACP sessions see Slipwing immediately.
    if let Some(acp) = acp_client_service {
        if ai.slipwing_share_with_acp {
            let mut acp_env = vec![(
                "AGENT_DESKTOP_HOME".to_string(),
                data_dir.to_string_lossy().to_string(),
            )];
            acp_env.extend(extra_browser_env.iter().cloned());
            acp.set_extra_stdio_mcp_servers(vec![AcpExtraStdioMcpServer {
                name: SLIPWING_MCP_SERVER_NAME.to_string(),
                command: node.command.clone(),
                args: vec![
                    workflow_js.to_string_lossy().to_string(),
                    "mcp".to_string(),
                ],
                env: acp_env,
            }])
            .await;
        } else {
            acp.set_extra_stdio_mcp_servers(Vec::new()).await;
        }
    }

    if let Some(mcp) = mcp_service {
        let manager = mcp.server_manager();
        let existing_status = manager.get_server_status(SLIPWING_MCP_SERVER_ID).await.ok();
        let already_healthy = matches!(
            existing_status,
            Some(MCPServerStatus::Connected | MCPServerStatus::Healthy)
        );

        if restart || (!already_healthy && existing_status.is_some()) {
            let _ = manager.remove_ephemeral_server(SLIPWING_MCP_SERVER_ID).await;
        }

        if restart || !already_healthy {
            let cfg = build_slipwing_mcp_config(
                &node.command,
                &workflow_js,
                &data_dir,
                &extra_browser_env,
            );
            if let Err(err) = manager.add_ephemeral_server(cfg).await {
                warn!("Failed to start managed Slipwing MCP server: {}", err);
                let mut status = get_slipwing_status(config_service, mcp_service).await?;
                status.error = Some(err.to_string());
                return Ok(status);
            }
            info!(
                "Started managed Slipwing MCP server (Node {}, source={})",
                node.version,
                node.source.as_str()
            );
        }
    }

    get_slipwing_status(config_service, mcp_service).await
}

/// Returns the current bundled Slipwing runtime status for Settings UI.
pub async fn get_slipwing_status(
    config_service: &Arc<ConfigService>,
    mcp_service: Option<&Arc<MCPService>>,
) -> Result<SlipwingStatusPayload, String> {
    let ai: AIConfig = config_service
        .get_config(Some("ai"))
        .await
        .map_err(|e| e.to_string())?;

    let supported = cfg!(target_os = "windows");
    let root = resolve_slipwing_root();
    let bundled = root.is_some();
    let bundle_version = root.as_ref().and_then(read_bundle_version);
    let data_dir = resolve_slipwing_data_dir().to_string_lossy().to_string();

    let node = tokio::task::spawn_blocking(probe_node_runtime)
        .await
        .ok()
        .flatten();
    let node_available = node.is_some();
    let node_supported = node
        .as_ref()
        .map(|n| n.major >= SLIPWING_MIN_NODE_MAJOR)
        .unwrap_or(false);
    let node_version = node.as_ref().map(|n| n.version.clone());
    let node_source = node.as_ref().map(|n| n.source.as_str().to_string());

    let (running, status, error) = if let Some(mcp) = mcp_service {
        let manager = mcp.server_manager();
        match manager.get_server_status(SLIPWING_MCP_SERVER_ID).await {
            Ok(MCPServerStatus::Connected | MCPServerStatus::Healthy) => {
                (true, "running".to_string(), None)
            }
            Ok(MCPServerStatus::Starting) => (false, "starting".to_string(), None),
            Ok(MCPServerStatus::Failed) | Ok(MCPServerStatus::Reconnecting) => {
                let msg = manager
                    .get_server_status_message(SLIPWING_MCP_SERVER_ID)
                    .await
                    .ok()
                    .flatten();
                (false, "error".to_string(), msg)
            }
            _ => (false, "stopped".to_string(), None),
        }
    } else {
        (false, "stopped".to_string(), None)
    };

    let tool_count = if running {
        count_slipwing_registered_tools(mcp_service).await
    } else {
        0
    };

    let default_mode = if VALID_MODES.contains(&ai.slipwing_default_mode.as_str()) {
        ai.slipwing_default_mode
    } else {
        "background".to_string()
    };

    let data_dir_path = resolve_slipwing_data_dir();
    let prefs_browser = {
        let dir = data_dir_path.clone();
        tokio::task::spawn_blocking(move || read_slipwing_prefs_browser(&dir))
            .await
            .ok()
            .flatten()
    };
    let default_browser = prefs_browser
        .filter(|b| VALID_BROWSERS.contains(&b.as_str()))
        .unwrap_or_else(|| {
            if VALID_BROWSERS.contains(&ai.slipwing_default_browser.as_str()) {
                ai.slipwing_default_browser
            } else {
                "clean".to_string()
            }
        });
    let browser_connection = probe_browser_connection(&data_dir_path, root.as_deref()).await;

    Ok(SlipwingStatusPayload {
        supported,
        engine: if supported {
            ai.computer_use_engine
        } else {
            "native".to_string()
        },
        bundled,
        bundle_version,
        node_available,
        node_supported,
        node_version,
        node_source,
        running,
        status,
        tool_count,
        default_mode,
        default_browser,
        share_with_acp: ai.slipwing_share_with_acp,
        data_dir,
        error,
        browser_connection,
    })
}

/// Persists Slipwing's default execution mode in both Flint config and Slipwing's isolated prefs.
pub async fn set_slipwing_default_mode(
    config_service: &Arc<ConfigService>,
    mode: &str,
) -> Result<(), String> {
    if !VALID_MODES.contains(&mode) {
        return Err(format!("Unsupported Slipwing mode: {}", mode));
    }

    config_service
        .set_config("ai.slipwing_default_mode", mode.to_string())
        .await
        .map_err(|e| e.to_string())?;

    if let (Some(root), Some(node)) = (
        resolve_slipwing_root(),
        tokio::task::spawn_blocking(probe_node_runtime)
            .await
            .ok()
            .flatten(),
    ) {
        if node.major >= SLIPWING_MIN_NODE_MAJOR {
            let workflow_js = root.join("bin").join("workflow.js");
            let data_dir = resolve_slipwing_data_dir();
            let mode_arg = format!("mode={}", mode);
            let _ = tokio::task::spawn_blocking(move || {
                let output = process_manager::create_command(&node.command)
                    .arg(&workflow_js)
                    .args(["prefs", "set", &mode_arg, "--always"])
                    .env("AGENT_DESKTOP_HOME", &data_dir)
                    .output();
                if let Ok(out) = output {
                    if !out.status.success() {
                        warn!(
                            "Slipwing prefs set returned non-zero: {}",
                            String::from_utf8_lossy(&out.stderr)
                        );
                    }
                }
            })
            .await;
        }
    }

    Ok(())
}

/// Persists Slipwing's default browser target in both Flint config and Slipwing's isolated prefs.
pub async fn set_slipwing_default_browser(
    config_service: &Arc<ConfigService>,
    browser: &str,
) -> Result<(), String> {
    if !VALID_BROWSERS.contains(&browser) {
        return Err(format!("Unsupported Slipwing browser target: {}", browser));
    }

    config_service
        .set_config("ai.slipwing_default_browser", browser.to_string())
        .await
        .map_err(|e| e.to_string())?;

    if let (Some(root), Some(node)) = (
        resolve_slipwing_root(),
        tokio::task::spawn_blocking(probe_node_runtime)
            .await
            .ok()
            .flatten(),
    ) {
        if node.major >= SLIPWING_MIN_NODE_MAJOR {
            let workflow_js = root.join("bin").join("workflow.js");
            let data_dir = resolve_slipwing_data_dir();
            let browser_arg = format!("browser={}", browser);
            let _ = tokio::task::spawn_blocking(move || {
                let output = process_manager::create_command(&node.command)
                    .arg(&workflow_js)
                    .args(["prefs", "set", &browser_arg, "--always"])
                    .env("AGENT_DESKTOP_HOME", &data_dir)
                    .output();
                if let Ok(out) = output {
                    if !out.status.success() {
                        warn!(
                            "Slipwing prefs set browser returned non-zero: {}",
                            String::from_utf8_lossy(&out.stderr)
                        );
                    }
                }
            })
            .await;
        }
    }

    Ok(())
}

pub async fn connect_slipwing_browser(
    config_service: &Arc<ConfigService>,
    mcp_service: Option<&Arc<MCPService>>,
    cdp_url: Option<&str>,
    browser: Option<&str>,
    set_as_default: bool,
) -> Result<SlipwingStatusPayload, String> {
    let data_dir = resolve_slipwing_data_dir();
    let effective_default = {
        let dir = data_dir.clone();
        let from_prefs = tokio::task::spawn_blocking(move || read_slipwing_prefs_browser(&dir))
            .await
            .ok()
            .flatten();
        match from_prefs {
            Some(b) => b,
            None => config_service
                .get_config::<AIConfig>(Some("ai"))
                .await
                .map(|ai| ai.slipwing_default_browser)
                .unwrap_or_else(|_| "clean".to_string()),
        }
    };
    let explicit_browser = browser.map(str::trim).filter(|s| !s.is_empty());
    let target = resolve_connect_target(cdp_url, explicit_browser, &effective_default)?;
    let explicit_cdp = cdp_url.filter(|s| !s.trim().is_empty());
    let resolved_cdp_url: Option<String> = match (target, explicit_cdp) {
        (SLIPWING_EDGE_BROWSER, None) => {
            #[cfg(target_os = "windows")]
            {
                let local = std::env::var("LOCALAPPDATA")
                    .map_err(|_| EDGE_REMOTE_DEBUGGING_GUIDE.to_string())?;
                Some(
                    tokio::task::spawn_blocking(move || edge_cdp_url_from_local_app_data(&local))
                        .await
                        .map_err(|e| format!("Probe Edge DevToolsActivePort: {e}"))??,
                )
            }
            #[cfg(not(target_os = "windows"))]
            {
                return Err(EDGE_REMOTE_DEBUGGING_GUIDE.to_string());
            }
        }
        (_, Some(url)) => Some(validate_loopback_cdp_url(url)?),
        (_, None) => None,
    };
    let connect_args = build_connect_cli_args(
        explicit_browser.map(|_| target),
        target,
        resolved_cdp_url.as_deref(),
    )?;
    let Some(root) = resolve_slipwing_root() else {
        return Err("Bundled Slipwing resources were not found.".to_string());
    };
    let Some(node) = tokio::task::spawn_blocking(probe_node_runtime)
        .await
        .ok()
        .flatten()
    else {
        return Err("Node.js 22 or later is required for Slipwing browser connection.".to_string());
    };
    if node.major < SLIPWING_MIN_NODE_MAJOR {
        return Err(format!("Node.js 22 or later is required (found {}).", node.version));
    }

    let workflow_js = root.join("bin").join("workflow.js");
    // Let workflow.js / initialize-state.ps1 initialize the private state directory with protected ACLs.

    let mut cmd = process_manager::create_command(&node.command);
    cmd.arg(&workflow_js)
        .args(&connect_args)
        .env("AGENT_DESKTOP_HOME", &data_dir);

    let output = run_command_with_timeout(cmd, Duration::from_secs(125)).await?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let parsed: Option<serde_json::Value> = serde_json::from_str(&stdout).ok();
    let ok = parsed
        .as_ref()
        .and_then(|v| v.get("ok").or_else(|| v.get("success")).and_then(|b| b.as_bool()))
        .unwrap_or(output.status.success());

    if !ok || !output.status.success() {
        let fallback_err = if target == SLIPWING_EDGE_BROWSER {
            EDGE_REMOTE_DEBUGGING_GUIDE
        } else {
            "Chrome did not accept the remote debugging connection."
        };
        let err_msg = parsed
            .as_ref()
            .and_then(|v| {
                v.get("error")
                    .and_then(|e| e.get("message").and_then(|m| m.as_str()).or_else(|| e.as_str()))
            })
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| (!stderr.is_empty()).then_some(stderr))
            .or_else(|| (!stdout.is_empty()).then_some(stdout))
            .unwrap_or_else(|| fallback_err.to_string());
        return Err(err_msg);
    }

    let reported_tabs = parsed
        .as_ref()
        .and_then(|v| v.get("data"))
        .and_then(|d| d.get("tabs"))
        .and_then(|n| n.as_u64())
        .map(|n| n as usize);

    if set_as_default {
        set_slipwing_default_browser(config_service, target).await?;
    }

    let mut status = get_slipwing_status(config_service, mcp_service).await?;
    status.browser_connection.connected = true;
    status.browser_connection.status = "connected".to_string();
    status.browser_connection.route_saved = true;
        if status.browser_connection.connected_browser.is_none()
            && (target == SLIPWING_EDGE_BROWSER || resolved_cdp_url.is_none() || explicit_browser.is_some())
        {
            status.browser_connection.connected_browser = Some(target.to_string());
        }
    if status.browser_connection.tabs.is_none() {
        status.browser_connection.tabs = reported_tabs;
    }
    status.browser_connection.error = None;
    Ok(status)
}

pub async fn disconnect_slipwing_browser(
    config_service: &Arc<ConfigService>,
    mcp_service: Option<&Arc<MCPService>>,
) -> Result<SlipwingStatusPayload, String> {
    let data_dir = resolve_slipwing_data_dir();
    let route_path = web_route_file(&data_dir);
    let prior_browser = {
        let dir = data_dir.clone();
        tokio::task::spawn_blocking(move || read_saved_web_route(&dir).and_then(|route| route.connected_browser))
            .await
            .ok()
            .flatten()
    };
    let mut released = false;

    if let (Some(root), Some(node)) = (
        resolve_slipwing_root(),
        tokio::task::spawn_blocking(probe_node_runtime)
            .await
            .ok()
            .flatten(),
    ) {
        if node.major >= SLIPWING_MIN_NODE_MAJOR {
            let workflow_js = root.join("bin").join("workflow.js");
            let mut cmd = process_manager::create_command(&node.command);
            cmd.arg(&workflow_js)
                .arg("disconnect")
                .env("AGENT_DESKTOP_HOME", &data_dir);
            if let Ok(out) = run_command_with_timeout(cmd, Duration::from_secs(10)).await {
                if out.status.success() {
                    if let Ok(reply) = serde_json::from_slice::<serde_json::Value>(&out.stdout) {
                        let data = &reply["data"];
                        released = match (data.get("connectionReleased"), data.get("released")) {
                            (Some(v), None) | (None, Some(v)) => v.as_bool() == Some(true),
                            (Some(a), Some(b)) => a.as_bool() == Some(true) && b.as_bool() == Some(true),
                            (None, None) => false,
                        };
                    }
                }
            }
        }
    }

    if route_path.exists() {
        let _ = std::fs::remove_file(&route_path);
    }
    let forgotten = !route_path.exists();

    let current = get_slipwing_status(config_service, mcp_service).await?;
    if should_reset_default_browser_on_disconnect(&current.default_browser) {
        set_slipwing_default_browser(config_service, "clean").await?;
    }

    let mut status = get_slipwing_status(config_service, mcp_service).await?;
    status.browser_connection.route_forgotten = Some(forgotten);
    status.browser_connection.connection_released = Some(released);
    if forgotten && !released {
        let browser_label = match prior_browser.as_deref() {
            Some(SLIPWING_EDGE_BROWSER) => "Edge",
            Some("wisp") => "the Wisp engine",
            _ => "Chrome",
        };
        status.browser_connection.disconnect_note = Some(format!(
            "Saved route removed. Slipwing did not confirm release of the browser connection; {browser_label} was left open."
        ));
    }
    Ok(status)
}

/// Opens the isolated Slipwing data directory in the OS file manager.
pub fn open_slipwing_data_dir() -> Result<String, String> {
    let dir = resolve_slipwing_data_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path_str = dir.to_string_lossy().to_string();

    #[cfg(target_os = "windows")]
    {
        process_manager::create_command("explorer")
            .arg(&dir)
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    Ok(path_str)
}

#[cfg(test)]
mod wisp_tests {
    use super::*;

    #[test]
    fn ws_loopback_validation_accepts_only_loopback_bidi_addresses() {
        for ok in [
            "ws://127.0.0.1:9333/session",
            "ws://LOCALHOST:9333/session",
            "wss://[::1]:9333/session",
            "ws://127.254.0.1:9333",
        ] {
            assert!(validate_loopback_ws_url(ok).is_ok(), "should allow {ok}");
        }
        for bad in [
            "",
            "ws://10.0.0.1:9333/session",
            "ws://example.com:9333/session",
            "http://127.0.0.1:9333/session",
            "ws://user:pass@127.0.0.1:9333/session",
            "ws://127.0.0.1:9333/session x",
            "ws://127.0.0.1:9333/session\n",
            "ws://127.0.0.1",
            "ws://[::1]:9333/session --evil",
            "ws://[::1:9333/session",
        ] {
            assert!(validate_loopback_ws_url(bad).is_err(), "should reject {bad:?}");
        }
    }

    #[test]
    fn saved_web_route_parses_wisp_bidi_and_ignores_unsafe_addresses() {
        let dir =
            std::env::temp_dir().join(format!("slipwing-desktop-wisp-route-{}", std::process::id()));
        let route = web_route_file(&dir);
        std::fs::write(
            &route,
            r#"{"session":"agent-desktop-web","engine":"wisp","bidi":"ws://127.0.0.1:9333/session"}"#,
        )
        .expect("write wisp route");
        let ParsedWebRoute { session, cdp_url, bidi_url, connected_browser, .. } = read_saved_web_route(&dir).expect("wisp route parses");
        assert_eq!(session, SLIPWING_WEB_SESSION);
        assert!(cdp_url.is_none());
        assert_eq!(bidi_url.as_deref(), Some("ws://127.0.0.1:9333/session"));
        assert_eq!(connected_browser.as_deref(), Some("wisp"));

        std::fs::write(
            &route,
            r#"{"session":"agent-desktop-web","engine":"wisp","bidi":"ws://10.0.0.1:9333/session"}"#,
        )
        .expect("write unsafe route");
        let ParsedWebRoute { bidi_url, connected_browser, .. } = read_saved_web_route(&dir).expect("route parses");
        assert_eq!(connected_browser.as_deref(), Some("wisp"), "engine=wisp wins even when the BiDi address is unsafe");
        assert!(bidi_url.is_none(), "a non-loopback BiDi address is never surfaced");

        let _ = std::fs::remove_file(&route);
    }

    #[test]
    fn browser_guard_probe_uses_flags_not_browser_label() {
        let dir = std::env::temp_dir().join(format!("probe-attach-{}", std::process::id()));
        let file = web_route_file(&dir);
        for (flags, auto, cdp) in [
            (r#"["--auto-connect"]"#, true, None),
            (r#"["--cdp=http://127.0.0.1:9222"]"#, false, Some("http://127.0.0.1:9222")),
            ("[]", false, None),
        ] {
            std::fs::write(&file, format!(r#"{{"browser":"edge","flags":{flags}}}"#)).unwrap();
            let route = read_saved_web_route(&dir).unwrap();
            assert_eq!(route.connected_browser.as_deref(), Some("edge"));
            assert_eq!(route.auto_connect, auto);
            assert_eq!(route.cdp_url.as_deref(), cdp);
        }
        std::fs::remove_file(file).unwrap();
    }

    #[test]
    fn valid_browsers_and_disconnect_reset_include_edge() {
        assert!(VALID_BROWSERS.contains(&"clean"));
        assert!(VALID_BROWSERS.contains(&"chrome"));
        assert!(VALID_BROWSERS.contains(&"edge"));
        assert!(VALID_BROWSERS.contains(&"space"));
        assert!(should_reset_default_browser_on_disconnect("chrome"));
        assert!(should_reset_default_browser_on_disconnect("edge"));
        assert!(!should_reset_default_browser_on_disconnect("clean"));
        assert!(!should_reset_default_browser_on_disconnect("space"));
    }

    #[test]
    fn resolve_connect_target_respects_explicit_and_edge_default() {
        assert_eq!(resolve_connect_target(None, Some("edge"), "clean").unwrap(), "edge");
        assert_eq!(resolve_connect_target(None, Some("chrome"), "edge").unwrap(), "chrome");
        assert_eq!(resolve_connect_target(None, None, "edge").unwrap(), "edge");
        assert_eq!(resolve_connect_target(None, None, "chrome").unwrap(), "chrome");
        assert_eq!(resolve_connect_target(None, None, "clean").unwrap(), "chrome");
        assert_eq!(resolve_connect_target(Some("ws://127.0.0.1:9222/devtools/browser/a"), None, "edge").unwrap(), "chrome");
        assert!(resolve_connect_target(None, Some("firefox"), "clean").is_err());
    }

    #[test]
    fn edge_devtools_port_and_route_identity_work() {
        assert_eq!(
            parse_devtools_active_port("9333\r\n/devtools/browser/edge-id\r\n").unwrap(),
            (9333, "/devtools/browser/edge-id".to_string())
        );
        assert!(parse_devtools_active_port("0\n/devtools/browser/x").is_err());
        assert!(parse_devtools_active_port("9333\nno-slash").is_err());

        let base = std::env::temp_dir().join(format!("slipwing-desktop-edge-test-{}", std::process::id()));
        let port_file = edge_devtools_active_port_path(&base);
        std::fs::create_dir_all(port_file.parent().unwrap()).unwrap();
        std::fs::write(&port_file, "9333\n/devtools/browser/e1\n").unwrap();
        assert_eq!(
            edge_cdp_url_from_local_app_data(base.to_str().unwrap()).unwrap(),
            "ws://127.0.0.1:9333/devtools/browser/e1"
        );
        let _ = std::fs::remove_dir_all(&base);

        let dir = std::env::temp_dir().join(format!("slipwing-desktop-edge-route-{}", std::process::id()));
        let route = web_route_file(&dir);
        std::fs::write(
            &route,
            r#"{"session":"agent-desktop-web","browser":"edge","flags":["--cdp","ws://127.0.0.1:9333/devtools/browser/e1"]}"#,
        )
        .unwrap();
        let ParsedWebRoute { cdp_url: cdp, bidi_url: bidi, connected_browser: kind, .. } = read_saved_web_route(&dir).unwrap();
        assert_eq!(cdp.as_deref(), Some("ws://127.0.0.1:9333/devtools/browser/e1"));
        assert!(bidi.is_none());
        assert_eq!(kind.as_deref(), Some("edge"));
        let _ = std::fs::remove_file(&route);
    }

    #[test]
    fn browser_connection_status_serializes_edge_fields_additively() {
        let wire = serde_json::to_value(SlipwingBrowserConnectionStatus::default()).unwrap();
        assert_eq!(wire["edgeInstalled"], false);
        assert_eq!(wire["edgeRunning"], false);
        assert_eq!(wire["edgeRemoteDebuggingReady"], false);
        assert!(wire.get("connectedBrowser").is_none());
        assert!(wire.get("routeForgotten").is_none());
        assert!(wire.get("connectionReleased").is_none());
    }

    #[test]
    fn bundled_node_resolution_prefers_override_then_bundled_then_system() {
        let root = std::env::temp_dir().join(format!("slipwing-desktop-node-{}", std::process::id()));
        let binary_name = if cfg!(target_os = "windows") {
            "node.exe"
        } else {
            "node"
        };
        let bundled_dir = root.join("resources").join("node");
        let explicit_dir = root.join("explicit");
        std::fs::create_dir_all(&bundled_dir).unwrap();
        std::fs::create_dir_all(&explicit_dir).unwrap();
        let exe = root.join("flint-desktop");
        let bundled = bundled_dir.join(binary_name);
        let explicit = explicit_dir.join(binary_name);
        std::fs::write(&exe, b"stub").unwrap();
        std::fs::write(&bundled, b"stub").unwrap();
        std::fs::write(&explicit, b"stub").unwrap();

        assert_eq!(
            resolve_bundled_node_candidates_from(Some(&exe), None, Some(&explicit)),
            vec![explicit.clone(), bundled.clone()]
        );
        let system = PathBuf::from("/usr/bin/node");
        let chosen = select_node_runtime_from_candidates(
            vec![
                (bundled.clone(), NodeRuntimeSource::Bundled),
                (system.clone(), NodeRuntimeSource::System),
            ],
            |p| {
                if p == bundled.as_path() {
                    Some("v22.24.0".into())
                } else {
                    Some("v24.0.0".into())
                }
            },
        )
        .unwrap();
        assert_eq!(chosen.command, bundled);
        assert_eq!(chosen.source, NodeRuntimeSource::Bundled);

        let fallback = select_node_runtime_from_candidates(
            vec![
                (bundled.clone(), NodeRuntimeSource::Bundled),
                (system.clone(), NodeRuntimeSource::System),
            ],
            |p| {
                if p == bundled.as_path() {
                    Some("v20.0.0".into())
                } else {
                    Some("v22.15.0".into())
                }
            },
        )
        .unwrap();
        assert_eq!(fallback.command, system);
        assert_eq!(fallback.source, NodeRuntimeSource::System);

        // 同级布局不得探测安装目录父级中的同名 node 二进制
        let parent_node = root.join("node");
        std::fs::create_dir_all(&parent_node).unwrap();
        let outer_node = parent_node.join(binary_name);
        std::fs::write(&outer_node, b"outer-untrusted").unwrap();
        let app_dir = root.join("Flint");
        let app_node_dir = app_dir.join("resources").join("node");
        std::fs::create_dir_all(&app_node_dir).unwrap();
        let app_exe = app_dir.join("flint-desktop");
        let app_node = app_node_dir.join(binary_name);
        std::fs::write(&app_exe, b"stub").unwrap();
        std::fs::write(&app_node, b"app-bundled").unwrap();
        let sibling_candidates = resolve_bundled_node_candidates_from(Some(&app_exe), None, None);
        assert_eq!(sibling_candidates, vec![app_node]);
        assert!(!sibling_candidates.contains(&outer_node));

        // 仅有父级 node 时也不得误标为 bundled
        let empty_app = root.join("FlintEmpty");
        std::fs::create_dir_all(&empty_app).unwrap();
        let empty_exe = empty_app.join("flint-desktop");
        std::fs::write(&empty_exe, b"stub").unwrap();
        assert!(resolve_bundled_node_candidates_from(Some(&empty_exe), None, None).is_empty());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn cdp_loopback_validation_covers_http_https_ws_wss() {
        for ok in [
            "http://127.0.0.1:9222",
            "http://localhost:9222/json/version",
            "https://[::1]:9222/json",
            "http://127.0.0.1",
            "ws://127.0.0.1:9333/devtools/browser/abc",
            "wss://localhost:9333/session",
        ] {
            assert!(validate_loopback_cdp_url(ok).is_ok(), "should allow {ok}");
        }
        assert_eq!(
            validate_loopback_cdp_url("http://LOCALHOST:9222").unwrap(),
            "http://localhost:9222/"
        );
        for bad in [
            "",
            "--remote-host=evil",
            "ftp://127.0.0.1:9222",
            "http://10.0.0.1:9222",
            "http://0127.0.0.1:9222",
            "http://127.0.0.1:65536",
            "https://example.com:9222",
            "http://user:pass@127.0.0.1:9222",
            "https://token@localhost:9222/json",
            "http://127.0.0.1:9222\n",
            "http://127.0.0.1:9222\r",
            "http://127.0.0.1:9222 --evil",
            "http://127.0.0.1:abc",
            "ws://127.0.0.1",
        ] {
            assert!(validate_loopback_cdp_url(bad).is_err(), "should reject {bad:?}");
        }
    }

    #[test]
    fn connect_cli_args_reject_explicit_browser_with_wisp_bidi_and_preserve_implicit() {
        // 显式指定 chrome / edge + /session Wisp BiDi 端点必须提前拒错
        assert!(build_connect_cli_args(
            Some("chrome"),
            "chrome",
            Some("ws://127.0.0.1:9333/session"),
        )
        .unwrap_err()
        .contains("Wisp BiDi"));
        assert!(build_connect_cli_args(
            Some("edge"),
            "edge",
            Some("ws://127.0.0.1:9333/session"),
        )
        .unwrap_err()
        .contains("Wisp BiDi"));

        // 显式 chrome / edge + 合法 CDP 端点必须始终透传 --browser
        assert_eq!(
            build_connect_cli_args(Some("chrome"), "chrome", Some("http://127.0.0.1:9222/")).unwrap(),
            vec!["connect", "--cdp", "http://127.0.0.1:9222/", "--browser", "chrome"]
        );
        assert_eq!(
            build_connect_cli_args(
                Some("edge"),
                "edge",
                Some("ws://127.0.0.1:9333/devtools/browser/e1"),
            )
            .unwrap(),
            vec!["connect", "--cdp", "ws://127.0.0.1:9333/devtools/browser/e1", "--browser", "edge"]
        );

        // 仅当调用方省略 browser 时保留 Wisp /session 自动探测（不传 --browser）
        assert_eq!(
            build_connect_cli_args(None, "chrome", Some("ws://127.0.0.1:9333/session")).unwrap(),
            vec!["connect", "--cdp", "ws://127.0.0.1:9333/session"]
        );
        // 省略 browser 且无 CDP 时仍显式传 --browser
        assert_eq!(
            build_connect_cli_args(None, "chrome", None).unwrap(),
            vec!["connect", "--browser", "chrome"]
        );
    }
}