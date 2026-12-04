//! Live reasoning effort & off-strategy probing for OpenAI-compatible gateways,
//! plus error-body whitelist extraction used for both probing and runtime 400 hints.

use crate::client::http::create_http_client;
use crate::types::{ModelReasoningProbeResult, ProbeModelReasoningRequest, ProxyConfig};
use futures::future::join_all;
use reqwest::{Client, StatusCode};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Semaphore;

/// Canonical reasoning effort levels in ascending order.
pub const CANONICAL_REASONING_EFFORTS: &[&str] =
    &["none", "minimal", "low", "medium", "high", "xhigh", "max"];

const PROBE_EFFORTS: &[&str] = &["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const PROBE_REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const PROBE_MAX_CONCURRENCY: usize = 4;

/// Normalize and deduplicate a list of reasoning effort strings into canonical order.
pub fn normalize_reasoning_efforts<I, S>(efforts: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut recognized = HashSet::new();
    let mut extras = Vec::new();
    for raw in efforts {
        let value = raw.as_ref().trim().to_ascii_lowercase();
        if value.is_empty() {
            continue;
        }
        if CANONICAL_REASONING_EFFORTS.contains(&value.as_str()) {
            recognized.insert(value);
        } else if !extras.contains(&value) {
            extras.push(value);
        }
    }
    let mut ordered = CANONICAL_REASONING_EFFORTS
        .iter()
        .filter(|candidate| recognized.contains(**candidate))
        .map(|candidate| (*candidate).to_string())
        .collect::<Vec<_>>();
    ordered.extend(extras);
    ordered
}

/// Parse supported `reasoning_effort` values from a provider HTTP 400/422 error body.
///
/// Recognizes real-world gateway error messages including:
/// - DeepSeek V4.1: `"reasoning_effort must be low, high, xhigh, max"`
/// - Qwen 3.8: `"Supported types are xhigh (default), medium, and low."`
/// - vLLM / Pydantic: `"Input should be 'none', 'minimal', 'low', 'medium', 'high' or 'xhigh'"`
/// - OpenAI / generic: `"Valid values are: 'low', 'medium', 'high'"`
pub fn parse_supported_reasoning_efforts_from_error(error_text: &str) -> Option<Vec<String>> {
    let extracted_message = extract_error_message_text(error_text);
    let combined = if extracted_message.is_empty() {
        error_text.to_string()
    } else {
        extracted_message
    };
    let lower = combined.to_ascii_lowercase();

    // Require clear evidence that the error concerns reasoning effort/thinking choices.
    let mentions_reasoning = lower.contains("reasoning_effort")
        || lower.contains("reasoning effort")
        || lower.contains("reasoning")
        || lower.contains("thinking")
        || lower.contains("supported types are")
        || lower.contains("effort");
    if !mentions_reasoning {
        return None;
    }

    const ANCHORS: &[&str] = &[
        "supported types are",
        "supported values are",
        "supported values:",
        "valid values are",
        "valid values:",
        "allowed values are",
        "allowed values:",
        "input should be",
        "expected one of",
        "must be one of",
        "must be",
        "one of:",
        "one of ",
        "choices are",
        "choices:",
    ];

    let mut found = HashSet::new();
    for anchor in ANCHORS {
        let mut search_start = 0;
        while let Some(rel_idx) = lower[search_start..].find(anchor) {
            let after_anchor = search_start + rel_idx + anchor.len();
            let tail = &lower[after_anchor..];
            // Stop at sentence boundary (period followed by space/end, semicolon, or newline).
            let clause = slice_whitelist_clause(tail);
            collect_canonical_effort_tokens(clause, &mut found);
            search_start = after_anchor;
        }
    }

    if found.is_empty() {
        return None;
    }

    let ordered = CANONICAL_REASONING_EFFORTS
        .iter()
        .filter(|effort| found.contains(**effort))
        .map(|effort| (*effort).to_string())
        .collect::<Vec<_>>();

    (!ordered.is_empty()).then_some(ordered)
}

fn extract_error_message_text(raw: &str) -> String {
    let Ok(value) = serde_json::from_str::<Value>(raw) else {
        return raw.to_string();
    };
    let mut parts = Vec::new();
    if let Some(msg) = value
        .get("error")
        .and_then(|err| err.get("message").or(Some(err)))
        .and_then(Value::as_str)
    {
        parts.push(msg.to_string());
    }
    if let Some(msg) = value.get("message").and_then(Value::as_str) {
        parts.push(msg.to_string());
    }
    if let Some(detail) = value.get("detail") {
        match detail {
            Value::String(s) => parts.push(s.clone()),
            Value::Array(items) => {
                for item in items {
                    if let Some(msg) = item.get("msg").and_then(Value::as_str) {
                        parts.push(msg.to_string());
                    }
                    if let Some(loc) = item.get("loc").and_then(Value::as_array) {
                        let loc_str = loc
                            .iter()
                            .filter_map(Value::as_str)
                            .collect::<Vec<_>>()
                            .join(".");
                        if !loc_str.is_empty() {
                            parts.push(loc_str);
                        }
                    }
                }
            }
            _ => {}
        }
    }
    if parts.is_empty() {
        raw.to_string()
    } else {
        parts.join(" ")
    }
}

fn slice_whitelist_clause(tail: &str) -> &str {
    let bytes = tail.as_bytes();
    for (idx, &b) in bytes.iter().enumerate() {
        if b == b'\n' || b == b'\r' || b == b';' {
            return &tail[..idx];
        }
        if b == b'.' {
            let next = bytes.get(idx + 1).copied();
            if next.is_none() || matches!(next, Some(b' ' | b'\t' | b'\n' | b'\r' | b'"' | b'\'')) {
                return &tail[..idx];
            }
        }
    }
    tail
}

fn collect_canonical_effort_tokens(clause: &str, out: &mut HashSet<String>) {
    for token in clause.split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-') {
        let token = token.trim();
        if CANONICAL_REASONING_EFFORTS.contains(&token) {
            out.insert(token.to_string());
        }
    }
}

/// Format a structured runtime self-healing hint when an HTTP 400/422 error body
/// reveals the server's accepted `reasoning_effort` whitelist.
pub fn format_reasoning_effort_error_hint(error_text: &str) -> Option<String> {
    let supported = parse_supported_reasoning_efforts_from_error(error_text)?;
    Some(format!(
        "Supported reasoning_effort values detected from server: {}",
        supported.join(", ")
    ))
}

#[derive(Debug, Clone)]
struct ProbeCallOutcome {
    status: Option<StatusCode>,
    has_reasoning: bool,
    whitelist: Option<Vec<String>>,
    error_message: Option<String>,
}

fn response_has_non_empty_reasoning(body: &Value) -> bool {
    let Some(message) = body
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|choices| choices.first())
        .and_then(|choice| choice.get("message"))
    else {
        return false;
    };

    for field in ["reasoning_content", "reasoning"] {
        if message
            .get(field)
            .and_then(Value::as_str)
            .is_some_and(|text| !text.trim().is_empty())
        {
            return true;
        }
    }

    if let Some(details) = message.get("reasoning_details").and_then(Value::as_array) {
        if !details.is_empty() {
            return true;
        }
    }

    if let Some(content) = message.get("content").and_then(Value::as_str) {
        if let Some(start) = content.find("<think>") {
            let after = &content[start + "<think>".len()..];
            let inner = after.split("</think>").next().unwrap_or(after);
            if !inner.trim().is_empty() {
                return true;
            }
        }
    }

    false
}

fn resolve_probe_chat_url(base_url: &str, format: Option<&str>) -> String {
    let format = format
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("openai");
    let resolved = crate::types::resolve_request_url(base_url, format, "");
    if resolved.is_empty() {
        base_url.trim().to_string()
    } else {
        resolved
    }
}

async fn execute_single_probe(
    http: &Client,
    semaphore: &Arc<Semaphore>,
    url: &str,
    api_key: Option<&str>,
    custom_headers: Option<&std::collections::HashMap<String, String>>,
    body: Value,
) -> ProbeCallOutcome {
    let _permit = semaphore.acquire().await.ok();
    let mut builder = http
        .post(url)
        .timeout(PROBE_REQUEST_TIMEOUT)
        .header("Content-Type", "application/json");
    if let Some(key) = api_key.map(str::trim).filter(|k| !k.is_empty()) {
        builder = builder.header("Authorization", format!("Bearer {key}"));
    }
    if let Some(headers) = custom_headers {
        for (k, v) in headers {
            builder = builder.header(k.as_str(), v.as_str());
        }
    }

    let response = match builder.json(&body).send().await {
        Ok(resp) => resp,
        Err(error) => {
            return ProbeCallOutcome {
                status: None,
                has_reasoning: false,
                whitelist: None,
                error_message: Some(error.to_string()),
            };
        }
    };

    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if status.is_success() {
        let parsed = serde_json::from_str::<Value>(&text).unwrap_or(Value::Null);
        let has_reasoning = response_has_non_empty_reasoning(&parsed);
        ProbeCallOutcome {
            status: Some(status),
            has_reasoning,
            whitelist: None,
            error_message: None,
        }
    } else {
        let whitelist =
            if status == StatusCode::BAD_REQUEST || status == StatusCode::UNPROCESSABLE_ENTITY {
                parse_supported_reasoning_efforts_from_error(&text)
            } else {
                None
            };
        let snippet = extract_error_message_text(&text);
        let error_message = if snippet.trim().is_empty() {
            Some(format!("HTTP {status}"))
        } else {
            Some(snippet.chars().take(320).collect())
        };
        ProbeCallOutcome {
            status: Some(status),
            has_reasoning: false,
            whitelist,
            error_message,
        }
    }
}

fn base_probe_body(model_id: &str) -> Value {
    json!({
        "model": model_id,
        "messages": [
            { "role": "user", "content": "1+1=?" }
        ],
        "max_tokens": 16,
        "stream": false
    })
}

/// Live-probe an OpenAI-compatible chat endpoint to discover which
/// `reasoning_effort` levels and "off" strategy a model actually accepts.
pub async fn probe_model_reasoning_capabilities(
    request: ProbeModelReasoningRequest,
    proxy_config: Option<ProxyConfig>,
) -> ModelReasoningProbeResult {
    let model_id = request.model_id.trim().to_string();
    let url = resolve_probe_chat_url(&request.base_url, request.format.as_deref());
    if url.is_empty() || model_id.is_empty() {
        return ModelReasoningProbeResult {
            model_id,
            supported_reasoning_efforts: Vec::new(),
            reasoning_off_strategy: None,
            default_thinking_enabled: None,
            detected_via: "fallback".to_string(),
            error_hint: Some(
                "Both baseUrl and modelId are required to probe reasoning capabilities."
                    .to_string(),
            ),
        };
    }

    let http = create_http_client(proxy_config, false);
    let semaphore = Arc::new(Semaphore::new(PROBE_MAX_CONCURRENCY));
    let api_key = request.api_key.as_deref();
    let custom_headers = request.custom_headers.as_ref();

    // Step A: Probe default (no reasoning fields) + all canonical reasoning_effort values concurrently.
    let mut futures = Vec::with_capacity(1 + PROBE_EFFORTS.len());
    futures.push(execute_single_probe(
        &http,
        &semaphore,
        &url,
        api_key,
        custom_headers,
        base_probe_body(&model_id),
    ));
    for effort in PROBE_EFFORTS {
        let mut body = base_probe_body(&model_id);
        body["reasoning_effort"] = Value::String((*effort).to_string());
        futures.push(execute_single_probe(
            &http,
            &semaphore,
            &url,
            api_key,
            custom_headers,
            body,
        ));
    }

    let outcomes = join_all(futures).await;
    let default_outcome = &outcomes[0];
    let effort_outcomes = &outcomes[1..];

    let default_thinking_enabled = default_outcome
        .status
        .filter(|s| s.is_success())
        .map(|_| default_outcome.has_reasoning);

    let mut accepted_200 = Vec::new();
    let mut whitelists: Vec<Vec<String>> = Vec::new();
    let mut first_error: Option<String> = None;

    if let Some(err) = &default_outcome.error_message {
        first_error = Some(err.clone());
    }

    for (idx, effort) in PROBE_EFFORTS.iter().enumerate() {
        let outcome = &effort_outcomes[idx];
        if outcome.status.is_some_and(|s| s.is_success()) {
            accepted_200.push((*effort).to_string());
        } else {
            if first_error.is_none() {
                first_error = outcome.error_message.clone();
            }
            if let Some(wl) = &outcome.whitelist {
                whitelists.push(wl.clone());
            }
        }
    }

    // Prefer the narrowest explicit model-specific whitelist when multiple 400s returned whitelists.
    let narrowest_whitelist = whitelists.iter().min_by_key(|wl| wl.len()).cloned();

    let mut detected_via = if narrowest_whitelist.is_some() {
        "error_whitelist"
    } else if !accepted_200.is_empty() {
        "live_probe"
    } else {
        "fallback"
    };

    let mut supported: Vec<String> = match &narrowest_whitelist {
        Some(wl) => {
            // Keep efforts confirmed by both HTTP 200 and the explicit whitelist;
            // if none overlapped (e.g. rate-limited 200 probes), trust the explicit whitelist.
            let mut filtered: Vec<String> = accepted_200
                .iter()
                .filter(|effort| *effort == "none" || wl.contains(effort))
                .cloned()
                .collect();
            let has_non_none = filtered.iter().any(|e| e != "none");
            if !has_non_none {
                for effort in wl {
                    if !filtered.contains(effort) {
                        filtered.push(effort.clone());
                    }
                }
            }
            normalize_reasoning_efforts(filtered)
        }
        None => normalize_reasoning_efforts(accepted_200.clone()),
    };

    // Step B: Verify which "off" strategy actually disables thinking cleanly.
    let none_outcome = &effort_outcomes[0]; // PROBE_EFFORTS[0] == "none"
    let none_succeeded = none_outcome.status.is_some_and(|s| s.is_success());
    let none_disabled_thinking = none_succeeded && !none_outcome.has_reasoning;

    let mut reasoning_off_strategy = if none_disabled_thinking {
        Some("reasoning_effort_none".to_string())
    } else if default_thinking_enabled == Some(true) || !none_succeeded {
        // Test chat_template_kwargs.enable_thinking=false and thinking.type=disabled concurrently.
        let mut ctk_body = base_probe_body(&model_id);
        ctk_body["chat_template_kwargs"] = json!({ "enable_thinking": false });
        let mut thinking_body = base_probe_body(&model_id);
        thinking_body["thinking"] = json!({ "type": "disabled" });

        let alt_outcomes = join_all([
            execute_single_probe(&http, &semaphore, &url, api_key, custom_headers, ctk_body),
            execute_single_probe(
                &http,
                &semaphore,
                &url,
                api_key,
                custom_headers,
                thinking_body,
            ),
        ])
        .await;
        let ctk_outcome = &alt_outcomes[0];
        let thinking_outcome = &alt_outcomes[1];

        if ctk_outcome.status.is_some_and(|s| s.is_success()) && !ctk_outcome.has_reasoning {
            if !supported.contains(&"none".to_string()) {
                supported = normalize_reasoning_efforts(
                    std::iter::once("none".to_string()).chain(supported.into_iter()),
                );
            }
            if detected_via == "fallback" {
                detected_via = "live_probe";
            }
            Some("chat_template_kwargs_disable".to_string())
        } else if thinking_outcome.status.is_some_and(|s| s.is_success())
            && !thinking_outcome.has_reasoning
        {
            if !supported.contains(&"none".to_string()) {
                supported = normalize_reasoning_efforts(
                    std::iter::once("none".to_string()).chain(supported.into_iter()),
                );
            }
            if detected_via == "fallback" {
                detected_via = "live_probe";
            }
            Some("thinking_disabled".to_string())
        } else if none_succeeded {
            Some("reasoning_effort_none".to_string())
        } else if default_thinking_enabled == Some(false) {
            Some("omit".to_string())
        } else {
            None
        }
    } else if none_succeeded {
        Some("reasoning_effort_none".to_string())
    } else {
        None
    };

    // If the model never produced reasoning on default AND no non-none effort was accepted,
    // leave reasoning_off_strategy as None when completely unreachable.
    if supported.is_empty() && default_thinking_enabled.is_none() {
        reasoning_off_strategy = None;
    }

    let error_hint = if supported.is_empty() {
        first_error
    } else {
        None
    };

    ModelReasoningProbeResult {
        model_id,
        supported_reasoning_efforts: supported,
        reasoning_off_strategy,
        default_thinking_enabled,
        detected_via: detected_via.to_string(),
        error_hint,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::post, Json, Router};

    #[test]
    fn parses_deepseek_v4_1_error_whitelist() {
        let raw = r#"{"error":{"message":"Invalid parameter reasoning_effort: reasoning_effort must be low, high, xhigh, max","type":"invalid_request_error"}}"#;
        assert_eq!(
            parse_supported_reasoning_efforts_from_error(raw),
            Some(vec![
                "low".to_string(),
                "high".to_string(),
                "xhigh".to_string(),
                "max".to_string(),
            ])
        );
    }

    #[test]
    fn parses_qwen_3_8_error_whitelist() {
        let raw = r#"{"error":{"message":"Unsupported reasoning_effort 'high'. Supported types are xhigh (default), medium, and low."}}"#;
        assert_eq!(
            parse_supported_reasoning_efforts_from_error(raw),
            Some(vec![
                "low".to_string(),
                "medium".to_string(),
                "xhigh".to_string(),
            ])
        );
    }

    #[test]
    fn parses_vllm_pydantic_literal_error_whitelist() {
        let raw = r#"{"detail":[{"loc":["body","reasoning_effort"],"msg":"Input should be 'none', 'minimal', 'low', 'medium', 'high' or 'xhigh'","type":"literal_error"}]}"#;
        assert_eq!(
            parse_supported_reasoning_efforts_from_error(raw),
            Some(vec![
                "none".to_string(),
                "minimal".to_string(),
                "low".to_string(),
                "medium".to_string(),
                "high".to_string(),
                "xhigh".to_string(),
            ])
        );
    }

    #[test]
    fn ignores_unrelated_errors() {
        let raw = r#"{"error":{"message":"Invalid model id: must be gpt-4 or gpt-5"}}"#;
        assert_eq!(parse_supported_reasoning_efforts_from_error(raw), None);
    }

    #[test]
    fn formats_runtime_400_hint() {
        let raw = r#"{"error":{"message":"Unsupported reasoning_effort 'high'. Supported types are xhigh (default), medium, and low."}}"#;
        assert_eq!(
            format_reasoning_effort_error_hint(raw).as_deref(),
            Some("Supported reasoning_effort values detected from server: low, medium, xhigh")
        );
    }

    #[tokio::test]
    async fn live_probe_detects_qwen_efforts_and_chat_template_off_strategy() {
        let app = Router::new().route(
            "/v1/chat/completions",
            post(|Json(body): Json<Value>| async move {
                if let Some(effort) = body.get("reasoning_effort").and_then(Value::as_str) {
                    return match effort {
                        "low" | "medium" | "xhigh" => (
                            StatusCode::OK,
                            Json(json!({
                                "choices": [{
                                    "message": {
                                        "content": "2",
                                        "reasoning_content": "thinking..."
                                    }
                                }]
                            })),
                        ),
                        "none" => (
                            StatusCode::OK,
                            // Simulate a gateway that ignores reasoning_effort=none and keeps thinking ON
                            Json(json!({
                                "choices": [{
                                    "message": {
                                        "content": "2",
                                        "reasoning_content": "still thinking"
                                    }
                                }]
                            })),
                        ),
                        other => (
                            StatusCode::BAD_REQUEST,
                            Json(json!({
                                "error": {
                                    "message": format!(
                                        "Unsupported reasoning_effort '{other}'. Supported types are xhigh (default), medium, and low."
                                    )
                                }
                            })),
                        ),
                    };
                }
                if body.pointer("/chat_template_kwargs/enable_thinking") == Some(&Value::Bool(false))
                {
                    return (
                        StatusCode::OK,
                        Json(json!({
                            "choices": [{
                                "message": {
                                    "content": "2",
                                    "reasoning_content": ""
                                }
                            }]
                        })),
                    );
                }
                // Default request thinks by default
                (
                    StatusCode::OK,
                    Json(json!({
                        "choices": [{
                            "message": {
                                "content": "2",
                                "reasoning_content": "default thought"
                            }
                        }]
                    })),
                )
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let result = probe_model_reasoning_capabilities(
            ProbeModelReasoningRequest {
                base_url: format!("http://{addr}/v1"),
                api_key: Some("test-key".to_string()),
                format: Some("openai".to_string()),
                model_id: "qwen-3.8-27b".to_string(),
                custom_headers: None,
            },
            None,
        )
        .await;

        server.abort();

        assert_eq!(result.model_id, "qwen-3.8-27b");
        assert_eq!(
            result.supported_reasoning_efforts,
            vec!["none", "low", "medium", "xhigh"]
        );
        assert_eq!(
            result.reasoning_off_strategy.as_deref(),
            Some("chat_template_kwargs_disable")
        );
        assert_eq!(result.default_thinking_enabled, Some(true));
        assert_eq!(result.detected_via, "error_whitelist");
        assert!(result.error_hint.is_none());
    }
}
