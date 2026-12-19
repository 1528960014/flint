//! Native Google Gemini GenerateContent wire adapter
//! (`POST {api_base}/models/{model}:streamGenerateContent?alt=sse`).
//!
//! Native transcript format: Gemini `contents` array (`{ "role": "user" | "model", "parts": [...] }`).
//! Preserves `thought: true` blocks and `thoughtSignature` fields verbatim across tool loops so
//! Gemini 2.5 / 3 / 4 reasoning continuity and implicit/explicit context caching stay intact.

use std::collections::HashSet;
use std::time::Instant;

use eventsource_stream::Eventsource;
use serde_json::{json, Map, Value};

use crate::pricing::TurnUsage;
use crate::providers::{
    apply_custom_headers, encode_and_trace,
    ExtractedToolCall, ModelHttpPool,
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

/// 2.5 uses token budgets; 3.x uses levels (not all models accept MEDIUM
/// or MINIMAL). Unknown/non-text models keep their native defaults.
fn thinking_config_for_effort(
    model: &str,
    effort: Option<&str>,
    max_output: Option<u32>,
) -> Option<Value> {
    let model = crate::pricing::base_model(model);
    let eff = effort?.trim().to_ascii_lowercase();
    let off = matches!(eff.as_str(), "off" | "none");
    if ["image", "tts", "audio", "live"]
        .iter()
        .any(|s| model.contains(s))
    {
        return None;
    }
    if model.starts_with("gemini-2.5-pro") || model.starts_with("gemini-2.5-flash") {
        let pro = model.starts_with("gemini-2.5-pro");
        let min = if pro {
            128
        } else if model.contains("flash-lite") && !off {
            512
        } else {
            0
        };
        let max = max_output
            .unwrap_or(u32::MAX)
            .min(if pro { 32768 } else { 24576 });
        if max < min {
            return None;
        }
        let budget = match eff.as_str() {
            "off" | "none" => min,
            "minimal" => min.max(128),
            "low" => 2048,
            "medium" => 8192,
            "high" => 16384,
            "max" | "xhigh" => max,
            _ => return None,
        };
        return Some(json!({"includeThoughts": !off, "thinkingBudget": budget.min(max)}));
    }
    let flash = model.starts_with("gemini-3-flash") || model.starts_with("gemini-3.1-flash");
    let pro_31 = model.starts_with("gemini-3.1-pro");
    if !flash && !pro_31 && !model.starts_with("gemini-3-pro") {
        return None;
    }
    let level = match eff.as_str() {
        "none" | "off" | "minimal" if flash => "MINIMAL",
        "none" | "off" | "minimal" | "low" => "LOW",
        "medium" if flash || pro_31 => "MEDIUM",
        "medium" => "LOW",
        "high" | "xhigh" | "max" => "HIGH",
        _ => return None,
    };
    Some(json!({"includeThoughts": !off, "thinkingLevel": level}))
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
    let raw_parts = resp.output.as_array().cloned().unwrap_or_default();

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
            let cut = resp.status == ResponseStatus::Incomplete
                || resp.refusal.is_some()
                || fc.contains_key("partialArgs")
                || fc.get("willContinue") == Some(&Value::Bool(true));
            calls.push(ExtractedToolCall::checked(
                &encoded_id,
                &name,
                super::WireArguments::Object(fc.get("args")),
                cut,
            ));
            // Ensure the persisted functionCall carries the same raw_id for deterministic pairing.
            let mut stored_part = obj.clone();
            if let Some(stored_fc) = stored_part
                .get_mut("functionCall")
                .and_then(Value::as_object_mut)
            {
                if !stored_fc.get("args").is_some_and(Value::is_object) {
                    stored_fc.insert("args".into(), json!({}));
                }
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
    let count = |key: &str| u.get(key).and_then(Value::as_u64);
    let input = count("promptTokenCount");
    let cached = count("cachedContentTokenCount");
    let candidates = count("candidatesTokenCount");
    let thoughts = count("thoughtsTokenCount");
    let output = candidates.unwrap_or(0).saturating_add(thoughts.unwrap_or(0));
    TurnUsage {
        total_tokens: count("totalTokenCount").or_else(|| {
            input.or(candidates).or(thoughts).map(|_| input.unwrap_or(0).saturating_add(output))
        }),
        cached_tokens_available: cached.is_some(),
        input_tokens: input.unwrap_or(0),
        cached_tokens: cached.unwrap_or(0),
        cache_write_tokens: 0,
        output_tokens: output,
        reasoning_tokens: thoughts.unwrap_or(0),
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
                    append_text_in_place(last, txt);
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
                append_text_in_place(last, txt);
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

/// Append `txt` to a Gemini part's `"text"` string in place (`O(1)` amortized).
fn append_text_in_place(part: &mut Map<String, Value>, txt: &str) {
    if let Some(Value::String(existing)) = part.get_mut("text") {
        existing.push_str(txt);
    } else {
        part.insert("text".to_string(), Value::String(txt.to_string()));
    }
}

#[derive(Default)]
struct GeminiReply {
    parts: Vec<Value>,
    usage: TurnUsage,
    model: Option<String>,
    finish: Option<String>,
    in_reasoning: bool,
}

impl GeminiReply {
    /// Consume either a unary response or one complete SSE data frame.
    fn ingest(
        &mut self,
        chunk: Value,
        headers: &reqwest::header::HeaderMap,
        on_stream: &mut (dyn FnMut(StreamEvent) + Send),
    ) -> Result<bool, ProviderError> {
        if let Some(err) = chunk.get("error").filter(|v| !v.is_null()) {
            let body = chunk.to_string();
            return Err(ProviderError::StreamFailure {
                code: err
                    .get("status")
                    .and_then(Value::as_str)
                    .or_else(|| err.get("code").and_then(Value::as_str))
                    .map(str::to_owned),
                retry_after_s: super::transport::retry_hint(headers, &body),
                body,
            });
        }
        if let Some(model) = chunk.get("modelVersion").and_then(Value::as_str) {
            self.model = Some(model.to_owned());
        }
        if chunk.get("usageMetadata").is_some_and(Value::is_object) {
            self.usage = parse_usage(&chunk);
        }
        if self.finish.is_some() {
            return Ok(false);
        } // metadata-only footer
        let candidate = chunk.pointer("/candidates/0");
        if let Some(reason) = candidate
            .and_then(|c| c.get("finishReason"))
            .or_else(|| chunk.pointer("/promptFeedback/blockReason"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && !s.ends_with("_UNSPECIFIED"))
        {
            if matches!(reason, "MALFORMED_FUNCTION_CALL" | "UNEXPECTED_TOOL_CALL") {
                return Err(ProviderError::StreamInterrupted(format!(
                    "Gemini rejected the tool call ({reason}); it was not run"
                )));
            }
            self.finish = Some(reason.into());
        }
        let mut progress = self.finish.is_some();
        if let Some(parts) = candidate
            .and_then(|c| c.pointer("/content/parts"))
            .and_then(Value::as_array)
        {
            for part in parts {
                if let Some(fc) = part.get("functionCall") {
                    if fc.get("partialArgs").is_some()
                        || fc.get("willContinue").and_then(Value::as_bool) == Some(true)
                    {
                        return Err(ProviderError::StreamInterrupted("Gemini returned partial function arguments instead of a complete args object; tool was not run".into()));
                    }
                }
                progress |= part.get("functionCall").is_some()
                    || part.get("thoughtSignature").is_some()
                    || part
                        .get("text")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.is_empty());
                push_stream_part(
                    &mut self.parts,
                    part.clone(),
                    &mut self.in_reasoning,
                    on_stream,
                );
            }
        }
        Ok(progress)
    }

    fn complete(
        self,
        started: Instant,
        on_stream: &mut (dyn FnMut(StreamEvent) + Send),
    ) -> Result<NormalizedResponse, ProviderError> {
        let reason = self.finish.ok_or_else(|| {
            ProviderError::StreamInterrupted("Gemini reply ended before finishReason".into())
        })?;
        if self.in_reasoning {
            on_stream(StreamEvent::ReasoningPartDone);
        }
        on_stream(StreamEvent::Completed);
        let incomplete = reason == "MAX_TOKENS";
        Ok(NormalizedResponse {
            output: Value::Array(self.parts),
            usage: self.usage,
            model: self.model,
            status: if incomplete {
                ResponseStatus::Incomplete
            } else {
                ResponseStatus::Completed
            },
            incomplete_details: incomplete.then(|| json!({"reason": reason})),
            refusal: (!incomplete && reason != "STOP").then(|| json!({"reason": reason})),
            stop_reason: Some(reason),
            input_transformations: None,
            latency_s: started.elapsed().as_secs_f64(),
        })
    }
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
    if let Some(tc) = thinking_config_for_effort(
        &ctx.cfg.model,
        ctx.cfg.reasoning_effort.as_deref(),
        ctx.cfg.max_output_tokens,
    )
    .filter(|_| ctx.cfg.catalog_request.is_none())
    {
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

async fn post_contents(
    ctx: &mut SendContext<'_>,
    http: &mut ModelHttpPool,
    url: &str,
) -> Result<reqwest::Response, ProviderError> {
    let mut body = build_request_body(ctx);
    super::apply_catalog_request(ctx, &mut body)?;
    let wire_bytes = encode_and_trace(ctx, &mut body, "contents", &[])?;
    drop(body);

    let client = http.client(ctx.cfg, url)?;
    let mut req = client
        .post(url)
        .header("Content-Type", "application/json")
        .header(
            "Accept",
            if ctx.cfg.stream {
                "text/event-stream"
            } else {
                "application/json"
            },
        );

    let has_custom_key = ctx.cfg.custom_headers.keys().any(|k| {
        k.eq_ignore_ascii_case("x-goog-api-key") || k.eq_ignore_ascii_case("authorization")
    });
    if !has_custom_key {
        if let Some(key) = ctx.api_key.filter(|k| !k.trim().is_empty()) {
            req = req.header("x-goog-api-key", key);
        }
    }
    req = apply_custom_headers(req, ctx.cfg);

    super::transport::send_http(req.body(wire_bytes), url, ctx).await
}

pub(crate) async fn send_with_pool(
    ctx: &mut SendContext<'_>,
    http: &mut ModelHttpPool,
) -> Result<NormalizedResponse, ProviderError> {
    let started = Instant::now();
    let url = ctx.cfg.model_endpoint_url();
    let resp = super::openai_responses::continuation::post(
        ctx,
        http,
        &url,
        "contents",
        None,
        |ctx, http, url, _| Box::pin(post_contents(ctx, http, url)),
    )
    .await?;
    let headers = resp.headers().clone();
    let mut reply = GeminiReply::default();
    if !super::transport::is_sse(&headers, ctx.cfg.stream) {
        let parsed = super::transport::read_json(resp, ctx).await?;
        reply.ingest(parsed, &headers, ctx.on_stream)?;
    } else {
        let mut body = Box::pin(super::transport::sse_bytes(resp));
        let mut stream = (&mut body).eventsource();
        let mut watchdog = StreamWatchdog::from_config(ctx.cfg);
        let mut footer_deadline = None;
        loop {
            let Some(ev) = super::transport::next_sse(
                &mut stream,
                &mut watchdog,
                &ctx.cancel,
                footer_deadline,
                &mut ctx.on_stream,
            )
            .await?
            else {
                break;
            };
            let data = ev.data.trim();
            if data.is_empty() {
                continue;
            }
            if data == "[DONE]" {
                break;
            }
            if reply.ingest(super::transport::sse_json(data)?, &headers, ctx.on_stream)? {
                watchdog.mark_progress();
            }
            if reply.finish.is_some() {
                footer_deadline
                    .get_or_insert_with(|| tokio::time::Instant::now() + super::SSE_TAIL_TIMEOUT);
            }
        }
        if reply.finish.is_some() {
            drop(stream);
            http.finish_sse_body(body, &ctx.cancel);
        }
    }
    reply.complete(started, ctx.on_stream)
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

    #[test]
    fn push_stream_part_coalesces_thought_and_text_deltas_in_place() {
        let mut parts = Vec::new();
        let mut in_reasoning = false;
        let mut events = Vec::new();
        let mut on_stream = |ev: StreamEvent| events.push(ev);
        push_stream_part(
            &mut parts,
            json!({ "thought": true, "text": "step 1 " }),
            &mut in_reasoning,
            &mut on_stream,
        );
        push_stream_part(
            &mut parts,
            json!({ "thought": true, "text": "step 2", "thoughtSignature": "sig-1" }),
            &mut in_reasoning,
            &mut on_stream,
        );
        push_stream_part(
            &mut parts,
            json!({ "text": "hello " }),
            &mut in_reasoning,
            &mut on_stream,
        );
        push_stream_part(
            &mut parts,
            json!({ "text": "world" }),
            &mut in_reasoning,
            &mut on_stream,
        );
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0]["text"], "step 1 step 2");
        assert_eq!(parts[0]["thoughtSignature"], "sig-1");
        assert_eq!(parts[1]["text"], "hello world");
    }
}
