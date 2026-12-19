//! Settlement gate for `AutopilotPreset` (originally built for the retired `verify` preset). A
//! shell exit is evidence only for an identified check on the observed workspace generation; a
//! reminder is not proof.

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde::Serialize;
use serde_json::{json, Value};

use flint_kernel::extension::AfterTurnContext;
use flint_kernel::shell::{classify_command_safety, CommandSafety};
use flint_kernel::{
    AfterTurnDecision, BeforeTurnInput, ExtensionMountCtx, KernelExtension, KernelTool, ToolCtx,
    ToolError, ToolExposure, ToolOutput, ToolUpdateSink,
};

pub const CONFIGURE_VERIFY_CHECKS_TOOL: &str = "ConfigureVerifyChecks";
const DEFAULT_MAX_VERIFY_ROUNDS: usize = 3;

/// Settlement strictness for turns that changed the workspace without registered checks.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum VerifyGateMode {
    /// Demand registered checks after workspace mutations (default; `verify`/`code` presets).
    #[default]
    Strict,
    /// Accept settlement without registered checks (Autopilot `auto`/`artifact`/`none` modes and
    /// non-code tasks). Explicitly registered commands still run strictly in this mode.
    Lenient,
}

/// Gate mode cell shared between a `VerifyLoopExtension` and its preset (e.g. Autopilot's goal
/// extension flips it when a run selects an acceptance mode).
pub type SharedVerifyGate = Arc<Mutex<VerifyGateMode>>;

/// The exact registered command is the check ID, not a guess based on a tool name,
/// substring of a command, or the model's description of what it ran.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CheckEvidence {
    check_id: String,
    generation: u64,
    exit_code: Option<i64>,
    timed_out: bool,
    cancelled: bool,
    tool_error: bool,
    output_ref: String,
    // If the tool supplied no archive (e.g. an approval denial), the persisted
    // call-id reference resolves to this bounded output, even with a no-op event sink.
    #[serde(skip_serializing_if = "Option::is_none")]
    inline_output: Option<String>,
}

impl CheckEvidence {
    fn from_output(command: &str, generation: u64, call_id: &str, out: &ToolOutput) -> Self {
        let data = out.structured_result.as_ref();
        let field = |key: &str| data.and_then(|v| v.get(key));
        Self {
            check_id: command.to_owned(),
            generation,
            exit_code: field("exit_code").and_then(Value::as_i64),
            timed_out: field("timed_out").and_then(Value::as_bool) == Some(true),
            cancelled: field("cancelled").and_then(Value::as_bool) == Some(true),
            tool_error: out.is_error,
            output_ref: out
                .output_path
                .as_ref()
                .map(|p| p.display().to_string())
                .unwrap_or_else(|| format!("tool-call:{call_id}")),
            inline_output: out
                .output_path
                .is_none()
                .then(|| tail_chars(&out.content_for_llm, 3000)),
        }
    }

    fn passed_for(&self, command: &str, generation: u64) -> bool {
        self.check_id == command
            && self.generation == generation
            && self.exit_code == Some(0)
            && !self.timed_out
            && !self.cancelled
            && !self.tool_error
    }
}

struct VerifyState {
    commands: Vec<String>,
    max_rounds: usize,
    retries_used: usize,
    generation: u64,
    // Initially there are no observed edits. After an edit or failure only a
    // complete suite for the latest generation can restore this watermark.
    clean_generation: Option<u64>,
    active_check: Option<String>,
    last_checks: Vec<CheckEvidence>,
    gate: SharedVerifyGate,
}

impl VerifyState {
    fn set_commands(&mut self, commands: Vec<String>) {
        self.commands = commands
            .into_iter()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .collect();
    }

    fn observed_mutation(&mut self) {
        self.generation += 1;
    }

    fn unverified(&mut self, reason: &str) -> AfterTurnDecision {
        self.clean_generation = None;
        if self.retries_used >= self.max_rounds {
            return AfterTurnDecision::Blocked(format!(
                "VerifyLoop: generation {} unverified after {} repair rounds. {reason}",
                self.generation, self.retries_used
            ));
        }
        self.retries_used += 1;
        AfterTurnDecision::ContinueWithFeedback(format!(
            "[VerifyLoop check {}/{} FAILED, generation {}]\n{reason}",
            self.retries_used, self.max_rounds, self.generation
        ))
    }

    fn gate_mode(&self) -> VerifyGateMode {
        self.gate.lock().map(|gate| *gate).unwrap_or(VerifyGateMode::Strict)
    }

    fn without_checks(&mut self) -> AfterTurnDecision {
        if self.clean_generation == Some(self.generation) {
            AfterTurnDecision::Settle
        } else if self.gate_mode() == VerifyGateMode::Lenient {
            // Non-code and Autopilot artifact/none runs settle on their own acceptance evidence;
            // a missing check registration must never dead-lock them into repair rounds.
            self.clean_generation = Some(self.generation);
            AfterTurnDecision::Settle
        } else {
            self.unverified("No check is registered for these changes. Register the relevant test, build or lint command with ConfigureVerifyChecks so it can run on the latest files.")
        }
    }

    fn suite_is_current(&self) -> bool {
        !self.commands.is_empty()
            && self.last_checks.len() == self.commands.len()
            && self
                .last_checks
                .iter()
                .zip(&self.commands)
                .all(|(proof, command)| proof.passed_for(command, self.generation))
    }

    fn finish_suite(
        &mut self,
        checks: Vec<CheckEvidence>,
        diagnostics: &[String],
    ) -> AfterTurnDecision {
        self.last_checks = checks;
        if self.suite_is_current() {
            self.clean_generation = Some(self.generation);
            AfterTurnDecision::Settle
        } else if diagnostics.is_empty() {
            self.unverified(
                "Check plan or workspace generation changed during verification. Verify again.",
            )
        } else {
            self.unverified(&diagnostics.join("\n\n"))
        }
    }
}

pub struct VerifyLoopExtension {
    state: Arc<Mutex<VerifyState>>,
}

impl VerifyLoopExtension {
    pub fn new(initial_commands: Vec<String>, max_rounds: usize) -> Self {
        let mut state = VerifyState {
            commands: Vec::new(),
            max_rounds: max_rounds.clamp(1, 8),
            retries_used: 0,
            generation: 0,
            clean_generation: Some(0),
            active_check: None,
            last_checks: Vec::new(),
            gate: Arc::new(Mutex::new(VerifyGateMode::Strict)),
        };
        state.set_commands(initial_commands);
        Self {
            state: Arc::new(Mutex::new(state)),
        }
    }

    /// Share a gate-mode cell with the owning preset (Autopilot flips it per acceptance mode).
    pub fn with_gate_cell(self, gate: SharedVerifyGate) -> Self {
        if let Ok(mut state) = self.state.lock() {
            state.gate = gate;
        }
        self
    }

    /// The live gate-mode cell backing this extension.
    pub fn gate_cell(&self) -> Option<SharedVerifyGate> {
        self.state.lock().ok().map(|state| Arc::clone(&state.gate))
    }

    pub fn default_config() -> Self {
        Self::new(Vec::new(), DEFAULT_MAX_VERIFY_ROUNDS)
    }
}

fn parse_verify_commands_metadata(raw: &str) -> Vec<String> {
    let trimmed = raw.trim();
    if trimmed.starts_with('[') {
        if let Ok(parsed) = serde_json::from_str::<Vec<String>>(trimmed) {
            return parsed;
        }
    }
    trimmed
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .collect()
}

fn tail_chars(s: &str, max_chars: usize) -> String {
    let total = s.chars().count();
    if total <= max_chars {
        return s.to_string();
    }
    let tail: String = s.chars().skip(total - max_chars).collect();
    format!("...[truncated]\n{tail}")
}

#[async_trait]
impl KernelExtension for VerifyLoopExtension {
    fn id(&self) -> &str {
        "flint.verify_loop"
    }

    async fn on_mount(&self, ctx: &ExtensionMountCtx<'_>) -> Result<(), String> {
        let mut state = self.state.lock().expect("verify state");
        if let Some(raw) = ctx.config.metadata.get("verify_commands") {
            let cmds = parse_verify_commands_metadata(raw);
            if !cmds.is_empty() {
                state.set_commands(cmds);
            }
        }
        if let Some(max) = ctx
            .config
            .metadata
            .get("verify_max_rounds")
            .and_then(|s| s.parse::<usize>().ok())
        {
            state.max_rounds = max.clamp(1, 8);
        }
        if ctx
            .config
            .metadata
            .get("verify_gate_mode")
            .is_some_and(|raw| raw.trim().eq_ignore_ascii_case("lenient"))
        {
            // Host-selected lenient settlement (non-code workspaces without check commands).
            if let Ok(mut gate) = state.gate.lock() {
                *gate = VerifyGateMode::Lenient;
            }
        }
        ctx.register_tool(Arc::new(ConfigureVerifyChecksTool {
            state: Arc::clone(&self.state),
        }));
        Ok(())
    }

    async fn before_turn(&self, _input: &mut BeforeTurnInput) {
        // A new user turn resets the repair budget, not an outstanding verification obligation.
        self.state.lock().expect("verify state").retries_used = 0;
    }

    async fn after_tool_call(
        &self,
        tool_name: &str,
        call_id: &str,
        args: &Value,
        output: &mut ToolOutput,
    ) {
        self.after_tool_execution(tool_name, call_id, args, false, output)
            .await;
    }

    async fn after_tool_execution(
        &self,
        tool_name: &str,
        call_id: &str,
        args: &Value,
        may_write_files: bool,
        output: &mut ToolOutput,
    ) {
        let mut state = self.state.lock().expect("verify state");
        if state.active_check.as_deref() == Some(call_id) {
            return;
        }
        let may_have_edited = may_write_files
            || match tool_name {
                // Even an error after a write attempt may leave partial changes.
                "Edit" | "Write" | "Delete" => true,
                // Native RunCode has no direct filesystem access; its nested tool invocations
                // re-enter this hook. Don't count read-only programs as workspace mutations.
                "RunCode" => {
                    !output.is_error
                        && output
                            .structured_result
                            .as_ref()
                            .and_then(|v| v.get("subtoolNames"))
                            .and_then(Value::as_array)
                            .is_none()
                }
                // An opaque shell may have written files even if its last command failed.
                "ExecCommand" | "bash" => args
                    .get("command")
                    .and_then(Value::as_str)
                    .is_none_or(|cmd| classify_command_safety(cmd) != CommandSafety::SafeReadOnly),
                _ => false,
            };
        if may_have_edited {
            state.observed_mutation();
        }
    }

    fn validate_settlement(&self) -> Result<(), String> {
        let state = self.state.lock().expect("verify state");
        if state.commands.is_empty() && state.gate_mode() == VerifyGateMode::Lenient {
            // Lenient gates settle on their own acceptance evidence even after fresh mutations.
            return Ok(());
        }
        if state.clean_generation == Some(state.generation)
            && (state.commands.is_empty() || state.suite_is_current())
        {
            Ok(())
        } else {
            Err(format!(
                "VerifyLoop: generation {} unverified; files or checks changed before settlement",
                state.generation
            ))
        }
    }

    // Compatibility for context-less hook callers. Never fabricate a token, bypass
    // permission checks or silently pass a configured suite when no runner is available.
    async fn after_turn(&self, _: &str, _: &str, _: u64) -> AfterTurnDecision {
        let mut state = self.state.lock().expect("verify state");
        if state.commands.is_empty() {
            state.without_checks()
        } else {
            state.clean_generation = None;
            AfterTurnDecision::Blocked(
                "VerifyLoop: unverified (no live turn execution context)".into(),
            )
        }
    }

    async fn after_turn_with_context(&self, ctx: &mut AfterTurnContext<'_>) -> AfterTurnDecision {
        let (commands, generation) = {
            let mut state = self.state.lock().expect("verify state");
            if state.commands.is_empty() {
                return state.without_checks();
            }
            // From this point a cancellation, failed check or plan change cannot expose an old green.
            state.clean_generation = None;
            (state.commands.clone(), state.generation)
        };
        let Some(shell) = ["ExecCommand", "bash"]
            .into_iter()
            .find(|name| ctx.has_tool(name))
        else {
            return AfterTurnDecision::Blocked(
                "VerifyLoop: unverified (no registered shell tool)".into(),
            );
        };
        let mut checks = Vec::with_capacity(commands.len());
        let mut diagnostics = Vec::new();
        for command in &commands {
            if ctx.cancel.is_cancelled() {
                break;
            }
            let call_id = format!("verify_{}", uuid::Uuid::new_v4().simple());
            self.state.lock().expect("verify state").active_check = Some(call_id.clone());
            let cancel = ctx.cancel;
            let input = json!({
                "command": command, "description": format!("Verify generation {generation}: {command}"),
            });
            let result = ctx
                .invoke_exact(self.id(), shell, &call_id, input, |out| {
                    let mut proof = CheckEvidence::from_output(command, generation, &call_id, out);
                    proof.cancelled |= cancel.is_cancelled();
                    proof
                })
                .await;
            self.state.lock().expect("verify state").active_check = None;
            let (out, proof) = match result {
                Ok(committed) => committed,
                Err(error) => {
                    self.state.lock().expect("verify state").last_checks = checks;
                    return AfterTurnDecision::Blocked(error);
                }
            };
            if !proof.passed_for(command, generation) {
                diagnostics.push(format!(
                    "Check `{command}` failed (exit={:?}, timeout={}, cancelled={}, output={}):\n{}",
                    proof.exit_code, proof.timed_out, proof.cancelled, proof.output_ref,
                    tail_chars(&out.content_for_llm, 3000),
                ));
            }
            checks.push(proof);
        }
        let mut state = self.state.lock().expect("verify state");
        if ctx.cancel.is_cancelled() {
            state.last_checks = checks;
            AfterTurnDecision::Blocked("VerifyLoop: verification cancelled".into())
        } else {
            state.finish_suite(checks, &diagnostics)
        }
    }
}

struct ConfigureVerifyChecksTool {
    state: Arc<Mutex<VerifyState>>,
}

#[async_trait]
impl KernelTool for ConfigureVerifyChecksTool {
    fn name(&self) -> &str {
        CONFIGURE_VERIFY_CHECKS_TOOL
    }

    fn description(&self) -> String {
        "Inspect the last check evidence or register the relevant shell checks for this workspace. After edits VerifyLoop requires registered checks to pass on the latest files.".to_owned()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "commands": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Ordered list of shell verification commands (e.g. `[\"cargo test\", \"npx tsc --noEmit\"]`). Pass an empty array to clear."
                },
                "max_rounds": {
                    "type": "integer",
                    "description": "Maximum automated fix-and-reverify rounds per turn (1..=8)."
                }
            },
            "additionalProperties": false
        })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Eager
    }

    fn concurrency_safe(&self, input: &Value) -> bool {
        input.get("commands").is_none() && input.get("max_rounds").is_none()
    }

    async fn execute(
        &self,
        input: Value,
        _ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let mut state = self.state.lock().expect("verify state");
        if let Some(arr) = input.get("commands").and_then(Value::as_array) {
            state.set_commands(
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(ToString::to_string)
                    .collect(),
            );
        }
        if let Some(max) = input.get("max_rounds").and_then(Value::as_u64) {
            state.max_rounds = max.clamp(1, 8) as usize;
        }
        let report = json!({
            "commands": state.commands, "maxRounds": state.max_rounds,
            "generation": state.generation, "lastChecks": state.last_checks,
        });
        Ok(ToolOutput {
            content_for_llm: report.to_string(),
            structured_result: Some(report),
            ..ToolOutput::default()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn exit_zero() -> ToolOutput {
        ToolOutput {
            structured_result: Some(
                json!({"exit_code": 0, "timed_out": false, "cancelled": false}),
            ),
            output_path: Some("outputs/check.txt".into()),
            ..ToolOutput::default()
        }
    }

    #[test]
    fn verify_loop_receipt_needs_the_declared_check_current_generation_and_real_exit() {
        let out = exit_zero();
        let proof = CheckEvidence::from_output("test a", 7, "c", &out);
        assert!(proof.passed_for("test a", 7));
        assert!(!proof.passed_for("test b", 7));
        assert!(!proof.passed_for("test a", 8));
        assert!(proof.output_ref.ends_with("check.txt"));
        let denied = CheckEvidence::from_output(
            "test a",
            7,
            "denied",
            &ToolOutput::error("permission denied"),
        );
        assert_eq!(denied.output_ref, "tool-call:denied");
        assert_eq!(denied.inline_output.as_deref(), Some("permission denied"));
        for result in [
            Value::Null,
            json!({"exit_code": 1}),
            json!({"exit_code": 0, "timed_out": true}),
            json!({"exit_code": 0, "cancelled": true}),
        ] {
            let mut out = exit_zero();
            out.structured_result = Some(result);
            assert!(!CheckEvidence::from_output("test a", 7, "c", &out).passed_for("test a", 7));
        }
    }

    #[tokio::test]
    async fn read_only_ptc_is_neutral_but_a_nested_custom_writer_invalidates_even_on_error() {
        let ext = VerifyLoopExtension::default_config();
        let mut wrapper = ToolOutput {
            structured_result: Some(json!({"subtoolNames": ["Read", "Grep"]})),
            ..ToolOutput::default()
        };
        ext.after_tool_call("RunCode", "r", &json!({}), &mut wrapper)
            .await;
        assert!(matches!(
            ext.after_turn("t", "", 1).await,
            AfterTurnDecision::Settle
        ));

        let mut failed = ToolOutput::error("failed after writing");
        ext.after_tool_execution("CustomGenerator", "r:ptc:2", &json!({}), true, &mut failed)
            .await;
        ext.after_tool_call("RunCode", "r", &json!({}), &mut failed)
            .await;
        assert!(matches!(
            ext.after_turn("t", "", 2).await,
            AfterTurnDecision::ContinueWithFeedback(_)
        ));
    }

    #[test]
    fn lenient_gate_never_demands_check_registration_for_non_code_work() {
        let gate: SharedVerifyGate = Arc::new(Mutex::new(VerifyGateMode::Lenient));
        let ext = VerifyLoopExtension::default_config().with_gate_cell(Arc::clone(&gate));
        let mut s = ext.state.lock().unwrap();
        s.observed_mutation();
        assert!(matches!(s.without_checks(), AfterTurnDecision::Settle));
        assert_eq!(s.clean_generation, Some(s.generation));
        drop(s);
        assert!(ext.validate_settlement().is_ok());

        // Flipping the shared cell back to strict restores the demanding gate.
        *gate.lock().unwrap() = VerifyGateMode::Strict;
        let mut s = ext.state.lock().unwrap();
        s.observed_mutation();
        assert!(matches!(
            s.without_checks(),
            AfterTurnDecision::ContinueWithFeedback(_)
        ));
    }

    #[test]
    fn verify_loop_budget_never_substitutes_for_a_fresh_complete_suite() {
        let ext = VerifyLoopExtension::new(vec!["check A".into(), "check B".into()], 1);
        let mut s = ext.state.lock().unwrap();
        let suite = |gen| {
            ["check A", "check B"]
                .map(|cmd| CheckEvidence::from_output(cmd, gen, cmd, &exit_zero()))
                .into()
        };
        s.observed_mutation();
        assert!(matches!(
            s.finish_suite(suite(0), &[]),
            AfterTurnDecision::ContinueWithFeedback(_)
        ));
        let partial = vec![CheckEvidence::from_output("check A", 1, "c", &exit_zero())];
        assert!(matches!(
            s.finish_suite(partial, &[]),
            AfterTurnDecision::Blocked(_)
        ));
        // A real successful retest, including on the final repair round, is allowed.
        assert!(matches!(
            s.finish_suite(suite(1), &[]),
            AfterTurnDecision::Settle
        ));
        s.observed_mutation();
        s.set_commands(vec![]);
        assert!(matches!(s.without_checks(), AfterTurnDecision::Blocked(_)));
    }
}
