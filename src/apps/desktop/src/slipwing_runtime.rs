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
const VALID_BROWSERS: [&str; 3] = ["clean", "chrome", "space"];
const SLIPWING_WEB_SESSION: &str = "agent-desktop-web";

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SlipwingBrowserConnectionStatus {
    pub status: String,
    pub connected: bool,
    pub route_saved: bool,
    pub session: Option<String>,
    pub cdp_url: Option<String>,
    /// Present only when the saved route is a Wisp BiDi engine route.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bidi_url: Option<String>,
    pub tabs: Option<usize>,
    pub chrome_installed: bool,
    pub chrome_running: bool,
    pub remote_debugging_ready: bool,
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

fn web_route_file(data_dir: &Path) -> PathBuf {
    let mut os = data_dir.as_os_str().to_os_string();
    os.push("-web-route.json");
    PathBuf::from(os)
}

fn read_saved_web_route(data_dir: &Path) -> Option<(String, Option<String>, Option<String>)> {
    let raw = std::fs::read_to_string(web_route_file(data_dir)).ok()?;
    let json: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let session = json
        .get("session")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(SLIPWING_WEB_SESSION)
        .to_string();
    let cdp_url = json
        .get("flags")
        .and_then(|v| v.as_array())
        .and_then(|flags| {
            let mut iter = flags.iter().filter_map(|v| v.as_str());
            while let Some(flag) = iter.next() {
                if flag == "--cdp" {
                    return iter.next().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
                }
            }
            None
        });
    // A Wisp route carries the engine address instead of CDP flags; only a
    // loopback BiDi address is ever surfaced, an unsafe one is ignored.
    let bidi_url = json
        .get("bidi")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|raw| validate_loopback_ws_url(raw).ok());
    Some((session, cdp_url, bidi_url))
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

    let Some((session, cdp_url, bidi_url)) = saved else {
        return SlipwingBrowserConnectionStatus {
            status: "disconnected".to_string(),
            connected: false,
            route_saved: false,
            session: None,
            cdp_url: None,
            bidi_url: None,
            tabs: None,
            chrome_installed,
            chrome_running,
            remote_debugging_ready,
            error: None,
        };
    };

    let mut status = SlipwingBrowserConnectionStatus {
        status: "stale".to_string(),
        connected: false,
        route_saved: true,
        session: Some(session.clone()),
        cdp_url,
        bidi_url,
        tabs: None,
        chrome_installed,
        chrome_running,
        remote_debugging_ready,
        error: None,
    };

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
                tab_cmd.args(["--session", &session, "--json", "tab", "list"]);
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

#[derive(Debug, Clone)]
struct NodeRuntimeProbe {
    command: PathBuf,
    version: String,
    major: u32,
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

fn probe_node_runtime() -> Option<NodeRuntimeProbe> {
    let mut candidates: Vec<PathBuf> = vec![PathBuf::from("node")];
    #[cfg(target_os = "windows")]
    {
        if let Ok(pf) = std::env::var("ProgramFiles") {
            candidates.push(PathBuf::from(&pf).join("nodejs").join("node.exe"));
        }
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            candidates.push(
                PathBuf::from(&local)
                    .join("Programs")
                    .join("nodejs")
                    .join("node.exe"),
            );
        }
        if let Ok(profile) = std::env::var("USERPROFILE") {
            candidates.push(
                PathBuf::from(&profile)
                    .join("scoop")
                    .join("shims")
                    .join("node.exe"),
            );
        }
    }

    for candidate in candidates {
        let output = process_manager::create_command(&candidate)
            .arg("-v")
            .output();
        if let Ok(out) = output {
            if out.status.success() {
                let version = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if let Some(major) = parse_node_major(&version) {
                    return Some(NodeRuntimeProbe {
                        command: candidate,
                        version,
                        major,
                    });
                }
            }
        }
    }
    None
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

    let extra_browser_env =
        crate::fingerprint_browser_runtime::resolve_slipwing_env_for_config(&ai);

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
            info!("Started managed Slipwing MCP server (Node {})", node.version);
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
    set_as_default: bool,
) -> Result<SlipwingStatusPayload, String> {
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
    let data_dir = resolve_slipwing_data_dir();
    // Let workflow.js / initialize-state.ps1 initialize the private state directory with protected ACLs.

    let mut cmd = process_manager::create_command(&node.command);
    cmd.arg(&workflow_js)
        .arg("connect")
        .env("AGENT_DESKTOP_HOME", &data_dir);
    if let Some(url) = cdp_url.map(str::trim).filter(|s| !s.is_empty()) {
        let lowered = url.to_ascii_lowercase();
        if lowered.starts_with("ws://") || lowered.starts_with("wss://") {
            // A Wisp BiDi address is validated before it ever reaches the CLI.
            validate_loopback_ws_url(url)?;
        }
        cmd.args(["--cdp", url]);
    }

    let output = run_command_with_timeout(cmd, Duration::from_secs(125)).await?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let parsed: Option<serde_json::Value> = serde_json::from_str(&stdout).ok();
    let ok = parsed
        .as_ref()
        .and_then(|v| v.get("ok").or_else(|| v.get("success")).and_then(|b| b.as_bool()))
        .unwrap_or(output.status.success());

    if !ok || !output.status.success() {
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
            .unwrap_or_else(|| "Chrome did not accept the remote debugging connection.".to_string());
        return Err(err_msg);
    }

    let reported_tabs = parsed
        .as_ref()
        .and_then(|v| v.get("data"))
        .and_then(|d| d.get("tabs"))
        .and_then(|n| n.as_u64())
        .map(|n| n as usize);

    if set_as_default {
        let _ = set_slipwing_default_browser(config_service, "chrome").await;
    }

    let mut status = get_slipwing_status(config_service, mcp_service).await?;
    status.browser_connection.connected = true;
    status.browser_connection.status = "connected".to_string();
    status.browser_connection.route_saved = true;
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
    if route_path.exists() {
        let _ = std::fs::remove_file(&route_path);
    }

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
            let _ = run_command_with_timeout(cmd, Duration::from_secs(10)).await;
        }
    }

    let current = get_slipwing_status(config_service, mcp_service).await?;
    if current.default_browser == "chrome" {
        let _ = set_slipwing_default_browser(config_service, "clean").await;
    }

    get_slipwing_status(config_service, mcp_service).await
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
        let (session, cdp_url, bidi_url) = read_saved_web_route(&dir).expect("wisp route parses");
        assert_eq!(session, SLIPWING_WEB_SESSION);
        assert!(cdp_url.is_none());
        assert_eq!(bidi_url.as_deref(), Some("ws://127.0.0.1:9333/session"));

        std::fs::write(
            &route,
            r#"{"session":"agent-desktop-web","engine":"wisp","bidi":"ws://10.0.0.1:9333/session"}"#,
        )
        .expect("write unsafe route");
        let (_, _, bidi_url) = read_saved_web_route(&dir).expect("route parses");
        assert!(bidi_url.is_none(), "a non-loopback BiDi address is never surfaced");

        let _ = std::fs::remove_file(&route);
    }
}
