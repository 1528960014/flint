//! Bounds the *persisted copy*, not the tool receipt delivered to the runtime.
use super::{DialogTurnData, ToolResultData};
use serde_json::Value;
use std::io::{self, Write};

const RESULT_BYTES: usize = 128 * 1024;
const TURN_RESULT_BYTES: usize = 2 * 1024 * 1024;
const MARK: &str = "\n… [truncated on disk] …\n";

#[derive(Default)]
struct ByteCount(usize);
impl Write for ByteCount {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0 += buf.len();
        Ok(buf.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn encoded_bytes(result: &ToolResultData) -> usize {
    let mut n = ByteCount::default();
    // JSON Values, strings and scalar metadata; this writer never fails.
    serde_json::to_writer(&mut n, result).expect("serializable tool result");
    n.0
}

fn clip(text: &mut String, limit: usize) {
    if text.len() <= limit {
        return;
    }
    let half = limit.saturating_sub(MARK.len()) / 2;
    let head = text.floor_char_boundary(half);
    let tail = text.ceil_char_boundary(text.len() - half);
    *text = format!("{}{MARK}{}", &text[..head], &text[tail..]);
}

fn clip_leaves(value: &mut Value, limit: usize) {
    match value {
        Value::String(s) => clip(s, limit),
        Value::Array(a) => a.iter_mut().for_each(|v| clip_leaves(v, limit)),
        Value::Object(m) => m.values_mut().for_each(|v| clip_leaves(v, limit)),
        _ => {}
    }
}

fn mark(result: &mut ToolResultData, bytes: usize) {
    let original = if result.extra.get("persistedTruncated") == Some(&Value::Bool(true)) {
        result
            .extra
            .get("originalBytes")
            .and_then(Value::as_u64)
            .unwrap_or(0)
    } else {
        0
    };
    result
        .extra
        .insert("persistedTruncated".into(), true.into());
    result
        .extra
        .insert("originalBytes".into(), original.max(bytes as u64).into());
}

fn bound_result(result: &mut ToolResultData, bytes: usize, limit: usize) {
    // Keep normal renderer shapes (e.g. ExecCommand.result.output), success,
    // timing and diagnostics. Leave enough room to see the tail in a UI preview.
    let leaf = (limit / 4).min(12 * 1024);
    clip_leaves(&mut result.result, leaf);
    for value in result.extra.values_mut() {
        clip_leaves(value, leaf);
    }
    if let Some(s) = &mut result.result_for_assistant {
        clip(s, leaf);
    }
    if let Some(s) = &mut result.error {
        clip(s, leaf);
    }
    mark(result, bytes);
    if encoded_bytes(result) <= limit {
        return;
    }

    // Huge collections of small scalars, keys, escaped controls or extra
    // fields can exceed the envelope even with no large string leaf at all.
    // Reserve worst-case JSON escaping for result, assistant, error and extras.
    let preview = (limit.saturating_sub(320) / (4 * 6)).max(MARK.len() + 8);
    let mut text = match result.result.take() {
        Value::String(s) => s,
        value => value.to_string(),
    };
    clip(&mut text, preview);
    result.result = Value::String(text);
    for s in [&mut result.result_for_assistant, &mut result.error]
        .into_iter()
        .flatten()
    {
        clip(s, preview);
    }
    let mut extras = std::mem::take(&mut result.extra);
    let original = extras
        .remove("originalBytes")
        .unwrap_or_else(|| bytes.into());
    extras.remove("persistedTruncated");
    if !extras.is_empty() {
        let mut text = Value::Object(extras).to_string();
        clip(&mut text, preview);
        result
            .extra
            .insert("persistedExtraPreview".into(), text.into());
    }
    result
        .extra
        .insert("persistedTruncated".into(), true.into());
    result.extra.insert("originalBytes".into(), original);
}

pub(super) fn bound_persisted_results(turn: &mut DialogTurnData) {
    let results = turn
        .model_rounds
        .iter_mut()
        .flat_map(|r| &mut r.tool_items)
        .filter_map(|t| t.tool_result.as_mut());
    let mut bounded_total = 0usize;
    let mut measured: Vec<_> = results
        .map(|r| {
            let mut n = encoded_bytes(r);
            if n > RESULT_BYTES {
                bound_result(r, n, RESULT_BYTES);
                n = encoded_bytes(r);
            }
            bounded_total = bounded_total.saturating_add(n);
            (r, n)
        })
        .collect();
    if bounded_total <= TURN_RESULT_BYTES {
        return;
    }
    // Budget the actual capped copies, smallest first. Redistribute unused
    // shares before cutting larger receipts. Sorting references does not
    // reorder tools. Never drop a receipt to fit its irreducible envelope.
    measured.sort_unstable_by_key(|(_, n)| *n);
    let count = measured.len();
    let mut remaining = TURN_RESULT_BYTES;
    for (i, (result, n)) in measured.into_iter().enumerate() {
        let share = (remaining / (count - i)).max(512);
        if n > share {
            bound_result(result, n, share);
        }
        remaining = remaining.saturating_sub(n.min(share));
    }
}
