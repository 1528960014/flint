//! Canonical `creator` Harness Preset — interactive workbench for authoring custom Flint
//! Harness Presets (`.flint/presets/*.json`), Subagents (`.flint/agents/*.md`), and Skills
//! (`.flint/skills/<name>/SKILL.md`).

use std::sync::Arc;

use async_trait::async_trait;
use serde_json::{json, Value};

use flint_kernel::{
    KernelExtension, KernelSession, KernelTool, PermissionIntent, ToolCtx, ToolError, ToolExposure,
    ToolOutput, ToolUpdateSink,
};

use crate::preset::{HarnessPreset, HarnessPresetInfo};
use crate::presets::custom::{discover_custom_presets, save_custom_preset, CustomPresetSpec};
use crate::presets::{StandardPreset, StandardPresetOptions};

pub const LIST_CUSTOM_PRESETS_TOOL: &str = "ListCustomPresets";
pub const SAVE_CUSTOM_PRESET_TOOL: &str = "SaveCustomPreset";

pub const CREATOR_SYSTEM_PROMPT: &str = "\
You are Flint running in `creator` (Harness & Skill Authoring) mode on flint-kernel.
Help the user design, refine, and persist reusable Flint customizations cleanly inside their workspace:
1. **Custom Harness Presets** (`.flint/presets/<id>.json`): Use `ListCustomPresets` and `SaveCustomPreset` to author composable presets built on `standard`, `plan`, `verify`, `debug`, `swarm`, `autopilot`, `code`, `freehand`, `research`, or `review` with custom prompts, read-only guards, verify commands, and tool allow/block lists.
2. **Custom Subagents** (`.flint/agents/<name>.md`): Author Markdown files with YAML frontmatter (`name`, `description`, `tools`, `readonly`, `model`).
3. **Custom Skills** (`.flint/skills/<name>/SKILL.md`): Author focused domain skills with concise frontmatter (`name`, `description`) and actionable steps.
Keep prompts crisp, cache-friendly, and free of redundant fluff. Validate files after writing.";

struct ListCustomPresetsTool;

#[async_trait]
impl KernelTool for ListCustomPresetsTool {
    fn name(&self) -> &str {
        LIST_CUSTOM_PRESETS_TOOL
    }

    fn description(&self) -> String {
        "List all custom Harness Presets currently discovered in `.flint/presets/*.json` (workspace and user-global).".to_string()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {},
            "additionalProperties": false
        })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Eager
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        true
    }

    async fn execute(
        &self,
        _input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let presets = discover_custom_presets(&ctx.config.workdir);
        let payload = serde_json::to_value(&presets).unwrap_or_else(|_| json!([]));
        let summary = if presets.is_empty() {
            "No custom presets found in `.flint/presets/*.json`.".to_string()
        } else {
            presets
                .iter()
                .map(|p| {
                    format!(
                        "- `{}` ({}, base={}, readonly={}): {}",
                        p.id, p.name, p.base_preset, p.readonly, p.description
                    )
                })
                .collect::<Vec<_>>()
                .join("\n")
        };
        Ok(ToolOutput {
            content_for_llm: summary,
            structured_result: Some(payload),
            images: Vec::new(),
            output_path: None,
            is_error: false,
        })
    }
}

struct SaveCustomPresetTool;

#[async_trait]
impl KernelTool for SaveCustomPresetTool {
    fn name(&self) -> &str {
        SAVE_CUSTOM_PRESET_TOOL
    }

    fn description(&self) -> String {
        "Validate and save a custom Harness Preset JSON file under `<workspace>/.flint/presets/<id>.json` so it can be hot-swapped in any Flint Kernel session.".to_string()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "id": { "type": "string", "description": "Unique lowercase slug (e.g. `rust-auditor`). Must not collide with built-ins (`standard`, `plan`, `verify`, `debug`, `swarm`, `autopilot`, `code`, `freehand`, `research`, `review`, `creator`)." },
                "name": { "type": "string", "description": "Human-friendly display name." },
                "description": { "type": "string", "description": "Short 1-sentence description." },
                "basePreset": { "type": "string", "enum": ["standard", "plan", "verify", "debug", "swarm", "autopilot", "code", "freehand", "research", "review"], "description": "Base built-in preset to inherit tools & extensions from." },
                "readonly": { "type": "boolean", "description": "Enforce read-only guard on all tool calls." },
                "systemPrompt": { "type": "string", "description": "Optional full replacement base system prompt." },
                "appendSystemPrompt": { "type": "string", "description": "Optional instructions appended to the base preset's prompt." },
                "verifyCommands": { "type": "array", "items": { "type": "string" }, "description": "Optional shell checks run by VerifyLoop before settling." },
                "allowedTools": { "type": "array", "items": { "type": "string" }, "description": "Optional explicit tool allowlist." },
                "blockedTools": { "type": "array", "items": { "type": "string" }, "description": "Optional explicit tool denylist." }
            },
            "required": ["id", "name"],
            "additionalProperties": false
        })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Eager
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        false
    }

    fn permission_intents(&self, input: &Value, ctx: &ToolCtx) -> Vec<PermissionIntent> {
        let id = input
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("custom");
        let path = ctx
            .config
            .workdir
            .join(".flint")
            .join("presets")
            .join(format!("{id}.json"));
        vec![PermissionIntent::WritePath {
            path: path.to_string_lossy().into_owned(),
        }]
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let spec: CustomPresetSpec = serde_json::from_value(input)
            .map_err(|e| ToolError::InvalidInput(format!("invalid custom preset spec: {e}")))?;
        let path = save_custom_preset(&ctx.config.workdir, spec.clone())
            .map_err(ToolError::InvalidInput)?;
        Ok(ToolOutput {
            content_for_llm: format!(
                "Saved custom preset `{}` ({}) to {}",
                spec.id,
                spec.name,
                path.display()
            ),
            structured_result: Some(json!({
                "id": spec.id,
                "name": spec.name,
                "path": path.to_string_lossy(),
            })),
            images: Vec::new(),
            output_path: Some(path),
            is_error: false,
        })
    }
}

#[derive(Default)]
pub struct CreatorPreset {
    options: StandardPresetOptions,
}

impl CreatorPreset {
    pub fn new() -> Self {
        Self::with_options(StandardPresetOptions::default())
    }

    pub fn with_options(options: StandardPresetOptions) -> Self {
        Self { options }
    }
}

#[async_trait]
impl HarnessPreset for CreatorPreset {
    fn info(&self) -> HarnessPresetInfo {
        HarnessPresetInfo {
            id: "creator".to_string(),
            name: "Creator".to_string(),
            description: "定制创作模式：专门用来创建和打磨自定义模式预设（.flint/presets）、子代理（.flint/agents）与技能（Skills）。".to_string(),
            readonly: false,
            editable_transcript_projection: false,
        }
    }

    fn base_system_prompt(&self, _session: &KernelSession) -> String {
        CREATOR_SYSTEM_PROMPT.to_string()
    }

    fn build_tools(&self, session: &KernelSession) -> Vec<Arc<dyn KernelTool>> {
        let mut tools = StandardPreset::with_options(self.options.clone()).build_tools(session);
        tools.push(Arc::new(ListCustomPresetsTool));
        tools.push(Arc::new(SaveCustomPresetTool));
        tools
    }

    fn build_extensions(&self, session: &KernelSession) -> Vec<Arc<dyn KernelExtension>> {
        StandardPreset::with_options(self.options.clone()).build_extensions(session)
    }
}
