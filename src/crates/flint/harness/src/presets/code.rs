//! Canonical `code` (PTC / Programmatic Tool Calling) Harness Preset.
//!
//! Keeps top-level wire tool definitions ultra-lean (`RunCode`, `Read`, `TodoWrite`,
//! `AskUserQuestion`) while mounting the complete engineering & native Flint toolset as Deferred
//! tools that `RunCode` scripts can orchestrate in TypeScript via `await tools.<Name>(args)`
//! inside the embedded `oxc` + `rquickjs` sandbox (Decision A1).

use std::sync::Arc;

use async_trait::async_trait;
use serde_json::Value;

use flint_kernel::{
    KernelExtension, KernelSession, KernelTool, PermissionIntent, ToolCtx, ToolError, ToolExposure,
    ToolOutput, ToolUpdateSink,
};

use crate::preset::{HarnessPreset, HarnessPresetInfo};
use crate::presets::{StandardPreset, StandardPresetOptions};
use crate::tools::{
    AskUserQuestionTool, DeleteTool, EditTool, ExecCommandTool, FileStatsTool, GlobTool, GrepTool,
    LsTool, ReadTool, RunCodeTool, TodoListState, TodoWriteTool, WebFetchTool, WriteTool,
};

pub const CODE_PTC_SYSTEM_PROMPT: &str = "\
You are Flint running in `code` (Programmatic Tool Calling) mode on flint-kernel.
Your primary tool is `RunCode`, an embedded TypeScript/JavaScript sandbox (powered by oxc + QuickJS) with access to every workspace tool via `await tools.<ToolName>(args)` (e.g., `tools.Read`, `tools.Grep`, `tools.Glob`, `tools.Ls`, `tools.Edit`, `tools.Write`, `tools.ExecCommand`, or `tools.list()`).
- Batch multi-file reads, searches, filtering, log analysis, and coordinated edits inside `RunCode` scripts so raw intermediate outputs stay in sandbox memory instead of bloating context.
- Every `tools.*` call inside `RunCode` returns `{ ok: true, text: string, data: any }` (or throws on failure) and automatically enforces workspace permissions and turn checkpoints.
- Use `Read` directly for quick single-file checks, `TodoWrite` for multi-step tracking, and `AskUserQuestion` only when blocked on an ambiguous user decision.
Verify your changes before reporting completion, and keep final replies concise and factual.";

/// Thin adapter that exposes an existing `KernelTool` as `ToolExposure::Deferred` so `CodePreset`
/// keeps its top-level wire tool schema minimal while letting `RunCode` call every tool directly.
struct DeferredToolWrapper(Arc<dyn KernelTool>);

#[async_trait]
impl KernelTool for DeferredToolWrapper {
    fn name(&self) -> &str {
        self.0.name()
    }

    fn description(&self) -> String {
        self.0.description()
    }

    fn short_description(&self) -> String {
        self.0.short_description()
    }

    fn input_schema(&self) -> Value {
        self.0.input_schema()
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Deferred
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
pub struct CodePreset {
    todo_state: TodoListState,
    options: StandardPresetOptions,
}

impl CodePreset {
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
impl HarnessPreset for CodePreset {
    fn info(&self) -> HarnessPresetInfo {
        HarnessPresetInfo {
            id: "code".to_string(),
            name: "Code (PTC)".to_string(),
            description: "Programmatic Tool Calling mode with embedded oxc + QuickJS TypeScript sandbox (`RunCode`) for low-context batch analysis and orchestrated edits.".to_string(),
            readonly: false,
            editable_transcript_projection: false,
        }
    }

    fn base_system_prompt(&self, _session: &KernelSession) -> String {
        CODE_PTC_SYSTEM_PROMPT.to_string()
    }

    fn build_tools(&self, session: &KernelSession) -> Vec<Arc<dyn KernelTool>> {
        vec![
            // Eager core PTC surface
            Arc::new(RunCodeTool::new(
                session.tools().clone(),
                session.extensions().clone(),
            )),
            Arc::new(ReadTool),
            Arc::new(TodoWriteTool::new(self.todo_state.clone())),
            Arc::new(AskUserQuestionTool),
            // Full engineering toolset exposed as Deferred (callable directly via `tools.*` in RunCode)
            Arc::new(DeferredToolWrapper(Arc::new(EditTool))),
            Arc::new(DeferredToolWrapper(Arc::new(WriteTool))),
            Arc::new(DeferredToolWrapper(Arc::new(DeleteTool))),
            Arc::new(DeferredToolWrapper(Arc::new(LsTool))),
            Arc::new(DeferredToolWrapper(Arc::new(FileStatsTool))),
            Arc::new(DeferredToolWrapper(Arc::new(GlobTool))),
            Arc::new(DeferredToolWrapper(Arc::new(GrepTool))),
            Arc::new(DeferredToolWrapper(Arc::new(ExecCommandTool))),
            Arc::new(WebFetchTool),
        ]
    }

    fn build_extensions(&self, session: &KernelSession) -> Vec<Arc<dyn KernelExtension>> {
        StandardPreset::with_options(self.options.clone()).build_extensions(session)
    }
}
