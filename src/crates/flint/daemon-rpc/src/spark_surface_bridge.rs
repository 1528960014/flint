//! Zero-Tauri Spark WebView Agent Surface bridge for `flint-daemon`.
//!
//! Aligns 1-to-1 with `src/apps/desktop/src/spark_web_host.rs`:
//! - Maintains the `SURFACE_READY` readiness gate and `PENDING_RESPONSES`
//!   request/response correlation state machine.
//! - Emits `agentic://spark-web-request` over [`DaemonEventBus`] when the Agent's
//!   `MiniAppWebHost` (`open` / `execute`) or [`crate::spark_runtime_bridge::DaemonSparkRuntimeBridge`]
//!   dispatches a surface command to the Web UI.
//! - Resolves or fails awaiting callers when the Web UI invokes
//!   `flint_spark_surface_mark_ready` and `flint_spark_surface_report_result`.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock, RwLock as StdRwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use flint_spark_runtime::web_surface::{
    set_spark_agent_tool_host, validate_bridge_payload_size, SparkAgentToolFuture,
    SparkAgentToolHost, SparkWebAppSummary, SparkWebErrorCode, SparkWebSurfaceInfo,
    SPARK_WEB_BRIDGE_TIMEOUT_MS, SPARK_WEB_MAX_APPS, SPARK_WEB_MAX_DESCRIPTION_CHARS,
};
use openbitfun_core::service::host_bridges::miniapp_surface::{
    set_miniapp_web_host, MiniAppWebCommand, MiniAppWebHost, MiniAppWebOpenRequest,
};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::oneshot;

use crate::DaemonEventBus;

pub const SPARK_WEB_REQUEST_EVENT: &str = "agentic://spark-web-request";

pub const OPEN_TIMEOUT: Duration = Duration::from_secs(90);
pub const EXECUTE_TIMEOUT: Duration = Duration::from_secs(30);
pub const BRIDGE_TIMEOUT: Duration =
    EXECUTE_TIMEOUT.saturating_add(Duration::from_millis(SPARK_WEB_BRIDGE_TIMEOUT_MS + 10_000));

type PendingResponse = oneshot::Sender<Result<Value, String>>;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SparkSurfaceReadyRequest {
    pub ready: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SparkSurfaceResultReport {
    #[serde(alias = "request_id")]
    pub request_id: String,
    pub success: bool,
    #[serde(default)]
    pub result: Option<Value>,
    #[serde(default)]
    pub error: Option<String>,
}

/// Self-contained Spark surface request/response coordinator.
///
/// The daemon uses one process-wide singleton via [`global`], while unit tests
/// can also construct isolated instances via [`SparkSurfaceBridgeState::new`].
pub struct SparkSurfaceBridgeState {
    next_request_id: AtomicU64,
    surface_ready: AtomicBool,
    pending_responses: StdMutex<HashMap<String, PendingResponse>>,
    events: StdRwLock<Option<DaemonEventBus>>,
    sparks_dir: StdRwLock<Option<PathBuf>>,
}

impl Default for SparkSurfaceBridgeState {
    fn default() -> Self {
        Self::new()
    }
}

impl SparkSurfaceBridgeState {
    pub fn new() -> Self {
        Self {
            next_request_id: AtomicU64::new(1),
            surface_ready: AtomicBool::new(false),
            pending_responses: StdMutex::new(HashMap::new()),
            events: StdRwLock::new(None),
            sparks_dir: StdRwLock::new(None),
        }
    }

    pub fn attach_event_bus(&self, events: DaemonEventBus) {
        let mut guard = self.events.write().unwrap_or_else(|p| p.into_inner());
        *guard = Some(events);
    }

    pub fn set_sparks_dir(&self, sparks_dir: PathBuf) {
        let mut guard = self.sparks_dir.write().unwrap_or_else(|p| p.into_inner());
        *guard = Some(sparks_dir);
    }

    pub fn is_ready(&self) -> bool {
        self.surface_ready.load(Ordering::Acquire)
    }

    pub fn pending_count(&self) -> usize {
        self.pending_responses
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .len()
    }

    fn fail_pending(&self, message: &str) -> usize {
        let pending = {
            let mut guard = self
                .pending_responses
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            std::mem::take(&mut *guard)
        };
        let count = pending.len();
        for (_, sender) in pending {
            let _ = sender.send(Err(message.to_string()));
        }
        count
    }

    /// Updates the `SURFACE_READY` gate. Transitioning to `false` fails every
    /// in-flight request with `SURFACE_UNAVAILABLE` so callers never hang.
    pub fn mark_ready(&self, ready: bool) -> usize {
        self.surface_ready.store(ready, Ordering::Release);
        if !ready {
            self.fail_pending(&format!(
                "{}: the Web UI Spark surface detached",
                SparkWebErrorCode::SurfaceUnavailable.as_str()
            ))
        } else {
            0
        }
    }

    /// Delivers the Web UI's response for `request_id` to its awaiting caller.
    /// Unknown or already-expired IDs are ignored gracefully (matching Tauri).
    pub fn report_result(
        &self,
        request_id: &str,
        success: bool,
        result: Option<Value>,
        error: Option<String>,
    ) -> bool {
        let trimmed = request_id.trim();
        if trimmed.is_empty() {
            return false;
        }
        let sender = self
            .pending_responses
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(trimmed);
        if let Some(sender) = sender {
            let outcome = if success {
                Ok(result.unwrap_or(Value::Null))
            } else {
                Err(error.unwrap_or_else(|| "Spark surface action failed".to_string()))
            };
            let _ = sender.send(outcome);
            true
        } else {
            false
        }
    }

    /// Sends one correlated `agentic://spark-web-request` event to the Web UI
    /// and awaits its reply up to `timeout`.
    pub async fn dispatch_request(
        &self,
        action: &str,
        payload: Value,
        timeout: Duration,
        purpose: &str,
    ) -> Result<Value, String> {
        if !self.surface_ready.load(Ordering::Acquire) {
            return Err(format!(
                "{}: the Web UI Spark surface listener is not attached",
                SparkWebErrorCode::SurfaceUnavailable.as_str()
            ));
        }

        let mut payload = match payload {
            Value::Object(map) => map,
            _ => {
                return Err(format!(
                    "{}: Spark surface request payload was not an object",
                    SparkWebErrorCode::InvalidParams.as_str()
                ));
            }
        };

        let events = self
            .events
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
            .ok_or_else(|| {
                format!(
                    "{}: Spark surface event bus is not initialized",
                    SparkWebErrorCode::HostError.as_str()
                )
            })?;

        let request_id = format!(
            "spark-web-{}-{}",
            std::process::id(),
            self.next_request_id.fetch_add(1, Ordering::Relaxed)
        );
        let expires_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|elapsed| elapsed.as_millis() as u64)
            .unwrap_or(u64::MAX)
            .saturating_add(timeout.as_millis() as u64);

        let (sender, receiver) = oneshot::channel();
        self.pending_responses
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(request_id.clone(), sender);

        payload.insert("requestId".to_string(), Value::String(request_id.clone()));
        payload.insert("action".to_string(), Value::String(action.to_string()));
        payload.insert("expiresAt".to_string(), json!(expires_at));

        events.emit(SPARK_WEB_REQUEST_EVENT, Value::Object(payload));

        match tokio::time::timeout(timeout, receiver).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(format!(
                "{}: Spark surface response channel closed",
                SparkWebErrorCode::HostError.as_str()
            )),
            Err(_) => {
                self.pending_responses
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .remove(&request_id);
                Err(format!(
                    "{}: the Web UI Spark surface did not {purpose} in time",
                    SparkWebErrorCode::Timeout.as_str()
                ))
            }
        }
    }

    pub async fn list_apps(&self) -> Result<Vec<SparkWebAppSummary>, String> {
        let sparks_dir = self
            .sparks_dir
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
            .ok_or_else(|| {
                format!(
                    "{}: Spark storage directory is not initialized",
                    SparkWebErrorCode::HostError.as_str()
                )
            })?;
        tokio::task::spawn_blocking(move || scan_installed_sparks(&sparks_dir))
            .await
            .map_err(|err| {
                format!(
                    "{}: failed to list Sparks: {err}",
                    SparkWebErrorCode::HostError.as_str()
                )
            })?
    }

    pub async fn open_app(
        &self,
        request: MiniAppWebOpenRequest,
    ) -> Result<SparkWebSurfaceInfo, String> {
        let sparks_dir = self
            .sparks_dir
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
            .ok_or_else(|| {
                format!(
                    "{}: Spark storage directory is not initialized",
                    SparkWebErrorCode::HostError.as_str()
                )
            })?;
        let app_id = request.app_id.clone();
        let meta = tokio::task::spawn_blocking(move || load_installed_spark(&sparks_dir, &app_id))
            .await
            .map_err(|err| {
                format!(
                    "{}: failed to inspect Spark '{}': {err}",
                    SparkWebErrorCode::HostError.as_str(),
                    request.app_id
                )
            })?
            .ok_or_else(|| {
                format!(
                    "{}: Spark '{}' is not installed",
                    SparkWebErrorCode::UnknownApp.as_str(),
                    request.app_id
                )
            })?;

        let value = self
            .dispatch_request(
                "open",
                json!({
                    "appId": meta.app_id,
                    "name": meta.name,
                    "strictRuntime": meta.strict_runtime,
                }),
                OPEN_TIMEOUT,
                "open the Spark surface",
            )
            .await?;

        serde_json::from_value(value).map_err(|error| {
            format!(
                "{}: invalid Spark surface descriptor: {error}",
                SparkWebErrorCode::HostError.as_str()
            )
        })
    }

    pub async fn execute_command(&self, command: MiniAppWebCommand) -> Result<Value, String> {
        let timeout = if matches!(command.method.as_str(), "bridge_observe" | "bridge_act") {
            BRIDGE_TIMEOUT
        } else {
            EXECUTE_TIMEOUT
        };
        self.dispatch_request(
            "execute",
            json!({ "command": command }),
            timeout,
            "answer the Spark surface action",
        )
        .await
    }

    /// Discover Spark 3.0 `agent_tools` from the live Web UI registry when attached,
    /// falling back to disk-declared `spark_surfaces.agent_tools` when the surface is detached.
    pub async fn list_agent_tools(&self, app_id: Option<&str>) -> Result<Value, String> {
        let filter_id = app_id
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);

        if self.is_ready() {
            let mut payload = serde_json::Map::new();
            if let Some(ref id) = filter_id {
                payload.insert("appId".to_string(), Value::String(id.clone()));
            }
            return self
                .dispatch_request(
                    "list_agent_tools",
                    Value::Object(payload),
                    EXECUTE_TIMEOUT,
                    "list Spark agent tools",
                )
                .await;
        }

        let sparks_dir = self
            .sparks_dir
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
            .ok_or_else(|| {
                format!(
                    "{}: Spark storage directory is not initialized",
                    SparkWebErrorCode::HostError.as_str()
                )
            })?;
        let tools = tokio::task::spawn_blocking(move || {
            scan_declared_agent_tools(&sparks_dir, filter_id.as_deref())
        })
        .await
        .map_err(|err| {
            format!(
                "{}: failed to scan Spark agent tools: {err}",
                SparkWebErrorCode::HostError.as_str()
            )
        })??;
        Ok(json!({ "tools": tools, "source": "manifest" }))
    }

    /// Invoke a Spark 3.0 `agent_tool` over `agentic://spark-web-request`, allowing
    /// the Web UI to auto-wake an idle Spark via `SparkKeepAliveHost` if needed.
    pub async fn invoke_agent_tool(
        &self,
        app_id: &str,
        tool_name: &str,
        params: Value,
        auto_wake: bool,
        timeout_ms: Option<u64>,
    ) -> Result<Value, String> {
        let app_id = app_id.trim();
        let tool_name = tool_name.trim();
        if app_id.is_empty() || tool_name.is_empty() {
            return Err(format!(
                "{}: invoke_agent_tool requires non-empty appId and toolName",
                SparkWebErrorCode::InvalidParams.as_str()
            ));
        }
        if !params.is_object() && !params.is_null() {
            return Err(format!(
                "{}: invoke_agent_tool params must be a JSON object",
                SparkWebErrorCode::InvalidParams.as_str()
            ));
        }
        validate_bridge_payload_size(&params).map_err(|code| {
            format!(
                "{}: invoke_agent_tool params exceed bridge payload limit",
                code.as_str()
            )
        })?;

        let requested_ms = timeout_ms.unwrap_or(8_000).clamp(100, 60_000);
        let dispatch_timeout = Duration::from_millis(requested_ms.saturating_add(5_000));
        let normalized_params = if params.is_null() { json!({}) } else { params };
        self.dispatch_request(
            "invoke_agent_tool",
            json!({
                "appId": app_id,
                "toolName": tool_name,
                "params": normalized_params,
                "autoWake": auto_wake,
                "timeoutMs": requested_ms,
            }),
            dispatch_timeout,
            "invoke the Spark agent tool",
        )
        .await
    }
}

/// [`MiniAppWebHost`] implementation backed by [`SparkSurfaceBridgeState`] and
/// [`DaemonEventBus`].
pub struct DaemonSparkWebHost {
    state: Arc<SparkSurfaceBridgeState>,
}

impl DaemonSparkWebHost {
    pub fn new(state: Arc<SparkSurfaceBridgeState>) -> Self {
        Self { state }
    }

    pub fn global() -> Self {
        Self {
            state: Arc::clone(global()),
        }
    }
}

#[async_trait::async_trait]
impl MiniAppWebHost for DaemonSparkWebHost {
    async fn list_apps(&self) -> Result<Vec<SparkWebAppSummary>, String> {
        self.state.list_apps().await
    }

    async fn open(&self, request: MiniAppWebOpenRequest) -> Result<SparkWebSurfaceInfo, String> {
        self.state.open_app(request).await
    }

    async fn execute(&self, command: MiniAppWebCommand) -> Result<Value, String> {
        self.state.execute_command(command).await
    }
}

impl SparkAgentToolHost for DaemonSparkWebHost {
    fn list_agent_tools<'a>(&'a self, app_id: Option<&'a str>) -> SparkAgentToolFuture<'a, Value> {
        Box::pin(async move { self.state.list_agent_tools(app_id).await })
    }

    fn invoke_agent_tool<'a>(
        &'a self,
        app_id: &'a str,
        tool_name: &'a str,
        params: Value,
        auto_wake: bool,
        timeout_ms: Option<u64>,
    ) -> SparkAgentToolFuture<'a, Value> {
        Box::pin(async move {
            self.state
                .invoke_agent_tool(app_id, tool_name, params, auto_wake, timeout_ms)
                .await
        })
    }
}

// ============================================================================
// Process-Wide Singleton & Global Host Registration
// ============================================================================

static GLOBAL_SPARK_SURFACE_BRIDGE: OnceLock<Arc<SparkSurfaceBridgeState>> = OnceLock::new();

pub fn global() -> &'static Arc<SparkSurfaceBridgeState> {
    GLOBAL_SPARK_SURFACE_BRIDGE.get_or_init(|| Arc::new(SparkSurfaceBridgeState::new()))
}

/// Attaches `sparks_dir` and `events` to the global Spark surface bridge and
/// installs [`DaemonSparkWebHost`] into `openbitfun_core::service::host_bridges::miniapp_surface`.
pub fn install_global_host(sparks_dir: PathBuf, events: DaemonEventBus) {
    let state = global();
    state.set_sparks_dir(sparks_dir);
    state.attach_event_bus(events);
    let host = Arc::new(DaemonSparkWebHost::global());
    set_miniapp_web_host(Arc::clone(&host) as Arc<dyn MiniAppWebHost>);
    set_spark_agent_tool_host(host);
}

pub fn mark_ready(ready: bool) -> usize {
    global().mark_ready(ready)
}

pub fn is_ready() -> bool {
    global().is_ready()
}

pub fn report_result(
    request_id: &str,
    success: bool,
    result: Option<Value>,
    error: Option<String>,
) -> bool {
    global().report_result(request_id, success, result, error)
}

#[cfg(test)]
pub fn global_test_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

// ============================================================================
// Installed Spark Discovery (Disk-Backed, Zero-Tauri)
// ============================================================================

fn parse_spark_summary(dir_name: &str, raw: &Value) -> SparkWebAppSummary {
    let app_id = raw
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(dir_name)
        .to_string();
    let name = raw
        .get("name")
        .or_else(|| raw.get("title"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&app_id)
        .to_string();
    let mut description = raw
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if description.chars().count() > SPARK_WEB_MAX_DESCRIPTION_CHARS {
        description = description
            .chars()
            .take(SPARK_WEB_MAX_DESCRIPTION_CHARS)
            .collect();
    }
    let version = raw
        .get("version")
        .and_then(Value::as_u64)
        .unwrap_or(1)
        .min(u64::from(u32::MAX)) as u32;
    let updated_at = raw
        .get("updated_at")
        .or_else(|| raw.get("updatedAt"))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let strict_runtime = raw
        .get("runtime_profile")
        .or_else(|| raw.get("runtimeProfile"))
        .and_then(Value::as_str)
        .is_some_and(|p| {
            p.eq_ignore_ascii_case("market_strict") || p.eq_ignore_ascii_case("marketstrict")
        });

    SparkWebAppSummary {
        app_id,
        name,
        description,
        version,
        updated_at,
        strict_runtime,
    }
}

const MAX_SPARK_SURFACE_ID_LEN: usize = 64;

fn is_symlink_or_reparse_point(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_type().is_symlink() || (meta.file_attributes() & 0x0400 != 0)
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

fn is_safe_spark_surface_id(app_id: &str) -> bool {
    let trimmed = app_id.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_SPARK_SURFACE_ID_LEN
        || trimmed.starts_with('.')
        || trimmed.ends_with('.')
        || trimmed.contains("..")
        || trimmed.contains(':')
        || trimmed.contains('/')
        || trimmed.contains('\\')
    {
        return false;
    }
    if flint_spark_runtime::types::validate_spark_id(trimmed) {
        return true;
    }
    // Permit existing mixed-case ASCII Spark directory IDs while still blocking
    // drive letters, separators, control chars, traversal, and Windows reserved names.
    let lower = trimmed.to_ascii_lowercase();
    flint_spark_runtime::types::validate_spark_id(&lower)
}

fn resolve_confined_spark_dir(sparks_dir: &Path, app_id: &str) -> Option<PathBuf> {
    if !is_safe_spark_surface_id(app_id) {
        return None;
    }
    let canonical_root = dunce::canonicalize(sparks_dir).ok()?;
    let candidate = sparks_dir.join(app_id.trim());
    let meta = fs::symlink_metadata(&candidate).ok()?;
    if is_symlink_or_reparse_point(&meta) || !meta.is_dir() {
        return None;
    }
    let canonical_dir = dunce::canonicalize(&candidate).ok()?;
    if canonical_dir == canonical_root || !canonical_dir.starts_with(&canonical_root) {
        return None;
    }
    Some(canonical_dir)
}

fn resolve_confined_manifest_file(dir: &Path) -> Option<PathBuf> {
    for name in ["meta.json", "spark.json", "manifest.json"] {
        let candidate = dir.join(name);
        let Ok(meta) = fs::symlink_metadata(&candidate) else {
            continue;
        };
        if is_symlink_or_reparse_point(&meta) || !meta.is_file() {
            // Never follow a symlinked/reparse-point manifest file; reject this entry.
            return None;
        }
        let canonical_manifest = dunce::canonicalize(&candidate).ok()?;
        if !canonical_manifest.starts_with(dir) {
            return None;
        }
        return Some(canonical_manifest);
    }
    None
}

fn load_installed_spark(sparks_dir: &Path, app_id: &str) -> Option<SparkWebAppSummary> {
    let trimmed = app_id.trim();
    let dir = resolve_confined_spark_dir(sparks_dir, trimmed)?;
    let canonical_manifest = resolve_confined_manifest_file(&dir)?;
    let raw_str = fs::read_to_string(canonical_manifest).ok()?;
    let val: Value = serde_json::from_str(&raw_str).ok()?;
    Some(parse_spark_summary(trimmed, &val))
}

fn scan_installed_sparks(sparks_dir: &Path) -> Result<Vec<SparkWebAppSummary>, String> {
    if !sparks_dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut apps = Vec::new();
    let entries = fs::read_dir(sparks_dir).map_err(|err| {
        format!(
            "{}: failed to list Sparks: {err}",
            SparkWebErrorCode::HostError.as_str()
        )
    })?;
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let Some(dir_name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if dir_name.starts_with('.') {
            continue;
        }
        if let Some(summary) = load_installed_spark(sparks_dir, &dir_name) {
            apps.push(summary);
        }
    }
    apps.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| a.app_id.cmp(&b.app_id))
    });
    apps.truncate(SPARK_WEB_MAX_APPS);
    Ok(apps)
}

fn scan_declared_agent_tools(
    sparks_dir: &Path,
    filter_app_id: Option<&str>,
) -> Result<Vec<Value>, String> {
    if !sparks_dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut tools = Vec::new();
    let entries = fs::read_dir(sparks_dir).map_err(|err| {
        format!(
            "{}: failed to scan Spark manifests: {err}",
            SparkWebErrorCode::HostError.as_str()
        )
    })?;
    for entry in entries.flatten() {
        let Some(dir_name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if dir_name.starts_with('.') {
            continue;
        }
        let Some(dir) = resolve_confined_spark_dir(sparks_dir, &dir_name) else {
            continue;
        };
        let Some(canonical_manifest) = resolve_confined_manifest_file(&dir) else {
            continue;
        };
        let Ok(raw_str) = fs::read_to_string(canonical_manifest) else {
            continue;
        };
        let Ok(raw) = serde_json::from_str::<Value>(&raw_str) else {
            continue;
        };
        let summary = parse_spark_summary(&dir_name, &raw);
        if let Some(target_id) = filter_app_id {
            if summary.app_id != target_id {
                continue;
            }
        }
        let app_name = raw
            .get("display_name")
            .or_else(|| raw.get("displayName"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| summary.name.clone());
        let Some(agent_tools) = raw
            .get("spark_surfaces")
            .or_else(|| raw.get("sparkSurfaces"))
            .and_then(|s| s.get("agent_tools").or_else(|| s.get("agentTools")))
            .and_then(Value::as_array)
        else {
            continue;
        };
        for spec in agent_tools {
            let Some(tool_name) = spec
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let description = spec
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let mut item = json!({
                "appId": summary.app_id,
                "appName": app_name,
                "toolName": tool_name,
                "description": description,
                "live": false,
            });
            if let Some(params) = spec.get("parameters") {
                item["parameters"] = params.clone();
            }
            tools.push(item);
        }
    }
    Ok(tools)
}

// ============================================================================
// Unit Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    static TEST_SEQ: AtomicUsize = AtomicUsize::new(0);

    fn fresh_sparks_dir(label: &str) -> PathBuf {
        let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "flint-daemon-spark-surface-{label}-{}-{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp sparks dir");
        dir
    }

    #[tokio::test]
    async fn rejects_requests_when_surface_not_ready_and_resolves_roundtrip_when_ready() {
        let state = Arc::new(SparkSurfaceBridgeState::new());
        let events = DaemonEventBus::new(32);
        let sparks_dir = fresh_sparks_dir("roundtrip");
        let app_dir = sparks_dir.join("counter-app");
        fs::create_dir_all(&app_dir).unwrap();
        fs::write(
            app_dir.join("meta.json"),
            r#"{"id":"counter-app","name":"Counter","description":"Demo","version":2,"updated_at":1000,"runtime_profile":"market_strict"}"#,
        )
        .unwrap();

        state.set_sparks_dir(sparks_dir.clone());
        state.attach_event_bus(events.clone());

        // Not ready -> SURFACE_UNAVAILABLE
        let err = state
            .execute_command(MiniAppWebCommand::new("counter-app", None, "inspect", None))
            .await
            .expect_err("must reject when surface not ready");
        assert!(err.starts_with("SURFACE_UNAVAILABLE:"), "err={err}");

        // List apps works from disk
        let apps = state.list_apps().await.expect("list apps");
        assert_eq!(apps.len(), 1);
        assert_eq!(apps[0].app_id, "counter-app");
        assert!(apps[0].strict_runtime);

        // Mark ready and simulate Web UI listener replying to open & execute
        state.mark_ready(true);
        assert!(state.is_ready());
        let mut rx = events.subscribe();

        let state_bg = Arc::clone(&state);
        let responder = tokio::spawn(async move {
            let envelope = rx.recv().await.expect("receive open event");
            assert_eq!(envelope.event, SPARK_WEB_REQUEST_EVENT);
            assert_eq!(envelope.payload["action"], "open");
            assert_eq!(envelope.payload["appId"], "counter-app");
            assert_eq!(envelope.payload["strictRuntime"], true);
            let req_id = envelope.payload["requestId"].as_str().unwrap().to_string();
            assert!(state_bg.report_result(
                &req_id,
                true,
                Some(json!({
                    "appId": "counter-app",
                    "instanceId": "inst-1",
                    "strictRuntime": true,
                    "capabilities": ["dom", "input"]
                })),
                None,
            ));

            let exec_env = rx.recv().await.expect("receive execute event");
            assert_eq!(exec_env.payload["action"], "execute");
            let exec_id = exec_env.payload["requestId"].as_str().unwrap().to_string();
            assert!(state_bg.report_result(
                &exec_id,
                true,
                Some(json!({ "title": "Counter", "nodeCount": 3 })),
                None,
            ));
        });

        let opened = state
            .open_app(MiniAppWebOpenRequest {
                app_id: "counter-app".to_string(),
            })
            .await
            .expect("open succeeded");
        assert_eq!(opened.app_id, "counter-app");
        assert_eq!(opened.instance_id.as_deref(), Some("inst-1"));
        assert!(opened.strict_runtime);

        let executed = state
            .execute_command(MiniAppWebCommand::new(
                "counter-app",
                Some("inst-1"),
                "inspect",
                None,
            ))
            .await
            .expect("execute succeeded");
        assert_eq!(executed["title"], "Counter");

        responder.await.unwrap();
        assert_eq!(state.pending_count(), 0);
        let _ = fs::remove_dir_all(&sparks_dir);
    }

    #[tokio::test]
    async fn marking_surface_not_ready_fails_pending_waiters_and_cleans_up_on_timeout() {
        let state = Arc::new(SparkSurfaceBridgeState::new());
        let events = DaemonEventBus::new(16);
        state.attach_event_bus(events.clone());
        state.mark_ready(true);

        // 1. Detach fails pending requests immediately
        let mut rx = events.subscribe();
        let state_call = Arc::clone(&state);
        let inflight = tokio::spawn(async move {
            state_call
                .dispatch_request(
                    "execute",
                    json!({ "k": 1 }),
                    Duration::from_secs(10),
                    "answer",
                )
                .await
        });
        let _ = rx.recv().await.expect("request emitted");
        assert_eq!(state.pending_count(), 1);

        let failed = state.mark_ready(false);
        assert_eq!(failed, 1);
        assert_eq!(state.pending_count(), 0);

        let err = inflight.await.unwrap().expect_err("must fail on detach");
        assert!(err.starts_with("SURFACE_UNAVAILABLE:"), "err={err}");

        // 2. Timeout removes pending entry cleanly
        state.mark_ready(true);
        let timeout_err = state
            .dispatch_request(
                "execute",
                json!({ "k": 2 }),
                Duration::from_millis(40),
                "answer",
            )
            .await
            .expect_err("must time out");
        assert!(timeout_err.starts_with("TIMEOUT:"), "err={timeout_err}");
        assert_eq!(state.pending_count(), 0);

        // 3. Unknown/late report_result returns false without panicking
        assert!(!state.report_result("unknown-id", true, Some(json!({})), None));
    }

    #[tokio::test]
    async fn lists_and_invokes_spark_agent_tools_with_manifest_fallback_and_live_roundtrip() {
        let state = Arc::new(SparkSurfaceBridgeState::new());
        let events = DaemonEventBus::new(32);
        let sparks_dir = fresh_sparks_dir("agent-tools");
        let app_dir = sparks_dir.join("flint-wave");
        fs::create_dir_all(&app_dir).unwrap();
        fs::write(
            app_dir.join("meta.json"),
            json!({
                "id": "flint-wave",
                "name": "Flint Wave",
                "description": "Music",
                "version": 1,
                "updated_at": 1000,
                "spark_surfaces": {
                    "surfaces": ["stage", "island"],
                    "background_audio": true,
                    "agent_tools": [
                        { "name": "wave.next", "description": "Switch to next track" }
                    ]
                }
            })
            .to_string(),
        )
        .unwrap();

        state.set_sparks_dir(sparks_dir.clone());
        state.attach_event_bus(events.clone());

        // Detached surface falls back to disk manifests.
        let offline = state
            .list_agent_tools(Some("flint-wave"))
            .await
            .expect("manifest fallback list");
        assert_eq!(offline["source"], "manifest");
        assert_eq!(offline["tools"][0]["toolName"], "wave.next");
        assert_eq!(offline["tools"][0]["live"], false);

        // Live surface dispatches list_agent_tools and invoke_agent_tool over event bus.
        state.mark_ready(true);
        let mut rx = events.subscribe();
        let state_bg = Arc::clone(&state);
        let responder = tokio::spawn(async move {
            let list_env = rx.recv().await.expect("list_agent_tools event");
            assert_eq!(list_env.payload["action"], "list_agent_tools");
            let list_id = list_env.payload["requestId"].as_str().unwrap().to_string();
            assert!(state_bg.report_result(
                &list_id,
                true,
                Some(json!({
                    "tools": [{
                        "appId": "flint-wave",
                        "appName": "Flint Wave",
                        "toolName": "wave.next",
                        "description": "Switch to next track",
                        "live": true
                    }]
                })),
                None,
            ));

            let invoke_env = rx.recv().await.expect("invoke_agent_tool event");
            assert_eq!(invoke_env.payload["action"], "invoke_agent_tool");
            assert_eq!(invoke_env.payload["appId"], "flint-wave");
            assert_eq!(invoke_env.payload["toolName"], "wave.next");
            assert_eq!(invoke_env.payload["autoWake"], true);
            assert_eq!(invoke_env.payload["params"]["step"], 1);
            let invoke_id = invoke_env.payload["requestId"]
                .as_str()
                .unwrap()
                .to_string();
            assert!(state_bg.report_result(
                &invoke_id,
                true,
                Some(json!({
                    "appId": "flint-wave",
                    "toolName": "wave.next",
                    "transport": "agent-bridge",
                    "result": { "track": "Midnight Mica" }
                })),
                None,
            ));
        });

        let listed = state.list_agent_tools(None).await.expect("live list");
        assert_eq!(listed["tools"][0]["live"], true);

        let invoked = state
            .invoke_agent_tool(
                "flint-wave",
                "wave.next",
                json!({ "step": 1 }),
                true,
                Some(5_000),
            )
            .await
            .expect("live invoke");
        assert_eq!(invoked["transport"], "agent-bridge");
        assert_eq!(invoked["result"]["track"], "Midnight Mica");

        responder.await.unwrap();
        assert_eq!(state.pending_count(), 0);
        let _ = fs::remove_dir_all(&sparks_dir);
    }

    #[test]
    fn security_load_installed_spark_rejects_drive_prefix_traversal_and_symlink_escape() {
        let sparks_dir = fresh_sparks_dir("security-load");
        let outside_dir = fresh_sparks_dir("security-outside");
        fs::write(
            outside_dir.join("meta.json"),
            r#"{"id":"escape","name":"Outside","description":"Escaped","version":1,"updated_at":1}"#,
        )
        .unwrap();

        // Valid Spark loads cleanly
        let ok_dir = sparks_dir.join("com.flint.safe");
        fs::create_dir_all(&ok_dir).unwrap();
        fs::write(
            ok_dir.join("meta.json"),
            r#"{"id":"com.flint.safe","name":"Safe","description":"OK","version":1,"updated_at":1}"#,
        )
        .unwrap();
        assert!(load_installed_spark(&sparks_dir, "com.flint.safe").is_some());

        // Drive prefixes, traversal, separators, reserved names, trailing dots, overlong IDs (>64) rejected
        let overlong_id = "a".repeat(65);
        for bad_id in [
            "",
            ".",
            "..",
            "../security-outside",
            "C:foo",
            "D:\\secret",
            "a/b",
            "a\\b",
            "con",
            "nul",
            "bad..id",
            "trail.",
            overlong_id.as_str(),
        ] {
            assert!(
                load_installed_spark(&sparks_dir, bad_id).is_none(),
                "expected None for bad spark id={bad_id:?}"
            );
        }

        // Symlinked directory pointing outside sparks_dir must be rejected
        let link_dir = sparks_dir.join("linked-escape");
        #[cfg(unix)]
        let symlink_created = std::os::unix::fs::symlink(&outside_dir, &link_dir).is_ok();
        #[cfg(windows)]
        let symlink_created = std::os::windows::fs::symlink_dir(&outside_dir, &link_dir).is_ok();
        if symlink_created {
            assert!(
                load_installed_spark(&sparks_dir, "linked-escape").is_none(),
                "symlinked spark directory must be rejected"
            );
        }

        // Symlinked manifest file inside a valid Spark directory must also be rejected
        let manifest_link_dir = sparks_dir.join("com.flint.manifest-link");
        fs::create_dir_all(&manifest_link_dir).unwrap();
        let linked_meta = manifest_link_dir.join("meta.json");
        #[cfg(unix)]
        let file_link_created =
            std::os::unix::fs::symlink(outside_dir.join("meta.json"), &linked_meta).is_ok();
        #[cfg(windows)]
        let file_link_created =
            std::os::windows::fs::symlink_file(outside_dir.join("meta.json"), &linked_meta)
                .is_ok();
        if file_link_created {
            assert!(
                load_installed_spark(&sparks_dir, "com.flint.manifest-link").is_none(),
                "symlinked manifest file must be rejected"
            );
        }

        let _ = fs::remove_dir_all(&sparks_dir);
        let _ = fs::remove_dir_all(&outside_dir);
    }
}
