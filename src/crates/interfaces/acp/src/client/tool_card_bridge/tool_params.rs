pub(super) fn normalize_tool_params(
    tool_name: &str,
    params: serde_json::Value,
) -> serde_json::Value {
    let Some(object) = params.as_object() else {
        return params;
    };

    if is_mcp_tool_name(tool_name) {
        if let Some(unwrapped) = unwrap_mcp_call_envelope(object) {
            return unwrapped;
        }
    }

    let mut normalized = object.clone();
    match tool_name {
        "ExecCommand" => {
            if !normalized.contains_key("cmd") {
                if let Some(value) = normalized.get("command").cloned() {
                    normalized.insert("cmd".to_string(), value);
                }
            }
            if let Some(value) = normalized.get("cmd").cloned() {
                normalized.insert(
                    "cmd".to_string(),
                    serde_json::Value::String(command_value_to_display_text(&value)),
                );
            }
        }
        "RunCode" => {
            if !normalized.contains_key("code") {
                if let Some(value) = normalized
                    .get("source")
                    .or_else(|| normalized.get("script"))
                    .or_else(|| normalized.get("program"))
                    .cloned()
                {
                    normalized.insert("code".to_string(), value);
                }
            }
        }
        "Read" | "Write" | "Edit" | "Delete" => {
            if !normalized.contains_key("file_path") {
                if let Some(value) = normalized
                    .get("path")
                    .or_else(|| normalized.get("Path"))
                    .or_else(|| normalized.get("target_file"))
                    .or_else(|| normalized.get("targetFile"))
                    .or_else(|| normalized.get("TargetFile"))
                    .or_else(|| normalized.get("filePath"))
                    .or_else(|| normalized.get("FilePath"))
                    .or_else(|| normalized.get("AbsolutePath"))
                    .or_else(|| normalized.get("filename"))
                    .cloned()
                {
                    normalized.insert("file_path".to_string(), value);
                }
            }
            if let Some(serde_json::Value::String(path)) = normalized.get_mut("file_path") {
                let cleaned = super::normalize_windows_leading_slash_path(path);
                if cleaned != *path {
                    *path = cleaned;
                }
            }
            if tool_name == "Edit" {
                if !normalized.contains_key("old_string") {
                    // `old_str`/`new_str` are the `str_replace_editor` family's
                    // spelling; `old_text`/`new_text` (or `oldText`/`newText`)
                    // are OMP's spelling; `Target`/`Replacement` are Antigravity's.
                    if let Some(value) = normalized
                        .get("oldString")
                        .or_else(|| normalized.get("old_str"))
                        .or_else(|| normalized.get("old_text"))
                        .or_else(|| normalized.get("oldText"))
                        .or_else(|| normalized.get("Target"))
                        .or_else(|| normalized.get("target"))
                        .cloned()
                    {
                        normalized.insert("old_string".to_string(), value);
                    }
                }
                if !normalized.contains_key("new_string") {
                    if let Some(value) = normalized
                        .get("newString")
                        .or_else(|| normalized.get("new_str"))
                        .or_else(|| normalized.get("new_text"))
                        .or_else(|| normalized.get("newText"))
                        .or_else(|| normalized.get("Replacement"))
                        .or_else(|| normalized.get("replacement"))
                        .cloned()
                    {
                        normalized.insert("new_string".to_string(), value);
                    }
                }
            }
            if tool_name == "Write" && !normalized.contains_key("content") {
                if let Some(value) = normalized
                    .get("Content")
                    .or_else(|| normalized.get("file_text"))
                    .or_else(|| normalized.get("contents"))
                    .cloned()
                {
                    normalized.insert("content".to_string(), value);
                }
            }
        }
        "LS" => {
            if !normalized.contains_key("path") {
                if let Some(value) = normalized
                    .get("directory")
                    .or_else(|| normalized.get("dir"))
                    .or_else(|| normalized.get("target_directory"))
                    .or_else(|| normalized.get("targetDirectory"))
                    .cloned()
                {
                    normalized.insert("path".to_string(), value);
                }
            }
        }
        "Grep" => {
            if !normalized.contains_key("pattern") {
                if let Some(value) = normalized
                    .get("query")
                    .or_else(|| normalized.get("text"))
                    .or_else(|| normalized.get("search_pattern"))
                    .or_else(|| normalized.get("searchPattern"))
                    .cloned()
                {
                    normalized.insert("pattern".to_string(), value);
                }
            }
        }
        "Glob" => {
            let pattern = if !normalized.contains_key("pattern") {
                normalized
                    .get("glob")
                    .or_else(|| normalized.get("glob_pattern"))
                    .or_else(|| normalized.get("globPattern"))
                    .or_else(|| normalized.get("file_pattern"))
                    .or_else(|| normalized.get("filePattern"))
                    .cloned()
            } else {
                None
            };
            if let Some(value) = pattern {
                normalized.insert("pattern".to_string(), value);
            }
        }
        _ => {}
    }

    serde_json::Value::Object(normalized)
}

fn is_mcp_tool_name(tool_name: &str) -> bool {
    let lower = tool_name.trim().to_ascii_lowercase();
    lower.starts_with("mcp__") || lower.starts_with("mcp_")
}

/// 解包 Antigravity `call_mcp_tool` 的 `{ ServerName, ToolName, Arguments }` 外壳，
/// 让前端 `MCPToolDisplay` 与 `OrchestrationWorkerToolCard` 直接读取真实业务参数。
fn unwrap_mcp_call_envelope(
    object: &serde_json::Map<String, serde_json::Value>,
) -> Option<serde_json::Value> {
    let has_server = ["ServerName", "serverName", "server_name"].iter().any(|key| {
        object
            .get(*key)
            .and_then(serde_json::Value::as_str)
            .is_some_and(|value| !value.trim().is_empty())
    });
    let has_tool = ["ToolName", "toolName", "tool_name"].iter().any(|key| {
        object
            .get(*key)
            .and_then(serde_json::Value::as_str)
            .is_some_and(|value| !value.trim().is_empty())
    });
    if !has_server || !has_tool {
        return None;
    }

    let args = object
        .get("Arguments")
        .or_else(|| object.get("arguments"))
        .or_else(|| object.get("args"));

    match args {
        Some(serde_json::Value::Object(map)) => Some(serde_json::Value::Object(map.clone())),
        Some(serde_json::Value::String(text)) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                return Some(serde_json::json!({}));
            }
            if let Ok(serde_json::Value::Object(map)) =
                serde_json::from_str::<serde_json::Value>(trimmed)
            {
                Some(serde_json::Value::Object(map))
            } else {
                Some(serde_json::Value::String(text.clone()))
            }
        }
        Some(serde_json::Value::Null) | None => Some(serde_json::json!({})),
        Some(other) => Some(other.clone()),
    }
}

fn command_value_to_display_text(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::String(text) => text.clone(),
        serde_json::Value::Array(items) => items
            .iter()
            .map(command_value_to_display_text)
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>()
            .join(" "),
        serde_json::Value::Number(number) => number.to_string(),
        serde_json::Value::Bool(value) => value.to_string(),
        serde_json::Value::Null => String::new(),
        serde_json::Value::Object(_) => serde_json::to_string(value).unwrap_or_default(),
    }
}
