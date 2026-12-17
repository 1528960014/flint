use agent_client_protocol::schema::ToolKind;

pub(super) fn acp_tool_name(
    title: &str,
    raw_input: Option<&serde_json::Value>,
    kind: Option<&ToolKind>,
) -> String {
    // Antigravity `call_mcp_tool` 等显式携带 ServerName + ToolName 的包裹，
    // 必须直接短路为标准 MCP 工具名，避免落入关键词启发式被误判为 ExecCommand / Grep / LS。
    if let Some(mcp_name) = raw_input.and_then(mcp_tool_name_from_raw_input) {
        return mcp_name;
    }

    if let Some(name) = raw_input.and_then(tool_name_from_raw_input) {
        if let Some(mapped) = editor_family_tool_name(&name, raw_input) {
            return mapped;
        }
        return normalize_tool_name(&name, title, raw_input, kind);
    }

    if let Some(mapped) = editor_family_tool_name(title, raw_input) {
        return mapped;
    }

    // Agents that carry the tool identity in the title alone get the same alias
    // table a rawInput candidate gets. DeepSeek Harness over ACP is one: its
    // rawInput is the tool arguments (`{todos}`, `{command}`, …) with no name
    // key at all, so `todo_write` would otherwise reach the heuristics below and
    // match their "write" substring as a Write card. The match is whole-string,
    // so a descriptive title like "Run shell" still falls through.
    let trimmed_title = title.trim();
    let from_title = normalize_known_tool_alias(trimmed_title);
    if from_title != trimmed_title || is_native_tool_name(&from_title) {
        return from_title;
    }

    normalize_tool_name("", title, raw_input, kind)
}

/// Map the `str_replace_editor` family, whose single tool name multiplexes
/// several file operations behind a `command` argument.
///
/// The name alone cannot answer which card to draw: every view would open an
/// Edit card. Worse, the generic path never gets that far — the `command` key
/// reads as a shell call and the whole family lands on ExecCommand. DeepSeek Harness's
/// minimal preset ships exactly this tool as one of its two.
fn editor_family_tool_name(name: &str, raw_input: Option<&serde_json::Value>) -> Option<String> {
    if !matches!(
        name.trim().to_ascii_lowercase().as_str(),
        "str_replace_editor" | "str_replace_based_edit_tool" | "text_editor"
    ) {
        return None;
    }
    let command = raw_input
        .and_then(|value| value.get("command"))
        .and_then(|value| value.as_str())
        .unwrap_or_default();
    Some(match command {
        "view" => "Read".to_string(),
        "create" => "Write".to_string(),
        // `str_replace`, `insert`, `undo_edit`, and anything an agent adds
        // later: all of them modify a file that already exists.
        _ => "Edit".to_string(),
    })
}

fn first_non_empty_str<'a>(
    object: &'a serde_json::Map<String, serde_json::Value>,
    keys: &[&str],
) -> Option<&'a str> {
    for key in keys {
        let Some(value) = object.get(*key).and_then(|value| value.as_str()) else {
            continue;
        };
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            return Some(trimmed);
        }
    }
    None
}

fn mcp_tool_name_from_raw_input(raw_input: &serde_json::Value) -> Option<String> {
    let object = raw_input.as_object()?;
    let server = first_non_empty_str(object, &["ServerName", "serverName", "server_name"])?;
    let tool = first_non_empty_str(object, &["ToolName", "toolName", "tool_name"])?;
    let lower = tool.to_ascii_lowercase();
    if lower.starts_with("mcp__") || lower.starts_with("mcp_") {
        return Some(tool.to_string());
    }
    Some(format!("mcp__{server}__{tool}"))
}

fn tool_name_from_raw_input(raw_input: &serde_json::Value) -> Option<String> {
    let object = raw_input.as_object()?;
    first_non_empty_str(
        object,
        &[
            "tool",
            "Tool",
            "toolName",
            "ToolName",
            "tool_name",
            "name",
            "function",
            "action",
        ],
    )
    .map(ToString::to_string)
}

fn normalize_tool_name(
    candidate: &str,
    title: &str,
    raw_input: Option<&serde_json::Value>,
    kind: Option<&ToolKind>,
) -> String {
    let candidate = candidate.trim();
    let normalized_candidate = normalize_known_tool_alias(candidate);
    if normalized_candidate != candidate || is_native_tool_name(&normalized_candidate) {
        return normalized_candidate;
    }

    // Preserve MCP / Flint orchestration tool identities before keyword heuristics
    // (e.g. `worker_read`, `worker_list`, `super_agent_dispatch`, `worker_start`)
    // so they are never misclassified as generic Read/LS/Grep/ExecCommand cards.
    if let Some(preserved) = preserved_mcp_or_orchestration_tool_name(candidate, title) {
        return preserved;
    }

    let title_lower = title.trim().to_ascii_lowercase();
    let candidate_lower = candidate.to_ascii_lowercase();
    let haystack = format!("{} {}", candidate_lower, title_lower);
    let input = raw_input.and_then(|value| value.as_object());
    if let Some(input) = input {
        // A tool that executes and whose whole argument is a `code` blob runs a
        // program, not a shell line. DeepSeek Harness's Code Mode (PTC) preset
        // is one: it replaces every per-action tool with a single `run_code`.
        // Left to the `Execute` fallback below it would draw a terminal card
        // whose command is empty, because there is no command.
        if matches!(kind, Some(ToolKind::Execute))
            && has_any_key(input, &["code"])
            && !has_any_key(input, &["command", "cmd"])
        {
            return "RunCode".to_string();
        }
        if has_any_key(input, &["command", "cmd"]) {
            return "ExecCommand".to_string();
        }
        if has_any_key(
            input,
            &[
                "glob",
                "glob_pattern",
                "globPattern",
                "file_pattern",
                "filePattern",
            ],
        ) {
            return "Glob".to_string();
        }
        if has_any_key(
            input,
            &["pattern", "search_pattern", "searchPattern", "query"],
        ) {
            if contains_any(&haystack, &["web search", "search web"]) {
                return "WebSearch".to_string();
            }
            return "Grep".to_string();
        }
        if has_any_key(
            input,
            &["directory", "dir", "target_directory", "targetDirectory"],
        ) {
            return "LS".to_string();
        }

        let has_file_path = has_any_key(
            input,
            &[
                "file_path",
                "filePath",
                "target_file",
                "targetFile",
                "filename",
                "path",
            ],
        );
        if has_file_path {
            if has_any_key(input, &["content", "contents"]) {
                return "Write".to_string();
            }
            if has_any_key(
                input,
                &["old_string", "oldString", "new_string", "newString"],
            ) {
                return "Edit".to_string();
            }
            match kind {
                Some(ToolKind::Delete) => return "Delete".to_string(),
                Some(ToolKind::Edit) | Some(ToolKind::Move) => return "Edit".to_string(),
                Some(ToolKind::Read) => return "Read".to_string(),
                _ => {}
            }
        }
    }

    if contains_any(
        &haystack,
        &[
            "bash",
            "shell",
            "terminal",
            "command",
            "execute",
            "exec",
            "run command",
        ],
    ) {
        return "ExecCommand".to_string();
    }
    if contains_any(&haystack, &["list", "directory", "folder", "ls"]) {
        return "LS".to_string();
    }
    if contains_any(
        &haystack,
        &["glob", "find file", "file search", "search files"],
    ) {
        return "Glob".to_string();
    }
    if contains_any(&haystack, &["grep", "search", "ripgrep", "rg"]) {
        return "Grep".to_string();
    }
    if contains_any(&haystack, &["write", "create file", "new file"]) {
        return "Write".to_string();
    }
    if contains_any(&haystack, &["edit", "patch", "replace", "modify"]) {
        return "Edit".to_string();
    }
    if contains_any(&haystack, &["delete", "remove", "unlink"]) {
        return "Delete".to_string();
    }
    if contains_any(&haystack, &["read", "open file", "view file"]) {
        return "Read".to_string();
    }
    if contains_any(&haystack, &["web search", "search web"]) {
        return "WebSearch".to_string();
    }

    match kind {
        Some(ToolKind::Read) => "Read".to_string(),
        Some(ToolKind::Edit) => "Edit".to_string(),
        Some(ToolKind::Delete) => "Delete".to_string(),
        Some(ToolKind::Move) => "Edit".to_string(),
        Some(ToolKind::Search) => "Grep".to_string(),
        Some(ToolKind::Execute) => "ExecCommand".to_string(),
        Some(ToolKind::Fetch) => "WebSearch".to_string(),
        Some(ToolKind::Think) | Some(ToolKind::SwitchMode) | Some(ToolKind::Other) | Some(_) => {
            fallback_tool_name(candidate, title)
        }
        None => fallback_tool_name(candidate, title),
    }
}

fn fallback_tool_name(candidate: &str, title: &str) -> String {
    if !candidate.is_empty() {
        candidate.to_string()
    } else {
        let title = title.trim();
        if title.is_empty() {
            "ACP Tool".to_string()
        } else {
            title.to_string()
        }
    }
}

fn normalize_known_tool_alias(name: &str) -> String {
    match name.trim().to_ascii_lowercase().as_str() {
        "read" | "read_file" | "readfile" | "view" | "open" => "Read".to_string(),
        "ls" | "list" | "list_dir" | "list_directory" | "readdir" => "LS".to_string(),
        "grep" | "rg" | "search" | "text_search" => "Grep".to_string(),
        "glob" | "find" | "file_search" => "Glob".to_string(),
        "bash" | "sh" | "shell" | "terminal" | "command" | "cmd" | "execute" => {
            "ExecCommand".to_string()
        }
        "write" | "write_file" | "create" => "Write".to_string(),
        "edit" | "patch" | "replace" | "update" => "Edit".to_string(),
        "delete" | "remove" | "rm" => "Delete".to_string(),
        "run_code" | "runcode" | "execute_code" | "code_execute" => "RunCode".to_string(),
        "todowrite" | "todo_write" | "todo" => "TodoWrite".to_string(),
        "websearch" | "web_search" | "search_web" => "WebSearch".to_string(),
        _ => name.to_string(),
    }
}

fn is_native_tool_name(name: &str) -> bool {
    matches!(
        name,
        "Read"
            | "Write"
            | "Edit"
            | "Delete"
            | "LS"
            | "Grep"
            | "Glob"
            | "ExecCommand"
            | "RunCode"
            | "TodoWrite"
            | "WebSearch"
    )
}

fn contains_any(value: &str, needles: &[&str]) -> bool {
    needles.iter().any(|needle| value.contains(needle))
}

fn has_any_key(object: &serde_json::Map<String, serde_json::Value>, keys: &[&str]) -> bool {
    keys.iter().any(|key| object.contains_key(*key))
}

fn preserved_mcp_or_orchestration_tool_name(candidate: &str, title: &str) -> Option<String> {
    const ORCHESTRATION_TOOLS: &[&str] = &[
        "super_agent_dispatch",
        "super_agent_reinforce",
        "super_agent_handoff",
        "super_agent_overview",
        "super_agent_list_sessions",
        "super_agent_propose_workflow",
        "super_agent_chief_search",
        "super_agent_distill_cooldown",
        "super_agent_patrol",
        "super_agent_dismiss_alert",
        "super_agent_cancel_mission",
        "worker_start",
        "worker_send",
        "worker_list",
        "worker_read",
        "worker_stop",
        "memory_search",
        "memory_remember",
        "memory_forget",
        "item_add",
        "item_show",
        "item_list",
        "item_comment",
        "item_set",
        "item_done",
        "item_cancel",
        "job_start",
        "job_status",
        "job_list",
        "job_cancel",
        "board_post",
        "new_chat",
        "spark_list_tools",
        "spark_invoke_tool",
    ];

    for raw in [candidate.trim(), title.trim()] {
        if raw.is_empty() {
            continue;
        }
        let lower = raw.to_ascii_lowercase();
        if lower.starts_with("mcp__") || lower.starts_with("mcp_") {
            return Some(raw.to_string());
        }
        if ORCHESTRATION_TOOLS.iter().any(|tool| {
            lower == *tool
                || lower.ends_with(&format!("__{tool}"))
                || lower.ends_with(&format!("_{tool}"))
                || lower.ends_with(&format!(":{tool}"))
                || lower.ends_with(&format!("/{tool}"))
        }) {
            return Some(raw.to_string());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::acp_tool_name;
    use agent_client_protocol::schema::ToolKind;

    #[test]
    fn preserves_flint_orchestration_and_mcp_tool_names() {
        let dispatch_input = serde_json::json!({
            "callerTier": "assistant",
            "leadAssistantId": "hakimi",
            "title": "Audit codebase",
            "templateIds": ["researcher"],
        });
        assert_eq!(
            acp_tool_name(
                "mcp_flint-orchestration_super_agent_dispatch",
                Some(&dispatch_input),
                Some(&ToolKind::Execute),
            ),
            "mcp_flint-orchestration_super_agent_dispatch"
        );
        assert_eq!(
            acp_tool_name(
                "mcp__flint-orchestration__worker_start",
                Some(&serde_json::json!({ "prompt": "Run tests" })),
                Some(&ToolKind::Other),
            ),
            "mcp__flint-orchestration__worker_start"
        );
        assert_eq!(
            acp_tool_name(
                "flint-orchestration:super_agent_reinforce",
                Some(&serde_json::json!({ "missionId": "msn_1", "templateId": "verifier" })),
                Some(&ToolKind::Other),
            ),
            "flint-orchestration:super_agent_reinforce"
        );
        assert_eq!(
            acp_tool_name(
                "flint-orchestration:super_agent_dismiss_alert",
                Some(&serde_json::json!({ "dismissAll": true })),
                Some(&ToolKind::Other),
            ),
            "flint-orchestration:super_agent_dismiss_alert"
        );
        assert_eq!(
            acp_tool_name(
                "flint-orchestration:super_agent_cancel_mission",
                Some(&serde_json::json!({ "clearInterrupted": true })),
                Some(&ToolKind::Other),
            ),
            "flint-orchestration:super_agent_cancel_mission"
        );
        assert_eq!(
            acp_tool_name(
                "worker_read",
                Some(&serde_json::json!({ "workerId": "wrk_1" })),
                Some(&ToolKind::Read),
            ),
            "worker_read"
        );
    }

    #[test]
    fn maps_antigravity_call_mcp_tool_envelopes_to_canonical_mcp_names() {
        // 即使 title 带 execute/search/list 关键词或 kind=Execute，只要 raw_input 显式带
        // ServerName + ToolName，就必须短路为标准 MCP 工具名，绝不能误判成 ExecCommand/Grep/LS。
        assert_eq!(
            acp_tool_name(
                "Run MCP tool",
                Some(&serde_json::json!({
                    "ServerName": "flint-orchestration",
                    "ToolName": "super_agent_overview",
                    "Arguments": {}
                })),
                Some(&ToolKind::Execute),
            ),
            "mcp__flint-orchestration__super_agent_overview"
        );
        assert_eq!(
            acp_tool_name(
                "Call memory_search",
                Some(&serde_json::json!({
                    "ServerName": "flint-orchestration",
                    "ToolName": "memory_search",
                    "Arguments": { "query": "flint" }
                })),
                Some(&ToolKind::Search),
            ),
            "mcp__flint-orchestration__memory_search"
        );
        assert_eq!(
            acp_tool_name(
                "Call super_agent_list_sessions",
                Some(&serde_json::json!({
                    "ServerName": "flint-orchestration",
                    "ToolName": "super_agent_list_sessions",
                    "Arguments": { "assistantId": "local_1", "limit": 6 }
                })),
                Some(&ToolKind::Other),
            ),
            "mcp__flint-orchestration__super_agent_list_sessions"
        );
        // 第三方 MCP server 的通用名字（例如 read / search）也不应落入原生文件/Grep 卡片。
        assert_eq!(
            acp_tool_name(
                "search",
                Some(&serde_json::json!({
                    "ServerName": "docs",
                    "ToolName": "search",
                    "Arguments": { "query": "mcp" }
                })),
                Some(&ToolKind::Search),
            ),
            "mcp__docs__search"
        );
    }
}
