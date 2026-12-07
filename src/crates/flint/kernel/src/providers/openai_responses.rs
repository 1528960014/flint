//! OpenAI Responses API adapter (`POST {api_base}/responses`).
//!
//! Native transcript format: the `input` item array (`message`, `reasoning`, `function_call`,
//! `function_call_output`). Sends `prompt_cache_key`, `session_id` affinity header, `store: false`,
//! `include: ["reasoning.encrypted_content"]`, and strips item `id`s on send to avoid pooled
//! connection rejections.

use std::collections::HashSet;
use std::time::Instant;

use eventsource_stream::Eventsource;
use futures_util::StreamExt;
use serde_json::{json, Map, Value};

use crate::pricing::TurnUsage;
use crate::providers::{
    apply_custom_headers, check_json_reply, classify_reqwest_error, encode_and_trace,
    format_session_uuid, parse_retry_after, parse_retry_after_ms_from_body, resolve_endpoint_url,
    ExtractedToolCall, ModelHttpPool, NormalizedResponse, ProviderError, ResponseStatus,
    SendContext, StreamEvent, StreamWatchdog,
};
use crate::transcript::IMAGE_REMOVED_MARKER;

pub fn user_message(parts: &[Value]) -> Value {
    json!({
        "type": "message",
        "role": "user",
        "content": parts
    })
}

pub fn append_note(items: &mut Vec<Value>, text: &str) {
    items.push(json!({
        "type": "message",
        "role": "developer",
        "content": [{ "type": "input_text", "text": text }]
    }));
}

pub fn tool_result(call_id: &str, output: &str) -> Value {
    json!({
        "type": "function_call_output",
        "call_id": call_id,
        "output": output
    })
}

pub fn open_calls(items: &[Value]) -> Vec<String> {
    let answered: HashSet<&str> = items
        .iter()
        .filter(|it| it.get("type").and_then(Value::as_str) == Some("function_call_output"))
        .filter_map(|it| it.get("call_id").and_then(Value::as_str))
        .collect();
    items
        .iter()
        .filter(|it| it.get("type").and_then(Value::as_str) == Some("function_call"))
        .filter_map(|it| it.get("call_id").and_then(Value::as_str))
        .filter(|id| !answered.contains(*id))
        .map(ToString::to_string)
        .collect()
}

pub fn pair_calls(items: &mut Vec<Value>, error_text: &str) -> usize {
    let have: HashSet<String> = items
        .iter()
        .filter(|it| it.get("type").and_then(Value::as_str) == Some("function_call_output"))
        .filter_map(|it| it.get("call_id").and_then(Value::as_str).map(ToString::to_string))
        .collect();
    let mut out = Vec::with_capacity(items.len());
    let mut pending: Vec<String> = Vec::new();
    let mut added = 0usize;

    for it in items.iter() {
        let kind = it.get("type").and_then(Value::as_str).unwrap_or("");
        if !pending.is_empty() && !matches!(kind, "function_call" | "function_call_output") {
            for cid in pending.drain(..) {
                out.push(tool_result(&cid, error_text));
                added += 1;
            }
        }
        out.push(it.clone());
        if kind == "function_call" {
            if let Some(cid) = it.get("call_id").and_then(Value::as_str) {
                if !have.contains(cid) {
                    pending.push(cid.to_string());
                }
            }
        }
    }
    for cid in pending {
        out.push(tool_result(&cid, error_text));
        added += 1;
    }
    *items = out;
    added
}

pub fn strip_images(items: &mut [Value]) -> usize {
    let mut removed = 0usize;
    for it in items.iter_mut() {
        if let Some(content) = it.get_mut("content").and_then(Value::as_array_mut) {
            for part in content.iter_mut() {
                if part.get("type").and_then(Value::as_str) == Some("input_image") {
                    *part = json!({"type": "input_text", "text": IMAGE_REMOVED_MARKER});
                    removed += 1;
                }
            }
        }
    }
    removed
}

pub fn strip_reasoning(items: &mut Vec<Value>) -> usize {
    let before = items.len();
    items.retain(|it| it.get("type").and_then(Value::as_str) != Some("reasoning"));
    before.saturating_sub(items.len())
}

fn extract_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|p| {
                let obj = p.as_object()?;
                let kind = obj.get("type").and_then(Value::as_str)?;
                if matches!(kind, "text" | "output_text") {
                    obj.get("text").and_then(Value::as_str)
                } else {
                    None
                }
            })
            .collect(),
        _ => String::new(),
    }
}

pub fn digest(
    resp: &NormalizedResponse,
    keep_reasoning: bool,
) -> (Vec<Value>, Vec<ExtractedToolCall>, String) {
    let mut kept = Vec::new();
    let mut calls = Vec::new();
    let mut reply_text = String::new();

    if let Some(output) = resp.output.as_array() {
        for it in output {
            let kind = it.get("type").and_then(Value::as_str).unwrap_or("");
            match kind {
                "reasoning" => {
                    let has_encrypted = it
                        .get("encrypted_content")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.is_empty());
                    if keep_reasoning && has_encrypted {
                        let mut obj = Map::new();
                        for k in ["type", "id", "summary", "encrypted_content", "content"] {
                            if let Some(v) = it.get(k) {
                                obj.insert(k.to_string(), v.clone());
                            }
                        }
                        kept.push(Value::Object(obj));
                    }
                }
                "message" if it.get("role").and_then(Value::as_str) == Some("user") => {
                    kept.push(it.clone());
                }
                "message" => {
                    let mut obj = Map::new();
                    obj.insert("type".to_string(), json!("message"));
                    obj.insert(
                        "role".to_string(),
                        json!(it.get("role").and_then(Value::as_str).unwrap_or("assistant")),
                    );
                    if let Some(id) = it.get("id") {
                        obj.insert("id".to_string(), id.clone());
                    }
                    obj.insert(
                        "content".to_string(),
                        it.get("content").cloned().unwrap_or_else(|| json!([])),
                    );
                    kept.push(Value::Object(obj));
                    reply_text.push_str(&extract_text(it.get("content")));
                }
                "function_call" => {
                    let mut obj = Map::new();
                    for k in ["type", "id", "call_id", "name", "arguments"] {
                        if let Some(v) = it.get(k) {
                            obj.insert(k.to_string(), v.clone());
                        }
                    }
                    kept.push(Value::Object(obj));
                    calls.push(ExtractedToolCall {
                        call_id: it
                            .get("call_id")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                        name: it
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                        arguments: it
                            .get("arguments")
                            .and_then(Value::as_str)
                            .unwrap_or("{}")
                            .to_string(),
                        invalid: None,
                    });
                }
                _ => {
                    kept.push(it.clone());
                }
            }
        }
    }

    (kept, calls, reply_text)
}

/// Filter and sanitize transcript items for transmission (strip item `id`s and unsigned reasoning).
pub fn build_request_body(ctx: &SendContext<'_>) -> Value {
    let mut wire_items = Vec::with_capacity(ctx.items.len());
    for it in ctx.items {
        if it.get("type").and_then(Value::as_str) == Some("reasoning") {
            let has_enc = it
                .get("encrypted_content")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty());
            if !has_enc {
                continue;
            }
        }
        let kind = it.get("type").and_then(Value::as_str).unwrap_or("");
        if matches!(kind, "message" | "reasoning" | "function_call") {
            if let Some(map) = it.as_object() {
                let mut cloned = map.clone();
                cloned.remove("id");
                wire_items.push(Value::Object(cloned));
                continue;
            }
        }
        wire_items.push(it.clone());
    }

    let image_budget = crate::image_budget::ImageBudgetConfig::from_freehand_config(ctx.cfg);
    crate::image_budget::project_wire_images(
        &mut wire_items,
        crate::config::ProviderKind::OpenAiResponses,
        ctx.prompt,
        ctx.tools,
        &image_budget,
    );

    let effort = ctx
        .cfg
        .reasoning_effort
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("medium");

    let mut body = Map::new();
    body.insert("model".to_string(), json!(ctx.cfg.deployment_model()));
    body.insert("instructions".to_string(), json!(ctx.prompt));
    body.insert("input".to_string(), Value::Array(wire_items));
    body.insert("tools".to_string(), Value::Array(ctx.tools.to_vec()));
    body.insert(
        "parallel_tool_calls".to_string(),
        json!(ctx.cfg.parallel_tool_calls),
    );
    body.insert("store".to_string(), json!(false));
    body.insert("include".to_string(), json!(["reasoning.encrypted_content"]));
    body.insert("stream".to_string(), json!(ctx.cfg.stream));

    if !matches!(effort, "off" | "none") {
        let mut reasoning = Map::new();
        reasoning.insert("effort".to_string(), json!(effort));
        if let Some(summary) = ctx
            .cfg
            .reasoning_summary
            .as_deref()
            .filter(|s| !s.trim().is_empty())
        {
            reasoning.insert("summary".to_string(), json!(summary));
        }
        body.insert("reasoning".to_string(), Value::Object(reasoning));
    }
    if let Some(tier) = ctx.cfg.service_tier.as_deref().filter(|s| !s.is_empty()) {
        body.insert("service_tier".to_string(), json!(tier));
    }
    if ctx.cfg.prompt_cache_key {
        body.insert("prompt_cache_key".to_string(), json!(ctx.session_id));
    }
    if let Some(max_out) = ctx.cfg.max_output_tokens {
        body.insert("max_output_tokens".to_string(), json!(max_out));
    }
    if let Some(extra) = &ctx.cfg.request_extra {
        for (k, v) in extra {
            body.insert(k.clone(), v.clone());
        }
    }
    Value::Object(body)
}

fn parse_usage(raw: &Value) -> TurnUsage {
    let u = raw.get("usage").unwrap_or(&Value::Null);
    let in_details = u.get("input_tokens_details").unwrap_or(&Value::Null);
    let out_details = u.get("output_tokens_details").unwrap_or(&Value::Null);
    TurnUsage {
        input_tokens: u.get("input_tokens").and_then(Value::as_u64).unwrap_or(0),
        cached_tokens: in_details
            .get("cached_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        cache_write_tokens: in_details
            .get("cache_write_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        output_tokens: u.get("output_tokens").and_then(Value::as_u64).unwrap_or(0),
        reasoning_tokens: out_details
            .get("reasoning_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        reported_cost_usd: u.get("cost_usd").and_then(Value::as_f64),
    }
}

fn normalize_final_response(raw: Value, latency_s: f64) -> NormalizedResponse {
    let status = if raw.get("status").and_then(Value::as_str) == Some("incomplete") {
        ResponseStatus::Incomplete
    } else {
        ResponseStatus::Completed
    };
    let output = raw.get("output").cloned().unwrap_or_else(|| json!([]));
    let refusal = raw.get("refusal").cloned().filter(|v| !v.is_null());
    NormalizedResponse {
        usage: parse_usage(&raw),
        model: raw.get("model").and_then(Value::as_str).map(ToString::to_string),
        status,
        stop_reason: raw
            .get("stop_reason")
            .and_then(Value::as_str)
            .map(ToString::to_string),
        incomplete_details: raw
            .get("incomplete_details")
            .cloned()
            .filter(|v| !v.is_null()),
        refusal,
        input_transformations: None,
        output,
        latency_s,
    }
}

pub async fn send(ctx: &mut SendContext<'_>) -> Result<NormalizedResponse, ProviderError> {
    send_with_pool(ctx, &mut ModelHttpPool::default()).await
}

pub(super) async fn send_with_pool(
    ctx: &mut SendContext<'_>,
    http: &mut ModelHttpPool,
) -> Result<NormalizedResponse, ProviderError> {
    let t0 = Instant::now();
    let api_base = if ctx.cfg.api_base.trim().is_empty() {
        "https://api.openai.com/v1"
    } else {
        ctx.cfg.api_base.as_str()
    };
    let url = resolve_endpoint_url(ctx.cfg.request_url.as_deref(), api_base, "/responses");
    let body = build_request_body(ctx);

    let wire_bytes = encode_and_trace(ctx, body, "input", &[])?;

    let client = http.client(ctx.cfg, &url)?;

    let mut req = client
        .post(&url)
        .header("Content-Type", "application/json")
        .header("Accept", "text/event-stream, application/json");
    if let Some(key) = ctx.api_key {
        req = req.header("Authorization", format!("Bearer {key}"));
    }
    if ctx.cfg.prompt_cache_key {
        req = req.header("session_id", format_session_uuid(ctx.session_id));
    }
    req = apply_custom_headers(req, ctx.cfg);
    req = req.body(wire_bytes);

    let resp = tokio::select! {
        biased;
        _ = ctx.cancel.cancelled() => return Err(ProviderError::Cancelled),
        res = req.send() => res.map_err(|e| classify_reqwest_error(&e, &url))?,
    };

    let status = resp.status().as_u16();
    let headers = resp.headers().clone();
    if status >= 400 {
        let retry_after_s = parse_retry_after(&headers);
        let err_body = tokio::select! {
            biased;
            _ = ctx.cancel.cancelled() => return Err(ProviderError::Cancelled),
            text = resp.text() => text.unwrap_or_default(),
        };
        return Err(ProviderError::HttpStatus {
            status,
            body: err_body,
            retry_after_s,
        });
    }

    let ctype = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let is_sse = ctype.contains("event-stream") || (ctx.cfg.stream && !ctype.contains("json"));

    if !is_sse {
        let text = tokio::select! {
            biased;
            _ = ctx.cancel.cancelled() => return Err(ProviderError::Cancelled),
            t = resp.text() => t.map_err(|e| ProviderError::StreamInterrupted(e.to_string()))?,
        };
        let parsed: Value = serde_json::from_str(&text)
            .map_err(|e| ProviderError::StreamInterrupted(format!("invalid JSON reply: {e}")))?;
        let checked = check_json_reply(parsed, |d| {
            matches!(
                d.get("status").and_then(Value::as_str),
                Some("completed" | "incomplete")
            ) && d.get("output").map(Value::is_array).unwrap_or(true)
        })?;
        return Ok(normalize_final_response(checked, t0.elapsed().as_secs_f64()));
    }

    let mut watchdog = StreamWatchdog::from_config(ctx.cfg);
    let mut body = Box::pin(resp.bytes_stream());
    let mut stream = (&mut body).eventsource();
    let mut done_items: Vec<(usize, Value)> = Vec::new();
    let mut final_resp: Option<Value> = None;

    loop {
        if let Some(err) = watchdog.check_expired() {
            return Err(err);
        }
        let next = tokio::select! {
            biased;
            _ = ctx.cancel.cancelled() => return Err(ProviderError::Cancelled),
            item = tokio::time::timeout_at(watchdog.next_deadline(), stream.next()) => {
                match item {
                    Ok(v) => v,
                    Err(_) => return Err(watchdog.timeout_error()),
                }
            }
        };
        let Some(ev) = next else {
            break;
        };
        let ev = ev.map_err(|e| ProviderError::StreamInterrupted(format!("SSE read error: {e}")))?;
        let data_trimmed = ev.data.trim();
        if data_trimmed.is_empty() {
            continue;
        }
        if data_trimmed == "[DONE]" {
            watchdog.mark_tool_input_done();
            break;
        }
        let Ok(d) = serde_json::from_str::<Value>(data_trimmed) else {
            continue;
        };
        let kind = d
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or(ev.event.as_str());

        match kind {
            "response.output_text.delta" => {
                if let Some(delta) = d.get("delta").and_then(Value::as_str) {
                    if !delta.is_empty() {
                        watchdog.mark_progress();
                        (ctx.on_stream)(StreamEvent::TextDelta(delta.to_string()));
                    }
                }
            }
            "response.reasoning_summary_part.added" => {
                watchdog.mark_progress();
                (ctx.on_stream)(StreamEvent::ReasoningPartAdded);
            }
            "response.reasoning_summary_text.delta" => {
                if let Some(delta) = d.get("delta").and_then(Value::as_str) {
                    if !delta.is_empty() {
                        watchdog.mark_progress();
                        (ctx.on_stream)(StreamEvent::ReasoningDelta(delta.to_string()));
                    }
                }
            }
            "response.reasoning_summary_part.done" => {
                watchdog.mark_progress();
                (ctx.on_stream)(StreamEvent::ReasoningPartDone);
            }
            "response.function_call_arguments.delta" => {
                if d.get("delta")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty())
                {
                    watchdog.mark_tool_input_progress();
                }
            }
            "response.function_call_arguments.done" => {
                watchdog.mark_tool_input_done();
            }
            "response.output_item.added" => {
                if d.get("item")
                    .and_then(|it| it.get("type"))
                    .and_then(Value::as_str)
                    == Some("function_call")
                {
                    watchdog.mark_tool_input_progress();
                } else {
                    watchdog.mark_progress();
                }
            }
            "response.output_item.done" => {
                watchdog.mark_tool_input_done();
                (ctx.on_stream)(StreamEvent::OutputItemDone);
                if let Some(item) = d.get("item").filter(|v| v.is_object()) {
                    let idx = d
                        .get("output_index")
                        .and_then(Value::as_u64)
                        .map(|u| u as usize)
                        .unwrap_or(done_items.len());
                    done_items.push((idx, item.clone()));
                }
            }
            "response.completed" | "response.incomplete" => {
                watchdog.mark_tool_input_done();
                (ctx.on_stream)(StreamEvent::Completed);
                let mut fin = d.get("response").cloned().unwrap_or_else(|| json!({}));
                if !done_items.is_empty() {
                    done_items.sort_by_key(|(idx, _)| *idx);
                    fin["output"] = Value::Array(done_items.into_iter().map(|(_, it)| it).collect());
                }
                final_resp = Some(fin);
                break;
            }
            "response.failed" => {
                let err = d
                    .get("response")
                    .and_then(|r| r.get("error"))
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                let code = err.get("code").and_then(Value::as_str).map(ToString::to_string);
                let body = json!({ "error": err }).to_string();
                let retry_after_s =
                    parse_retry_after_ms_from_body(&body).or_else(|| parse_retry_after(&headers));
                return Err(ProviderError::StreamFailure {
                    code,
                    body,
                    retry_after_s,
                });
            }
            "error" => {
                let code = d
                    .get("code")
                    .or_else(|| d.get("error").and_then(|e| e.get("code")))
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                let retry_after_s = parse_retry_after_ms_from_body(data_trimmed)
                    .or_else(|| parse_retry_after(&headers));
                return Err(ProviderError::StreamFailure {
                    code,
                    body: data_trimmed.to_string(),
                    retry_after_s,
                });
            }
            _ => {}
        }
    }

    if final_resp.is_some() {
        drop(stream);
        http.finish_sse_body(body, &ctx.cancel);
    }

    let Some(fin) = final_resp else {
        return Err(ProviderError::StreamInterrupted(
            "the stream ended before response.completed".to_string(),
        ));
    };
    let checked = check_json_reply(fin, |d| {
        matches!(
            d.get("status").and_then(Value::as_str),
            Some("completed" | "incomplete")
        ) && d.get("output").map(Value::is_array).unwrap_or(true)
    })?;
    Ok(normalize_final_response(checked, t0.elapsed().as_secs_f64()))
}
