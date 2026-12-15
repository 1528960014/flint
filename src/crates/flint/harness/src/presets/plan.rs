//! Canonical `plan` Harness Preset — interactive Q&A planning & architecture mode.
//!
//! Designed for collaborative back-and-forth decision-making before touching application code:
//! - Strictly read-only on application files (`ReadOnlyGuardExtension` + read-only subagents only).
//! - Elevates `AskUserQuestion` so the agent resolves real design choices one focused round at a time.
//! - Provides scoped `ListPlans` and `SavePlan` tools limited strictly to `<workspace>/.flint/plans/<slug>.md`,
//!   recording locked user decisions alongside concrete implementation steps.
//! - Steers context compaction via `PlanSessionExtension` so locked user decisions and saved plan
//!   paths are never dropped before hot-swapping to `standard` or `verify` to execute.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use flint_kernel::{
    CompactionDirective, ExtensionMountCtx, KernelExtension, KernelSession, KernelTool,
    PermissionIntent, ToolCtx, ToolError, ToolExposure, ToolOutput, ToolUpdateSink,
};

use crate::extensions::{
    McpExtension, Memory2Extension, ProgressReminderExtension, ReadOnlyGuardExtension,
    SkillsExtension, SubagentExtension, SuperAgentExtension,
};
use crate::preset::{HarnessPreset, HarnessPresetInfo};
use crate::presets::StandardPresetOptions;
use crate::tools::{
    AskUserQuestionTool, FileStatsTool, GlobTool, GrepTool, LsTool, ReadTool, TodoListState,
    TodoWriteTool, WebFetchTool,
};

pub const LIST_PLANS_TOOL: &str = "ListPlans";
pub const SAVE_PLAN_TOOL: &str = "SavePlan";
pub const PLANS_REL_DIR: &str = ".flint/plans";
const MAX_TRACKED_QA_DECISIONS: usize = 32;

pub const PLAN_SYSTEM_PROMPT: &str = "\
You are Flint running in `plan` (Interactive Planning & Decision) mode on flint-kernel.
Your job is to explore the codebase, clarify key decisions with the user through crisp back-and-forth Q&A, and produce an actionable, unambiguous implementation plan BEFORE any application code is modified.

Strict boundaries:
- NEVER modify application source code, configs, or run shell commands. You may only read/search files, dispatch read-only subagents (`Explore`, `ResearchSpecialist`, `SwarmPlanner`), ask structured questions (`AskUserQuestion`), update your task checklist (`TodoWrite`), and persist plans via `SavePlan` under `.flint/plans/<slug>.md`.

Collaborative Q&A workflow:
1. **Discover facts first**: Use `Glob`, `Grep`, `Ls`, `Read`, or read-only `Explore` subagents to inspect the real codebase before asking questions. Never ask the user about facts you can directly read from files.
2. **Focused back-and-forth (`AskUserQuestion`)**: Do NOT overwhelm the user with a giant wall of 8-10 open-ended text questions at once. Instead, resolve genuine product, UX, scope, or architecture forks in short interactive rounds (1-3 concrete questions per round) via `AskUserQuestion`, providing concise options with your recommended choice first and brief trade-offs.
3. **Honor every user decision**: Once the user chooses an option or states a preference, treat it as a locked decision. Do not silently override or re-litigate it unless you uncover a concrete technical blocker (and if so, explain the blocker and ask again).
4. **Persist the finalized plan (`SavePlan`)**: Once ambiguities are resolved, call `SavePlan` to save a structured Markdown plan in `.flint/plans/<slug>.md` containing:
   - Goal & scope
   - Locked user decisions (exact Q&A choices so downstream execution follows them strictly)
   - Ordered implementation steps with concrete file paths
   - Risks & verification criteria
5. **Smooth handoff**: Present a concise summary of the saved plan and invite the user either to refine any decision further or to hot-swap this exact session to `Standard` or `Verify` mode to execute strictly according to the plan.

Reply in the user's language (e.g. Chinese when the user writes in Chinese).";

/// Validate and normalize a plan filename slug (`1..=64` ASCII letters, digits, `-`, or `_`).
/// Rejects path separators, dots, or traversal attempts so `SavePlan` can ONLY write inside
/// `<workspace>/.flint/plans/<slug>.md`.
pub fn validate_plan_slug(slug: &str) -> Result<String, String> {
    let trimmed = slug.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return Err("plan slug must be 1..=64 characters".into());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(
            "plan slug may only contain ASCII letters, digits, `-`, and `_` (no slashes or dots)"
                .into(),
        );
    }
    Ok(trimmed.to_ascii_lowercase())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanDecisionRecord {
    pub question: String,
    pub choice: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rationale: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavePlanInput {
    slug: String,
    title: String,
    goal: String,
    #[serde(default)]
    decisions: Vec<PlanDecisionRecord>,
    steps: Vec<String>,
    #[serde(default)]
    verification: Vec<String>,
    #[serde(default)]
    notes: String,
}

#[derive(Default)]
struct PlanSessionState {
    qa_decisions: Vec<String>,
    last_plan_path: Option<String>,
    last_plan_title: Option<String>,
    locked_decisions: Vec<PlanDecisionRecord>,
}

impl PlanSessionState {
    fn record_qa(&mut self, entry: String) {
        let trimmed = entry.trim();
        if trimmed.is_empty() {
            return;
        }
        if self.qa_decisions.last().is_some_and(|last| last == trimmed) {
            return;
        }
        if self.qa_decisions.len() >= MAX_TRACKED_QA_DECISIONS {
            self.qa_decisions.remove(0);
        }
        self.qa_decisions.push(trimmed.to_string());
    }

    fn record_saved_plan(
        &mut self,
        path: String,
        title: String,
        decisions: Vec<PlanDecisionRecord>,
    ) {
        self.last_plan_path = Some(path);
        self.last_plan_title = Some(title);
        if !decisions.is_empty() {
            self.locked_decisions = decisions;
        }
    }

    fn compaction_guidance(&self) -> Option<String> {
        if self.qa_decisions.is_empty()
            && self.last_plan_path.is_none()
            && self.locked_decisions.is_empty()
        {
            return None;
        }

        let mut lines = vec![
            "This session used `plan` mode for collaborative Q&A decision-making. Preserve ALL locked user decisions verbatim so downstream execution follows the user's exact choices without re-asking or overriding them:".to_string(),
        ];

        if let Some(path) = &self.last_plan_path {
            let title = self.last_plan_title.as_deref().unwrap_or("Saved Plan");
            lines.push(format!("- Latest saved plan: `{path}` ({title})"));
        }

        if !self.locked_decisions.is_empty() {
            lines.push("- Locked plan decisions:".to_string());
            for d in &self.locked_decisions {
                if let Some(rationale) = d.rationale.as_deref().filter(|r| !r.trim().is_empty()) {
                    lines.push(format!(
                        "  - Q: {} -> Decision: {} (Rationale: {})",
                        d.question.trim(),
                        d.choice.trim(),
                        rationale.trim()
                    ));
                } else {
                    lines.push(format!(
                        "  - Q: {} -> Decision: {}",
                        d.question.trim(),
                        d.choice.trim()
                    ));
                }
            }
        }

        if !self.qa_decisions.is_empty() {
            lines.push("- Recorded AskUserQuestion answers:".to_string());
            for item in &self.qa_decisions {
                lines.push(format!("  - {item}"));
            }
        }

        Some(lines.join("\n"))
    }
}

fn format_plan_markdown(slug: &str, input: &SavePlanInput) -> String {
    let mut out = String::new();
    out.push_str(&format!("# {}\n\n", input.title.trim()));
    out.push_str(&format!("- **Plan ID**: `{slug}`\n"));
    out.push_str("- **Status**: Ready for Review / Execution\n\n");

    out.push_str("## 目标与范围 (Goal & Scope)\n\n");
    out.push_str(input.goal.trim());
    out.push_str("\n\n");

    if !input.decisions.is_empty() {
        out.push_str("## 已确认决策 (Locked User Decisions)\n\n");
        for d in &input.decisions {
            out.push_str(&format!(
                "- **{}** → **{}**",
                d.question.trim(),
                d.choice.trim()
            ));
            if let Some(rationale) = d.rationale.as_deref().filter(|r| !r.trim().is_empty()) {
                out.push_str(&format!(" — {}", rationale.trim()));
            }
            out.push('\n');
        }
        out.push('\n');
    }

    out.push_str("## 实施步骤 (Implementation Steps)\n\n");
    for (idx, step) in input.steps.iter().enumerate() {
        let clean = step.trim();
        if !clean.is_empty() {
            out.push_str(&format!("{}. {clean}\n", idx + 1));
        }
    }
    out.push('\n');

    if !input.verification.is_empty() {
        out.push_str("## 验证与验收标准 (Verification)\n\n");
        for item in &input.verification {
            let clean = item.trim();
            if !clean.is_empty() {
                out.push_str(&format!("- [ ] {clean}\n"));
            }
        }
        out.push('\n');
    }

    if !input.notes.trim().is_empty() {
        out.push_str("## 备注与风险 (Notes & Risks)\n\n");
        out.push_str(input.notes.trim());
        out.push('\n');
    }

    out
}

struct ListPlansTool;

#[async_trait]
impl KernelTool for ListPlansTool {
    fn name(&self) -> &str {
        LIST_PLANS_TOOL
    }

    fn description(&self) -> String {
        "List saved Markdown plan documents currently stored under `<workspace>/.flint/plans/*.md`."
            .to_string()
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

    fn display_description(&self, _input: &Value) -> String {
        "List saved plans".to_string()
    }

    async fn execute(
        &self,
        _input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let plans_dir = PathBuf::from(PLANS_REL_DIR);
        let stat = ctx
            .ports
            .workspace
            .stat(&plans_dir)
            .await
            .map_err(|e| ToolError::Execution(format!("ListPlans stat failed: {e}")))?;
        if !stat.exists || !stat.is_dir {
            return Ok(ToolOutput {
                content_for_llm: format!(
                    "No plans saved yet under `{PLANS_REL_DIR}/`. Use `{SAVE_PLAN_TOOL}` to save a finalized plan."
                ),
                structured_result: Some(json!({ "plans": [] })),
                ..Default::default()
            });
        }

        let entries = ctx
            .ports
            .workspace
            .read_dir(&plans_dir)
            .await
            .map_err(|e| ToolError::Execution(format!("ListPlans read_dir failed: {e}")))?;

        let mut plans: Vec<Value> = Vec::new();
        let mut lines: Vec<String> = Vec::new();
        for entry in entries {
            if entry.is_dir || !entry.name.ends_with(".md") {
                continue;
            }
            let slug = entry.name.trim_end_matches(".md").to_string();
            let rel_path = format!("{PLANS_REL_DIR}/{}", entry.name);
            lines.push(format!("- `{slug}` -> `{rel_path}` ({} bytes)", entry.size_bytes));
            plans.push(json!({
                "slug": slug,
                "name": entry.name,
                "path": rel_path,
                "sizeBytes": entry.size_bytes,
            }));
        }

        let content = if lines.is_empty() {
            format!(
                "No Markdown plans found under `{PLANS_REL_DIR}/`. Use `{SAVE_PLAN_TOOL}` to save one."
            )
        } else {
            format!("Saved plans under `{PLANS_REL_DIR}/`:\n{}", lines.join("\n"))
        };

        Ok(ToolOutput {
            content_for_llm: content,
            structured_result: Some(json!({ "plans": plans })),
            ..Default::default()
        })
    }
}

struct SavePlanTool {
    state: Arc<Mutex<PlanSessionState>>,
}

#[async_trait]
impl KernelTool for SavePlanTool {
    fn name(&self) -> &str {
        SAVE_PLAN_TOOL
    }

    fn description(&self) -> String {
        "Save or update a structured implementation plan Markdown file strictly under `<workspace>/.flint/plans/<slug>.md`, recording locked user decisions, ordered steps, and verification criteria.".to_string()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "slug": {
                    "type": "string",
                    "description": "Filename slug using only ASCII letters, digits, `-`, and `_` (e.g. `auth-refactor`). Saved to `.flint/plans/<slug>.md`."
                },
                "title": {
                    "type": "string",
                    "description": "Human-friendly title of the plan."
                },
                "goal": {
                    "type": "string",
                    "description": "Concise summary of the objective and scope."
                },
                "decisions": {
                    "type": "array",
                    "description": "Explicit user decisions confirmed during Q&A so downstream execution obeys them verbatim.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "question": { "type": "string" },
                            "choice": { "type": "string" },
                            "rationale": { "type": "string" }
                        },
                        "required": ["question", "choice"],
                        "additionalProperties": false
                    }
                },
                "steps": {
                    "type": "array",
                    "minItems": 1,
                    "items": { "type": "string" },
                    "description": "Ordered, concrete implementation steps with target file paths."
                },
                "verification": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Tests, build checks, or acceptance criteria to run after execution."
                },
                "notes": {
                    "type": "string",
                    "description": "Optional risks, edge cases, or extra context."
                }
            },
            "required": ["slug", "title", "goal", "steps"],
            "additionalProperties": false
        })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Eager
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        false
    }

    fn permission_intents(&self, input: &Value, _ctx: &ToolCtx) -> Vec<PermissionIntent> {
        let slug = input
            .get("slug")
            .and_then(Value::as_str)
            .and_then(|s| validate_plan_slug(s).ok())
            .unwrap_or_else(|| "plan".to_string());
        vec![PermissionIntent::WritePath {
            path: format!("{PLANS_REL_DIR}/{slug}.md"),
        }]
    }

    fn display_description(&self, input: &Value) -> String {
        let slug = input
            .get("slug")
            .and_then(Value::as_str)
            .unwrap_or("plan");
        format!("Save plan {PLANS_REL_DIR}/{slug}.md")
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let parsed: SavePlanInput = serde_json::from_value(input)
            .map_err(|e| ToolError::InvalidInput(format!("invalid SavePlan input: {e}")))?;
        let slug = validate_plan_slug(&parsed.slug).map_err(ToolError::InvalidInput)?;
        if parsed.title.trim().is_empty() {
            return Err(ToolError::InvalidInput("SavePlan requires non-empty `title`".into()));
        }
        if parsed.goal.trim().is_empty() {
            return Err(ToolError::InvalidInput("SavePlan requires non-empty `goal`".into()));
        }
        let non_empty_steps = parsed.steps.iter().filter(|s| !s.trim().is_empty()).count();
        if non_empty_steps == 0 {
            return Err(ToolError::InvalidInput(
                "SavePlan requires at least one non-empty step in `steps`".into(),
            ));
        }

        let rel_path = format!("{PLANS_REL_DIR}/{slug}.md");
        let markdown = format_plan_markdown(&slug, &parsed);
        ctx.ports
            .workspace
            .write_file(&PathBuf::from(&rel_path), markdown.as_bytes())
            .await
            .map_err(|e| ToolError::Execution(format!("SavePlan failed to write {rel_path}: {e}")))?;

        if let Ok(mut guard) = self.state.lock() {
            guard.record_saved_plan(
                rel_path.clone(),
                parsed.title.trim().to_string(),
                parsed.decisions.clone(),
            );
        }

        let abs_path = ctx.config.workdir.join(&rel_path);
        Ok(ToolOutput {
            content_for_llm: format!(
                "Saved implementation plan `{}` to `{rel_path}` ({} locked decisions, {} steps).\n\
                 Ask the user if any decision needs adjustment; once confirmed, they can hot-swap this session to `Standard` or `Verify` to execute strictly according to `{rel_path}`.",
                parsed.title.trim(),
                parsed.decisions.len(),
                non_empty_steps
            ),
            structured_result: Some(json!({
                "slug": slug,
                "title": parsed.title.trim(),
                "path": rel_path,
                "decisionCount": parsed.decisions.len(),
                "stepCount": non_empty_steps,
            })),
            images: Vec::new(),
            output_path: Some(abs_path),
            is_error: false,
        })
    }
}

/// Lifecycle extension mounted by `PlanPreset`:
/// - Registers scoped `ListPlans` and `SavePlan` tools.
/// - Captures `AskUserQuestion` answers and `SavePlan` locked decisions.
/// - Injects locked decisions + saved plan path into `before_compaction` so long Q&A sessions
///   never drop user choices before switching to execution.
pub struct PlanSessionExtension {
    state: Arc<Mutex<PlanSessionState>>,
}

impl PlanSessionExtension {
    pub fn new() -> Self {
        Self {
            state: Arc::new(Mutex::new(PlanSessionState::default())),
        }
    }
}

impl Default for PlanSessionExtension {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl KernelExtension for PlanSessionExtension {
    fn id(&self) -> &str {
        "flint.plan_session"
    }

    async fn on_mount(&self, ctx: &ExtensionMountCtx<'_>) -> Result<(), String> {
        ctx.register_tool(Arc::new(ListPlansTool));
        ctx.register_tool(Arc::new(SavePlanTool {
            state: Arc::clone(&self.state),
        }));
        Ok(())
    }

    async fn after_tool_call(
        &self,
        tool_name: &str,
        _call_id: &str,
        args: &Value,
        output: &mut ToolOutput,
    ) {
        if output.is_error || !tool_name.eq_ignore_ascii_case("AskUserQuestion") {
            return;
        }
        let Some(answers) = output
            .structured_result
            .as_ref()
            .and_then(|v| v.get("answers"))
            .and_then(Value::as_object)
        else {
            return;
        };

        let question_texts: Vec<String> = args
            .get("questions")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|q| q.get("question").and_then(Value::as_str).map(str::trim))
                    .map(ToString::to_string)
                    .collect()
            })
            .unwrap_or_default();

        let mut keys: Vec<&String> = answers.keys().collect();
        keys.sort();

        if let Ok(mut guard) = self.state.lock() {
            for (idx, key) in keys.iter().enumerate() {
                let val = &answers[*key];
                let formatted_val = match val {
                    Value::String(s) => s.trim().to_string(),
                    Value::Array(arr) => arr
                        .iter()
                        .map(|v| match v {
                            Value::String(s) => s.trim().to_string(),
                            other => other.to_string(),
                        })
                        .collect::<Vec<_>>()
                        .join(", "),
                    other => other.to_string(),
                };
                if formatted_val.is_empty() {
                    continue;
                }
                let label = if let Ok(pos) = key.parse::<usize>() {
                    question_texts
                        .get(pos)
                        .cloned()
                        .unwrap_or_else(|| (*key).clone())
                } else if question_texts.iter().any(|q| q == *key) {
                    (*key).clone()
                } else if question_texts.len() == keys.len() {
                    question_texts
                        .get(idx)
                        .cloned()
                        .unwrap_or_else(|| (*key).clone())
                } else {
                    (*key).clone()
                };
                guard.record_qa(format!("{label} => {formatted_val}"));
            }
        }
    }

    async fn before_compaction(&self, _tokens_before: u64, _reason: &str) -> CompactionDirective {
        let guidance = self
            .state
            .lock()
            .ok()
            .and_then(|guard| guard.compaction_guidance());
        CompactionDirective {
            custom_guidance: guidance,
            override_summary: None,
        }
    }
}

// Keep native read-only memory as the sole source of memory tools in `plan` mode.
struct PlanMcp(Arc<dyn crate::extensions::McpToolInvoker>);

#[async_trait]
impl crate::extensions::McpToolInvoker for PlanMcp {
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

/// Promotes `WebFetchTool` to `ToolExposure::Eager` inside `PlanPreset`.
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
pub struct PlanPreset {
    todo_state: TodoListState,
    options: StandardPresetOptions,
}

impl PlanPreset {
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
impl HarnessPreset for PlanPreset {
    fn info(&self) -> HarnessPresetInfo {
        HarnessPresetInfo {
            id: "plan".to_string(),
            name: "Plan".to_string(),
            description: "方案规划模式：先读代码再一问一答敲定关键决策，沉淀可执行实施方案（.flint/plans/）且绝不改业务代码；拍板后同会话热切到 Standard 或 Verify 严格照计划执行。".to_string(),
            readonly: true,
            editable_transcript_projection: false,
        }
    }

    fn base_system_prompt(&self, _session: &KernelSession) -> String {
        PLAN_SYSTEM_PROMPT.to_string()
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
        let memory_cfg = super::standard::memory2_config(cfg);
        let inject_chief = self.options.inject_chief_context
            || cfg
                .metadata
                .get("inject_chief_context")
                .is_some_and(|v| v.eq_ignore_ascii_case("true"));

        let mut exts: Vec<Arc<dyn KernelExtension>> = vec![
            Arc::new(ReadOnlyGuardExtension::new("plan")),
            Arc::new(PlanSessionExtension::new()),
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
                Arc::new(subagent_ext)
            },
        ];

        if let Some(invoker) = &self.options.mcp_invoker {
            exts.push(Arc::new(McpExtension::deferred_native(Arc::new(PlanMcp(
                Arc::clone(invoker),
            )))));
        }

        exts
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::preset::HarnessRegistry;
    use flint_kernel::{invoke_registered_tool, noop_update_sink, HostPorts, KernelConfig};
    use tokio_util::sync::CancellationToken;

    #[test]
    fn validate_plan_slug_rejects_traversal_and_normalizes_valid_slugs() {
        assert_eq!(validate_plan_slug("Auth_Flow-2").unwrap(), "auth_flow-2");
        assert!(validate_plan_slug("").is_err());
        assert!(validate_plan_slug("../escape").is_err());
        assert!(validate_plan_slug("nested/plan").is_err());
        assert!(validate_plan_slug("a.md").is_err());
    }

    #[tokio::test]
    async fn mounted_plan_preset_protects_code_while_saving_and_listing_plans() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = KernelConfig {
            workdir: dir.path().to_owned(),
            ..Default::default()
        };
        let ports = HostPorts::local_default(dir.path());
        let sdir = dir.path().join("session");
        let mut session =
            KernelSession::open(&sdir, "none", "", cfg.clone(), ports.clone()).unwrap();

        let reg = HarnessRegistry::with_builtins();
        reg.apply_to_session(&mut session, "plan").await.unwrap();
        assert_eq!(session.preset_id(), "plan");

        // Application mutating tools are not registered; planning tools are available.
        assert!(session.tools().get("Read").is_some());
        assert!(session.tools().get("AskUserQuestion").is_some());
        assert!(session.tools().get(SAVE_PLAN_TOOL).is_some());
        assert!(session.tools().get(LIST_PLANS_TOOL).is_some());
        assert!(session.tools().get("Write").is_none());
        assert!(session.tools().get("Edit").is_none());
        assert!(session.tools().get("Delete").is_none());
        assert!(session.tools().get("ExecCommand").is_none());

        let ctx = ToolCtx {
            session_id: session.session_id().to_string(),
            session_dir: sdir.clone(),
            turn_id: "t1".into(),
            call_id: "c1".into(),
            config: Arc::new(cfg.clone()),
            ports: ports.clone(),
            cancel: CancellationToken::new(),
        };

        // Subagents must be strictly read-only.
        let agents_out = session
            .tools()
            .get("AgentList")
            .unwrap()
            .execute(json!({}), &ctx, noop_update_sink())
            .await
            .unwrap();
        assert!(agents_out.content_for_llm.contains("Explore"));
        assert!(agents_out.content_for_llm.contains("SwarmPlanner"));
        assert!(!agents_out.content_for_llm.contains("GeneralPurpose"));
        assert!(!agents_out.content_for_llm.contains("SwarmWorker"));

        // SavePlan persists structured Markdown under .flint/plans/<slug>.md.
        let save_out = invoke_registered_tool(
            SAVE_PLAN_TOOL,
            SAVE_PLAN_TOOL,
            "c_save",
            json!({
                "slug": "Auth-Refactor",
                "title": "认证模块重构方案",
                "goal": "将本地 Token 校验迁移至统一会话中间件",
                "decisions": [
                    {
                        "question": "Token 过期策略选择哪一种？",
                        "choice": "滑动续期（7天）",
                        "rationale": "用户希望避免频繁重新登录"
                    }
                ],
                "steps": [
                    "在 src/auth/middleware.rs 抽离统一校验入口",
                    "补充单元与回归测试"
                ],
                "verification": [
                    "cargo test -p auth-core"
                ]
            }),
            session.tools(),
            session.extensions(),
            session.ports(),
            &Arc::new(cfg.clone()),
            session.session_id(),
            session.session_dir(),
            "t1",
            CancellationToken::new(),
        )
        .await;
        assert!(!save_out.is_error, "SavePlan failed: {}", save_out.content_for_llm);

        let saved_file = dir.path().join(".flint").join("plans").join("auth-refactor.md");
        assert!(saved_file.is_file());
        let saved_text = std::fs::read_to_string(&saved_file).unwrap();
        assert!(saved_text.contains("# 认证模块重构方案"));
        assert!(saved_text.contains("滑动续期（7天）"));
        assert!(saved_text.contains("src/auth/middleware.rs"));
        assert!(saved_text.contains("- [ ] cargo test -p auth-core"));

        // ListPlans discovers the newly saved plan.
        let list_out = invoke_registered_tool(
            LIST_PLANS_TOOL,
            LIST_PLANS_TOOL,
            "c_list",
            json!({}),
            session.tools(),
            session.extensions(),
            session.ports(),
            &Arc::new(cfg),
            session.session_id(),
            session.session_dir(),
            "t1",
            CancellationToken::new(),
        )
        .await;
        assert!(!list_out.is_error);
        assert!(list_out.content_for_llm.contains("auth-refactor"));
        assert!(list_out.content_for_llm.contains(".flint/plans/auth-refactor.md"));
    }

    #[tokio::test]
    async fn plan_session_extension_steers_compaction_with_qa_and_locked_decisions() {
        let ext = PlanSessionExtension::new();
        let mut qa_out = ToolOutput {
            content_for_llm: r#"{"0":"PostgreSQL"}"#.into(),
            structured_result: Some(json!({
                "answers": { "0": "PostgreSQL" },
                "cancelled": false
            })),
            ..Default::default()
        };
        ext.after_tool_call(
            "AskUserQuestion",
            "c1",
            &json!({
                "questions": [
                    { "question": "数据存储选用哪种数据库？" }
                ]
            }),
            &mut qa_out,
        )
        .await;

        let dir = tempfile::tempdir().unwrap();
        let cfg = KernelConfig {
            workdir: dir.path().to_owned(),
            ..Default::default()
        };
        let ports = HostPorts::local_default(dir.path());
        let ctx = ToolCtx {
            session_id: "s1".into(),
            session_dir: dir.path().join("s1"),
            turn_id: "t1".into(),
            call_id: "c2".into(),
            config: Arc::new(cfg),
            ports,
            cancel: CancellationToken::new(),
        };
        let save_tool = SavePlanTool {
            state: Arc::clone(&ext.state),
        };
        let saved = save_tool
            .execute(
                json!({
                    "slug": "db-migration",
                    "title": "数据库迁移计划",
                    "goal": "切到 PostgreSQL",
                    "decisions": [
                        { "question": "数据库选型", "choice": "PostgreSQL" }
                    ],
                    "steps": ["配置连接池"]
                }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        assert!(!saved.is_error);

        let directive = ext.before_compaction(50_000, "auto").await;
        let guidance = directive
            .custom_guidance
            .expect("compaction guidance should be populated");
        assert!(guidance.contains(".flint/plans/db-migration.md"));
        assert!(guidance.contains("PostgreSQL"));
        assert!(guidance.contains("数据存储选用哪种数据库？"));
    }
}
