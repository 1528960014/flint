//! Thin `flint` CLI bridge for the orchestration primitives.
//!
//! The CLI is a fallback for hosts where an ACP engine cannot be wired to the
//! MCP server. It must not re-implement behavior: every subcommand resolves to
//! one MCP tool name and calls the same [`FlintOrchestrationTools`] surface, so
//! argument validation, error codes, and persistence stay identical.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::primitives::{FlintOrchestrationTools, OrchestrationBackend};
use super::protocol::{McpToolError, ToolProvider};

/// Output shape requested by the CLI caller.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum CliOutputFormat {
    /// Machine-readable JSON for scripts and agent tool fallbacks.
    #[default]
    Json,
    /// One-line human summary for terminal use.
    Human,
}

/// One CLI invocation, already parsed by the CLI arg layer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlintCliCall {
    /// Subcommand path: `"worker start"`, `"worker_start"`, or `"worker-start"`.
    pub command: String,
    #[serde(default)]
    pub args: Value,
    #[serde(default)]
    pub format: CliOutputFormat,
}

impl FlintCliCall {
    pub fn new(command: impl Into<String>, args: Value) -> Self {
        Self {
            command: command.into(),
            args,
            format: CliOutputFormat::Json,
        }
    }
}

/// A tool call result plus the CLI exit status.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlintCliResponse {
    pub tool: String,
    pub payload: Value,
    pub mutates: bool,
    pub exit_code: i32,
}

/// Normalize a subcommand path: lowercase, `_`/`-` become spaces, whitespace
/// collapsed. Keeps `worker start`, `worker_start`, and `Worker-Start` equal.
pub fn normalize_command(command: &str) -> String {
    command
        .to_lowercase()
        .chars()
        .map(|c| if c == '_' || c == '-' { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// Map a CLI subcommand path to its MCP tool name.
pub fn resolve_tool_name(command: &str) -> Result<&'static str, McpToolError> {
    let normalized = normalize_command(command);
    let tool = match normalized.as_str() {
        "worker start" | "worker spawn" | "worker run" | "spawn" => "worker_start",
        "worker send" | "worker steer" | "worker followup" | "worker follow up" | "steer" => {
            "worker_send"
        }
        "worker list" | "worker ls" | "workers" => "worker_list",
        "worker read" | "worker show" | "worker log" | "worker logs" => "worker_read",
        "worker stop" | "worker kill" | "worker cancel" => "worker_stop",
        "item add" | "item create" | "item new" => "item_add",
        "item show" | "item get" | "item read" => "item_show",
        "item list" | "item ls" | "items" => "item_list",
        "item comment" | "item reply" | "item note" => "item_comment",
        "item set" | "item update" | "item edit" => "item_set",
        "item done" | "item finish" => "item_done",
        "item cancel" | "item drop" => "item_cancel",
        "chat new" | "new chat" | "new chat session" | "handoff" => "new_chat",
        "board post" | "board say" => "board_post",
        "memory search" => "memory_search",
        "memory remember" | "memory add" => "memory_remember",
        "memory forget" | "memory delete" => "memory_forget",
        other => {
            return Err(McpToolError::new(
                super::protocol::error_code::METHOD_NOT_FOUND,
                format!("Unknown flint subcommand: {other}"),
            )
            .with_data(serde_json::json!({ "command": other })))
        }
    };
    Ok(tool)
}

/// Execute one CLI call against the shared orchestration tool surface.
pub fn call<B: OrchestrationBackend>(
    tools: &FlintOrchestrationTools<B>,
    request: &FlintCliCall,
) -> Result<FlintCliResponse, McpToolError> {
    let tool = resolve_tool_name(&request.command)?;
    let result = tools.call_tool(tool, &request.args)?;
    Ok(FlintCliResponse {
        tool: tool.to_string(),
        payload: result.value,
        mutates: result.mutates,
        exit_code: 0,
    })
}

/// Format a successful response. Never fails: encoding errors degrade to JSON
/// of the fallback string, so the CLI still prints something actionable.
pub fn format_response(response: &FlintCliResponse, format: CliOutputFormat) -> String {
    match format {
        CliOutputFormat::Json => serde_json::to_string_pretty(response)
            .unwrap_or_else(|_| format!("{}", response.payload)),
        CliOutputFormat::Human => human_summary(response),
    }
}

fn human_summary(response: &FlintCliResponse) -> String {
    let payload = &response.payload;
    match response.tool.as_str() {
        "worker_start" | "worker_send" | "worker_stop" => {
            let id = payload
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("(unknown)");
            let status = payload
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            let title = payload
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or_default();
            format!("worker {id} [{status}] {title}")
                .trim_end()
                .to_string()
        }
        "worker_list" => {
            let count = payload
                .get("workers")
                .and_then(Value::as_array)
                .map(Vec::len)
                .unwrap_or(0);
            format!("{count} worker(s)")
        }
        "worker_read" => payload
            .get("transcript")
            .and_then(Value::as_str)
            .unwrap_or("(empty transcript)")
            .to_string(),
        "item_add" | "item_set" | "item_done" | "item_cancel" => {
            let number = payload
                .get("number")
                .and_then(Value::as_i64)
                .map(|number| format!("#{number}"))
                .unwrap_or_else(|| "(unknown)".to_string());
            let status = payload
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            let title = payload
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or_default();
            format!("item {number} [{status}] {title}")
                .trim_end()
                .to_string()
        }
        "item_list" => {
            let count = payload
                .get("items")
                .and_then(Value::as_array)
                .map(Vec::len)
                .unwrap_or(0);
            format!("{count} item(s)")
        }
        "item_show" => {
            let item = payload.get("item").unwrap_or(payload);
            let number = item
                .get("number")
                .and_then(Value::as_i64)
                .map(|number| format!("#{number}"))
                .unwrap_or_else(|| "(unknown)".to_string());
            let title = item
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or_default();
            format!("item {number} {title}").trim_end().to_string()
        }
        "item_comment" => payload
            .get("body")
            .and_then(Value::as_str)
            .unwrap_or("(comment added)")
            .to_string(),
        "new_chat" => payload
            .get("sessionId")
            .and_then(Value::as_str)
            .map(|id| format!("new chat {id}"))
            .unwrap_or_else(|| "new chat created".to_string()),
        "board_post" => {
            let round = payload
                .get("round")
                .and_then(Value::as_u64)
                .unwrap_or_default();
            let element = payload
                .get("element")
                .and_then(Value::as_str)
                .unwrap_or("(unknown)");
            format!("board post by {element} (round {round})")
        }
        _ => serde_json::to_string(payload).unwrap_or_default(),
    }
}

/// Format a tool error for stderr with a stable one-line prefix.
pub fn format_error(error: &McpToolError) -> String {
    format!("flint: error {}: {}", error.code, error.message)
}

/// CLI exit code for a tool error (shell convention: any failure is non-zero).
pub fn exit_code_for(error: &McpToolError) -> i32 {
    match error.code {
        super::protocol::error_code::INVALID_PARAMS
        | super::protocol::error_code::METHOD_NOT_FOUND => 2,
        _ => 1,
    }
}

/// One call plus formatting, for a CLI entry point:
/// `let (code, text) = call_and_render(&tools, &call);`
pub fn call_and_render<B: OrchestrationBackend>(
    tools: &FlintOrchestrationTools<B>,
    request: &FlintCliCall,
) -> (i32, String) {
    match call(tools, request) {
        Ok(response) => (0, format_response(&response, request.format)),
        Err(error) => (exit_code_for(&error), format_error(&error)),
    }
}
