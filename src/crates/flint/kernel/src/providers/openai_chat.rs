//! OpenAI-compatible Chat Completions adapter (`POST {api_base}/chat/completions`).
//!
//! Native transcript format: `messages` array without the system message (prepended from `prompt.md`).
//! Supports OpenRouter, DeepSeek, Kimi/Moonshot, GLM/Z.ai, MiniMax, Qwen, Gemini, Mistral, Groq,
//! Ollama, vLLM, and arbitrary custom gateways with full interleaved reasoning preservation.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::OnceLock;
use std::time::Instant;

use eventsource_stream::Eventsource;
use regex::Regex;
use serde_json::{json, Map, Value};

use crate::config::SendReasoningMode;
use crate::pricing::TurnUsage;
use crate::providers::anthropic::valid_image_source;
use crate::providers::{
    ExtractedToolCall, ModelHttpPool,
    NormalizedResponse, ProviderError, ResponseStatus, SendContext, StreamEvent, StreamWatchdog,
};
use crate::transcript::{sha256_hex, IMAGE_REMOVED_MARKER};

const INTERLEAVED_HOSTS: &[&str] = &[
    "deepseek.com",
    "moonshot.ai",
    "moonshot.cn",
    "kimi.ai",
    "kimi.com",
    "bigmodel.cn",
    "z.ai",
    "minimax.io",
    "minimax.cn",
    "minimaxi.com",
    "aliyuncs.com",
    "qwencloud.com",
];

const FILL_EMPTY_HOSTS: &[&str] = &[
    "deepseek.com",
    "moonshot.ai",
    "moonshot.cn",
    "kimi.ai",
    "kimi.com",
    "bigmodel.cn",
    "z.ai",
];

const MISTRAL_PREFIXES: &[&str] = &["mistral", "codestral", "devstral", "ministral", "pixtral"];

fn interleaved_model_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)^(?:deepseek-(?:reasoner|r\d|v3\.2|v[4-9]|flash)|kimi-k[2-9]|glm-(?:4\.[5-9]|[5-9])|minimax-m[2-9]|qwen[3-9]|qwq)")
            .expect("valid regex")
    })
}

fn fill_empty_model_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)^(?:deepseek-(?:reasoner|r\d|v[4-9])|kimi-k[2-9]|glm-)").expect("valid regex")
    })
}

fn chat_target(api_base: &str, model: &str) -> (String, String, String) {
    let host = url::Url::parse(api_base)
        .ok()
        .and_then(|u| u.host_str().map(str::to_ascii_lowercase))
        .unwrap_or_default();
    let raw = model.to_ascii_lowercase();
    let slug = raw
        .rsplit('/')
        .next()
        .unwrap_or("")
        .split('@')
        .next()
        .unwrap_or("")
        .to_string();
    (host, raw, slug)
}

fn sends_reasoning(
    mode: &SendReasoningMode,
    host: &str,
    slug: &str,
    items: &[Value],
) -> (bool, bool) {
    let interleaved = INTERLEAVED_HOSTS.iter().any(|h| host.ends_with(h))
        || interleaved_model_re().is_match(slug)
        || items.iter().any(|i| i.get("reasoning_details").is_some());
    let fill_empty = FILL_EMPTY_HOSTS.iter().any(|h| host.ends_with(h))
        || fill_empty_model_re().is_match(slug);
    match mode {
        SendReasoningMode::Always => (true, fill_empty),
        SendReasoningMode::Never => (false, false),
        SendReasoningMode::Auto => (interleaved || host.contains("openrouter.ai"), fill_empty),
    }
}

fn vendor_effort_fields(effort: Option<&str>, host: &str, slug: &str) -> Map<String, Value> {
    let mut out = Map::new();
    let Some(eff) = effort.map(str::trim).filter(|s| !s.is_empty()) else {
        return out;
    };
    let off = matches!(eff, "none" | "off");
    if host.contains("openrouter.ai") {
        out.insert(
            "reasoning".to_string(),
            json!({ "effort": if off { "none" } else { eff } }),
        );
        return out;
    }
    if host.ends_with("deepseek.com")
        || slug.starts_with("deepseek-reasoner")
        || slug.starts_with("deepseek-v3.2")
        || slug.starts_with("deepseek-v4")
    {
        if off {
            out.insert("thinking".to_string(), json!({ "type": "disabled" }));
        } else {
            out.insert("thinking".to_string(), json!({ "type": "enabled" }));
            if slug.starts_with("deepseek-v4") || slug.starts_with("deepseek-flash") {
                out.insert("reasoning_effort".to_string(), json!(eff));
            }
        }
        return out;
    }
    if host.ends_with("moonshot.ai")
        || host.ends_with("moonshot.cn")
        || host.ends_with("kimi.ai")
        || host.ends_with("kimi.com")
        || slug.starts_with("kimi-k2")
        || slug.starts_with("kimi-k3")
    {
        if slug.starts_with("kimi-k3") {
            if !off {
                out.insert("reasoning_effort".to_string(), json!(eff));
            }
        } else if slug.starts_with("kimi-k2.7") {
            out.insert("thinking".to_string(), json!({ "type": "enabled" }));
        } else if slug.starts_with("kimi-k2.5") || slug.starts_with("kimi-k2.6") {
            out.insert(
                "thinking".to_string(),
                json!({ "type": if off { "disabled" } else { "enabled" } }),
            );
        }
        return out;
    }
    if host.ends_with("bigmodel.cn")
        || host.ends_with("z.ai")
        || slug.starts_with("glm-4.5")
        || slug.starts_with("glm-4.6")
        || slug.starts_with("glm-4.7")
        || slug.starts_with("glm-5")
    {
        if slug.starts_with("glm-5.3") {
            out.insert("thinking".to_string(), json!({ "type": "enabled" }));
            if !off {
                out.insert("reasoning_effort".to_string(), json!(eff));
            }
        } else {
            out.insert(
                "thinking".to_string(),
                json!({ "type": if off { "disabled" } else { "enabled" } }),
            );
        }
        return out;
    }
    if host.ends_with("minimax.io")
        || host.ends_with("minimax.cn")
        || host.ends_with("minimaxi.com")
        || slug.starts_with("minimax-m2")
        || slug.starts_with("minimax-m3")
    {
        if slug.starts_with("minimax-m3") && !slug.starts_with("minimax-m3.1") {
            out.insert(
                "thinking".to_string(),
                json!({ "type": if off { "disabled" } else { "adaptive" } }),
            );
        }
        return out;
    }
    if host.ends_with("aliyuncs.com") || host.ends_with("qwencloud.com") {
        if off {
            out.insert("enable_thinking".to_string(), json!(false));
        } else {
            out.insert("enable_thinking".to_string(), json!(true));
            if slug.starts_with("qwen3.8") || slug.starts_with("qwen4") {
                out.insert("reasoning_effort".to_string(), json!(eff));
            }
        }
        return out;
    }
    if host.ends_with("mistral.ai")
        || slug.starts_with("mistral-large-4")
        || slug.starts_with("mistral-medium-26")
        || slug.starts_with("mistral-medium-3")
    {
        if slug.starts_with("mistral-large-4") {
            if !off {
                out.insert("reasoning_effort".to_string(), json!(eff));
            }
        } else if slug.starts_with("mistral-medium-26") || slug.starts_with("mistral-medium-3") {
            out.insert(
                "reasoning_effort".to_string(),
                json!(if off { "none" } else { eff }),
            );
        }
        return out;
    }
    if host.ends_with("groq.com") && (slug.starts_with("gpt-oss") || slug.starts_with("qwen3")) {
        if off {
            if slug.starts_with("qwen3") {
                out.insert("reasoning_effort".to_string(), json!("none"));
            }
        } else {
            out.insert("reasoning_effort".to_string(), json!(eff));
        }
        return out;
    }
    if host.contains("generativelanguage.googleapis.com")
        || slug.starts_with("gemini-2.5")
        || slug.starts_with("gemini-3")
        || slug.starts_with("gemini-4")
        || slug.starts_with("o1")
        || slug.starts_with("o3")
        || slug.starts_with("o4")
        || slug.starts_with("gpt-5")
        || slug.starts_with("gpt-6")
        || slug.starts_with("grok-3-mini")
        || slug.starts_with("grok-4")
        || slug.starts_with("qwen3")
        || slug.starts_with("qwen4")
    {
        if !(off && host.contains("generativelanguage.googleapis.com")) {
            out.insert("reasoning_effort".to_string(), json!(eff));
        }
    }
    out
}

fn mistral_call_id(raw: &str, mapping: &mut HashMap<String, String>) -> String {
    if let Some(existing) = mapping.get(raw) {
        return existing.clone();
    }
    let clean: String = raw.chars().filter(char::is_ascii_alphanumeric).collect();
    let digest = sha256_hex(raw.as_bytes());
    let mut cand = if clean.len() >= 9 {
        clean[..9].to_string()
    } else {
        format!("{clean}{digest}")[..9].to_string()
    };
    while mapping.values().any(|v| v == &cand) {
        cand = sha256_hex(format!("{cand}x").as_bytes())[..9].to_string();
    }
    mapping.insert(raw.to_string(), cand.clone());
    cand
}

fn merge_stream_list(acc: &mut Vec<Value>, incoming: &Value) {
    let Some(arr) = incoming.as_array() else {
        return;
    };
    for item in arr {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let idx = obj.get("index").and_then(Value::as_u64).map(|u| u as usize);
        if let Some(i) = idx {
            if let Some(cur) = acc.get_mut(i).and_then(Value::as_object_mut) {
                if cur.get("type") == obj.get("type") {
                    for (k, v) in obj {
                        if matches!(k.as_str(), "text" | "summary" | "data" | "signature") {
                            if let Some(s) = v.as_str() {
                                let prev = cur.get(k).and_then(Value::as_str).unwrap_or("");
                                cur.insert(k.clone(), Value::String(format!("{prev}{s}")));
                                continue;
                            }
                        }
                        if !v.is_null() {
                            cur.insert(k.clone(), v.clone());
                        }
                    }
                    continue;
                }
            }
        }
        acc.push(item.clone());
    }
}

fn mark_openrouter_anthropic_cache(messages: Vec<Value>) -> Vec<Value> {
    let mut out = messages;
    let mut targets = Vec::new();
    if !out.is_empty() {
        targets.push(0);
    }
    if out.len() > 1 {
        targets.push(out.len() - 1);
    }
    for idx in targets {
        match out[idx].get("content").cloned() {
            Some(Value::String(s)) if !s.is_empty() => {
                out[idx]["content"] = json!([{
                    "type": "text",
                    "text": s,
                    "cache_control": { "type": "ephemeral" }
                }]);
            }
            Some(Value::Array(mut arr)) => {
                if let Some(last) = arr.last_mut().and_then(Value::as_object_mut) {
                    if !last.contains_key("cache_control") {
                        last.insert(
                            "cache_control".to_string(),
                            json!({ "type": "ephemeral" }),
                        );
                    }
                }
                out[idx]["content"] = Value::Array(arr);
            }
            _ => {}
        }
    }
    out
}

fn normalize_images(items: &[Value]) -> Vec<Value> {
    fn fix_block(block: &Value) -> Value {
        let Some(obj) = block.as_object() else {
            return block.clone();
        };
        let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
        if !matches!(kind, "image_url" | "input_image" | "image") {
            return block.clone();
        }
        let raw_field = obj.get("image_url");
        if kind == "image_url"
            && raw_field
                .and_then(Value::as_object)
                .and_then(|o| o.get("url"))
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty())
        {
            return block.clone();
        }
        let cache = obj.get("cache_control").cloned();
        let mut detail = obj.get("detail").and_then(Value::as_str).map(ToString::to_string);
        let mut extracted_url: Option<String> = None;

        if kind == "image" {
            if valid_image_source(obj.get("source")) {
                if let Some(src) = obj.get("source").and_then(Value::as_object) {
                    extracted_url = if src.get("type").and_then(Value::as_str) == Some("url") {
                        src.get("url").and_then(Value::as_str).map(ToString::to_string)
                    } else {
                        Some(format!(
                            "data:{};base64,{}",
                            src.get("media_type").and_then(Value::as_str).unwrap_or("image/png"),
                            src.get("data").and_then(Value::as_str).unwrap_or("")
                        ))
                    };
                }
            }
        } else {
            let mut cursor = raw_field;
            while let Some(Value::Object(inner)) = cursor {
                if let Some(d) = inner.get("detail").and_then(Value::as_str) {
                    detail = Some(d.to_string());
                }
                if let Some(u) = inner.get("url").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                    extracted_url = Some(u.to_string());
                    break;
                }
                cursor = inner.get("image_url");
            }
            if extracted_url.is_none() {
                if let Some(Value::String(u)) = cursor {
                    if !u.is_empty() {
                        extracted_url = Some(u.clone());
                    }
                }
            }
        }

        if let Some(u) = extracted_url {
            let mut url_obj = Map::new();
            url_obj.insert("url".to_string(), json!(u));
            if let Some(d) = detail.as_deref() {
                if matches!(d, "auto" | "low" | "high") {
                    url_obj.insert("detail".to_string(), json!(d));
                }
            }
            let mut out = Map::new();
            out.insert("type".to_string(), json!("image_url"));
            out.insert("image_url".to_string(), Value::Object(url_obj));
            if let Some(cc) = cache {
                out.insert("cache_control".to_string(), cc);
            }
            Value::Object(out)
        } else {
            let mut out = Map::new();
            out.insert("type".to_string(), json!("text"));
            out.insert(
                "text".to_string(),
                json!("[harness] image not sent: missing or invalid image URL or source."),
            );
            if let Some(cc) = cache {
                out.insert("cache_control".to_string(), cc);
            }
            Value::Object(out)
        }
    }

    items
        .iter()
        .map(|m| {
            if let Some(arr) = m.get("content").and_then(Value::as_array) {
                let mut copy = m.clone();
                copy["content"] = Value::Array(arr.iter().map(fix_block).collect());
                copy
            } else {
                m.clone()
            }
        })
        .collect()
}

pub fn user_message(parts: &[Value]) -> Value {
    let all_text = parts
        .iter()
        .all(|p| p.get("type").and_then(Value::as_str) == Some("input_text"));
    if all_text {
        // Chat's string form loses the block boundaries between extension
        // notes and the submitted text. Preserve both sides verbatim.
        let joined = parts
            .iter()
            .filter_map(|p| p.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n\n");
        return json!({ "role": "user", "content": joined });
    }
    let content: Vec<Value> = parts
        .iter()
        .map(|p| {
            if p.get("type").and_then(Value::as_str) == Some("input_image") {
                json!({ "type": "image_url", "image_url": { "url": p.get("image_url") } })
            } else {
                json!({ "type": "text", "text": p.get("text").and_then(Value::as_str).unwrap_or("") })
            }
        })
        .collect();
    json!({ "role": "user", "content": content })
}

pub fn append_note(items: &mut Vec<Value>, text: &str) {
    items.push(json!({ "role": "user", "content": text }));
}

pub fn tool_result(call_id: &str, output: &str) -> Value {
    json!({
        "role": "tool",
        "tool_call_id": call_id,
        "content": output
    })
}

pub fn open_calls(items: &[Value]) -> Vec<String> {
    let answered: HashSet<&str> = items
        .iter()
        .filter(|it| it.get("role").and_then(Value::as_str) == Some("tool"))
        .filter_map(|it| it.get("tool_call_id").and_then(Value::as_str))
        .collect();
    let mut out = Vec::new();
    for it in items {
        if it.get("role").and_then(Value::as_str) == Some("assistant") {
            if let Some(tcs) = it.get("tool_calls").and_then(Value::as_array) {
                for c in tcs {
                    if let Some(id) = c.get("id").and_then(Value::as_str) {
                        if !answered.contains(id) {
                            out.push(id.to_string());
                        }
                    }
                }
            }
        }
    }
    out
}

pub fn pair_calls(items: &mut Vec<Value>, error_text: &str) -> usize {
    let missing: HashSet<String> = open_calls(items).into_iter().collect();
    if missing.is_empty() {
        return 0;
    }
    let mut added = 0usize;
    let mut i = 0usize;
    while i < items.len() {
        let mut insert_items = Vec::new();
        if items[i].get("role").and_then(Value::as_str) == Some("assistant") {
            if let Some(tcs) = items[i].get("tool_calls").and_then(Value::as_array) {
                for c in tcs {
                    if let Some(id) = c.get("id").and_then(Value::as_str) {
                        if missing.contains(id) {
                            insert_items.push(tool_result(id, error_text));
                        }
                    }
                }
            }
        }
        let n = insert_items.len();
        for (offset, val) in insert_items.into_iter().enumerate() {
            items.insert(i + 1 + offset, val);
        }
        added += n;
        i += 1 + n;
    }
    added
}

pub fn strip_images(items: &mut [Value]) -> usize {
    let mut removed = 0usize;
    for it in items.iter_mut() {
        if let Some(arr) = it.get_mut("content").and_then(Value::as_array_mut) {
            for part in arr.iter_mut() {
                if matches!(
                    part.get("type").and_then(Value::as_str),
                    Some("image_url" | "input_image" | "image")
                ) {
                    *part = json!({ "type": "text", "text": IMAGE_REMOVED_MARKER });
                    removed += 1;
                }
            }
        }
    }
    removed
}

pub fn strip_reasoning(items: &mut [Value]) -> usize {
    let mut removed = 0usize;
    for it in items.iter_mut() {
        if let Some(map) = it.as_object_mut() {
            for key in ["reasoning_content", "reasoning", "reasoning_details"] {
                if map.remove(key).is_some() {
                    removed += 1;
                }
            }
        }
    }
    removed
}

pub fn digest(
    resp: &NormalizedResponse,
    keep_reasoning: bool,
) -> (Vec<Value>, Vec<ExtractedToolCall>, String) {
    let mut msg = resp.output.as_object().cloned().unwrap_or_else(|| {
        let mut m = Map::new();
        m.insert("role".to_string(), json!("assistant"));
        m.insert("content".to_string(), json!(""));
        m
    });
    if !keep_reasoning {
        msg.remove("reasoning_content");
        msg.remove("reasoning");
        msg.remove("reasoning_details");
    }
    let text = match msg.get("content") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|p| {
                let o = p.as_object()?;
                matches!(
                    o.get("type").and_then(Value::as_str),
                    Some("text" | "output_text")
                )
                .then(|| o.get("text").and_then(Value::as_str))
                .flatten()
            })
            .collect(),
        _ => String::new(),
    };
    let calls = msg
        .get_mut("tool_calls")
        .and_then(Value::as_array_mut)
        .map(|arr| {
            arr.iter_mut()
                .map(|c| {
                    let fn_obj = c.get("function").and_then(Value::as_object);
                    let call = ExtractedToolCall::checked(
                        c.get("id").and_then(Value::as_str).unwrap_or(""),
                        fn_obj
                            .and_then(|f| f.get("name"))
                            .and_then(Value::as_str)
                            .unwrap_or(""),
                        super::WireArguments::Encoded(fn_obj.and_then(|f| f.get("arguments"))),
                        resp.status == ResponseStatus::Incomplete || resp.refusal.is_some(),
                    );
                    if call.invalid.is_some() {
                        if let Some(f) = c.get_mut("function").and_then(Value::as_object_mut) {
                            f.insert("arguments".into(), json!("{}"));
                        }
                    }
                    call
                })
                .collect()
        })
        .unwrap_or_default();
    (vec![Value::Object(msg)], calls, text)
}

fn format_tools(specs: &[Value]) -> Vec<Value> {
    specs
        .iter()
        .map(|t| {
            json!({
                "type": "function",
                "function": {
                    "name": t.get("name").and_then(Value::as_str).unwrap_or(""),
                    "description": t.get("description").and_then(Value::as_str).unwrap_or(""),
                    "parameters": t.get("parameters").cloned().unwrap_or_else(|| json!({"type": "object"}))
                }
            })
        })
        .collect()
}

pub fn build_request_body(ctx: &SendContext<'_>) -> Value {
    let (host, raw_model, slug) = chat_target(&ctx.cfg.api_base, &ctx.cfg.model);
    let (send_reasoning, fill_empty) =
        sends_reasoning(&ctx.cfg.send_reasoning, &host, &slug, ctx.items);
    let is_mistral =
        host.ends_with("mistral.ai") || MISTRAL_PREFIXES.iter().any(|p| slug.starts_with(p));
    let mut id_map = HashMap::new();

    let mut normalized_items = normalize_images(ctx.items);
    let image_budget = crate::image_budget::ImageBudgetConfig::from_freehand_config(ctx.cfg);
    crate::image_budget::project_wire_images(
        &mut normalized_items,
        crate::config::ProviderKind::OpenAiChat,
        ctx.prompt,
        ctx.tools,
        &image_budget,
    );

    let mut messages = vec![json!({ "role": "system", "content": ctx.prompt })];
    for it in normalized_items {
        let role = it.get("role").and_then(Value::as_str).unwrap_or("");
        if role == "assistant" {
            let Some(mut m) = it.as_object().cloned() else {
                continue;
            };
            if !send_reasoning {
                m.remove("reasoning_content");
                m.remove("reasoning");
                m.remove("reasoning_details");
            }
            let has_content = m
                .get("content")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty())
                || m.get("content")
                    .and_then(Value::as_array)
                    .is_some_and(|a| !a.is_empty());
            let has_calls = m
                .get("tool_calls")
                .and_then(Value::as_array)
                .is_some_and(|a| !a.is_empty());
            let has_reasoning = m.get("reasoning_content").is_some()
                || m.get("reasoning").is_some()
                || m.get("reasoning_details").is_some();
            if !has_content && !has_calls && !(send_reasoning && has_reasoning) {
                continue;
            }
            if m.get("content").is_none_or(Value::is_null) {
                m.insert("content".to_string(), json!(""));
            }
            if send_reasoning
                && fill_empty
                && has_calls
                && !m.contains_key("reasoning_content")
            {
                let fallback = m
                    .get("reasoning")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                m.insert("reasoning_content".to_string(), json!(fallback));
            }
            if is_mistral {
                if let Some(tcs) = m.get_mut("tool_calls").and_then(Value::as_array_mut) {
                    for tc in tcs.iter_mut() {
                        if let Some(raw_id) = tc.get("id").and_then(Value::as_str).map(ToString::to_string) {
                            tc["id"] = json!(mistral_call_id(&raw_id, &mut id_map));
                        }
                    }
                }
            }
            messages.push(Value::Object(m));
        } else if role == "tool" && is_mistral {
            let mut copy = it.clone();
            if let Some(raw_id) = copy
                .get("tool_call_id")
                .and_then(Value::as_str)
                .map(ToString::to_string)
            {
                copy["tool_call_id"] = json!(mistral_call_id(&raw_id, &mut id_map));
            }
            messages.push(copy);
        } else {
            if is_mistral
                && role == "user"
                && messages
                    .last()
                    .and_then(|m| m.get("role"))
                    .and_then(Value::as_str)
                    == Some("tool")
            {
                messages.push(json!({ "role": "assistant", "content": "Done." }));
            }
            messages.push(it);
        }
    }

    if host.contains("openrouter.ai")
        && (raw_model.contains("anthropic/") || slug.starts_with("claude-"))
    {
        messages = mark_openrouter_anthropic_cache(messages);
    }

    let mut body = Map::new();
    body.insert("model".to_string(), json!(ctx.cfg.deployment_model()));
    body.insert("messages".to_string(), Value::Array(messages));
    if !ctx.tools.is_empty() {
        body.insert("tools".to_string(), Value::Array(format_tools(ctx.tools)));
    }
    body.insert("stream".to_string(), json!(ctx.cfg.stream));
    if ctx.cfg.stream && !*ctx.no_stream_options {
        body.insert("stream_options".to_string(), json!({ "include_usage": true }));
    }
    if let Some(max_out) = ctx.cfg.max_output_tokens {
        let key = if slug.starts_with("o1")
            || slug.starts_with("o3")
            || slug.starts_with("o4")
            || slug.starts_with("gpt-5")
            || slug.starts_with("gpt-6")
        {
            "max_completion_tokens"
        } else {
            "max_tokens"
        };
        body.insert(key.to_string(), json!(max_out));
    }
    if ctx.cfg.catalog_request.is_none() {
        body.extend(vendor_effort_fields(
            ctx.cfg.reasoning_effort.as_deref(),
            &host,
            &slug,
        ));
    }
    if let Some(tier) = ctx.cfg.service_tier.as_deref().filter(|s| !s.is_empty()) {
        body.insert("service_tier".to_string(), json!(tier));
    }
    if let Some(extra) = &ctx.cfg.request_extra {
        for (k, v) in extra {
            body.insert(k.clone(), v.clone());
        }
    }
    Value::Object(body)
}

fn parse_usage(u: &Value) -> TurnUsage {
    let prompt_details = u.get("prompt_tokens_details").unwrap_or(&Value::Null);
    let comp_details = u.get("completion_tokens_details").unwrap_or(&Value::Null);
    // Gateways sometimes fill the standard field with null or zero while
    // reporting real hits in a vendor alias. These overlap; never sum them.
    let cached = [
        &prompt_details["cached_tokens"],
        &u["prompt_cache_hit_tokens"],
        &u["cache_read_input_tokens"],
        &u["input_tokens_details"]["cached_tokens"],
        &u["cached_tokens"],
    ]
    .into_iter()
    .filter_map(Value::as_u64)
    .max();
    let written = [
        &prompt_details["cache_write_tokens"],
        &u["cache_creation_input_tokens"],
        &u["cache_write_tokens"],
    ]
    .into_iter()
    .filter_map(Value::as_u64)
    .max()
    .unwrap_or(0);
    let input = u["prompt_tokens"].as_u64().or_else(|| u["input_tokens"].as_u64());
    let output = u["completion_tokens"].as_u64().or_else(|| u["output_tokens"].as_u64());
    TurnUsage {
        total_tokens: u.get("total_tokens").and_then(Value::as_u64).or_else(|| {
            input.or(output).map(|_| input.unwrap_or(0).saturating_add(output.unwrap_or(0)))
        }),
        cached_tokens_available: cached.is_some(),
        input_tokens: input.unwrap_or(0),
        cached_tokens: cached.unwrap_or(0),
        cache_write_tokens: written,
        output_tokens: output.unwrap_or(0),
        reasoning_tokens: comp_details
            .get("reasoning_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        reported_cost_usd: u.get("cost").and_then(Value::as_f64),
    }
}

fn from_json_response(data: Value, latency_s: f64) -> NormalizedResponse {
    let choice = data
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .cloned()
        .unwrap_or_else(|| json!({}));
    let msg = choice.get("message").cloned().unwrap_or_else(|| json!({}));
    let mut out = Map::new();
    out.insert("role".to_string(), json!("assistant"));
    out.insert(
        "content".to_string(),
        msg.get("content").cloned().unwrap_or_else(|| json!("")),
    );
    if let Some(tcs) = msg.get("tool_calls").filter(|v| !v.is_null()) {
        out.insert("tool_calls".to_string(), tcs.clone());
    }
    if let Some(rc) = msg
        .get("reasoning_content")
        .or_else(|| msg.get("reasoning"))
        .or_else(|| msg.get("reasoning_text"))
        .or_else(|| msg.get("thought"))
        .filter(|v| !v.is_null())
    {
        out.insert("reasoning_content".to_string(), rc.clone());
    }
    if let Some(rd) = msg.get("reasoning_details").filter(|v| !v.is_null()) {
        out.insert("reasoning_details".to_string(), rd.clone());
    }
    let finish = choice.get("finish_reason").and_then(Value::as_str);
    let status = if finish == Some("length") {
        ResponseStatus::Incomplete
    } else {
        ResponseStatus::Completed
    };
    let refused = msg
        .get("refusal")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty())
        || finish == Some("content_filter");

    NormalizedResponse {
        output: Value::Object(out),
        usage: parse_usage(data.get("usage").unwrap_or(&Value::Null)),
        model: data.get("model").and_then(Value::as_str).map(ToString::to_string),
        status,
        stop_reason: finish.map(ToString::to_string),
        incomplete_details: (finish == Some("length")).then(|| json!({ "reason": "length" })),
        refusal: refused.then(|| json!({ "type": "refusal" })),
        input_transformations: None,
        latency_s,
    }
}

pub async fn send(ctx: &mut SendContext<'_>) -> Result<NormalizedResponse, ProviderError> {
    super::Provider::new(crate::config::ProviderKind::OpenAiChat)
        .send(ctx)
        .await
}

pub(super) async fn send_with_pool(
    ctx: &mut SendContext<'_>,
    http: &mut ModelHttpPool,
) -> Result<NormalizedResponse, ProviderError> {
    if ctx.cfg.api_base.trim().is_empty() && ctx.cfg.request_url.is_none() {
        return Err(ProviderError::HttpStatus {
            status: 400,
            body: json!({"error": {"message": "openai-chat needs api_base, e.g. https://openrouter.ai/api/v1"}})
                .to_string(),
            retry_after_s: None,
        });
    }
    let t0 = Instant::now();
    let url = ctx.cfg.model_endpoint_url();
    let affinity = url::Url::parse(&url)
        .ok()
        .is_some_and(|u| {
            u.host_str()
                .is_some_and(|h| h == "openrouter.ai" || h.ends_with(".openrouter.ai"))
        })
        .then_some("x-session-id");
    let resp = super::openai_responses::continuation::post(
        ctx,
        http,
        &url,
        "messages",
        affinity,
        |ctx, http, url, affinity| {
            let body = build_request_body(ctx);
            Box::pin(super::openai_compat::post(
                ctx, http, url, body, "messages", affinity,
            ))
        },
    )
    .await?;
    let headers = resp.headers().clone();
    if !super::transport::is_sse(&headers, ctx.cfg.stream) {
        let parsed = super::transport::read_json(resp, ctx).await?;
        let checked = super::transport::check_reply(parsed, &headers, |d| {
            d.get("choices")
                .and_then(Value::as_array)
                .and_then(|arr| arr.first())
                .is_some_and(|c| {
                    c.get("message").is_some_and(Value::is_object)
                        && c.get("finish_reason").is_some_and(|f| !f.is_null())
                })
        })?;
        return Ok(from_json_response(checked, t0.elapsed().as_secs_f64()));
    }

    let mut watchdog = StreamWatchdog::from_config(ctx.cfg);
    let mut body = Box::pin(super::transport::sse_bytes(resp));
    let mut stream = (&mut body).eventsource();
    let mut content = String::new();
    let mut reasoning = String::new();
    let mut reasoning_details: Vec<Value> = Vec::new();
    let mut calls: BTreeMap<usize, Map<String, Value>> = BTreeMap::new();
    let mut model: Option<String> = None;
    let mut finish: Option<String> = None;
    let mut footer_deadline = None;
    let mut usage = Value::Null;
    let mut done = false;
    let mut started_reasoning = false;
    let mut refused = false;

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
        let data_trimmed = ev.data.trim();
        if data_trimmed.is_empty() {
            continue;
        }
        if data_trimmed == "[DONE]" {
            watchdog.mark_tool_input_done();
            done = true;
            break;
        }
        let chunk = super::transport::sse_json(data_trimmed)?;
        if let Some(err) = chunk.get("error").filter(|v| !v.is_null()) {
            let err_obj = if err.is_object() {
                err.clone()
            } else {
                json!({ "message": err.to_string() })
            };
            let code = err_obj
                .get("code")
                .or_else(|| err_obj.get("type"))
                .and_then(Value::as_str)
                .map(ToString::to_string);
            let body = json!({ "error": err_obj }).to_string();
            let retry_after_s = super::transport::retry_hint(&headers, &body);
            return Err(ProviderError::StreamFailure {
                code,
                body,
                retry_after_s,
            });
        }
        if let Some(m) = chunk.get("model").and_then(Value::as_str) {
            model = Some(m.to_string());
        }
        if let Some(u) = chunk.get("usage").filter(|v| v.is_object()) {
            usage = u.clone();
        }
        if finish.is_some() {
            continue;
        } // only usage may follow a finished choice
        if let Some(choices) = chunk.get("choices").and_then(Value::as_array) {
            for choice in choices
                .iter()
                .filter(|c| c.get("index").and_then(Value::as_u64).unwrap_or(0) == 0)
                .take(1)
            {
                if let Some(delta) = choice.get("delta").and_then(Value::as_object) {
                    if delta
                        .get("refusal")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.is_empty())
                    {
                        watchdog.mark_progress();
                        refused = true;
                    }
                    if let Some(rd) = delta.get("reasoning_details") {
                        watchdog.mark_progress();
                        merge_stream_list(&mut reasoning_details, rd);
                    }
                    if let Some(piece) = delta
                        .get("reasoning_content")
                        .or_else(|| delta.get("reasoning"))
                        .or_else(|| delta.get("reasoning_text"))
                        .or_else(|| delta.get("thought"))
                        .and_then(Value::as_str)
                    {
                        if !piece.is_empty() {
                            watchdog.mark_progress();
                            if !started_reasoning {
                                started_reasoning = true;
                                (ctx.on_stream)(StreamEvent::ReasoningPartAdded);
                            }
                            reasoning.push_str(piece);
                            (ctx.on_stream)(StreamEvent::ReasoningDelta(piece.to_string()));
                        }
                    }
                    if let Some(piece) = extract_delta_text(delta.get("content")) {
                        if !piece.is_empty() {
                            watchdog.mark_tool_input_done();
                            content.push_str(&piece);
                            (ctx.on_stream)(StreamEvent::TextDelta(piece));
                        }
                    }
                    if let Some(tcs) = delta.get("tool_calls").and_then(Value::as_array) {
                        for (position, tc) in tcs.iter().enumerate() {
                            let Some(tc_obj) = tc.as_object() else {
                                continue;
                            };
                            let idx = tc_obj
                                .get("index")
                                .and_then(Value::as_u64)
                                .map(|u| u as usize)
                                .unwrap_or(position);
                            let is_new_call = !calls.contains_key(&idx);
                            if is_new_call {
                                watchdog.begin_tool_input();
                            }
                            let slot = calls.entry(idx).or_insert_with(|| {
                                let mut m = Map::new();
                                m.insert("id".to_string(), Value::Null);
                                m.insert("type".to_string(), json!("function"));
                                m.insert(
                                    "function".to_string(),
                                    json!({ "name": "", "arguments": "" }),
                                );
                                m
                            });
                            if let Some(id) = tc_obj
                                .get("id")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                            {
                                watchdog.mark_tool_input_progress();
                                slot.insert("id".to_string(), json!(id));
                            }
                            if let Some(fn_obj) = tc_obj.get("function").and_then(Value::as_object)
                            {
                                if let Some(slot_fn) =
                                    slot.get_mut("function").and_then(Value::as_object_mut)
                                {
                                    if let Some(n) = fn_obj.get("name").and_then(Value::as_str) {
                                        if !n.is_empty() {
                                            watchdog.mark_tool_input_progress();
                                        }
                                        if let Some(Value::String(existing)) =
                                            slot_fn.get_mut("name")
                                        {
                                            existing.push_str(n);
                                        } else {
                                            slot_fn.insert(
                                                "name".to_string(),
                                                Value::String(n.to_string()),
                                            );
                                        }
                                    }
                                    if let Some(raw) =
                                        fn_obj.get("arguments").filter(|v| !v.is_null())
                                    {
                                        let a = raw.as_str().ok_or_else(|| ProviderError::StreamInterrupted(
                                            "invalid tool argument delta: expected a JSON string fragment".into()
                                        ))?;
                                        if !a.is_empty() {
                                            watchdog.mark_tool_input_progress();
                                        }
                                        if let Some(Value::String(buf)) =
                                            slot_fn.get_mut("arguments")
                                        {
                                            buf.push_str(a);
                                        }
                                    }
                                }
                            }
                            // Preserve vendor tool-call metadata (e.g. Gemini `extra_content.google.thought_signature`).
                            for (k, v) in tc_obj {
                                if matches!(k.as_str(), "index" | "id" | "type" | "function")
                                    || v.is_null()
                                {
                                    continue;
                                }
                                if let (Some(new_map), Some(existing_map)) = (
                                    v.as_object(),
                                    slot.get_mut(k).and_then(Value::as_object_mut),
                                ) {
                                    for (ek, ev) in new_map {
                                        existing_map.insert(ek.clone(), ev.clone());
                                    }
                                } else {
                                    slot.insert(k.clone(), v.clone());
                                }
                            }
                        }
                    }
                }
                if let Some(fr) = choice
                    .get("finish_reason")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    footer_deadline.get_or_insert_with(|| {
                        tokio::time::Instant::now() + super::SSE_TAIL_TIMEOUT
                    });
                    watchdog.mark_tool_input_done();
                    finish = Some(fr.to_string());
                }
            }
        }
    }

    if done || finish.is_some() {
        drop(stream);
        http.finish_sse_body(body, &ctx.cancel);
    }

    if finish.is_none()
        && (!done || !calls.is_empty() || (content.is_empty() && reasoning.is_empty() && !refused))
    {
        return Err(ProviderError::StreamInterrupted(
            "the stream ended before its final chunk".to_string(),
        ));
    }
    if started_reasoning {
        (ctx.on_stream)(StreamEvent::ReasoningPartDone);
    }
    (ctx.on_stream)(StreamEvent::OutputItemDone);
    (ctx.on_stream)(StreamEvent::Completed);

    let mut msg = Map::new();
    msg.insert("role".to_string(), json!("assistant"));
    if !content.is_empty() || !calls.is_empty() {
        msg.insert("content".to_string(), json!(content));
    } else {
        msg.insert("content".to_string(), Value::Null);
    }
    if !calls.is_empty() {
        let mut tc_vec = Vec::with_capacity(calls.len());
        for (n, (_, mut c)) in calls.into_iter().enumerate() {
            if c.get("id").is_none_or(Value::is_null) {
                c.insert("id".to_string(), json!(format!("call_{n}")));
            }
            tc_vec.push(Value::Object(c));
        }
        msg.insert("tool_calls".to_string(), Value::Array(tc_vec));
    }
    if !reasoning.is_empty() {
        msg.insert("reasoning_content".to_string(), json!(reasoning));
    }
    if !reasoning_details.is_empty() {
        msg.insert(
            "reasoning_details".to_string(),
            Value::Array(reasoning_details),
        );
    }

    let is_length = finish.as_deref() == Some("length");
    let is_refusal = refused || finish.as_deref() == Some("content_filter");

    Ok(NormalizedResponse {
        output: Value::Object(msg),
        usage: parse_usage(&usage),
        model,
        status: if is_length {
            ResponseStatus::Incomplete
        } else {
            ResponseStatus::Completed
        },
        stop_reason: finish,
        incomplete_details: is_length.then(|| json!({ "reason": "length" })),
        refusal: is_refusal.then(|| json!({ "type": "refusal" })),
        input_transformations: None,
        latency_s: t0.elapsed().as_secs_f64(),
    })
}

/// Extract text from either a plain string `delta.content` or an array of content parts
/// returned by some OpenAI-compatible gateways.
fn extract_delta_text(val: Option<&Value>) -> Option<String> {
    match val? {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Array(parts) => {
            let mut out = String::new();
            for p in parts {
                if let Some(s) = p.as_str() {
                    out.push_str(s);
                } else if let Some(s) = p.get("text").and_then(Value::as_str) {
                    out.push_str(s);
                }
            }
            (!out.is_empty()).then_some(out)
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::KernelConfig;
    use tokio_util::sync::CancellationToken;

    #[test]
    fn chat_write_aliases_ignore_placeholders_and_overlap() {
        for placeholder in [Value::Null, json!(0), json!(27)] {
            let usage = parse_usage(&json!({
                "prompt_tokens_details": {"cache_write_tokens": placeholder},
                "cache_creation_input_tokens": 27
            }));
            assert_eq!(usage.cache_write_tokens, 27);
        }
        assert_eq!(parse_usage(&json!({"cache_write_tokens": 19})).cache_write_tokens, 19);
        assert_eq!(parse_usage(&json!({})).cache_write_tokens, 0);
    }

    #[test]
    fn chat_cache_aliases_distinguish_missing_zero_and_hits_without_double_counting() {
        assert!(!parse_usage(&json!({})).cached_tokens_available);
        assert!(parse_usage(&json!({"prompt_cache_hit_tokens": 0})).cached_tokens_available);
        for fields in [
            json!({"prompt_tokens_details":{"cached_tokens":42}}),
            json!({"prompt_tokens_details":{"cached_tokens":null},"prompt_cache_hit_tokens":42}),
            json!({"prompt_tokens_details":{"cached_tokens":0},"cache_read_input_tokens":42}),
            json!({"input_tokens_details":{"cached_tokens":42},"cached_tokens":42}),
        ] {
            let usage = parse_usage(&fields);
            assert!(usage.cached_tokens_available);
            assert_eq!(usage.cached_tokens, 42);
        }
        assert_eq!(parse_usage(&json!({"input_tokens":80,"output_tokens":3})).total_tokens, Some(83));
    }

    #[test]
    fn build_request_body_includes_reasoning_effort_and_service_tier_for_gpt6() {
        let mut cfg = KernelConfig::default();
        cfg.model = "gpt-6.2-astra".to_string();
        cfg.api_base = "https://gateway.example.com/v1".to_string();
        cfg.reasoning_effort = Some("max".to_string());
        cfg.service_tier = Some("priority".to_string());

        let items = vec![json!({ "role": "user", "content": "hello" })];
        let tools = Vec::new();
        let mut unsupported = HashSet::new();
        let mut no_stream_options = false;
        let mut request_ends = Vec::new();
        let cancel = CancellationToken::new();
        let mut before_send = |_info: &crate::providers::OutgoingRequestInfo<'_>| {};
        let mut on_stream = |_ev: StreamEvent| {};
        let ctx = SendContext {
            cfg: &cfg,
            prompt: "You are helpful.",
            items: &items,
            tools: &tools,
            session_id: "sess-test",
            api_key: None,
            request_ends: &mut request_ends,
            no_stream_options: &mut no_stream_options,
            unsupported_reasoning_fields: &mut unsupported,
            cancel,
            before_send: &mut before_send,
            on_stream: &mut on_stream,
        };

        let body = build_request_body(&ctx);
        assert_eq!(body["model"], json!("gpt-6.2-astra"));
        assert_eq!(body["reasoning_effort"], json!("max"));
        assert_eq!(body["service_tier"], json!("priority"));
    }
}
