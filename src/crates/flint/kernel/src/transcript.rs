//! Native wire-format transcript storage, atomic persistence, image sniffing, edit analysis,
//! middle truncation, and lossless-as-possible cross-provider transcript conversion.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

use base64::Engine;
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::config::ProviderKind;

pub const IMAGE_TOKENS_EST: u64 = 1_500;
pub const VIEW_LABEL_CHARS: usize = 400;
pub const IMAGE_REMOVED_MARKER: &str =
    "[harness] an attached image was removed because the API rejected it as invalid image data]";
pub const OTHER_URL_IMAGE_MARKER: &str =
    "[harness] an image that was not inline data was left out when the transcript changed format";
pub const NO_RESULT_MARKER: &str =
    "[harness] this tool call has no result: the agent process stopped before it returned";

/// Compute lowercase hex SHA-256 of raw bytes.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// Serialize a transcript from borrowed items, without rebuilding their JSON tree.
pub fn write_transcript_atomic(path: &Path, items: &[Value]) -> std::io::Result<Vec<u8>> {
    #[derive(Serialize)]
    struct Transcript<'a> {
        items: &'a [Value],
    }

    write_json_atomic(path, &Transcript { items })
}

/// Atomically serialize JSON with 1-space indent + trailing newline (matching FreeHand's exact
/// human/model-editable `transcript.json` format) and replace the target file safely.
pub fn write_json_atomic(path: &Path, value: &(impl Serialize + ?Sized)) -> std::io::Result<Vec<u8>> {
    let mut raw = Vec::new();
    let formatter = serde_json::ser::PrettyFormatter::with_indent(b" ");
    let mut ser = serde_json::Serializer::with_formatter(&mut raw, formatter);
    value.serialize(&mut ser)
        .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))?;
    raw.push(b'\n');
    write_bytes_atomic(path, &raw)?;
    Ok(raw)
}

pub fn write_bytes_atomic(path: &Path, raw: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp_name = format!(
        "{}.tmp.{}",
        path.file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("file"),
        uuid::Uuid::new_v4().simple()
    );
    let tmp = path.with_file_name(tmp_name);
    if let Err(err) = fs::write(&tmp, raw) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    // Rename replaces an existing file atomically. Never delete the existing file on failure;
    // on Windows, briefly retry transient antivirus / concurrent-reader sharing violations.
    if let Err(err) = rename_replacing_with_retry(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(())
}

fn rename_replacing_with_retry(tmp: &Path, dest: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        const RETRY_DELAYS_MS: &[u64] = &[5, 10, 20, 40, 80];
        let mut attempt = 0;
        loop {
            match fs::rename(tmp, dest) {
                Ok(()) => return Ok(()),
                Err(err) if is_windows_transient_lock(&err) && attempt < RETRY_DELAYS_MS.len() => {
                    std::thread::sleep(std::time::Duration::from_millis(RETRY_DELAYS_MS[attempt]));
                    attempt += 1;
                }
                Err(err) => return Err(err),
            }
        }
    }
    #[cfg(not(windows))]
    {
        fs::rename(tmp, dest)
    }
}

#[cfg(windows)]
fn is_windows_transient_lock(err: &std::io::Error) -> bool {
    const ERROR_ACCESS_DENIED: i32 = 5;
    const ERROR_SHARING_VIOLATION: i32 = 32;
    const ERROR_LOCK_VIOLATION: i32 = 33;
    matches!(
        err.raw_os_error(),
        Some(ERROR_ACCESS_DENIED | ERROR_SHARING_VIOLATION | ERROR_LOCK_VIOLATION)
    ) || err.kind() == std::io::ErrorKind::PermissionDenied
}

/// Sniff image MIME type from magic header bytes (never trust file extensions).
pub fn sniff_image_mime(data: &[u8]) -> Option<&'static str> {
    if data.len() >= 8 && &data[..8] == b"\x89PNG\r\n\x1a\n" {
        return Some("image/png");
    }
    if data.len() >= 3 && &data[..3] == b"\xff\xd8\xff" {
        return Some("image/jpeg");
    }
    if data.len() >= 6 && (&data[..6] == b"GIF87a" || &data[..6] == b"GIF89a") {
        return Some("image/gif");
    }
    if data.len() >= 12 && &data[..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    None
}

/// Build an OpenAI Responses `input_image` part from raw bytes after sniffing magic bytes.
pub fn input_image_part(data: &[u8]) -> Option<Value> {
    let mime = sniff_image_mime(data)?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(data);
    Some(json!({
        "type": "input_image",
        "image_url": format!("data:{mime};base64,{b64}"),
        "detail": "auto"
    }))
}

/// Build an OpenAI Responses `input_image` part from already base64-encoded bytes and mime type.
pub fn input_image_part_from_base64(mime: &str, b64: &str) -> Value {
    json!({
        "type": "input_image",
        "image_url": format!("data:{mime};base64,{b64}"),
        "detail": "auto"
    })
}

/// Parse `(media_type, base64_data)` from a `data:...;base64,...` URL.
pub fn parse_data_url(url: &str) -> Option<(&str, &str)> {
    let rest = url.strip_prefix("data:")?;
    rest.split_once(";base64,")
}

/// Truncate long tool output in the middle (preserving head + tail + pointer to full file).
pub fn truncate_middle(text: &str, limit_chars: usize, full_path: Option<&str>) -> String {
    if limit_chars == 0 {
        return text.to_string();
    }
    let total = text.chars().count();
    if total <= limit_chars {
        return text.to_string();
    }
    let head_chars = limit_chars / 2;
    let tail_chars = limit_chars - head_chars;
    let removed = total.saturating_sub(head_chars + tail_chars);

    let head_end = text
        .char_indices()
        .nth(head_chars)
        .map(|(idx, _)| idx)
        .unwrap_or(text.len());
    let tail_start = text
        .char_indices()
        .nth(total.saturating_sub(tail_chars))
        .map(|(idx, _)| idx)
        .unwrap_or(0);

    let where_note = match full_path {
        Some(path) if !path.is_empty() => format!("; full output: {path}"),
        _ => String::new(),
    };
    format!(
        "{}\n…[{removed} chars truncated{where_note}]…\n{}",
        &text[..head_end],
        &text[tail_start..]
    )
}
/// Line-aware, tail-biased middle truncation for tool outputs entering LLM context.
///
/// Keeps ~35% head (structure, headers, command context) and ~65% tail (diagnostics,
/// stack traces, final status), snapping both cut points to newline boundaries when a
/// line break sits nearby so neither the head nor the tail ends mid-line.
pub fn truncate_middle_smart(text: &str, limit_chars: usize, full_path: Option<&str>) -> String {
    if limit_chars == 0 {
        return text.to_string();
    }
    let total = text.chars().count();
    if total <= limit_chars {
        return text.to_string();
    }
    let head_budget = ((limit_chars * 35) / 100)
        .max(1)
        .min(limit_chars.saturating_sub(1));
    let tail_budget = limit_chars.saturating_sub(head_budget);

    let raw_head_end = text
        .char_indices()
        .nth(head_budget)
        .map(|(idx, _)| idx)
        .unwrap_or(text.len());
    let raw_tail_start = text
        .char_indices()
        .nth(total.saturating_sub(tail_budget))
        .map(|(idx, _)| idx)
        .unwrap_or(0);

    // Snap head cut back to the last newline if it stays within the back 40% of head_budget.
    let head_slice = &text[..raw_head_end];
    let head_floor = head_slice.len().saturating_mul(60) / 100;
    let head_end = head_slice
        .rfind('\n')
        .filter(|&pos| pos >= head_floor)
        .unwrap_or(raw_head_end);

    // Snap tail cut forward to the next newline if it stays within the front 40% of tail_budget.
    let tail_slice = &text[raw_tail_start..];
    let tail_cap = tail_slice.len().saturating_mul(40) / 100;
    let tail_start = tail_slice
        .find('\n')
        .filter(|&rel| rel <= tail_cap && raw_tail_start + rel + 1 <= text.len())
        .map(|rel| raw_tail_start + rel + 1)
        .unwrap_or(raw_tail_start);

    let (head_end, tail_start) = if head_end <= tail_start {
        (head_end, tail_start)
    } else {
        (raw_head_end, raw_tail_start)
    };

    let kept_head_chars = text[..head_end].chars().count();
    let kept_tail_chars = text[tail_start..].chars().count();
    let removed_chars = total.saturating_sub(kept_head_chars + kept_tail_chars);
    let omitted_lines = text[head_end..tail_start]
        .bytes()
        .filter(|&b| b == b'\n')
        .count();
    let line_note = if omitted_lines > 0 {
        format!(" / ~{omitted_lines} lines")
    } else {
        String::new()
    };
    let where_note = match full_path {
        Some(path) if !path.is_empty() => format!("; full output: {path}"),
        _ => String::new(),
    };
    format!(
        "{}\n…[{removed_chars} chars{line_note} truncated{where_note}]…\n{}",
        &text[..head_end],
        &text[tail_start..]
    )
}

/// Return `(json_chars_excluding_image_data, image_count)` for scaling context estimates after edits.
pub fn text_size_without_images(items: &[Value]) -> (usize, usize) {
    let mut images = 0usize;

    fn strip(v: &Value, images: &mut usize) -> Value {
        match v {
            Value::Object(map) => {
                if let Some(kind) = map.get("type").and_then(Value::as_str) {
                    if matches!(kind, "input_image" | "image" | "image_url") {
                        *images += 1;
                        return json!({ "type": kind });
                    }
                }
                let out = map
                    .iter()
                    .map(|(k, val)| (k.clone(), strip(val, images)))
                    .collect();
                Value::Object(out)
            }
            Value::Array(arr) => Value::Array(arr.iter().map(|x| strip(x, images)).collect()),
            other => other.clone(),
        }
    }

    let stripped = Value::Array(items.iter().map(|v| strip(v, &mut images)).collect());
    let chars = serde_json::to_string(&stripped)
        .map(|s| s.chars().count())
        .unwrap_or(0);
    (chars, images)
}

/// Estimate post-edit token count from known pre-edit context tokens `t0`.
pub fn estimate_tokens_after_edit(
    t0: u64,
    before: &[Value],
    after: &[Value],
) -> (Option<u64>, usize, usize) {
    let (b_chars, bi) = text_size_without_images(before);
    let (a_chars, ai) = text_size_without_images(after);
    if t0 == 0 || b_chars == 0 {
        return (None, bi, ai);
    }
    let before_img_tokens =
        crate::image_budget::estimate_images_tokens(before, ProviderKind::OpenAiResponses);
    let after_img_tokens =
        crate::image_budget::estimate_images_tokens(after, ProviderKind::OpenAiResponses);
    let text_tokens = t0.saturating_sub(before_img_tokens) as f64;
    let scaled = (text_tokens * (a_chars as f64) / (b_chars as f64)
        + after_img_tokens as f64)
        .round() as u64;
    (Some(scaled), bi, ai)
}

/// Metadata extracted from a newly viewed base64 image inside an edited transcript.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct ViewedImageInfo {
    pub kb: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub w: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub h: Option<u32>,
}

fn image_payload(part: &serde_json::Map<String, Value>) -> String {
    if part.get("type").and_then(Value::as_str) == Some("image") {
        if let Some(src) = part.get("source").and_then(Value::as_object) {
            return src
                .get("data")
                .or_else(|| src.get("url"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
        }
    }
    match part.get("image_url") {
        Some(Value::Object(obj)) => obj
            .get("url")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        Some(Value::String(s)) => s.clone(),
        _ => String::new(),
    }
}

fn inspect_image_size(payload: &str) -> ViewedImageInfo {
    let b64 = if payload.starts_with("data:") {
        payload.split_once("base64,").map(|(_, d)| d).unwrap_or("")
    } else {
        payload
    };
    let kb = (b64.len() * 3 / 4) / 1024;
    let mut info = ViewedImageInfo {
        kb,
        w: None,
        h: None,
    };
    let prefix_len = b64.len().min(87_384);
    let mut slice = b64[..prefix_len].to_string();
    while slice.len() % 4 != 0 {
        slice.push('=');
    }
    let Ok(head) = base64::engine::general_purpose::STANDARD.decode(slice) else {
        return info;
    };
    if head.len() >= 24 && &head[..8] == b"\x89PNG\r\n\x1a\n" {
        info.w = Some(u32::from_be_bytes([head[16], head[17], head[18], head[19]]));
        info.h = Some(u32::from_be_bytes([head[20], head[21], head[22], head[23]]));
    } else if head.len() >= 10 && (&head[..6] == b"GIF87a" || &head[..6] == b"GIF89a") {
        info.w = Some(u16::from_le_bytes([head[6], head[7]]) as u32);
        info.h = Some(u16::from_le_bytes([head[8], head[9]]) as u32);
    } else if head.len() >= 11 && &head[..3] == b"\xff\xd8\xff" {
        let mut i = 2usize;
        while i + 9 < head.len() && head[i] == 0xFF {
            let marker = head[i + 1];
            let length = u16::from_be_bytes([head[i + 2], head[i + 3]]) as usize;
            if (0xC0..=0xCF).contains(&marker) && !matches!(marker, 0xC4 | 0xC8 | 0xCC) {
                info.h = Some(u16::from_be_bytes([head[i + 5], head[i + 6]]) as u32);
                info.w = Some(u16::from_be_bytes([head[i + 7], head[i + 8]]) as u32);
                break;
            }
            if length < 2 {
                break;
            }
            i += 2 + length;
        }
    }
    info
}

fn flatten_edit_tokens(value: &Value, out: &mut Vec<(char, String)>) {
    match value {
        Value::String(s) => out.push(('t', s.clone())),
        Value::Array(arr) => {
            for item in arr {
                flatten_edit_tokens(item, out);
            }
        }
        Value::Object(map) => {
            let kind = map.get("type").and_then(Value::as_str);
            if matches!(kind, Some("input_image" | "image" | "image_url")) {
                out.push(('i', image_payload(map)));
            } else if matches!(kind, None | Some("text" | "input_text" | "output_text"))
                && map.get("text").and_then(Value::as_str).is_some()
                && !map.contains_key("content")
            {
                if let Some(t) = map.get("text").and_then(Value::as_str) {
                    out.push(('t', t.to_string()));
                }
            } else {
                let mut own = serde_json::Map::new();
                let mut keys: Vec<&String> =
                    map.keys().filter(|k| k.as_str() != "content").collect();
                keys.sort();
                for k in keys {
                    own.insert(k.clone(), map[k].clone());
                }
                let is_user_msg = own.get("role").and_then(Value::as_str) == Some("user")
                    && matches!(
                        own.get("type").and_then(Value::as_str),
                        None | Some("message")
                    );
                let tag = if is_user_msg { 'u' } else { 'o' };
                out.push((
                    tag,
                    serde_json::to_string(&Value::Object(own)).unwrap_or_default(),
                ));
                if let Some(content) = map.get("content") {
                    flatten_edit_tokens(content, out);
                }
            }
        }
        Value::Null => {}
        other => out.push(('o', serde_json::to_string(other).unwrap_or_default())),
    }
}

/// Detect whether a transcript edit ONLY attached/swapped images (the model viewing a screenshot)
/// rather than pruning or rewriting earlier conversation items.
pub fn detect_viewed_images(before: &[Value], after: &[Value]) -> Option<Vec<ViewedImageInfo>> {
    let mut a = Vec::new();
    let mut b = Vec::new();
    flatten_edit_tokens(&Value::Array(before.to_vec()), &mut a);
    flatten_edit_tokens(&Value::Array(after.to_vec()), &mut b);

    let had: HashSet<&str> = a
        .iter()
        .filter(|(k, _)| *k == 'i')
        .map(|(_, d)| d.as_str())
        .collect();
    let added: Vec<&str> = b
        .iter()
        .filter(|(k, d)| *k == 'i' && !had.contains(d.as_str()))
        .map(|(_, d)| d.as_str())
        .collect();
    if added.is_empty() {
        return None;
    }

    let a_no_img: Vec<&(char, String)> = a.iter().filter(|(k, _)| *k != 'i').collect();
    let b_no_img: Vec<&(char, String)> = b.iter().filter(|(k, _)| *k != 'i').collect();

    let mut i = 0usize;
    let mut label_chars = 0usize;
    for tok in b_no_img {
        if i < a_no_img.len() && tok == a_no_img[i] {
            i += 1;
        } else if tok.0 == 't' {
            label_chars += tok.1.chars().count();
        } else if tok.0 != 'u' {
            return None;
        }
    }
    if i < a_no_img.len() || label_chars > VIEW_LABEL_CHARS {
        return None;
    }
    Some(added.into_iter().map(inspect_image_size).collect())
}

// ---------------------------------------------------------------------------------------------
// Cross-provider transcript conversion (/model switching between Responses, Anthropic, Chat)
// ---------------------------------------------------------------------------------------------

fn plain_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|p| {
                let obj = p.as_object()?;
                let kind = obj.get("type").and_then(Value::as_str)?;
                if matches!(kind, "text" | "input_text" | "output_text") {
                    obj.get("text").and_then(Value::as_str)
                } else {
                    None
                }
            })
            .collect::<String>(),
        _ => String::new(),
    }
}

fn anthropic_tool_id(raw: &str, mapping: &mut HashMap<String, String>) -> String {
    if let Some(existing) = mapping.get(raw) {
        return existing.clone();
    }
    let valid = !raw.is_empty()
        && raw.len() <= 64
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if valid && !mapping.values().any(|v| v == raw) {
        mapping.insert(raw.to_string(), raw.to_string());
        return raw.to_string();
    }
    let stem: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .take(48)
        .collect();
    let stem = stem.trim_matches('_');
    let stem = if stem.is_empty() { "call" } else { stem };
    let digest = &sha256_hex(raw.as_bytes())[..12];
    let mut cand = format!("{stem}_{digest}");
    if cand.len() > 64 {
        cand.truncate(64);
    }
    mapping.insert(raw.to_string(), cand.clone());
    cand
}

fn to_anthropic_parts(content: Option<&Value>) -> Vec<Value> {
    match content {
        Some(Value::String(s)) if !s.is_empty() => vec![json!({"type": "text", "text": s})],
        Some(Value::Array(parts)) => {
            let mut out = Vec::new();
            for p in parts {
                let Some(obj) = p.as_object() else { continue };
                let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
                match kind {
                    "input_text" | "output_text" | "text" => {
                        if let Some(t) = obj.get("text").and_then(Value::as_str) {
                            if !t.is_empty() {
                                out.push(json!({"type": "text", "text": t}));
                            }
                        }
                    }
                    "refusal" => {
                        if let Some(r) = obj.get("refusal").and_then(Value::as_str) {
                            if !r.is_empty() {
                                out.push(json!({"type": "text", "text": r}));
                            }
                        }
                    }
                    "input_image" | "image_url" => {
                        let raw_url = match obj.get("image_url") {
                            Some(Value::Object(inner)) => inner.get("url").and_then(Value::as_str),
                            Some(Value::String(s)) => Some(s.as_str()),
                            _ => None,
                        };
                        if let Some((media, data)) = raw_url.and_then(parse_data_url) {
                            out.push(json!({
                                "type": "image",
                                "source": { "type": "base64", "media_type": media, "data": data }
                            }));
                        } else {
                            out.push(json!({"type": "text", "text": OTHER_URL_IMAGE_MARKER}));
                        }
                    }
                    _ => {}
                }
            }
            out
        }
        _ => Vec::new(),
    }
}

fn to_responses_parts(blocks: &[Value]) -> Vec<Value> {
    let mut out = Vec::new();
    for b in blocks {
        let Some(obj) = b.as_object() else { continue };
        let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
        match kind {
            "text" | "input_text" | "output_text" => {
                if let Some(t) = obj.get("text").and_then(Value::as_str) {
                    if !t.is_empty() {
                        out.push(json!({"type": "input_text", "text": t}));
                    }
                }
            }
            "image" => {
                if let Some(src) = obj.get("source").and_then(Value::as_object) {
                    if src.get("type").and_then(Value::as_str) == Some("base64") {
                        let mt = src
                            .get("media_type")
                            .and_then(Value::as_str)
                            .unwrap_or("image/png");
                        let data = src.get("data").and_then(Value::as_str).unwrap_or("");
                        out.push(json!({
                            "type": "input_image",
                            "image_url": format!("data:{mt};base64,{data}")
                        }));
                    } else {
                        out.push(json!({"type": "input_text", "text": OTHER_URL_IMAGE_MARKER}));
                    }
                }
            }
            "image_url" => {
                let url = match obj.get("image_url") {
                    Some(Value::Object(inner)) => inner.get("url").and_then(Value::as_str),
                    Some(Value::String(s)) => Some(s.as_str()),
                    _ => None,
                };
                if let Some(u) = url.filter(|u| !u.is_empty()) {
                    out.push(json!({"type": "input_image", "image_url": u}));
                }
            }
            "input_image" => {
                if let Some(u) = obj
                    .get("image_url")
                    .and_then(Value::as_str)
                    .filter(|u| !u.is_empty())
                {
                    out.push(json!({"type": "input_image", "image_url": u}));
                }
            }
            _ => {}
        }
    }
    out
}

pub fn responses_to_anthropic(items: &[Value]) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let mut id_map = HashMap::new();

    let push = |out: &mut Vec<Value>, role: &str, blocks: Vec<Value>| {
        if blocks.is_empty() {
            return;
        }
        if role == "assistant" {
            if let Some(last) = out.last_mut() {
                if last.get("role").and_then(Value::as_str) == Some("assistant") {
                    if let Some(arr) = last.get_mut("content").and_then(Value::as_array_mut) {
                        arr.extend(blocks);
                        return;
                    }
                }
            }
        }
        out.push(json!({ "role": role, "content": blocks }));
    };

    for it in items {
        let t = it.get("type").and_then(Value::as_str).unwrap_or("");
        let role = it.get("role").and_then(Value::as_str).unwrap_or("");
        match t {
            "function_call" => {
                let raw_id = it.get("call_id").and_then(Value::as_str).unwrap_or("");
                let name = it.get("name").and_then(Value::as_str).unwrap_or("");
                let args_str = it.get("arguments").and_then(Value::as_str).unwrap_or("{}");
                let input = serde_json::from_str::<Value>(args_str)
                    .ok()
                    .filter(Value::is_object)
                    .unwrap_or_else(|| json!({}));
                push(
                    &mut out,
                    "assistant",
                    vec![json!({
                        "type": "tool_use",
                        "id": anthropic_tool_id(raw_id, &mut id_map),
                        "name": name,
                        "input": input
                    })],
                );
            }
            "function_call_output" => {
                let raw_id = it.get("call_id").and_then(Value::as_str).unwrap_or("");
                let output = match it.get("output") {
                    Some(Value::String(s)) => Value::String(s.clone()),
                    other => {
                        let parts = to_anthropic_parts(other);
                        if parts.is_empty() {
                            Value::String(String::new())
                        } else {
                            Value::Array(parts)
                        }
                    }
                };
                push(
                    &mut out,
                    "user",
                    vec![json!({
                        "type": "tool_result",
                        "tool_use_id": anthropic_tool_id(raw_id, &mut id_map),
                        "content": output
                    })],
                );
            }
            "reasoning" => {}
            _ => match role {
                "developer" | "system" => {
                    out.push(json!({ "role": "system", "content": plain_text(it.get("content")) }));
                }
                "user" | "assistant" => {
                    push(&mut out, role, to_anthropic_parts(it.get("content")));
                }
                _ => {}
            },
        }
    }
    out
}

pub fn anthropic_to_responses(items: &[Value]) -> Vec<Value> {
    let mut out = Vec::new();
    for it in items {
        let role = it.get("role").and_then(Value::as_str).unwrap_or("");
        let content = it.get("content");
        if role == "system" {
            out.push(json!({
                "type": "message",
                "role": "developer",
                "content": [{ "type": "input_text", "text": plain_text(content) }]
            }));
            continue;
        }
        let blocks: Vec<Value> = match content {
            Some(Value::String(s)) => vec![json!({"type": "text", "text": s})],
            Some(Value::Array(arr)) => arr.clone(),
            _ => Vec::new(),
        };
        if role == "assistant" {
            let mut texts = Vec::new();
            for b in &blocks {
                let kind = b.get("type").and_then(Value::as_str).unwrap_or("");
                if kind == "text" {
                    if let Some(t) = b.get("text").and_then(Value::as_str).filter(|s| !s.is_empty())
                    {
                        texts.push(json!({"type": "output_text", "text": t}));
                    }
                } else if kind == "tool_use" {
                    if !texts.is_empty() {
                        out.push(json!({
                            "type": "message",
                            "role": "assistant",
                            "content": std::mem::take(&mut texts)
                        }));
                    }
                    let args = b
                        .get("input")
                        .map(|v| serde_json::to_string(v).unwrap_or_else(|_| "{}".to_string()))
                        .unwrap_or_else(|| "{}".to_string());
                    out.push(json!({
                        "type": "function_call",
                        "call_id": b.get("id").and_then(Value::as_str).unwrap_or(""),
                        "name": b.get("name").and_then(Value::as_str).unwrap_or(""),
                        "arguments": args
                    }));
                }
            }
            if !texts.is_empty() {
                out.push(json!({"type": "message", "role": "assistant", "content": texts}));
            }
        } else if role == "user" {
            let mut parts = Vec::new();
            for b in &blocks {
                if b.get("type").and_then(Value::as_str) == Some("tool_result") {
                    let rc = b.get("content");
                    let (text, images) = match rc {
                        Some(Value::Array(arr)) => {
                            let sub = to_responses_parts(arr);
                            let imgs: Vec<Value> = sub
                                .into_iter()
                                .filter(|p| p.get("type").and_then(Value::as_str) == Some("input_image"))
                                .collect();
                            (plain_text(rc), imgs)
                        }
                        Some(Value::String(s)) => (s.clone(), Vec::new()),
                        _ => (String::new(), Vec::new()),
                    };
                    out.push(json!({
                        "type": "function_call_output",
                        "call_id": b.get("tool_use_id").and_then(Value::as_str).unwrap_or(""),
                        "output": text
                    }));
                    if !images.is_empty() {
                        out.push(json!({"type": "message", "role": "user", "content": images}));
                    }
                } else {
                    parts.extend(to_responses_parts(std::slice::from_ref(b)));
                }
            }
            if !parts.is_empty() {
                out.push(json!({"type": "message", "role": "user", "content": parts}));
            }
        }
    }
    out
}

pub fn responses_to_chat(items: &[Value]) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    for it in items {
        let t = it.get("type").and_then(Value::as_str).unwrap_or("");
        let role = it.get("role").and_then(Value::as_str).unwrap_or("");
        if t == "reasoning" {
            continue;
        }
        if t == "function_call" {
            let call = json!({
                "id": it.get("call_id").and_then(Value::as_str).unwrap_or(""),
                "type": "function",
                "function": {
                    "name": it.get("name").and_then(Value::as_str).unwrap_or(""),
                    "arguments": it.get("arguments").and_then(Value::as_str).unwrap_or("{}")
                }
            });
            if let Some(last) = out.last_mut() {
                if last.get("role").and_then(Value::as_str) == Some("assistant") {
                    if let Some(obj) = last.as_object_mut() {
                        let arr = obj
                            .entry("tool_calls".to_string())
                            .or_insert_with(|| Value::Array(Vec::new()));
                        if let Some(tcs) = arr.as_array_mut() {
                            tcs.push(call);
                            continue;
                        }
                    }
                }
            }
            out.push(json!({"role": "assistant", "content": "", "tool_calls": [call]}));
        } else if t == "function_call_output" {
            let output = match it.get("output") {
                Some(Value::String(s)) => s.clone(),
                other => plain_text(other),
            };
            out.push(json!({
                "role": "tool",
                "tool_call_id": it.get("call_id").and_then(Value::as_str).unwrap_or(""),
                "content": output
            }));
        } else if matches!(role, "developer" | "system") {
            out.push(json!({"role": "user", "content": plain_text(it.get("content"))}));
        } else if role == "user" {
            match it.get("content") {
                Some(Value::String(s)) => out.push(json!({"role": "user", "content": s})),
                Some(Value::Array(arr)) => {
                    let resp_parts = to_responses_parts(arr);
                    if resp_parts
                        .iter()
                        .all(|p| p.get("type").and_then(Value::as_str) == Some("input_text"))
                    {
                        let joined: String = resp_parts
                            .iter()
                            .filter_map(|p| p.get("text").and_then(Value::as_str))
                            .collect();
                        out.push(json!({"role": "user", "content": joined}));
                    } else {
                        let parts: Vec<Value> = resp_parts
                            .into_iter()
                            .map(|p| {
                                if p.get("type").and_then(Value::as_str) == Some("input_image") {
                                    json!({"type": "image_url", "image_url": {"url": p.get("image_url")}})
                                } else {
                                    json!({"type": "text", "text": p.get("text").and_then(Value::as_str).unwrap_or("")})
                                }
                            })
                            .collect();
                        out.push(json!({"role": "user", "content": parts}));
                    }
                }
                _ => {}
            }
        } else if role == "assistant" {
            let text = plain_text(it.get("content"));
            if !text.is_empty() {
                if let Some(last) = out.last_mut() {
                    if last.get("role").and_then(Value::as_str) == Some("assistant")
                        && last.get("tool_calls").is_none()
                    {
                        let prev = last
                            .get("content")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        last["content"] = Value::String(format!("{prev}{text}"));
                        continue;
                    }
                }
                out.push(json!({"role": "assistant", "content": text}));
            }
        }
    }
    out
}

pub fn chat_to_responses(items: &[Value]) -> Vec<Value> {
    let mut out = Vec::new();
    for it in items {
        let role = it.get("role").and_then(Value::as_str).unwrap_or("");
        let content = it.get("content");
        match role {
            "system" | "developer" => {
                out.push(json!({
                    "type": "message",
                    "role": "developer",
                    "content": [{ "type": "input_text", "text": plain_text(content) }]
                }));
            }
            "user" => {
                let parts = match content {
                    Some(Value::String(s)) => vec![json!({"type": "input_text", "text": s})],
                    Some(Value::Array(arr)) => to_responses_parts(arr),
                    _ => Vec::new(),
                };
                if !parts.is_empty() {
                    out.push(json!({"type": "message", "role": "user", "content": parts}));
                }
            }
            "assistant" => {
                let text = plain_text(content);
                if !text.is_empty() {
                    out.push(json!({
                        "type": "message",
                        "role": "assistant",
                        "content": [{ "type": "output_text", "text": text }]
                    }));
                }
                if let Some(tcs) = it.get("tool_calls").and_then(Value::as_array) {
                    for tc in tcs {
                        let fn_obj = tc.get("function").and_then(Value::as_object);
                        out.push(json!({
                            "type": "function_call",
                            "call_id": tc.get("id").and_then(Value::as_str).unwrap_or(""),
                            "name": fn_obj.and_then(|f| f.get("name")).and_then(Value::as_str).unwrap_or(""),
                            "arguments": fn_obj.and_then(|f| f.get("arguments")).and_then(Value::as_str).unwrap_or("{}")
                        }));
                    }
                }
            }
            "tool" => {
                let output = match content {
                    Some(Value::String(s)) => s.clone(),
                    other => plain_text(other),
                };
                out.push(json!({
                    "type": "function_call_output",
                    "call_id": it.get("tool_call_id").and_then(Value::as_str).unwrap_or(""),
                    "output": output
                }));
            }
            _ => {}
        }
    }
    out
}

/// Convert OpenAI Responses native wire items into Gemini Native `contents` items.
pub fn responses_to_gemini(items: &[Value]) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let mut call_names: HashMap<String, String> = HashMap::new();

    let push_parts = |out: &mut Vec<Value>, role: &str, parts: Vec<Value>| {
        if parts.is_empty() {
            return;
        }
        if let Some(last) = out.last_mut() {
            if last.get("role").and_then(Value::as_str) == Some(role) {
                if let Some(arr) = last.get_mut("parts").and_then(Value::as_array_mut) {
                    arr.extend(parts);
                    return;
                }
            }
        }
        out.push(json!({ "role": role, "parts": parts }));
    };

    for it in items {
        let t = it.get("type").and_then(Value::as_str).unwrap_or("");
        let role = it.get("role").and_then(Value::as_str).unwrap_or("");
        if t == "reasoning" {
            continue;
        }
        if t == "function_call" {
            let call_id = it.get("call_id").and_then(Value::as_str).unwrap_or("");
            let name = it.get("name").and_then(Value::as_str).unwrap_or("");
            if !call_id.is_empty() && !name.is_empty() {
                call_names.insert(call_id.to_string(), name.to_string());
            }
            let args_str = it.get("arguments").and_then(Value::as_str).unwrap_or("{}");
            let args = serde_json::from_str::<Value>(args_str)
                .ok()
                .filter(Value::is_object)
                .unwrap_or_else(|| json!({}));
            let mut fc = json!({ "name": name, "args": args });
            if !call_id.is_empty() {
                fc["id"] = json!(call_id);
            }
            push_parts(&mut out, "model", vec![json!({ "functionCall": fc })]);
        } else if t == "function_call_output" {
            let call_id = it.get("call_id").and_then(Value::as_str).unwrap_or("");
            let name = call_names
                .get(call_id)
                .map(String::as_str)
                .unwrap_or("tool");
            let output = match it.get("output") {
                Some(Value::String(s)) => s.clone(),
                other => plain_text(other),
            };
            let mut fr = json!({
                "name": name,
                "response": { "output": output }
            });
            if !call_id.is_empty() {
                fr["id"] = json!(call_id);
            }
            push_parts(&mut out, "user", vec![json!({ "functionResponse": fr })]);
        } else if matches!(role, "developer" | "system") {
            let text = plain_text(it.get("content"));
            if !text.is_empty() {
                push_parts(&mut out, "user", vec![json!({ "text": text })]);
            }
        } else if role == "user" {
            let mut parts = Vec::new();
            match it.get("content") {
                Some(Value::String(s)) if !s.is_empty() => parts.push(json!({ "text": s })),
                Some(Value::Array(arr)) => {
                    for p in to_responses_parts(arr) {
                        match p.get("type").and_then(Value::as_str) {
                            Some("input_text") => {
                                if let Some(txt) = p.get("text").and_then(Value::as_str) {
                                    if !txt.is_empty() {
                                        parts.push(json!({ "text": txt }));
                                    }
                                }
                            }
                            Some("input_image") => {
                                if let Some((mime, b64)) = p
                                    .get("image_url")
                                    .and_then(Value::as_str)
                                    .and_then(parse_data_url)
                                {
                                    parts.push(json!({
                                        "inlineData": { "mimeType": mime, "data": b64 }
                                    }));
                                } else {
                                    parts.push(json!({ "text": OTHER_URL_IMAGE_MARKER }));
                                }
                            }
                            _ => {}
                        }
                    }
                }
                _ => {}
            }
            push_parts(&mut out, "user", parts);
        } else if role == "assistant" {
            let text = plain_text(it.get("content"));
            if !text.is_empty() {
                push_parts(&mut out, "model", vec![json!({ "text": text })]);
            }
        }
    }
    out
}

/// Convert Gemini Native `contents` items into OpenAI Responses native wire items.
pub fn gemini_to_responses(items: &[Value]) -> Vec<Value> {
    let mut out = Vec::new();
    let mut synthetic_counter = 0usize;
    let mut pending_by_name: HashMap<String, Vec<String>> = HashMap::new();

    for it in items {
        let role = it.get("role").and_then(Value::as_str).unwrap_or("");
        let parts = it
            .get("parts")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);

        if role == "model" {
            let mut texts = Vec::new();
            for p in parts {
                if p.get("thought").and_then(Value::as_bool) == Some(true) {
                    continue;
                }
                if let Some(txt) = p.get("text").and_then(Value::as_str) {
                    if !txt.is_empty() {
                        texts.push(json!({ "type": "output_text", "text": txt }));
                    }
                } else if let Some(fc) = p.get("functionCall").and_then(Value::as_object) {
                    if !texts.is_empty() {
                        out.push(json!({
                            "type": "message",
                            "role": "assistant",
                            "content": std::mem::take(&mut texts)
                        }));
                    }
                    let name = fc.get("name").and_then(Value::as_str).unwrap_or("");
                    let call_id = fc
                        .get("id")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(ToString::to_string)
                        .unwrap_or_else(|| {
                            synthetic_counter += 1;
                            format!("gemini_call_{synthetic_counter}")
                        });
                    pending_by_name
                        .entry(name.to_string())
                        .or_default()
                        .push(call_id.clone());
                    let args = fc
                        .get("args")
                        .map(|v| serde_json::to_string(v).unwrap_or_else(|_| "{}".to_string()))
                        .unwrap_or_else(|| "{}".to_string());
                    out.push(json!({
                        "type": "function_call",
                        "call_id": call_id,
                        "name": name,
                        "arguments": args
                    }));
                }
            }
            if !texts.is_empty() {
                out.push(json!({
                    "type": "message",
                    "role": "assistant",
                    "content": texts
                }));
            }
        } else if role == "user" {
            let mut user_parts = Vec::new();
            for p in parts {
                if let Some(fr) = p.get("functionResponse").and_then(Value::as_object) {
                    let name = fr.get("name").and_then(Value::as_str).unwrap_or("");
                    let call_id = fr
                        .get("id")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(ToString::to_string)
                        .or_else(|| {
                            pending_by_name
                                .get_mut(name)
                                .and_then(|q| (!q.is_empty()).then(|| q.remove(0)))
                        })
                        .unwrap_or_else(|| format!("gemini_resp_{name}"));
                    let resp_val = fr.get("response");
                    let output = match resp_val {
                        Some(Value::Object(map)) => map
                            .get("output")
                            .or_else(|| map.get("result"))
                            .and_then(Value::as_str)
                            .map(ToString::to_string)
                            .unwrap_or_else(|| serde_json::to_string(map).unwrap_or_default()),
                        Some(Value::String(s)) => s.clone(),
                        Some(other) => serde_json::to_string(other).unwrap_or_default(),
                        None => String::new(),
                    };
                    out.push(json!({
                        "type": "function_call_output",
                        "call_id": call_id,
                        "output": output
                    }));
                } else if let Some(txt) = p.get("text").and_then(Value::as_str) {
                    if !txt.is_empty() {
                        user_parts.push(json!({ "type": "input_text", "text": txt }));
                    }
                } else if let Some(inline) = p
                    .get("inlineData")
                    .or_else(|| p.get("inline_data"))
                    .and_then(Value::as_object)
                {
                    let mime = inline
                        .get("mimeType")
                        .or_else(|| inline.get("mime_type"))
                        .and_then(Value::as_str)
                        .unwrap_or("image/png");
                    let data = inline.get("data").and_then(Value::as_str).unwrap_or("");
                    if !data.is_empty() {
                        user_parts.push(input_image_part_from_base64(mime, data));
                    }
                }
            }
            if !user_parts.is_empty() {
                out.push(json!({
                    "type": "message",
                    "role": "user",
                    "content": user_parts
                }));
            }
        }
    }
    out
}

/// Convert a native transcript between any two kernel providers.
pub fn convert_transcript(items: &[Value], src: ProviderKind, dst: ProviderKind) -> Vec<Value> {
    if src == dst {
        return items.to_vec();
    }
    let intermediate = match src {
        ProviderKind::OpenAiResponses => items.to_vec(),
        ProviderKind::Anthropic => anthropic_to_responses(items),
        ProviderKind::OpenAiChat => chat_to_responses(items),
        ProviderKind::GeminiNative => gemini_to_responses(items),
    };
    match dst {
        ProviderKind::OpenAiResponses => intermediate,
        ProviderKind::Anthropic => responses_to_anthropic(&intermediate),
        ProviderKind::OpenAiChat => responses_to_chat(&intermediate),
        ProviderKind::GeminiNative => responses_to_gemini(&intermediate),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn middle_truncation_keeps_head_tail_and_path() {
        let text = "a".repeat(50) + &"b".repeat(50);
        let out = truncate_middle(&text, 20, Some("/tmp/out.txt"));
        assert!(out.starts_with(&"a".repeat(10)));
        assert!(out.ends_with(&"b".repeat(10)));
        assert!(out.contains("80 chars truncated; full output: /tmp/out.txt"));
    }
    #[test]
    fn smart_middle_truncation_biases_tail_snaps_to_lines_and_handles_unicode() {
        let mut lines = Vec::new();
        for i in 0..40 {
            lines.push(format!("line-{i:02}: 中文日志内容_payload_{i:02}"));
        }
        let text = lines.join("\n");
        let out = truncate_middle_smart(&text, 300, Some("/tmp/smart.txt"));
        assert!(out.starts_with("line-00:"));
        assert!(out.ends_with("line-39: 中文日志内容_payload_39"));
        assert!(out.contains("truncated; full output: /tmp/smart.txt"));
        assert!(out.contains("lines truncated"));
        let (head, tail) = out.split_once("\n…[").unwrap();
        let (_, tail) = tail.split_once("]…\n").unwrap();
        // Tail budget (~65%) should retain strictly more characters than head (~35%).
        assert!(tail.chars().count() > head.chars().count());
        // Snapped to newline boundaries: head must not end mid-line and tail must start at `line-`.
        assert!(head
            .lines()
            .last()
            .unwrap()
            .ends_with(&format!("_{:02}", head.lines().count() - 1)));
        assert!(tail.starts_with("line-"));
        // Short strings and limit=0 pass through verbatim.
        assert_eq!(truncate_middle_smart("short", 100, None), "short");
        assert_eq!(truncate_middle_smart(&text, 0, None), text);
    }

    #[test]
    fn round_trips_transcript_across_all_three_providers() {
        let resp_items = vec![
            json!({"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hello"}]}),
            json!({"type": "reasoning", "encrypted_content": "secret_blob"}),
            json!({"type": "function_call", "call_id": "call|very/weird:id", "name": "bash", "arguments": "{\"command\":\"ls\",\"description\":\"List files\"}"}),
            json!({"type": "function_call_output", "call_id": "call|very/weird:id", "output": "README.md\n[exit 0, 0.1s]"}),
        ];

        let anth = convert_transcript(
            &resp_items,
            ProviderKind::OpenAiResponses,
            ProviderKind::Anthropic,
        );
        // Reasoning dropped, tool_use ID sanitized for Anthropic regex, tool_result paired with same sanitized ID
        assert_eq!(anth.len(), 3);
        let tool_use_id = anth[1]["content"][0]["id"].as_str().unwrap();
        let tool_res_id = anth[2]["content"][0]["tool_use_id"].as_str().unwrap();
        assert_eq!(tool_use_id, tool_res_id);
        assert!(tool_use_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'));

        let chat = convert_transcript(&anth, ProviderKind::Anthropic, ProviderKind::OpenAiChat);
        assert_eq!(chat[0]["role"], "user");
        assert_eq!(chat[1]["role"], "assistant");
        assert_eq!(chat[2]["role"], "tool");
        assert_eq!(chat[1]["tool_calls"][0]["id"], chat[2]["tool_call_id"]);
    }

    #[test]
    fn detects_pure_image_viewing_edits() {
        let png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x10\x00\x00\x00\x20\x08\x02\x00\x00\x00";
        assert_eq!(sniff_image_mime(png), Some("image/png"));
        let img = input_image_part(png).unwrap();

        let before = vec![json!({
            "type": "message", "role": "user", "content": [{"type": "input_text", "text": "check screen"}]
        })];
        let after = vec![
            before[0].clone(),
            json!({
                "type": "message", "role": "user",
                "content": [{"type": "input_text", "text": "[screenshot]"}, img]
            }),
        ];
        let viewed = detect_viewed_images(&before, &after).expect("should detect pure image view");
        assert_eq!(viewed.len(), 1);
        assert_eq!(viewed[0].w, Some(16));
        assert_eq!(viewed[0].h, Some(32));
    }
}
