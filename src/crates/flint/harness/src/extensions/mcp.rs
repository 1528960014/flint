//! `McpExtension`: mounts external MCP tools as `ToolExposure::Deferred` `KernelTool`s
//! (or injects zero-tax loopback CLI discovery notes for `Freehand` sessions).
//!
//! Because every MCP tool mounts as `Deferred`, connecting 50+ MCP tools adds **0 tokens** to the
//! top-level tool schema array and never breaks prompt caching.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use async_trait::async_trait;
use flint_kernel::{
    BeforeTurnInput, ExtensionMountCtx, KernelExtension, KernelTool, PermissionIntent, ToolCtx,
    ToolError, ToolExposure, ToolOutput, ToolUpdateSink,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolDescriptor {
    pub server_name: String,
    pub tool_name: String,
    pub description: String,
    pub input_schema: Value,
}

impl McpToolDescriptor {
    pub fn qualified_name(&self) -> String {
        let srv = sanitize_ident(&self.server_name);
        let tool = sanitize_ident(&self.tool_name);
        format!("mcp_{srv}_{tool}")
    }
}

fn sanitize_ident(raw: &str) -> String {
    raw.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// Host-supplied MCP call executor (implemented by Flint Desktop's `MCPService` or any MCP bridge).
#[async_trait]
pub trait McpToolInvoker: Send + Sync {
    async fn list_tools(&self) -> Vec<McpToolDescriptor>;
    async fn call_tool(
        &self,
        server_name: &str,
        tool_name: &str,
        arguments: Value,
    ) -> Result<Value, String>;
}

struct DeferredMcpKernelTool {
    qualified_name: String,
    desc: McpToolDescriptor,
    invoker: Arc<dyn McpToolInvoker>,
}

#[async_trait]
impl KernelTool for DeferredMcpKernelTool {
    fn name(&self) -> &str {
        &self.qualified_name
    }

    fn description(&self) -> String {
        format!("[MCP {}] {}", self.desc.server_name, self.desc.description)
    }

    fn input_schema(&self) -> Value {
        self.desc.input_schema.clone()
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Deferred
    }

    fn permission_intents(&self, _input: &Value, _ctx: &ToolCtx) -> Vec<PermissionIntent> {
        vec![PermissionIntent::Custom {
            action: "mcp_call".into(),
            detail: format!("{}/{}", self.desc.server_name, self.desc.tool_name),
        }]
    }

    async fn execute(
        &self,
        input: Value,
        _ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let result = self
            .invoker
            .call_tool(&self.desc.server_name, &self.desc.tool_name, input)
            .await
            .map_err(ToolError::Execution)?;
        let text = match &result {
            Value::String(s) => s.clone(),
            other => serde_json::to_string_pretty(other).unwrap_or_default(),
        };
        Ok(ToolOutput {
            content_for_llm: text,
            structured_result: Some(result),
            ..Default::default()
        })
    }
}

pub enum McpExtensionMode {
    /// Register every MCP tool as a `ToolExposure::Deferred` `KernelTool`.
    DeferredNative(Arc<dyn McpToolInvoker>),
    /// Inject a one-time loopback CLI usage note on turn 1 (Freehand zero-tax mode).
    LoopbackCliNote(String),
}

pub struct McpExtension {
    mode: McpExtensionMode,
    injected: AtomicBool,
}

impl McpExtension {
    pub fn deferred_native(invoker: Arc<dyn McpToolInvoker>) -> Self {
        Self {
            mode: McpExtensionMode::DeferredNative(invoker),
            injected: AtomicBool::new(false),
        }
    }

    pub fn loopback_cli_note(note: impl Into<String>) -> Self {
        Self {
            mode: McpExtensionMode::LoopbackCliNote(note.into()),
            injected: AtomicBool::new(false),
        }
    }
}

#[async_trait]
impl KernelExtension for McpExtension {
    fn id(&self) -> &str {
        "flint-mcp"
    }

    async fn on_mount(&self, ctx: &ExtensionMountCtx<'_>) -> Result<(), String> {
        if let McpExtensionMode::DeferredNative(invoker) = &self.mode {
            for desc in invoker.list_tools().await {
                let qualified_name = desc.qualified_name();
                ctx.register_tool(Arc::new(DeferredMcpKernelTool {
                    qualified_name,
                    desc,
                    invoker: Arc::clone(invoker),
                }));
            }
        }
        Ok(())
    }

    async fn before_turn(&self, input: &mut BeforeTurnInput) {
        if let McpExtensionMode::LoopbackCliNote(note) = &self.mode {
            if !note.trim().is_empty() && !self.injected.swap(true, Ordering::SeqCst) {
                input.prepended_notes.push(note.clone());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flint_kernel::{noop_update_sink, HostPorts, KernelConfig, KernelSession, ScopeId};
    use serde_json::json;
    use tokio_util::sync::CancellationToken;

    struct MockMcp;

    #[async_trait]
    impl McpToolInvoker for MockMcp {
        async fn list_tools(&self) -> Vec<McpToolDescriptor> {
            vec![McpToolDescriptor {
                server_name: "demo-srv".into(),
                tool_name: "ping".into(),
                description: "Ping MCP server".into(),
                input_schema: json!({ "type": "object", "properties": {} }),
            }]
        }

        async fn call_tool(
            &self,
            server_name: &str,
            tool_name: &str,
            _arguments: Value,
        ) -> Result<Value, String> {
            Ok(json!({ "pong": format!("{server_name}/{tool_name}") }))
        }
    }

    #[tokio::test]
    async fn mounts_mcp_tools_as_deferred_and_invokes_cleanly() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = KernelConfig::default();
        let ports = HostPorts::local_default(dir.path());
        let session = KernelSession::open(dir.path().join("s"), "standard", "", cfg.clone(), ports.clone()).unwrap();
        let scope = ScopeId::new();

        session
            .extensions()
            .mount(
                scope,
                Arc::new(McpExtension::deferred_native(Arc::new(MockMcp))),
                session.tools(),
                session.session_id(),
                &session.session_dir().to_path_buf(),
                &cfg,
                &ports,
            )
            .await
            .unwrap();

        let tool = session.tools().get("mcp_demo-srv_ping").expect("mcp tool mounted");
        assert_eq!(tool.exposure(), ToolExposure::Deferred);

        let ctx = ToolCtx {
            session_id: session.session_id().to_string(),
            session_dir: session.session_dir().to_path_buf(),
            turn_id: "t1".into(),
            call_id: "c1".into(),
            config: Arc::new(cfg),
            ports,
            cancel: CancellationToken::new(),
        };
        let out = tool.execute(json!({}), &ctx, noop_update_sink()).await.unwrap();
        assert!(out.content_for_llm.contains("demo-srv/ping"));
    }
}
