//! Release-policy model routing status & draft connection probe
//! (lifted out of legacy `agentic::execution::round_model_routing::configuration`
//! in Phase 5B-4d so Desktop settings/status commands do not depend on `agent-runtime`).

use std::time::Instant;

use serde::Serialize;

use crate::service::config::{get_global_config_service, types::AIModelConfig};
use crate::util::{errors::OpenBitFunResult, types::ConnectionTestResult};

const SMART_MODE_UNAVAILABLE: &str = "Smart mode is unavailable in this release";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelRoutingStatus {
    pub api_version: u32,
    pub available: bool,
    pub mode: String,
    pub default_mode: String,
    pub ready: bool,
    pub issue: Option<String>,
    /// Only an explicit protocol probe establishes a connection, not a config read.
    pub connected: Option<bool>,
    /// Probe failure only; role/readiness errors remain in `issue`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection_issue: Option<String>,
    pub summary_enabled: bool,
    /// Older hosts may still require a locally configured tokenizer file.
    pub estimated_token_budget_supported: bool,
    /// Capability negotiation for clients configuring a different host version.
    pub router_protocols: Vec<String>,
    /// Older clients use presence as a feature gate; current hosts no longer expose this control.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subagent_model: Option<String>,
}

fn supported_router_protocols() -> Vec<String> {
    ["openai_logprobs", "openai_router_extension"]
        .map(str::to_string)
        .into()
}

pub fn unavailable_model_routing_status() -> ModelRoutingStatus {
    ModelRoutingStatus {
        api_version: 1,
        available: false,
        mode: "manual".into(),
        default_mode: "manual".into(),
        ready: false,
        issue: Some(SMART_MODE_UNAVAILABLE.into()),
        connected: None,
        connection_issue: None,
        summary_enabled: false,
        estimated_token_budget_supported: true,
        router_protocols: supported_router_protocols(),
        subagent_model: None,
    }
}

/// Returns `None` for ordinary models so each host keeps its existing chat and
/// image checks. If the candidate matches the saved `router_model_id`, returns
/// the release-disabled status without making an outbound network call.
pub async fn test_configured_router_connection(
    candidate: &AIModelConfig,
) -> OpenBitFunResult<Option<ConnectionTestResult>> {
    if candidate.id.is_empty() {
        return Ok(None);
    }
    let host = get_global_config_service()
        .await?
        .get_effective_ai_config()
        .await?;
    if host.model_routing.router_model_id.as_deref() != Some(candidate.id.as_str()) {
        return Ok(None);
    }
    let started = Instant::now();
    Ok(Some(ConnectionTestResult {
        success: false,
        response_time_ms: started.elapsed().as_millis().try_into().unwrap_or(u64::MAX),
        model_response: None,
        message_code: None,
        error_details: Some(SMART_MODE_UNAVAILABLE.to_string()),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unavailable_status_preserves_wire_contract() {
        let status = unavailable_model_routing_status();
        assert_eq!(status.api_version, 1);
        assert!(!status.available);
        assert_eq!(status.mode, "manual");
        assert_eq!(status.default_mode, "manual");
        assert!(!status.ready);
        assert_eq!(status.issue.as_deref(), Some(SMART_MODE_UNAVAILABLE));
        assert!(status.connected.is_none());
        assert!(status.connection_issue.is_none());
        assert!(status.estimated_token_budget_supported);
        assert_eq!(
            status.router_protocols,
            vec!["openai_logprobs", "openai_router_extension"]
        );
        assert!(status.subagent_model.is_none());
    }
}
