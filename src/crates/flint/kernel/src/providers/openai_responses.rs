//! OpenAI Responses API adapter (`POST {api_base}/responses`).
//!
//! Native transcript format: the `input` item array (`message`, `reasoning`, `function_call`,
//! `function_call_output`). Sends `prompt_cache_key`, `session_id` affinity header, `store: false`,
//! `include: ["reasoning.encrypted_content"]`, and strips item `id`s on send to avoid pooled
//! connection rejections.

use std::collections::HashSet;
use std::time::Instant;

use eventsource_stream::Eventsource;
use serde_json::{json, Map, Value};

use crate::pricing::TurnUsage;
use crate::providers::{
    ExtractedToolCall, ModelHttpPool, NormalizedResponse, ProviderError, ResponseStatus,
    SendContext, StreamEvent, StreamWatchdog,
};
use crate::transcript::IMAGE_REMOVED_MARKER;

/// A Responses handle may also be carried by compatibility gateways in another
/// protocol's extras or affinity headers. Recover at the HTTP boundary, before
/// any reply body is consumed or stream/tool event can have escaped.
pub(super) mod continuation {
    use crate::providers::{ModelHttpPool, ProviderError, SendContext};
    use serde_json::Value;
    use std::hash::{DefaultHasher, Hash, Hasher};
    use std::sync::OnceLock;

    const BODY_IDS: &[&str] = &[
        "previous_response_id",
        "thread_id",
        "conversation",
        "conversation_id",
        "session_id",
        "prompt_cache_key",
    ];
    const HEADER_IDS: &[&str] = &[
        "x-thread-id",
        "thread-id",
        "thread_id",
        "x-conversation-id",
        "x-session-id",
        "session-id",
        "session_id",
        "x-previous-response-id",
    ];
    // SendContext already owns a per-session, per-route set of rejected wire
    // settings. Namespace this entry separately from real optional field names.
    const STALE: &str = "\0flint/stale-continuation/";

    fn id_header(name: &str) -> Option<&'static str> {
        HEADER_IDS
            .iter()
            .copied()
            .find(|h| h.eq_ignore_ascii_case(name.trim()))
    }

    struct Binding {
        stamp: String,
        previous_response: bool,
    }

    /// Fingerprint only the identifiers actually configured for this POST, not
    /// request inputs, auth or routing headers. A newly supplied ID can be used.
    fn binding(ctx: &SendContext<'_>, affinity: Option<&'static str>) -> Option<Binding> {
        let mut ids = Vec::new();
        if let Some(header) = affinity.filter(|_| !ctx.session_id.is_empty()) {
            ids.push((header, ctx.session_id));
        }
        if let Some(extra) = &ctx.cfg.request_extra {
            for &name in BODY_IDS {
                let Some(value) = extra.get(name) else {
                    continue;
                };
                let id = if name == "conversation" && value.is_object() {
                    value.get("id").and_then(Value::as_str)
                } else {
                    value.as_str()
                };
                if let Some(id) = id.filter(|id| !id.trim().is_empty()) {
                    ids.push((name, id));
                }
            }
        }
        for (name, value) in &ctx.cfg.custom_headers {
            if let Some(key) = id_header(name).filter(|_| !value.trim().is_empty()) {
                ids.push((key, value));
            }
        }
        if ids.is_empty() {
            return None;
        }
        ids.sort_unstable();
        let previous_response = ids
            .iter()
            .any(|(key, _)| matches!(*key, "previous_response_id" | "x-previous-response-id"));
        let mut hash = DefaultHasher::new();
        ctx.session_id.hash(&mut hash);
        ids.hash(&mut hash);
        Some(Binding {
            stamp: format!("{STALE}{:016x}", hash.finish()),
            previous_response,
        })
    }

    fn rejected(err: &ProviderError, binding: &Binding) -> bool {
        let ProviderError::HttpStatus {
            status: 400, body, ..
        } = err
        else {
            return false;
        };
        // Inspect the diagnostic, never an echoed JSON input/transcript.
        let doc = serde_json::from_str::<Value>(body).ok();
        let detail = doc.as_ref().map(|v| {
            let v = v.as_array().and_then(|a| a.first()).unwrap_or(v);
            v.get("error").unwrap_or(v)
        });
        let message = detail.map_or(body.as_str(), |v| {
            v.as_str()
                .or_else(|| {
                    ["message", "detail", "error_description"]
                        .iter()
                        .find_map(|k| v.get(k)?.as_str())
                })
                .unwrap_or("")
        });
        let code = detail
            .and_then(|v| v.get("code").or_else(|| v.get("type")))
            .and_then(Value::as_str)
            .unwrap_or("")
            .replace('_', " ");
        static DIAG: OnceLock<regex::Regex> = OnceLock::new();
        let re = DIAG.get_or_init(|| {
            regex::Regex::new(
                r#"(?ix)
            \b(?P<prefix>unknown|expired|invalid|no\s+such)\s+['"]?
              (?P<after>previous[\s_-]response|thread|conversation)(?P<aid>[\s_-]id)?\b
            |
            \b(?P<before>previous[\s_-]response|thread|conversation)(?P<bid>[\s_-]id)?\b['"]?
              (?:\s+(?:with\s+id\s+)?['"][^'"\r\n]+['"])?
              \s*[:=]?\s*(?:(?:is|was|has(?:\s+been)?)\s+)?
              (?P<suffix>not[\s_-]found|expired|unknown|invalid|does\s+not\s+exist)\b
        "#,
            )
            .expect("valid stale continuation diagnostic")
        });
        for text in [code.as_str(), message] {
            if let Some(caps) = re.captures(text) {
                // "invalid conversation" can be a payload/role validation error;
                // only "invalid ... ID" unambiguously diagnoses a bad handle.
                if caps
                    .name("prefix")
                    .or_else(|| caps.name("suffix"))
                    .is_some_and(|verb| verb.as_str().eq_ignore_ascii_case("invalid"))
                    && caps.name("aid").or_else(|| caps.name("bid")).is_none()
                {
                    continue;
                }
                if let Some(target) = caps.name("after").or_else(|| caps.name("before")) {
                    return !target.as_str().to_ascii_lowercase().starts_with("previous")
                        || binding.previous_response;
                }
            }
        }
        // Some Responses endpoints put the field only in error.param.
        let message = message.to_ascii_lowercase();
        binding.previous_response
            && detail.and_then(|v| v.get("param")).and_then(Value::as_str)
                == Some("previous_response_id")
            && ["not found", "expired", "does not exist"]
                .iter()
                .any(|reason| message.contains(reason))
    }

    // A POST borrows a short-lived (possibly sanitized) context. The explicit
    // Send future keeps provider calls spawnable on the host's worker runtime.
    type SendPost<T> =
        for<'s, 'ctx> fn(
            &'s mut SendContext<'ctx>,
            &'s mut ModelHttpPool,
            &'s str,
            Option<&'static str>,
        ) -> futures_util::future::BoxFuture<'s, Result<T, ProviderError>>;

    /// Call the native adapter's projection/POST again from ctx.items, *not*
    /// from the failed body's possibly incremental input. No engine retry budget
    /// or second stream is involved. If the clean POST fails, return its error.
    pub(in crate::providers) async fn post<T>(
        ctx: &mut SendContext<'_>,
        http: &mut ModelHttpPool,
        url: &str,
        items_key: &'static str,
        affinity: Option<&'static str>,
        send: SendPost<T>,
    ) -> Result<T, ProviderError> {
        let Some(binding) = binding(ctx, affinity) else {
            return send(ctx, http, url, affinity).await;
        };
        if !ctx.unsupported_reasoning_fields.contains(&binding.stamp) {
            match send(ctx, http, url, affinity).await {
                Err(err) if rejected(&err, &binding) => {
                    tracing::info!(provider = %ctx.cfg.provider, "Remote continuation expired; replaying local transcript");
                    ctx.unsupported_reasoning_fields
                        .retain(|key| !key.starts_with(STALE));
                    ctx.unsupported_reasoning_fields.insert(binding.stamp);
                }
                result => return result,
            }
        }
        if ctx.cancel.is_cancelled() {
            return Err(ProviderError::Cancelled);
        }
        // Do not mutate the local session identity or persisted user config.
        let mut cfg = ctx.cfg.clone();
        cfg.prompt_cache_key = false;
        cfg.custom_headers
            .retain(|name, _| id_header(name).is_none());
        if let Some(extra) = &mut cfg.request_extra {
            extra.retain(|name, _| name != items_key && !BODY_IDS.contains(&name.as_str()));
        }
        let mut clean = SendContext {
            cfg: &cfg,
            prompt: ctx.prompt,
            items: ctx.items,
            tools: ctx.tools,
            session_id: ctx.session_id,
            api_key: ctx.api_key,
            request_ends: ctx.request_ends,
            no_stream_options: ctx.no_stream_options,
            unsupported_reasoning_fields: ctx.unsupported_reasoning_fields,
            cancel: ctx.cancel.clone(),
            before_send: ctx.before_send,
            on_stream: ctx.on_stream,
        };
        send(&mut clean, http, url, None).await
    }
}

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
                        json!(it
                            .get("role")
                            .and_then(Value::as_str)
                            .unwrap_or("assistant")),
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
                    let call = ExtractedToolCall::checked(
                        it.get("call_id").and_then(Value::as_str).unwrap_or(""),
                        it.get("name").and_then(Value::as_str).unwrap_or(""),
                        super::WireArguments::Encoded(it.get("arguments")),
                        resp.status == ResponseStatus::Incomplete
                            || resp.refusal.is_some()
                            || it
                                .get("status")
                                .and_then(Value::as_str)
                                .is_some_and(|s| s != "completed"),
                    );
                    if call.invalid.is_some() {
                        obj.insert("arguments".into(), json!("{}"));
                    }
                    kept.push(Value::Object(obj));
                    calls.push(call);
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
    body.insert(
        "include".to_string(),
        json!(["reasoning.encrypted_content"]),
    );
    body.insert("stream".to_string(), json!(ctx.cfg.stream));

    if ctx.cfg.catalog_request.is_none() && !matches!(effort, "off" | "none") {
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
    let input = u.get("input_tokens").and_then(Value::as_u64);
    let output = u.get("output_tokens").and_then(Value::as_u64);
    let cached = in_details.get("cached_tokens").and_then(Value::as_u64);
    TurnUsage {
        total_tokens: u.get("total_tokens").and_then(Value::as_u64).or_else(|| {
            input.or(output).map(|_| input.unwrap_or(0).saturating_add(output.unwrap_or(0)))
        }),
        cached_tokens_available: cached.is_some(),
        input_tokens: input.unwrap_or(0),
        cached_tokens: cached.unwrap_or(0),
        cache_write_tokens: in_details
            .get("cache_write_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        output_tokens: output.unwrap_or(0),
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
    super::Provider::new(crate::config::ProviderKind::OpenAiResponses)
        .send(ctx)
        .await
}

pub(super) async fn send_with_pool(
    ctx: &mut SendContext<'_>,
    http: &mut ModelHttpPool,
) -> Result<NormalizedResponse, ProviderError> {
    let t0 = Instant::now();
    let url = ctx.cfg.model_endpoint_url();
    let affinity = ctx.cfg.prompt_cache_key.then_some("session_id");
    let resp = continuation::post(
        ctx,
        http,
        &url,
        "input",
        affinity,
        |ctx, http, url, affinity| {
            let body = build_request_body(ctx);
            Box::pin(super::openai_compat::post(
                ctx, http, url, body, "input", affinity,
            ))
        },
    )
    .await?;
    let headers = resp.headers().clone();
    if !super::transport::is_sse(&headers, ctx.cfg.stream) {
        let parsed = super::transport::read_json(resp, ctx).await?;
        let checked = super::transport::check_reply(parsed, &headers, |d| {
            matches!(
                d.get("status").and_then(Value::as_str),
                Some("completed" | "incomplete")
            ) && d.get("output").is_some_and(Value::is_array)
        })?;
        return Ok(normalize_final_response(
            checked,
            t0.elapsed().as_secs_f64(),
        ));
    }

    let mut watchdog = StreamWatchdog::from_config(ctx.cfg);
    let mut body = Box::pin(super::transport::sse_bytes(resp));
    let mut stream = (&mut body).eventsource();
    let mut done_items = std::collections::BTreeMap::new();
    let mut pending_calls = HashSet::new();
    let mut final_resp: Option<Value> = None;

    loop {
        let Some(ev) = super::transport::next_sse(
            &mut stream,
            &mut watchdog,
            &ctx.cancel,
            None,
            &mut ctx.on_stream,
        )
        .await?
        else {
            break;
        };
        let data_trimmed = ev.data.trim();
        if data_trimmed.is_empty() {
            continue;
        }
        if data_trimmed == "[DONE]" {
            watchdog.mark_tool_input_done();
            break;
        }
        let d = super::transport::sse_json(data_trimmed)?;
        let kind = d
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or(ev.event.as_str());

        let index = d
            .get("output_index")
            .and_then(Value::as_u64)
            .map(|i| i as usize)
            .unwrap_or(done_items.len());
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
                pending_calls.insert(index);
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
                    pending_calls.insert(index);
                    watchdog.mark_tool_input_progress();
                } else {
                    watchdog.mark_progress();
                }
            }
            "response.output_item.done" => {
                watchdog.mark_tool_input_done();
                (ctx.on_stream)(StreamEvent::OutputItemDone);
                if let Some(item) = d.get("item").filter(|v| v.is_object()) {
                    if item.get("type").and_then(Value::as_str) == Some("function_call") {
                        pending_calls.remove(&index);
                    }
                    done_items.insert(index, item.clone());
                }
            }
            "response.completed" | "response.incomplete" => {
                watchdog.mark_tool_input_done();
                let mut fin = d.get("response").cloned().unwrap_or_else(|| json!({}));
                if !fin.is_object() {
                    return Err(ProviderError::StreamInterrupted(
                        "invalid terminal response object".into(),
                    ));
                }
                if kind == "response.incomplete" || fin.get("status").is_none() {
                    fin["status"] = json!(if kind == "response.incomplete" {
                        "incomplete"
                    } else {
                        "completed"
                    });
                }
                // The terminal snapshot is authoritative. Some relays omit its output
                // and instead send complete output_item.done frames.
                if fin
                    .get("output")
                    .is_none_or(|o| o.as_array().is_some_and(Vec::is_empty))
                    && !done_items.is_empty()
                {
                    fin["output"] = Value::Array(done_items.into_values().collect());
                }
                if pending_calls.iter().any(|&i: &usize| {
                    fin.get("output")
                        .and_then(|o| o.get(i))
                        .and_then(|it| it.get("type"))
                        .and_then(Value::as_str)
                        != Some("function_call")
                }) {
                    return Err(ProviderError::StreamInterrupted(
                        "terminal response omitted an unfinished function call".into(),
                    ));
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
                let code = err
                    .get("code")
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                let body = json!({ "error": err }).to_string();
                let retry_after_s = super::transport::retry_hint(&headers, &body);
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
                let retry_after_s = super::transport::retry_hint(&headers, data_trimmed);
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
    let checked = super::transport::check_reply(fin, &headers, |d| {
        matches!(
            d.get("status").and_then(Value::as_str),
            Some("completed" | "incomplete")
        ) && d.get("output").is_some_and(Value::is_array)
    })?;
    (ctx.on_stream)(StreamEvent::Completed);
    Ok(normalize_final_response(
        checked,
        t0.elapsed().as_secs_f64(),
    ))
}
