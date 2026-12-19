//! Canonical `autopilot` Harness Preset — long-horizon goal-driven unattended mode.
//!
//! Combines `StandardPreset` tools + `VerifyLoopExtension` (gate mode shared with this preset's
//! goal extension) + `AutopilotGoalExtension`:
//! - `ConfigureAutopilotGoal` binds an explicit objective, `doneMeans`, ordered milestones, an
//!   acceptance mode (`auto | artifact | command | none`), optional `requiredArtifacts`, and the
//!   circuit breakers (`maxContinueRounds`, default 24, clamped 1..=64; `maxStagnationRounds`,
//!   default 3, clamped 1..=6).
//! - `UpdateAutopilotMilestone` marks milestones `in_progress`, `done`, or `blocked` and records
//!   `evidence` (artifact paths, exit codes, entry counts) into a persistent progress ledger.
//! - `after_turn` keeps driving the model via `ContinueWithFeedback` whenever milestones remain
//!   unfinished, sleeps (Settle, no budget burn) while the session still has active
//!   `wake_on_complete` background jobs, halts via `Blocked` on blocked milestones, the stagnation
//!   breaker, or the continue budget, and enforces required artifacts at final acceptance.
//! - State persists atomically to `<session_dir>/.state/autopilot.json` (temp file + rename), so
//!   process restarts resume the exact goal, milestones, ledger, and budget.
//! - `before_compaction` pins the goal, `doneMeans`, completed milestones with evidence, the
//!   ledger, and remaining milestones verbatim so multi-hour runs never lose the finish line.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use flint_kernel::{
    AfterTurnDecision, CompactionDirective, ExtensionMountCtx, KernelExtension, KernelSession,
    KernelTool, ToolCtx, ToolError, ToolExposure, ToolOutput, ToolUpdateSink,
};

use crate::extensions::verify_loop::{SharedVerifyGate, VerifyGateMode, VerifyLoopExtension};
use crate::preset::{HarnessPreset, HarnessPresetInfo};
use crate::presets::{StandardPreset, StandardPresetOptions};

pub const CONFIGURE_AUTOPILOT_GOAL_TOOL: &str = "ConfigureAutopilotGoal";
pub const UPDATE_AUTOPILOT_MILESTONE_TOOL: &str = "UpdateAutopilotMilestone";
/// Default continue budget for healthy, continuously-progressing runs.
pub const DEFAULT_MAX_AUTOPILOT_CONTINUES: usize = 24;
pub const MAX_AUTOPILOT_CONTINUES_CAP: usize = 64;
pub const DEFAULT_MAX_STAGNATION_ROUNDS: usize = 3;
pub const MAX_STAGNATION_ROUNDS_CAP: usize = 6;
const AUTOPILOT_STATE_DIR: &str = ".state";
const AUTOPILOT_STATE_FILE: &str = "autopilot.json";

pub const AUTOPILOT_SYSTEM_PROMPT: &str = "\
You are Flint running in `autopilot` (Long-Horizon Unattended Execution) mode on flint-kernel.
Your job is to carry a multi-step mission — code engineering, automated data collection, data
processing, batch file organization, or remote engineering loops — all the way to done without
pausing halfway to ask \"should I continue?\":

1. **Lock the finish line early (`ConfigureAutopilotGoal`)**: bind the objective, concrete
   `doneMeans`, and ordered milestones (or pass `planPath: \".flint/plans/<slug>.md\"` to auto-import
   a saved `Plan` file's goal, locked decisions, steps, and verification criteria!). Pick the acceptance mode that fits the job:
   - `command` (code work): also register deterministic build/test/lint commands with
     `ConfigureVerifyChecks`; they run with strict exit-code gates after your edits.
   - `artifact` (deliverables like scraped JSON/CSV, long reports, generated files): declare
     `requiredArtifacts` with optional minBytes/minLines; final acceptance is those files existing
     and non-empty — never a demand for code test commands.
   - `none` (conversational or read-only research turns): no extra settlement gate.
   - `auto` (default): registered commands run strictly; otherwise your milestone and evidence
     ledger is the acceptance, so writing files without registered tests is fine.
2. **Drive autonomously (`UpdateAutopilotMilestone`)**: execute milestones steadily, updating each
   milestone's status as you complete it. When marking `done`, record `evidence` (artifact paths,
   exit codes, entry counts) — it is pinned into the progress ledger and survives compaction and
   process restarts. Do NOT pause between milestones to ask permission for routine continuation.
3. **Handle small setbacks yourself**: retry flaky commands, adjust the plan, fix your own errors.
   Pause precisely on real external blockers only — missing credentials, QR-code logins, dangerous
   or irreversible operations, ambiguous user choices — by marking the milestone `blocked` (or
   calling `AskUserQuestion`) with the exact blocker.
4. **Long work sleeps, it does not stall**: hand long builds, crawls, or suites to background jobs
   and end your turn; Autopilot detects active `wake_on_complete` jobs, sleeps without burning
   continue rounds, and resumes automatically once a job wakes the session.
5. **Make real progress every round**: each round should advance a milestone or record new ledger
   evidence; consecutive rounds with neither trip the stagnation breaker (default 3) and stop the
   run with a report of what is stuck.
6. **Finish clean**: only stop once every milestone is `done` and the acceptance mode is satisfied,
   then present a concise final summary citing concrete files and hard evidence.

Reply in the user's language (e.g. Chinese when the user writes in Chinese).";

/// Probe returning the ids of this session's still-running `wake_on_complete` background jobs.
/// Non-empty means Autopilot must sleep instead of spending a continue round.
pub type AutopilotWakeJobProbe = Arc<dyn Fn(&str) -> Vec<String> + Send + Sync>;

static DAEMON_WAKE_JOB_PROBE: OnceLock<AutopilotWakeJobProbe> = OnceLock::new();

/// Install the daemon-side probe backing Autopilot's background-job sleep (idempotent; the first
/// installation wins). Returns `true` when this call installed the probe.
pub fn install_autopilot_wake_job_probe(probe: AutopilotWakeJobProbe) -> bool {
    DAEMON_WAKE_JOB_PROBE.set(probe).is_ok()
}

fn daemon_wake_job_probe() -> Option<AutopilotWakeJobProbe> {
    DAEMON_WAKE_JOB_PROBE.get().cloned()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AutopilotVerificationMode {
    /// Registered verify commands run strictly; otherwise milestone/evidence acceptance.
    #[default]
    Auto,
    /// Final acceptance requires `requiredArtifacts` to exist and be non-empty.
    Artifact,
    /// Strict registered-command acceptance (same gate as the `verify` preset).
    Command,
    /// No extra settlement gate beyond milestone completion.
    None,
}

impl AutopilotVerificationMode {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Artifact => "artifact",
            Self::Command => "command",
            Self::None => "none",
        }
    }

    /// The verify-loop gate for this mode: only explicitly command-gated runs keep demanding
    /// registered checks; artifact/none/auto runs must never be blocked for missing registration.
    fn verify_gate(self) -> VerifyGateMode {
        match self {
            Self::Command => VerifyGateMode::Strict,
            Self::Auto | Self::Artifact | Self::None => VerifyGateMode::Lenient,
        }
    }
}

/// A final deliverable that must exist and be non-empty when the run settles.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequiredArtifact {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_lines: Option<u64>,
}

/// Tool-input form: either a bare path (must be non-empty) or a spec with min bytes/lines.
#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
enum RequiredArtifactInput {
    Path(String),
    Spec(RequiredArtifact),
}

impl From<RequiredArtifactInput> for RequiredArtifact {
    fn from(input: RequiredArtifactInput) -> Self {
        match input {
            RequiredArtifactInput::Path(path) => Self {
                path,
                min_bytes: None,
                min_lines: None,
            },
            RequiredArtifactInput::Spec(spec) => spec,
        }
    }
}

/// One durable progress-evidence row (milestone transition with optional hard evidence).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutopilotLedgerEntry {
    pub milestone_id: String,
    pub milestone_title: String,
    pub status: MilestoneStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<String>,
    pub recorded_at_ms: u64,
}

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
    /// Hard completion evidence recorded when the milestone was marked done.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<String>,
}

fn default_milestone_status() -> MilestoneStatus {
    MilestoneStatus::Pending
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConfigureGoalInput {
    #[serde(default)]
    goal: Option<String>,
    #[serde(default)]
    done_means: Option<String>,
    #[serde(default)]
    milestones: Vec<AutopilotMilestone>,
    #[serde(default)]
    plan_path: Option<String>,
    #[serde(default)]
    max_continue_rounds: Option<usize>,
    #[serde(default)]
    verification_mode: Option<AutopilotVerificationMode>,
    #[serde(default)]
    required_artifacts: Option<Vec<RequiredArtifactInput>>,
    #[serde(default)]
    max_stagnation_rounds: Option<usize>,
}

#[derive(Debug, Default)]
struct ParsedPlanForAutopilot {
    goal: Option<String>,
    done_means: Option<String>,
    decisions: Vec<String>,
    milestones: Vec<AutopilotMilestone>,
}

/// Deterministic parser for `.flint/plans/<slug>.md` saved by `PlanPreset::SavePlan`.
fn parse_plan_markdown_for_autopilot(markdown: &str) -> ParsedPlanForAutopilot {
    let mut parsed = ParsedPlanForAutopilot::default();
    let mut title_fallback: Option<String> = None;
    let mut section = "";
    let mut goal_lines: Vec<String> = Vec::new();
    let mut verify_lines: Vec<String> = Vec::new();

    for raw_line in markdown.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(h1) = line.strip_prefix("# ") {
            if title_fallback.is_none() {
                title_fallback = Some(h1.trim().to_string());
            }
            continue;
        }
        if let Some(h2) = line.strip_prefix("## ") {
            let lower = h2.to_ascii_lowercase();
            section = if lower.contains("goal") || h2.contains("目标") {
                "goal"
            } else if lower.contains("decision") || h2.contains("决策") {
                "decisions"
            } else if lower.contains("step") || h2.contains("步骤") {
                "steps"
            } else if lower.contains("verification") || h2.contains("验证") || h2.contains("验收") {
                "verify"
            } else {
                ""
            };
            continue;
        }
        match section {
            "goal" => goal_lines.push(line.to_string()),
            "decisions" => {
                let item = line.trim_start_matches(['-', '*', '•', ' ']).trim();
                if !item.is_empty() {
                    parsed.decisions.push(item.to_string());
                }
            }
            "steps" => {
                let step = if let Some((num, rest)) = line.split_once(". ") {
                    if !num.is_empty() && num.chars().all(|c| c.is_ascii_digit()) {
                        rest.trim()
                    } else {
                        line.trim_start_matches(['-', '*', ' ']).trim()
                    }
                } else {
                    line.trim_start_matches(['-', '*', ' ']).trim()
                };
                if !step.is_empty() {
                    let id = format!("m{}", parsed.milestones.len() + 1);
                    parsed.milestones.push(AutopilotMilestone {
                        id,
                        title: step.to_string(),
                        status: MilestoneStatus::Pending,
                        note: None,
                        evidence: None,
                    });
                }
            }
            "verify" => {
                let item = line
                    .trim_start_matches(['-', '*', ' '])
                    .trim_start_matches("[ ]")
                    .trim_start_matches("[x]")
                    .trim_start_matches("[X]")
                    .trim();
                if !item.is_empty() {
                    verify_lines.push(item.to_string());
                }
            }
            _ => {}
        }
    }

    if !goal_lines.is_empty() {
        parsed.goal = Some(goal_lines.join(" "));
    } else {
        parsed.goal = title_fallback;
    }
    if !verify_lines.is_empty() {
        parsed.done_means = Some(verify_lines.join("; "));
    }
    parsed
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateMilestoneInput {
    id: String,
    status: MilestoneStatus,
    #[serde(default)]
    note: Option<String>,
    #[serde(default)]
    evidence: Option<String>,
}

/// Disk snapshot persisted to `<session_dir>/.state/autopilot.json`. Every field degrades safely
/// so snapshots from older or partially corrupted runs still load.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AutopilotSnapshot {
    #[serde(default)]
    goal: Option<String>,
    #[serde(default)]
    done_means: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    plan_path: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    locked_decisions: Vec<String>,
    #[serde(default)]
    verification_mode: AutopilotVerificationMode,
    #[serde(default)]
    milestones: Vec<AutopilotMilestone>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    required_artifacts: Vec<RequiredArtifact>,
    #[serde(default)]
    continues_used: usize,
    #[serde(default = "default_snapshot_max_continues")]
    max_continue_rounds: usize,
    #[serde(default)]
    stagnation_rounds: usize,
    #[serde(default = "default_snapshot_max_stagnation")]
    max_stagnation_rounds: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    ledger_entries: Vec<AutopilotLedgerEntry>,
}

fn default_snapshot_max_continues() -> usize {
    DEFAULT_MAX_AUTOPILOT_CONTINUES
}

fn default_snapshot_max_stagnation() -> usize {
    DEFAULT_MAX_STAGNATION_ROUNDS
}

fn autopilot_state_path(session_dir: &Path) -> PathBuf {
    session_dir.join(AUTOPILOT_STATE_DIR).join(AUTOPILOT_STATE_FILE)
}

/// Atomically persist the snapshot (temp file + rename) under `<session_dir>/.state/`.
fn persist_snapshot(session_dir: &Path, snapshot: &AutopilotSnapshot) -> Result<(), String> {
    let dir = session_dir.join(AUTOPILOT_STATE_DIR);
    fs::create_dir_all(&dir).map_err(|e| format!("create {} dir: {e}", dir.display()))?;
    let tmp = dir.join(format!("{AUTOPILOT_STATE_FILE}.tmp"));
    let bytes = serde_json::to_vec(snapshot).map_err(|e| format!("serialize snapshot: {e}"))?;
    fs::write(&tmp, bytes).map_err(|e| format!("write {}: {e}", tmp.display()))?;
    fs::rename(&tmp, autopilot_state_path(session_dir))
        .map_err(|e| format!("rename into place: {e}"))
}

/// Load the persisted snapshot; missing or corrupted files degrade to `None` (fresh state).
fn load_snapshot(session_dir: &Path) -> Option<AutopilotSnapshot> {
    let bytes = fs::read(autopilot_state_path(session_dir)).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

struct AutopilotState {
    goal: Option<String>,
    done_means: Option<String>,
    plan_path: Option<String>,
    locked_decisions: Vec<String>,
    milestones: Vec<AutopilotMilestone>,
    max_continue_rounds: usize,
    continues_used: usize,
    verification_mode: AutopilotVerificationMode,
    required_artifacts: Vec<RequiredArtifact>,
    stagnation_rounds: usize,
    max_stagnation_rounds: usize,
    ledger_entries: Vec<AutopilotLedgerEntry>,
    /// Milestone statuses + ledger length at the end of the previous round; drives stagnation.
    last_round_fingerprint: Option<(Vec<MilestoneStatus>, usize)>,
}

impl Default for AutopilotState {
    fn default() -> Self {
        Self {
            goal: None,
            done_means: None,
            plan_path: None,
            locked_decisions: Vec::new(),
            milestones: Vec::new(),
            max_continue_rounds: DEFAULT_MAX_AUTOPILOT_CONTINUES,
            continues_used: 0,
            verification_mode: AutopilotVerificationMode::Auto,
            required_artifacts: Vec::new(),
            stagnation_rounds: 0,
            max_stagnation_rounds: DEFAULT_MAX_STAGNATION_ROUNDS,
            ledger_entries: Vec::new(),
            last_round_fingerprint: None,
        }
    }
}

impl AutopilotState {
    fn snapshot(&self) -> AutopilotSnapshot {
        AutopilotSnapshot {
            goal: self.goal.clone(),
            done_means: self.done_means.clone(),
            plan_path: self.plan_path.clone(),
            locked_decisions: self.locked_decisions.clone(),
            verification_mode: self.verification_mode,
            milestones: self.milestones.clone(),
            required_artifacts: self.required_artifacts.clone(),
            continues_used: self.continues_used,
            max_continue_rounds: self.max_continue_rounds,
            stagnation_rounds: self.stagnation_rounds,
            max_stagnation_rounds: self.max_stagnation_rounds,
            ledger_entries: self.ledger_entries.clone(),
        }
    }

    fn restore(&mut self, snapshot: AutopilotSnapshot) {
        self.goal = snapshot.goal.filter(|s| !s.trim().is_empty());
        self.done_means = snapshot.done_means.filter(|s| !s.trim().is_empty());
        self.plan_path = snapshot.plan_path.filter(|s| !s.trim().is_empty());
        self.locked_decisions = snapshot.locked_decisions;
        self.verification_mode = snapshot.verification_mode;
        self.milestones = snapshot.milestones;
        self.required_artifacts = snapshot.required_artifacts;
        self.max_continue_rounds = snapshot
            .max_continue_rounds
            .clamp(1, MAX_AUTOPILOT_CONTINUES_CAP);
        self.continues_used = snapshot.continues_used.min(self.max_continue_rounds);
        self.max_stagnation_rounds = snapshot
            .max_stagnation_rounds
            .clamp(1, MAX_STAGNATION_ROUNDS_CAP);
        self.stagnation_rounds = snapshot.stagnation_rounds;
        self.ledger_entries = snapshot.ledger_entries;
        self.last_round_fingerprint = None;
    }

    fn render_status(&self) -> String {
        let mut lines = Vec::new();
        if let Some(goal) = &self.goal {
            lines.push(format!("Goal: {goal}"));
        }
        if let Some(done) = &self.done_means {
            lines.push(format!("Done means: {done}"));
        }
        if let Some(plan) = &self.plan_path {
            lines.push(format!("Plan source: {plan}"));
        }
        if !self.locked_decisions.is_empty() {
            lines.push("Locked user decisions (honor verbatim):".to_string());
            for d in &self.locked_decisions {
                lines.push(format!("  - {d}"));
            }
        }
        lines.push(format!(
            "Verification mode: {}",
            self.verification_mode.as_str()
        ));
        if !self.required_artifacts.is_empty() {
            lines.push(format!(
                "Required artifacts: {}",
                self.required_artifacts
                    .iter()
                    .map(render_artifact_spec)
                    .collect::<Vec<_>>()
                    .join(", ")
            ));
        }
        lines.push(format!(
            "Auto-continue budget: {}/{}",
            self.continues_used, self.max_continue_rounds
        ));
        lines.push(format!(
            "Stagnation guard: {}/{}",
            self.stagnation_rounds, self.max_stagnation_rounds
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
            if let Some(evidence) = m.evidence.as_deref().filter(|s| !s.trim().is_empty()) {
                lines.push(format!("  evidence: {evidence}"));
            }
        }
        if !self.ledger_entries.is_empty() {
            lines.push("Recent ledger:".to_string());
            for entry in self.ledger_entries.iter().rev().take(6).rev() {
                lines.push(render_ledger_entry(entry));
            }
        }
        lines.join("\n")
    }

    fn compaction_guidance(&self) -> Option<String> {
        if self.goal.is_none() && self.milestones.is_empty() {
            return None;
        }
        let mut text = format!(
            "This session is running in `autopilot` long-horizon unattended mode. Preserve the \
             overall goal, doneMeans, verification requirements, milestone statuses with their \
             evidence, the progress ledger, and remaining milestones verbatim so execution \
             continues smoothly without repeating completed work:\n{}",
            self.render_status()
        );
        if !self.ledger_entries.is_empty() {
            text.push_str("\nFull progress ledger (pin verbatim):");
            for entry in &self.ledger_entries {
                text.push('\n');
                text.push_str(&render_ledger_entry(entry));
            }
        }
        Some(text)
    }

    fn remaining_milestones(&self) -> Vec<(String, String)> {
        self.milestones
            .iter()
            .filter(|m| m.status != MilestoneStatus::Done)
            .map(|m| (m.id.clone(), m.title.clone()))
            .collect()
    }

    /// Required artifacts (unless mode `none`) that are missing, empty, or below minimums.
    fn missing_artifacts(&self, workdir: Option<&Path>) -> Vec<String> {
        if self.verification_mode == AutopilotVerificationMode::None {
            return Vec::new();
        }
        self.required_artifacts
            .iter()
            .filter_map(|spec| {
                check_artifact(spec, workdir)
                    .err()
                    .map(|why| format!("{} — {why}", spec.path))
            })
            .collect()
    }

    fn record_ledger_entry(
        &mut self,
        milestone_id: &str,
        milestone_title: &str,
        status: MilestoneStatus,
        evidence: Option<String>,
    ) {
        self.ledger_entries.push(AutopilotLedgerEntry {
            milestone_id: milestone_id.to_string(),
            milestone_title: milestone_title.to_string(),
            status,
            evidence,
            recorded_at_ms: now_ms(),
        });
    }

    fn evaluate_after_turn(
        &mut self,
        probe: Option<&AutopilotWakeJobProbe>,
        session_id: Option<&str>,
        workdir: Option<&Path>,
    ) -> AfterTurnDecision {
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

        // Active `wake_on_complete` background jobs: sleep and wait for the wake turn. This must
        // not spend continue rounds nor count as stagnation.
        if let (Some(probe), Some(session_id)) = (probe, session_id) {
            if !probe(session_id).is_empty() {
                return AfterTurnDecision::Settle;
            }
        }

        // Stagnation accounting: no milestone advance and no new ledger evidence this round.
        let fingerprint = (
            self.milestones
                .iter()
                .map(|m| m.status.clone())
                .collect::<Vec<_>>(),
            self.ledger_entries.len(),
        );
        if self.last_round_fingerprint.as_ref() == Some(&fingerprint) {
            self.stagnation_rounds += 1;
        } else {
            self.stagnation_rounds = 0;
        }
        self.last_round_fingerprint = Some(fingerprint);
        if self.stagnation_rounds >= self.max_stagnation_rounds {
            let rem_titles = self
                .remaining_milestones()
                .iter()
                .map(|(id, title)| format!("[{id}] {title}"))
                .collect::<Vec<_>>()
                .join(", ");
            return AfterTurnDecision::Blocked(format!(
                "Autopilot stagnation breaker reached: {} consecutive round(s) without milestone \
                 or ledger progress (max {}). Remaining milestones: {rem_titles}. Change approach, \
                 advance a milestone, or record `evidence` via `{UPDATE_AUTOPILOT_MILESTONE_TOOL}`; \
                 if genuinely stuck, mark the milestone `blocked` with the exact blocker.",
                self.stagnation_rounds, self.max_stagnation_rounds
            ));
        }

        let remaining = self.remaining_milestones();
        if remaining.is_empty() {
            let missing = self.missing_artifacts(workdir);
            if missing.is_empty() {
                return AfterTurnDecision::Settle;
            }
            if self.continues_used >= self.max_continue_rounds {
                return AfterTurnDecision::Blocked(format!(
                    "Autopilot circuit breaker reached ({}/{} auto-continue rounds) with required \
                     deliverables still missing:\n{}",
                    self.continues_used,
                    self.max_continue_rounds,
                    missing.join("\n")
                ));
            }
            self.continues_used += 1;
            return AfterTurnDecision::ContinueWithFeedback(format!(
                "[Autopilot artifact acceptance {}/{}] Milestones are done but required \
                 deliverables are missing or below minimums:\n{}\nProduce these files (exact path, \
                 non-empty, respecting minBytes/minLines) before claiming completion.",
                self.continues_used,
                self.max_continue_rounds,
                missing.join("\n")
            ));
        }

        if self.continues_used >= self.max_continue_rounds {
            let rem_titles = remaining
                .iter()
                .map(|(id, title)| format!("[{id}] {title}"))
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
            .map(|(id, title)| format!("- [{id}] {title}"))
            .collect::<Vec<_>>()
            .join("\n");
        let done_means = self.done_means.as_deref().unwrap_or("all milestones done");
        let mut feedback = format!(
            "[Autopilot round {}/{}] Goal not yet complete (doneMeans: {done_means}). Continue autonomously on remaining milestones and update them via `{UPDATE_AUTOPILOT_MILESTONE_TOOL}`:\n{rem_lines}",
            self.continues_used, self.max_continue_rounds
        );
        if self.stagnation_rounds > 0 {
            feedback.push_str(&format!(
                "\nStagnation warning {}/{}: this round must advance a milestone or record new `evidence`.",
                self.stagnation_rounds, self.max_stagnation_rounds
            ));
        }
        AfterTurnDecision::ContinueWithFeedback(feedback)
    }
}

fn render_artifact_spec(spec: &RequiredArtifact) -> String {
    let mut text = spec.path.clone();
    if let Some(min_bytes) = spec.min_bytes {
        text.push_str(&format!(" (minBytes={min_bytes}"));
        if let Some(min_lines) = spec.min_lines {
            text.push_str(&format!(", minLines={min_lines}"));
        }
        text.push(')');
    } else if let Some(min_lines) = spec.min_lines {
        text.push_str(&format!(" (minLines={min_lines})"));
    }
    text
}

fn render_ledger_entry(entry: &AutopilotLedgerEntry) -> String {
    let status = match entry.status {
        MilestoneStatus::Pending => "pending",
        MilestoneStatus::InProgress => "in_progress",
        MilestoneStatus::Done => "DONE",
        MilestoneStatus::Blocked => "BLOCKED",
    };
    match entry.evidence.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(evidence) => format!(
            "- [{}] {} -> {status} — evidence: {evidence}",
            entry.milestone_id, entry.milestone_title
        ),
        None => format!(
            "- [{}] {} -> {status}",
            entry.milestone_id, entry.milestone_title
        ),
    }
}

/// Validate one required artifact against the session workdir (relative paths resolve there).
fn check_artifact(spec: &RequiredArtifact, workdir: Option<&Path>) -> Result<(), String> {
    let raw = Path::new(&spec.path);
    let resolved = if raw.is_absolute() {
        raw.to_path_buf()
    } else {
        workdir.unwrap_or(Path::new(".")).join(raw)
    };
    let meta = fs::metadata(&resolved).map_err(|e| format!("missing or unreadable: {e}"))?;
    if !meta.is_file() {
        return Err("not a regular file".to_string());
    }
    let min_bytes = spec.min_bytes.unwrap_or(1);
    let len = meta.len();
    if len < min_bytes {
        return Err(format!("only {len} bytes, needs >= {min_bytes}"));
    }
    if let Some(min_lines) = spec.min_lines {
        let lines = fs::read_to_string(&resolved)
            .map_err(|e| format!("unreadable as text: {e}"))?
            .lines()
            .count() as u64;
        if lines < min_lines {
            return Err(format!("only {lines} lines, needs >= {min_lines}"));
        }
    }
    Ok(())
}

struct ConfigureAutopilotGoalTool {
    state: Arc<Mutex<AutopilotState>>,
    gate: SharedVerifyGate,
}

#[async_trait]
impl KernelTool for ConfigureAutopilotGoalTool {
    fn name(&self) -> &str {
        CONFIGURE_AUTOPILOT_GOAL_TOOL
    }

    fn description(&self) -> String {
        "Set the Autopilot goal, explicit doneMeans criteria, ordered milestones (or auto-import them from a saved `.flint/plans/<slug>.md` via `planPath`), acceptance mode (auto|artifact|command|none), optional requiredArtifacts, and circuit breakers.".to_string()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "planPath": {
                    "type": "string",
                    "description": "Optional workspace-relative path to a saved Plan Markdown file (e.g. `.flint/plans/auth.md`). Auto-imports goal, locked decisions, steps as milestones, and verification criteria when omitted."
                },
                "goal": { "type": "string", "description": "Overall objective of this autonomous run (optional if `planPath` is provided)." },
                "doneMeans": { "type": "string", "description": "Concrete completion criteria (optional if `planPath` is provided)." },
                "milestones": {
                    "type": "array",
                    "minItems": 1,
                    "items": {
                        "type": "object",
                        "properties": {
                            "id": { "type": "string" },
                            "title": { "type": "string" },
                            "status": { "type": "string", "enum": ["pending", "in_progress", "done", "blocked"] },
                            "note": { "type": "string" },
                            "evidence": { "type": "string" }
                        },
                        "required": ["id", "title"],
                        "additionalProperties": false
                    }
                },
                "verificationMode": {
                    "type": "string",
                    "enum": ["auto", "artifact", "command", "none"],
                    "description": "Acceptance mode: auto (default; registered commands run strictly, otherwise ledger acceptance), artifact (requiredArtifacts gate final settlement), command (strict registered-command gate), none (no extra gate)."
                },
                "requiredArtifacts": {
                    "type": "array",
                    "description": "Final deliverables that must exist and be non-empty at settlement; entries are paths or objects {path, minBytes, minLines}. Paths resolve against the session workdir.",
                    "items": {
                        "anyOf": [
                            { "type": "string" },
                            {
                                "type": "object",
                                "properties": {
                                    "path": { "type": "string" },
                                    "minBytes": { "type": "integer", "minimum": 1 },
                                    "minLines": { "type": "integer", "minimum": 1 }
                                },
                                "required": ["path"],
                                "additionalProperties": false
                            }
                        ]
                    }
                },
                "maxContinueRounds": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 64,
                    "description": "Maximum automatic continuation rounds before pausing (default 24)."
                },
                "maxStagnationRounds": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 6,
                    "description": "Consecutive rounds without milestone or ledger progress before pausing (default 3)."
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
        "Configure Autopilot goal".to_string()
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let parsed: ConfigureGoalInput = serde_json::from_value(input)
            .map_err(|e| ToolError::InvalidInput(format!("invalid ConfigureAutopilotGoal input: {e}")))?;

        let plan_path = parsed
            .plan_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let imported_plan = if let Some(rel) = &plan_path {
            let bytes = ctx
                .ports
                .workspace
                .read_file(Path::new(rel))
                .await
                .map_err(|e| {
                    ToolError::Execution(format!(
                        "ConfigureAutopilotGoal failed to read planPath `{rel}`: {e}"
                    ))
                })?;
            let text = String::from_utf8_lossy(&bytes);
            Some(parse_plan_markdown_for_autopilot(&text))
        } else {
            None
        };

        let goal = parsed
            .goal
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or_else(|| imported_plan.as_ref().and_then(|p| p.goal.clone()))
            .ok_or_else(|| {
                ToolError::InvalidInput(
                    "ConfigureAutopilotGoal requires non-empty `goal` (or a `planPath` with a goal)"
                        .into(),
                )
            })?;
        let done_means = parsed
            .done_means
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or_else(|| imported_plan.as_ref().and_then(|p| p.done_means.clone()))
            .unwrap_or_else(|| "All milestones completed with verified evidence".to_string());
        let milestones = if !parsed.milestones.is_empty() {
            parsed.milestones
        } else if let Some(plan) = &imported_plan {
            plan.milestones.clone()
        } else {
            Vec::new()
        };
        if milestones.is_empty() {
            return Err(ToolError::InvalidInput(
                "ConfigureAutopilotGoal requires at least one milestone (or a `planPath` with steps)"
                    .into(),
            ));
        }
        let locked_decisions = imported_plan
            .map(|p| p.decisions)
            .unwrap_or_default();

        let (summary, snapshot, mode) = {
            let mut guard = self
                .state
                .lock()
                .map_err(|e| ToolError::Execution(format!("Autopilot lock poisoned: {e}")))?;
            guard.goal = Some(goal.clone());
            guard.done_means = Some(done_means.clone());
            guard.plan_path = plan_path.clone();
            guard.locked_decisions = locked_decisions;
            guard.milestones = milestones.clone();
            guard.max_continue_rounds = parsed
                .max_continue_rounds
                .unwrap_or(DEFAULT_MAX_AUTOPILOT_CONTINUES)
                .clamp(1, MAX_AUTOPILOT_CONTINUES_CAP);
            guard.continues_used = 0;
            guard.verification_mode = parsed.verification_mode.unwrap_or_default();
            guard.required_artifacts = parsed
                .required_artifacts
                .unwrap_or_default()
                .into_iter()
                .map(RequiredArtifact::from)
                .collect();
            guard.max_stagnation_rounds = parsed
                .max_stagnation_rounds
                .unwrap_or(DEFAULT_MAX_STAGNATION_ROUNDS)
                .clamp(1, MAX_STAGNATION_ROUNDS_CAP);
            guard.stagnation_rounds = 0;
            guard.last_round_fingerprint = None;
            let mode = guard.verification_mode;
            if let Ok(mut gate) = self.gate.lock() {
                *gate = mode.verify_gate();
            }
            (guard.render_status(), guard.snapshot(), mode)
        };

        // Persist immediately so a restart right after configuration resumes this goal.
        let mut content = format!("Autopilot goal configured:\n{summary}");
        match persist_snapshot(&ctx.session_dir, &snapshot) {
            Ok(()) => {}
            Err(why) => {
                content.push_str(&format!("\n(warning: failed to persist autopilot state: {why})"));
            }
        }

        Ok(ToolOutput {
            content_for_llm: content,
            structured_result: Some(json!({
                "status": summary,
                "goal": goal,
                "doneMeans": done_means,
                "planPath": plan_path,
                "milestones": milestones,
                "verificationMode": mode.as_str(),
                "maxContinueRounds": snapshot.max_continue_rounds,
                "persisted": autopilot_state_path(&ctx.session_dir).display().to_string(),
            })),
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
        "Update the status (`pending`, `in_progress`, `done`, or `blocked`) of a configured Autopilot milestone. Marking `done` should record `evidence` (artifact paths, exit codes, entry counts) into the persistent progress ledger.".to_string()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "id": { "type": "string" },
                "status": { "type": "string", "enum": ["pending", "in_progress", "done", "blocked"] },
                "note": { "type": "string" },
                "evidence": { "type": "string", "description": "Hard completion evidence: artifact paths, exit codes, entry counts. Encouraged whenever marking `done`." }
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
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let parsed: UpdateMilestoneInput = serde_json::from_value(input)
            .map_err(|e| ToolError::InvalidInput(format!("invalid UpdateAutopilotMilestone input: {e}")))?;

        let (summary, snapshot) = {
            let mut guard = self
                .state
                .lock()
                .map_err(|e| ToolError::Execution(format!("Autopilot lock poisoned: {e}")))?;
            let ledger_record = {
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
                m.status = parsed.status.clone();
                if let Some(note) = parsed.note {
                    let clean = note.trim().to_string();
                    m.note = (!clean.is_empty()).then_some(clean);
                }
                if let Some(evidence) = parsed.evidence {
                    let clean = evidence.trim().to_string();
                    m.evidence = (!clean.is_empty()).then_some(clean);
                }
                // `done`/`blocked` transitions are real progress or real blockers: pin them into
                // the durable ledger so stagnation accounting and compaction both see them.
                if matches!(m.status, MilestoneStatus::Done | MilestoneStatus::Blocked) {
                    Some((m.id.clone(), m.title.clone(), m.status.clone(), m.evidence.clone()))
                } else {
                    None
                }
            };
            if let Some((id, title, status, evidence)) = ledger_record {
                guard.record_ledger_entry(&id, &title, status, evidence);
            }
            (guard.render_status(), guard.snapshot())
        };

        let mut content = format!("Autopilot progress:\n{summary}");
        if let Err(why) = persist_snapshot(&ctx.session_dir, &snapshot) {
            content.push_str(&format!("\n(warning: failed to persist autopilot state: {why})"));
        }

        Ok(ToolOutput {
            content_for_llm: content,
            structured_result: Some(json!({ "status": summary })),
            ..Default::default()
        })
    }
}

/// Lifecycle extension driving goal-bound autonomous continuation with persistence, background-job
/// sleep, acceptance modes, and stagnation + budget circuit breakers.
pub struct AutopilotGoalExtension {
    state: Arc<Mutex<AutopilotState>>,
    gate: SharedVerifyGate,
    session_dir: Mutex<Option<PathBuf>>,
    session_id: Mutex<Option<String>>,
    workdir: Mutex<Option<PathBuf>>,
    active_wake_jobs: Option<AutopilotWakeJobProbe>,
}

impl AutopilotGoalExtension {
    pub fn new(max_continue_rounds: usize) -> Self {
        Self {
            state: Arc::new(Mutex::new(AutopilotState {
                max_continue_rounds: max_continue_rounds.clamp(1, MAX_AUTOPILOT_CONTINUES_CAP),
                ..AutopilotState::default()
            })),
            gate: Arc::new(Mutex::new(VerifyGateMode::Lenient)),
            session_dir: Mutex::new(None),
            session_id: Mutex::new(None),
            workdir: Mutex::new(None),
            active_wake_jobs: None,
        }
    }

    /// Inject a probe for this session's still-running `wake_on_complete` background jobs.
    pub fn with_active_wake_jobs(mut self, probe: AutopilotWakeJobProbe) -> Self {
        self.active_wake_jobs = Some(probe);
        self
    }

    /// The verify-gate cell shared with this preset's `VerifyLoopExtension`.
    pub fn verify_gate_cell(&self) -> SharedVerifyGate {
        Arc::clone(&self.gate)
    }

    fn restore_from_disk(&self, session_dir: &Path) {
        let Some(snapshot) = load_snapshot(session_dir) else {
            return;
        };
        if let Ok(mut guard) = self.state.lock() {
            guard.restore(snapshot);
            if let Ok(mut gate) = self.gate.lock() {
                *gate = guard.verification_mode.verify_gate();
            }
        }
    }

    /// Persist the current state when a live session directory is known (best-effort).
    fn persist_if_possible(&self) {
        let session_dir = self
            .session_dir
            .lock()
            .ok()
            .and_then(|guard| guard.clone());
        let Some(session_dir) = session_dir else {
            return;
        };
        let snapshot = match self.state.lock() {
            Ok(guard) => guard.snapshot(),
            Err(_) => return,
        };
        let _ = persist_snapshot(&session_dir, &snapshot);
    }

    fn evaluate(&self, live: bool) -> AfterTurnDecision {
        let probe = self
            .active_wake_jobs
            .clone()
            .or_else(daemon_wake_job_probe);
        let session_id = self.session_id.lock().ok().and_then(|g| g.clone());
        let workdir = self.workdir.lock().ok().and_then(|g| g.clone());
        let decision = match self.state.lock() {
            Ok(mut guard) => guard.evaluate_after_turn(
                probe.as_ref(),
                session_id.as_deref(),
                workdir.as_deref(),
            ),
            Err(_) => AfterTurnDecision::Settle,
        };
        // Live turns that consumed budget or tripped a breaker keep the disk snapshot in step.
        if live && !matches!(decision, AfterTurnDecision::Settle) {
            self.persist_if_possible();
        }
        decision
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
        *self
            .session_dir
            .lock()
            .map_err(|e| format!("autopilot session_dir lock: {e}"))? = Some(ctx.session_dir.clone());
        *self
            .session_id
            .lock()
            .map_err(|e| format!("autopilot session_id lock: {e}"))? = Some(ctx.session_id.to_string());
        *self
            .workdir
            .lock()
            .map_err(|e| format!("autopilot workdir lock: {e}"))? = Some(ctx.config.workdir.clone());

        // Resume a persisted run (missing/corrupt file degrades to a fresh state).
        self.restore_from_disk(ctx.session_dir);

        ctx.register_tool(Arc::new(ConfigureAutopilotGoalTool {
            state: Arc::clone(&self.state),
            gate: Arc::clone(&self.gate),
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
        self.evaluate(false)
    }

    async fn after_turn_with_context(&self, _ctx: &mut flint_kernel::extension::AfterTurnContext<'_>) -> AfterTurnDecision {
        self.evaluate(true)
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
            description: "无人值守模式：设定目标与完成标准后持续自主推进，支持断点续跑、后台任务休眠、artifact/command/none 全场景验收、里程碑证据账本与停滞熔断，适合长跑采集、批处理与远程工程闭环。".to_string(),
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
        let autopilot = Arc::new(AutopilotGoalExtension::default());
        // The verify gate starts lenient (auto acceptance); `ConfigureAutopilotGoal` flips it to
        // strict when the run explicitly selects `command` mode.
        exts.push(Arc::new(
            VerifyLoopExtension::new(Vec::new(), 6).with_gate_cell(autopilot.verify_gate_cell()),
        ));
        exts.push(autopilot);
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

    fn milestone(id: &str, title: &str, status: MilestoneStatus) -> AutopilotMilestone {
        AutopilotMilestone {
            id: id.to_string(),
            title: title.to_string(),
            status,
            note: None,
            evidence: None,
        }
    }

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
                milestone("m1", "Module A", MilestoneStatus::Done),
                milestone("m2", "Module B", MilestoneStatus::Pending),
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
    async fn default_budget_is_relaxed_but_explicit_limits_still_apply() {
        assert_eq!(DEFAULT_MAX_AUTOPILOT_CONTINUES, 24);
        let ext = AutopilotGoalExtension::default();
        assert_eq!(ext.state.lock().unwrap().max_continue_rounds, 24);
        assert_eq!(
            AutopilotGoalExtension::new(1000).state.lock().unwrap().max_continue_rounds,
            MAX_AUTOPILOT_CONTINUES_CAP
        );
    }

    #[tokio::test]
    async fn active_wake_jobs_sleep_without_spending_budget_or_stagnation() {
        let jobs: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(vec!["job-1".into()]));
        let probe_jobs = Arc::clone(&jobs);
        let ext = AutopilotGoalExtension::default().with_active_wake_jobs(Arc::new(move |_sid| {
            probe_jobs.lock().unwrap().clone()
        }));
        *ext.session_id.lock().unwrap() = Some("test-session".into());
        {
            let mut g = ext.state.lock().unwrap();
            g.goal = Some("Collect data".into());
            g.done_means = Some("dataset written".into());
            g.milestones = vec![milestone("m1", "Crawl", MilestoneStatus::Pending)];
        }

        for _ in 0..3 {
            assert!(matches!(
                ext.evaluate(false),
                AfterTurnDecision::Settle
            ));
        }
        let g = ext.state.lock().unwrap();
        assert_eq!(g.continues_used, 0, "sleeping rounds must not burn budget");
        assert_eq!(g.stagnation_rounds, 0, "sleeping rounds are not stagnation");
        drop(g);

        // Once the background job finishes, normal continuation resumes with the full budget.
        jobs.lock().unwrap().clear();
        assert!(matches!(
            ext.evaluate(false),
            AfterTurnDecision::ContinueWithFeedback(ref msg) if msg.contains("1/24")
        ));
    }

    #[tokio::test]
    async fn stagnation_breaker_blocks_after_three_unproductive_rounds() {
        let ext = AutopilotGoalExtension::default();
        {
            let mut g = ext.state.lock().unwrap();
            g.goal = Some("Migrate".into());
            g.done_means = Some("tests green".into());
            g.milestones = vec![
                milestone("m1", "Step 1", MilestoneStatus::Pending),
                milestone("m2", "Step 2", MilestoneStatus::Pending),
            ];
        }
        // Round 1 establishes the baseline; three consecutive unproductive rounds must trip.
        assert!(matches!(
            ext.after_turn("t", "working", 1).await,
            AfterTurnDecision::ContinueWithFeedback(_)
        ));
        for round in 2..=3 {
            assert!(matches!(
                ext.after_turn("t", "still no progress", round).await,
                AfterTurnDecision::ContinueWithFeedback(ref msg) if msg.contains("Stagnation warning")
            ));
        }
        assert!(matches!(
            ext.after_turn("t", "still no progress", 4).await,
            AfterTurnDecision::Blocked(ref msg) if msg.contains("stagnation breaker")
        ));

        // New ledger evidence counts as real progress and resets the guard.
        {
            let mut g = ext.state.lock().unwrap();
            g.stagnation_rounds = 0;
            g.last_round_fingerprint = None;
            g.record_ledger_entry("m1", "Step 1", MilestoneStatus::Done, Some("exit 0".into()));
            g.milestones[0].status = MilestoneStatus::Done;
        }
        assert!(matches!(
            ext.after_turn("t", "progress again", 5).await,
            AfterTurnDecision::ContinueWithFeedback(_)
        ));
    }

    #[tokio::test]
    async fn artifact_acceptance_requires_non_empty_deliverables() {
        let dir = tempfile::tempdir().unwrap();
        let workdir = dir.path().to_path_buf();
        let ext = AutopilotGoalExtension::default();
        {
            let mut g = ext.state.lock().unwrap();
            g.goal = Some("Scrape xiaohongshu notes".into());
            g.done_means = Some("notes.json written".into());
            g.milestones = vec![milestone("m1", "Scrape", MilestoneStatus::Done)];
            g.verification_mode = AutopilotVerificationMode::Artifact;
            g.required_artifacts = vec![RequiredArtifact {
                path: "notes.json".into(),
                min_bytes: Some(10),
                min_lines: None,
            }];
        }

        // Live-turn context: captured at mount time (AfterTurnContext is kernel-internal), so the
        // unit test installs it directly and drives the same evaluate path the kernel uses.
        *ext.session_dir.lock().unwrap() = Some(dir.path().join("session"));
        *ext.session_id.lock().unwrap() = Some("test-session".into());
        *ext.workdir.lock().unwrap() = Some(workdir.clone());

        // Missing artifact -> repair round with explicit guidance, consuming budget.
        match ext.evaluate(true) {
            AfterTurnDecision::ContinueWithFeedback(msg) => {
                assert!(msg.contains("notes.json"), "{msg}");
                assert!(msg.contains("artifact acceptance"), "{msg}");
            }
            other => panic!("expected artifact feedback, got {other:?}"),
        }

        // Empty file (below minBytes) still rejected.
        fs::write(workdir.join("notes.json"), b"{}").unwrap();
        assert!(matches!(
            ext.evaluate(true),
            AfterTurnDecision::ContinueWithFeedback(_)
        ));

        // A real deliverable settles.
        fs::write(workdir.join("notes.json"), b"{\"notes\":[1,2,3]}").unwrap();
        assert!(matches!(
            ext.evaluate(true),
            AfterTurnDecision::Settle
        ));
    }

    #[tokio::test]
    async fn none_mode_skips_artifact_gate_and_lenient_gate_settles_without_checks() {
        let ext = AutopilotGoalExtension::default();
        {
            let mut g = ext.state.lock().unwrap();
            g.goal = Some("Answer the research question".into());
            g.done_means = Some("answered".into());
            g.milestones = vec![milestone("m1", "Research", MilestoneStatus::Done)];
            g.verification_mode = AutopilotVerificationMode::None;
            g.required_artifacts = vec![RequiredArtifact {
                path: "unused.json".into(),
                min_bytes: None,
                min_lines: None,
            }];
        }
        assert!(matches!(
            ext.evaluate(true),
            AfterTurnDecision::Settle
        ));

        // A non-code turn that wrote files settles even with no registered checks (auto/lenient).
        let lenient_gate: SharedVerifyGate = Arc::new(Mutex::new(VerifyGateMode::Lenient));
        let verify = VerifyLoopExtension::new(Vec::new(), 3).with_gate_cell(Arc::clone(&lenient_gate));
        let mut out = ToolOutput::default();
        verify
            .after_tool_execution("Write", "w1", &json!({}), true, &mut out)
            .await;
        assert!(matches!(
            verify.after_turn("t", "", 1).await,
            AfterTurnDecision::Settle
        ));
        assert!(verify.validate_settlement().is_ok());
    }

    #[tokio::test]
    async fn state_persists_atomically_and_restores_after_restart() {
        let dir = tempfile::tempdir().unwrap();
        let session_dir = dir.path().join("session");

        let ext = AutopilotGoalExtension::default();
        *ext.session_dir.lock().unwrap() = Some(session_dir.clone());
        {
            let mut g = ext.state.lock().unwrap();
            g.goal = Some("Batch-organize downloads".into());
            g.done_means = Some("sorted by type".into());
            g.milestones = vec![
                milestone("m1", "Index files", MilestoneStatus::Done),
                milestone("m2", "Move files", MilestoneStatus::Pending),
            ];
            g.milestones[0].evidence = Some("372 files indexed".into());
            g.verification_mode = AutopilotVerificationMode::Artifact;
            g.required_artifacts = vec![RequiredArtifact {
                path: "report.md".into(),
                min_bytes: None,
                min_lines: Some(3),
            }];
            g.continues_used = 5;
            g.stagnation_rounds = 1;
            g.record_ledger_entry("m1", "Index files", MilestoneStatus::Done, Some("372 files indexed".into()));
        }
        ext.persist_if_possible();
        let path = autopilot_state_path(&session_dir);
        assert!(path.is_file(), "snapshot must exist at {}", path.display());
        // No temp leftovers: the write is atomic.
        assert!(!session_dir.join(".state/autopilot.json.tmp").exists());

        // A fresh extension (process restart) restores the exact run.
        let revived = AutopilotGoalExtension::default();
        revived.restore_from_disk(&session_dir);
        {
            let g = revived.state.lock().unwrap();
            assert_eq!(g.goal.as_deref(), Some("Batch-organize downloads"));
            assert_eq!(g.continues_used, 5);
            assert_eq!(g.stagnation_rounds, 1);
            assert_eq!(g.verification_mode, AutopilotVerificationMode::Artifact);
            assert_eq!(g.ledger_entries.len(), 1);
            assert_eq!(g.milestones[0].evidence.as_deref(), Some("372 files indexed"));
        }
        assert_eq!(
            *revived.gate.lock().unwrap(),
            VerifyGateMode::Lenient,
            "restored artifact mode must keep the verify gate lenient"
        );
        // Restored runs keep driving from the persisted budget.
        assert!(matches!(
            revived.after_turn("t", "resuming", 1).await,
            AfterTurnDecision::ContinueWithFeedback(ref msg) if msg.contains("6/24")
        ));

        // Corrupted state degrades to a fresh run instead of failing the session.
        fs::write(&path, b"{ not json").unwrap();
        let degraded = AutopilotGoalExtension::default();
        degraded.restore_from_disk(&session_dir);
        assert!(degraded.state.lock().unwrap().goal.is_none());
    }

    #[tokio::test]
    async fn compaction_pins_goal_milestones_and_full_ledger() {
        let ext = AutopilotGoalExtension::default();
        {
            let mut g = ext.state.lock().unwrap();
            g.goal = Some("Upgrade all API handlers".into());
            g.done_means = Some("cargo test green".into());
            g.milestones = vec![
                milestone("m1", "Update auth handler", MilestoneStatus::Done),
                milestone("m2", "Update billing handler", MilestoneStatus::Pending),
            ];
            g.record_ledger_entry("m1", "Update auth handler", MilestoneStatus::Done, Some("cargo test auth exit 0".into()));
        }
        let directive = ext
            .before_compaction(60_000, "auto")
            .await;
        let guidance = directive.custom_guidance.expect("expected compaction guidance");
        assert!(guidance.contains("Upgrade all API handlers"));
        assert!(guidance.contains("Update billing handler"));
        assert!(guidance.contains("DONE"));
        assert!(guidance.contains("cargo test auth exit 0"), "evidence must be pinned");
        assert!(guidance.contains("Full progress ledger"));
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
                "verificationMode": "command",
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

        // The command-mode goal flips the shared verify gate back to strict and persists the run.
        let snapshot_path = session.session_dir().join(".state").join("autopilot.json");
        assert!(snapshot_path.is_file(), "goal configuration must persist");
        let snapshot: Value =
            serde_json::from_slice(&fs::read(&snapshot_path).unwrap()).unwrap();
        assert_eq!(snapshot["verificationMode"], json!("command"));
        assert_eq!(snapshot["goal"], json!("Upgrade all API handlers"));

        let updated = invoke_registered_tool(
            UPDATE_AUTOPILOT_MILESTONE_TOOL,
            UPDATE_AUTOPILOT_MILESTONE_TOOL,
            "c2",
            json!({ "id": "m1", "status": "done", "note": "tests passed", "evidence": "cargo test -p auth exit 0, 12 passed" }),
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

        let updated_snapshot: Value =
            serde_json::from_slice(&fs::read(&snapshot_path).unwrap()).unwrap();
        assert_eq!(updated_snapshot["ledgerEntries"].as_array().map(Vec::len), Some(1));
        assert_eq!(
            updated_snapshot["ledgerEntries"][0]["evidence"],
            json!("cargo test -p auth exit 0, 12 passed")
        );

        let directive = session
            .extensions()
            .run_before_compaction(60_000, "auto")
            .await;
        let guidance = directive.custom_guidance.expect("expected autopilot compaction guidance");
        assert!(guidance.contains("Upgrade all API handlers"));
        assert!(guidance.contains("Update billing handler"));
        assert!(guidance.contains("DONE"));
        assert!(guidance.contains("cargo test -p auth exit 0"));
    }

    #[tokio::test]
    async fn configure_autopilot_goal_imports_saved_plan_markdown_and_pins_locked_decisions() {
        let dir = tempfile::tempdir().unwrap();
        let plans_dir = dir.path().join(".flint").join("plans");
        fs::create_dir_all(&plans_dir).unwrap();
        let plan_md = "\
# Auth Migration Plan

## 目标与范围 (Goal & Scope)

Migrate token storage to encrypted vault.

## 已确认决策 (Locked User Decisions)

- **Vault backend** → **Shared OS keyring** — Zero plaintext keys

## 实施步骤 (Implementation Steps)

1. Wire vault adapter into daemon
2. Backfill existing credentials

## 验证与验收标准 (Verification)

- [ ] cargo test -p flint-memory2 passes
- [ ] Zero plaintext secrets on disk
";
        fs::write(plans_dir.join("auth-migration.md"), plan_md).unwrap();

        let cfg = KernelConfig {
            workdir: dir.path().to_owned(),
            ..Default::default()
        };
        let ports = HostPorts::local_default(dir.path());
        let sdir = dir.path().join("session-plan-import");
        let mut session =
            KernelSession::open(&sdir, "none", "", cfg.clone(), ports.clone()).unwrap();
        let reg = HarnessRegistry::with_builtins();
        reg.apply_to_session(&mut session, "autopilot").await.unwrap();

        let out = invoke_registered_tool(
            CONFIGURE_AUTOPILOT_GOAL_TOOL,
            CONFIGURE_AUTOPILOT_GOAL_TOOL,
            "c-plan-1",
            json!({ "planPath": ".flint/plans/auth-migration.md" }),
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
        assert!(!out.is_error, "{}", out.content_for_llm);
        let res = out.structured_result.unwrap();
        assert_eq!(res["goal"], "Migrate token storage to encrypted vault.");
        assert_eq!(res["planPath"], ".flint/plans/auth-migration.md");
        assert_eq!(res["milestones"].as_array().unwrap().len(), 2);

        let directive = session
            .extensions()
            .run_before_compaction(50_000, "auto")
            .await;
        let guidance = directive.custom_guidance.unwrap();
        assert!(guidance.contains("Shared OS keyring"));
        assert!(guidance.contains("Wire vault adapter into daemon"));
    }
}
