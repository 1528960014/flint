//! Canonical `autopilot` Harness Preset — long-horizon goal-driven autonomous mode.
//!
//! Combines `StandardPreset` tools + `VerifyLoopExtension` (relaxed to 6 repair rounds) +
//! `AutopilotGoalExtension`:
//! - `ConfigureAutopilotGoal` binds an explicit objective, `doneMeans`, ordered milestones, and a
//!   safety circuit-breaker (`maxContinueRounds`, default 8, clamped 1..=16).
//! - `UpdateAutopilotMilestone` marks milestones `in_progress`, `done`, or `blocked`.
//! - `after_turn` keeps driving the model via `ContinueWithFeedback` whenever milestones remain
//!   unfinished, halting cleanly via `Blocked` if an external blocker is recorded or the circuit
//!   breaker is reached.
//! - `before_compaction` pins the goal, `doneMeans`, completed milestones, and remaining milestones
//!   verbatim so multi-hour runs never lose track of the finish line.

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use flint_kernel::{
    AfterTurnDecision, CompactionDirective, ExtensionMountCtx, KernelExtension, KernelSession,
    KernelTool, ToolCtx, ToolError, ToolExposure, ToolOutput, ToolUpdateSink,
};

use crate::extensions::VerifyLoopExtension;
use crate::preset::{HarnessPreset, HarnessPresetInfo};
use crate::presets::{StandardPreset, StandardPresetOptions};

pub const CONFIGURE_AUTOPILOT_GOAL_TOOL: &str = "ConfigureAutopilotGoal";
pub const UPDATE_AUTOPILOT_MILESTONE_TOOL: &str = "UpdateAutopilotMilestone";
pub const DEFAULT_MAX_AUTOPILOT_CONTINUES: usize = 8;

pub const AUTOPILOT_SYSTEM_PROMPT: &str = "\
You are Flint running in `autopilot` (Long-Horizon Autonomous Execution) mode on flint-kernel.
Your job is to drive multi-step migrations, refactors, test-fix sweeps, or deep investigations all the way to completion without stopping halfway to ask \"should I continue?\":

1. **Lock the Finish Line Early (`ConfigureAutopilotGoal`)**: On any non-trivial multi-step task, call `ConfigureAutopilotGoal` up front with the exact objective, concrete `doneMeans`, and ordered milestones. Also register deterministic build/test commands with `ConfigureVerifyChecks` when modifying code.
2. **Drive Autonomously (`UpdateAutopilotMilestone`)**: Execute milestones steadily, updating each milestone's status as you complete it. Do NOT pause between milestones to ask permission for routine continuation.
3. **Honor Real Blockers Only**: If you hit a genuine external blocker (missing credentials, ambiguous destructive choice, or unreachable external service), mark the milestone `blocked` with a clear explanation (or call `AskUserQuestion`) so Autopilot pauses cleanly and reports the exact blocker.
4. **Finish Clean**: Only stop once every milestone is `done` and verification checks pass, then present a concise final summary citing concrete files and checks.

Reply in the user's language (e.g. Chinese when the user writes in Chinese).";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MilestoneStatus {
    Pending,
    InProgress,
    Done,
    Blocked,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutopilotMilestone {
    pub id: String,
    pub title: String,
    #[serde(default = "default_milestone_status")]
    pub status: MilestoneStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

fn default_milestone_status() -> MilestoneStatus {
    MilestoneStatus::Pending
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConfigureGoalInput {
    goal: String,
    done_means: String,
    milestones: Vec<AutopilotMilestone>,
    #[serde(default)]
    max_continue_rounds: Option<usize>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateMilestoneInput {
    id: String,
    status: MilestoneStatus,
    #[serde(default)]
    note: Option<String>,
}

struct AutopilotState {
    goal: Option<String>,
    done_means: Option<String>,
    milestones: Vec<AutopilotMilestone>,
    max_continue_rounds: usize,
    continues_used: usize,
}

impl Default for AutopilotState {
    fn default() -> Self {
        Self {
            goal: None,
            done_means: None,
            milestones: Vec::new(),
            max_continue_rounds: DEFAULT_MAX_AUTOPILOT_CONTINUES,
            continues_used: 0,
        }
    }
}

impl AutopilotState {
    fn render_status(&self) -> String {
        let mut lines = Vec::new();
        if let Some(goal) = &self.goal {
            lines.push(format!("Goal: {goal}"));
        }
        if let Some(done) = &self.done_means {
            lines.push(format!("Done means: {done}"));
        }
        lines.push(format!(
            "Auto-continue budget: {}/{}",
            self.continues_used, self.max_continue_rounds
        ));
        for m in &self.milestones {
            let tag = match m.status {
                MilestoneStatus::Pending => "pending",
                MilestoneStatus::InProgress => "in_progress",
                MilestoneStatus::Done => "DONE",
                MilestoneStatus::Blocked => "BLOCKED",
            };
            if let Some(note) = m.note.as_deref().filter(|s| !s.trim().is_empty()) {
                lines.push(format!("- [{}] ({}) {} — {}", m.id, tag, m.title, note));
            } else {
                lines.push(format!("- [{}] ({}) {}", m.id, tag, m.title));
            }
        }
        lines.join("\n")
    }

    fn evaluate_after_turn(&mut self) -> AfterTurnDecision {
        if self.goal.is_none() || self.milestones.is_empty() {
            return AfterTurnDecision::Settle;
        }

        let blocked: Vec<&AutopilotMilestone> = self
            .milestones
            .iter()
            .filter(|m| m.status == MilestoneStatus::Blocked)
            .collect();
        if !blocked.is_empty() {
            let summary = blocked
                .iter()
                .map(|m| {
                    format!(
                        "{} ({})",
                        m.title,
                        m.note.as_deref().unwrap_or("needs user input")
                    )
                })
                .collect::<Vec<_>>()
                .join("; ");
            return AfterTurnDecision::Blocked(format!(
                "Autopilot paused on blocked milestone(s): {summary}"
            ));
        }

        let remaining: Vec<&AutopilotMilestone> = self
            .milestones
            .iter()
            .filter(|m| m.status != MilestoneStatus::Done)
            .collect();
        if remaining.is_empty() {
            return AfterTurnDecision::Settle;
        }

        if self.continues_used >= self.max_continue_rounds {
            let rem_titles = remaining
                .iter()
                .map(|m| format!("[{}] {}", m.id, m.title))
                .collect::<Vec<_>>()
                .join(", ");
            return AfterTurnDecision::Blocked(format!(
                "Autopilot circuit breaker reached ({}/{} auto-continue rounds). Remaining milestones: {rem_titles}",
                self.continues_used, self.max_continue_rounds
            ));
        }

        self.continues_used += 1;
        let rem_lines = remaining
            .iter()
            .map(|m| format!("- [{}] {}", m.id, m.title))
            .collect::<Vec<_>>()
            .join("\n");
        let done_means = self.done_means.as_deref().unwrap_or("all milestones done");
        AfterTurnDecision::ContinueWithFeedback(format!(
            "[Autopilot round {}/{}] Goal not yet complete (doneMeans: {done_means}). Continue autonomously on remaining milestones and update them via `{UPDATE_AUTOPILOT_MILESTONE_TOOL}`:\n{rem_lines}",
            self.continues_used, self.max_continue_rounds
        ))
    }

    fn compaction_guidance(&self) -> Option<String> {
        if self.goal.is_none() && self.milestones.is_empty() {
            return None;
        }
        Some(format!(
            "This session is running in `autopilot` long-horizon mode. Preserve the overall goal, doneMeans, completed milestones, and remaining milestones verbatim so execution continues smoothly without repeating completed work:\n{}",
            self.render_status()
        ))
    }
}

struct ConfigureAutopilotGoalTool {
    state: Arc<Mutex<AutopilotState>>,
}

#[async_trait]
impl KernelTool for ConfigureAutopilotGoalTool {
    fn name(&self) -> &str {
        CONFIGURE_AUTOPILOT_GOAL_TOOL
    }

    fn description(&self) -> String {
        "Set the Autopilot goal, explicit doneMeans criteria, ordered milestones, and optional auto-continue circuit-breaker limit (default 8, max 16).".to_string()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "goal": { "type": "string", "description": "Overall objective of this autonomous run." },
                "doneMeans": { "type": "string", "description": "Concrete completion criteria." },
                "milestones": {
                    "type": "array",
                    "minItems": 1,
                    "items": {
                        "type": "object",
                        "properties": {
                            "id": { "type": "string" },
                            "title": { "type": "string" },
                            "status": { "type": "string", "enum": ["pending", "in_progress", "done", "blocked"] },
                            "note": { "type": "string" }
                        },
                        "required": ["id", "title"],
                        "additionalProperties": false
                    }
                },
                "maxContinueRounds": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 16,
                    "description": "Maximum automatic continuation rounds before pausing (default 8)."
                }
            },
            "required": ["goal", "doneMeans", "milestones"],
            "additionalProperties": false
        })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Eager
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        false
    }

    fn display_description(&self, _input: &Value) -> String {
        "Configure Autopilot goal".to_string()
    }

    async fn execute(
        &self,
        input: Value,
        _ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let parsed: ConfigureGoalInput = serde_json::from_value(input)
            .map_err(|e| ToolError::InvalidInput(format!("invalid ConfigureAutopilotGoal input: {e}")))?;
        if parsed.goal.trim().is_empty() || parsed.done_means.trim().is_empty() {
            return Err(ToolError::InvalidInput(
                "ConfigureAutopilotGoal requires non-empty `goal` and `doneMeans`".into(),
            ));
        }
        if parsed.milestones.is_empty() {
            return Err(ToolError::InvalidInput(
                "ConfigureAutopilotGoal requires at least one milestone".into(),
            ));
        }

        let summary = {
            let mut guard = self
                .state
                .lock()
                .map_err(|e| ToolError::Execution(format!("Autopilot lock poisoned: {e}")))?;
            guard.goal = Some(parsed.goal.trim().to_string());
            guard.done_means = Some(parsed.done_means.trim().to_string());
            guard.milestones = parsed.milestones;
            guard.max_continue_rounds = parsed
                .max_continue_rounds
                .unwrap_or(DEFAULT_MAX_AUTOPILOT_CONTINUES)
                .clamp(1, 16);
            guard.continues_used = 0;
            guard.render_status()
        };

        Ok(ToolOutput {
            content_for_llm: format!("Autopilot goal configured:\n{summary}"),
            structured_result: Some(json!({ "status": summary })),
            ..Default::default()
        })
    }
}

struct UpdateAutopilotMilestoneTool {
    state: Arc<Mutex<AutopilotState>>,
}

#[async_trait]
impl KernelTool for UpdateAutopilotMilestoneTool {
    fn name(&self) -> &str {
        UPDATE_AUTOPILOT_MILESTONE_TOOL
    }

    fn description(&self) -> String {
        "Update the status (`pending`, `in_progress`, `done`, or `blocked`) and optional note of a configured Autopilot milestone.".to_string()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "id": { "type": "string" },
                "status": { "type": "string", "enum": ["pending", "in_progress", "done", "blocked"] },
                "note": { "type": "string" }
            },
            "required": ["id", "status"],
            "additionalProperties": false
        })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Eager
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        false
    }

    fn display_description(&self, input: &Value) -> String {
        let id = input.get("id").and_then(Value::as_str).unwrap_or("milestone");
        format!("Update Autopilot milestone {id}")
    }

    async fn execute(
        &self,
        input: Value,
        _ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let parsed: UpdateMilestoneInput = serde_json::from_value(input)
            .map_err(|e| ToolError::InvalidInput(format!("invalid UpdateAutopilotMilestone input: {e}")))?;

        let summary = {
            let mut guard = self
                .state
                .lock()
                .map_err(|e| ToolError::Execution(format!("Autopilot lock poisoned: {e}")))?;
            let Some(m) = guard
                .milestones
                .iter_mut()
                .find(|m| m.id.eq_ignore_ascii_case(parsed.id.trim()))
            else {
                return Ok(ToolOutput::error(format!(
                    "Unknown Autopilot milestone `{}`. Configure milestones first with `{CONFIGURE_AUTOPILOT_GOAL_TOOL}`.",
                    parsed.id
                )));
            };
            m.status = parsed.status;
            if let Some(note) = parsed.note {
                let clean = note.trim().to_string();
                m.note = (!clean.is_empty()).then_some(clean);
            }
            guard.render_status()
        };

        Ok(ToolOutput {
            content_for_llm: format!("Autopilot progress:\n{summary}"),
            structured_result: Some(json!({ "status": summary })),
            ..Default::default()
        })
    }
}

/// Lifecycle extension driving goal-bound autonomous continuation with a circuit breaker.
pub struct AutopilotGoalExtension {
    state: Arc<Mutex<AutopilotState>>,
}

impl AutopilotGoalExtension {
    pub fn new(max_continue_rounds: usize) -> Self {
        Self {
            state: Arc::new(Mutex::new(AutopilotState {
                max_continue_rounds: max_continue_rounds.clamp(1, 16),
                ..AutopilotState::default()
            })),
        }
    }
}

impl Default for AutopilotGoalExtension {
    fn default() -> Self {
        Self::new(DEFAULT_MAX_AUTOPILOT_CONTINUES)
    }
}

#[async_trait]
impl KernelExtension for AutopilotGoalExtension {
    fn id(&self) -> &str {
        "flint.autopilot_goal"
    }

    async fn on_mount(&self, ctx: &ExtensionMountCtx<'_>) -> Result<(), String> {
        ctx.register_tool(Arc::new(ConfigureAutopilotGoalTool {
            state: Arc::clone(&self.state),
        }));
        ctx.register_tool(Arc::new(UpdateAutopilotMilestoneTool {
            state: Arc::clone(&self.state),
        }));
        Ok(())
    }

    async fn after_turn(
        &self,
        _turn_id: &str,
        _reply_text: &str,
        _round_index: u64,
    ) -> AfterTurnDecision {
        self.state
            .lock()
            .map(|mut guard| guard.evaluate_after_turn())
            .unwrap_or(AfterTurnDecision::Settle)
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

#[derive(Default)]
pub struct AutopilotPreset {
    options: StandardPresetOptions,
}

impl AutopilotPreset {
    pub fn new() -> Self {
        Self::with_options(StandardPresetOptions::default())
    }

    pub fn with_options(options: StandardPresetOptions) -> Self {
        Self { options }
    }
}

#[async_trait]
impl HarnessPreset for AutopilotPreset {
    fn info(&self) -> HarnessPresetInfo {
        HarnessPresetInfo {
            id: "autopilot".to_string(),
            name: "Autopilot".to_string(),
            description: "无人值守模式：设定目标与完成标准后持续自主推进，每轮核对里程碑与验证结果，未达标不提前交差（默认 8 轮熔断），适合大规模迁移与批量修复。".to_string(),
            readonly: false,
            editable_transcript_projection: false,
        }
    }

    fn base_system_prompt(&self, _session: &KernelSession) -> String {
        AUTOPILOT_SYSTEM_PROMPT.to_string()
    }

    fn build_tools(&self, session: &KernelSession) -> Vec<Arc<dyn KernelTool>> {
        StandardPreset::with_options(self.options.clone()).build_tools(session)
    }

    fn build_extensions(&self, session: &KernelSession) -> Vec<Arc<dyn KernelExtension>> {
        let mut exts = StandardPreset::with_options(self.options.clone()).build_extensions(session);
        exts.push(Arc::new(VerifyLoopExtension::new(Vec::new(), 6)));
        exts.push(Arc::new(AutopilotGoalExtension::default()));
        exts
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::extensions::CONFIGURE_VERIFY_CHECKS_TOOL;
    use crate::preset::HarnessRegistry;
    use flint_kernel::{invoke_registered_tool, HostPorts, KernelConfig};
    use tokio_util::sync::CancellationToken;

    #[tokio::test]
    async fn autopilot_continues_until_done_and_respects_circuit_breaker() {
        let ext = AutopilotGoalExtension::new(2);
        // No goal configured -> Settle immediately.
        assert!(matches!(
            ext.after_turn("t0", "hi", 1).await,
            AfterTurnDecision::Settle
        ));

        {
            let mut g = ext.state.lock().unwrap();
            g.goal = Some("Migrate 3 modules".into());
            g.done_means = Some("All 3 modules pass cargo test".into());
            g.milestones = vec![
                AutopilotMilestone {
                    id: "m1".into(),
                    title: "Module A".into(),
                    status: MilestoneStatus::Done,
                    note: None,
                },
                AutopilotMilestone {
                    id: "m2".into(),
                    title: "Module B".into(),
                    status: MilestoneStatus::Pending,
                    note: None,
                },
            ];
        }

        // Round 1 & 2 auto-continue; round 3 trips circuit breaker cleanly.
        assert!(matches!(
            ext.after_turn("t1", "done m1", 1).await,
            AfterTurnDecision::ContinueWithFeedback(ref msg) if msg.contains("Module B")
        ));
        assert!(matches!(
            ext.after_turn("t1", "still working", 2).await,
            AfterTurnDecision::ContinueWithFeedback(ref msg) if msg.contains("2/2")
        ));
        assert!(matches!(
            ext.after_turn("t1", "still working", 3).await,
            AfterTurnDecision::Blocked(ref msg) if msg.contains("circuit breaker")
        ));

        // Marking remaining milestone done lets it settle.
        {
            let mut g = ext.state.lock().unwrap();
            g.milestones[1].status = MilestoneStatus::Done;
        }
        assert!(matches!(
            ext.after_turn("t2", "all done", 1).await,
            AfterTurnDecision::Settle
        ));
    }

    #[tokio::test]
    async fn mounted_autopilot_preset_registers_goal_and_verify_tools_and_steers_compaction() {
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
        reg.apply_to_session(&mut session, "autopilot").await.unwrap();
        assert_eq!(session.preset_id(), "autopilot");
        assert!(session.tools().get(CONFIGURE_AUTOPILOT_GOAL_TOOL).is_some());
        assert!(session.tools().get(UPDATE_AUTOPILOT_MILESTONE_TOOL).is_some());
        assert!(session.tools().get(CONFIGURE_VERIFY_CHECKS_TOOL).is_some());

        let configured = invoke_registered_tool(
            CONFIGURE_AUTOPILOT_GOAL_TOOL,
            CONFIGURE_AUTOPILOT_GOAL_TOOL,
            "c1",
            json!({
                "goal": "Upgrade all API handlers",
                "doneMeans": "cargo test green",
                "milestones": [
                    { "id": "m1", "title": "Update auth handler" },
                    { "id": "m2", "title": "Update billing handler" }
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
        assert!(!configured.is_error);

        let updated = invoke_registered_tool(
            UPDATE_AUTOPILOT_MILESTONE_TOOL,
            UPDATE_AUTOPILOT_MILESTONE_TOOL,
            "c2",
            json!({ "id": "m1", "status": "done", "note": "tests passed" }),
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
        assert!(!updated.is_error);

        let directive = session
            .extensions()
            .run_before_compaction(60_000, "auto")
            .await;
        let guidance = directive.custom_guidance.expect("expected autopilot compaction guidance");
        assert!(guidance.contains("Upgrade all API handlers"));
        assert!(guidance.contains("Update billing handler"));
        assert!(guidance.contains("DONE"));
    }
}
