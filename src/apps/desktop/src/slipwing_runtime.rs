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
use std::path::PathBuf;
use std::sync::Arc;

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
    pub share_with_acp: bool,
    pub data_dir: String,
    pub error: Option<String>,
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
    let _ = std::fs::create_dir_all(&data_dir);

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
        share_with_acp: ai.slipwing_share_with_acp,
        data_dir,
        error,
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
            let _ = std::fs::create_dir_all(&data_dir);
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
