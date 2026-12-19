//! Anthropic Messages API adapter (`POST {api_base}/v1/messages`).
//!
//! Native transcript format: `messages` array (`role: "user" | "assistant" | "system"`),
//! preserving `thinking` blocks + cryptographic signatures and `redacted_thinking` untouched.
//!
//! Implements FreeHand's exact prompt-caching strategy:
//! - top-level `cache_control: {"type": "ephemeral"}`
//! - rolling 3-endpoint `cache_points` across recent `request_ends` so mid-tail edits keep
//!   the long prefix cached at read pricing instead of re-writing the entire prefix
//! - on-wire `materialize_images` for local `{"type": "image", "path": "..."}` blocks
//! - adaptive thinking + `output_config.effort` for modern Claude models

use std::collections::{BTreeMap, HashSet};
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Instant;

use base64::Engine;
use eventsource_stream::Eventsource;
use regex::Regex;
use serde_json::{json, Map, Value};

use crate::pricing::TurnUsage;
use crate::providers::{
    apply_custom_headers, encode_and_trace,
    ExtractedToolCall,
    ModelHttpPool, NormalizedResponse, ProviderError, ResponseStatus, SendContext, StreamEvent,
    StreamWatchdog,
};
use crate::transcript::{parse_data_url, sniff_image_mime, IMAGE_REMOVED_MARKER};

const MAX_TOKENS_MODERN: u32 = 128_000;
const MAX_TOKENS_LEGACY: u32 = 64_000;
const CACHE_BREAKPOINTS: usize = 4;

const SYSTEM_MESSAGE_MODELS: &[&str] = &[
    "claude-opus-5-5",
    "claude-opus-5",
    "claude-opus-4-8",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
    "claude-fable-5-2",
    "claude-fable-5-1",
    "claude-fable-5",
    "claude-mythos",
];

const NO_ADAPTIVE_THINKING: &[&str] = &[
    "claude-haiku-4-5",
    "claude-sonnet-4-5",
    "claude-opus-4-5",
    "claude-opus-4-1",
    "claude-opus-4-0",
    "claude-sonnet-4-0",
    "claude-3",
];

pub fn claude_name(model: &str) -> &str {
    if let Some(pos) = model.find("claude-") {
        &model[pos..]
    } else {
        model
    }
}

pub fn takes_mid_conversation_system(model: &str) -> bool {
    let low = claude_name(model).to_ascii_lowercase();
    if SYSTEM_MESSAGE_MODELS.iter().any(|p| low.starts_with(p)) {
        return true;
    }
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^claude-(?:opus|sonnet|haiku|fable)-(?:[6-9]|\d{2,})").expect("valid regex")
    })
    .is_match(&low)
}

pub fn is_legacy_non_adaptive(model: &str) -> bool {
    let low = claude_name(model).to_ascii_lowercase();
    NO_ADAPTIVE_THINKING.iter().any(|p| low.starts_with(p))
}

pub fn user_message(parts: &[Value]) -> Value {
    let mut content = Vec::with_capacity(parts.len());
    for p in parts {
        if p.get("type").and_then(Value::as_str) == Some("input_image") {
            if let Some((media, data)) = p
                .get("image_url")
                .and_then(Value::as_str)
                .and_then(parse_data_url)
            {
                content.push(json!({
                    "type": "image",
                    "source": { "type": "base64", "media_type": media, "data": data }
                }));
                continue;
            }
        }
        content.push(json!({
            "type": "text",
            "text": p.get("text").and_then(Value::as_str).unwrap_or("")
        }));
    }
    json!({ "role": "user", "content": content })
}

pub fn append_note(items: &mut Vec<Value>, model: &str, text: &str) {
    let supports_system = takes_mid_conversation_system(model);
    if supports_system {
        if let Some(last) = items.last_mut() {
            if last.get("role").and_then(Value::as_str) == Some("system") {
                if let Some(existing) = last.get("content").and_then(Value::as_str) {
                    last["content"] = Value::String(format!("{existing}\n{text}"));
                    return;
                }
            }
            if last.get("role").and_then(Value::as_str) == Some("user") {
                items.push(json!({ "role": "system", "content": text }));
                return;
            }
        }
    }
    items.push(json!({
        "role": "user",
        "content": [{ "type": "text", "text": text }]
    }));
}

pub fn tool_result(call_id: &str, output: &str) -> Value {
    json!({
        "role": "user",
        "content": [{
            "type": "tool_result",
            "tool_use_id": call_id,
            "content": output
        }]
    })
}

pub fn open_calls(items: &[Value]) -> Vec<String> {
    let mut answered = HashSet::new();
    for it in items {
        if it.get("role").and_then(Value::as_str) == Some("user") {
            if let Some(blocks) = it.get("content").and_then(Value::as_array) {
                for b in blocks {
                    if b.get("type").and_then(Value::as_str) == Some("tool_result") {
                        if let Some(id) = b.get("tool_use_id").and_then(Value::as_str) {
                            answered.insert(id.to_string());
                        }
                    }
                }
            }
        }
    }
    let mut missing = Vec::new();
    for it in items {
        if it.get("role").and_then(Value::as_str) == Some("assistant") {
            if let Some(blocks) = it.get("content").and_then(Value::as_array) {
                for b in blocks {
                    if b.get("type").and_then(Value::as_str) == Some("tool_use") {
                        if let Some(id) = b.get("id").and_then(Value::as_str) {
                            if !answered.contains(id) {
                                missing.push(id.to_string());
                            }
                        }
                    }
                }
            }
        }
    }
    missing
}

pub fn pair_calls(items: &mut Vec<Value>, error_text: &str) -> usize {
    let missing: HashSet<String> = open_calls(items).into_iter().collect();
    if missing.is_empty() {
        return 0;
    }
    let mut added = 0usize;
    let mut i = 0usize;
    while i < items.len() {
        let mut blocks = Vec::new();
        if items[i].get("role").and_then(Value::as_str) == Some("assistant") {
            if let Some(content) = items[i].get("content").and_then(Value::as_array) {
                for b in content {
                    if b.get("type").and_then(Value::as_str) == Some("tool_use") {
                        if let Some(id) = b.get("id").and_then(Value::as_str) {
                            if missing.contains(id) {
                                blocks.push(json!({
                                    "type": "tool_result",
                                    "tool_use_id": id,
                                    "content": error_text,
                                    "is_error": true
                                }));
                            }
                        }
                    }
                }
            }
        }
        if !blocks.is_empty() {
            added += blocks.len();
            items.insert(i + 1, json!({ "role": "user", "content": blocks }));
            i += 1;
        }
        i += 1;
    }
    added
}

pub fn strip_images(items: &mut [Value]) -> usize {
    fn clean_array(blocks: &mut [Value], removed: &mut usize) {
        for b in blocks.iter_mut() {
            let kind = b.get("type").and_then(Value::as_str).unwrap_or("");
            if kind == "image" {
                *b = json!({ "type": "text", "text": IMAGE_REMOVED_MARKER });
                *removed += 1;
            } else if kind == "tool_result" {
                if let Some(inner) = b.get_mut("content").and_then(Value::as_array_mut) {
                    clean_array(inner, removed);
                }
            }
        }
    }

    let mut removed = 0usize;
    for it in items.iter_mut() {
        if let Some(arr) = it.get_mut("content").and_then(Value::as_array_mut) {
            clean_array(arr, &mut removed);
        }
    }
    removed
}

pub fn strip_reasoning(items: &mut [Value]) -> usize {
    let mut removed = 0usize;
    for it in items.iter_mut() {
        if it.get("role").and_then(Value::as_str) == Some("assistant") {
            if let Some(arr) = it.get_mut("content").and_then(Value::as_array_mut) {
                let before = arr.len();
                arr.retain(|b| {
                    !matches!(
                        b.get("type").and_then(Value::as_str),
                        Some("thinking" | "redacted_thinking")
                    )
                });
                removed += before.saturating_sub(arr.len());
            }
        }
    }
    removed
}

fn clean_block(block: &Value) -> Value {
    if let Some(map) = block.as_object() {
        let cleaned: Map<String, Value> = map
            .iter()
            .filter(|(_, v)| !v.is_null())
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        Value::Object(cleaned)
    } else {
        block.clone()
    }
}

pub fn digest(
    resp: &NormalizedResponse,
    keep_reasoning: bool,
) -> (Vec<Value>, Vec<ExtractedToolCall>, String) {
    let mut blocks = Vec::new();
    let mut text = String::new();
    let mut calls = Vec::new();
    let cut = resp.status == ResponseStatus::Incomplete || resp.refusal.is_some();

    if let Some(raw_blocks) = resp.output.as_array() {
        for b in raw_blocks {
            let kind = b.get("type").and_then(Value::as_str).unwrap_or("");
            if !keep_reasoning && matches!(kind, "thinking" | "redacted_thinking") {
                continue;
            }
            let cleaned = clean_block(b);
            if kind == "text" {
                if let Some(t) = cleaned.get("text").and_then(Value::as_str) {
                    text.push_str(t);
                }
            } else if kind == "tool_use" {
                let mut cleaned = cleaned;
                let call = ExtractedToolCall::checked(
                    cleaned.get("id").and_then(Value::as_str).unwrap_or(""),
                    cleaned.get("name").and_then(Value::as_str).unwrap_or(""),
                    super::WireArguments::Object(cleaned.get("input")),
                    cut,
                );
                // Keep the historical tool_use wire shape legal when returning the
                // paired tool error, without ever dispatching the replacement object.
                if !cleaned.get("input").is_some_and(Value::is_object) {
                    cleaned["input"] = json!({});
                }
                calls.push(call);
                blocks.push(cleaned);
                continue;
            }
            blocks.push(cleaned);
        }
    }

    let appended = if blocks.is_empty() {
        Vec::new()
    } else {
        vec![json!({ "role": "assistant", "content": blocks })]
    };
    (appended, calls, text)
}

pub fn valid_image_source(source: Option<&Value>) -> bool {
    let Some(obj) = source.and_then(Value::as_object) else {
        return false;
    };
    match obj.get("type").and_then(Value::as_str) {
        Some("url") => obj
            .get("url")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty()),
        Some("base64") => {
            matches!(
                obj.get("media_type").and_then(Value::as_str),
                Some("image/png" | "image/jpeg" | "image/gif" | "image/webp")
            ) && obj
                .get("data")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty())
        }
        _ => false,
    }
}

/// Filter transcript items for valid wire transmission without mutating stored `transcript.json`.
pub fn sendable_messages(items: &[Value]) -> Vec<Value> {
    let block_ok = |b: &Value| -> bool {
        let Some(obj) = b.as_object() else {
            return true;
        };
        match obj.get("type").and_then(Value::as_str) {
            Some("thinking") => obj
                .get("signature")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty()),
            Some("redacted_thinking") => obj
                .get("data")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty()),
            Some("text") => obj
                .get("text")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty()),
            _ => true,
        }
    };

    let mut out = Vec::with_capacity(items.len());
    for m in items {
        match m.get("content") {
            Some(Value::Array(arr)) => {
                let kept: Vec<Value> = arr.iter().filter(|b| block_ok(b)).cloned().collect();
                if kept.is_empty() {
                    continue;
                }
                if kept.len() == arr.len() {
                    out.push(m.clone());
                } else {
                    let mut copy = m.clone();
                    copy["content"] = Value::Array(kept);
                    out.push(copy);
                }
            }
            Some(Value::String(s)) if !s.is_empty() => out.push(m.clone()),
            _ => {}
        }
    }
    out
}

/// Resolve local `{"type": "image", "path": "..."}` blocks strictly on the wire.
fn materialize_images(items: &[Value], workdir: &Path) -> Vec<Value> {
    fn materialize_block(block: &Value, workdir: &Path) -> Value {
        let Some(obj) = block.as_object() else {
            return block.clone();
        };
        let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
        if kind == "tool_result" {
            if let Some(inner) = obj.get("content").and_then(Value::as_array) {
                let mut copy = obj.clone();
                copy.insert(
                    "content".to_string(),
                    Value::Array(inner.iter().map(|b| materialize_block(b, workdir)).collect()),
                );
                return Value::Object(copy);
            }
            return block.clone();
        }
        if kind != "image" || valid_image_source(obj.get("source")) {
            return block.clone();
        }
        let cache = obj.get("cache_control").cloned();
        let unavailable = |reason: String| -> Value {
            let mut m = Map::new();
            m.insert("type".to_string(), json!("text"));
            m.insert("text".to_string(), json!(format!("[harness] image not sent: {reason}")));
            if let Some(cc) = cache.clone() {
                m.insert("cache_control".to_string(), cc);
            }
            Value::Object(m)
        };
        let Some(raw) = obj.get("path").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            return unavailable("missing or invalid source and no local image path.".to_string());
        };
        if raw.contains('\0') {
            return unavailable("local image path contains a NUL byte.".to_string());
        }
        let path = {
            let p = PathBuf::from(raw);
            if p.is_absolute() {
                p
            } else {
                workdir.join(p)
            }
        };
        if !path.is_file() {
            return unavailable(format!("'{raw}' does not exist or is not a regular file."));
        }
        let Ok(mut f) = File::open(&path) else {
            return unavailable(format!("could not open '{raw}'."));
        };
        let mut data = Vec::new();
        if let Err(err) = f.read_to_end(&mut data) {
            return unavailable(format!("could not read '{raw}': {err}"));
        }
        let Some(mime) = sniff_image_mime(&data) else {
            return unavailable(format!("'{raw}' is not a supported PNG, JPEG, GIF or WEBP image."));
        };
        let mut m = Map::new();
        m.insert("type".to_string(), json!("image"));
        m.insert(
            "source".to_string(),
            json!({
                "type": "base64",
                "media_type": mime,
                "data": base64::engine::general_purpose::STANDARD.encode(&data)
            }),
        );
        if let Some(cc) = cache {
            m.insert("cache_control".to_string(), cc);
        }
        Value::Object(m)
    }

    items
        .iter()
        .map(|m| {
            if let Some(arr) = m.get("content").and_then(Value::as_array) {
                let mut copy = m.clone();
                copy["content"] =
                    Value::Array(arr.iter().map(|b| materialize_block(b, workdir)).collect());
                copy
            } else {
                m.clone()
            }
        })
        .collect()
}

/// Choose up to 3 explicit cache breakpoints from prior request ends so mid-tail edits keep
/// prefix cache hits alive.
pub fn compute_cache_points(ends: &[usize], messages: &[Value]) -> Vec<usize> {
    let cacheable = |m: &Value| -> bool {
        if !matches!(
            m.get("role").and_then(Value::as_str),
            Some("user" | "assistant")
        ) {
            return false;
        }
        let Some(arr) = m.get("content").and_then(Value::as_array) else {
            return false;
        };
        let Some(last) = arr.last().and_then(Value::as_object) else {
            return false;
        };
        let kind = last.get("type").and_then(Value::as_str).unwrap_or("");
        !matches!(kind, "thinking" | "redacted_thinking")
            && !(kind == "text"
                && last
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .is_empty())
            && !last.contains_key("cache_control")
    };

    let used: usize = messages
        .iter()
        .filter_map(|m| m.get("content").and_then(Value::as_array))
        .flat_map(|arr| arr.iter())
        .filter(|b| b.as_object().is_some_and(|o| o.contains_key("cache_control")))
        .count();

    let budget = CACHE_BREAKPOINTS.saturating_sub(1 + used);
    if budget == 0 || messages.len() < 2 {
        return Vec::new();
    }

    let mut uniq: Vec<usize> = ends.to_vec();
    uniq.sort_unstable();
    uniq.dedup();
    uniq.reverse();

    let mut points = Vec::new();
    for end in uniq {
        if points.len() >= budget {
            break;
        }
        if end == 0 {
            continue;
        }
        let mut idx = (end - 1).min(messages.len() - 2);
        loop {
            if cacheable(&messages[idx]) {
                if !points.contains(&idx) {
                    points.push(idx);
                }
                break;
            }
            if idx == 0 {
                break;
            }
            idx -= 1;
        }
    }
    points.sort_unstable();
    points
}

fn format_tools(specs: &[Value]) -> Vec<Value> {
    specs
        .iter()
        .map(|t| {
            json!({
                "name": t.get("name").and_then(Value::as_str).unwrap_or(""),
                "description": t.get("description").and_then(Value::as_str).unwrap_or(""),
                "input_schema": t.get("parameters").cloned().unwrap_or_else(|| json!({"type": "object"})),
            })
        })
        .collect()
}

/// Only advertise adaptive thinking on families with a known adaptive wire
/// contract. A gateway alias or an unknown UI effort should use provider defaults.
fn adaptive_effort(model: &str, effort: Option<&str>) -> Option<&'static str> {
    let model = crate::pricing::base_model(model);
    let opus_46 = model.starts_with("claude-opus-4-6");
    let newer_opus = ["claude-opus-4-7", "claude-opus-4-8", "claude-opus-5"]
        .iter()
        .any(|p| model.starts_with(p));
    if !(opus_46
        || newer_opus
        || model.starts_with("claude-sonnet-4-6")
        || model.starts_with("claude-sonnet-5")
        || takes_mid_conversation_system(&model))
    {
        return None;
    }
    match effort
        .unwrap_or("medium")
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "minimal" | "low" => Some("low"),
        "medium" => Some("medium"),
        "xhigh" if newer_opus => Some("xhigh"),
        "max" if opus_46 || newer_opus => Some("max"),
        "high" | "xhigh" | "max" => Some("high"),
        _ => None, // including off / none: omit both fields
    }
}

pub fn build_request_params(ctx: &SendContext<'_>) -> Value {
    let model = &ctx.cfg.model;
    let legacy = is_legacy_non_adaptive(model);
    let max_tokens = ctx
        .cfg
        .max_output_tokens
        .unwrap_or(if legacy { MAX_TOKENS_LEGACY } else { MAX_TOKENS_MODERN });

    let mut messages = sendable_messages(ctx.items);
    crate::image_budget::downgrade_historical_images(
        &mut messages,
        crate::config::ProviderKind::Anthropic,
    );
    let mut messages = materialize_images(&messages, &ctx.cfg.workdir);
    let image_budget = crate::image_budget::ImageBudgetConfig::from_freehand_config(ctx.cfg);
    crate::image_budget::enforce_image_budget(
        &mut messages,
        crate::config::ProviderKind::Anthropic,
        ctx.prompt,
        ctx.tools,
        &image_budget,
    );
    let supports_sys = takes_mid_conversation_system(model);
    let msg_len = messages.len();
    for i in 0..msg_len {
        let is_sys = messages[i].get("role").and_then(Value::as_str) == Some("system");
        if is_sys {
            let valid_pos = supports_sys
                && (i + 1 == msg_len
                    || messages[i + 1].get("role").and_then(Value::as_str) == Some("assistant"));
            if !valid_pos {
                messages[i]["role"] = json!("user");
            }
        }
    }

    let mut body = Map::new();
    body.insert("model".to_string(), json!(ctx.cfg.deployment_model()));
    body.insert("max_tokens".to_string(), json!(max_tokens));
    body.insert(
        "system".to_string(),
        json!([{
            "type": "text",
            "text": ctx.prompt,
            "cache_control": { "type": "ephemeral" }
        }]),
    );
    body.insert("messages".to_string(), Value::Array(messages));
    if !ctx.tools.is_empty() {
        body.insert("tools".to_string(), Value::Array(format_tools(ctx.tools)));
    }
    body.insert("stream".to_string(), json!(ctx.cfg.stream));

    if let Some(effort) = adaptive_effort(model, ctx.cfg.reasoning_effort.as_deref())
        .filter(|_| ctx.cfg.catalog_request.is_none())
    {
        let mut thinking = json!({"type": "adaptive"});
        if ctx.cfg.reasoning_summary.is_some() {
            thinking["display"] = json!("summarized");
        }
        body.insert("thinking".into(), thinking);
        body.insert("output_config".into(), json!({ "effort": effort }));
    }
    if !ctx.cfg.parallel_tool_calls && !ctx.tools.is_empty() {
        body.insert(
            "tool_choice".to_string(),
            json!({ "type": "auto", "disable_parallel_tool_use": true }),
        );
    }
    if let Some(extra) = &ctx.cfg.request_extra {
        for (k, v) in extra {
            body.insert(k.clone(), v.clone());
        }
    }
    Value::Object(body)
}

fn normalize_anthropic_message(data: Value, latency_s: f64) -> Result<NormalizedResponse, ProviderError> {
    let stop_reason = data
        .get("stop_reason")
        .and_then(Value::as_str)
        .map(ToString::to_string);
    if stop_reason.as_deref().unwrap_or("").is_empty() {
        return Err(ProviderError::StreamInterrupted(
            "the stream ended before message_stop (no stop_reason)".to_string(),
        ));
    }
    let u = data.get("usage").unwrap_or(&Value::Null);
    let raw_in = u.get("input_tokens").and_then(Value::as_u64).unwrap_or(0);
    let read = u.get("cache_read_input_tokens").and_then(Value::as_u64);
    let written = u
        .get("cache_creation_input_tokens")
        .and_then(Value::as_u64)
        .filter(|&v| v > 0)
        .unwrap_or_else(|| {
            let cc = u.get("cache_creation").unwrap_or(&Value::Null);
            cc.get("ephemeral_5m_input_tokens")
                .and_then(Value::as_u64)
                .unwrap_or(0)
                + cc.get("ephemeral_1h_input_tokens")
                    .and_then(Value::as_u64)
                    .unwrap_or(0)
        });
    let out = u.get("output_tokens").and_then(Value::as_u64);
    let input = raw_in.saturating_add(read.unwrap_or(0)).saturating_add(written);

    let stop = stop_reason.as_deref().unwrap_or("");
    let status = if matches!(stop, "max_tokens" | "model_context_window_exceeded") {
        ResponseStatus::Incomplete
    } else {
        ResponseStatus::Completed
    };
    let incomplete_details = if matches!(stop, "max_tokens" | "refusal" | "model_context_window_exceeded") {
        let mut details = json!({ "reason": stop });
        if let Some(sd) = data.get("stop_details").filter(|v| !v.is_null()) {
            details["stop_details"] = sd.clone();
        }
        Some(details)
    } else {
        None
    };
    let refusal = if stop == "refusal" {
        Some(
            data.get("stop_details")
                .cloned()
                .filter(|v| !v.is_null())
                .unwrap_or_else(|| json!({ "type": "refusal" })),
        )
    } else {
        None
    };

    Ok(NormalizedResponse {
        output: data.get("content").cloned().unwrap_or_else(|| json!([])),
        usage: TurnUsage {
            total_tokens: (u.get("input_tokens").and_then(Value::as_u64).is_some()
                || read.is_some() || written > 0 || out.is_some())
                .then(|| input.saturating_add(out.unwrap_or(0))),
            cached_tokens_available: read.is_some(),
            input_tokens: input,
            cached_tokens: read.unwrap_or(0),
            cache_write_tokens: written,
            output_tokens: out.unwrap_or(0),
            reasoning_tokens: 0,
            reported_cost_usd: None,
        },
        model: data.get("model").and_then(Value::as_str).map(ToString::to_string),
        status,
        stop_reason,
        incomplete_details,
        refusal,
        input_transformations: data
            .get("input_transformations")
            .cloned()
            .filter(|v| !v.is_null()),
        latency_s,
    })
}

pub async fn send(ctx: &mut SendContext<'_>) -> Result<NormalizedResponse, ProviderError> {
    super::Provider::new(crate::config::ProviderKind::Anthropic)
        .send(ctx)
        .await
}

async fn post_messages(
    ctx: &mut SendContext<'_>,
    http: &mut ModelHttpPool,
    url: &str,
) -> Result<(reqwest::Response, usize), ProviderError> {
    let mut params = build_request_params(ctx);
    super::apply_catalog_request(ctx, &mut params)?;
    let msg_count = params
        .get("messages")
        .and_then(Value::as_array)
        .map(Vec::len)
        .unwrap_or(0);
    let points = params
        .get("messages")
        .and_then(Value::as_array)
        .map(|msgs| compute_cache_points(ctx.request_ends, msgs))
        .unwrap_or_default();

    let wire_bytes = encode_and_trace(ctx, &mut params, "messages", &points)?;
    drop(params);

    let client = http.client(ctx.cfg, url)?;

    let mut req = client
        .post(url)
        .header("Content-Type", "application/json")
        .header("Accept", "text/event-stream, application/json")
        .header("anthropic-version", "2023-06-01");
    if let Some(key) = ctx.api_key {
        req = req.header("x-api-key", key);
    }
    req = apply_custom_headers(req, ctx.cfg);
    req = req.body(wire_bytes);

    let resp = super::transport::send_http(req, url, ctx).await?;
    Ok((resp, msg_count))
}

pub(super) async fn send_with_pool(
    ctx: &mut SendContext<'_>,
    http: &mut ModelHttpPool,
) -> Result<NormalizedResponse, ProviderError> {
    let t0 = Instant::now();
    let url = ctx.cfg.model_endpoint_url();
    let (resp, msg_count) = super::openai_responses::continuation::post(
        ctx,
        http,
        &url,
        "messages",
        None,
        |ctx, http, url, _| Box::pin(post_messages(ctx, http, url)),
    )
    .await?;
    let headers = resp.headers().clone();
    if !super::transport::is_sse(&headers, ctx.cfg.stream) {
        let parsed = super::transport::read_json(resp, ctx).await?;
        let checked = super::transport::check_reply(parsed, &headers, |d| {
            d.get("stop_reason")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty())
        })?;
        push_request_end(ctx.request_ends, msg_count);
        return normalize_anthropic_message(checked, t0.elapsed().as_secs_f64());
    }

    // Stream SSE events and assemble exact native Anthropic content blocks
    let mut watchdog = StreamWatchdog::from_config(ctx.cfg);
    let mut body = Box::pin(super::transport::sse_bytes(resp));
    let mut stream = (&mut body).eventsource();
    let mut model: Option<String> = None;
    let mut stop_reason: Option<String> = None;
    let mut stop_details: Option<Value> = None;
    let mut input_transformations: Option<Value> = None;
    let mut usage = Map::new();
    let mut blocks: BTreeMap<usize, Value> = BTreeMap::new();
    let mut tool_json_bufs: BTreeMap<usize, String> = BTreeMap::new();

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
            return Err(ProviderError::StreamInterrupted(
                "stream ended before message_stop".into(),
            ));
        };
        let data_trimmed = ev.data.trim();
        if data_trimmed.is_empty() || data_trimmed == "[DONE]" {
            continue;
        }
        let d = super::transport::sse_json(data_trimmed)?;
        let kind = d
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or(ev.event.as_str());

        match kind {
            "ping" => {
                // Keepalive pings must not reset the semantic progress watchdog.
            }
            "message_start" => {
                watchdog.mark_progress();
                if let Some(msg) = d.get("message") {
                    if let Some(m) = msg.get("model").and_then(Value::as_str) {
                        model = Some(m.to_string());
                    }
                    if let Some(u) = msg.get("usage").and_then(Value::as_object) {
                        for (k, v) in u {
                            usage.insert(k.clone(), v.clone());
                        }
                    }
                    if let Some(it) = msg.get("input_transformations").filter(|v| !v.is_null()) {
                        input_transformations = Some(it.clone());
                    }
                }
            }
            "content_block_start" => {
                let idx = d.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                if blocks.contains_key(&idx) {
                    return Err(ProviderError::StreamInterrupted(
                        "duplicate content block start".into(),
                    ));
                }
                if let Some(cb) = d.get("content_block").cloned() {
                    let cb_type = cb.get("type").and_then(Value::as_str).unwrap_or("");
                    if cb_type == "thinking" {
                        (ctx.on_stream)(StreamEvent::ReasoningPartAdded);
                    }
                    if cb_type == "tool_use" {
                        watchdog.mark_tool_input_progress();
                        tool_json_bufs.insert(idx, String::new());
                    } else {
                        watchdog.mark_progress();
                    }
                    blocks.insert(idx, cb);
                }
            }
            "content_block_delta" => {
                let idx = d.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                let Some(delta) = d.get("delta") else {
                    continue;
                };
                match delta.get("type").and_then(Value::as_str).unwrap_or("") {
                    "text_delta" => {
                        if let Some(piece) = delta.get("text").and_then(Value::as_str) {
                            if let Some(blk) = blocks.get_mut(&idx).and_then(Value::as_object_mut) {
                                append_string_field(blk, "text", piece);
                            }
                            if !piece.is_empty() {
                                watchdog.mark_progress();
                                (ctx.on_stream)(StreamEvent::TextDelta(piece.to_string()));
                            }
                        }
                    }
                    "thinking_delta" => {
                        if let Some(piece) = delta.get("thinking").and_then(Value::as_str) {
                            if let Some(blk) = blocks.get_mut(&idx).and_then(Value::as_object_mut) {
                                append_string_field(blk, "thinking", piece);
                            }
                            if !piece.is_empty() {
                                watchdog.mark_progress();
                                (ctx.on_stream)(StreamEvent::ReasoningDelta(piece.to_string()));
                            }
                        }
                    }
                    "signature_delta" => {
                        if let Some(sig) = delta.get("signature").and_then(Value::as_str) {
                            if !sig.is_empty() {
                                watchdog.mark_progress();
                            }
                            if let Some(blk) = blocks.get_mut(&idx).and_then(Value::as_object_mut) {
                                append_string_field(blk, "signature", sig);
                            }
                        }
                    }
                    "input_json_delta" => {
                        let partial = delta
                            .get("partial_json")
                            .and_then(Value::as_str)
                            .ok_or_else(|| {
                                ProviderError::StreamInterrupted(
                                    "invalid tool input_json_delta: missing string fragment".into(),
                                )
                            })?;
                        if !partial.is_empty() {
                            watchdog.mark_tool_input_progress();
                        }
                        let buf = tool_json_bufs.get_mut(&idx).ok_or_else(|| {
                            ProviderError::StreamInterrupted(
                                "tool argument delta without an open tool_use block".into(),
                            )
                        })?;
                        buf.push_str(partial);
                    }
                    _ => {}
                }
            }
            "content_block_stop" => {
                let idx = d.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                if let Some(buf) = tool_json_bufs.remove(&idx) {
                    watchdog.mark_tool_input_done();
                    if !buf.is_empty() {
                        match serde_json::from_str::<Value>(&buf) {
                            Ok(parsed) => {
                                if let Some(blk) = blocks.get_mut(&idx) {
                                    blk["input"] = parsed;
                                }
                            }
                            Err(_) => {
                                if let Some(blk) = blocks.get_mut(&idx) {
                                    blk["input"] = Value::Null;
                                }
                            }
                        }
                    }
                } else {
                    watchdog.mark_progress();
                }
                let is_thinking = blocks
                    .get(&idx)
                    .and_then(|b| b.get("type"))
                    .and_then(Value::as_str)
                    == Some("thinking");
                if is_thinking {
                    (ctx.on_stream)(StreamEvent::ReasoningPartDone);
                } else {
                    (ctx.on_stream)(StreamEvent::OutputItemDone);
                }
            }
            "message_delta" => {
                watchdog.mark_progress();
                if let Some(delta) = d.get("delta") {
                    if let Some(sr) = delta.get("stop_reason").and_then(Value::as_str) {
                        stop_reason = Some(sr.to_string());
                    }
                    if let Some(sd) = delta.get("stop_details").filter(|v| !v.is_null()) {
                        stop_details = Some(sd.clone());
                    }
                }
                if let Some(u) = d.get("usage").and_then(Value::as_object) {
                    for (k, v) in u {
                        usage.insert(k.clone(), v.clone());
                    }
                }
            }
            "message_stop" => {
                watchdog.mark_tool_input_done();
                if !tool_json_bufs.is_empty() {
                    return Err(ProviderError::StreamInterrupted(
                        "message_stop before tool argument block was closed".into(),
                    ));
                }
                drop(stream);
                http.finish_sse_body(body, &ctx.cancel);
                break;
            }
            "error" => {
                let err = d.get("error").cloned().unwrap_or_else(|| d.clone());
                let code = err
                    .get("type")
                    .or_else(|| err.get("code"))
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

    let assembled = json!({
        "model": model,
        "content": Value::Array(blocks.into_values().collect()),
        "stop_reason": stop_reason,
        "stop_details": stop_details,
        "input_transformations": input_transformations,
        "usage": Value::Object(usage),
    });

    let result = normalize_anthropic_message(assembled, t0.elapsed().as_secs_f64())?;
    push_request_end(ctx.request_ends, msg_count);
    (ctx.on_stream)(StreamEvent::Completed);
    Ok(result)
}

fn push_request_end(ends: &mut Vec<usize>, msg_count: usize) {
    ends.push(msg_count);
    if ends.len() > 3 {
        let drop_n = ends.len() - 3;
        ends.drain(0..drop_n);
    }
}

/// Append `piece` to an object's string field in place (`O(1)` amortized instead of `O(N^2)`).
fn append_string_field(obj: &mut Map<String, Value>, key: &str, piece: &str) {
    if let Some(Value::String(existing)) = obj.get_mut(key) {
        existing.push_str(piece);
    } else {
        obj.insert(key.to_string(), Value::String(piece.to_string()));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_rolling_cache_points_skipping_thinking_and_last_message() {
        let msgs = vec![
            json!({"role": "user", "content": [{"type": "text", "text": "one"}]}),
            json!({"role": "assistant", "content": [{"type": "thinking", "thinking": "hmm", "signature": "sig"}]}),
            json!({"role": "user", "content": [{"type": "text", "text": "two"}]}),
            json!({"role": "assistant", "content": [{"type": "text", "text": "three"}]}),
            json!({"role": "user", "content": [{"type": "text", "text": "four"}]}),
        ];
        // Request ends at 2 (index 1 is thinking-only -> walks back to 0) and 4 (index 3)
        let pts = compute_cache_points(&[2, 4], &msgs);
        assert_eq!(pts, vec![0, 3]);
    }

    #[test]
    fn append_string_field_appends_in_place_and_initializes_missing_or_non_string() {
        let mut map = Map::new();
        append_string_field(&mut map, "text", "hello");
        append_string_field(&mut map, "text", " world");
        assert_eq!(map.get("text").and_then(Value::as_str), Some("hello world"));
        map.insert("sig".into(), Value::Null);
        append_string_field(&mut map, "sig", "abc");
        assert_eq!(map.get("sig").and_then(Value::as_str), Some("abc"));
    }
}
