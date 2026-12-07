//! Native Google Gemini GenerateContent wire adapter
//! (`POST {api_base}/models/{model}:streamGenerateContent?alt=sse`).
//!
//! Native transcript format: Gemini `contents` array (`{ "role": "user" | "model", "parts": [...] }`).
//! Preserves `thought: true` blocks and `thoughtSignature` fields verbatim across tool loops so
//! Gemini 2.5 / 3 / 4 reasoning continuity and implicit/explicit context caching stay intact.

use std::collections::HashSet;
use std::time::Instant;

use eventsource_stream::Eventsource;
use futures_util::StreamExt;
use serde_json::{json, Map, Value};

use crate::pricing::TurnUsage;
use crate::providers::{
    apply_custom_headers, check_json_reply, classify_reqwest_error, encode_and_trace,
    parse_retry_after, parse_retry_after_ms_from_body, ExtractedToolCall, ModelHttpPool,
    NormalizedResponse, ProviderError, ResponseStatus, SendContext, StreamEvent, StreamWatchdog,
};
use crate::transcript::{parse_data_url, IMAGE_REMOVED_MARKER};

/// Resolve the Gemini REST endpoint URL for streaming or unary calls.
pub fn resolve_gemini_url(
    explicit_request_url: Option<&str>,
    api_base: &str,
    model: &str,
    stream: bool,
) -> String {
    if let Some(req) = explicit_request_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if stream && req.contains("streamGenerateContent") && !req.contains("alt=sse") {
            let sep = if req.contains('?') { '&' } else { '?' };
            return format!("{req}{sep}alt=sse");
        }
        return req.to_string();
    }

    let trimmed = api_base.trim().trim_end_matches('/');
    let base = if trimmed.is_empty() {
        "https://generativelanguage.googleapis.com/v1beta".to_string()
    } else if trimmed.ends_with("/v1beta") || trimmed.ends_with("/v1") {
        trimmed.to_string()
    } else {
        format!("{trimmed}/v1beta")
    };

    let model_slug = model.trim().trim_start_matches("models/");
    if stream {
        format!("{base}/models/{model_slug}:streamGenerateContent?alt=sse")
    } else {
        format!("{base}/models/{model_slug}:generateContent")
    }
}

/// Strip JSON Schema keys rejected by Gemini's `functionDeclarations` validator
/// (such as `additionalProperties` and `$schema`).
fn sanitize_gemini_schema(schema: &Value) -> Value {
    match schema {
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map {
                if matches!(k.as_str(), "additionalProperties" | "$schema" | "$id") {
                    continue;
                }
                out.insert(k.clone(), sanitize_gemini_schema(v));
            }
            Value::Object(out)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(sanitize_gemini_schema).collect()),
        other => other.clone(),
    }
}

fn format_gemini_tools(tools: &[Value]) -> Option<Value> {
    if tools.is_empty() {
        return None;
    }
    let mut decls = Vec::with_capacity(tools.len());
    for t in tools {
        let name = t.get("name").and_then(Value::as_str).unwrap_or("");
        if name.is_empty() {
            continue;
        }
        let mut decl = Map::new();
        decl.insert("name".to_string(), json!(name));
        if let Some(desc) = t.get("description").and_then(Value::as_str) {
            decl.insert("description".to_string(), json!(desc));
        }
        if let Some(params) = t.get("parameters") {
            decl.insert("parameters".to_string(), sanitize_gemini_schema(params));
        }
        decls.push(Value::Object(decl));
    }
    if decls.is_empty() {
        None
    } else {
        Some(json!([{ "functionDeclarations": decls }]))
    }
}

fn thinking_config_for_effort(effort: Option<&str>) -> Option<Value> {
    let eff = effort.map(str::trim).filter(|s| !s.is_empty())?;
    match eff.to_ascii_lowercase().as_str() {
        "off" | "none" => Some(json!({ "thinkingBudget": 0 })),
        "low" => Some(json!({ "includeThoughts": true, "thinkingBudget": 2048 })),
        "medium" => Some(json!({ "includeThoughts": true, "thinkingBudget": 8192 })),
        "high" => Some(json!({ "includeThoughts": true, "thinkingBudget": 16384 })),
        "xhigh" | "max" => Some(json!({ "includeThoughts": true, "thinkingBudget": 32768 })),
        _ => None,
    }
}

pub fn user_message(parts: &[Value]) -> Value {
    let mut out = Vec::new();
    for p in parts {
        if let Some(obj) = p.as_object() {
            let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
            match kind {
                "input_text" | "text" => {
                    if let Some(t) = obj.get("text").and_then(Value::as_str) {
                        if !t.is_empty() {
                            out.push(json!({ "text": t }));
                        }
                    }
                }
                "input_image" => {
                    if let Some((mime, data)) = obj
                        .get("image_url")
                        .and_then(Value::as_str)
                        .and_then(parse_data_url)
                    {
                        out.push(json!({
                            "inlineData": { "mimeType": mime, "data": data }
                        }));
                    }
                }
                _ if obj.contains_key("text") || obj.contains_key("inlineData") => {
                    out.push(p.clone());
                }
                _ => {}
            }
        }
    }
    if out.is_empty() {
        out.push(json!({ "text": "" }));
    }
    json!({ "role": "user", "parts": out })
}

pub fn append_note(items: &mut Vec<Value>, text: &str) {
    if let Some(last) = items.last_mut() {
        if last.get("role").and_then(Value::as_str) == Some("user") {
            if let Some(parts) = last.get_mut("parts").and_then(Value::as_array_mut) {
                parts.push(json!({ "text": text }));
                return;
            }
        }
    }
    items.push(json!({ "role": "user", "parts": [{ "text": text }] }));
}

/// Build a native Gemini `functionResponse` item.
///
/// When `call_id` encodes `"name::id"` (emitted by `digest`), both `name` and `id` are populated;
/// otherwise `name` defaults to `"tool"` and `id` preserves `call_id`.
pub fn tool_result(call_id: &str, output: &str) -> Value {
    let (name, id) = split_gemini_call_id(call_id);
    tool_result_named(id, name, output)
}

pub fn tool_result_named(call_id: &str, tool_name: &str, output: &str) -> Value {
    let mut fr = json!({
        "name": tool_name,
        "response": { "output": output }
    });
    if !call_id.is_empty() {
        fr["id"] = json!(call_id);
    }
    json!({
        "role": "user",
        "parts": [{ "functionResponse": fr }]
    })
}

fn encode_gemini_call_id(name: &str, raw_id: &str) -> String {
    if raw_id.contains("::") {
        raw_id.to_string()
    } else {
        format!("{name}::{raw_id}")
    }
}

fn split_gemini_call_id(call_id: &str) -> (&str, &str) {
    if let Some((name, id)) = call_id.split_once("::") {
        (name, id)
    } else {
        ("tool", call_id)
    }
}

pub fn digest(
    resp: &NormalizedResponse,
    keep_reasoning: bool,
) -> (Vec<Value>, Vec<ExtractedToolCall>, String) {
    let raw_parts = resp
        .output
        .as_array()
        .cloned()
        .unwrap_or_default();

    let mut kept_parts = Vec::new();
    let mut calls = Vec::new();
    let mut reply = String::new();
    let mut call_seq = 0usize;

    for part in raw_parts {
        let Some(obj) = part.as_object() else {
            continue;
        };
        let is_thought = obj.get("thought").and_then(Value::as_bool) == Some(true);
        if is_thought {
            if keep_reasoning {
                kept_parts.push(part);
            }
            continue;
        }
        if let Some(txt) = obj.get("text").and_then(Value::as_str) {
            if !txt.is_empty() {
                reply.push_str(txt);
            }
            kept_parts.push(part);
        } else if let Some(fc) = obj.get("functionCall").and_then(Value::as_object) {
            call_seq += 1;
            let name = fc
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let raw_id = fc
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(|| format!("gcall_{call_seq}"));
            let encoded_id = encode_gemini_call_id(&name, &raw_id);
            let arguments = fc
                .get("args")
                .map(|v| serde_json::to_string(v).unwrap_or_else(|_| "{}".to_string()))
                .unwrap_or_else(|| "{}".to_string());
            calls.push(ExtractedToolCall {
                call_id: encoded_id,
                name,
                arguments,
                invalid: None,
            });
            // Ensure the persisted functionCall carries the same raw_id for deterministic pairing.
            let mut stored_part = obj.clone();
            if let Some(stored_fc) = stored_part
                .get_mut("functionCall")
                .and_then(Value::as_object_mut)
            {
                stored_fc
                    .entry("id".to_string())
                    .or_insert_with(|| json!(raw_id));
            }
            kept_parts.push(Value::Object(stored_part));
        } else {
            kept_parts.push(part);
        }
    }

    let items = if kept_parts.is_empty() {
        Vec::new()
    } else {
        vec![json!({ "role": "model", "parts": kept_parts })]
    };

    (items, calls, reply)
}

pub fn open_calls(items: &[Value]) -> Vec<String> {
    let mut called: Vec<String> = Vec::new();
    let mut answered: HashSet<String> = HashSet::new();

    for it in items {
        let Some(parts) = it.get("parts").and_then(Value::as_array) else {
            continue;
        };
        for p in parts {
            if let Some(fc) = p.get("functionCall").and_then(Value::as_object) {
                let name = fc.get("name").and_then(Value::as_str).unwrap_or("tool");
                if let Some(id) = fc.get("id").and_then(Value::as_str) {
                    called.push(encode_gemini_call_id(name, id));
                }
            }
            if let Some(fr) = p.get("functionResponse").and_then(Value::as_object) {
                let name = fr.get("name").and_then(Value::as_str).unwrap_or("tool");
                if let Some(id) = fr.get("id").and_then(Value::as_str) {
                    answered.insert(encode_gemini_call_id(name, id));
                }
            }
        }
    }

    called
        .into_iter()
        .filter(|id| !answered.contains(id))
        .collect()
}

pub fn pair_calls(items: &mut Vec<Value>, error_text: &str) -> usize {
    let missing = open_calls(items);
    let count = missing.len();
    for cid in missing {
        items.push(tool_result(&cid, error_text));
    }
    count
}

pub fn strip_images(items: &mut [Value]) -> usize {
    let mut removed = 0usize;
    for item in items.iter_mut() {
        if let Some(parts) = item.get_mut("parts").and_then(Value::as_array_mut) {
            for part in parts.iter_mut() {
                if part.get("inlineData").is_some() || part.get("inline_data").is_some() {
                    *part = json!({ "text": IMAGE_REMOVED_MARKER });
                    removed += 1;
                }
            }
        }
    }
    removed
}

pub fn strip_reasoning(items: &mut Vec<Value>) -> usize {
    let mut removed = 0usize;
    for item in items.iter_mut() {
        if let Some(parts) = item.get_mut("parts").and_then(Value::as_array_mut) {
            let before = parts.len();
            parts.retain(|p| p.get("thought").and_then(Value::as_bool) != Some(true));
            removed += before - parts.len();
            for p in parts.iter_mut() {
                if let Some(obj) = p.as_object_mut() {
                    if obj.remove("thoughtSignature").is_some()
                        || obj.remove("thought_signature").is_some()
                    {
                        removed += 1;
                    }
                }
            }
        }
    }
    items.retain(|it| {
        it.get("parts")
            .and_then(Value::as_array)
            .is_none_or(|p| !p.is_empty())
    });
    removed
}

fn parse_usage(val: &Value) -> TurnUsage {
    let Some(u) = val.get("usageMetadata").and_then(Value::as_object) else {
        return TurnUsage::default();
    };
    let input = u
        .get("promptTokenCount")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cached = u
        .get("cachedContentTokenCount")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let candidates = u
        .get("candidatesTokenCount")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let thoughts = u
        .get("thoughtsTokenCount")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    TurnUsage {
        input_tokens: input,
        cached_tokens: cached,
        cache_write_tokens: 0,
        output_tokens: candidates.saturating_add(thoughts),
        reasoning_tokens: thoughts,
        reported_cost_usd: None,
    }
}

/// Merge adjacent text/thought parts from streaming deltas while preserving `thoughtSignature`
/// and keeping `functionCall` parts distinct.
fn push_stream_part(
    parts: &mut Vec<Value>,
    incoming: Value,
    in_reasoning: &mut bool,
    on_stream: &mut (dyn FnMut(StreamEvent) + Send),
) {
    let Some(obj) = incoming.as_object() else {
        return;
    };
    let is_thought = obj.get("thought").and_then(Value::as_bool) == Some(true);
    let sig = obj
        .get("thoughtSignature")
        .or_else(|| obj.get("thought_signature"))
        .and_then(Value::as_str);

    if is_thought {
        if !*in_reasoning {
            *in_reasoning = true;
            on_stream(StreamEvent::ReasoningPartAdded);
        }
        if let Some(txt) = obj.get("text").and_then(Value::as_str) {
            if !txt.is_empty() {
                on_stream(StreamEvent::ReasoningDelta(txt.to_string()));
            }
        }
        if let Some(last) = parts.last_mut().and_then(Value::as_object_mut) {
            if last.get("thought").and_then(Value::as_bool) == Some(true)
                && last.get("thoughtSignature").is_none()
            {
                if let Some(txt) = obj.get("text").and_then(Value::as_str) {
                    let prev = last.get("text").and_then(Value::as_str).unwrap_or("");
                    last.insert("text".to_string(), json!(format!("{prev}{txt}")));
                }
                if let Some(s) = sig {
                    last.insert("thoughtSignature".to_string(), json!(s));
                }
                return;
            }
        }
        parts.push(incoming);
        return;
    }

    if *in_reasoning {
        *in_reasoning = false;
        on_stream(StreamEvent::ReasoningPartDone);
    }

    if let Some(txt) = obj.get("text").and_then(Value::as_str) {
        if !txt.is_empty() {
            on_stream(StreamEvent::TextDelta(txt.to_string()));
        }
        if let Some(last) = parts.last_mut().and_then(Value::as_object_mut) {
            if last.get("thought").and_then(Value::as_bool) != Some(true)
                && last.get("text").is_some()
                && last.get("functionCall").is_none()
                && last.get("thoughtSignature").is_none()
            {
                let prev = last.get("text").and_then(Value::as_str).unwrap_or("");
                last.insert("text".to_string(), json!(format!("{prev}{txt}")));
                if let Some(s) = sig {
                    last.insert("thoughtSignature".to_string(), json!(s));
                }
                return;
            }
        }
        parts.push(incoming);
        return;
    }

    // FunctionCall or other structured part (preserving any attached thoughtSignature).
    parts.push(incoming);
}

fn build_request_body(ctx: &SendContext<'_>) -> Value {
    let mut body = Map::new();
    if !ctx.prompt.trim().is_empty() {
        body.insert(
            "systemInstruction".to_string(),
            json!({ "parts": [{ "text": ctx.prompt }] }),
        );
    }
    body.insert("contents".to_string(), Value::Array(ctx.items.to_vec()));
    if let Some(tools) = format_gemini_tools(ctx.tools) {
        body.insert("tools".to_string(), tools);
    }

    let mut gen_cfg = Map::new();
    if let Some(max_out) = ctx.cfg.max_output_tokens {
        gen_cfg.insert("maxOutputTokens".to_string(), json!(max_out));
    }
    if let Some(tc) = thinking_config_for_effort(ctx.cfg.reasoning_effort.as_deref()) {
        gen_cfg.insert("thinkingConfig".to_string(), tc);
    }
    if !gen_cfg.is_empty() {
        body.insert("generationConfig".to_string(), Value::Object(gen_cfg));
    }
    if let Some(extra) = &ctx.cfg.request_extra {
        for (k, v) in extra {
            body.insert(k.clone(), v.clone());
        }
    }
    Value::Object(body)
}

pub(crate) async fn send_with_pool(
    ctx: &mut SendContext<'_>,
    http: &mut ModelHttpPool,
) -> Result<NormalizedResponse, ProviderError> {
    let model = ctx.cfg.deployment_model();
    let url = resolve_gemini_url(
        ctx.cfg.request_url.as_deref(),
        &ctx.cfg.api_base,
        &model,
        ctx.cfg.stream,
    );
    let body = build_request_body(ctx);
    let wire_bytes = encode_and_trace(ctx, body, "contents", &[])?;

    let client = http.client(ctx.cfg, &url)?;
    let mut req = client
        .post(&url)
        .header("Content-Type", "application/json")
        .header("Accept", if ctx.cfg.stream { "text/event-stream" } else { "application/json" });

    let has_custom_key = ctx.cfg.custom_headers.keys().any(|k| {
        k.eq_ignore_ascii_case("x-goog-api-key") || k.eq_ignore_ascii_case("authorization")
    });
    if !has_custom_key {
        if let Some(key) = ctx.api_key.filter(|k| !k.trim().is_empty()) {
            req = req.header("x-goog-api-key", key);
        }
    }
    req = apply_custom_headers(req, ctx.cfg);

    let started = Instant::now();
    let resp = tokio::select! {
        _ = ctx.cancel.cancelled() => return Err(ProviderError::Cancelled),
        res = req.body(wire_bytes).send() => res.map_err(|err| classify_reqwest_error(&err, &url))?,
    };

    let status = resp.status();
    let headers = resp.headers().clone();
    if !status.is_success() {
        let retry_after = parse_retry_after(&headers);
        let text = resp.text().await.unwrap_or_default();
        let retry_after = retry_after.or_else(|| parse_retry_after_ms_from_body(&text));
        return Err(ProviderError::HttpStatus {
            status: status.as_u16(),
            body: text,
            retry_after_s: retry_after,
        });
    }

    if !ctx.cfg.stream {
        let text = resp
            .text()
            .await
            .map_err(|e| ProviderError::StreamInterrupted(e.to_string()))?;
        let parsed: Value = serde_json::from_str(&text)
            .map_err(|err| ProviderError::StreamInterrupted(format!("invalid JSON reply: {err}")))?;
        let val = check_json_reply(parsed, |v| {
            v.get("candidates")
                .and_then(Value::as_array)
                .is_some_and(|c| !c.is_empty())
        })?;
        let usage = parse_usage(&val);
        let candidate = val
            .get("candidates")
            .and_then(Value::as_array)
            .and_then(|c| c.first());
        let finish_reason = candidate
            .and_then(|c| c.get("finishReason"))
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let raw_parts = candidate
            .and_then(|c| c.get("content"))
            .and_then(|c| c.get("parts"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut parts = Vec::new();
        let mut in_reasoning = false;
        for p in raw_parts {
            push_stream_part(&mut parts, p, &mut in_reasoning, ctx.on_stream);
        }
        if in_reasoning {
            (ctx.on_stream)(StreamEvent::ReasoningPartDone);
        }
        (ctx.on_stream)(StreamEvent::Completed);
        let resp_status = if finish_reason.as_deref() == Some("MAX_TOKENS") {
            ResponseStatus::Incomplete
        } else {
            ResponseStatus::Completed
        };
        return Ok(NormalizedResponse {
            output: Value::Array(parts),
            usage,
            model: val
                .get("modelVersion")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            status: resp_status,
            stop_reason: finish_reason,
            incomplete_details: None,
            refusal: None,
            input_transformations: None,
            latency_s: started.elapsed().as_secs_f64(),
        });
    }

    let mut stream = resp.bytes_stream().eventsource();
    let mut watchdog = StreamWatchdog::from_config(ctx.cfg);
    let mut parts: Vec<Value> = Vec::new();
    let mut usage = TurnUsage::default();
    let mut finish_reason: Option<String> = None;
    let mut model_version: Option<String> = None;
    let mut in_reasoning = false;

    loop {
        let deadline = watchdog.next_deadline();
        let next_item = tokio::select! {
            _ = ctx.cancel.cancelled() => return Err(ProviderError::Cancelled),
            _ = tokio::time::sleep_until(deadline) => return Err(watchdog.timeout_error()),
            item = stream.next() => item,
        };
        let Some(event) = next_item else {
            break;
        };
        let event = match event {
            Ok(ev) => ev,
            Err(err) => return Err(ProviderError::StreamInterrupted(err.to_string())),
        };
        let data = event.data.trim();
        if data.is_empty() || data == "[DONE]" {
            continue;
        }
        let Ok(chunk) = serde_json::from_str::<Value>(data) else {
            continue;
        };
        if let Some(err_obj) = chunk.get("error") {
            let code = err_obj
                .get("status")
                .or_else(|| err_obj.get("code"))
                .and_then(Value::as_str)
                .map(ToString::to_string);
            return Err(ProviderError::StreamFailure {
                code,
                body: data.to_string(),
                retry_after_s: parse_retry_after_ms_from_body(data),
            });
        }
        watchdog.mark_progress();
        if let Some(mv) = chunk.get("modelVersion").and_then(Value::as_str) {
            model_version = Some(mv.to_string());
        }
        let chunk_usage = parse_usage(&chunk);
        if chunk_usage.input_tokens > 0
            || chunk_usage.output_tokens > 0
            || chunk_usage.cached_tokens > 0
        {
            usage = chunk_usage;
        }
        if let Some(cand) = chunk
            .get("candidates")
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
        {
            if let Some(fr) = cand.get("finishReason").and_then(Value::as_str) {
                if !fr.is_empty() {
                    finish_reason = Some(fr.to_string());
                }
            }
            if let Some(cand_parts) = cand
                .get("content")
                .and_then(|c| c.get("parts"))
                .and_then(Value::as_array)
            {
                for p in cand_parts {
                    push_stream_part(&mut parts, p.clone(), &mut in_reasoning, ctx.on_stream);
                }
            }
        }
    }

    if in_reasoning {
        (ctx.on_stream)(StreamEvent::ReasoningPartDone);
    }
    (ctx.on_stream)(StreamEvent::Completed);

    let resp_status = if finish_reason.as_deref() == Some("MAX_TOKENS") {
        ResponseStatus::Incomplete
    } else {
        ResponseStatus::Completed
    };

    Ok(NormalizedResponse {
        output: Value::Array(parts),
        usage,
        model: model_version,
        status: resp_status,
        stop_reason: finish_reason,
        incomplete_details: None,
        refusal: None,
        input_transformations: None,
        latency_s: started.elapsed().as_secs_f64(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_gemini_stream_and_unary_urls() {
        assert_eq!(
            resolve_gemini_url(
                None,
                "https://generativelanguage.googleapis.com",
                "gemini-2.5-pro",
                true
            ),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse"
        );
        assert_eq!(
            resolve_gemini_url(
                None,
                "https://generativelanguage.googleapis.com/v1beta/",
                "models/gemini-3-flash",
                false
            ),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash:generateContent"
        );
        assert_eq!(
            resolve_gemini_url(
                Some("https://proxy.example/v1beta/models/g:streamGenerateContent"),
                "https://ignored",
                "g",
                true
            ),
            "https://proxy.example/v1beta/models/g:streamGenerateContent?alt=sse"
        );
    }

    #[test]
    fn sanitizes_additional_properties_from_tool_schemas() {
        let tools = vec![json!({
            "type": "function",
            "name": "bash",
            "description": "Run shell",
            "parameters": {
                "type": "object",
                "properties": { "command": { "type": "string" } },
                "required": ["command"],
                "additionalProperties": false
            }
        })];
        let formatted = format_gemini_tools(&tools).unwrap();
        let params = &formatted[0]["functionDeclarations"][0]["parameters"];
        assert!(params.get("additionalProperties").is_none());
        assert_eq!(params["properties"]["command"]["type"], "string");
    }

    #[test]
    fn digest_preserves_thought_signatures_and_pairs_function_calls() {
        let resp = NormalizedResponse {
            output: json!([
                { "thought": true, "text": "let me check", "thoughtSignature": "sig_abc" },
                { "functionCall": { "name": "bash", "args": { "command": "ls" } }, "thoughtSignature": "sig_fc" }
            ]),
            usage: TurnUsage::default(),
            model: Some("gemini-3-pro".into()),
            status: ResponseStatus::Completed,
            stop_reason: Some("STOP".into()),
            incomplete_details: None,
            refusal: None,
            input_transformations: None,
            latency_s: 0.1,
        };
        let (mut items, calls, reply) = digest(&resp, true);
        assert!(reply.is_empty());
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].name, "bash");
        assert_eq!(items[0]["parts"][0]["thoughtSignature"], "sig_abc");
        assert_eq!(items[0]["parts"][1]["thoughtSignature"], "sig_fc");

        assert_eq!(open_calls(&items), vec![calls[0].call_id.clone()]);
        assert_eq!(pair_calls(&mut items, "interrupted"), 1);
        assert!(open_calls(&items).is_empty());
    }
}
