//! Host callback registry for inline FlowChat figure verification.

use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, OnceLock};

#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FigureCheckRequest {
    pub source: String,
    pub user_request: Option<String>,
    pub uri: String,
    pub session_id: Option<String>,
    pub turn_id: Option<String>,
    pub tool_call_id: Option<String>,
}

#[derive(serde::Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FigureCheckResult {
    pub rendered_source: Option<String>,
    pub bindings: Option<serde_json::Map<String, serde_json::Value>>,
    #[serde(default)]
    pub deferred: bool,
}

/// Implemented by the producing host. Headless runtimes defer the check to the reader.
pub type FigureVerifier = Arc<
    dyn Fn(FigureCheckRequest) -> Pin<Box<dyn Future<Output = Result<FigureCheckResult, String>> + Send>>
        + Send
        + Sync,
>;

static VERIFIER: OnceLock<FigureVerifier> = OnceLock::new();

pub fn register_figure_verifier(verifier: FigureVerifier) {
    let _ = VERIFIER.set(verifier);
}

pub fn get_figure_verifier() -> Option<&'static FigureVerifier> {
    VERIFIER.get()
}
