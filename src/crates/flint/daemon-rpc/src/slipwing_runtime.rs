//! Managed bundled Slipwing MCP runtime for `flint-daemon`.
//!
//! Zero-Tauri equivalent of `src/apps/desktop/src/slipwing_runtime.rs`:
//! - Auto-detects the bundled Slipwing directory across Electron packaged
//!   (`<AppRoot>/resources/bin/flint-daemon.exe` -> `<AppRoot>/resources/resources/slipwing`),
//!   Tauri packaged (`<ExeDir>/resources/slipwing`), and workspace dev
//!   (`src/apps/desktop/resources/slipwing`) layouts.
//! - Reads `bundle.json` for version metadata and probes Node.js >= 22.
//! - Manages the runtime-only ephemeral stdio MCP server (`flint-slipwing`) in
//!   [`ExtensionsStore`] and shares it with [`DaemonAcpBridge`] when
//!   `ai.slipwing_share_with_acp` is enabled.
//! - Injects managed fingerprint Chromium environment variables via
//!   [`DaemonFingerprintBrowserRuntime::resolve_slipwing_env`].

use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock as StdRwLock};
use std::time::Duration;

use log::{info, warn};
use openbitfun_acp::client::AcpExtraStdioMcpServer;
use openbitfun_core::util::process_manager;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::acp_bridge::DaemonAcpBridge;
use crate::config::ConfigStore;
use crate::extensions::ExtensionsStore;
use crate::fingerprint_browser_runtime::DaemonFingerprintBrowserRuntime;
use crate::DaemonEventBus;

pub const SLIPWING_MCP_SERVER_ID: &str = "flint-slipwing";
pub const SLIPWING_MCP_SERVER_NAME: &str = "slipwing";
pub const SLIPWING_MIN_NODE_MAJOR: u32 = 22;
pub const SLIPWING_VALID_MODES: [&str; 4] = ["background", "watch", "record", "direct"];
pub const SLIPWING_VALID_BROWSERS: [&str; 3] = ["clean", "chrome", "space"];
pub const SLIPWING_WEB_SESSION: &str = "agent-desktop-web";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SlipwingBrowserConnectionStatus {
    /// `"connected"` | `"stale"` | `"disconnected"`
    pub status: String,
    pub connected: bool,
    pub route_saved: bool,
    pub session: Option<String>,
    pub cdp_url: Option<String>,
    pub tabs: Option<usize>,
    pub chrome_installed: bool,
    pub chrome_running: bool,
    pub remote_debugging_ready: bool,
    pub error: Option<String>,
}

impl Default for SlipwingBrowserConnectionStatus {
    fn default() -> Self {
        Self {
            status: "disconnected".to_string(),
            connected: false,
            route_saved: false,
            session: None,
            cdp_url: None,
            tabs: None,
            chrome_installed: false,
            chrome_running: false,
            remote_debugging_ready: false,
            error: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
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

#[derive(Debug, Clone)]
pub struct NodeRuntimeProbe {
    pub command: PathBuf,
    pub version: String,
    pub major: u32,
}

#[derive(Debug, Clone)]
struct SlipwingAiSettings {
    computer_use_enabled: bool,
    computer_use_engine: String,
    slipwing_default_mode: String,
    slipwing_default_browser: String,
    slipwing_share_with_acp: bool,
}

impl Default for SlipwingAiSettings {
    fn default() -> Self {
        Self {
            // Match `openbitfun_core::service::config::types::AIConfig::default()`.
            computer_use_enabled: true,
            computer_use_engine: if cfg!(target_os = "windows") {
                "slipwing".to_string()
            } else {
                "native".to_string()
            },
            slipwing_default_mode: "background".to_string(),
            slipwing_default_browser: "clean".to_string(),
            slipwing_share_with_acp: true,
        }
    }
}

/// Exact path Slipwing uses for its persisted Chrome route (`AGENT_DESKTOP_HOME + "-web-route.json"`).
pub fn web_route_file(data_dir: &Path) -> PathBuf {
    let mut os = data_dir.as_os_str().to_os_string();
    os.push("-web-route.json");
    PathBuf::from(os)
}

#[derive(Debug, Clone, Default)]
struct ParsedWebRoute {
    session: String,
    cdp_url: Option<String>,
}

fn read_saved_web_route(data_dir: &Path) -> Option<ParsedWebRoute> {
    let raw = std::fs::read_to_string(web_route_file(data_dir)).ok()?;
    let json: Value = serde_json::from_str(&raw).ok()?;
    let session = json
        .get("session")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(SLIPWING_WEB_SESSION)
        .to_string();
    let cdp_url = json
        .get("flags")
        .and_then(Value::as_array)
        .and_then(|flags| {
            let mut iter = flags.iter().filter_map(Value::as_str);
            while let Some(flag) = iter.next() {
                if flag == "--cdp" {
                    return iter.next().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
                }
            }
            None
        });
    Some(ParsedWebRoute { session, cdp_url })
}

fn read_slipwing_prefs_browser(data_dir: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(data_dir.join("preferences.json")).ok()?;
    let trimmed = raw.trim_start_matches('\u{feff}');
    let json: Value = serde_json::from_str(trimmed).ok()?;
    let browser = json
        .get("everywhere")
        .and_then(|v| v.get("browser"))
        .and_then(Value::as_str)
        .map(str::trim)?;
    if SLIPWING_VALID_BROWSERS.contains(&browser) {
        Some(browser.to_string())
    } else {
        None
    }
}

#[allow(dead_code)]
fn agent_browser_binary(root: &Path) -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    let candidate = root
        .join("browser")
        .join("bin")
        .join("agent-browser-win32-x64.exe");
    #[cfg(not(target_os = "windows"))]
    let candidate = root.join("browser").join("bin").join("agent-browser");

    candidate.is_file().then_some(candidate)
}

fn probe_local_chrome_environment() -> (bool, bool, bool) {
    #[cfg(all(target_os = "windows", not(test)))]
    {
        let mut install_candidates: Vec<PathBuf> = Vec::new();
        for env_key in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
            if let Ok(base) = std::env::var(env_key) {
                if !base.is_empty() {
                    install_candidates.push(
                        PathBuf::from(base)
                            .join("Google")
                            .join("Chrome")
                            .join("Application")
                            .join("chrome.exe"),
                    );
                }
            }
        }
        let chrome_installed = install_candidates.iter().any(|p| p.is_file());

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

    #[cfg(not(all(target_os = "windows", not(test))))]
    {
        (false, false, false)
    }
}

#[allow(dead_code)]
fn parse_session_list_contains(stdout: &str, target_session: &str) -> bool {
    let Ok(json) = serde_json::from_str::<Value>(stdout.trim()) else {
        return false;
    };
    let Some(sessions) = json
        .get("data")
        .and_then(|d| d.get("sessions"))
        .and_then(Value::as_array)
    else {
        return false;
    };
    sessions.iter().any(|entry| {
        entry
            .as_str()
            .or_else(|| entry.get("name").and_then(Value::as_str))
            .or_else(|| entry.get("session").and_then(Value::as_str))
            .is_some_and(|name| name == target_session)
    })
}

#[allow(dead_code)]
fn parse_tab_list_count(stdout: &str) -> Option<usize> {
    let json: Value = serde_json::from_str(stdout.trim()).ok()?;
    let ok = json
        .get("success")
        .or_else(|| json.get("ok"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !ok {
        return None;
    }
    json.get("data")
        .and_then(|d| d.get("tabs"))
        .and_then(Value::as_array)
        .map(Vec::len)
}

#[allow(dead_code)]
async fn run_command_with_timeout(
    std_cmd: std::process::Command,
    timeout: Duration,
) -> Result<std::process::Output, String> {
    let mut cmd = tokio::process::Command::from(std_cmd);
    cmd.kill_on_drop(true);
    match tokio::time::timeout(timeout, cmd.output()).await {
        Ok(Ok(out)) => Ok(out),
        Ok(Err(err)) => Err(err.to_string()),
        Err(_) => Err(format!(
            "Command timed out after {}s",
            timeout.as_secs()
        )),
    }
}

/// Resolves the bundled Slipwing root directory (`.../slipwing` containing `bin/workflow.js`).
pub fn resolve_slipwing_root() -> Option<PathBuf> {
    let env_override = std::env::var_os("FLINT_SLIPWING_ROOT")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    let exe = std::env::current_exe().ok();
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    resolve_slipwing_root_from(
        exe.as_deref(),
        Some(manifest_dir),
        env_override.as_deref(),
    )
}

/// Pure, testable path resolver for bundled Slipwing across Electron, Tauri, and dev layouts.
///
/// Search priority:
/// 1. Explicit `env_override` (`FLINT_SLIPWING_ROOT`)
/// 2. Electron packaged layout: `<exe_dir>/../resources/slipwing`
///    (when `flint-daemon.exe` lives in `<AppRoot>/resources/bin/flint-daemon.exe`
///    and `electron-builder.yml` places Slipwing at `<AppRoot>/resources/resources/slipwing`)
/// 3. `<exe_dir>/../slipwing`
/// 4. Tauri / sibling layout: `<exe_dir>/resources/slipwing` and `<exe_dir>/slipwing`
/// 5. Dev workspace fallback: `<CARGO_MANIFEST_DIR>/../../../apps/desktop/resources/slipwing`
///    and `<CARGO_MANIFEST_DIR>/resources/slipwing`
pub fn resolve_slipwing_root_from(
    current_exe: Option<&Path>,
    manifest_dir: Option<&Path>,
    env_override: Option<&Path>,
) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(dir) = env_override {
        candidates.push(dir.to_path_buf());
    }
    if let Some(exe_dir) = current_exe.and_then(Path::parent) {
        if let Some(parent) = exe_dir.parent() {
            candidates.push(parent.join("resources").join("slipwing"));
            candidates.push(parent.join("slipwing"));
        }
        candidates.push(exe_dir.join("resources").join("slipwing"));
        candidates.push(exe_dir.join("slipwing"));
    }
    if let Some(dir) = manifest_dir {
        candidates.push(
            dir.join("..")
                .join("..")
                .join("..")
                .join("apps")
                .join("desktop")
                .join("resources")
                .join("slipwing"),
        );
        candidates.push(dir.join("resources").join("slipwing"));
    }

    candidates
        .into_iter()
        .find(|dir| dir.join("bin").join("workflow.js").is_file())
}

pub fn read_bundle_version(root: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(root.join("bundle.json")).ok()?;
    let json: Value = serde_json::from_str(&raw).ok()?;
    json.get("version")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

pub fn parse_node_major(version_str: &str) -> Option<u32> {
    let trimmed = version_str.trim().trim_start_matches('v');
    trimmed.split('.').next()?.parse::<u32>().ok()
}

pub fn probe_node_runtime() -> Option<NodeRuntimeProbe> {
    #[allow(unused_mut)]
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

fn build_slipwing_mcp_entry(
    node_cmd: &Path,
    workflow_js: &Path,
    data_dir: &Path,
    extra_browser_env: &[(String, String)],
) -> Map<String, Value> {
    let mut env_obj = Map::new();
    env_obj.insert(
        "AGENT_DESKTOP_HOME".to_string(),
        Value::String(data_dir.to_string_lossy().into_owned()),
    );
    for (key, value) in extra_browser_env {
        env_obj.insert(key.clone(), Value::String(value.clone()));
    }

    let mut entry = Map::new();
    entry.insert(
        "name".to_string(),
        Value::String(SLIPWING_MCP_SERVER_NAME.to_string()),
    );
    entry.insert("type".to_string(), Value::String("stdio".to_string()));
    entry.insert(
        "command".to_string(),
        Value::String(node_cmd.to_string_lossy().into_owned()),
    );
    entry.insert(
        "args".to_string(),
        json!([workflow_js.to_string_lossy().into_owned(), "mcp"]),
    );
    entry.insert("env".to_string(), Value::Object(env_obj));
    entry.insert("inheritParentEnvironment".to_string(), Value::Bool(true));
    entry.insert("enabled".to_string(), Value::Bool(true));
    entry.insert("autoStart".to_string(), Value::Bool(true));
    entry.insert(
        "timeouts".to_string(),
        json!({
            "startupMs": 30_000,
            "catalogMs": 20_000,
        }),
    );
    entry
}

/// Host-agnostic manager for the bundled Slipwing MCP runtime.
pub struct DaemonSlipwingRuntime {
    data_dir: PathBuf,
    config_store: Arc<ConfigStore>,
    fp_runtime: Arc<DaemonFingerprintBrowserRuntime>,
    extensions_store: StdRwLock<Option<Arc<ExtensionsStore>>>,
    acp_bridge: StdRwLock<Option<Arc<DaemonAcpBridge>>>,
    root_override: Option<Option<PathBuf>>,
}

impl DaemonSlipwingRuntime {
    pub fn new(
        data_dir: PathBuf,
        config_store: Arc<ConfigStore>,
        fp_runtime: Arc<DaemonFingerprintBrowserRuntime>,
    ) -> Self {
        Self {
            data_dir,
            config_store,
            fp_runtime,
            extensions_store: StdRwLock::new(None),
            acp_bridge: StdRwLock::new(None),
            root_override: None,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_root_override(mut self, root: Option<PathBuf>) -> Self {
        self.root_override = Some(root);
        self
    }

    pub fn attach_runtime_handles(
        &self,
        extensions_store: Arc<ExtensionsStore>,
        acp_bridge: Arc<DaemonAcpBridge>,
    ) {
        if let Ok(mut guard) = self.extensions_store.write() {
            *guard = Some(extensions_store);
        }
        if let Ok(mut guard) = self.acp_bridge.write() {
            *guard = Some(acp_bridge);
        }
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    fn extensions_store(&self) -> Option<Arc<ExtensionsStore>> {
        self.extensions_store
            .read()
            .ok()
            .and_then(|guard| guard.clone())
    }

    fn acp_bridge(&self) -> Option<Arc<DaemonAcpBridge>> {
        self.acp_bridge.read().ok().and_then(|guard| guard.clone())
    }

    fn resolve_root(&self) -> Option<PathBuf> {
        if let Some(override_root) = &self.root_override {
            return override_root.clone();
        }
        resolve_slipwing_root()
    }

    async fn load_ai_settings(&self) -> SlipwingAiSettings {
        let mut settings = SlipwingAiSettings::default();
        let Ok(ai_cfg) = self.config_store.get_path(Some("ai")).await else {
            return settings;
        };
        if let Some(v) = ai_cfg
            .get("computer_use_enabled")
            .or_else(|| ai_cfg.get("computerUseEnabled"))
            .and_then(Value::as_bool)
        {
            settings.computer_use_enabled = v;
        }
        if let Some(v) = ai_cfg
            .get("computer_use_engine")
            .or_else(|| ai_cfg.get("computerUseEngine"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            settings.computer_use_engine = v.to_string();
        }
        if let Some(v) = ai_cfg
            .get("slipwing_default_mode")
            .or_else(|| ai_cfg.get("slipwingDefaultMode"))
            .and_then(Value::as_str)
            .filter(|m| SLIPWING_VALID_MODES.contains(m))
        {
            settings.slipwing_default_mode = v.to_string();
        }
        if let Some(v) = ai_cfg
            .get("slipwing_default_browser")
            .or_else(|| ai_cfg.get("slipwingDefaultBrowser"))
            .and_then(Value::as_str)
            .filter(|b| SLIPWING_VALID_BROWSERS.contains(b))
        {
            settings.slipwing_default_browser = v.to_string();
        }
        if let Some(v) = ai_cfg
            .get("slipwing_share_with_acp")
            .or_else(|| ai_cfg.get("slipwingShareWithAcp"))
            .and_then(Value::as_bool)
        {
            settings.slipwing_share_with_acp = v;
        }
        settings
    }

    async fn probe_browser_connection(
        &self,
        root: Option<&Path>,
    ) -> SlipwingBrowserConnectionStatus {
        let data_dir = self.data_dir.clone();
        let saved_route = tokio::task::spawn_blocking(move || read_saved_web_route(&data_dir))
            .await
            .ok()
            .flatten();

        let (chrome_installed, chrome_running, remote_debugging_ready) =
            tokio::task::spawn_blocking(probe_local_chrome_environment)
                .await
                .unwrap_or((false, false, false));

        let Some(route) = saved_route else {
            return SlipwingBrowserConnectionStatus {
                status: "disconnected".to_string(),
                connected: false,
                route_saved: false,
                session: None,
                cdp_url: None,
                tabs: None,
                chrome_installed,
                chrome_running,
                remote_debugging_ready,
                error: None,
            };
        };

        #[allow(unused_mut)]
        let mut status = SlipwingBrowserConnectionStatus {
            status: "stale".to_string(),
            connected: false,
            route_saved: true,
            session: Some(route.session.clone()),
            cdp_url: route.cdp_url.clone(),
            tabs: None,
            chrome_installed,
            chrome_running,
            remote_debugging_ready,
            error: None,
        };

        #[cfg(all(target_os = "windows", not(test)))]
        if let Some(ab) = root.and_then(agent_browser_binary) {
            let mut list_cmd = process_manager::create_command(&ab);
            list_cmd.args(["--json", "session", "list"]);
            if let Ok(out) = run_command_with_timeout(list_cmd, Duration::from_secs(3)).await {
                let stdout = String::from_utf8_lossy(&out.stdout);
                if parse_session_list_contains(&stdout, &route.session) {
                    let mut tab_cmd = process_manager::create_command(&ab);
                    tab_cmd.args(["--session", &route.session, "--json", "tab", "list"]);
                    if let Ok(tab_out) =
                        run_command_with_timeout(tab_cmd, Duration::from_secs(3)).await
                    {
                        let tab_stdout = String::from_utf8_lossy(&tab_out.stdout);
                        if let Some(count) = parse_tab_list_count(&tab_stdout) {
                            status.connected = true;
                            status.status = "connected".to_string();
                            status.tabs = Some(count);
                        }
                    }
                }
            }
        }
        #[cfg(not(all(target_os = "windows", not(test))))]
        let _ = root;

        status
    }

    pub async fn is_computer_use_enabled(&self) -> bool {
        self.load_ai_settings().await.computer_use_enabled
    }

    pub async fn get_status(&self) -> SlipwingStatusPayload {
        let ai = self.load_ai_settings().await;
        let supported = cfg!(target_os = "windows");
        let root = self.resolve_root();
        let bundled = root.is_some();
        let bundle_version = root.as_deref().and_then(read_bundle_version);
        let data_dir = self.data_dir.to_string_lossy().to_string();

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

        let (running, status, tool_count, error) = if let Some(ext) = self.extensions_store() {
            match ext
                .get_mcp_server_runtime_snapshot(SLIPWING_MCP_SERVER_ID)
                .await
            {
                Some((ref s, _, tool_count, true)) if s == "Connected" || s == "Healthy" => {
                    (true, "running".to_string(), tool_count, None)
                }
                Some((ref s, _, _, _)) if s == "Starting" => {
                    (false, "starting".to_string(), 0, None)
                }
                Some((ref s, msg, _, _)) if s == "Failed" || s == "Reconnecting" => {
                    (false, "error".to_string(), 0, msg)
                }
                _ => (false, "stopped".to_string(), 0, None),
            }
        } else {
            (false, "stopped".to_string(), 0, None)
        };

        let default_mode = if SLIPWING_VALID_MODES.contains(&ai.slipwing_default_mode.as_str()) {
            ai.slipwing_default_mode
        } else {
            "background".to_string()
        };

        let prefs_browser = {
            let dir = self.data_dir.clone();
            tokio::task::spawn_blocking(move || read_slipwing_prefs_browser(&dir))
                .await
                .ok()
                .flatten()
        };
        let default_browser = prefs_browser
            .filter(|b| SLIPWING_VALID_BROWSERS.contains(&b.as_str()))
            .unwrap_or_else(|| {
                if SLIPWING_VALID_BROWSERS.contains(&ai.slipwing_default_browser.as_str()) {
                    ai.slipwing_default_browser
                } else {
                    "clean".to_string()
                }
            });

        let browser_connection = self.probe_browser_connection(root.as_deref()).await;

        SlipwingStatusPayload {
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
        }
    }

    pub async fn sync_runtime(
        &self,
        restart: bool,
        events: &DaemonEventBus,
    ) -> Result<SlipwingStatusPayload, String> {
        let ai = self.load_ai_settings().await;
        let supported = cfg!(target_os = "windows");
        let want_active = supported
            && ai.computer_use_enabled
            && ai.computer_use_engine.eq_ignore_ascii_case("slipwing");

        let ext = self.extensions_store();
        let acp = self.acp_bridge();

        if !want_active {
            if let Some(ext_store) = ext.as_ref() {
                ext_store
                    .remove_ephemeral_mcp_server(SLIPWING_MCP_SERVER_ID, events)
                    .await;
            }
            if let Some(acp_bridge) = acp.as_ref() {
                acp_bridge.set_extra_stdio_mcp_servers(Vec::new()).await;
            }
            return Ok(self.get_status().await);
        }

        let Some(root) = self.resolve_root() else {
            if let Some(acp_bridge) = acp.as_ref() {
                acp_bridge.set_extra_stdio_mcp_servers(Vec::new()).await;
            }
            return Ok(self.get_status().await);
        };

        let workflow_js = root.join("bin").join("workflow.js");
        let data_dir = self.data_dir.clone();
        let _ = std::fs::create_dir_all(&data_dir);

        let Some(node) = tokio::task::spawn_blocking(probe_node_runtime)
            .await
            .ok()
            .flatten()
        else {
            if let Some(acp_bridge) = acp.as_ref() {
                acp_bridge.set_extra_stdio_mcp_servers(Vec::new()).await;
            }
            return Ok(self.get_status().await);
        };

        if node.major < SLIPWING_MIN_NODE_MAJOR {
            if let Some(acp_bridge) = acp.as_ref() {
                acp_bridge.set_extra_stdio_mcp_servers(Vec::new()).await;
            }
            return Ok(self.get_status().await);
        }

        let extra_browser_env = self.fp_runtime.resolve_slipwing_env().await;

        // Sync ACP extra MCP servers first so new ACP sessions see Slipwing immediately.
        if let Some(acp_bridge) = acp.as_ref() {
            if ai.slipwing_share_with_acp {
                let mut acp_env = vec![(
                    "AGENT_DESKTOP_HOME".to_string(),
                    data_dir.to_string_lossy().to_string(),
                )];
                acp_env.extend(extra_browser_env.iter().cloned());
                acp_bridge
                    .set_extra_stdio_mcp_servers(vec![AcpExtraStdioMcpServer {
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
                acp_bridge.set_extra_stdio_mcp_servers(Vec::new()).await;
            }
        }

        if let Some(ext_store) = ext.as_ref() {
            let existing = ext_store
                .get_mcp_server_runtime_snapshot(SLIPWING_MCP_SERVER_ID)
                .await;
            let already_healthy = existing.as_ref().is_some_and(|(s, _, _, alive)| {
                *alive && (s == "Connected" || s == "Healthy")
            });

            if restart || (!already_healthy && existing.is_some()) {
                ext_store
                    .remove_ephemeral_mcp_server(SLIPWING_MCP_SERVER_ID, events)
                    .await;
            }

            if restart || !already_healthy {
                let entry = build_slipwing_mcp_entry(
                    &node.command,
                    &workflow_js,
                    &data_dir,
                    &extra_browser_env,
                );
                if let Err(err) = ext_store
                    .add_ephemeral_mcp_server(SLIPWING_MCP_SERVER_ID, entry, events)
                    .await
                {
                    warn!("Failed to start managed Slipwing MCP server: {}", err);
                    let mut status = self.get_status().await;
                    status.error = Some(err);
                    return Ok(status);
                }
                info!("Started managed Slipwing MCP server (Node {})", node.version);
            }
        }

        Ok(self.get_status().await)
    }

    pub async fn set_default_mode(
        &self,
        mode: &str,
        events: &DaemonEventBus,
    ) -> Result<SlipwingStatusPayload, String> {
        if !SLIPWING_VALID_MODES.contains(&mode) {
            return Err(format!("Unsupported Slipwing mode: {mode}"));
        }

        self.config_store
            .set_path(
                "ai.slipwing_default_mode",
                Value::String(mode.to_string()),
                events,
            )
            .await?;

        #[cfg(not(test))]
        if let (Some(root), Some(node)) = (
            self.resolve_root(),
            tokio::task::spawn_blocking(probe_node_runtime)
                .await
                .ok()
                .flatten(),
        ) {
            if node.major >= SLIPWING_MIN_NODE_MAJOR {
                let workflow_js = root.join("bin").join("workflow.js");
                let data_dir = self.data_dir.clone();
                let _ = std::fs::create_dir_all(&data_dir);
                let mode_arg = format!("mode={mode}");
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

        Ok(self.get_status().await)
    }

    pub async fn set_default_browser(
        &self,
        browser: &str,
        events: &DaemonEventBus,
    ) -> Result<SlipwingStatusPayload, String> {
        if !SLIPWING_VALID_BROWSERS.contains(&browser) {
            return Err(format!("Unsupported Slipwing browser target: {browser}"));
        }

        self.config_store
            .set_path(
                "ai.slipwing_default_browser",
                Value::String(browser.to_string()),
                events,
            )
            .await?;

        #[cfg(not(test))]
        if let (Some(root), Some(node)) = (
            self.resolve_root(),
            tokio::task::spawn_blocking(probe_node_runtime)
                .await
                .ok()
                .flatten(),
        ) {
            if node.major >= SLIPWING_MIN_NODE_MAJOR {
                let workflow_js = root.join("bin").join("workflow.js");
                let data_dir = self.data_dir.clone();
                let _ = std::fs::create_dir_all(&data_dir);
                let browser_arg = format!("browser={browser}");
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

        #[cfg(test)]
        {
            let _ = std::fs::create_dir_all(&self.data_dir);
            let prefs_path = self.data_dir.join("preferences.json");
            let mut prefs: Value = std::fs::read_to_string(&prefs_path)
                .ok()
                .and_then(|raw| serde_json::from_str(&raw).ok())
                .unwrap_or_else(|| json!({ "everywhere": {}, "projects": {}, "routines": {} }));
            if let Some(everywhere) = prefs.get_mut("everywhere").and_then(Value::as_object_mut) {
                everywhere.insert("browser".to_string(), Value::String(browser.to_string()));
            }
            let _ = std::fs::write(
                &prefs_path,
                serde_json::to_string_pretty(&prefs).unwrap_or_default(),
            );
        }

        Ok(self.get_status().await)
    }

    pub async fn connect_browser(
        &self,
        cdp_url: Option<&str>,
        set_as_default: bool,
        events: &DaemonEventBus,
    ) -> Result<SlipwingStatusPayload, String> {
        let trimmed_cdp = cdp_url.map(str::trim).filter(|s| !s.is_empty());

        #[cfg(test)]
        {
            let route_path = web_route_file(&self.data_dir);
            if let Some(parent) = route_path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let flags = match trimmed_cdp {
                Some(url) => json!(["--cdp", url, "--pin-tab"]),
                None => json!(["--auto-connect"]),
            };
            let route_json = json!({
                "session": SLIPWING_WEB_SESSION,
                "flags": flags,
            });
            std::fs::write(&route_path, route_json.to_string())
                .map_err(|e| format!("Failed to write Slipwing web route: {e}"))?;
            if set_as_default {
                let _ = self.set_default_browser("chrome", events).await;
            }
            let mut status = self.get_status().await;
            status.browser_connection.connected = true;
            status.browser_connection.status = "connected".to_string();
            status.browser_connection.route_saved = true;
            status.browser_connection.tabs = Some(1);
            return Ok(status);
        }

        #[cfg(not(test))]
        {
            let Some(root) = self.resolve_root() else {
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
                return Err(format!(
                    "Node.js 22 or later is required (found {}).",
                    node.version
                ));
            }

            let workflow_js = root.join("bin").join("workflow.js");
            let data_dir = self.data_dir.clone();
            let _ = std::fs::create_dir_all(&data_dir);

            let mut cmd = process_manager::create_command(&node.command);
            cmd.arg(&workflow_js)
                .arg("connect")
                .env("AGENT_DESKTOP_HOME", &data_dir);
            if let Some(url) = trimmed_cdp {
                cmd.args(["--cdp", url]);
            }

            let output = run_command_with_timeout(cmd, Duration::from_secs(125)).await?;
            let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();

            let parsed: Option<Value> = serde_json::from_str(&stdout).ok();
            let ok = parsed
                .as_ref()
                .and_then(|v| v.get("ok").or_else(|| v.get("success")).and_then(Value::as_bool))
                .unwrap_or(output.status.success());

            if !ok || !output.status.success() {
                let err_msg = parsed
                    .as_ref()
                    .and_then(|v| {
                        v.get("error")
                            .and_then(|e| e.get("message").and_then(Value::as_str).or_else(|| e.as_str()))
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
                .and_then(Value::as_u64)
                .map(|n| n as usize);

            if set_as_default {
                if let Err(err) = self.set_default_browser("chrome", events).await {
                    warn!("Failed to set Slipwing default browser to chrome after connect: {}", err);
                }
            }

            let mut status = self.get_status().await;
            status.browser_connection.connected = true;
            status.browser_connection.status = "connected".to_string();
            status.browser_connection.route_saved = true;
            if status.browser_connection.tabs.is_none() {
                status.browser_connection.tabs = reported_tabs;
            }
            status.browser_connection.error = None;
            Ok(status)
        }
    }

    pub async fn disconnect_browser(
        &self,
        events: &DaemonEventBus,
    ) -> Result<SlipwingStatusPayload, String> {
        let route_path = web_route_file(&self.data_dir);
        if route_path.exists() {
            let _ = std::fs::remove_file(&route_path);
        }

        #[cfg(not(test))]
        if let (Some(root), Some(node)) = (
            self.resolve_root(),
            tokio::task::spawn_blocking(probe_node_runtime)
                .await
                .ok()
                .flatten(),
        ) {
            if node.major >= SLIPWING_MIN_NODE_MAJOR {
                let workflow_js = root.join("bin").join("workflow.js");
                let data_dir = self.data_dir.clone();
                let mut cmd = process_manager::create_command(&node.command);
                cmd.arg(&workflow_js)
                    .arg("disconnect")
                    .env("AGENT_DESKTOP_HOME", &data_dir);
                let _ = run_command_with_timeout(cmd, Duration::from_secs(10)).await;
            }
        }

        let current_browser = self.get_status().await.default_browser;
        if current_browser == "chrome" {
            if let Err(err) = self.set_default_browser("clean", events).await {
                warn!("Failed to reset Slipwing default browser after disconnect: {}", err);
            }
        }

        Ok(self.get_status().await)
    }

    pub fn open_data_dir(&self) -> Result<String, String> {
        std::fs::create_dir_all(&self.data_dir)
            .map_err(|err| format!("Failed to create Slipwing data dir: {err}"))?;
        let path_str = self.data_dir.to_string_lossy().to_string();

        #[cfg(all(target_os = "windows", not(test)))]
        {
            process_manager::create_command("explorer")
                .arg(&self.data_dir)
                .spawn()
                .map_err(|e| e.to_string())?;
        }

        Ok(path_str)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::FlintStorageRoots;
    use std::fs;
    use uuid::Uuid;

    fn fresh_temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "flint-slipwing-test-{label}-{}",
            Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn resolves_electron_packaged_slipwing_root_and_parses_bundle_json() {
        let app_root = fresh_temp_dir("electron-layout");
        let fake_exe = app_root
            .join("resources")
            .join("bin")
            .join("flint-daemon.exe");
        fs::create_dir_all(fake_exe.parent().unwrap()).unwrap();
        fs::write(&fake_exe, b"stub").unwrap();

        let slipwing_dir = app_root
            .join("resources")
            .join("resources")
            .join("slipwing");
        fs::create_dir_all(slipwing_dir.join("bin")).unwrap();
        fs::write(slipwing_dir.join("bin").join("workflow.js"), b"// stub").unwrap();
        fs::write(
            slipwing_dir.join("bundle.json"),
            r#"{"name":"Slipwing","version":"0.4.0","platform":"windows"}"#,
        )
        .unwrap();

        let resolved = resolve_slipwing_root_from(Some(&fake_exe), None, None)
            .expect("should resolve ../resources/slipwing from resources/bin/flint-daemon.exe");
        assert_eq!(resolved, slipwing_dir);
        assert_eq!(read_bundle_version(&resolved).as_deref(), Some("0.4.0"));

        let _ = fs::remove_dir_all(&app_root);
    }

    #[test]
    fn resolves_tauri_and_dev_workspace_slipwing_layouts() {
        // 1. Tauri layout: <ExeDir>/resources/slipwing
        let tauri_root = fresh_temp_dir("tauri-layout");
        let tauri_exe = tauri_root.join("flint-desktop.exe");
        fs::write(&tauri_exe, b"stub").unwrap();
        let tauri_slipwing = tauri_root.join("resources").join("slipwing");
        fs::create_dir_all(tauri_slipwing.join("bin")).unwrap();
        fs::write(tauri_slipwing.join("bin").join("workflow.js"), b"// stub").unwrap();

        let resolved_tauri = resolve_slipwing_root_from(Some(&tauri_exe), None, None)
            .expect("should resolve Tauri resources/slipwing");
        assert_eq!(resolved_tauri, tauri_slipwing);

        // 2. Dev workspace layout via CARGO_MANIFEST_DIR
        let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        let resolved_dev = resolve_slipwing_root_from(None, Some(manifest_dir), None)
            .expect("should resolve repo src/apps/desktop/resources/slipwing");
        assert!(resolved_dev.join("bin").join("workflow.js").is_file());
        assert_eq!(
            read_bundle_version(&resolved_dev).as_deref(),
            Some("0.4.0")
        );

        let _ = fs::remove_dir_all(&tauri_root);
    }

    #[tokio::test]
    async fn status_reads_bundle_version_and_respects_ai_config_defaults() {
        let dir = fresh_temp_dir("status-defaults");
        let roots = FlintStorageRoots::from_test_root(dir.clone());
        let config_store = Arc::new(ConfigStore::new(dir.join("config").join("app.json")));
        let fp_runtime = Arc::new(DaemonFingerprintBrowserRuntime::new(
            roots.user_data_dir.clone(),
            Arc::clone(&config_store),
        ));

        let slipwing_dir = dir.join("bundled-slipwing");
        fs::create_dir_all(slipwing_dir.join("bin")).unwrap();
        fs::write(slipwing_dir.join("bin").join("workflow.js"), b"// stub").unwrap();
        fs::write(
            slipwing_dir.join("bundle.json"),
            r#"{"name":"Slipwing","version":"0.4.0"}"#,
        )
        .unwrap();

        let runtime = DaemonSlipwingRuntime::new(
            roots.user_data_dir.join("slipwing"),
            Arc::clone(&config_store),
            fp_runtime,
        )
        .with_root_override(Some(slipwing_dir));

        // Defaults match AIConfig::default()
        assert!(runtime.is_computer_use_enabled().await);
        let status = runtime.get_status().await;
        assert!(status.bundled);
        assert_eq!(status.bundle_version.as_deref(), Some("0.4.0"));
        assert_eq!(status.default_mode, "background");
        assert!(status.share_with_acp);
        assert!(!status.running);
        assert_eq!(status.status, "stopped");

        // Changing mode persists into app.json under ai.slipwing_default_mode
        let events = DaemonEventBus::new(16);
        let updated = runtime
            .set_default_mode("record", &events)
            .await
            .expect("set_default_mode should succeed");
        assert_eq!(updated.default_mode, "record");
        assert_eq!(
            config_store
                .get_path(Some("ai.slipwing_default_mode"))
                .await
                .unwrap(),
            Value::String("record".to_string())
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn browser_connection_lifecycle_and_default_browser_prefs_work() {
        let dir = fresh_temp_dir("browser-connect");
        let roots = FlintStorageRoots::from_test_root(dir.clone());
        let config_store = Arc::new(ConfigStore::new(dir.join("config").join("app.json")));
        let fp_runtime = Arc::new(DaemonFingerprintBrowserRuntime::new(
            roots.user_data_dir.clone(),
            Arc::clone(&config_store),
        ));

        let slipwing_dir = dir.join("bundled-slipwing");
        fs::create_dir_all(slipwing_dir.join("bin")).unwrap();
        fs::write(slipwing_dir.join("bin").join("workflow.js"), b"// stub").unwrap();

        let data_dir = roots.user_data_dir.join("slipwing");
        let runtime = DaemonSlipwingRuntime::new(
            data_dir.clone(),
            Arc::clone(&config_store),
            fp_runtime,
        )
        .with_root_override(Some(slipwing_dir));

        let events = DaemonEventBus::new(16);

        // Initial state: disconnected, default browser clean
        let initial = runtime.get_status().await;
        assert_eq!(initial.default_browser, "clean");
        assert_eq!(initial.browser_connection.status, "disconnected");
        assert!(!initial.browser_connection.connected);
        assert!(!initial.browser_connection.route_saved);

        // Connect with set_as_default = true writes route file and updates default_browser
        let connected = runtime
            .connect_browser(None, true, &events)
            .await
            .expect("connect_browser should succeed");
        assert!(connected.browser_connection.connected);
        assert_eq!(connected.browser_connection.status, "connected");
        assert!(connected.browser_connection.route_saved);
        assert_eq!(connected.default_browser, "chrome");
        assert!(web_route_file(&data_dir).is_file());

        // Switching default browser to space persists both config and preferences.json
        let space_status = runtime
            .set_default_browser("space", &events)
            .await
            .expect("set_default_browser should succeed");
        assert_eq!(space_status.default_browser, "space");
        assert_eq!(
            config_store
                .get_path(Some("ai.slipwing_default_browser"))
                .await
                .unwrap(),
            Value::String("space".to_string())
        );

        // Switch back to chrome then disconnect: should clear route and reset chrome -> clean
        let _ = runtime
            .set_default_browser("chrome", &events)
            .await
            .expect("set_default_browser chrome should succeed");
        let disconnected = runtime
            .disconnect_browser(&events)
            .await
            .expect("disconnect_browser should succeed");
        assert!(!disconnected.browser_connection.connected);
        assert!(!disconnected.browser_connection.route_saved);
        assert_eq!(disconnected.browser_connection.status, "disconnected");
        assert_eq!(disconnected.default_browser, "clean");
        assert!(!web_route_file(&data_dir).exists());

        // Parsers handle both object and string session entries
        assert!(parse_session_list_contains(
            r#"{"success":true,"data":{"sessions":[{"name":"agent-desktop-web"}]}}"#,
            SLIPWING_WEB_SESSION
        ));
        assert!(parse_session_list_contains(
            r#"{"success":true,"data":{"sessions":["agent-desktop-web"]}}"#,
            SLIPWING_WEB_SESSION
        ));
        assert!(!parse_session_list_contains(
            r#"{"success":true,"data":{"sessions":[]}}"#,
            SLIPWING_WEB_SESSION
        ));
        assert_eq!(
            parse_tab_list_count(r#"{"success":true,"data":{"tabs":[{"id":"1"},{"id":"2"}]}}"#),
            Some(2)
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
