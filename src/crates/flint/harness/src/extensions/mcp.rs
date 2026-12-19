//! `McpExtension`: mounts external MCP tools as `ToolExposure::Deferred` `KernelTool`s
//! (or injects zero-tax loopback CLI discovery notes for `Freehand` sessions).
//!
//! Because every MCP tool mounts as `Deferred`, connecting 50+ MCP tools adds **0 tokens** to the
//! top-level tool schema array and never breaks prompt caching.

use std::fmt::Write;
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
    /// Keep the legacy spelling when the first underscore after `mcp_` separates
    /// the components. Reserve `mcp__` for escaped and length-bounded names.
    pub fn qualified_name(&self) -> String {
        const MAX_LEN: usize = 64;
        let server = &self.server_name;
        let tool = &self.tool_name;
        let plain = |b: u8| b.is_ascii_alphanumeric() || b == b'-';
        let name = if !server.is_empty()
            && server.bytes().all(plain)
            && tool.bytes().all(|b| plain(b) || b == b'_')
        {
            format!("mcp_{server}_{tool}")
        } else {
            let mut name = String::from("mcp__e");
            push_escaped(&mut name, server, false);
            name.push('_');
            push_escaped(&mut name, tool, true);
            name
        };
        if name.len() <= MAX_LEN {
            return name;
        }

        // No bounded provider identifier can encode arbitrary-length pairs losslessly.
        // Hash the entire framed identity, retaining the tail for discovery and
        // suffix-based tool policies. Registration rejects even a digest collision.
        const PREFIX: &str = "mcp__h";
        const HASH_LEN: usize = 32;
        let digest = flint_kernel::transcript::sha256_hex(name.as_bytes());
        let tail = &name[name.len() - (MAX_LEN - PREFIX.len() - HASH_LEN - 1)..];
        format!("{PREFIX}{}_{tail}", &digest[..HASH_LEN])
    }
}

fn push_escaped(out: &mut String, raw: &str, allow_underscore: bool) {
    for b in raw.bytes() {
        if b.is_ascii_alphanumeric() || (allow_underscore && b == b'_') {
            out.push(char::from(b));
        } else {
            // Escape the escape marker '-' too; only the separator can end the server.
            write!(out, "-{b:02x}").expect("writing to a String cannot fail");
        }
    }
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
            let tools = invoker.list_tools().await.into_iter().map(|desc| {
                let key = (desc.server_name.clone(), desc.tool_name.clone());
                let tool = Arc::new(DeferredMcpKernelTool {
                    qualified_name: desc.qualified_name(),
                    desc,
                    invoker: Arc::clone(invoker),
                }) as Arc<dyn KernelTool>;
                (key, tool)
            });
            ctx.tools
                .try_register_external_batch(ctx.scope, self.id(), tools)?;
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

    fn descriptor(server: &str, tool: &str) -> McpToolDescriptor {
        McpToolDescriptor {
            server_name: server.into(),
            tool_name: tool.into(),
            description: "Test MCP tool".into(),
            input_schema: json!({ "type": "object", "properties": {} }),
        }
    }

    struct MockMcp(Vec<McpToolDescriptor>);

    #[async_trait]
    impl McpToolInvoker for MockMcp {
        async fn list_tools(&self) -> Vec<McpToolDescriptor> {
            self.0.clone()
        }

        async fn call_tool(
            &self,
            server_name: &str,
            tool_name: &str,
            arguments: Value,
        ) -> Result<Value, String> {
            Ok(json!([server_name, tool_name, arguments]))
        }
    }

    fn session(dir: &std::path::Path) -> KernelSession {
        KernelSession::open(
            dir.join("s"),
            "standard",
            "",
            KernelConfig {
                workdir: dir.to_path_buf(),
                ..KernelConfig::default()
            },
            HostPorts::local_default(dir),
        )
        .unwrap()
    }

    async fn mount(
        session: &KernelSession,
        scope: ScopeId,
        descriptors: Vec<McpToolDescriptor>,
    ) -> Result<(), String> {
        session
            .extensions()
            .mount(
                scope,
                Arc::new(McpExtension::deferred_native(Arc::new(MockMcp(
                    descriptors,
                )))),
                session.tools(),
                session.session_id(),
                &session.session_dir().to_path_buf(),
                session.config(),
                session.ports(),
            )
            .await
    }

    #[test]
    fn qualified_names_preserve_common_spellings_and_fit_provider_limits() {
        assert_eq!(
            descriptor("demo-srv", "search_docs").qualified_name(),
            "mcp_demo-srv_search_docs"
        );
        let exact = "x".repeat(58);
        assert_eq!(
            descriptor("s", &exact).qualified_name(),
            format!("mcp_s_{exact}")
        );

        let long_server = "s".repeat(128);
        let other_long_server = format!("x{long_server}");
        let mut names = std::collections::HashSet::new();
        for (server, tool) in [
            ("", ""),
            ("", "e_a"),
            ("a_b", "c"),
            ("a", "b_c"),
            ("host", "a/b"),
            ("host", "a.b"),
            ("host", "a_b"),
            ("s_v", "a/b"),
            ("s_v", "a-2fb"),
            ("名", "查"),
            ("表", "查"),
            (long_server.as_str(), "memory_remember"),
            (other_long_server.as_str(), "memory_remember"),
        ] {
            let desc = descriptor(server, tool);
            let name = desc.qualified_name();
            assert_eq!(name, desc.qualified_name());
            assert!((1..=64).contains(&name.len()));
            assert!(name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')));
            if tool == "memory_remember" {
                assert!(name.ends_with("_memory_remember"));
            }
            assert!(names.insert(name), "aliased pair: {server:?}, {tool:?}");
        }
    }

    #[tokio::test]
    async fn mounts_mcp_tools_as_deferred_and_invokes_cleanly() {
        let dir = tempfile::tempdir().unwrap();
        let session = session(dir.path());
        let descriptors = vec![
            descriptor("demo-srv", "ping"),
            descriptor("demo_srv", "get"),
            descriptor("demo", "srv_get"),
            descriptor("demo.srv", "get"),
            descriptor("demo/srv", "get"),
            descriptor(&"名".repeat(64), "find/entry"),
        ];
        mount(&session, ScopeId::new(), descriptors.clone())
            .await
            .unwrap();
        assert!(session.tools().get("mcp_demo-srv_ping").is_some());
        let ctx = ToolCtx {
            session_id: session.session_id().to_string(),
            session_dir: session.session_dir().to_path_buf(),
            turn_id: "t1".into(),
            call_id: "c1".into(),
            config: Arc::new(session.config().clone()),
            ports: session.ports().clone(),
            cancel: CancellationToken::new(),
        };
        for desc in descriptors {
            let tool = session.tools().get(&desc.qualified_name()).unwrap();
            assert_eq!(tool.exposure(), ToolExposure::Deferred);
            let input = json!({ "value": 42 });
            let out = tool
                .execute(input.clone(), &ctx, noop_update_sink())
                .await
                .unwrap();
            assert_eq!(
                out.structured_result,
                Some(json!([desc.server_name, desc.tool_name, input]))
            );
        }
    }

    #[tokio::test]
    async fn mcp_handoff_survives_rollback_and_preset_hot_swaps() {
        let dir = tempfile::tempdir().unwrap();
        let mut session = session(dir.path());
        let shared = descriptor(&"demo.srv/".repeat(12), "search.docs");
        let filtered = descriptor("demo", "memory_forget");
        let name = shared.qualified_name();
        let presets = crate::preset::HarnessRegistry::with_standard_options(
            crate::presets::StandardPresetOptions {
                mcp_invoker: Some(Arc::new(MockMcp(vec![shared.clone(), filtered.clone()]))),
                ..Default::default()
            },
        );
        presets
            .apply_to_session(&mut session, "standard")
            .await
            .unwrap();
        let mut active = session.tools().get(&name).unwrap();

        let rollback = ScopeId::new();
        mount(&session, rollback, vec![shared]).await.unwrap();
        assert!(Arc::ptr_eq(&active, &session.tools().get(&name).unwrap()));
        session
            .extensions()
            .unmount_scope(rollback, session.tools())
            .await;
        assert!(Arc::ptr_eq(&active, &session.tools().get(&name).unwrap()));

        for preset in ["autopilot", "research"] {
            presets
                .apply_to_session(&mut session, preset)
                .await
                .unwrap();
            let next = session.tools().get(&name).unwrap();
            assert!(!Arc::ptr_eq(&active, &next));
            active = next;
            // Research installs its own filtered invoker, not the old catalog.
            assert_eq!(
                session.tools().get(&filtered.qualified_name()).is_some(),
                preset != "research"
            );
        }
    }

    #[tokio::test]
    async fn failed_mcp_mount_preserves_existing_tool_without_partial_registration() {
        let dir = tempfile::tempdir().unwrap();
        let session = session(dir.path());
        let scope = ScopeId::new();
        let first = descriptor("demo", "first");
        mount(&session, scope, vec![first.clone()]).await.unwrap();
        let original = session.tools().get(&first.qualified_name()).unwrap();

        let new = descriptor("demo", "new");
        for duplicate in [first, new.clone()] {
            let name = duplicate.qualified_name();
            let err = mount(&session, scope, vec![new.clone(), duplicate])
                .await
                .unwrap_err();
            assert!(err.contains(&name), "{err}");
            assert!(session.tools().get(&new.qualified_name()).is_none());
            assert!(Arc::ptr_eq(
                &original,
                &session.tools().get(original.name()).unwrap()
            ));
        }
    }
}
