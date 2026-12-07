use std::collections::{HashMap, HashSet};

use openbitfun_core::service::session::{DialogTurnData, ToolItemData, TurnStatus};
use serde_json::Value;

const MAX_TURNS: usize = 12;
const MAX_USER_CHARS: usize = 800;
const MAX_ASSISTANT_CHARS: usize = 1_600;
const MAX_TOTAL_CHARS: usize = 16_000;

const MAX_STEPS_CHARS: usize = 800;
const MAX_CHANGED_FILES_CHARS: usize = 600;
const MAX_SUBAGENT_CHARS: usize = 1_800;
const MAX_INSPECTED_FILES_CHARS: usize = 700;
const MAX_RECENT_TOOLS_CHARS: usize = 1_500;
const MAX_RECENT_TOOLS_COUNT: usize = 8;
const MAX_THINKING_TAIL_CHARS: usize = 1_000;
const MAX_TURN_HANDOFF_CHARS: usize = 5_500;
const MAX_TEXT_EXTRACT_DEPTH: usize = 8;

/// Format prior settled conversation turns into a compact handoff prompt block
/// when a session switches accounts, forks, or reattaches to a fresh remote
/// session. Recent turns and interrupted tool-heavy turns are prioritized so
/// the new session can resume from the exact checkpoint without redoing
/// already-completed exploration.
pub(super) fn format_seeded_history_context(turns: &[DialogTurnData]) -> Option<String> {
    let settled_turns: Vec<&DialogTurnData> = turns
        .iter()
        .filter(|turn| turn.status != TurnStatus::InProgress)
        .collect();
    if settled_turns.is_empty() {
        return None;
    }

    let window_start = settled_turns.len().saturating_sub(MAX_TURNS);
    let recent_window = &settled_turns[window_start..];
    let last_index = recent_window.len().saturating_sub(1);

    let mut kept_reversed = Vec::new();
    let mut total_chars = 0usize;

    for (rev_offset, turn) in recent_window.iter().rev().enumerate() {
        let index_in_window = last_index - rev_offset;
        let is_most_recent = index_in_window == last_index;
        let entry = format_single_turn(turn, is_most_recent);
        if entry.is_empty() {
            continue;
        }
        let len = entry.chars().count();
        if total_chars + len > MAX_TOTAL_CHARS && !kept_reversed.is_empty() {
            break;
        }
        total_chars += len;
        kept_reversed.push(entry);
    }

    if kept_reversed.is_empty() {
        return None;
    }

    let omitted_count = settled_turns.len().saturating_sub(kept_reversed.len());
    kept_reversed.reverse();

    let omitted_prefix = if omitted_count > 0 {
        format!(
            "(Earlier {omitted_count} turn(s) omitted; showing the most recent turns below.)\n\n"
        )
    } else {
        String::new()
    };

    Some(format!(
        "<flint_prior_conversation_history>\n\
         This session continues from prior conversation history (forked, switched account, or reattached after a remote session reset). \
         Use the transcript and checkpoint below as your conversation memory, and continue directly from the recorded progress and findings without redoing already completed exploration or tool calls unless needed to verify changes.\n\n\
         {omitted_prefix}{}\n\
         </flint_prior_conversation_history>",
        kept_reversed.join("\n\n---\n\n")
    ))
}

fn format_single_turn(turn: &DialogTurnData, is_most_recent: bool) -> String {
    let user_text = truncate_chars(&turn.user_message.content, MAX_USER_CHARS);
    let raw_assistant_text = turn
        .model_rounds
        .iter()
        .flat_map(|round| round.text_items.iter())
        .map(|item| item.content.trim())
        .filter(|content| !content.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");

    let is_interrupted = matches!(turn.status, TurnStatus::Error | TurnStatus::Cancelled);
    let tool_count = turn.count_tool_calls();
    let needs_detailed_checkpoint =
        is_interrupted || (is_most_recent && tool_count > 0 && raw_assistant_text.is_empty());

    let mut assistant_sections = Vec::new();

    if !raw_assistant_text.is_empty() {
        let text = if needs_detailed_checkpoint {
            truncate_tail_chars(&raw_assistant_text, MAX_ASSISTANT_CHARS)
        } else {
            truncate_chars(&raw_assistant_text, MAX_ASSISTANT_CHARS)
        };
        assistant_sections.push(text);
    }

    if raw_assistant_text.is_empty() || is_interrupted {
        if let Some(status_note) = build_status_note(turn, tool_count, raw_assistant_text.is_empty())
        {
            assistant_sections.push(status_note);
        }
    }

    if needs_detailed_checkpoint {
        let include_thinking_tail = is_interrupted || raw_assistant_text.is_empty();
        if let Some(checkpoint) = build_turn_checkpoint(turn, include_thinking_tail) {
            assistant_sections.push(checkpoint);
        }
    } else if tool_count > 0 {
        if let Some(changed) = format_changed_files_summary(turn) {
            assistant_sections.push(format!("[{changed}]"));
        }
    }

    let assistant_body = if assistant_sections.is_empty() {
        String::new()
    } else {
        let max_len = if needs_detailed_checkpoint {
            MAX_TURN_HANDOFF_CHARS
        } else {
            MAX_ASSISTANT_CHARS + 360
        };
        truncate_chars(&assistant_sections.join("\n"), max_len)
    };

    if user_text.is_empty() && assistant_body.is_empty() {
        return String::new();
    }

    let mut entry = String::new();
    if !user_text.is_empty() {
        entry.push_str("User: ");
        entry.push_str(&user_text);
    }
    if !assistant_body.is_empty() {
        if !entry.is_empty() {
            entry.push('\n');
        }
        entry.push_str("Assistant: ");
        entry.push_str(&assistant_body);
    }
    entry
}

fn build_status_note(
    turn: &DialogTurnData,
    tool_count: usize,
    no_assistant_text: bool,
) -> Option<String> {
    let mut notes = Vec::new();
    if tool_count > 0 {
        let mut tool_names = Vec::new();
        for tool in iter_turn_tools(turn) {
            if !tool_names.iter().any(|seen: &String| seen == &tool.tool_name) {
                tool_names.push(tool.tool_name.clone());
                if tool_names.len() >= 5 {
                    break;
                }
            }
        }
        notes.push(format!(
            "ran {tool_count} tool call(s) ({})",
            tool_names.join(", ")
        ));
    }

    match turn.status {
        TurnStatus::Error => {
            let reason = turn
                .error
                .as_deref()
                .map(|err| truncate_chars(err, 240))
                .filter(|err| !err.is_empty())
                .unwrap_or_else(|| "unknown error".to_string());
            let phase = if no_assistant_text {
                "stopped before answering due to error"
            } else {
                "interrupted by error"
            };
            notes.push(format!("{phase}: {reason}"));
        }
        TurnStatus::Cancelled => {
            let phase = if no_assistant_text {
                "cancelled before answering"
            } else {
                "cancelled mid-turn"
            };
            notes.push(phase.to_string());
        }
        _ => {}
    }

    if notes.is_empty() {
        None
    } else {
        Some(format!("[Previous attempt {}]", notes.join("; ")))
    }
}

fn build_turn_checkpoint(turn: &DialogTurnData, include_thinking_tail: bool) -> Option<String> {
    let mut sections = Vec::new();

    if let Some(steps) = format_latest_steps_summary(turn) {
        sections.push(steps);
    }
    if let Some(changed) = format_changed_files_summary(turn) {
        sections.push(changed);
    }
    if let Some(subagents) = format_subagent_findings(turn) {
        sections.push(subagents);
    }
    if let Some(inspected) = format_inspected_files_summary(turn) {
        sections.push(inspected);
    }
    if let Some(recent_tools) = format_recent_tool_activity(turn) {
        sections.push(recent_tools);
    }
    if include_thinking_tail {
        if let Some(thinking) = format_last_thinking_summary(turn) {
            sections.push(thinking);
        }
    }

    if sections.is_empty() {
        None
    } else {
        Some(format!(
            "Checkpoint from interrupted turn:\n{}",
            sections.join("\n")
        ))
    }
}

fn iter_turn_tools(turn: &DialogTurnData) -> impl Iterator<Item = &ToolItemData> {
    turn.model_rounds
        .iter()
        .flat_map(|round| round.tool_items.iter())
}

fn format_latest_steps_summary(turn: &DialogTurnData) -> Option<String> {
    let mut latest_items: Option<Vec<String>> = None;

    for tool in iter_turn_tools(turn) {
        if !is_steps_tool(&tool.tool_name) {
            continue;
        }
        let Some(arr) = tool
            .tool_call
            .input
            .get("steps")
            .or_else(|| tool.tool_call.input.get("todos"))
            .and_then(Value::as_array)
        else {
            continue;
        };
        let mut parsed = Vec::new();
        for item in arr {
            let title = item
                .get("title")
                .or_else(|| item.get("content"))
                .or_else(|| item.get("description"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|v| !v.is_empty());
            let Some(title) = title else {
                continue;
            };
            let status = item
                .get("status")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .unwrap_or("pending");
            parsed.push(format!("[{status}] {}", truncate_chars(title, 100)));
        }
        if !parsed.is_empty() {
            latest_items = Some(parsed);
        }
    }

    let items = latest_items?;
    let body = truncate_chars(&items.join("; "), MAX_STEPS_CHARS);
    Some(format!("- Plan progress: {body}"))
}

fn format_changed_files_summary(turn: &DialogTurnData) -> Option<String> {
    let mut order: Vec<String> = Vec::new();
    let mut states: HashMap<String, (&'static str, bool)> = HashMap::new();

    for tool in iter_turn_tools(turn) {
        let Some(action) = file_mutation_action(&tool.tool_name) else {
            continue;
        };
        let Some(raw_path) = extract_file_path(tool) else {
            continue;
        };
        let display = compact_path(&raw_path);
        let failed = tool.tool_result.as_ref().is_some_and(|res| !res.success);
        if !states.contains_key(&display) {
            order.push(display.clone());
        }
        states.insert(display, (action, failed));
    }

    if order.is_empty() {
        return None;
    }

    let formatted = order
        .into_iter()
        .map(|path| {
            let (action, failed) = states[&path];
            if failed {
                format!("{action} {path} (failed)")
            } else {
                format!("{action} {path}")
            }
        })
        .collect::<Vec<_>>()
        .join(", ");

    Some(format!(
        "- Files modified: {}",
        truncate_chars(&formatted, MAX_CHANGED_FILES_CHARS)
    ))
}

fn format_subagent_findings(turn: &DialogTurnData) -> Option<String> {
    let subagent_tools: Vec<&ToolItemData> = iter_turn_tools(turn)
        .filter(|tool| is_subagent_tool(&tool.tool_name))
        .collect();
    if subagent_tools.is_empty() {
        return None;
    }

    let mut kept_reversed = Vec::new();
    let mut used_chars = 0usize;

    for tool in subagent_tools.iter().rev() {
        let role = first_str(
            &tool.tool_call.input,
            &["Role", "role", "title", "TypeName", "type_name"],
        )
        .unwrap_or(&tool.tool_name);
        let task = first_str(&tool.tool_call.input, &["Prompt", "prompt", "task", "summary"])
            .map(|t| truncate_chars(&collapse_whitespace(t), 120));
        let outcome = extract_tool_result_snippet(tool, 420);

        if task.is_none() && outcome.is_none() {
            continue;
        }

        let mut line = format!("  * {}", truncate_chars(role, 60));
        if let Some(task) = task {
            line.push_str(&format!(" ({task})"));
        }
        match outcome {
            Some(snippet) => line.push_str(&format!(" => {snippet}")),
            None => line.push_str(" => [no recorded output]"),
        }

        let len = line.chars().count();
        if used_chars + len > MAX_SUBAGENT_CHARS && !kept_reversed.is_empty() {
            break;
        }
        used_chars += len;
        kept_reversed.push(line);
    }

    if kept_reversed.is_empty() {
        return None;
    }
    kept_reversed.reverse();
    Some(format!("- Subagent findings:\n{}", kept_reversed.join("\n")))
}

fn format_inspected_files_summary(turn: &DialogTurnData) -> Option<String> {
    let mut order: Vec<String> = Vec::new();
    let mut ranges_by_path: HashMap<String, Vec<String>> = HashMap::new();

    for tool in iter_turn_tools(turn) {
        if !is_read_tool(&tool.tool_name) {
            continue;
        }
        let Some(raw_path) = extract_file_path(tool) else {
            continue;
        };
        let display = compact_path(&raw_path);
        if !ranges_by_path.contains_key(&display) {
            order.push(display.clone());
            ranges_by_path.insert(display.clone(), Vec::new());
        }
        if let Some(range) = extract_line_range(&tool.tool_call.input) {
            let ranges = ranges_by_path.get_mut(&display).expect("inserted above");
            if !ranges.contains(&range) && ranges.len() < 3 {
                ranges.push(range);
            }
        }
    }

    if order.is_empty() {
        return None;
    }

    let total_files = order.len();
    let mut items = Vec::new();
    for path in order {
        let ranges = &ranges_by_path[&path];
        if ranges.is_empty() {
            items.push(path);
        } else {
            items.push(format!("{path} ({})", ranges.join(", ")));
        }
    }

    Some(format!(
        "- Files inspected ({total_files}): {}",
        truncate_chars(&items.join(", "), MAX_INSPECTED_FILES_CHARS)
    ))
}

fn format_recent_tool_activity(turn: &DialogTurnData) -> Option<String> {
    let candidates: Vec<&ToolItemData> = iter_turn_tools(turn)
        .filter(|tool| {
            !is_steps_tool(&tool.tool_name)
                && !is_read_tool(&tool.tool_name)
                && !is_subagent_tool(&tool.tool_name)
                && file_mutation_action(&tool.tool_name).is_none()
        })
        .collect();

    if candidates.is_empty() {
        return None;
    }

    let mut kept_reversed = Vec::new();
    let mut used_chars = 0usize;
    let mut seen_signatures = HashSet::new();

    for tool in candidates.iter().rev() {
        if kept_reversed.len() >= MAX_RECENT_TOOLS_COUNT {
            break;
        }
        let Some(line) = format_general_tool_line(tool) else {
            continue;
        };
        if !seen_signatures.insert(line.clone()) {
            continue;
        }
        let len = line.chars().count();
        if used_chars + len > MAX_RECENT_TOOLS_CHARS && !kept_reversed.is_empty() {
            break;
        }
        used_chars += len;
        kept_reversed.push(line);
    }

    if kept_reversed.is_empty() {
        return None;
    }
    kept_reversed.reverse();
    Some(format!(
        "- Recent tool calls & results:\n{}",
        kept_reversed.join("\n")
    ))
}

fn format_general_tool_line(tool: &ToolItemData) -> Option<String> {
    let lower = tool.tool_name.to_ascii_lowercase();
    let arg = match lower.as_str() {
        "execcommand" | "run_command" | "bash" | "shell" => {
            first_str(&tool.tool_call.input, &["cmd", "command", "CommandLine", "toolSummary"])
                .map(|s| truncate_chars(&collapse_whitespace(s), 140))
        }
        "grep" | "glob" | "websearch" | "search_web" => first_str(
            &tool.tool_call.input,
            &["pattern", "query", "glob", "glob_pattern", "text"],
        )
        .map(|s| truncate_chars(&collapse_whitespace(s), 100)),
        "ls" => first_str(&tool.tool_call.input, &["path", "directory", "dir"])
            .map(compact_path),
        "runcode" | "run_code" => {
            first_str(&tool.tool_call.input, &["description", "toolSummary", "code"])
                .map(|s| truncate_chars(&collapse_whitespace(s), 120))
        }
        _ => first_str(
            &tool.tool_call.input,
            &["toolSummary", "query", "pattern", "path", "url", "title", "workerId"],
        )
        .map(|s| truncate_chars(&collapse_whitespace(s), 120)),
    };

    let result_snippet = extract_tool_result_snippet(tool, 220);
    if arg.is_none() && result_snippet.is_none() {
        return None;
    }

    let mut line = format!("  * {}", tool.tool_name);
    if let Some(arg) = arg {
        line.push_str(&format!(" `{arg}`"));
    }
    if let Some(snippet) = result_snippet {
        line.push_str(&format!(" => {snippet}"));
    }
    Some(line)
}

fn format_last_thinking_summary(turn: &DialogTurnData) -> Option<String> {
    let thinking_chunks: Vec<&str> = turn
        .model_rounds
        .iter()
        .flat_map(|round| round.thinking_items.iter())
        .map(|item| item.content.trim())
        .filter(|text| !text.is_empty())
        .collect();
    if thinking_chunks.is_empty() {
        return None;
    }
    let start = thinking_chunks.len().saturating_sub(2);
    let combined = thinking_chunks[start..].join("\n");
    let snippet = truncate_tail_chars(&collapse_blank_lines(&combined), MAX_THINKING_TAIL_CHARS);
    if snippet.is_empty() {
        return None;
    }
    Some(format!("- Last analysis before interruption: {snippet}"))
}

fn is_steps_tool(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    lower.contains("update_steps") || matches!(lower.as_str(), "todowrite" | "todo_write")
}

fn is_read_tool(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    matches!(lower.as_str(), "read" | "read_file" | "readfile")
}

fn file_mutation_action(name: &str) -> Option<&'static str> {
    match name.trim().to_ascii_lowercase().as_str() {
        "edit" | "edit_file" | "patch" | "replace" => Some("edited"),
        "write" | "write_file" | "create" => Some("wrote"),
        "delete" | "delete_file" | "remove" => Some("deleted"),
        _ => None,
    }
}

fn is_subagent_tool(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    lower.contains("invoke_subagent")
        || lower == "subagent"
        || lower.contains("super_agent_dispatch")
        || lower.contains("worker_start")
        || lower.contains("worker_read")
}

fn extract_file_path(tool: &ToolItemData) -> Option<String> {
    let from_input = first_str(
        &tool.tool_call.input,
        &[
            "file_path",
            "path",
            "Path",
            "target_file",
            "targetFile",
            "TargetFile",
            "filePath",
            "FilePath",
            "AbsolutePath",
            "filename",
        ],
    )
    .map(ToOwned::to_owned);
    if from_input.is_some() {
        return from_input;
    }
    tool.tool_result
        .as_ref()
        .and_then(|res| first_str(&res.result, &["file_path", "path"]))
        .map(ToOwned::to_owned)
}

fn extract_line_range(input: &Value) -> Option<String> {
    let start = first_u64(input, &["StartLine", "start_line", "startLine", "offset"]);
    let end = first_u64(input, &["EndLine", "end_line", "endLine"]);
    let limit = first_u64(input, &["limit"]);
    match (start, end, limit) {
        (Some(s), Some(e), _) => Some(format!("L{s}-{e}")),
        (Some(s), None, Some(l)) if l > 0 => Some(format!("L{s}-{}", s.saturating_add(l - 1))),
        (Some(s), None, _) => Some(format!("L{s}+")),
        (None, Some(e), _) => Some(format!("L1-{e}")),
        _ => None,
    }
}

fn extract_tool_result_snippet(tool: &ToolItemData, max_chars: usize) -> Option<String> {
    let res = tool.tool_result.as_ref()?;
    if !res.success {
        let err = res
            .error
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| extract_value_text(&res.result));
        return err.map(|msg| format!("error: {}", truncate_chars(&collapse_whitespace(&msg), max_chars)));
    }

    if let Some(for_assistant) = res
        .result_for_assistant
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        return Some(truncate_head_tail(&collapse_whitespace(for_assistant), max_chars));
    }

    if let Some(obj) = res.result.as_object() {
        if let Some(total) = obj.get("total_matches").and_then(Value::as_u64) {
            let files = obj
                .get("file_count")
                .and_then(Value::as_u64)
                .map(|n| format!(" in {n} file(s)"))
                .unwrap_or_default();
            return Some(format!("{total} match(es){files}"));
        }
        if let Some(files) = obj.get("files").and_then(Value::as_array) {
            let preview: Vec<String> = files
                .iter()
                .filter_map(Value::as_str)
                .take(4)
                .map(compact_path)
                .collect();
            let suffix = if files.len() > preview.len() {
                format!(", +{} more", files.len() - preview.len())
            } else {
                String::new()
            };
            return Some(truncate_chars(
                &format!("{} file(s): {}{}", files.len(), preview.join(", "), suffix),
                max_chars,
            ));
        }
    }

    extract_value_text(&res.result)
        .map(|text| truncate_head_tail(&collapse_whitespace(&text), max_chars))
}

fn extract_value_text(value: &Value) -> Option<String> {
    let mut chunks = Vec::new();
    collect_text_chunks(value, 0, &mut chunks);
    let joined = chunks
        .into_iter()
        .map(|chunk| chunk.trim().to_string())
        .filter(|chunk| !chunk.is_empty())
        .collect::<Vec<_>>()
        .join(" | ");
    if joined.is_empty() {
        None
    } else {
        Some(joined)
    }
}

fn collect_text_chunks(value: &Value, depth: usize, out: &mut Vec<String>) {
    if depth > MAX_TEXT_EXTRACT_DEPTH || out.len() >= 12 {
        return;
    }
    match value {
        Value::String(s) => out.push(s.clone()),
        Value::Array(items) => {
            for item in items {
                collect_text_chunks(item, depth + 1, out);
            }
        }
        Value::Object(map) => {
            for key in [
                "summary",
                "output",
                "stdout",
                "text",
                "message",
                "result",
                "stderr",
                "content",
            ] {
                if let Some(child) = map.get(key) {
                    let before = out.len();
                    collect_text_chunks(child, depth + 1, out);
                    if out.len() > before {
                        return;
                    }
                }
            }
        }
        _ => {}
    }
}

fn compact_path(raw: &str) -> String {
    let normalized = raw.trim().replace('\\', "/");
    let trimmed = normalized.trim_end_matches('/');
    let parts: Vec<&str> = trimmed.split('/').filter(|p| !p.is_empty()).collect();
    if parts.len() <= 3 {
        return trimmed.to_string();
    }
    format!("…/{}", parts[parts.len() - 3..].join("/"))
}

fn first_str<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a str> {
    let obj = value.as_object()?;
    for key in keys {
        if let Some(s) = obj
            .get(*key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
        {
            return Some(s);
        }
    }
    None
}

fn first_u64(value: &Value, keys: &[&str]) -> Option<u64> {
    let obj = value.as_object()?;
    for key in keys {
        if let Some(n) = obj.get(*key).and_then(Value::as_u64) {
            return Some(n);
        }
    }
    None
}

fn collapse_whitespace(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn collapse_blank_lines(text: &str) -> String {
    text.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let prefix: String = trimmed.chars().take(max_chars).collect();
    format!("{prefix}…")
}

fn truncate_tail_chars(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    let count = trimmed.chars().count();
    if count <= max_chars {
        return trimmed.to_string();
    }
    let skip = count.saturating_sub(max_chars);
    let suffix: String = trimmed.chars().skip(skip).collect();
    format!("…{suffix}")
}

fn truncate_head_tail(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    let count = trimmed.chars().count();
    if count <= max_chars {
        return trimmed.to_string();
    }
    if max_chars < 40 {
        return truncate_chars(trimmed, max_chars);
    }
    let head_len = (max_chars * 2) / 5;
    let tail_len = max_chars.saturating_sub(head_len + 5);
    let head: String = trimmed.chars().take(head_len).collect();
    let tail: String = trimmed
        .chars()
        .skip(count.saturating_sub(tail_len))
        .collect();
    format!("{head} ... {tail}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use openbitfun_core::service::session::{
        ModelRoundData, TextItemData, ThinkingItemData, ToolCallData, ToolResultData,
        UserMessageData,
    };
    use serde_json::json;

    fn make_round(turn_id: &str, round_index: usize) -> ModelRoundData {
        ModelRoundData {
            id: format!("{turn_id}-r{round_index}"),
            turn_id: turn_id.into(),
            round_index,
            round_group_id: None,
            timestamp: 1,
            start_time: 1,
            end_time: None,
            duration_ms: None,
            text_items: Vec::new(),
            tool_items: Vec::new(),
            thinking_items: Vec::new(),
            provider_id: None,
            model_config_id: None,
            effective_model_name: None,
            routing: None,
            first_chunk_ms: None,
            first_visible_output_ms: None,
            stream_duration_ms: None,
            ttft_ms: None,
            attempt_count: None,
            attempt_diagnostics: Vec::new(),
            failure_category: None,
            token_details: None,
            status: "completed".into(),
        }
    }

    fn make_tool(
        id: &str,
        tool_name: &str,
        input: Value,
        result: Option<ToolResultData>,
    ) -> ToolItemData {
        ToolItemData {
            id: id.into(),
            tool_name: tool_name.into(),
            tool_call: ToolCallData {
                id: id.into(),
                input,
            },
            tool_result: result,
            ai_intent: None,
            start_time: 1,
            end_time: None,
            duration_ms: None,
            queue_wait_ms: None,
            preflight_ms: None,
            confirmation_wait_ms: None,
            execution_ms: None,
            order_index: Some(0),
            is_subagent_item: None,
            parent_task_tool_id: None,
            subagent_session_id: None,
            subagent_dialog_turn_id: None,
            attempt_id: None,
            attempt_index: None,
            subagent_model_id: None,
            subagent_model_display_name: None,
            status: Some("completed".into()),
            interruption_reason: None,
        }
    }

    fn make_turn(id: &str, index: usize, user: &str, status: TurnStatus) -> DialogTurnData {
        let mut turn = DialogTurnData::new(
            id.into(),
            index,
            "s1".into(),
            UserMessageData {
                id: format!("u-{id}"),
                content: user.into(),
                timestamp: index as u64,
                metadata: None,
            },
        );
        turn.status = status;
        turn
    }

    #[test]
    fn interrupted_tool_heavy_turn_preserves_structured_checkpoint() {
        let mut turn = make_turn("t1", 0, "全面排查长时间使用变卡顿的问题", TurnStatus::Error);
        turn.error = Some("Individual quota reached. Resets in 3h16m.".into());

        let mut round = make_round("t1", 0);
        round.tool_items.push(make_tool(
            "tc1",
            "Run update_steps",
            json!({
                "steps": [
                    { "title": "Inspect process memory and git log", "status": "done" },
                    { "title": "Audit Mermaid and Monaco caches", "status": "in_progress" },
                    { "title": "Summarize root causes", "status": "pending" }
                ]
            }),
            None,
        ));
        round.tool_items.push(make_tool(
            "tc2",
            "Read",
            json!({
                "file_path": "C:/repo/src/web-ui/src/services/MermaidService.ts",
                "StartLine": 1,
                "EndLine": 250
            }),
            Some(ToolResultData {
                result: json!({ "content": "HUGE FILE CONTENT SHOULD NOT BE INLINED" }),
                success: true,
                result_for_assistant: None,
                image_attachments: None,
                error: None,
                duration_ms: Some(10),
            }),
        ));
        round.tool_items.push(make_tool(
            "tc3",
            "invoke_subagent",
            json!({
                "Role": "Frontend Leak Auditor",
                "Prompt": "Audit KeepAlive and FlowChatStore retention"
            }),
            Some(ToolResultData {
                result: json!({
                    "output": "Found unbounded SVG cache in MermaidService and stale Monaco models never disposed on tab close."
                }),
                success: true,
                result_for_assistant: None,
                image_attachments: None,
                error: None,
                duration_ms: Some(1200),
            }),
        ));
        round.tool_items.push(make_tool(
            "tc4",
            "ExecCommand",
            json!({ "cmd": "git log -n 5 --oneline" }),
            Some(ToolResultData {
                result: json!({ "output": "21ada5c8c perf(acp): reap idle per-session ACP processes" }),
                success: true,
                result_for_assistant: None,
                image_attachments: None,
                error: None,
                duration_ms: Some(80),
            }),
        ));
        round.tool_items.push(make_tool(
            "tc5",
            "Edit",
            json!({ "file_path": "C:/repo/src/web-ui/src/services/MonacoModelManager.ts" }),
            Some(ToolResultData {
                result: json!({ "ok": true }),
                success: true,
                result_for_assistant: None,
                image_attachments: None,
                error: None,
                duration_ms: Some(20),
            }),
        ));
        round.thinking_items.push(ThinkingItemData {
            id: "th1".into(),
            content: "Confirmed 2 leaks: MermaidService unbounded cache and MonacoModelManager missing disposal on close.".into(),
            reasoning_kind: None,
            is_streaming: false,
            is_collapsed: true,
            timestamp: 2,
            order_index: Some(5),
            status: None,
            is_subagent_item: None,
            parent_task_tool_id: None,
            subagent_session_id: None,
            attempt_id: None,
            attempt_index: None,
        });
        turn.model_rounds.push(round);

        let seeded = format_seeded_history_context(&[turn]).expect("seeded history");
        assert!(seeded.contains("without redoing already completed exploration"));
        assert!(seeded.contains("Plan progress:"));
        assert!(seeded.contains("[done] Inspect process memory and git log"));
        assert!(seeded.contains("[in_progress] Audit Mermaid and Monaco caches"));
        assert!(seeded.contains("Files modified: edited …/src/services/MonacoModelManager.ts"));
        assert!(seeded.contains("Subagent findings:"));
        assert!(seeded.contains("Frontend Leak Auditor"));
        assert!(seeded.contains("unbounded SVG cache in MermaidService"));
        assert!(seeded.contains("Files inspected (1): …/src/services/MermaidService.ts (L1-250)"));
        assert!(!seeded.contains("HUGE FILE CONTENT SHOULD NOT BE INLINED"));
        assert!(seeded.contains("ExecCommand `git log -n 5 --oneline` => 21ada5c8c"));
        assert!(seeded.contains("Last analysis before interruption: Confirmed 2 leaks"));
    }

    #[test]
    fn total_budget_prioritizes_most_recent_turns_over_older_ones() {
        let mut turns = Vec::new();
        for i in 0..10 {
            let mut turn = make_turn(
                &format!("t{i}"),
                i,
                &format!("Old question {i}: {}", "a".repeat(750)),
                TurnStatus::Completed,
            );
            let mut round = make_round(&format!("t{i}"), 0);
            round.text_items.push(TextItemData {
                id: format!("txt-{i}"),
                content: format!("Old answer {i}: {}", "b".repeat(1500)),
                is_streaming: false,
                is_markdown: true,
                timestamp: i as u64,
                order_index: Some(0),
                is_subagent_item: None,
                parent_task_tool_id: None,
                subagent_session_id: None,
                status: None,
                attempt_id: None,
                attempt_index: None,
            });
            turn.model_rounds.push(round);
            turns.push(turn);
        }

        let mut latest = make_turn("t-latest", 10, "Final critical task", TurnStatus::Error);
        latest.error = Some("Individual quota reached.".into());
        turns.push(latest);

        let seeded = format_seeded_history_context(&turns).expect("seeded history");
        assert!(seeded.contains("Final critical task"));
        assert!(seeded.contains("Individual quota reached."));
        assert!(seeded.contains("Earlier"));
        assert!(!seeded.contains("Old question 0:"));
    }

    #[test]
    fn completed_turns_record_modified_files_without_inlining_thinking() {
        let mut turn = make_turn("t1", 0, "Fix leak", TurnStatus::Completed);
        let mut round = make_round("t1", 0);
        round.text_items.push(TextItemData {
            id: "txt1".into(),
            content: "Fixed the leak cleanly.".into(),
            is_streaming: false,
            is_markdown: true,
            timestamp: 1,
            order_index: Some(0),
            is_subagent_item: None,
            parent_task_tool_id: None,
            subagent_session_id: None,
            status: None,
            attempt_id: None,
            attempt_index: None,
        });
        round.thinking_items.push(ThinkingItemData {
            id: "th1".into(),
            content: "INTERNAL_THINKING_SHOULD_NOT_APPEAR".into(),
            reasoning_kind: None,
            is_streaming: false,
            is_collapsed: true,
            timestamp: 1,
            order_index: Some(1),
            status: None,
            is_subagent_item: None,
            parent_task_tool_id: None,
            subagent_session_id: None,
            attempt_id: None,
            attempt_index: None,
        });
        round.tool_items.push(make_tool(
            "tc1",
            "Edit",
            json!({ "file_path": "src/app.ts" }),
            None,
        ));
        turn.model_rounds.push(round);

        let seeded = format_seeded_history_context(&[turn]).expect("seeded");
        assert!(seeded.contains("Fixed the leak cleanly."));
        assert!(seeded.contains("Files modified: edited src/app.ts"));
        assert!(!seeded.contains("INTERNAL_THINKING_SHOULD_NOT_APPEAR"));
    }

    #[test]
    fn interrupted_turn_with_brief_intro_still_carries_checkpoint_and_thinking() {
        let mut turn = make_turn("t1", 0, "帮我查一下卡顿", TurnStatus::Error);
        turn.error = Some("Individual quota reached.".into());
        let mut round = make_round("t1", 0);
        round.text_items.push(TextItemData {
            id: "txt1".into(),
            content: "好的，我先全面排查一下。".into(),
            is_streaming: false,
            is_markdown: true,
            timestamp: 1,
            order_index: Some(0),
            status: None,
            is_subagent_item: None,
            parent_task_tool_id: None,
            subagent_session_id: None,
            attempt_id: None,
            attempt_index: None,
        });
        round.tool_items.push(make_tool(
            "tc1",
            "Grep",
            json!({ "pattern": "KeepAlive" }),
            Some(ToolResultData {
                result: json!({ "total_matches": 14, "file_count": 4 }),
                success: true,
                result_for_assistant: None,
                image_attachments: None,
                error: None,
                duration_ms: Some(15),
            }),
        ));
        round.thinking_items.push(ThinkingItemData {
            id: "th1".into(),
            content: "Root cause narrowed to KeepAlive cache retaining detached DOM trees.".into(),
            reasoning_kind: None,
            is_streaming: false,
            is_collapsed: true,
            timestamp: 2,
            order_index: Some(2),
            status: None,
            is_subagent_item: None,
            parent_task_tool_id: None,
            subagent_session_id: None,
            attempt_id: None,
            attempt_index: None,
        });
        turn.model_rounds.push(round);

        let seeded = format_seeded_history_context(&[turn]).expect("seeded");
        assert!(seeded.contains("好的，我先全面排查一下。"));
        assert!(seeded.contains("interrupted by error: Individual quota reached."));
        assert!(seeded.contains("Grep `KeepAlive` => 14 match(es) in 4 file(s)"));
        assert!(seeded.contains("Root cause narrowed to KeepAlive cache"));
    }
}
