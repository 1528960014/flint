//! `ReadOnlyGuardExtension` — defense-in-depth tool gate blocking mutating tools in read-only presets.

use async_trait::async_trait;
use serde_json::Value;

use flint_kernel::{KernelExtension, ToolCallDecision};

const BLOCKED_MUTATING_TOOLS: &[&str] = &[
    "Write",
    "Edit",
    "Delete",
    "ExecCommand",
    "bash",
    "RunCode",
    "InitSpark",
    "FinalizeSpark",
    "SaveCustomPreset",
];

pub struct ReadOnlyGuardExtension {
    preset_label: String,
    extra_blocked: Vec<String>,
}

impl ReadOnlyGuardExtension {
    pub fn new(preset_label: impl Into<String>) -> Self {
        Self {
            preset_label: preset_label.into(),
            extra_blocked: Vec::new(),
        }
    }

    pub fn with_extra_blocked(mut self, tools: Vec<String>) -> Self {
        self.extra_blocked = tools;
        self
    }
}

#[async_trait]
impl KernelExtension for ReadOnlyGuardExtension {
    fn id(&self) -> &str {
        "flint.readonly_guard"
    }

    async fn before_tool_call(
        &self,
        tool_name: &str,
        _call_id: &str,
        _args: &Value,
    ) -> ToolCallDecision {
        let is_blocked = BLOCKED_MUTATING_TOOLS
            .iter()
            .any(|b| b.eq_ignore_ascii_case(tool_name))
            || self
                .extra_blocked
                .iter()
                .any(|b| b.eq_ignore_ascii_case(tool_name));
        if is_blocked {
            return ToolCallDecision::Deny(format!(
                "tool `{tool_name}` is disabled in read-only preset `{}`",
                self.preset_label
            ));
        }
        ToolCallDecision::Allow
    }
}
