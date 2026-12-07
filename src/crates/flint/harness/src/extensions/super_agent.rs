//! In-process `SuperAgentExtension` connecting `flint-kernel` directly to `flint-super-agent`.
//!
//! - Registers `SuperAgentOverview` as a `ToolExposure::Deferred` tool reading live Chief config,
//!   L1 assistant capability profiles, and active missions from `SuperAgentStore`.
//! - When `inject_chief_context = true`, appends `build_live_chief_context_prompt()` on turn 1
//!   (`before_turn`) without touching the immutable system prompt.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use async_trait::async_trait;
use flint_kernel::{
    BeforeTurnInput, ExtensionMountCtx, KernelExtension, KernelTool, ToolCtx, ToolError,
    ToolExposure, ToolOutput, ToolUpdateSink,
};
use flint_super_agent::{build_live_chief_context_prompt, SuperAgentStore};
use serde_json::{json, Value};

struct SuperAgentOverviewTool {
    store: Option<SuperAgentStore>,
}

#[async_trait]
impl KernelTool for SuperAgentOverviewTool {
    fn name(&self) -> &str {
        "SuperAgentOverview"
    }

    fn description(&self) -> String {
        "Inspect global Flint Super-Agent state: Chief configuration, L1 assistant capability profiles, and active missions.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "include_terminal": { "type": "boolean", "description": "Include completed/cancelled missions (default false)." }
            },
            "additionalProperties": false
        })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Deferred
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        true
    }

    async fn execute(
        &self,
        input: Value,
        _ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let include_terminal = input
            .get("include_terminal")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let store = match &self.store {
            Some(s) => s.clone(),
            None => SuperAgentStore::product()
                .map_err(|e| ToolError::Execution(format!("SuperAgentStore error: {e}")))?,
        };
        let chief = store
            .get_chief_config()
            .map_err(|e| ToolError::Execution(e.to_string()))?;
        let profiles = store
            .list_assistant_profiles()
            .map_err(|e| ToolError::Execution(e.to_string()))?;
        let missions = store
            .list_missions(include_terminal)
            .map_err(|e| ToolError::Execution(e.to_string()))?;

        let payload = json!({
            "chief": chief,
            "assistants": profiles,
            "missions": missions,
        });
        Ok(ToolOutput {
            content_for_llm: serde_json::to_string_pretty(&payload).unwrap_or_default(),
            structured_result: Some(payload),
            ..Default::default()
        })
    }
}

pub struct SuperAgentExtension {
    inject_chief_context: bool,
    store: Option<SuperAgentStore>,
    injected: AtomicBool,
}

impl SuperAgentExtension {
    pub fn new(inject_chief_context: bool) -> Self {
        Self {
            inject_chief_context,
            store: None,
            injected: AtomicBool::new(false),
        }
    }

    pub fn with_store(store: SuperAgentStore, inject_chief_context: bool) -> Self {
        Self {
            inject_chief_context,
            store: Some(store),
            injected: AtomicBool::new(false),
        }
    }
}

#[async_trait]
impl KernelExtension for SuperAgentExtension {
    fn id(&self) -> &str {
        "flint-super-agent"
    }

    async fn on_mount(&self, ctx: &ExtensionMountCtx<'_>) -> Result<(), String> {
        ctx.register_tool(Arc::new(SuperAgentOverviewTool {
            store: self.store.clone(),
        }));
        Ok(())
    }

    async fn before_turn(&self, input: &mut BeforeTurnInput) {
        if !self.inject_chief_context || self.injected.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Some(prompt) = build_live_chief_context_prompt() {
            input.prepended_notes.push(prompt);
        }
    }
}
