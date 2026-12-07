//! Tool API — backed directly by `flint-harness` built-in tools and live `MCPService`
//! (zero dependency on legacy `openbitfun_core::agentic::tools`).

use flint_harness::{
    all_builtin_tool_entries, find_builtin_tool, BuiltinToolCatalogEntry, McpToolDescriptor,
    McpToolInvoker,
};
use flint_kernel::{
    noop_update_sink, AutoApprovePermissionPort, HostPorts, KernelConfig, LocalWorkspacePort,
    NoopCheckpointPort, NoopEventSink, ToolCtx,
};
use log::error;
use openbitfun_agent_runtime::sdk::AgentUserAnswersRequest;
pub use openbitfun_agent_tools::framework::{DynamicMcpToolInfo, DynamicToolInfo};
use openbitfun_core::service::remote_ssh::workspace_state::get_remote_workspace_manager;
use openbitfun_core::service::workspace_binding::WorkspaceBinding;
use openbitfun_core::util::elapsed_ms_u64;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::State;
use tokio_util::sync::CancellationToken;

use crate::kernel_host::mcp_invoker::DesktopMcpInvoker;
use crate::kernel_host::workspace_port::RemoteSshWorkspacePort;
use crate::runtime::DesktopRuntimeContext;

/// Wire-compatible tool catalog DTO shared with Desktop UI and CLI Peer hosts.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolInfo {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
    #[serde(default)]
    pub output_schema: Value,
    pub is_readonly: bool,
    pub is_concurrency_safe: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dynamic_info: Option<DynamicToolInfo>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMcpCatalogRequest {
    pub mode_id: String,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMcpTool {
    pub name: String,
    pub server_id: String,
    pub server_name: String,
    pub tool_name: String,
    pub description: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMcpCatalog {
    pub tools: Vec<ChatMcpTool>,
    pub mode_restricted: bool,
}

fn builtin_entry_to_tool_info(entry: BuiltinToolCatalogEntry) -> ToolInfo {
    ToolInfo {
        name: entry.name,
        description: entry.description,
        input_schema: entry.input_schema,
        output_schema: json!({}),
        is_readonly: entry.is_readonly,
        is_concurrency_safe: entry.is_concurrency_safe,
        dynamic_info: None,
    }
}

fn mcp_descriptor_to_tool_info(desc: McpToolDescriptor) -> ToolInfo {
    let qualified = desc.qualified_name();
    ToolInfo {
        name: qualified,
        description: desc.description,
        input_schema: desc.input_schema,
        output_schema: json!({}),
        is_readonly: false,
        is_concurrency_safe: false,
        dynamic_info: Some(DynamicToolInfo {
            provider_id: format!("mcp:{}", desc.server_name),
            provider_kind: Some("mcp".to_string()),
            mcp: Some(DynamicMcpToolInfo {
                server_id: desc.server_name.clone(),
                server_name: desc.server_name,
                tool_name: desc.tool_name,
            }),
        }),
    }
}

async fn resolve_workspace_binding(
    workspace_id: Option<&str>,
    legacy_path: Option<&str>,
    remote_connection_id: Option<&str>,
) -> Result<Option<WorkspaceBinding>, String> {
    let id = if let Some(id) = workspace_id.filter(|id| !id.trim().is_empty()) {
        Some(id.to_owned())
    } else if let Some(path) = legacy_path.filter(|path| !path.trim().is_empty()) {
        let service = openbitfun_core::service::workspace::get_global_workspace_service()
            .ok_or_else(|| "Workspace service is unavailable".to_string())?;
        let record = service
            .resolve_legacy_workspace_reference(None, path, remote_connection_id, None)
            .await
            .map_err(|error| error.to_string())?
            .ok_or_else(|| "Legacy workspace reference is unavailable".to_string())?;
        Some(record.id)
    } else {
        None
    };

    match id {
        Some(id) => WorkspaceBinding::resolve(&id)
            .await
            .map(Some)
            .map_err(|error| error.to_string()),
        None => Ok(None),
    }
}

#[tauri::command]
pub async fn get_chat_mcp_catalog(
    request: ChatMcpCatalogRequest,
) -> Result<ChatMcpCatalog, String> {
    let workspace = resolve_workspace_binding(
        request.workspace_id.as_deref(),
        request.workspace_path.as_deref(),
        request.remote_connection_id.as_deref(),
    )
    .await?;

    if workspace.as_ref().is_some_and(WorkspaceBinding::is_remote) {
        return Err("MCP chat discovery is unsupported for remote workspaces".into());
    }

    let descriptors = DesktopMcpInvoker::new().list_tools().await;
    let mut tools: Vec<ChatMcpTool> = descriptors
        .into_iter()
        .map(|desc| {
            let qualified = desc.qualified_name();
            ChatMcpTool {
                name: qualified,
                server_id: desc.server_name.clone(),
                server_name: desc.server_name,
                tool_name: desc.tool_name,
                description: desc.description,
            }
        })
        .collect();
    tools.sort_by(|a, b| a.server_name.cmp(&b.server_name).then(a.name.cmp(&b.name)));

    Ok(ChatMcpCatalog {
        tools,
        mode_restricted: false,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolExecutionRequest {
    pub tool_name: String,
    pub input: serde_json::Value,
    #[serde(default)]
    pub workspace_id: Option<String>,
    /// Upgrade-only old-client payload; converted once before tool execution.
    #[serde(default)]
    pub workspace_path: Option<String>,
    pub context: Option<HashMap<String, String>>,
    pub safe_mode: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetToolInfoRequest {
    pub tool_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolExecutionResponse {
    pub tool_name: String,
    pub success: bool,
    pub result: Option<serde_json::Value>,
    pub error: Option<String>,
    pub validation_error: Option<String>,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolValidationRequest {
    pub tool_name: String,
    pub input: serde_json::Value,
    #[serde(default)]
    pub workspace_id: Option<String>,
    /// Upgrade-only old-client payload; converted once before tool execution.
    #[serde(default)]
    pub workspace_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolValidationResponse {
    pub tool_name: String,
    pub valid: bool,
    pub message: Option<String>,
    pub error_code: Option<i32>,
    pub meta: Option<serde_json::Value>,
}

fn has_explicit_workspace_path(workspace_path: Option<&str>) -> bool {
    workspace_path.is_some_and(|path| !path.trim().is_empty())
}

fn is_relative_path(value: Option<&serde_json::Value>) -> bool {
    value
        .and_then(|v| v.as_str())
        .is_some_and(|path| !path.is_empty() && !PathBuf::from(path).is_absolute())
}

fn write_file_path(input: &serde_json::Value) -> Option<&str> {
    let value = input.get("payload")?.as_str()?;
    let first_line = value
        .split_once('\n')
        .map_or(value, |(file_path, _)| file_path);
    let first_line = first_line.strip_suffix('\r').unwrap_or(first_line);
    let file_path = first_line.strip_prefix("+++ ")?;
    (!file_path.trim().is_empty()).then_some(file_path)
}

fn tool_requires_workspace_path(tool_name: &str, input: &serde_json::Value) -> bool {
    match tool_name {
        "ExecCommand" | "Bash" => true,
        "Glob" | "Grep" => input.get("path").is_none() || is_relative_path(input.get("path")),
        "Write" => write_file_path(input).map_or_else(
            || input.get("payload").is_some(),
            |path| !PathBuf::from(path).is_absolute(),
        ),
        "Read" | "Edit" | "GetFileDiff" => is_relative_path(input.get("file_path")),
        _ => false,
    }
}

fn ensure_workspace_requirement(
    tool_name: &str,
    input: &serde_json::Value,
    workspace_path: Option<&str>,
) -> Result<(), String> {
    if tool_requires_workspace_path(tool_name, input)
        && !has_explicit_workspace_path(workspace_path)
    {
        return Err(format!(
            "workspacePath is required to execute tool '{}' with workspace-relative input",
            tool_name
        ));
    }

    Ok(())
}

async fn build_direct_tool_ctx(
    workspace_id: Option<&str>,
    legacy_path: Option<&str>,
) -> Result<ToolCtx, String> {
    let workspace = resolve_workspace_binding(workspace_id, legacy_path, None).await?;
    let workdir = workspace
        .as_ref()
        .map(|binding| PathBuf::from(binding.root_path_string()))
        .or_else(|| legacy_path.map(PathBuf::from))
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));

    let workspace_port: Arc<dyn flint_kernel::WorkspacePort> = match workspace.as_ref() {
        Some(binding) if binding.is_remote() => {
            let root = binding.root_path_string();
            let unavailable = |reason: &str| {
                format!(
                    "Remote workspace services are unavailable for {root}: {reason}; no controller-local fallback was attempted"
                )
            };
            let connection_id = binding
                .connection_id()
                .map(str::to_string)
                .ok_or_else(|| unavailable("the workspace binding has no connection id"))?;
            let manager = get_remote_workspace_manager()
                .ok_or_else(|| unavailable("remote workspace state is not initialized"))?;
            let file_service = manager
                .get_file_service()
                .await
                .ok_or_else(|| unavailable("the remote file service is not available"))?;
            let ssh_manager = manager
                .get_ssh_manager()
                .await
                .ok_or_else(|| unavailable("the SSH connection manager is not available"))?;
            Arc::new(RemoteSshWorkspacePort::new(
                connection_id,
                root,
                ssh_manager,
                file_service,
            ))
        }
        _ => Arc::new(LocalWorkspacePort::new(workdir.clone())),
    };

    let mut cfg = KernelConfig::default();
    cfg.workdir = workdir.clone();
    let ports = HostPorts {
        workspace: workspace_port,
        permissions: Arc::new(AutoApprovePermissionPort),
        user_input: None,
        checkpoints: Arc::new(NoopCheckpointPort),
        events: Arc::new(NoopEventSink),
    };

    Ok(ToolCtx {
        session_id: "direct-tool-call".to_string(),
        session_dir: workdir,
        turn_id: format!("direct-{}", uuid::Uuid::new_v4().simple()),
        call_id: format!("call-{}", uuid::Uuid::new_v4().simple()),
        config: Arc::new(cfg),
        ports,
        cancel: CancellationToken::new(),
    })
}

async fn all_tool_infos_internal() -> Vec<ToolInfo> {
    let mut infos: Vec<ToolInfo> = all_builtin_tool_entries()
        .into_iter()
        .map(builtin_entry_to_tool_info)
        .collect();
    let mcp_tools = DesktopMcpInvoker::new().list_tools().await;
    infos.extend(mcp_tools.into_iter().map(mcp_descriptor_to_tool_info));
    infos
}

#[tauri::command]
pub async fn get_all_tools_info() -> Result<Vec<ToolInfo>, String> {
    Ok(all_tool_infos_internal().await)
}

#[tauri::command]
pub async fn get_readonly_tools_info() -> Result<Vec<ToolInfo>, String> {
    Ok(all_builtin_tool_entries()
        .into_iter()
        .filter(|entry| entry.is_readonly)
        .map(builtin_entry_to_tool_info)
        .collect())
}

#[tauri::command]
pub async fn get_tool_info(request: GetToolInfoRequest) -> Result<Option<ToolInfo>, String> {
    Ok(all_tool_infos_internal()
        .await
        .into_iter()
        .find(|info| info.name == request.tool_name))
}

#[tauri::command]
pub async fn validate_tool_input(
    request: ToolValidationRequest,
) -> Result<ToolValidationResponse, String> {
    let exists = find_builtin_tool(&request.tool_name).is_some()
        || DesktopMcpInvoker::new()
            .list_tools()
            .await
            .into_iter()
            .any(|desc| desc.qualified_name() == request.tool_name);

    if !exists {
        return Err(format!("Tool '{}' not found", request.tool_name));
    }

    ensure_workspace_requirement(
        &request.tool_name,
        &request.input,
        request
            .workspace_id
            .as_deref()
            .or(request.workspace_path.as_deref()),
    )?;

    if !request.input.is_object() {
        return Ok(ToolValidationResponse {
            tool_name: request.tool_name,
            valid: false,
            message: Some("Tool input must be a JSON object".to_string()),
            error_code: Some(400),
            meta: None,
        });
    }

    Ok(ToolValidationResponse {
        tool_name: request.tool_name,
        valid: true,
        message: None,
        error_code: None,
        meta: None,
    })
}

#[tauri::command]
pub async fn execute_tool(request: ToolExecutionRequest) -> Result<ToolExecutionResponse, String> {
    let start_time = std::time::Instant::now();

    if let Some(tool) = find_builtin_tool(&request.tool_name) {
        ensure_workspace_requirement(
            &request.tool_name,
            &request.input,
            request
                .workspace_id
                .as_deref()
                .or(request.workspace_path.as_deref()),
        )?;

        let ctx = build_direct_tool_ctx(
            request.workspace_id.as_deref(),
            request.workspace_path.as_deref(),
        )
        .await?;

        return match tool
            .execute(request.input, &ctx, noop_update_sink())
            .await
        {
            Ok(output) => Ok(ToolExecutionResponse {
                tool_name: request.tool_name,
                success: !output.is_error,
                result: Some(
                    output
                        .structured_result
                        .unwrap_or_else(|| json!({ "content": output.content_for_llm })),
                ),
                error: output.is_error.then_some(output.content_for_llm),
                validation_error: None,
                duration_ms: elapsed_ms_u64(start_time),
            }),
            Err(err) => Ok(ToolExecutionResponse {
                tool_name: request.tool_name,
                success: false,
                result: None,
                error: Some(format!("Tool execution failed: {err}")),
                validation_error: None,
                duration_ms: elapsed_ms_u64(start_time),
            }),
        };
    }

    let invoker = DesktopMcpInvoker::new();
    if let Some(desc) = invoker
        .list_tools()
        .await
        .into_iter()
        .find(|d| d.qualified_name() == request.tool_name)
    {
        return match invoker
            .call_tool(&desc.server_name, &desc.tool_name, request.input)
            .await
        {
            Ok(value) => Ok(ToolExecutionResponse {
                tool_name: request.tool_name,
                success: true,
                result: Some(value),
                error: None,
                validation_error: None,
                duration_ms: elapsed_ms_u64(start_time),
            }),
            Err(err) => Ok(ToolExecutionResponse {
                tool_name: request.tool_name,
                success: false,
                result: None,
                error: Some(format!("Tool execution failed: {err}")),
                validation_error: None,
                duration_ms: elapsed_ms_u64(start_time),
            }),
        };
    }

    Err(format!("Tool '{}' not found", request.tool_name))
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartUserQuestionInteractionRequest {
    pub session_id: String,
    pub tool_id: String,
}

#[tauri::command]
pub async fn start_user_question_interaction(
    runtime: State<'_, DesktopRuntimeContext>,
    request: StartUserQuestionInteractionRequest,
) -> Result<(), String> {
    runtime
        .agent_runtime()
        .start_user_question_interaction(&request.session_id, &request.tool_id)
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn submit_user_answers(
    runtime: State<'_, DesktopRuntimeContext>,
    tool_id: String,
    answers: serde_json::Value,
) -> Result<(), String> {
    runtime
        .agent_runtime()
        .submit_user_answers(AgentUserAnswersRequest {
            tool_id: tool_id.clone(),
            answers,
        })
        .await
        .map_err(|error| {
            let error = desktop_user_answers_error_message(error.into_message());
            error!(
                "Failed to send user answer: tool_id={}, error={}",
                tool_id, error
            );
            error
        })
}

fn desktop_user_answers_error_message(message: String) -> String {
    message
        .strip_prefix("Tool error: ")
        .unwrap_or(&message)
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::desktop_user_answers_error_message;

    #[test]
    fn user_answers_errors_keep_the_existing_desktop_text() {
        assert_eq!(
            desktop_user_answers_error_message(
                "Tool error: Waiting channel not found: tool-1".to_string(),
            ),
            "Waiting channel not found: tool-1"
        );
        assert_eq!(
            desktop_user_answers_error_message("Runtime unavailable".to_string()),
            "Runtime unavailable"
        );
    }
}
