//! Outgoing wire-payload image budgeting and historical image reference downgrade.
//!
//! Operates strictly on outgoing request copies so the persisted `transcript.json`
//! and in-memory history remain intact for replay, UI rendering, and model inspection.
//!
//! Two-stage wire projection:
//! 1. **Historical image downgrade**: Any image attached in an earlier user or tool
//!    item that has already been followed by an assistant response (assistant message,
//!    tool call, or reasoning item) is replaced with a concise text reference marker.
//! 2. **Dynamic context-window budgeting**: Remaining current-turn images are budgeted
//!    against the active model's `context_window` after reserving output and input
//!    safety headroom plus non-image prompt/tool/transcript text tokens, as well as a
//!    per-request image count ceiling. Excess images are replaced in place with a
//!    concise budget-omitted marker (newest messages win; within a single message,
//!    earlier images keep their original order).

use base64::Engine;
use serde_json::{json, Map, Value};

use crate::config::{FreehandConfig, ProviderKind};
use crate::transcript::IMAGE_TOKENS_EST;

pub const HISTORICAL_IMAGE_MARKER: &str =
    "[historical image already inspected in an earlier turn; inline bytes omitted to save context]";
pub const BUDGET_OMITTED_IMAGE_MARKER: &str =
    "[image omitted to fit context window budget; reattach or inspect in smaller batches if needed]";

/// Fallback context window when the active model config does not specify one.
pub const DEFAULT_FALLBACK_CONTEXT_WINDOW: u64 = 128_000;
/// Hard ceiling on inline images sent in a single outgoing wire request.
pub const DEFAULT_MAX_IMAGES_PER_REQUEST: usize = 20;
/// Input safety margin reserved alongside output headroom (capped at `window / 3`).
pub const INPUT_SAFETY_RESERVE_TOKENS: u64 = 10_000;

const AUTOMATIC_MAX_OUTPUT_TOKEN_TIERS: [u64; 5] = [8_000, 16_000, 24_000, 32_000, 64_000];
const MAX_OUTPUT_64K_MIN_CONTEXT_WINDOW: u64 = 400_000;

/// Active model image budgeting parameters for one outgoing request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ImageBudgetConfig {
    pub context_window: Option<u64>,
    pub max_output_tokens: Option<u32>,
    pub max_images_per_request: usize,
}

impl ImageBudgetConfig {
    pub fn from_freehand_config(cfg: &FreehandConfig) -> Self {
        Self {
            context_window: cfg.context_window,
            max_output_tokens: cfg.max_output_tokens,
            max_images_per_request: DEFAULT_MAX_IMAGES_PER_REQUEST,
        }
    }

    pub fn effective_context_window(&self) -> u64 {
        self.context_window
            .filter(|&w| w > 0)
            .unwrap_or(DEFAULT_FALLBACK_CONTEXT_WINDOW)
    }

    /// Available input token budget after reserving output and safety headroom.
    pub fn available_input_tokens(&self) -> u64 {
        let window = self.effective_context_window();
        let output_reserve = self
            .max_output_tokens
            .map(u64::from)
            .unwrap_or_else(|| automatic_max_output_tokens(window));
        let safety_reserve = INPUT_SAFETY_RESERVE_TOKENS.min(window / 3);
        window
            .saturating_sub(output_reserve)
            .saturating_sub(safety_reserve)
    }
}

/// Summary of wire image projection applied to an outgoing request.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ImageProjectionStats {
    pub historical_downgraded: usize,
    pub budget_trimmed: usize,
    pub kept_images: usize,
    pub estimated_image_tokens: u64,
    pub image_token_budget: u64,
}

/// Largest supported automatic output reserve tier that does not exceed one quarter
/// of the model context window (matching OpenBitFun core's tier policy).
pub fn automatic_max_output_tokens(context_window: u64) -> u64 {
    let quarter = context_window / 4;
    AUTOMATIC_MAX_OUTPUT_TOKEN_TIERS
        .iter()
        .rev()
        .copied()
        .filter(|&tier| tier != 64_000 || context_window >= MAX_OUTPUT_64K_MIN_CONTEXT_WINDOW)
        .find(|&tier| tier <= quarter)
        .unwrap_or(quarter)
}

/// Returns `true` if `part` is a native image content block in any supported provider format.
pub fn is_image_part(part: &Value) -> bool {
    let Some(obj) = part.as_object() else {
        return false;
    };
    matches!(
        obj.get("type").and_then(Value::as_str),
        Some("input_image" | "image" | "image_url")
    ) || obj
        .get("inlineData")
        .or_else(|| obj.get("inline_data"))
        .and_then(Value::as_object)
        .and_then(|d| d.get("mimeType").or_else(|| d.get("mime_type")))
        .and_then(Value::as_str)
        .is_some_and(|m| m.starts_with("image/"))
}

/// Returns `true` if `item` represents an assistant response (confirming the model
/// has already received and inspected all preceding transcript items).
fn is_assistant_item(item: &Value) -> bool {
    matches!(
        item.get("role").and_then(Value::as_str),
        Some("assistant" | "model")
    ) || matches!(
        item.get("type").and_then(Value::as_str),
        Some("function_call" | "reasoning")
    )
}

fn image_detail(part: &Value) -> Option<&str> {
    let obj = part.as_object()?;
    obj.get("detail")
        .and_then(Value::as_str)
        .or_else(|| {
            obj.get("image_url")
                .and_then(Value::as_object)
                .and_then(|u| u.get("detail"))
                .and_then(Value::as_str)
        })
}

fn extract_inline_base64(part: &Value) -> Option<&str> {
    let obj = part.as_object()?;
    if let Some(inline) = obj
        .get("inlineData")
        .or_else(|| obj.get("inline_data"))
        .and_then(Value::as_object)
    {
        return inline.get("data").and_then(Value::as_str);
    }
    if obj.get("type").and_then(Value::as_str) == Some("image") {
        let src = obj.get("source")?.as_object()?;
        if src.get("type").and_then(Value::as_str) == Some("base64") {
            return src.get("data").and_then(Value::as_str);
        }
        return None;
    }
    let url = match obj.get("image_url") {
        Some(Value::String(s)) => s.as_str(),
        Some(Value::Object(inner)) => inner.get("url").and_then(Value::as_str)?,
        _ => return None,
    };
    let rest = url.strip_prefix("data:")?;
    let (_, data) = rest.split_once(";base64,")?;
    Some(data)
}

fn extract_non_inline_reference(part: &Value) -> Option<(&'static str, &str)> {
    let obj = part.as_object()?;
    if let Some(path) = obj
        .get("path")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(("path", path));
    }
    let url = if obj.get("type").and_then(Value::as_str) == Some("image") {
        obj.get("source")
            .and_then(Value::as_object)
            .and_then(|s| s.get("url"))
            .and_then(Value::as_str)
    } else {
        match obj.get("image_url") {
            Some(Value::String(s)) => Some(s.as_str()),
            Some(Value::Object(inner)) => inner.get("url").and_then(Value::as_str),
            _ => None,
        }
    }?;
    if url.starts_with("https://") || url.starts_with("http://") {
        return Some(("url", url));
    }
    None
}

/// Decode `(width, height)` from inline base64 PNG, JPEG, GIF, or WEBP headers.
pub fn decode_inline_image_dimensions(b64: &str) -> Option<(u32, u32)> {
    let trimmed = b64.trim();
    if trimmed.is_empty() {
        return None;
    }
    let prefix_len = trimmed.len().min(87_384);
    let mut slice = trimmed[..prefix_len].to_string();
    while slice.len() % 4 != 0 {
        slice.push('=');
    }
    let head = base64::engine::general_purpose::STANDARD.decode(slice).ok()?;
    if head.len() >= 24 && &head[..8] == b"\x89PNG\r\n\x1a\n" {
        let w = u32::from_be_bytes([head[16], head[17], head[18], head[19]]);
        let h = u32::from_be_bytes([head[20], head[21], head[22], head[23]]);
        return (w > 0 && h > 0).then_some((w, h));
    }
    if head.len() >= 10 && (&head[..6] == b"GIF87a" || &head[..6] == b"GIF89a") {
        let w = u16::from_le_bytes([head[6], head[7]]) as u32;
        let h = u16::from_le_bytes([head[8], head[9]]) as u32;
        return (w > 0 && h > 0).then_some((w, h));
    }
    if head.len() >= 11 && &head[..3] == b"\xff\xd8\xff" {
        let mut i = 2usize;
        while i + 9 < head.len() && head[i] == 0xFF {
            let marker = head[i + 1];
            let length = u16::from_be_bytes([head[i + 2], head[i + 3]]) as usize;
            if (0xC0..=0xCF).contains(&marker) && !matches!(marker, 0xC4 | 0xC8 | 0xCC) {
                let h = u16::from_be_bytes([head[i + 5], head[i + 6]]) as u32;
                let w = u16::from_be_bytes([head[i + 7], head[i + 8]]) as u32;
                return (w > 0 && h > 0).then_some((w, h));
            }
            if length < 2 {
                break;
            }
            i += 2 + length;
        }
    }
    if head.len() >= 30 && &head[..4] == b"RIFF" && &head[8..12] == b"WEBP" {
        let chunk = &head[12..16];
        if chunk == b"VP8X" {
            let w = 1 + (head[24] as u32 | ((head[25] as u32) << 8) | ((head[26] as u32) << 16));
            let h = 1 + (head[27] as u32 | ((head[28] as u32) << 8) | ((head[29] as u32) << 16));
            return (w > 0 && h > 0).then_some((w, h));
        }
        if chunk == b"VP8 " && head.len() >= 30 && &head[23..26] == b"\x9d\x01\x2a" {
            let w = (u16::from_le_bytes([head[26], head[27]]) & 0x3FFF) as u32;
            let h = (u16::from_le_bytes([head[28], head[29]]) & 0x3FFF) as u32;
            return (w > 0 && h > 0).then_some((w, h));
        }
        if chunk == b"VP8L" && head.len() >= 25 && head[20] == 0x2F {
            let bits = u32::from_le_bytes([head[21], head[22], head[23], head[24]]);
            let w = (bits & 0x3FFF) + 1;
            let h = ((bits >> 14) & 0x3FFF) + 1;
            return (w > 0 && h > 0).then_some((w, h));
        }
    }
    None
}

fn estimate_tokens_for_dimensions(w: u32, h: u32, provider: ProviderKind) -> u64 {
    let mut wf = w as f64;
    let mut hf = h as f64;
    match provider {
        ProviderKind::Anthropic => {
            let max_edge = wf.max(hf);
            if max_edge > 1568.0 {
                let scale = 1568.0 / max_edge;
                wf *= scale;
                hf *= scale;
            }
            let pixels = wf * hf;
            if pixels > 1_150_000.0 {
                let scale = (1_150_000.0 / pixels).sqrt();
                wf *= scale;
                hf *= scale;
            }
            ((wf * hf) / 750.0).ceil().max(85.0) as u64
        }
        ProviderKind::OpenAiResponses | ProviderKind::OpenAiChat => {
            if wf > 2048.0 || hf > 2048.0 {
                let scale = (2048.0 / wf).min(2048.0 / hf);
                wf *= scale;
                hf *= scale;
            }
            let min_edge = wf.min(hf);
            if min_edge > 768.0 {
                let scale = 768.0 / min_edge;
                wf *= scale;
                hf *= scale;
            }
            let tiles_x = (wf / 512.0).ceil().max(1.0) as u64;
            let tiles_y = (hf / 512.0).ceil().max(1.0) as u64;
            85 + 170 * tiles_x * tiles_y
        }
        ProviderKind::GeminiNative => {
            // Gemini tiles images into 768x768 chunks at ~258 tokens per tile.
            if wf <= 384.0 && hf <= 384.0 {
                258
            } else {
                let tiles_x = (wf / 768.0).ceil().max(1.0) as u64;
                let tiles_y = (hf / 768.0).ceil().max(1.0) as u64;
                258 * tiles_x * tiles_y
            }
        }
    }
}

/// Estimate the vision token cost of one image content block dynamically from its
/// detail level and decoded pixel dimensions (falling back to `IMAGE_TOKENS_EST`
/// when dimensions are unavailable).
pub fn estimate_image_part_tokens(part: &Value, provider: ProviderKind) -> u64 {
    if image_detail(part).is_some_and(|d| d.eq_ignore_ascii_case("low")) {
        return 85;
    }
    if let Some(b64) = extract_inline_base64(part) {
        if let Some((w, h)) = decode_inline_image_dimensions(b64) {
            return estimate_tokens_for_dimensions(w, h, provider);
        }
    }
    IMAGE_TOKENS_EST
}

/// Sum dynamic estimated vision tokens across all image blocks in `items`.
pub fn estimate_images_tokens(items: &[Value], provider: ProviderKind) -> u64 {
    fn walk(value: &Value, provider: ProviderKind, total: &mut u64) {
        match value {
            Value::Array(arr) => {
                for item in arr {
                    walk(item, provider, total);
                }
            }
            Value::Object(map) => {
                if is_image_part(value) {
                    *total = total.saturating_add(estimate_image_part_tokens(value, provider));
                    return;
                }
                for val in map.values() {
                    walk(val, provider, total);
                }
            }
            _ => {}
        }
    }
    let mut total = 0u64;
    for item in items {
        walk(item, provider, &mut total);
    }
    total
}

fn replacement_text_part(original: &Value, text: String, provider: ProviderKind) -> Value {
    let mut out = Map::new();
    match provider {
        ProviderKind::GeminiNative => {
            out.insert("text".to_string(), json!(text));
            return Value::Object(out);
        }
        ProviderKind::OpenAiResponses => {
            out.insert("type".to_string(), json!("input_text"));
        }
        ProviderKind::Anthropic | ProviderKind::OpenAiChat => {
            out.insert("type".to_string(), json!("text"));
        }
    }
    out.insert("text".to_string(), json!(text));
    if let Some(cc) = original.get("cache_control") {
        out.insert("cache_control".to_string(), cc.clone());
    }
    Value::Object(out)
}

fn historical_marker_for_part(part: &Value) -> String {
    if let Some((kind, reference)) = extract_non_inline_reference(part) {
        format!(
            "[historical image already inspected in an earlier turn ({kind}: {reference}); inline bytes omitted to save context]"
        )
    } else {
        HISTORICAL_IMAGE_MARKER.to_string()
    }
}

fn downgrade_parts_array(parts: &mut [Value], provider: ProviderKind) -> usize {
    let mut replaced = 0usize;
    for part in parts.iter_mut() {
        if is_image_part(part) {
            let marker = historical_marker_for_part(part);
            *part = replacement_text_part(part, marker, provider);
            replaced += 1;
        } else if part.get("type").and_then(Value::as_str) == Some("tool_result") {
            if let Some(inner) = part.get_mut("content").and_then(Value::as_array_mut) {
                replaced += downgrade_parts_array(inner, provider);
            }
        }
    }
    replaced
}

fn downgrade_item_images(item: &mut Value, provider: ProviderKind) -> usize {
    let mut replaced = 0usize;
    if let Some(arr) = item.get_mut("content").and_then(Value::as_array_mut) {
        replaced += downgrade_parts_array(arr, provider);
    }
    if let Some(arr) = item.get_mut("parts").and_then(Value::as_array_mut) {
        replaced += downgrade_parts_array(arr, provider);
    }
    if item.get("type").and_then(Value::as_str) == Some("function_call_output") {
        if let Some(arr) = item.get_mut("output").and_then(Value::as_array_mut) {
            replaced += downgrade_parts_array(arr, provider);
        }
    }
    replaced
}

/// Replace inline image payloads in items that precede the latest assistant response
/// with concise text reference markers, leaving current-turn images untouched.
pub fn downgrade_historical_images(items: &mut [Value], provider: ProviderKind) -> usize {
    let Some(last_assistant_idx) = items.iter().rposition(is_assistant_item) else {
        return 0;
    };
    let mut replaced = 0usize;
    for item in &mut items[..last_assistant_idx] {
        replaced += downgrade_item_images(item, provider);
    }
    replaced
}

fn estimate_non_image_tokens_value(value: &Value) -> u64 {
    fn chars(v: &Value) -> u64 {
        match v {
            Value::String(s) => s.chars().count() as u64,
            Value::Array(arr) => arr.iter().map(chars).sum(),
            Value::Object(map) => {
                if is_image_part(v) {
                    return 0;
                }
                map.iter()
                    .filter(|(k, _)| {
                        !matches!(
                            k.as_str(),
                            "id" | "signature"
                                | "encrypted_content"
                                | "thought_signature"
                                | "thoughtSignature"
                        )
                    })
                    .map(|(_, val)| chars(val))
                    .sum()
            }
            _ => 0,
        }
    }
    chars(value).div_ceil(4)
}

#[derive(Debug, Clone, Copy)]
enum ImageSlot {
    Content(usize),
    ToolResultContent { outer: usize, inner: usize },
    FunctionCallOutput(usize),
}

fn collect_item_image_slots(item: &Value, provider: ProviderKind) -> Vec<(ImageSlot, u64)> {
    let mut slots = Vec::new();
    if let Some(arr) = item.get("content").and_then(Value::as_array) {
        for (outer, part) in arr.iter().enumerate() {
            if is_image_part(part) {
                slots.push((
                    ImageSlot::Content(outer),
                    estimate_image_part_tokens(part, provider),
                ));
            } else if part.get("type").and_then(Value::as_str) == Some("tool_result") {
                if let Some(inner_arr) = part.get("content").and_then(Value::as_array) {
                    for (inner, nested) in inner_arr.iter().enumerate() {
                        if is_image_part(nested) {
                            slots.push((
                                ImageSlot::ToolResultContent { outer, inner },
                                estimate_image_part_tokens(nested, provider),
                            ));
                        }
                    }
                }
            }
        }
    }
    if item.get("type").and_then(Value::as_str) == Some("function_call_output") {
        if let Some(arr) = item.get("output").and_then(Value::as_array) {
            for (idx, part) in arr.iter().enumerate() {
                if is_image_part(part) {
                    slots.push((
                        ImageSlot::FunctionCallOutput(idx),
                        estimate_image_part_tokens(part, provider),
                    ));
                }
            }
        }
    }
    slots
}

fn replace_slot_with_budget_marker(item: &mut Value, slot: ImageSlot, provider: ProviderKind) {
    let target = match slot {
        ImageSlot::Content(idx) => item
            .get_mut("content")
            .and_then(Value::as_array_mut)
            .and_then(|arr| arr.get_mut(idx)),
        ImageSlot::ToolResultContent { outer, inner } => item
            .get_mut("content")
            .and_then(Value::as_array_mut)
            .and_then(|arr| arr.get_mut(outer))
            .and_then(|tr| tr.get_mut("content"))
            .and_then(Value::as_array_mut)
            .and_then(|arr| arr.get_mut(inner)),
        ImageSlot::FunctionCallOutput(idx) => item
            .get_mut("output")
            .and_then(Value::as_array_mut)
            .and_then(|arr| arr.get_mut(idx)),
    };
    if let Some(part) = target {
        *part = replacement_text_part(part, BUDGET_OMITTED_IMAGE_MARKER.to_string(), provider);
    }
}

/// Enforce the dynamic context-window image token budget and per-request image count
/// cap across remaining images in `items`.
///
/// Newer items take priority over older items; within a single item, images are kept
/// in their original order until the remaining token or count budget is exhausted.
pub fn enforce_image_budget(
    items: &mut [Value],
    provider: ProviderKind,
    prompt: &str,
    tools: &[Value],
    budget: &ImageBudgetConfig,
) -> ImageProjectionStats {
    let available_input = budget.available_input_tokens();
    let non_image_tokens = estimate_non_image_tokens_value(&json!(prompt))
        .saturating_add(
            tools
                .iter()
                .map(estimate_non_image_tokens_value)
                .sum::<u64>(),
        )
        .saturating_add(
            items
                .iter()
                .map(estimate_non_image_tokens_value)
                .sum::<u64>(),
        );
    let image_token_budget = available_input.saturating_sub(non_image_tokens);

    let mut kept_images = 0usize;
    let mut budget_trimmed = 0usize;
    let mut used_image_tokens = 0u64;

    for item in items.iter_mut().rev() {
        let slots = collect_item_image_slots(item, provider);
        if slots.is_empty() {
            continue;
        }
        let mut to_trim = Vec::new();
        for (slot, cost) in slots {
            if kept_images < budget.max_images_per_request
                && used_image_tokens.saturating_add(cost) <= image_token_budget
            {
                kept_images += 1;
                used_image_tokens = used_image_tokens.saturating_add(cost);
            } else {
                to_trim.push(slot);
            }
        }
        for slot in to_trim {
            replace_slot_with_budget_marker(item, slot, provider);
            budget_trimmed += 1;
        }
    }

    ImageProjectionStats {
        historical_downgraded: 0,
        budget_trimmed,
        kept_images,
        estimated_image_tokens: used_image_tokens,
        image_token_budget,
    }
}

/// Run full outgoing wire image projection:
/// 1. Downgrade historical already-inspected images to concise text references.
/// 2. Enforce dynamic context-window token & count budget on remaining images.
pub fn project_wire_images(
    items: &mut [Value],
    provider: ProviderKind,
    prompt: &str,
    tools: &[Value],
    budget: &ImageBudgetConfig,
) -> ImageProjectionStats {
    let historical_downgraded = downgrade_historical_images(items, provider);
    let mut stats = enforce_image_budget(items, provider, prompt, tools, budget);
    stats.historical_downgraded = historical_downgraded;
    stats
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::providers::{anthropic, openai_chat, openai_responses, SendContext};
    use tokio_util::sync::CancellationToken;

    fn png_data_url(width: u32, height: u32) -> String {
        let mut bytes = Vec::with_capacity(24);
        bytes.extend_from_slice(b"\x89PNG\r\n\x1a\n");
        bytes.extend_from_slice(&13u32.to_be_bytes());
        bytes.extend_from_slice(b"IHDR");
        bytes.extend_from_slice(&width.to_be_bytes());
        bytes.extend_from_slice(&height.to_be_bytes());
        let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
        format!("data:image/png;base64,{b64}")
    }

    fn png_base64(width: u32, height: u32) -> String {
        png_data_url(width, height)
            .split_once(";base64,")
            .unwrap()
            .1
            .to_string()
    }

    fn count_images_in_value(value: &Value) -> usize {
        match value {
            Value::Array(arr) => arr.iter().map(count_images_in_value).sum(),
            Value::Object(map) => {
                if is_image_part(value) {
                    1
                } else {
                    map.values().map(count_images_in_value).sum()
                }
            }
            _ => 0,
        }
    }

    #[test]
    fn historical_images_are_downgraded_after_assistant_reply_across_all_providers() {
        let img_url = png_data_url(1024, 1024);
        let img_b64 = png_base64(1024, 1024);

        // 1. OpenAI Responses (user image + tool output image before assistant reply)
        let mut resp_items = vec![
            json!({
                "type": "message",
                "role": "user",
                "content": [
                    {"type": "input_text", "text": "Inspect first screenshot"},
                    {"type": "input_image", "image_url": img_url, "detail": "auto"}
                ]
            }),
            json!({
                "type": "function_call",
                "call_id": "call-1",
                "name": "bash",
                "arguments": "{}"
            }),
            json!({
                "type": "function_call_output",
                "call_id": "call-1",
                "output": [
                    {"type": "input_text", "text": "captured"},
                    {"type": "input_image", "image_url": img_url, "detail": "auto"}
                ]
            }),
            json!({
                "type": "message",
                "role": "assistant",
                "content": [{"type": "output_text", "text": "I inspected both screenshots."}]
            }),
            json!({
                "type": "message",
                "role": "user",
                "content": [{"type": "input_text", "text": "Now summarize."}]
            }),
        ];
        let budget = ImageBudgetConfig {
            context_window: Some(128_000),
            max_output_tokens: Some(4_096),
            max_images_per_request: 20,
        };
        let stats = project_wire_images(
            &mut resp_items,
            ProviderKind::OpenAiResponses,
            "system",
            &[],
            &budget,
        );
        assert_eq!(stats.historical_downgraded, 2);
        assert_eq!(stats.kept_images, 0);
        assert_eq!(count_images_in_value(&Value::Array(resp_items.clone())), 0);
        assert_eq!(resp_items[0]["content"][0]["text"], "Inspect first screenshot");
        assert_eq!(resp_items[0]["content"][1]["type"], "input_text");
        assert_eq!(resp_items[0]["content"][1]["text"], HISTORICAL_IMAGE_MARKER);
        assert_eq!(resp_items[2]["output"][1]["type"], "input_text");
        assert_eq!(resp_items[2]["output"][1]["text"], HISTORICAL_IMAGE_MARKER);

        // Idempotent on second pass.
        let second = project_wire_images(
            &mut resp_items,
            ProviderKind::OpenAiResponses,
            "system",
            &[],
            &budget,
        );
        assert_eq!(second.historical_downgraded, 0);

        // 2. Anthropic (direct user image + nested tool_result image + cache_control preserved)
        let mut anth_items = vec![
            json!({
                "role": "user",
                "content": [
                    {"type": "text", "text": "Look at this"},
                    {
                        "type": "image",
                        "source": {"type": "base64", "media_type": "image/png", "data": img_b64},
                        "cache_control": {"type": "ephemeral"}
                    }
                ]
            }),
            json!({
                "role": "assistant",
                "content": [{"type": "tool_use", "id": "t1", "name": "bash", "input": {}}]
            }),
            json!({
                "role": "user",
                "content": [{
                    "type": "tool_result",
                    "tool_use_id": "t1",
                    "content": [
                        {"type": "text", "text": "screenshot"},
                        {"type": "image", "path": "shots/screen.png"}
                    ]
                }]
            }),
            json!({
                "role": "assistant",
                "content": [{"type": "text", "text": "Reviewed."}]
            }),
            json!({
                "role": "user",
                "content": [{"type": "text", "text": "Continue"}]
            }),
        ];
        let anth_stats = project_wire_images(
            &mut anth_items,
            ProviderKind::Anthropic,
            "system",
            &[],
            &budget,
        );
        assert_eq!(anth_stats.historical_downgraded, 2);
        assert_eq!(count_images_in_value(&Value::Array(anth_items.clone())), 0);
        assert_eq!(anth_items[0]["content"][1]["type"], "text");
        assert_eq!(anth_items[0]["content"][1]["text"], HISTORICAL_IMAGE_MARKER);
        assert_eq!(
            anth_items[0]["content"][1]["cache_control"],
            json!({"type": "ephemeral"})
        );
        let nested_marker = anth_items[2]["content"][0]["content"][1]["text"]
            .as_str()
            .unwrap();
        assert!(nested_marker.contains("shots/screen.png"));
        assert!(nested_marker.contains("historical image already inspected"));

        // 3. OpenAI Chat
        let mut chat_items = vec![
            json!({
                "role": "user",
                "content": [
                    {"type": "text", "text": "Old image"},
                    {"type": "image_url", "image_url": {"url": img_url}}
                ]
            }),
            json!({"role": "assistant", "content": "Got it."}),
            json!({"role": "user", "content": "Follow-up"}),
        ];
        let chat_stats = project_wire_images(
            &mut chat_items,
            ProviderKind::OpenAiChat,
            "system",
            &[],
            &budget,
        );
        assert_eq!(chat_stats.historical_downgraded, 1);
        assert_eq!(chat_items[0]["content"][1]["type"], "text");
        assert_eq!(chat_items[0]["content"][1]["text"], HISTORICAL_IMAGE_MARKER);
    }

    #[test]
    fn preserves_current_turn_images_while_downgrading_only_historical_ones() {
        let old_url = png_data_url(800, 600);
        let current_url = png_data_url(640, 480);
        let mut items = vec![
            json!({
                "type": "message",
                "role": "user",
                "content": [
                    {"type": "input_text", "text": "Turn 1"},
                    {"type": "input_image", "image_url": old_url, "detail": "auto"}
                ]
            }),
            json!({
                "type": "message",
                "role": "assistant",
                "content": [{"type": "output_text", "text": "Seen turn 1"}]
            }),
            json!({
                "type": "message",
                "role": "user",
                "content": [
                    {"type": "input_text", "text": "Turn 2"},
                    {"type": "input_image", "image_url": current_url, "detail": "auto"}
                ]
            }),
        ];
        let budget = ImageBudgetConfig {
            context_window: Some(64_000),
            max_output_tokens: Some(4_096),
            max_images_per_request: 10,
        };
        let stats = project_wire_images(
            &mut items,
            ProviderKind::OpenAiResponses,
            "system",
            &[],
            &budget,
        );
        assert_eq!(stats.historical_downgraded, 1);
        assert_eq!(stats.budget_trimmed, 0);
        assert_eq!(stats.kept_images, 1);
        assert_eq!(items[0]["content"][1]["type"], "input_text");
        assert_eq!(items[0]["content"][1]["text"], HISTORICAL_IMAGE_MARKER);
        assert_eq!(items[2]["content"][1]["type"], "input_image");
        assert_eq!(items[2]["content"][1]["image_url"], current_url);
    }

    #[test]
    fn trims_current_turn_images_when_exceeding_context_window_budget() {
        // Each 1920x1080 image on OpenAI = 1105 tokens (85 + 170 * 3 * 2).
        let big_url = png_data_url(1920, 1080);
        let img_part = json!({"type": "input_image", "image_url": big_url, "detail": "auto"});
        assert_eq!(
            estimate_image_part_tokens(&img_part, ProviderKind::OpenAiResponses),
            1105
        );

        // Window = 8_000, max_output = 2_000, safety_reserve = min(10_000, 8_000/3) = 2_666
        // => available_input = 3_334. After tiny text, at most 2 images (2_210 tokens) fit;
        // 3 images (3_315) + text > 3_334 or 4 images definitely exceed budget.
        let mut items = vec![json!({
            "type": "message",
            "role": "user",
            "content": [
                {"type": "input_text", "text": "Compare all five high-res screenshots carefully."},
                {"type": "input_image", "image_url": png_data_url(1920, 1080), "detail": "auto"},
                {"type": "input_image", "image_url": png_data_url(1920, 1080), "detail": "auto"},
                {"type": "input_image", "image_url": png_data_url(1920, 1080), "detail": "auto"},
                {"type": "input_image", "image_url": png_data_url(1920, 1080), "detail": "auto"},
                {"type": "input_image", "image_url": png_data_url(1920, 1080), "detail": "auto"}
            ]
        })];
        let budget = ImageBudgetConfig {
            context_window: Some(8_000),
            max_output_tokens: Some(2_000),
            max_images_per_request: 20,
        };
        let stats = project_wire_images(
            &mut items,
            ProviderKind::OpenAiResponses,
            "You are a helpful coding assistant with a concise prompt.",
            &[],
            &budget,
        );
        assert_eq!(stats.historical_downgraded, 0);
        assert_eq!(stats.kept_images, 2);
        assert_eq!(stats.budget_trimmed, 3);
        assert!(stats.estimated_image_tokens <= stats.image_token_budget);
        // First 2 images kept in original order; last 3 replaced with budget marker.
        assert_eq!(items[0]["content"][1]["type"], "input_image");
        assert_eq!(items[0]["content"][2]["type"], "input_image");
        for idx in 3..=5 {
            assert_eq!(items[0]["content"][idx]["type"], "input_text");
            assert_eq!(items[0]["content"][idx]["text"], BUDGET_OMITTED_IMAGE_MARKER);
        }
    }

    #[test]
    fn provider_request_builders_project_without_mutating_original_transcript() {
        let mut cfg = FreehandConfig::default();
        cfg.context_window = Some(8_000);
        cfg.max_output_tokens = Some(2_000);

        let old_url = png_data_url(1920, 1080);
        let new_url = png_data_url(1920, 1080);
        let original_items = vec![
            json!({
                "type": "message",
                "role": "user",
                "content": [
                    {"type": "input_text", "text": "Old turn"},
                    {"type": "input_image", "image_url": old_url, "detail": "auto"}
                ]
            }),
            json!({
                "type": "message",
                "role": "assistant",
                "content": [{"type": "output_text", "text": "Analyzed old turn."}]
            }),
            json!({
                "type": "message",
                "role": "user",
                "content": [
                    {"type": "input_text", "text": "New turn with 4 images"},
                    {"type": "input_image", "image_url": new_url, "detail": "auto"},
                    {"type": "input_image", "image_url": new_url, "detail": "auto"},
                    {"type": "input_image", "image_url": new_url, "detail": "auto"},
                    {"type": "input_image", "image_url": new_url, "detail": "auto"}
                ]
            }),
        ];
        let snapshot = original_items.clone();

        let mut ends = Vec::new();
        let mut no_stream_opts = false;
        let mut unsupported_reasoning = std::collections::HashSet::new();
        let mut before_send = |_: &crate::providers::OutgoingRequestInfo<'_>| {};
        let mut on_stream = |_: crate::providers::StreamEvent| {};
        let ctx = SendContext {
            cfg: &cfg,
            prompt: "system prompt",
            items: &original_items,
            tools: &[],
            session_id: "s1",
            api_key: None,
            request_ends: &mut ends,
            no_stream_options: &mut no_stream_opts,
            unsupported_reasoning_fields: &mut unsupported_reasoning,
            cancel: CancellationToken::new(),
            before_send: &mut before_send,
            on_stream: &mut on_stream,
        };

        let resp_body = openai_responses::build_request_body(&ctx);
        assert_eq!(original_items, snapshot, "persisted transcript must never be mutated");
        assert_eq!(resp_body["input"][0]["content"][1]["text"], HISTORICAL_IMAGE_MARKER);
        assert_eq!(count_images_in_value(&resp_body["input"]), 2);

        // Also check OpenAI Chat builder
        let chat_items = vec![
            json!({
                "role": "user",
                "content": [
                    {"type": "text", "text": "Old"},
                    {"type": "image_url", "image_url": {"url": old_url}}
                ]
            }),
            json!({"role": "assistant", "content": "Done"}),
            json!({
                "role": "user",
                "content": [
                    {"type": "text", "text": "Current"},
                    {"type": "image_url", "image_url": {"url": new_url}}
                ]
            }),
        ];
        let chat_ctx = SendContext {
            cfg: &cfg,
            prompt: "system prompt",
            items: &chat_items,
            tools: &[],
            session_id: "s1",
            api_key: None,
            request_ends: &mut ends,
            no_stream_options: &mut no_stream_opts,
            unsupported_reasoning_fields: &mut unsupported_reasoning,
            cancel: CancellationToken::new(),
            before_send: &mut before_send,
            on_stream: &mut on_stream,
        };
        let chat_body = openai_chat::build_request_body(&chat_ctx);
        // messages[0] is system, messages[1] is old user (downgraded), messages[3] is current user (kept)
        assert_eq!(chat_body["messages"][1]["content"][1]["text"], HISTORICAL_IMAGE_MARKER);
        assert_eq!(count_images_in_value(&chat_body["messages"]), 1);

        // Also check Anthropic builder
        let b64 = png_base64(1920, 1080);
        let anth_items = vec![
            json!({
                "role": "user",
                "content": [
                    {"type": "text", "text": "Old"},
                    {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": b64}}
                ]
            }),
            json!({"role": "assistant", "content": [{"type": "text", "text": "Done"}]}),
            json!({
                "role": "user",
                "content": [
                    {"type": "text", "text": "Current"},
                    {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": b64}}
                ]
            }),
        ];
        let anth_ctx = SendContext {
            cfg: &cfg,
            prompt: "system prompt",
            items: &anth_items,
            tools: &[],
            session_id: "s1",
            api_key: None,
            request_ends: &mut ends,
            no_stream_options: &mut no_stream_opts,
            unsupported_reasoning_fields: &mut unsupported_reasoning,
            cancel: CancellationToken::new(),
            before_send: &mut before_send,
            on_stream: &mut on_stream,
        };
        let anth_body = anthropic::build_request_params(&anth_ctx);
        assert_eq!(anth_body["messages"][0]["content"][1]["text"], HISTORICAL_IMAGE_MARKER);
        assert_eq!(count_images_in_value(&anth_body["messages"]), 1);
    }
}
