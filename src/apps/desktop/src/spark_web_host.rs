//! Desktop adapter for the Spark WebView agent surface (main desktop WebView only).
//!
//! All Sparks run inside the main Flint WebView via `spark://<id>.localhost/`.
//! This adapter owns request correlation, readiness, and timeouts between the
//! Agent's `MiniAppBrowserTool` and the Web UI's Spark surface listener.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use openbitfun_core::service::host_bridges::miniapp_surface::{
    set_miniapp_web_host, MiniAppWebCommand, MiniAppWebHost, MiniAppWebOpenRequest,
};
use openbitfun_core::infrastructure::events::{emit_global_event, BackendEvent};
use openbitfun_core::spark::try_get_global_spark_manager;
use openbitfun_core::spark::web_surface::{
    SparkWebAppSummary, SparkWebErrorCode, SparkWebSurfaceInfo, SPARK_WEB_BRIDGE_TIMEOUT_MS,
    SPARK_WEB_MAX_APPS, SPARK_WEB_MAX_DESCRIPTION_CHARS,
};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::oneshot;

const SPARK_WEB_REQUEST_EVENT: &str = "agentic://spark-web-request";

const OPEN_TIMEOUT: Duration = Duration::from_secs(90);
const EXECUTE_TIMEOUT: Duration = Duration::from_secs(30);
const BRIDGE_TIMEOUT: Duration = EXECUTE_TIMEOUT.saturating_add(Duration::from_millis(
    SPARK_WEB_BRIDGE_TIMEOUT_MS + 10_000,
));

type PendingResponse = oneshot::Sender<Result<Value, String>>;

static NEXT_REQUEST_ID: AtomicU64 = AtomicU64::new(1);
static SURFACE_READY: AtomicBool = AtomicBool::new(false);
static PENDING_RESPONSES: OnceLock<Mutex<HashMap<String, PendingResponse>>> = OnceLock::new();

fn pending_responses() -> &'static Mutex<HashMap<String, PendingResponse>> {
    PENDING_RESPONSES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lock_pending_responses() -> std::sync::MutexGuard<'static, HashMap<String, PendingResponse>> {
    pending_responses()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn fail_pending(message: &str) {
    let pending = std::mem::take(&mut *lock_pending_responses());
    for (_, sender) in pending {
        let _ = sender.send(Err(message.to_string()));
    }
}

async fn dispatch_surface_request(
    action: &str,
    payload: Value,
    timeout: Duration,
    purpose: &str,
) -> Result<Value, String> {
    if !SURFACE_READY.load(Ordering::Acquire) {
        return Err(format!(
            "{}: the Web UI Spark surface listener is not attached",
            SparkWebErrorCode::SurfaceUnavailable.as_str()
        ));
    }
    let request_id = format!(
        "spark-web-{}-{}",
        std::process::id(),
        NEXT_REQUEST_ID.fetch_add(1, Ordering::Relaxed)
    );
    let expires_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(u64::MAX)
        .saturating_add(timeout.as_millis() as u64);
    let (sender, receiver) = oneshot::channel();
    lock_pending_responses().insert(request_id.clone(), sender);

    let mut payload = match payload {
        Value::Object(map) => map,
        _ => {
            lock_pending_responses().remove(&request_id);
            return Err(format!(
                "{}: Spark surface request payload was not an object",
                SparkWebErrorCode::InvalidParams.as_str()
            ));
        }
    };
    payload.insert("requestId".to_string(), Value::String(request_id.clone()));
    payload.insert("action".to_string(), Value::String(action.to_string()));
    payload.insert("expiresAt".to_string(), json!(expires_at));

    if let Err(error) = emit_global_event(BackendEvent::Custom {
        event_name: SPARK_WEB_REQUEST_EVENT.to_string(),
        payload: Value::Object(payload),
    })
    .await
    {
        lock_pending_responses().remove(&request_id);
        return Err(format!(
            "{}: failed to deliver the Spark surface request: {error}",
            SparkWebErrorCode::HostError.as_str()
        ));
    }

    match tokio::time::timeout(timeout, receiver).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err(format!(
            "{}: Spark surface response channel closed",
            SparkWebErrorCode::HostError.as_str()
        )),
        Err(_) => {
            lock_pending_responses().remove(&request_id);
            Err(format!(
                "{}: the Web UI Spark surface did not {purpose} in time",
                SparkWebErrorCode::Timeout.as_str()
            ))
        }
    }
}

struct DesktopSparkWebHost;

#[async_trait::async_trait]
impl MiniAppWebHost for DesktopSparkWebHost {
    async fn list_apps(&self) -> Result<Vec<SparkWebAppSummary>, String> {
        let manager = try_get_global_spark_manager().ok_or_else(|| {
            format!(
                "{}: Spark manager is not initialized",
                SparkWebErrorCode::HostError.as_str()
            )
        })?;
        let apps = manager.list().await.map_err(|error| {
            format!(
                "{}: failed to list Sparks: {error}",
                SparkWebErrorCode::HostError.as_str()
            )
        })?;
        Ok(apps
            .into_iter()
            .take(SPARK_WEB_MAX_APPS)
            .map(|app| {
                let mut description = app.description;
                if description.chars().count() > SPARK_WEB_MAX_DESCRIPTION_CHARS {
                    description = description
                        .chars()
                        .take(SPARK_WEB_MAX_DESCRIPTION_CHARS)
                        .collect();
                }
                SparkWebAppSummary {
                    app_id: app.id,
                    name: app.name,
                    description,
                    version: app.version,
                    updated_at: app.updated_at,
                    strict_runtime: matches!(
                        app.runtime_profile,
                        openbitfun_core::spark::SparkRuntimeProfile::MarketStrict
                    ),
                }
            })
            .collect())
    }

    async fn open(&self, request: MiniAppWebOpenRequest) -> Result<SparkWebSurfaceInfo, String> {
        let manager = try_get_global_spark_manager().ok_or_else(|| {
            format!(
                "{}: Spark manager is not initialized",
                SparkWebErrorCode::HostError.as_str()
            )
        })?;
        let meta = manager.get_meta(&request.app_id).await.map_err(|_| {
            format!(
                "{}: Spark '{}' is not installed",
                SparkWebErrorCode::UnknownApp.as_str(),
                request.app_id
            )
        })?;
        let strict_runtime = matches!(
            meta.runtime_profile,
            openbitfun_core::spark::SparkRuntimeProfile::MarketStrict
        );
        let value = dispatch_surface_request(
            "open",
            json!({
                "appId": meta.id,
                "name": meta.name,
                "strictRuntime": strict_runtime,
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

    async fn execute(&self, command: MiniAppWebCommand) -> Result<Value, String> {
        let timeout = if matches!(command.method.as_str(), "bridge_observe" | "bridge_act") {
            BRIDGE_TIMEOUT
        } else {
            EXECUTE_TIMEOUT
        };
        dispatch_surface_request(
            "execute",
            json!({ "command": command }),
            timeout,
            "answer the Spark surface action",
        )
        .await
    }
}

pub fn install() {
    set_miniapp_web_host(std::sync::Arc::new(DesktopSparkWebHost));
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkSurfaceReadyRequest {
    pub ready: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SparkSurfaceResultReport {
    pub request_id: String,
    pub success: bool,
    #[serde(default)]
    pub result: Option<Value>,
    #[serde(default)]
    pub error: Option<String>,
}

#[tauri::command]
pub async fn flint_spark_surface_mark_ready(
    request: SparkSurfaceReadyRequest,
) -> Result<(), String> {
    SURFACE_READY.store(request.ready, Ordering::Release);
    if !request.ready {
        fail_pending(&format!(
            "{}: the Web UI Spark surface detached",
            SparkWebErrorCode::SurfaceUnavailable.as_str()
        ));
    }
    Ok(())
}

#[tauri::command]
pub async fn flint_spark_surface_report_result(
    request: SparkSurfaceResultReport,
) -> Result<(), String> {
    let sender = lock_pending_responses().remove(&request.request_id);
    if let Some(sender) = sender {
        let outcome = if request.success {
            Ok(request.result.unwrap_or(Value::Null))
        } else {
            Err(request
                .error
                .unwrap_or_else(|| "Spark surface action failed".to_string()))
        };
        let _ = sender.send(outcome);
    }
    Ok(())
}
