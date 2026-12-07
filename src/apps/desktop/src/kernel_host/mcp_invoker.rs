//! `McpToolInvoker` implementation bridging Flint Desktop's live `MCPService`
//! directly into `flint-harness`'s `McpExtension` (zero-tax Deferred tools).

use async_trait::async_trait;
use flint_harness::{McpToolDescriptor, McpToolInvoker};
use openbitfun_core::service::mcp::get_global_mcp_service;
use serde_json::Value;

const MAX_TOOL_PAGES: usize = 10;

#[derive(Debug, Default)]
pub struct DesktopMcpInvoker;

impl DesktopMcpInvoker {
    pub fn new() -> Self {
        Self
    }
}

#[async_trait]
impl McpToolInvoker for DesktopMcpInvoker {
    async fn list_tools(&self) -> Vec<McpToolDescriptor> {
        let Some(service) = get_global_mcp_service() else {
            return Vec::new();
        };
        let manager = service.server_manager();
        let server_ids = manager.get_all_server_ids().await;
        let mut out = Vec::new();

        for server_id in server_ids {
            let Some(conn) = manager.get_connection(&server_id).await else {
                continue;
            };
            let mut cursor: Option<String> = None;
            for _ in 0..MAX_TOOL_PAGES {
                let Ok(page) = conn.list_tools(cursor.clone()).await else {
                    break;
                };
                for tool in page.tools {
                    out.push(McpToolDescriptor {
                        server_name: server_id.clone(),
                        tool_name: tool.name,
                        description: tool.description.unwrap_or_default(),
                        input_schema: tool.input_schema,
                    });
                }
                match page.next_cursor {
                    Some(next) if !next.is_empty() => cursor = Some(next),
                    _ => break,
                }
            }
        }
        out
    }

    async fn call_tool(
        &self,
        server_name: &str,
        tool_name: &str,
        arguments: Value,
    ) -> Result<Value, String> {
        let service = get_global_mcp_service()
            .ok_or_else(|| "MCPService is not initialized in Flint Desktop".to_string())?;
        let manager = service.server_manager();
        let conn = manager
            .get_connection(server_name)
            .await
            .ok_or_else(|| format!("MCP server `{server_name}` is not connected"))?;
        let result = conn
            .call_tool(tool_name, Some(arguments))
            .await
            .map_err(|e| format!("MCP `{server_name}/{tool_name}` failed: {e}"))?;
        serde_json::to_value(&result)
            .map_err(|e| format!("failed to serialize MCP tool result: {e}"))
    }
}
