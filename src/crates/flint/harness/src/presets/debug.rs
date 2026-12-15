//! Canonical `debug` Harness Preset — scientific hypothesis-driven debugging mode.
//!
//! Enforces a disciplined debugging loop instead of shotgun code edits:
//! 1. Register a deterministic reproduction or testable hypotheses in `DebugLedger` BEFORE editing
//!    workspace code (`before_tool_call` blocks blind `Edit`/`Write`/`Delete` until initialized).
//! 2. Track hypotheses (`pending`, `confirmed`, `refuted`), root cause, and temporary probe files.
//! 3. Before settling after edits (`after_turn`), ensure temporary probe files are cleaned up and
//!    the reproduction check is marked verified.
//! 4. Preserve refuted hypotheses and reproduction details across `before_compaction` so long debug
//!    sessions never loop back into disproven theories.

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use flint_kernel::{
    AfterTurnDecision, CompactionDirective, ExtensionMountCtx, KernelExtension, KernelSession,
    KernelTool, ToolCallDecision, ToolCtx, ToolError, ToolExposure, ToolOutput, ToolUpdateSink,
};

use crate::preset::{HarnessPreset, HarnessPresetInfo};
use crate::presets::{StandardPreset, StandardPresetOptions};

pub const DEBUG_LEDGER_TOOL: &str = "DebugLedger";
const MAX_DEBUG_SETTLE_REMINDERS: usize = 2;

pub const DEBUG_SYSTEM_PROMPT: &str = "\
You are Flint running in `debug` (Scientific Hypothesis-Driven Debugging) mode on flint-kernel.
Never guess-and-patch blindly. Follow a strict scientific debugging loop:

1. **Reproduce & Hypothesize first (`DebugLedger`)**: Before editing any code, call `DebugLedger` to record the reproduction command/steps and 1-3 concrete, falsifiable hypotheses. Editing files before logging a reproduction or hypothesis is blocked by the debug protocol.
2. **Minimal Evidence Gathering**: Inspect code (`Read`/`Grep`) or run minimal targeted probes via `ExecCommand`. Update `DebugLedger` as hypotheses are `confirmed` or `refuted` with observed evidence.
3. **Root-Cause Fix**: Once the root cause is confirmed in `DebugLedger`, apply the smallest clean fix (`Edit`/`Write`) that resolves the underlying cause rather than masking symptoms.
4. **Verify & Clean Up**: Re-run the reproduction and relevant regression tests, remove any temporary debug logging/probe files recorded in `probeFiles`, and update `DebugLedger` (`reproVerifiedFixed: true`, `probesCleaned: true`) before summarizing.

Reply in the user's language (e.g. Chinese when the user writes in Chinese).";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HypothesisStatus {
    Pending,
    Confirmed,
    Refuted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DebugHypothesis {
    pub id: String,
    pub statement: String,
    #[serde(default = "default_hypothesis_status")]
    pub status: HypothesisStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<String>,
}

fn default_hypothesis_status() -> HypothesisStatus {
    HypothesisStatus::Pending
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DebugLedgerInput {
    #[serde(default)]
    repro_command: Option<String>,
    #[serde(default)]
    hypotheses: Option<Vec<DebugHypothesis>>,
    #[serde(default)]
    root_cause: Option<String>,
    #[serde(default)]
    probe_files: Option<Vec<String>>,
    #[serde(default)]
    probes_cleaned: Option<bool>,
    #[serde(default)]
    repro_verified_fixed: Option<bool>,
}

#[derive(Default)]
struct DebugProtocolState {
    repro_command: Option<String>,
    hypotheses: Vec<DebugHypothesis>,
    root_cause: Option<String>,
    probe_files: Vec<String>,
    probes_cleaned: bool,
    repro_verified_fixed: bool,
    observed_code_edit: bool,
    settle_reminders_used: usize,
}

impl DebugProtocolState {
    fn is_initialized(&self) -> bool {
        self.repro_command
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty())
            || !self.hypotheses.is_empty()
    }

    fn apply_update(&mut self, input: DebugLedgerInput) {
        if let Some(cmd) = input.repro_command {
            let trimmed = cmd.trim().to_string();
            self.repro_command = (!trimmed.is_empty()).then_some(trimmed);
        }
        if let Some(hyps) = input.hypotheses {
            self.hypotheses = hyps;
        }
        if let Some(rc) = input.root_cause {
            let trimmed = rc.trim().to_string();
            self.root_cause = (!trimmed.is_empty()).then_some(trimmed);
        }
        if let Some(probes) = input.probe_files {
            self.probe_files = probes
                .into_iter()
                .map(|p| p.trim().to_string())
                .filter(|p| !p.is_empty())
                .collect();
            if !self.probe_files.is_empty() && input.probes_cleaned.is_none() {
                self.probes_cleaned = false;
            }
        }
        if let Some(cleaned) = input.probes_cleaned {
            self.probes_cleaned = cleaned;
        }
        if let Some(verified) = input.repro_verified_fixed {
            self.repro_verified_fixed = verified;
        }
    }

    fn render_summary(&self) -> String {
        let mut lines = Vec::new();
        lines.push(format!(
            "Repro: {}",
            self.repro_command.as_deref().unwrap_or("(not recorded)")
        ));
        if self.hypotheses.is_empty() {
            lines.push("Hypotheses: (none)".into());
        } else {
            lines.push("Hypotheses:".into());
            for h in &self.hypotheses {
                let status = match h.status {
                    HypothesisStatus::Pending => "pending",
                    HypothesisStatus::Confirmed => "CONFIRMED",
                    HypothesisStatus::Refuted => "REFUTED",
                };
                if let Some(ev) = h.evidence.as_deref().filter(|s| !s.trim().is_empty()) {
                    lines.push(format!("- [{}] ({}) {} — {}", h.id, status, h.statement, ev));
                } else {
                    lines.push(format!("- [{}] ({}) {}", h.id, status, h.statement));
                }
            }
        }
        if let Some(rc) = &self.root_cause {
            lines.push(format!("Root cause: {rc}"));
        }
        if !self.probe_files.is_empty() {
            lines.push(format!(
                "Probe files ({}): {}",
                if self.probes_cleaned { "cleaned" } else { "uncleaned" },
                self.probe_files.join(", ")
            ));
        }
        lines.push(format!("Repro verified fixed: {}", self.repro_verified_fixed));
        lines.join("\n")
    }

    fn compaction_guidance(&self) -> Option<String> {
        if !self.is_initialized() && self.root_cause.is_none() {
            return None;
        }
        Some(format!(
            "This session is in `debug` mode. Preserve the reproduction command, every REFUTED hypothesis (so the agent does NOT retry disproven theories), any confirmed root cause, and uncleaned temporary probe files verbatim:\n{}",
            self.render_summary()
        ))
    }
}

struct DebugLedgerTool {
    state: Arc<Mutex<DebugProtocolState>>,
}

#[async_trait]
impl KernelTool for DebugLedgerTool {
    fn name(&self) -> &str {
        DEBUG_LEDGER_TOOL
    }

    fn description(&self) -> String {
        "Record or update the structured debugging ledger (reproduction command, falsifiable hypotheses & their status, confirmed root cause, temporary probe files, and fix verification state). Call before editing code in `debug` mode.".to_string()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "reproCommand": {
                    "type": "string",
                    "description": "Deterministic command or steps that reproduce the bug."
                },
                "hypotheses": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "id": { "type": "string" },
                            "statement": { "type": "string" },
                            "status": { "type": "string", "enum": ["pending", "confirmed", "refuted"] },
                            "evidence": { "type": "string" }
                        },
                        "required": ["id", "statement"],
                        "additionalProperties": false
                    }
                },
                "rootCause": {
                    "type": "string",
                    "description": "Confirmed root cause backed by observed evidence."
                },
                "probeFiles": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Files containing temporary debug logs or instrumentation probes."
                },
                "probesCleaned": {
                    "type": "boolean",
                    "description": "Set true after removing all temporary probes from probeFiles."
                },
                "reproVerifiedFixed": {
                    "type": "boolean",
                    "description": "Set true after re-running reproCommand and confirming the bug is resolved."
                }
            },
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
        "Update DebugLedger".to_string()
    }

    async fn execute(
        &self,
        input: Value,
        _ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let parsed: DebugLedgerInput = serde_json::from_value(input)
            .map_err(|e| ToolError::InvalidInput(format!("invalid DebugLedger input: {e}")))?;

        let summary = {
            let mut guard = self
                .state
                .lock()
                .map_err(|e| ToolError::Execution(format!("DebugLedger lock poisoned: {e}")))?;
            guard.apply_update(parsed);
            guard.render_summary()
        };

        Ok(ToolOutput {
            content_for_llm: format!("DebugLedger updated:\n{summary}"),
            structured_result: Some(json!({ "summary": summary })),
            ..Default::default()
        })
    }
}

/// Lifecycle extension enforcing the scientific debugging protocol in `DebugPreset`.
pub struct DebugProtocolExtension {
    state: Arc<Mutex<DebugProtocolState>>,
}

impl DebugProtocolExtension {
    pub fn new() -> Self {
        Self {
            state: Arc::new(Mutex::new(DebugProtocolState::default())),
        }
    }
}

impl Default for DebugProtocolExtension {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl KernelExtension for DebugProtocolExtension {
    fn id(&self) -> &str {
        "flint.debug_protocol"
    }

    async fn on_mount(&self, ctx: &ExtensionMountCtx<'_>) -> Result<(), String> {
        ctx.register_tool(Arc::new(DebugLedgerTool {
            state: Arc::clone(&self.state),
        }));
        Ok(())
    }

    async fn before_tool_call(
        &self,
        tool_name: &str,
        _call_id: &str,
        _args: &Value,
    ) -> ToolCallDecision {
        let is_code_mutation = matches!(
            tool_name.to_ascii_lowercase().as_str(),
            "edit" | "write" | "delete"
        );
        if !is_code_mutation {
            return ToolCallDecision::Allow;
        }
        let initialized = self
            .state
            .lock()
            .map(|g| g.is_initialized())
            .unwrap_or(true);
        if !initialized {
            return ToolCallDecision::Deny(format!(
                "DebugProtocol: call `{DEBUG_LEDGER_TOOL}` first to record a reproduction command or at least one testable hypothesis before modifying files with `{tool_name}`."
            ));
        }
        ToolCallDecision::Allow
    }

    async fn after_tool_execution(
        &self,
        tool_name: &str,
        _call_id: &str,
        _args: &Value,
        may_write_files: bool,
        output: &mut ToolOutput,
    ) {
        if output.is_error {
            return;
        }
        let is_file_edit = may_write_files
            || matches!(
                tool_name.to_ascii_lowercase().as_str(),
                "edit" | "write" | "delete"
            );
        if is_file_edit && !tool_name.eq_ignore_ascii_case(DEBUG_LEDGER_TOOL) {
            if let Ok(mut guard) = self.state.lock() {
                guard.observed_code_edit = true;
                // Any fresh code edit invalidates prior fix verification until re-confirmed.
                guard.repro_verified_fixed = false;
            }
        }
    }

    async fn after_turn(
        &self,
        _turn_id: &str,
        _reply_text: &str,
        _round_index: u64,
    ) -> AfterTurnDecision {
        let Ok(mut guard) = self.state.lock() else {
            return AfterTurnDecision::Settle;
        };
        if !guard.observed_code_edit || guard.settle_reminders_used >= MAX_DEBUG_SETTLE_REMINDERS {
            return AfterTurnDecision::Settle;
        }

        let mut missing = Vec::new();
        if !guard.probe_files.is_empty() && !guard.probes_cleaned {
            missing.push(format!(
                "Temporary debug probe files have not been marked cleaned: {} (remove probes and set `probesCleaned: true` in `{DEBUG_LEDGER_TOOL}`).",
                guard.probe_files.join(", ")
            ));
        }
        if guard.repro_command.is_some() && !guard.repro_verified_fixed {
            missing.push(format!(
                "Re-run the recorded reproduction command (`{}`) after your latest edit and set `reproVerifiedFixed: true` in `{DEBUG_LEDGER_TOOL}` once passing.",
                guard.repro_command.as_deref().unwrap_or("")
            ));
        }

        if missing.is_empty() {
            return AfterTurnDecision::Settle;
        }

        guard.settle_reminders_used += 1;
        AfterTurnDecision::ContinueWithFeedback(format!(
            "[DebugProtocol check {}/{}]\n{}",
            guard.settle_reminders_used,
            MAX_DEBUG_SETTLE_REMINDERS,
            missing.join("\n")
        ))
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
pub struct DebugPreset {
    options: StandardPresetOptions,
}

impl DebugPreset {
    pub fn new() -> Self {
        Self::with_options(StandardPresetOptions::default())
    }

    pub fn with_options(options: StandardPresetOptions) -> Self {
        Self { options }
    }
}

#[async_trait]
impl HarnessPreset for DebugPreset {
    fn info(&self) -> HarnessPresetInfo {
        HarnessPresetInfo {
            id: "debug".to_string(),
            name: "Debug".to_string(),
            description: "科学排障模式：先登记复现与假设再动手取证，定位根因后做最小修复并跑回归验收，杜绝盲猜乱改，适合疑难 Bug 与偶发问题排查。".to_string(),
            readonly: false,
            editable_transcript_projection: false,
        }
    }

    fn base_system_prompt(&self, _session: &KernelSession) -> String {
        DEBUG_SYSTEM_PROMPT.to_string()
    }

    fn build_tools(&self, session: &KernelSession) -> Vec<Arc<dyn KernelTool>> {
        StandardPreset::with_options(self.options.clone()).build_tools(session)
    }

    fn build_extensions(&self, session: &KernelSession) -> Vec<Arc<dyn KernelExtension>> {
        let mut exts = StandardPreset::with_options(self.options.clone()).build_extensions(session);
        exts.push(Arc::new(DebugProtocolExtension::new()));
        exts
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::preset::HarnessRegistry;
    use flint_kernel::{invoke_registered_tool, HostPorts, KernelConfig};
    use tokio_util::sync::CancellationToken;

    #[tokio::test]
    async fn debug_protocol_blocks_blind_edits_until_ledger_initialized_and_steers_settlement() {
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
        reg.apply_to_session(&mut session, "debug").await.unwrap();
        assert_eq!(session.preset_id(), "debug");
        assert!(session.tools().get(DEBUG_LEDGER_TOOL).is_some());

        // 1. Blind Write before logging repro/hypothesis MUST be denied.
        let blocked = invoke_registered_tool(
            "Write",
            "Write",
            "c1",
            json!({ "path": "a.txt", "content": "guess" }),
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
        assert!(blocked.is_error);
        assert!(blocked.content_for_llm.contains("DebugProtocol"));
        assert!(!dir.path().join("a.txt").exists());

        // 2. Register repro + hypotheses via DebugLedger.
        let logged = invoke_registered_tool(
            DEBUG_LEDGER_TOOL,
            DEBUG_LEDGER_TOOL,
            "c2",
            json!({
                "reproCommand": "cargo test bug_repro",
                "hypotheses": [
                    { "id": "H1", "statement": "off-by-one in parser", "status": "refuted", "evidence": "checked index" },
                    { "id": "H2", "statement": "missing mutex unlock", "status": "confirmed" }
                ],
                "probeFiles": ["src/debug_probe.rs"]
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
        assert!(!logged.is_error);

        // 3. Now Write is permitted.
        let ok_write = invoke_registered_tool(
            "Write",
            "Write",
            "c3",
            json!({ "path": "a.txt", "content": "fix" }),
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
        assert!(!ok_write.is_error);
        assert!(dir.path().join("a.txt").exists());

        // 4. Compaction preserves refuted hypotheses and repro command.
        let directive = session
            .extensions()
            .run_before_compaction(40_000, "auto")
            .await;
        let guidance = directive.custom_guidance.expect("expected debug compaction guidance");
        assert!(guidance.contains("off-by-one in parser"));
        assert!(guidance.contains("REFUTED"));
        assert!(guidance.contains("cargo test bug_repro"));
    }

    #[tokio::test]
    async fn debug_protocol_requires_repro_verification_and_probe_cleanup_after_edit() {
        let ext = DebugProtocolExtension::new();
        {
            let mut guard = ext.state.lock().unwrap();
            guard.repro_command = Some("pytest tests/test_bug.py".into());
            guard.probe_files = vec!["tmp_probe.py".into()];
            guard.observed_code_edit = true;
        }

        let d1 = ext.after_turn("t1", "fixed it", 1).await;
        match d1 {
            AfterTurnDecision::ContinueWithFeedback(msg) => {
                assert!(msg.contains("tmp_probe.py"));
                assert!(msg.contains("pytest tests/test_bug.py"));
            }
            other => panic!("expected ContinueWithFeedback, got {other:?}"),
        }

        {
            let mut guard = ext.state.lock().unwrap();
            guard.probes_cleaned = true;
            guard.repro_verified_fixed = true;
        }
        assert!(matches!(
            ext.after_turn("t1", "verified and cleaned", 2).await,
            AfterTurnDecision::Settle
        ));
    }
}
