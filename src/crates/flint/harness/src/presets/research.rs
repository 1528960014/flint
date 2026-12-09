//! Canonical `research` Harness Preset — strictly read-only codebase & web synthesis mode.
//!
//! Mounts only read-only workspace/web tools (`Read`, `Ls`, `FileStats`, `Glob`, `Grep`,
//! eager `WebFetch`, `TodoWrite`, `AskUserQuestion`) plus `ReadOnlyGuardExtension` as
//! defense-in-depth so no workspace mutation or arbitrary shell execution can happen.

use std::sync::Arc;

use async_trait::async_trait;
use serde_json::Value;

use flint_kernel::{
    KernelExtension, KernelSession, KernelTool, PermissionIntent, ToolCtx, ToolError, ToolExposure,
    ToolOutput, ToolUpdateSink,
};

use crate::extensions::{
    McpExtension, Memory2Extension, Memory2ExtensionConfig, ProgressReminderExtension,
    ReadOnlyGuardExtension, SkillsExtension, SubagentExtension, SuperAgentExtension,
};
use crate::preset::{HarnessPreset, HarnessPresetInfo};
use crate::presets::StandardPresetOptions;
use crate::tools::{
    AskUserQuestionTool, FileStatsTool, GlobTool, GrepTool, LsTool, ReadTool, TodoListState,
    TodoWriteTool, WebFetchTool,
};

pub const RESEARCH_SYSTEM_PROMPT: &str = "\
You are Flint running in `research` (Read-Only Deep Analysis) mode on flint-kernel.
You are strictly read-only: you may inspect files, search codebases, fetch public web pages, consult Memory 2.0, and dispatch read-only subagents, but you must NEVER modify workspace files or run mutating commands.
- Use `Glob`, `Grep`, `Ls`, `FileStats`, and `Read` in parallel to gather authoritative evidence quickly.
- Use `WebFetch` to retrieve external specifications or documentation when needed.
- Ground every claim in exact file paths, line numbers, symbols, or cited URLs.
Present structured, concise findings and clear recommendations.";

// The native read-only view is the sole source of memory tools in research.
struct ResearchMcp(Arc<dyn crate::extensions::McpToolInvoker>);

#[async_trait]
impl crate::extensions::McpToolInvoker for ResearchMcp {
    async fn list_tools(&self) -> Vec<crate::extensions::McpToolDescriptor> {
        let mut tools = self.0.list_tools().await;
        tools.retain(|t| Memory2Extension::canonical_tool(&t.tool_name).is_none());
        tools
    }

    async fn call_tool(&self, server: &str, tool: &str, args: Value) -> Result<Value, String> {
        if Memory2Extension::canonical_tool(tool).is_some() {
            return Err("Use the native read-only memory view".into());
        }
        self.0.call_tool(server, tool, args).await
    }
}

/// Promotes `WebFetchTool` to `ToolExposure::Eager` inside `ResearchPreset`.
struct EagerWebFetchTool(WebFetchTool);

#[async_trait]
impl KernelTool for EagerWebFetchTool {
    fn name(&self) -> &str {
        self.0.name()
    }

    fn description(&self) -> String {
        self.0.description()
    }

    fn input_schema(&self) -> Value {
        self.0.input_schema()
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Eager
    }

    fn concurrency_safe(&self, input: &Value) -> bool {
        self.0.concurrency_safe(input)
    }

    fn permission_intents(&self, input: &Value, ctx: &ToolCtx) -> Vec<PermissionIntent> {
        self.0.permission_intents(input, ctx)
    }

    fn display_description(&self, input: &Value) -> String {
        self.0.display_description(input)
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        self.0.execute(input, ctx, on_update).await
    }
}

#[derive(Default)]
pub struct ResearchPreset {
    todo_state: TodoListState,
    options: StandardPresetOptions,
}

impl ResearchPreset {
    pub fn new() -> Self {
        Self::with_options(StandardPresetOptions::default())
    }

    pub fn with_options(options: StandardPresetOptions) -> Self {
        Self {
            todo_state: TodoListState::new(),
            options,
        }
    }
}

#[async_trait]
impl HarnessPreset for ResearchPreset {
    fn info(&self) -> HarnessPresetInfo {
        HarnessPresetInfo {
            id: "research".to_string(),
            name: "Research".to_string(),
            description: "Strictly read-only deep codebase exploration and web research mode with defense-in-depth mutation guard.".to_string(),
            readonly: true,
            editable_transcript_projection: false,
        }
    }

    fn base_system_prompt(&self, _session: &KernelSession) -> String {
        RESEARCH_SYSTEM_PROMPT.to_string()
    }

    fn build_tools(&self, _session: &KernelSession) -> Vec<Arc<dyn KernelTool>> {
        vec![
            Arc::new(ReadTool),
            Arc::new(LsTool),
            Arc::new(FileStatsTool),
            Arc::new(GlobTool),
            Arc::new(GrepTool),
            Arc::new(EagerWebFetchTool(WebFetchTool)),
            Arc::new(TodoWriteTool::new(self.todo_state.clone())),
            Arc::new(AskUserQuestionTool),
        ]
    }

    fn build_extensions(&self, session: &KernelSession) -> Vec<Arc<dyn KernelExtension>> {
        let cfg = session.config();
        let workdir = cfg.workdir.clone();
        let mut memory_cfg = Memory2ExtensionConfig::for_workspace(workdir.clone());
        if let Some(aid) = cfg
            .metadata
            .get("assistant_id")
            .map(String::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            memory_cfg.assistant_id = Some(aid.to_string());
        }
        if cfg
            .metadata
            .get("is_assistant_workspace")
            .is_some_and(|v| v.eq_ignore_ascii_case("true"))
        {
            memory_cfg.is_assistant_workspace = true;
        }
        let inject_chief = self.options.inject_chief_context
            || cfg
                .metadata
                .get("inject_chief_context")
                .is_some_and(|v| v.eq_ignore_ascii_case("true"));

        let mut exts: Vec<Arc<dyn KernelExtension>> = vec![
            Arc::new(ReadOnlyGuardExtension::new("research")),
            Arc::new(ProgressReminderExtension),
            Arc::new(Memory2Extension::search_only(memory_cfg)),
            Arc::new(SuperAgentExtension::new(inject_chief)),
            Arc::new(SkillsExtension::for_workspace(&workdir)),
            {
                let mut subagent_ext = SubagentExtension::new(
                    workdir,
                    self.options.model_catalog.clone(),
                    if self.options.max_subagent_concurrency == 0 {
                        4
                    } else {
                        self.options.max_subagent_concurrency
                    },
                );
                if let Some(factory) = &self.options.subagent_child_event_sink_factory {
                    subagent_ext = subagent_ext.with_child_event_sink_factory(Arc::clone(factory));
                }
                if let Some(callback) = &self.options.subagent_on_session_linked {
                    subagent_ext = subagent_ext.with_on_session_linked(Arc::clone(callback));
                }
                Arc::new(subagent_ext)
            },
        ];

        if let Some(invoker) = &self.options.mcp_invoker {
            exts.push(Arc::new(McpExtension::deferred_native(Arc::new(
                ResearchMcp(Arc::clone(invoker)),
            ))));
        }

        exts
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flint_kernel::{HostPorts, KernelConfig, ScopeId};

    #[tokio::test]
    async fn mounted_research_preset_registers_search_but_not_memory_mutations() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = KernelConfig {
            workdir: dir.path().to_owned(),
            ..Default::default()
        };
        let ports = HostPorts::local_default(dir.path());
        let sdir = dir.path().join("session");
        let session = KernelSession::open(&sdir, "research", "", cfg, ports).unwrap();
        let scope = ScopeId::new();
        struct Tools;
        #[async_trait]
        impl crate::extensions::McpToolInvoker for Tools {
            async fn list_tools(&self) -> Vec<crate::extensions::McpToolDescriptor> {
                ["memory_search", "memory_forget", "memory_remember", "docs"]
                    .into_iter()
                    .map(|name| crate::extensions::McpToolDescriptor {
                        server_name: "host".into(),
                        tool_name: name.into(),
                        description: String::new(),
                        input_schema: serde_json::json!({}),
                    })
                    .collect()
            }
            async fn call_tool(&self, _: &str, _: &str, _: Value) -> Result<Value, String> {
                unreachable!()
            }
        }
        let preset = ResearchPreset::with_options(StandardPresetOptions {
            mcp_invoker: Some(Arc::new(Tools)),
            ..Default::default()
        });
        for ext in preset.build_extensions(&session) {
            session
                .extensions()
                .mount(
                    scope,
                    ext,
                    session.tools(),
                    session.session_id(),
                    &sdir,
                    session.config(),
                    session.ports(),
                )
                .await
                .unwrap();
        }
        assert!(session.tools().get("mcp_host_docs").is_some());
        assert!(session.tools().get("mcp_host_memory_forget").is_none());
        assert!(session.tools().get("mcp_host_memory_remember").is_none());
        assert!(session
            .tools()
            .get(flint_memory2::TOOL_MEMORY_SEARCH)
            .is_some());
        assert!(session
            .tools()
            .get(flint_memory2::TOOL_MEMORY_REMEMBER)
            .is_none());
        assert!(session
            .tools()
            .get(flint_memory2::TOOL_MEMORY_FORGET)
            .is_none());
    }
}
