//! Canonical `research` Harness Preset — single-model DeepSearch + WideSearch read-only engine.
//!
//! Zero extra model dependencies: runs end-to-end on the single active conversation model backed
//! by deterministic engineering primitives:
//! 1. Zero-key `WebSearch` (web + GitHub + arXiv + optional external Tavily/Exa/SearXNG) and
//!    Readability-extracting `WebFetch` (with filtered figures, PDF auto-routing, and Wisp hints).
//! 2. Pure-code `ReadPdf` (page-preserving text, outline mode, OCR/scanned diagnostics, optional
//!    page rasterization) and `InspectImage` (junk filter + direct multimodal attachment).
//! 3. DeepSearch (`ResearchNotebook`: IterResearch rolling draft folding, mandatory counter-evidence
//!    checks, and iteration budget convergence).
//! 4. WideSearch (parallel `ResearchSpecialist` read-only scouts digesting raw pages into compact
//!    Evidence Cards, synthesized into comparison matrices and grounded `.flint/reports/*.md` reports).

use std::sync::Arc;

use async_trait::async_trait;
use serde_json::Value;

use flint_kernel::{KernelExtension, KernelSession, KernelTool};

use crate::extensions::research_child::{is_managed_browser_server, valid_browser_read_input};
use crate::extensions::{
    McpExtension, Memory2Extension, ProgressReminderExtension, ReadOnlyGuardExtension,
    SkillsExtension, SubagentExtension, SuperAgentExtension,
};
use crate::preset::{HarnessPreset, HarnessPresetInfo};
use crate::presets::StandardPresetOptions;
use crate::tools::{
    AskUserQuestionTool, EagerWebFetchTool, FileStatsTool, GlobTool, GrepTool, InspectImageTool,
    LsTool, ReadPdfTool, ReadTool, ResearchNotebookTool, TodoListState, TodoWriteTool,
    WebFetchTool, WebSearchTool,
};

pub const RESEARCH_SYSTEM_PROMPT: &str = "\
You are Flint running in `research` (Single-Model DeepSearch + WideSearch) mode on flint-kernel.
You are strictly read-only against project source files: NEVER modify code or run mutating commands. You may persist structured research state and grounded reports solely via `ResearchNotebook` (`.flint/reports/`).

Core Engineering Workflow (Zero Extra Models):
1. **Search & Clean Reading**:
   - Start with `WebSearch` (free zero-key `web`, `github`, `arxiv`, or `all`; merges optional external backend automatically) and local `Glob`/`Grep`/`Read` in parallel.
   - Use `WebFetch` for clean Readability extraction (headings, resolved links, filtered figures). If `WebFetch` flags `needs_browser: true`, try the permitted `workflow_read_url` (discover its qualified name with `GetToolSpec`) at most once for that public URL. If it is unavailable, denied, blocked, or requires sign-in, switch to another source or record the gap. Do not use browser actions or re-fetch a blocked URL.
2. **Pure-Code PDF & Visual Inspection**:
   - Use `ReadPdf` for local or remote PDFs: start in outline/preview mode on long PDFs, then read targeted `pages` preserving exact page numbers. When `pagesNeedingOcr` flags scanned pages or dense charts, call `ReadPdf` with `render_pages: true` to view them directly.
   - Use `InspectImage` selectively on high-signal charts/diagrams surfaced by `WebFetch`'s filtered `figures` list or local workspace paths.
3. **DeepSearch (Longitudinal Primary-Source Drilling)**:
   - Follow citations to primary sources (papers, official specs, source repos).
   - After each search wave, call `ResearchNotebook(action=\"add_evidence\")` and `ResearchNotebook(action=\"fold_draft\")` to fold verified findings into a rolling synthesis draft so raw pages never suffocate context.
   - Run at least one explicit **counter-evidence / criticism / limitation** search before concluding, and respect the iteration budget (`shouldConverge`). When it is time to converge, stop starting retrieval waves and synthesize; disclose unfinished checks.
4. **WideSearch (Parallel Breadth & Structured Comparison)**:
   - Before scouting a comparison, call `ResearchNotebook(action=\"set_entities\")` with the exact ordered subjects. Give each scout the fixed labels, shared topics, and desired evidence in a self-contained brief.
   - Use a small parallel wave of `AgentSpawn(agent=\"ResearchSpecialist\", background=true)` calls, then collect all returned task IDs in one `AgentWait`. Let the scouts inherit your model. Treat timed-out, cancelled, or exhausted scouts as coverage gaps; do not repeatedly respawn them.
   - Scouts digest raw pages and return ONLY compact structured Evidence Cards; ingest only verified cards via `ResearchNotebook(action=\"add_evidence\")`, using one configured subject per card. Render `comparison_table` and mark cells without evidence as gaps rather than inventing findings.
5. **Grounded Delivery**:
   - Ground every claim in exact file:line, URL, or `[E#]` + PDF page number.
   - For substantial investigations, call `ResearchNotebook(action=\"export_report\")` to save the full cited Markdown report to `.flint/reports/` and present a concise executive summary with key trade-offs and links.";

// Research uses native read-only memory and only the public read operation of managed Slipwing.
struct ResearchMcp(Arc<dyn crate::extensions::McpToolInvoker>);

fn research_mcp_allowed(server: &str, tool: &str) -> bool {
    Memory2Extension::canonical_tool(tool).is_none()
        && (is_managed_browser_server(server) == (tool == "workflow_read_url"))
}

#[async_trait]
impl crate::extensions::McpToolInvoker for ResearchMcp {
    async fn list_tools(&self) -> Vec<crate::extensions::McpToolDescriptor> {
        let mut tools = self.0.list_tools().await;
        tools.retain(|t| research_mcp_allowed(&t.server_name, &t.tool_name));
        tools
    }

    async fn call_tool(&self, server: &str, tool: &str, args: Value) -> Result<Value, String> {
        if !research_mcp_allowed(server, tool) {
            return Err("This operation is unavailable in read-only Research mode".into());
        }
        if is_managed_browser_server(server) && !valid_browser_read_input(&args) {
            return Err(
                "workflow_read_url requires only an HTTP(S) domain URL, without credentials".into(),
            );
        }
        self.0.call_tool(server, tool, args).await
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
            description: "单模型满血调研模式：内置免 Key 全网/GitHub/arXiv 检索、网页提纯、PDF 按页与图文精读、DeepSearch 滚动底稿反方查证、WideSearch 并行证据卡汇总与报告落盘，源码严格只读。".to_string(),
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
            Arc::new(WebSearchTool::eager()),
            Arc::new(EagerWebFetchTool(WebFetchTool)),
            Arc::new(ReadPdfTool::eager()),
            Arc::new(InspectImageTool::eager()),
            Arc::new(ResearchNotebookTool::new()),
            Arc::new(TodoWriteTool::new(self.todo_state.clone())),
            Arc::new(AskUserQuestionTool),
        ]
    }

    fn build_extensions(&self, session: &KernelSession) -> Vec<Arc<dyn KernelExtension>> {
        let cfg = session.config();
        let workdir = cfg.workdir.clone();
        let memory_cfg = super::standard::memory2_config(cfg);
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
                )
                .with_readonly_only(true);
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
    use flint_kernel::{HostPorts, KernelConfig, ScopeId, ToolExposure};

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
                [
                    ("host", "memory_search"),
                    ("host", "memory_forget"),
                    ("host", "memory_remember"),
                    ("host", "docs"),
                    ("slipwing", "workflow_read_url"),
                    ("slipwing", "workflow_run"),
                    ("flint-slipwing", "workflow_connect"),
                ]
                .into_iter()
                .map(|(server, name)| crate::extensions::McpToolDescriptor {
                    server_name: server.into(),
                    tool_name: name.into(),
                    description: String::new(),
                    input_schema: serde_json::json!({}),
                })
                .collect()
            }
            async fn call_tool(&self, _: &str, _: &str, _: Value) -> Result<Value, String> {
                Ok(Value::Null)
            }
        }
        use crate::extensions::McpToolInvoker;
        let guarded = ResearchMcp(Arc::new(Tools));
        assert!(!research_mcp_allowed("unrelated", "workflow_read_url"));
        assert!(guarded
            .call_tool("slipwing", "workflow_run", Value::Null)
            .await
            .is_err());
        assert!(guarded
            .call_tool(
                "slipwing",
                "workflow_read_url",
                serde_json::json!({"url":"http://localhost"})
            )
            .await
            .is_err());
        assert!(guarded
            .call_tool(
                "slipwing",
                "workflow_read_url",
                serde_json::json!({"url":"https://example.org/paper"})
            )
            .await
            .is_ok());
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
        assert!(session
            .tools()
            .get("mcp_slipwing_workflow_read_url")
            .is_some());
        assert!(session.tools().get("mcp_slipwing_workflow_run").is_none());
        assert!(session
            .tools()
            .get("mcp_flint-slipwing_workflow_connect")
            .is_none());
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

    #[tokio::test]
    async fn research_preset_exposes_single_model_deepsearch_widesearch_tools_eagerly() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = KernelConfig {
            workdir: dir.path().to_owned(),
            ..Default::default()
        };
        let ports = HostPorts::local_default(dir.path());
        let sdir = dir.path().join("session");
        let session = KernelSession::open(&sdir, "research", "", cfg, ports).unwrap();
        let preset = ResearchPreset::new();
        let tools = preset.build_tools(&session);
        let by_name = |name: &str| tools.iter().find(|t| t.name() == name);
        for required in [
            "WebSearch",
            "WebFetch",
            "ReadPdf",
            "InspectImage",
            "ResearchNotebook",
            "Read",
            "Grep",
            "Glob",
        ] {
            let tool = by_name(required).unwrap_or_else(|| panic!("missing tool {required}"));
            assert_eq!(
                tool.exposure(),
                ToolExposure::Eager,
                "{required} must be eager in ResearchPreset"
            );
        }
        assert!(by_name("Write").is_none());
        assert!(by_name("Edit").is_none());
        assert!(by_name("ExecCommand").is_none());
    }
}
