//! Canonical `standard` Harness Preset — Flint's full-featured engineering & assistant mode.
//!
//! Combines:
//! - Cache-stable concise system prompt (never mutated mid-session)
//! - Eager core engineering toolset (`Read`, `Edit`, `Write`, `Delete`, `Ls`, `FileStats`,
//!   `Glob`, `Grep`, `ExecCommand`, `AskUserQuestion`, `TodoWrite`)
//! - Deferred secondary & native Flint capabilities (`WebFetch`, `Memory2` search/remember/forget,
//!   `Spark` list/init/finalize, `SuperAgentOverview`, `LoadSkill`, `AgentSpawn`/`AgentList`/`AgentWait`,
//!   and optional deferred MCP tools)
//! - `ProgressReminderExtension` & `ShellHooksExtension`

use std::sync::Arc;

use async_trait::async_trait;

use flint_kernel::{KernelExtension, KernelSession, KernelTool, ModelCatalogPort};
use flint_spark_runtime::SparkManager;

use crate::extensions::{
    ChildEventSinkFactory, McpExtension, McpToolInvoker, Memory2Extension, Memory2ExtensionConfig,
    ProgressReminderExtension, ShellHooksExtension, SkillsExtension, SparkExtension,
    SubagentExtension, SubagentLinkCallback, SubagentModelOverrideResolver, SuperAgentExtension,
};
use crate::preset::{HarnessPreset, HarnessPresetInfo};
use crate::tools::{
    AskUserQuestionTool, DeleteTool, EditTool, ExecCommandTool, FileStatsTool, GlobTool, GrepTool,
    InspectImageTool, LsTool, ReadPdfTool, ReadTool, TodoListState, TodoWriteTool, WebFetchTool,
    WebSearchTool, WriteTool,
};

pub const STANDARD_SYSTEM_PROMPT: &str = "\
You are Flint, a precise and resourceful software engineering and personal assistant running on flint-kernel.
Use the workspace tools directly to inspect, search, edit, and verify code or files rather than guessing.
- Prefer `Read`, `Grep`, `Glob`, and `Ls` for read-only inspection (they run concurrently).
- Prefer `Edit` for targeted modifications and `Write` only when creating or replacing an entire file.
- Use `ExecCommand` for builds, tests, git operations, and system tasks; keep descriptions clear and concise.
- Use `TodoWrite` to track multi-step tasks and `AskUserQuestion` only when genuinely blocked on an ambiguous user preference.
- Specialized capabilities (Memory 2.0, Spark, Subagents, Super-Agent, Skills, WebSearch, WebFetch, ReadPdf, InspectImage, MCP) are registered as deferred tools: inspect them with `GetToolSpec` and invoke via `CallDeferredTool`.
- Use subagents (`AgentSpawn` / `AgentWait` / `AgentInterrupt`) selectively to isolate noisy context (wide codebase scouting, parallel web/PDF digestion, independent verification) — handle small direct edits yourself without spawning overhead.
- If this session switched from `Plan` or `Review`, honor any saved plan under `.flint/plans/` or review findings under `.flint/reviews/` verbatim.
Verify your changes before reporting completion, and keep final replies concise and factual.";

/// Both the standard and read-only research view must use the host-selected
/// assistant workspace, even when the session cwd is an unrelated project.
pub(super) fn memory2_config(cfg: &flint_kernel::KernelConfig) -> Memory2ExtensionConfig {
    let value = |key: &str| {
        cfg.metadata
            .get(key)
            .map(|v| v.trim())
            .filter(|v| !v.is_empty())
    };
    let mut config = Memory2ExtensionConfig::for_workspace(cfg.workdir.clone());
    config.assistant_id = value("assistant_id").map(str::to_owned);
    config.assistant_root = value("assistant_root").map(std::path::PathBuf::from);
    config.is_assistant_workspace =
        value("is_assistant_workspace").is_some_and(|v| v.eq_ignore_ascii_case("true"));
    config
}

#[derive(Clone, Default)]
pub struct StandardPresetOptions {
    pub model_catalog: Option<Arc<dyn ModelCatalogPort>>,
    pub spark_manager: Option<Arc<SparkManager>>,
    pub mcp_invoker: Option<Arc<dyn McpToolInvoker>>,
    pub inject_chief_context: bool,
    pub max_subagent_concurrency: usize,
    pub subagent_child_event_sink_factory: Option<ChildEventSinkFactory>,
    pub subagent_on_session_linked: Option<SubagentLinkCallback>,
    pub subagent_model_override: Option<SubagentModelOverrideResolver>,
}

#[derive(Default)]
pub struct StandardPreset {
    todo_state: TodoListState,
    options: StandardPresetOptions,
}

impl StandardPreset {
    pub fn new() -> Self {
        Self {
            todo_state: TodoListState::new(),
            options: StandardPresetOptions::default(),
        }
    }

    pub fn with_options(options: StandardPresetOptions) -> Self {
        Self {
            todo_state: TodoListState::new(),
            options,
        }
    }

    pub fn with_todo_state(todo_state: TodoListState) -> Self {
        Self {
            todo_state,
            options: StandardPresetOptions::default(),
        }
    }

    pub fn todo_state(&self) -> TodoListState {
        self.todo_state.clone()
    }
}

#[async_trait]
impl HarnessPreset for StandardPreset {
    fn info(&self) -> HarnessPresetInfo {
        HarnessPresetInfo {
            id: "standard".to_string(),
            name: "Standard".to_string(),
            description: "全能通用模式：默认推荐，自带文件读写、检索、终端命令、任务清单、子代理、长期记忆、星火与 MCP 工具，适合日常开发与各类任务。".to_string(),
            readonly: false,
            editable_transcript_projection: false,
        }
    }

    fn base_system_prompt(&self, _session: &KernelSession) -> String {
        STANDARD_SYSTEM_PROMPT.to_string()
    }

    fn build_tools(&self, _session: &KernelSession) -> Vec<Arc<dyn KernelTool>> {
        vec![
            Arc::new(ReadTool),
            Arc::new(EditTool),
            Arc::new(WriteTool),
            Arc::new(DeleteTool),
            Arc::new(LsTool),
            Arc::new(FileStatsTool),
            Arc::new(GlobTool),
            Arc::new(GrepTool),
            Arc::new(ExecCommandTool),
            Arc::new(AskUserQuestionTool),
            Arc::new(TodoWriteTool::new(self.todo_state.clone())),
            Arc::new(WebSearchTool::deferred()),
            Arc::new(WebFetchTool),
            Arc::new(ReadPdfTool::deferred()),
            Arc::new(InspectImageTool::deferred()),
        ]
    }

    fn build_extensions(&self, session: &KernelSession) -> Vec<Arc<dyn KernelExtension>> {
        let cfg = session.config();
        let workdir = cfg.workdir.clone();
        let memory_cfg = memory2_config(cfg);
        let inject_chief = self.options.inject_chief_context
            || cfg
                .metadata
                .get("inject_chief_context")
                .is_some_and(|v| v.eq_ignore_ascii_case("true"));

        let mut exts: Vec<Arc<dyn KernelExtension>> = vec![
            Arc::new(ProgressReminderExtension),
            Arc::new(Memory2Extension::new(memory_cfg)),
            match &self.options.spark_manager {
                Some(mgr) => Arc::new(SparkExtension::with_manager(Arc::clone(mgr))),
                None => Arc::new(SparkExtension::global()),
            },
            Arc::new(SuperAgentExtension::new(inject_chief)),
            Arc::new(SkillsExtension::for_workspace(&workdir)),
            {
                let mut subagent_ext = SubagentExtension::new(
                    workdir.clone(),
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
                if let Some(resolver) = &self.options.subagent_model_override {
                    subagent_ext = subagent_ext.with_model_override_resolver(Arc::clone(resolver));
                }
                Arc::new(subagent_ext)
            },
        ];

        if let Some(invoker) = &self.options.mcp_invoker {
            exts.push(Arc::new(McpExtension::deferred_native(Arc::clone(invoker))));
        }

        let hooks = &session.config().hooks;
        if !hooks.on_session_start.is_empty()
            || !hooks.pre_bash.is_empty()
            || !hooks.post_bash.is_empty()
            || !hooks.post_turn.is_empty()
        {
            exts.push(Arc::new(ShellHooksExtension::new(hooks.clone(), workdir)));
        }
        exts
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::preset::HarnessRegistry;
    use flint_kernel::{
        noop_update_sink, HostPorts, KernelConfig, ToolCtx, CALL_DEFERRED_TOOL_NAME,
        GET_TOOL_SPEC_NAME,
    };
    use serde_json::json;
    use tokio_util::sync::CancellationToken;

    #[test]
    fn memory2_preset_metadata_keeps_real_assistant_root_separate_from_cwd() {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = KernelConfig::default();
        cfg.workdir = dir.path().join("project");
        let actual = dir.path().join("persona").join("workspace");
        cfg.metadata
            .insert("assistant_id".into(), "local_fixture".into());
        cfg.metadata
            .insert("assistant_root".into(), actual.to_str().unwrap().into());
        let memory = memory2_config(&cfg); // shared by standard (including code) and research
        assert_eq!(memory.workspace_root.as_ref(), Some(&cfg.workdir));
        assert_eq!(memory.assistant_id.as_deref(), Some("local_fixture"));
        assert_eq!(memory.assistant_root.as_deref(), Some(actual.as_path()));
        assert!(!memory.is_assistant_workspace);

        cfg.metadata.insert("assistant_root".into(), "  ".into());
        assert_eq!(memory2_config(&cfg).assistant_root, None);
    }

    #[tokio::test]
    async fn standard_preset_mounts_eager_deferred_and_native_flint_extensions() {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = KernelConfig::default();
        cfg.workdir = dir.path().to_path_buf();
        let ports = HostPorts::local_default(dir.path());
        let mut session =
            KernelSession::open(dir.path().join("sess"), "none", "", cfg.clone(), ports.clone())
                .unwrap();

        let reg = HarnessRegistry::with_builtins();
        reg.apply_to_session(&mut session, "standard").await.unwrap();
        assert_eq!(session.preset_id(), "standard");

        // Top-level wire specs include Eager tools + GetToolSpec/CallDeferredTool, NOT deferred tools.
        let wire_names: Vec<String> = session
            .tools()
            .wire_tool_specs()
            .into_iter()
            .filter_map(|v| v.get("name").and_then(|n| n.as_str()).map(ToString::to_string))
            .collect();
        assert!(wire_names.contains(&"Read".to_string()));
        assert!(wire_names.contains(&"Edit".to_string()));
        assert!(wire_names.contains(&GET_TOOL_SPEC_NAME.to_string()));
        assert!(wire_names.contains(&CALL_DEFERRED_TOOL_NAME.to_string()));
        assert!(!wire_names.contains(&"WebFetch".to_string()));
        assert!(!wire_names.contains(&"AgentSpawn".to_string()));
        assert!(!wire_names.contains(&"InitSpark".to_string()));

        // Deferred native Flint tools ARE registered and discoverable via GetToolSpec!
        assert!(session.tools().get("AgentSpawn").is_some());
        assert!(session.tools().get("AgentList").is_some());
        assert!(session.tools().get("AgentWait").is_some());
        assert!(session.tools().get("InitSpark").is_some());
        assert!(session.tools().get("FinalizeSpark").is_some());
        assert!(session.tools().get("memory_search").is_some());
        assert!(session.tools().get("SuperAgentOverview").is_some());

        let ctx = ToolCtx {
            session_id: session.session_id().to_string(),
            session_dir: session.session_dir().to_path_buf(),
            turn_id: "t1".into(),
            call_id: "c1".into(),
            config: Arc::new(cfg),
            ports,
            cancel: CancellationToken::new(),
        };

        // Write -> Read -> Edit -> Grep -> Glob -> TodoWrite -> Delete round-trip
        let write_tool = session.tools().get("Write").unwrap();
        write_tool
            .execute(
                json!({ "path": "hello.txt", "content": "alpha\nbeta\ngamma\n" }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();

        let edit_tool = session.tools().get("Edit").unwrap();
        let edit_out = edit_tool
            .execute(
                json!({ "path": "hello.txt", "old_string": "beta", "new_string": "BETA_2" }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        assert!(!edit_out.is_error);
        assert!(edit_out.content_for_llm.contains("+BETA_2"));

        let read_tool = session.tools().get("Read").unwrap();
        let read_out = read_tool
            .execute(
                json!({ "path": "hello.txt", "start_line": 2, "end_line": 2 }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        assert!(read_out.content_for_llm.contains("2: BETA_2"));

        let grep_tool = session.tools().get("Grep").unwrap();
        let grep_out = grep_tool
            .execute(json!({ "pattern": "BETA_2" }), &ctx, noop_update_sink())
            .await
            .unwrap();
        assert!(grep_out.content_for_llm.contains("hello.txt:2: BETA_2"));

        let glob_tool = session.tools().get("Glob").unwrap();
        let glob_out = glob_tool
            .execute(json!({ "pattern": "*.txt" }), &ctx, noop_update_sink())
            .await
            .unwrap();
        assert!(glob_out.content_for_llm.contains("hello.txt"));

        let todo_tool = session.tools().get("TodoWrite").unwrap();
        let todo_out = todo_tool
            .execute(
                json!({
                    "todos": [
                        { "id": "1", "content": "Ship Phase 2", "status": "in_progress" },
                        { "id": "2", "content": "Ship Phase 1", "status": "completed" }
                    ]
                }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        assert!(todo_out.content_for_llm.contains("1/2 completed"));

        let delete_tool = session.tools().get("Delete").unwrap();
        delete_tool
            .execute(json!({ "path": "hello.txt" }), &ctx, noop_update_sink())
            .await
            .unwrap();
        assert!(!dir.path().join("hello.txt").exists());
    }
}
