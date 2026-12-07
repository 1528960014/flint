//! `VerifyLoopExtension` — automated post-turn verification gate for `VerifyPreset`.
//!
//! Hooks into `flint-kernel`'s `after_tool_call` and `after_turn` lifecycle points:
//! - Tracks whether workspace files were modified during the current turn.
//! - If explicit verification commands are configured (via `KernelConfig.metadata["verify_commands"]`
//!   or the `ConfigureVerifyChecks` tool), executes them through `WorkspacePort::exec_command`
//!   before allowing the turn to settle; failures return `AfterTurnDecision::ContinueWithFeedback`
//!   with exit code + output tail so the agent fixes them autonomously.
//! - If no explicit commands were configured but files were modified without a subsequent
//!   `ExecCommand` run, prompts the agent once to run relevant tests/checks before settling.
//! - Bounded by `max_rounds` (default 3) so loops always terminate cleanly.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, RwLock};

use async_trait::async_trait;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use flint_kernel::{
    AfterTurnDecision, BeforeTurnInput, ExecCommandRequest, ExtensionMountCtx, KernelExtension,
    KernelTool, ToolCtx, ToolError, ToolExposure, ToolOutput, ToolUpdateSink, WorkspacePort,
};

pub const CONFIGURE_VERIFY_CHECKS_TOOL: &str = "ConfigureVerifyChecks";
const DEFAULT_MAX_VERIFY_ROUNDS: usize = 3;
const DEFAULT_CHECK_TIMEOUT_SECS: u64 = 120;

#[derive(Default)]
struct VerifyState {
    commands: RwLock<Vec<String>>,
    workspace: RwLock<Option<Arc<dyn WorkspacePort>>>,
    max_rounds: AtomicUsize,
    rounds_used: AtomicUsize,
    mutated_since_check: AtomicBool,
}

impl VerifyState {
    fn new(initial_commands: Vec<String>, max_rounds: usize) -> Self {
        Self {
            commands: RwLock::new(initial_commands),
            workspace: RwLock::new(None),
            max_rounds: AtomicUsize::new(max_rounds.max(1)),
            rounds_used: AtomicUsize::new(0),
            mutated_since_check: AtomicBool::new(false),
        }
    }

    fn commands(&self) -> Vec<String> {
        self.commands
            .read()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    fn set_commands(&self, cmds: Vec<String>) {
        if let Ok(mut g) = self.commands.write() {
            *g = cmds
                .into_iter()
                .map(|c| c.trim().to_string())
                .filter(|c| !c.is_empty())
                .collect();
        }
    }
}

pub struct VerifyLoopExtension {
    state: Arc<VerifyState>,
}

impl VerifyLoopExtension {
    pub fn new(initial_commands: Vec<String>, max_rounds: usize) -> Self {
        Self {
            state: Arc::new(VerifyState::new(initial_commands, max_rounds)),
        }
    }

    pub fn default_config() -> Self {
        Self::new(Vec::new(), DEFAULT_MAX_VERIFY_ROUNDS)
    }
}

fn parse_verify_commands_metadata(raw: &str) -> Vec<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if trimmed.starts_with('[') {
        if let Ok(parsed) = serde_json::from_str::<Vec<String>>(trimmed) {
            return parsed
                .into_iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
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
    let skip = total - max_chars;
    let tail: String = s.chars().skip(skip).collect();
    format!("...[truncated]\n{tail}")
}

#[async_trait]
impl KernelExtension for VerifyLoopExtension {
    fn id(&self) -> &str {
        "flint.verify_loop"
    }

    async fn on_mount(&self, ctx: &ExtensionMountCtx<'_>) -> Result<(), String> {
        if let Ok(mut ws) = self.state.workspace.write() {
            *ws = Some(Arc::clone(&ctx.ports.workspace));
        }
        if let Some(raw) = ctx.config.metadata.get("verify_commands") {
            let cmds = parse_verify_commands_metadata(raw);
            if !cmds.is_empty() {
                self.state.set_commands(cmds);
            }
        }
        if let Some(raw_max) = ctx
            .config
            .metadata
            .get("verify_max_rounds")
            .and_then(|s| s.parse::<usize>().ok())
        {
            self.state
                .max_rounds
                .store(raw_max.clamp(1, 8), Ordering::Relaxed);
        }

        ctx.register_tool(Arc::new(ConfigureVerifyChecksTool {
            state: Arc::clone(&self.state),
        }));
        Ok(())
    }

    async fn before_turn(&self, _input: &mut BeforeTurnInput) {
        self.state.rounds_used.store(0, Ordering::Relaxed);
        self.state
            .mutated_since_check
            .store(false, Ordering::Relaxed);
    }

    async fn after_tool_call(
        &self,
        tool_name: &str,
        _call_id: &str,
        _args: &Value,
        output: &mut ToolOutput,
    ) {
        if output.is_error {
            return;
        }
        match tool_name {
            "Edit" | "Write" | "Delete" | "RunCode" => {
                self.state
                    .mutated_since_check
                    .store(true, Ordering::Relaxed);
            }
            "ExecCommand" | "bash" => {
                self.state
                    .mutated_since_check
                    .store(false, Ordering::Relaxed);
            }
            _ => {}
        }
    }

    async fn after_turn(
        &self,
        _turn_id: &str,
        _reply_text: &str,
        _round_index: u64,
    ) -> AfterTurnDecision {
        let max_rounds = self.state.max_rounds.load(Ordering::Relaxed);
        let used = self.state.rounds_used.load(Ordering::Relaxed);
        if used >= max_rounds {
            return AfterTurnDecision::Settle;
        }

        let cmds = self.state.commands();
        if !cmds.is_empty() {
            let ws_opt = self.state.workspace.read().ok().and_then(|g| g.clone());
            let Some(ws) = ws_opt else {
                return AfterTurnDecision::Settle;
            };
            let mut failures = Vec::new();
            for cmd in &cmds {
                let res = ws
                    .exec_command(
                        ExecCommandRequest {
                            command: cmd.clone(),
                            workdir: ws.root_path().to_path_buf(),
                            timeout_s: DEFAULT_CHECK_TIMEOUT_SECS,
                            env: HashMap::new(),
                            output_path: None,
                            output_max_chars: 16_000,
                            shell_override: None,
                        },
                        CancellationToken::new(),
                    )
                    .await;
                match res {
                    Ok(out) if out.exit_code == 0 && !out.killed_by_timeout && !out.cancelled => {}
                    Ok(out) => {
                        failures.push(format!(
                            "Command `{cmd}` failed (exit={}, timed_out={}):\n{}",
                            out.exit_code,
                            out.killed_by_timeout,
                            tail_chars(&out.formatted_output, 3000)
                        ));
                    }
                    Err(err) => {
                        failures.push(format!("Command `{cmd}` error: {err}"));
                    }
                }
            }
            if failures.is_empty() {
                return AfterTurnDecision::Settle;
            }
            let next_round = self.state.rounds_used.fetch_add(1, Ordering::Relaxed) + 1;
            return AfterTurnDecision::ContinueWithFeedback(format!(
                "[VerifyLoop check {next_round}/{max_rounds} FAILED]\n{}\n\nPlease diagnose and fix the failure(s), then provide your updated summary.",
                failures.join("\n\n")
            ));
        }

        // No explicit check commands configured: if workspace files were mutated without a
        // subsequent shell/test check, nudge the model once to verify its changes.
        if self.state.mutated_since_check.swap(false, Ordering::Relaxed) {
            let next_round = self.state.rounds_used.fetch_add(1, Ordering::Relaxed) + 1;
            return AfterTurnDecision::ContinueWithFeedback(format!(
                "[VerifyLoop check {next_round}/{max_rounds}] Files were modified without a subsequent verification command. Run the relevant build, test, or lint check via `ExecCommand` (or configure automated commands with `ConfigureVerifyChecks`) and confirm the result before finishing."
            ));
        }

        AfterTurnDecision::Settle
    }
}

struct ConfigureVerifyChecksTool {
    state: Arc<VerifyState>,
}

#[async_trait]
impl KernelTool for ConfigureVerifyChecksTool {
    fn name(&self) -> &str {
        CONFIGURE_VERIFY_CHECKS_TOOL
    }

    fn description(&self) -> String {
        "Inspect or set the automated shell verification commands that VerifyLoop executes before a turn is allowed to settle.".to_string()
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

    fn concurrency_safe(&self, _input: &Value) -> bool {
        true
    }

    async fn execute(
        &self,
        input: Value,
        _ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        if let Some(arr) = input.get("commands").and_then(Value::as_array) {
            let cmds: Vec<String> = arr
                .iter()
                .filter_map(Value::as_str)
                .map(ToString::to_string)
                .collect();
            self.state.set_commands(cmds);
        }
        if let Some(max_r) = input.get("max_rounds").and_then(Value::as_u64) {
            self.state
                .max_rounds
                .store((max_r as usize).clamp(1, 8), Ordering::Relaxed);
        }
        let active = self.state.commands();
        let max_rounds = self.state.max_rounds.load(Ordering::Relaxed);
        Ok(ToolOutput {
            content_for_llm: format!(
                "Active verify commands ({}, max_rounds={max_rounds}): {:?}",
                active.len(),
                active
            ),
            structured_result: Some(json!({
                "commands": active,
                "maxRounds": max_rounds,
            })),
            images: Vec::new(),
            output_path: None,
            is_error: false,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flint_kernel::{
        ExtensionRuntime, HostPorts, KernelConfig, ScopeId, ToolRegistry,
    };

    #[tokio::test]
    async fn verify_loop_retries_on_failure_and_settles_on_success_or_cap() {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = KernelConfig::default();
        cfg.workdir = dir.path().to_path_buf();
        let ports = HostPorts::local_default(dir.path());
        let tools = ToolRegistry::new();
        let runtime = ExtensionRuntime::new();
        let scope = ScopeId::new();

        let fail_cmd = if cfg!(windows) {
            "exit /b 1".to_string()
        } else {
            "exit 1".to_string()
        };
        let ext = Arc::new(VerifyLoopExtension::new(vec![fail_cmd], 2));
        let sdir = dir.path().to_path_buf();
        runtime
            .mount(scope, ext, &tools, "s1", &sdir, &cfg, &ports)
            .await
            .unwrap();

        assert!(tools.get(CONFIGURE_VERIFY_CHECKS_TOOL).is_some());

        // Round 1 & 2: failing check forces ContinueWithFeedback
        match runtime.run_after_turn("t1", "done", 1).await {
            AfterTurnDecision::ContinueWithFeedback(fb) => {
                assert!(fb.contains("VerifyLoop check 1/2 FAILED"));
            }
            AfterTurnDecision::Settle => panic!("expected retry feedback on round 1"),
        }
        match runtime.run_after_turn("t1", "done", 2).await {
            AfterTurnDecision::ContinueWithFeedback(fb) => {
                assert!(fb.contains("VerifyLoop check 2/2 FAILED"));
            }
            AfterTurnDecision::Settle => panic!("expected retry feedback on round 2"),
        }
        // Round 3: max_rounds (2) reached -> Settle cleanly
        assert!(matches!(
            runtime.run_after_turn("t1", "done", 3).await,
            AfterTurnDecision::Settle
        ));
    }
}
