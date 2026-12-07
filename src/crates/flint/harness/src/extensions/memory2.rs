//! In-process `Memory2Extension` bridging `flint-memory2` directly into `flint-kernel`.
//!
//! - Registers `memory_search`, `memory_remember`, and `memory_forget` as `ToolExposure::Deferred`
//!   so persistent memory never bloats top-level prompt-cache tool schemas.
//! - On turn 1 (`before_turn`), recalls relevant durable facts via `build_memory2_prompt_context`
//!   and prepends them to the first user message (keeping the system prompt byte-immutable).

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use async_trait::async_trait;
use flint_kernel::{
    BeforeTurnInput, ExtensionMountCtx, KernelExtension, KernelTool, ToolCtx, ToolError,
    ToolExposure, ToolOutput, ToolUpdateSink,
};
use flint_memory2::{
    build_memory2_prompt_context, handle_tool_call, open_for_view, tool_specs, MemoryToolSpec,
};
use serde_json::Value;

#[derive(Debug, Clone, Default)]
pub struct Memory2ExtensionConfig {
    pub workspace_root: Option<PathBuf>,
    pub assistant_id: Option<String>,
    pub is_assistant_workspace: bool,
    pub prompt_budget_chars: usize,
}

impl Memory2ExtensionConfig {
    pub fn for_workspace(workspace_root: PathBuf) -> Self {
        Self {
            workspace_root: Some(workspace_root),
            assistant_id: None,
            is_assistant_workspace: false,
            prompt_budget_chars: 3200,
        }
    }
}

struct Memory2KernelTool {
    spec: MemoryToolSpec,
    cfg: Memory2ExtensionConfig,
}

#[async_trait]
impl KernelTool for Memory2KernelTool {
    fn name(&self) -> &str {
        self.spec.name
    }

    fn description(&self) -> String {
        self.spec.description.to_string()
    }

    fn input_schema(&self) -> Value {
        self.spec.input_schema.clone()
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Deferred
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        self.spec.name == flint_memory2::TOOL_MEMORY_SEARCH
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let engine = open_for_view(
            self.cfg.workspace_root.as_deref(),
            self.cfg.assistant_id.as_deref(),
            Some(&ctx.session_id),
        )
        .map_err(|e| ToolError::Execution(format!("memory2 open failed: {e}")))?;

        let result = handle_tool_call(&engine, self.spec.name, &input)
            .await
            .map_err(|e| ToolError::Execution(format!("memory2 {} failed: {e}", self.spec.name)))?;

        Ok(ToolOutput {
            content_for_llm: serde_json::to_string_pretty(&result).unwrap_or_default(),
            structured_result: Some(result),
            ..Default::default()
        })
    }
}

pub struct Memory2Extension {
    cfg: Memory2ExtensionConfig,
    injected_first_turn: AtomicBool,
}

impl Memory2Extension {
    pub fn new(cfg: Memory2ExtensionConfig) -> Self {
        Self {
            cfg,
            injected_first_turn: AtomicBool::new(false),
        }
    }
}

#[async_trait]
impl KernelExtension for Memory2Extension {
    fn id(&self) -> &str {
        "flint-memory2"
    }

    async fn on_mount(&self, ctx: &ExtensionMountCtx<'_>) -> Result<(), String> {
        for spec in tool_specs() {
            ctx.register_tool(Arc::new(Memory2KernelTool {
                spec,
                cfg: self.cfg.clone(),
            }));
        }
        Ok(())
    }

    async fn before_turn(&self, input: &mut BeforeTurnInput) {
        if self.injected_first_turn.swap(true, Ordering::SeqCst) {
            return;
        }
        let budget = self.cfg.prompt_budget_chars.max(800);
        if let Ok(Some(ctx_block)) = build_memory2_prompt_context(
            self.cfg.workspace_root.as_deref(),
            self.cfg.is_assistant_workspace,
            self.cfg.assistant_id.as_deref(),
            Some(&input.session_id),
            Some(&input.user_text),
            budget,
            false,
        )
        .await
        {
            if !ctx_block.trim().is_empty() {
                input.prepended_notes.push(ctx_block);
            }
        }
    }
}
