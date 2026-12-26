//! Prompt-less, tool-less physical `KernelSession` ReAct loop.
//!
//! Brings together every microkernel primitive:
//! - `SessionTree` (JSONL DAG with branching, compaction & cross-provider projection)
//! - `DualInputQueue` (`Steering` at tool-batch boundaries + `FollowUp` after turn settle)
//! - `ToolRegistry` (Eager/Deferred schema loading + concurrent read-only / serial write waves)
//! - `ExtensionRuntime` (Cordis-style reversible scopes + 9 lifecycle hooks)
//! - `HostPorts` (Workspace / Permission / UserInput / Checkpoint / EventSink)
//! - `Provider` + `ModelHttpPool` + `CallTrace` + `CacheBreak` + `ToolBatchCheckpoint`

use std::collections::{HashMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::future::join_all;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::Semaphore;

use crate::calltrace::{trace_dir_for_session, CallTrace};
use crate::compaction::{
    effective_threshold, estimate_context_tokens, fold_aged_tool_outputs_up_to, is_context_overflow,
    make_usage_checkpoint, prepare_at_boundary, resolve_settings, serialize_for_summary,
    summary_item, summary_prompt_text, EpistemicDecayPolicy, SUMMARY_SYSTEM,
};
use crate::config::{
    unix_now_secs, KernelConfig, ProviderKind, SessionMeta, SessionRuntimeMetrics,
    ToolLatencySummary,
};
use crate::extension::{
    AfterTurnContext, AfterTurnDecision, BeforeTurnInput, ExtensionRuntime, ScopeId,
    TransformContextInput,
};
use crate::ports::{ApprovalDecision, HostPorts, KernelEvent, PermissionIntent, PermissionRequest};
use crate::pricing::compute_cost_usd;
use crate::providers::{
    is_non_retryable_code, ExtractedToolCall, ModelError, ModelHttpPool, NormalizedResponse,
    Provider, ProviderError, SendContext,
};
use crate::queue::DualInputQueue;
use crate::session_tree::{CheckpointBoundary, CompactionReceipt, DisplayHint, EntryId, SessionEntryKind, SessionTree};
use crate::tool::{
    ToolCtx, ToolOutput, ToolRegistry, CALL_DEFERRED_TOOL_NAME, GET_TOOL_SPEC_NAME,
};
use crate::transcript::{truncate_middle_smart, write_bytes_atomic, write_json_atomic};

const DEFAULT_MAX_ROUNDS_PER_TURN: u64 = 128;

/// Identifies a *preview*, never a durable message or a tool invocation. A
/// logical call has a fresh ID even if an overflow retry reuses the round.
/// Attempts and generations are 1-based within a call. Reconciliation with a
/// conflicting terminal snapshot can start a new generation in the same attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct StreamPreviewId<'a> {
    pub session_id: &'a str,
    pub turn_id: &'a str,
    pub round_index: u64,
    pub call_id: uuid::Uuid,
    pub attempt: u64,
    pub generation: u64,
}

/// Presentation only. This allowlist deliberately has no raw provider frames,
/// tool names, arguments, or execution events. Accepted seals the preview of an
/// accepted provider response, not a history write or permission to run a tool.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StreamPreviewEvent<'a> {
    Begin,
    TextDelta(&'a str),
    ReasoningPartAdded,
    ReasoningDelta(&'a str),
    ReasoningPartDone,
    OutputItemDone,
    Discard,
    Accepted,
}

/// Optional, ordered side channel for hosts with a retractable draft reducer.
/// Apply each event to its exact ID and return true only if applied (or
/// enqueued in order). A refused transition fails the call closed. Never apply
/// late events for a discarded/sealed generation to a newer draft. Append-only
/// consumers stay on KernelEvent::Stream and receive the winner just once;
/// a single view must not concatenate the preview and that accepted stream.
pub trait StreamPreviewSink: Send + Sync {
    fn preview(&self, id: StreamPreviewId<'_>, event: StreamPreviewEvent<'_>) -> bool;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KernelTurnOutcome {
    Completed(String),
    Cancelled,
    Aborted(String),
    StoppedMaxTurns(String),
    StoppedMaxCost(String),
    ContextFull(String),
    Error(String),
}

/// Durable terminal evidence, independent of mutable session counters, model
/// usage and follow-up turns. Never derive a path component from a raw turn ID.
#[derive(Debug, Serialize, Deserialize)]
pub struct TurnReceipt {
    pub session_id: String,
    pub turn_id: String,
    pub status: String,
    pub has_final_response: bool,
    /// Zero only for legacy receipts without a terminal timestamp.
    #[serde(default)]
    pub ended_at_ms: u64,
    pub error: Option<String>,
}

impl TurnReceipt {
    pub fn path(session_dir: &Path, turn_id: &str) -> PathBuf {
        let key = crate::transcript::sha256_hex(turn_id.as_bytes());
        session_dir.join(".state/turn-receipts").join(format!("{key}.json"))
    }

    pub fn new(session_id: &str, turn_id: &str, outcome: &KernelTurnOutcome) -> Self {
        use KernelTurnOutcome::*;
        Self {
            session_id: session_id.to_owned(),
            turn_id: turn_id.to_owned(),
            status: outcome.status_str().to_owned(),
            ended_at_ms: crate::session_tree::unix_now_ms(),
            has_final_response: matches!(outcome, Completed(s) | StoppedMaxTurns(s) | StoppedMaxCost(s) if !s.is_empty()),
            error: match outcome {
                Error(s) | Aborted(s) | ContextFull(s) => Some(s.clone()),
                _ => None,
            },
        }
    }
}

impl KernelTurnOutcome {
    pub fn status_str(&self) -> &'static str {
        match self {
            Self::Completed(_) => "completed",
            Self::Cancelled => "cancelled",
            Self::Aborted(_) => "aborted",
            Self::StoppedMaxTurns(_) => "stopped_max_turns",
            Self::StoppedMaxCost(_) => "stopped_max_cost",
            Self::ContextFull(_) => "context_full",
            Self::Error(_) => "error",
        }
    }

    pub fn summary_text(&self) -> &str {
        match self {
            Self::Completed(s)
            | Self::Aborted(s)
            | Self::StoppedMaxTurns(s)
            | Self::StoppedMaxCost(s)
            | Self::ContextFull(s)
            | Self::Error(s) => s.as_str(),
            Self::Cancelled => "cancelled by user",
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum KernelError {
    #[error("session tree error: {0}")]
    Tree(#[from] crate::session_tree::SessionTreeError),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("{0}")]
    Other(String),
}

#[derive(Serialize, Deserialize)]
struct BatchCheckpoint {
    turn_id: String,
    provider: ProviderKind,
    calls: Vec<String>,
    completed: Vec<String>,
    #[serde(skip)]
    path: Option<PathBuf>,
}

impl BatchCheckpoint {
    fn begin(session: &KernelSession, turn_id: &str, calls: Vec<String>) -> Result<Self, String> {
        // Ephemeral sessions have an in-memory tree, not a state directory in the workspace.
        let path = session
            .tree
            .path()
            .map(|_| session.session_dir.join(".state").join("tool-batch.json"));
        if let Some(path) = &path {
            if path
                .try_exists()
                .map_err(|e| format!("Failed to inspect tool batch checkpoint: {e}"))?
            {
                return Err(format!(
                    "Unresolved tool batch checkpoint at {}; refusing to overwrite it",
                    path.display()
                ));
            }
        }
        let checkpoint = Self {
            turn_id: turn_id.to_owned(),
            provider: session.config.provider,
            calls,
            completed: Vec::new(),
            path,
        };
        checkpoint.persist()?;
        Ok(checkpoint)
    }

    fn persist(&self) -> Result<(), String> {
        if let Some(path) = &self.path {
            write_json_atomic(path, self)
                .map_err(|error| format!("Failed to write tool batch checkpoint: {error}"))?;
        }
        Ok(())
    }

    fn commit_result(
        &mut self,
        tree: &mut SessionTree,
        call_id: String,
        text: &str,
        tool_name: Option<String>,
        fact_receipt: Option<crate::compaction::FactReceipt>,
    ) -> Result<(), String> {
        let wire = Provider::new(self.provider).tool_result(&call_id, text);
        let hint = tool_name.map(|name| DisplayHint {
            role: Some("tool".into()),
            preview: Some(text.chars().take(120).collect()),
            tool_name: Some(name),
        });
        // The tree is the commit record. Never acknowledge an output that
        // failed to append, even if the tool has already had side effects.
        tree.append_wire_item_with_receipt(Some(self.turn_id.clone()), self.provider, wire, hint, fact_receipt)
            .map_err(|error| format!("Failed to persist tool result for {call_id}: {error}"))?;
        self.acknowledge(call_id)
    }

    // Only called after the corresponding result has committed to the session tree.
    fn acknowledge(&mut self, call_id: String) -> Result<(), String> {
        self.completed.push(call_id);
        if let Err(err) = self.persist() {
            self.completed.pop();
            return Err(err);
        }
        Ok(())
    }

    fn finish(self) -> Result<(), String> {
        if let Some(path) = self.path {
            std::fs::remove_file(path)
                .map_err(|e| format!("Failed to clear tool batch checkpoint: {e}"))?;
        }
        Ok(())
    }
}

/// Only digests survive a batch; large reads, images and tool arguments are not kept twice.
fn batch_digest(value: &impl Hash) -> u64 {
    let mut hash = DefaultHasher::new();
    value.hash(&mut hash);
    hash.finish()
}

#[derive(Debug, Clone, Copy, Hash, PartialEq, Eq)]
enum BatchObservation {
    PossibleFileChange,
    Evidence(u64),
    Failure(u64),
}

/// Number of consecutive rounds repeating identical failures after the first advisory
/// before escalating to a stronger circuit-breaker nudge.
const HARD_FAILURE_LOOP_ROUNDS: u32 = 3;
/// Number of consecutive read-only rounds producing zero new evidence before nudging.
const STAGNANT_EVIDENCE_ROUNDS: u32 = 2;
/// 同一工具连续报错软提醒/强升级阈值（不受文件改动或微调入参清零）。
const CONSECUTIVE_TOOL_FAILURE_SOFT_THRESHOLD: u32 = 3;
const CONSECUTIVE_TOOL_FAILURE_HARD_THRESHOLD: u32 = 6;
/// 单轮连续工具回合软/强收敛预算护栏（防止模型埋头跑 70~90 轮不汇报）。
const TURN_TOOL_ROUNDS_SOFT_BUDGET: u32 = 25;
const TURN_TOOL_ROUNDS_HARD_BUDGET: u32 = 45;

/// 判断工具输出是否属于有效失败（涵盖显式 `is_error` 及 Slipwing/MCP 常见的 `{"ok":false,...}` 软错误）。
fn is_effective_tool_failure(output: &ToolOutput) -> bool {
    if output.is_error {
        return true;
    }
    if output
        .structured_result
        .as_ref()
        .and_then(|v| v.get("ok"))
        .and_then(Value::as_bool)
        == Some(false)
    {
        return true;
    }
    let trimmed = output.content_for_llm.trim_start();
    trimmed.starts_with("{\"ok\":false") || trimmed.starts_with("{\"ok\": false")
}

#[derive(Default)]
struct TurnBatchTracker {
    generation: u64,
    seen: HashSet<BatchObservation>,
    failures_since_evidence: HashSet<u64>,
    advised: HashSet<u64>,
    /// Consecutive stalled failure rounds on already-advised failures without new evidence.
    escalated_failure_rounds: u32,
    /// Whether the stronger escalation warning has already been emitted in this streak.
    hard_failure_advised: bool,
    /// Consecutive evidence-only rounds that introduced zero new observations.
    stagnant_evidence_rounds: u32,
    /// Whether the read-only spinning nudge has already been emitted in this streak.
    stagnant_evidence_advised: bool,
    /// Recent normalized batch fingerprints for catching periodic A -> B -> A -> B oscillation.
    recent_batches: Vec<u64>,
    oscillation_advised: bool,
    /// 以下三个跨批次进度字段不会因 `PossibleFileChange` 被清空，专门兜住盲猜/长跑失控场景。
    tool_rounds_in_turn: u32,
    budget_nudge_stage: u8,
    consecutive_tool_failures: HashMap<String, u32>,
    tool_failure_nudge_stage: HashMap<String, u8>,
}

impl TurnBatchTracker {
    /// 仅重置依赖工作区快照的精确比对基线，保留跨轮工具连败与预算计数。
    fn reset_evidence_baseline(&mut self, generation: u64) {
        self.generation = generation;
        self.seen.clear();
        self.failures_since_evidence.clear();
        self.advised.clear();
        self.escalated_failure_rounds = 0;
        self.hard_failure_advised = false;
        self.stagnant_evidence_rounds = 0;
        self.stagnant_evidence_advised = false;
        self.recent_batches.clear();
        self.oscillation_advised = false;
    }

    /// 跨文件变更与微调入参的进度熔断检测：追踪同工具连败次数与单轮工具回合预算。
    fn observe_progress(&mut self, outcomes: &[(String, bool)]) -> Option<String> {
        if outcomes.is_empty() {
            return None;
        }
        self.tool_rounds_in_turn = self.tool_rounds_in_turn.saturating_add(1);

        let mut hard_failing_tool: Option<(String, u32)> = None;
        let mut soft_failing_tool: Option<(String, u32)> = None;

        for (tool_name, failed) in outcomes {
            if *failed {
                let streak = self
                    .consecutive_tool_failures
                    .entry(tool_name.clone())
                    .and_modify(|c| *c = c.saturating_add(1))
                    .or_insert(1);
                let count = *streak;
                let stage = *self.tool_failure_nudge_stage.get(tool_name).unwrap_or(&0);
                if count >= CONSECUTIVE_TOOL_FAILURE_HARD_THRESHOLD && stage < 2 {
                    hard_failing_tool = Some((tool_name.clone(), count));
                } else if count >= CONSECUTIVE_TOOL_FAILURE_SOFT_THRESHOLD && stage < 1 {
                    soft_failing_tool = Some((tool_name.clone(), count));
                }
            } else {
                self.consecutive_tool_failures.remove(tool_name);
                self.tool_failure_nudge_stage.remove(tool_name);
            }
        }

        if let Some((tool, count)) = hard_failing_tool {
            self.tool_failure_nudge_stage.insert(tool.clone(), 2);
            return Some(format!(
                "`{tool}` has failed {count} times in a row during this turn. Stop retrying or guessing variations of this call; step back, switch to a fundamentally different approach, or concisely report the exact blocker to the user."
            ));
        }
        if let Some((tool, count)) = soft_failing_tool {
            self.tool_failure_nudge_stage.insert(tool.clone(), 1);
            return Some(format!(
                "`{tool}` has failed {count} consecutive times. Stop trial-and-error guessing; inspect its tool schema/docs (`GetToolSpec` / `workflow_guide` / reference implementation) or revise your strategy before calling it again."
            ));
        }

        if self.tool_rounds_in_turn >= TURN_TOOL_ROUNDS_HARD_BUDGET && self.budget_nudge_stage < 2 {
            self.budget_nudge_stage = 2;
            return Some(format!(
                "You have executed {} consecutive tool rounds in a single turn. Pause further exploration now, summarize verified progress and remaining blockers clearly for the user, and move any long-running work to `job_start`.",
                self.tool_rounds_in_turn
            ));
        }
        if self.tool_rounds_in_turn >= TURN_TOOL_ROUNDS_SOFT_BUDGET && self.budget_nudge_stage < 1 {
            self.budget_nudge_stage = 1;
            return Some(format!(
                "You have executed {} tool rounds in this turn. Check whether you are converging on the user's actual request; avoid open-ended trial-and-error, offload slow commands to `job_start`, or share a concise progress update.",
                self.tool_rounds_in_turn
            ));
        }
        None
    }

    fn feedback(&mut self, generation: u64, batch: &[BatchObservation]) -> Option<&'static str> {
        // The shared epoch can also advance *between* model batches (nested or
        // background tool execution). Never compare failures across that gap.
        if self.generation != generation {
            self.reset_evidence_baseline(generation);
        }
        if batch.contains(&BatchObservation::PossibleFileChange) {
            // Start a fresh file generation. A sibling failure in a mixed batch
            // is not necessarily an observation of the *post*-write workspace.
            self.reset_evidence_baseline(generation);
            return None;
        }
        if batch.is_empty() {
            return None;
        }

        let mut fresh = false;
        let mut failures = Vec::new();
        for observation in batch {
            fresh |= self.seen.insert(*observation);
            if let BatchObservation::Failure(key) = observation {
                failures.push(*key);
            }
        }
        if fresh {
            self.failures_since_evidence.clear();
            self.escalated_failure_rounds = 0;
            self.hard_failure_advised = false;
            self.stagnant_evidence_rounds = 0;
            self.stagnant_evidence_advised = false;
            self.oscillation_advised = false;
        }

        // Track recent batch fingerprints to detect periodic A -> B -> A -> B oscillation.
        let batch_sig = batch_digest(&batch);
        let oscillated = !fresh
            && self.recent_batches.len() >= 3
            && {
                let n = self.recent_batches.len();
                self.recent_batches[n - 1] != batch_sig
                    && self.recent_batches[n - 2] == batch_sig
                    && self.recent_batches[n - 3] == self.recent_batches[n - 1]
            };
        self.recent_batches.push(batch_sig);
        if self.recent_batches.len() > 8 {
            self.recent_batches.remove(0);
        }

        if !failures.is_empty() {
            self.stagnant_evidence_rounds = 0;
            self.stagnant_evidence_advised = false;
            // Compare with earlier completed batches, never with a sibling in this one.
            let all_known_failures = failures
                .iter()
                .all(|k| self.failures_since_evidence.contains(k));
            let first_advisory =
                all_known_failures && failures.iter().any(|k| !self.advised.contains(k));
            if first_advisory {
                self.advised.extend(failures.iter().copied());
                self.escalated_failure_rounds = 0;
                self.failures_since_evidence.extend(failures);
                return Some("The same tool input produced the same failure without an observed file change or new evidence. Try a different diagnostic, revise the input, or explain what is blocking progress. Tools remain available.");
            }
            self.failures_since_evidence.extend(failures);
            if all_known_failures && !fresh {
                self.escalated_failure_rounds = self.escalated_failure_rounds.saturating_add(1);
                if self.escalated_failure_rounds >= HARD_FAILURE_LOOP_ROUNDS
                    && !self.hard_failure_advised
                {
                    self.hard_failure_advised = true;
                    return Some("Repeated identical tool failures detected across multiple rounds with no workspace change or new evidence. Stop retrying this failing command, change your strategy fundamentally, or summarize the exact blocker for the user.");
                }
            } else {
                self.escalated_failure_rounds = 0;
            }
            if oscillated && !self.oscillation_advised {
                self.oscillation_advised = true;
                return Some("Detected a repeating alternating tool cycle with no new evidence or workspace changes. Break out of the cycle by trying a different approach or reporting the blocker.");
            }
            return None;
        }

        // Evidence-only batch (no failures, no file changes): catch read-only spinning loops.
        self.escalated_failure_rounds = 0;
        if oscillated && !self.oscillation_advised {
            self.oscillation_advised = true;
            return Some("Detected a repeating alternating tool cycle with no new evidence or workspace changes. Break out of the cycle by trying a different approach or reporting the blocker.");
        }
        if !fresh {
            self.stagnant_evidence_rounds = self.stagnant_evidence_rounds.saturating_add(1);
            if self.stagnant_evidence_rounds >= STAGNANT_EVIDENCE_ROUNDS
                && !self.stagnant_evidence_advised
            {
                self.stagnant_evidence_advised = true;
                return Some("Recent read-only tool calls returned the exact same evidence already in context with no new information. Avoid repeating identical reads/searches; proceed with your next edit, try a different query, or provide your final answer.");
            }
        }
        None
    }
}

// A batched tool cannot publish completion until both commits succeed. Other
// callers (including nested tools) retain their ordinary event contract.
enum CompletionDelivery<'a> {
    Immediate,
    AfterCommit(&'a mut BatchCompletion),
}

impl CompletionDelivery<'_> {
    fn observe_input(&mut self, input: &Value, shell: bool) {
        if let Self::AfterCommit(batch) = self {
            // A display description is not part of a shell invocation's identity.
            batch.input = if shell {
                let mut args = input.clone();
                if let Some(fields) = args.as_object_mut() {
                    fields.remove("description");
                }
                batch_digest(&args)
            } else {
                batch_digest(input)
            };
        }
    }

    fn deliver(self, ports: &HostPorts, event: KernelEvent) {
        match self {
            Self::Immediate => ports.events.emit(event),
            Self::AfterCommit(batch) => batch.event = Some(event),
        }
    }
}

struct BatchCompletion {
    input: u64,
    event: Option<KernelEvent>,
    fact_receipt: Option<crate::compaction::FactReceipt>,
}

impl BatchCompletion {
    fn new(input: &impl Hash) -> Self {
        Self {
            input: batch_digest(input),
            event: None,
            fact_receipt: None,
        }
    }

    fn observation(&self, name: &str, mut output: ToolOutput) -> BatchObservation {
        // Keep real paths, diagnostics, exit codes and structured evidence. Only
        // discard envelope noise such as the shell footer's runtime and this
        // result's own archive reference. Never open the archive for comparison.
        static FOOTER: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
            regex::Regex::new(r"(?m)^\[exit (-?\d+), \d+(?:\.\d+)?s\]\z").unwrap()
        });
        static ELAPSED_MS_JSON: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
            regex::Regex::new(r#""elapsed_ms"\s*:\s*\d+"#).unwrap()
        });
        let failed = is_effective_tool_failure(&output);
        let mut text = output
            .content_for_llm
            .trim_end_matches(['\r', '\n'])
            .replace("\r\n", "\n");
        if let Some(path) = output
            .output_path
            .as_deref()
            .and_then(Path::to_str)
            .filter(|p| !p.is_empty())
        {
            text = text.replace(path, "<output archive>");
        }
        let text = FOOTER.replace(&text, "[exit $1]");
        let text = ELAPSED_MS_JSON.replace_all(&text, "\"elapsed_ms\":0");
        if let Some(fields) = output
            .structured_result
            .as_mut()
            .and_then(Value::as_object_mut)
        {
            for key in [
                "duration_s",
                "duration_ms",
                "wall_time_seconds",
                "elapsed_ms",
                "timestamp_ms",
            ] {
                if fields.get(key).is_some_and(Value::is_number) {
                    fields.remove(key);
                }
            }
            if fields.get("output").and_then(Value::as_str) == Some(output.content_for_llm.as_str())
            {
                fields.remove("output"); // exact duplicate of the normalized text
            }
            if let Some(path) = output.output_path.as_deref().and_then(Path::to_str) {
                if fields.get("output_path").and_then(Value::as_str) == Some(path) {
                    fields.remove("output_path");
                }
            }
        }
        let key = batch_digest(&(
            name,
            self.input,
            text.as_ref(),
            output.structured_result,
            output.images,
        ));
        if failed {
            BatchObservation::Failure(key)
        } else {
            BatchObservation::Evidence(key)
        }
    }
}

#[derive(Hash, Eq, PartialEq)]
struct RequestRoute {
    provider: ProviderKind,
    base: String,
    endpoint: Option<String>,
    deployment: String,
}

#[derive(Default)]
struct RejectedRequestFields {
    stream_options: bool,
    fields: HashSet<String>,
}

#[derive(Default)]
struct CompactionBackoff {
    failures: u32,
    retry_at: Option<Instant>,
}

impl CompactionBackoff {
    fn ready(&self, now: Instant) -> bool {
        self.retry_at.is_none_or(|at| now >= at)
    }

    fn failed(&mut self, now: Instant) {
        let delay = (5u64 << self.failures.min(6)).min(300);
        self.failures = self.failures.saturating_add(1);
        self.retry_at = Some(now + Duration::from_secs(delay));
    }
}

const MAX_LATENCY_SAMPLES: usize = 256;

#[derive(Default)]
struct ToolLatencyBucket {
    calls: u64,
    errors: u64,
    total_ms: u64,
    max_ms: u64,
    samples: Vec<u64>,
}

impl ToolLatencyBucket {
    fn record(&mut self, duration_ms: u64, is_error: bool) {
        self.calls = self.calls.saturating_add(1);
        if is_error {
            self.errors = self.errors.saturating_add(1);
        }
        self.total_ms = self.total_ms.saturating_add(duration_ms);
        self.max_ms = self.max_ms.max(duration_ms);
        if self.samples.len() >= MAX_LATENCY_SAMPLES {
            self.samples.remove(0);
        }
        self.samples.push(duration_ms);
    }

    fn summary(&self) -> ToolLatencySummary {
        ToolLatencySummary {
            calls: self.calls,
            errors: self.errors,
            total_ms: self.total_ms,
            p50_ms: percentile_ms(&self.samples, 50),
            p95_ms: percentile_ms(&self.samples, 95),
            max_ms: self.max_ms,
        }
    }
}

fn percentile_ms(samples: &[u64], pct: usize) -> u64 {
    if samples.is_empty() {
        return 0;
    }
    let mut sorted = samples.to_vec();
    sorted.sort_unstable();
    let idx = ((sorted.len().saturating_sub(1)) * pct + 50) / 100;
    sorted[idx.min(sorted.len() - 1)]
}

#[derive(Default)]
struct RuntimeTelemetry {
    all_tool_samples: Vec<u64>,
    max_tool_ms: u64,
    per_tool: HashMap<String, ToolLatencyBucket>,
    last_request_tools_fingerprint: Option<String>,
    last_request_prompt_fingerprint: Option<String>,
}

impl RuntimeTelemetry {
    fn record_tool(&mut self, tool_name: &str, duration_ms: u64, is_error: bool) {
        self.max_tool_ms = self.max_tool_ms.max(duration_ms);
        if self.all_tool_samples.len() >= MAX_LATENCY_SAMPLES {
            self.all_tool_samples.remove(0);
        }
        self.all_tool_samples.push(duration_ms);
        self.per_tool
            .entry(tool_name.to_string())
            .or_default()
            .record(duration_ms, is_error);
    }

    fn snapshot(&self, meta: &SessionMeta) -> SessionRuntimeMetrics {
        SessionRuntimeMetrics {
            cache_hit_ratio: meta.cache_hit_ratio(),
            input_tokens: meta.input_tokens,
            cached_tokens: meta.cached_tokens,
            cache_write_tokens: meta.cache_write_tokens,
            output_tokens: meta.output_tokens,
            tool_calls: meta.tool_calls,
            tool_errors: meta.tool_errors,
            tool_output_truncations: meta.tool_output_truncations,
            tool_output_chars_saved: meta.tool_output_chars_saved,
            epistemic_decay_folds: meta.epistemic_decay_folds,
            loop_interventions: meta.loop_interventions,
            tool_latency_p50_ms: percentile_ms(&self.all_tool_samples, 50),
            tool_latency_p95_ms: percentile_ms(&self.all_tool_samples, 95),
            tool_latency_max_ms: self.max_tool_ms,
            per_tool: self
                .per_tool
                .iter()
                .map(|(k, v)| (k.clone(), v.summary()))
                .collect(),
        }
    }
}

/// Core stateful session owned by `flint-kernel` (prompt-agnostic & tool-agnostic).
pub struct KernelSession {
    session_id: String,
    session_dir: PathBuf,
    preset_id: String,
    base_system_prompt: String,
    config: KernelConfig,
    meta: SessionMeta,
    tree: SessionTree,
    queue: DualInputQueue,
    tools: ToolRegistry,
    extensions: ExtensionRuntime,
    ports: HostPorts,
    stream_preview: Option<Arc<dyn StreamPreviewSink>>,
    http: ModelHttpPool,
    calltrace: Option<CallTrace>,
    request_ends: Vec<usize>,
    // In-memory only. An incompatible gateway must not disable priority on
    // another route, including switches performed directly through config_mut().
    rejected_fields: HashMap<RequestRoute, RejectedRequestFields>,
    prev_cached_tokens: u64,
    active_preset_scope: Option<ScopeId>,
    compaction_backoff: CompactionBackoff,
    telemetry: RuntimeTelemetry,
    preset_auto_compaction: bool,
    session_auto_compaction: bool,
    app_auto_compaction: bool,
}

impl KernelSession {
    pub fn open(
        session_dir: impl Into<PathBuf>,
        preset_id: impl Into<String>,
        base_system_prompt: impl Into<String>,
        config: KernelConfig,
        ports: HostPorts,
    ) -> Result<Self, KernelError> {
        Self::open_with_session_id(session_dir, None, preset_id, base_system_prompt, config, ports)
    }

    pub fn open_with_session_id(
        session_dir: impl Into<PathBuf>,
        explicit_session_id: Option<&str>,
        preset_id: impl Into<String>,
        base_system_prompt: impl Into<String>,
        config: KernelConfig,
        ports: HostPorts,
    ) -> Result<Self, KernelError> {
        let session_dir = session_dir.into();
        let preset_id = preset_id.into();
        std::fs::create_dir_all(&session_dir)?;

        let tree_path = session_dir.join("session.jsonl");
        let workspace_hint = ports.workspace.root_path().to_string_lossy().into_owned();
        let tree = SessionTree::open_or_create(&tree_path, workspace_hint, &preset_id)?;

        let meta_path = session_dir.join(".state").join("meta.json");
        let mut meta: SessionMeta = std::fs::read(&meta_path).ok()
            .and_then(|raw| serde_json::from_slice(&raw).ok()).unwrap_or_default();
        // JSONL is the commit record. A crash can leave an older, but valid,
        // meta.json (including the pre-compaction counter and usage checkpoint).
        let branch = tree.active_branch();
        let turn_count = branch.iter().filter_map(|e| e.turn_id.as_deref()).collect::<HashSet<_>>().len() as u64;
        meta.turn = meta.turn.max(turn_count);
        if let Some(entry) = branch.iter().rev().find(|e| matches!(e.kind, SessionEntryKind::Compaction { .. } | SessionEntryKind::WireItem { .. })) {
            if let SessionEntryKind::Compaction { receipt: Some(receipt), .. } = &entry.kind {
                meta.turn = meta.turn.max(receipt.turn_index.saturating_add(1));
                meta.last_context_tokens = receipt.tokens_after;
                meta.compaction_usage = None;
                meta.last_model_usage = None;
                meta.epistemic_decay_cutoff = 0;
            }
        }
        if let Some(sid) = explicit_session_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            meta.session_id = sid.to_string();
        }
        let session_id = meta.session_id.clone();
        let trace_dir = trace_dir_for_session(&session_dir);
        let calltrace = CallTrace::open(trace_dir).ok();

        Ok(Self {
            session_id,
            session_dir,
            preset_id,
            base_system_prompt: base_system_prompt.into(),
            config,
            meta,
            tree,
            queue: DualInputQueue::new(),
            tools: ToolRegistry::new(),
            extensions: ExtensionRuntime::new(),
            ports,
            stream_preview: None,
            http: ModelHttpPool::default(),
            calltrace,
            request_ends: Vec::new(),
            rejected_fields: HashMap::new(),
            compaction_backoff: CompactionBackoff::default(),
            telemetry: RuntimeTelemetry::default(),
            prev_cached_tokens: 0,
            active_preset_scope: None,
            preset_auto_compaction: true,
            session_auto_compaction: true,
            app_auto_compaction: true,
        })
    }

    /// Open a zero-disk, in-memory ephemeral session (used for single-shot utilities such as
    /// AI git commit message generation and `/btw` side-question overlays that inherit a read-only
    /// snapshot of the parent session's active branch).
    pub fn open_ephemeral(
        session_id: impl Into<String>,
        preset_id: impl Into<String>,
        base_system_prompt: impl Into<String>,
        config: KernelConfig,
        ports: HostPorts,
        seed_entries: Vec<SessionEntryKind>,
    ) -> Result<Self, KernelError> {
        let preset_id = preset_id.into();
        let workspace_hint = ports.workspace.root_path().to_string_lossy().into_owned();
        let mut tree = SessionTree::in_memory(workspace_hint, &preset_id);
        for kind in seed_entries {
            tree.append(None, kind)?;
        }
        let session_id = session_id.into();
        let mut meta = SessionMeta::default();
        meta.session_id = session_id.clone();

        Ok(Self {
            session_id,
            session_dir: config.workdir.clone(),
            preset_id,
            base_system_prompt: base_system_prompt.into(),
            config,
            meta,
            tree,
            queue: DualInputQueue::new(),
            tools: ToolRegistry::new(),
            extensions: ExtensionRuntime::new(),
            ports,
            stream_preview: None,
            http: ModelHttpPool::default(),
            calltrace: None,
            request_ends: Vec::new(),
            rejected_fields: HashMap::new(),
            compaction_backoff: CompactionBackoff::default(),
            telemetry: RuntimeTelemetry::default(),
            prev_cached_tokens: 0,
            active_preset_scope: None,
            preset_auto_compaction: true,
            session_auto_compaction: true,
            app_auto_compaction: true,
        })
    }

    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    pub fn session_dir(&self) -> &Path {
        &self.session_dir
    }

    pub fn preset_id(&self) -> &str {
        &self.preset_id
    }

    pub fn set_preset_auto_compaction(&mut self, allowed: bool) {
        self.preset_auto_compaction = allowed;
        self.config.compaction.enabled = allowed && self.app_auto_compaction && self.session_auto_compaction;
    }

    /// Global budgets are refreshed between operations, never in the middle of a cut.
    /// An absent app setting follows the preset; a persisted session opt-out is sticky.
    pub fn apply_desktop_compaction(&mut self, settings: Option<&Value>, session_allowed: Option<bool>) -> Result<(), String> {
        let value = settings.filter(|v| !v.is_null()).cloned().unwrap_or_else(|| json!({}));
        let mut budget: crate::CompactionConfig = serde_json::from_value(value.clone())
            .map_err(|e| format!("Invalid ai.compaction configuration: {e}"))?;
        self.app_auto_compaction = value.get("enabled").and_then(Value::as_bool).unwrap_or(true);
        if let Some(allowed) = session_allowed { self.session_auto_compaction = allowed; }
        budget.enabled = self.preset_auto_compaction && self.session_auto_compaction && self.app_auto_compaction;
        self.config.compaction = budget;
        self.config.context_window.get_or_insert(crate::image_budget::DEFAULT_FALLBACK_CONTEXT_WINDOW);
        Ok(())
    }

    pub fn config(&self) -> &KernelConfig {
        &self.config
    }

    pub fn config_mut(&mut self) -> &mut KernelConfig {
        &mut self.config
    }

    pub fn meta(&self) -> &SessionMeta {
        &self.meta
    }

    pub fn meta_mut(&mut self) -> &mut SessionMeta {
        &mut self.meta
    }

    /// Replace the active branch's wire history with `items` (e.g., when synchronizing an
    /// externally recovered or pre-populated Freehand `transcript.json` into `SessionTree`).
    pub fn replace_wire_history(&mut self, items: Vec<Value>) -> Result<(), KernelError> {
        let tree_path = self.session_dir.join("session.jsonl");
        let workspace_hint = self.ports.workspace.root_path().to_string_lossy().into_owned();
        let provider = self.config.provider;
        if self.tree.active_wire_items(provider) == items {
            return Ok(());
        }
        // Reset session.jsonl cleanly and seed each wire item in order.
        let _ = std::fs::remove_file(&tree_path);
        let mut tree = SessionTree::open_or_create(&tree_path, workspace_hint, &self.preset_id)?;
        for item in items {
            tree.append_wire_item(None, provider, item, None)?;
        }
        self.tree = tree;
        Ok(())
    }

    /// Snapshot of session runtime telemetry (cache hit rate, tool latency P50/P95, truncations, loop interventions).
    pub fn runtime_metrics(&self) -> SessionRuntimeMetrics {
        self.telemetry.snapshot(&self.meta)
    }

    /// Canonical one-line resource meter (used by Freehand preset when `config.status_line == true`).
    pub fn format_status_line(&self) -> String {
        let m = &self.meta;
        let cost = if m.cost_known {
            format!(" | ${:.2}", m.cost_usd)
        } else {
            String::new()
        };
        let window = match self.config.context_window {
            Some(w) if w > 0 => format!(" / {}", format_commas_u64(w)),
            _ => String::new(),
        };
        let high_hint = match self.config.context_window {
            Some(w)
                if w > 0 && m.last_context_tokens.saturating_mul(100) >= w.saturating_mul(80) =>
            {
                " | context >=80%; consider trimming stale outputs in transcript.json"
            }
            _ => "",
        };
        let cache_pct = if m.input_tokens > 0 {
            format!(" / {:.0}%", m.cache_hit_ratio() * 100.0)
        } else {
            String::new()
        };
        let mins = (unix_now_secs() - m.t0).max(0.0) / 60.0;
        format!(
            "[harness] turn {} | context {}{} tokens | total in {} (cached {}{}) out {}{} | {:.1} min elapsed{}",
            m.turn,
            format_commas_u64(m.last_context_tokens),
            window,
            format_commas_u64(m.input_tokens),
            format_commas_u64(m.cached_tokens),
            cache_pct,
            format_commas_u64(m.output_tokens),
            cost,
            mins,
            high_hint
        )
    }
    pub fn tree(&self) -> &SessionTree {
        &self.tree
    }

    pub fn queue(&self) -> DualInputQueue {
        self.queue.clone()
    }

    pub fn tools(&self) -> &ToolRegistry {
        &self.tools
    }

    pub fn extensions(&self) -> &ExtensionRuntime {
        &self.extensions
    }

    pub fn ports(&self) -> &HostPorts {
        &self.ports
    }

    /// Install a generation-aware foreground preview consumer. With this port
    /// the ordinary event sink sees only the accepted stream; maintenance is silent.
    pub fn set_stream_preview_sink(&mut self, sink: Option<Arc<dyn StreamPreviewSink>>) {
        self.stream_preview = sink;
    }

    pub fn set_base_system_prompt(&mut self, prompt: impl Into<String>) {
        self.base_system_prompt = prompt.into();
    }

    pub fn set_active_preset_scope(
        &mut self,
        new_preset_id: impl Into<String>,
        scope: ScopeId,
    ) -> Option<ScopeId> {
        let new_id = new_preset_id.into();
        let prev_id = std::mem::replace(&mut self.preset_id, new_id.clone());
        if prev_id != new_id {
            let _ = self.tree.append(
                None,
                SessionEntryKind::ModeSwitch {
                    from_preset: prev_id.clone(),
                    to_preset: new_id.clone(),
                },
            );
            self.ports.events.emit(KernelEvent::ModeSwitched {
                from_preset: prev_id,
                to_preset: new_id,
            });
        }
        self.active_preset_scope.replace(scope)
    }

    /// Hot-switch active model & wire provider mid-session (recorded in `SessionTree`).
    pub fn switch_model(&mut self, provider: ProviderKind, model: impl Into<String>) {
        let model = model.into();
        let changed = self.config.provider != provider || self.config.model != model;
        self.config.provider = provider;
        self.config.model = model.clone();
        self.request_ends.clear();
        self.prev_cached_tokens = 0;
        if changed {
            let _ = self.tree.append(
                None,
                SessionEntryKind::ModelSwitch {
                    provider,
                    model_id: model,
                },
            );
        }
    }

    /// Switch the active `SessionTree` branch to `target_entry_id` and notify mounted extensions.
    pub async fn switch_branch(
        &mut self,
        target_entry_id: &str,
        branch_summary: Option<String>,
    ) -> Result<EntryId, KernelError> {
        let new_leaf = self.tree.switch_branch(target_entry_id, branch_summary)?;
        self.request_ends.clear();
        self.prev_cached_tokens = 0;
        self.compaction_backoff = CompactionBackoff::default();
        self.meta.compaction_usage = None;
        self.meta.epistemic_decay_cutoff = 0;
        self.meta.last_model_usage = None;
        self.extensions.run_on_branch_switch(&new_leaf).await;
        self.meta.last_context_tokens = self.context_size(&self.tree.active_wire_items(self.config.provider));
        self.save_meta();
        self.ports.events.emit(KernelEvent::BranchSwitched {
            new_leaf_id: new_leaf.clone(),
        });
        Ok(new_leaf)
    }

    /// Trigger an explicit rolling compaction on the active branch (e.g. `/compact`).
    ///
    /// Returns `(turn_id, compacted)` where `compacted == false` means the active
    /// history did not have enough safe-cuttable items to compact.
    pub async fn compact_now(
        &mut self,
        turn_id: Option<String>,
        reason: &str,
    ) -> Result<(String, bool), KernelError> {
        let turn_id = turn_id
            .filter(|id| !id.trim().is_empty())
            .unwrap_or_else(|| format!("compact_{}", uuid::Uuid::new_v4().simple()));
        let epoch = self.queue.cancel_epoch();
        self.compact_with_epoch(turn_id, reason, epoch).await
    }

    /// Hosts capture the epoch when accepting the command, before detaching work.
    pub async fn compact_with_epoch(&mut self, turn_id: String, reason: &str, epoch: u64) -> Result<(String, bool), KernelError> {
        let cancel = self.queue.reset_cancel_since(epoch);
        self.meta.turn += 1;
        self.ports.events.emit(KernelEvent::TurnStarted {
            manual_compaction: true,
            session_id: self.session_id.clone(),
            turn_id: turn_id.clone(),
            turn_index: self.meta.turn,
        });
        let wire_items = self.tree.active_wire_items(self.config.provider);
        let est = self.context_size(&wire_items);
        let result = self.run_compaction(&turn_id, reason, &wire_items, est, cancel.clone()).await;
        let (status, message) = match &result {
            _ if cancel.is_cancelled() => ("cancelled", "cancelled by user"),
            Ok(true) => ("completed", ""),
            Ok(false) => ("error", "Not enough compressible history"),
            Err(error) => ("error", error.as_str()),
        };
        self.save_meta();
        self.ports.events.emit(KernelEvent::TurnCompleted {
            session_id: self.session_id.clone(), turn_id: turn_id.clone(),
            status: status.into(), summary: message.into(),
        });
        result.map(|applied| (turn_id, applied)).map_err(KernelError::Other)
    }

    fn context_size(&self, items: &[Value]) -> u64 {
        estimate_context_tokens(&self.config, &self.effective_system_prompt(), &self.tools.wire_tool_specs(),
            items, self.meta.compaction_usage.as_ref())
    }

    fn record_terminal(&self, turn_id: &str, outcome: &KernelTurnOutcome) {
        if self.tree.path().is_none() {
            return;
        }
        let path = TurnReceipt::path(&self.session_dir, turn_id);
        let receipt = TurnReceipt::new(&self.session_id, turn_id, outcome);
        if let Err(error) = write_json_atomic(&path, &receipt) {
            self.ports.events.emit(KernelEvent::Log(format!("Failed to save terminal turn receipt: {error}")));
        }
    }

    fn save_meta(&self) {
        let path = self.session_dir.join(".state").join("meta.json");
        if self.tree.path().is_some() {
            if let Err(error) = write_json_atomic(&path, &self.meta) {
                self.ports.events.emit(KernelEvent::Log(format!("Failed to update session metadata: {error}")));
            }
        }
    }

    fn effective_system_prompt(&self) -> String {
        let mut prompt = self.extensions.render_system_prompt(&self.base_system_prompt);
        if self.tools.get("ExecCommand").is_some() {
            prompt.push_str("\n\n");
            prompt.push_str(&crate::shell::exec_shell_hint(
                self.ports.workspace.is_remote(),
                self.config.shell_executable.as_deref(),
            ));
        }
        prompt
    }

    /// Execute one interactive user turn, automatically draining any queued follow-up turns
    /// after natural settlement.
    pub async fn submit_turn(
        &mut self,
        user_text: impl Into<String>,
        images: Vec<Value>,
    ) -> KernelTurnOutcome {
        self.submit_turn_with_id(None, user_text, images).await
    }

    /// Execute one interactive user turn using an optional caller-assigned `turn_id`
    /// so host queues and UI optimistic previews stay correlated with streamed events.
    pub async fn submit_turn_with_id(
        &mut self,
        turn_id: Option<String>,
        user_text: impl Into<String>,
        images: Vec<Value>,
    ) -> KernelTurnOutcome {
        self.submit_turn_inner(turn_id, user_text.into(), images, None)
            .await
    }

    /// Execute one interactive user turn while checking that no cancellation occurred since
    /// `expected_cancel_epoch` (captured before async startup/MCP sync).
    pub async fn submit_turn_with_id_and_cancel_epoch(
        &mut self,
        turn_id: Option<String>,
        user_text: impl Into<String>,
        images: Vec<Value>,
        expected_cancel_epoch: u64,
    ) -> KernelTurnOutcome {
        self.submit_turn_inner(turn_id, user_text.into(), images, Some(expected_cancel_epoch))
            .await
    }

    async fn submit_turn_inner(
        &mut self,
        turn_id: Option<String>,
        user_text: String,
        images: Vec<Value>,
        mut expected_cancel_epoch: Option<u64>,
    ) -> KernelTurnOutcome {
        let mut next_input = Some((turn_id, user_text, images));
        let mut last_outcome = KernelTurnOutcome::Completed(String::new());

        while let Some((tid, text, imgs)) = next_input.take() {
            let epoch = expected_cancel_epoch.take();
            let outcome = self.run_single_turn(tid, text, imgs, epoch).await;
            let settled_cleanly = matches!(outcome, KernelTurnOutcome::Completed(_));
            last_outcome = outcome;
            if settled_cleanly {
                if let Some(fu) = self.queue.pop_follow_up() {
                    next_input = Some((None, fu.text, fu.images));
                }
            }
        }
        last_outcome
    }

    async fn run_single_turn(
        &mut self,
        requested_turn_id: Option<String>,
        user_text: String,
        images: Vec<Value>,
        expected_cancel_epoch: Option<u64>,
    ) -> KernelTurnOutcome {
        let cancel = match expected_cancel_epoch {
            Some(epoch) => self.queue.reset_cancel_since(epoch),
            None => self.queue.reset_cancel(),
        };
        let turn_index = self.meta.turn.saturating_add(1);
        let turn_id = requested_turn_id
            .map(|id| id.trim().to_string())
            .filter(|id| !id.is_empty())
            .unwrap_or_else(|| {
                format!("turn_{turn_index}_{}", &uuid::Uuid::new_v4().simple().to_string()[..8])
            });
        // Reject reuse before admitting even a startup-cancelled attempt. Never
        // publish a replacement receipt for an attempt that was not admitted.
        if self.tree.path().is_some() {
            if let Err(error) = std::fs::remove_file(TurnReceipt::path(&self.session_dir, &turn_id)) {
                if !matches!(
                    error.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                ) {
                    let _ = self.queue.close_steering();
                    let message = format!("Cannot clear old turn receipt: {error}");
                    self.ports.events.emit(KernelEvent::TurnCompleted {
                        session_id: self.session_id.clone(),
                        turn_id,
                        status: "error".into(),
                        summary: message.clone(),
                    });
                    return KernelTurnOutcome::Error(message);
                }
            }
        }
        if cancel.is_cancelled() {
            let _ = self.queue.close_steering();
            self.record_terminal(&turn_id, &KernelTurnOutcome::Cancelled);
            self.ports.events.emit(KernelEvent::TurnCompleted {
                session_id: self.session_id.clone(),
                turn_id,
                status: "cancelled".to_string(),
                summary: "cancelled by user".to_string(),
            });
            return KernelTurnOutcome::Cancelled;
        }
        self.meta.turn = turn_index;

        // Capture user authorship before extensions prepend notes or rewrite the request.
        let user_facts = Some(crate::compaction::FactReceipt::submitted(&user_text));
        let mut before_input = BeforeTurnInput {
            session_id: self.session_id.clone(),
            turn_id: turn_id.clone(),
            turn_index,
            user_text,
            prepended_notes: Vec::new(),
            abort_reason: None,
        };
        self.extensions.run_before_turn(&mut before_input).await;
        if let Some(reason) = before_input.abort_reason {
            let _ = self.queue.close_steering();
            self.ports.events.emit(KernelEvent::TurnStarted {
                manual_compaction: false,
                session_id: self.session_id.clone(),
                turn_id: turn_id.clone(),
                turn_index,
            });
            let outcome = KernelTurnOutcome::Aborted(reason.clone());
            self.record_terminal(&turn_id, &outcome);
            self.ports.events.emit(KernelEvent::TurnCompleted {
                session_id: self.session_id.clone(),
                turn_id,
                status: "aborted".to_string(),
                summary: reason,
            });
            return outcome;
        }

        self.queue.open_steering();
        self.ports.events.emit(KernelEvent::TurnStarted {
            manual_compaction: false,
            session_id: self.session_id.clone(),
            turn_id: turn_id.clone(),
            turn_index,
        });

        if let Some(cp_id) = self
            .ports
            .checkpoints
            .capture_boundary(
                &self.session_id,
                &turn_id,
                turn_index,
                CheckpointBoundary::BeforeTurn,
            )
            .await
        {
            let _ = self.tree.append(
                Some(turn_id.clone()),
                SessionEntryKind::CheckpointRef {
                    checkpoint_id: cp_id,
                    boundary: CheckpointBoundary::BeforeTurn,
                },
            );
        }

        // Compose initial user message parts (prepended extension notes + user text + images).
        let mut parts: Vec<Value> = Vec::new();
        for note in &before_input.prepended_notes {
            if !note.trim().is_empty() {
                parts.push(json!({ "type": "input_text", "text": note }));
            }
        }
        if !before_input.user_text.is_empty() || images.is_empty() {
            parts.push(json!({ "type": "input_text", "text": before_input.user_text }));
        }
        parts.extend(images);

        let provider = Provider::new(self.config.provider);
        let user_wire = provider.user_message(&parts);
        let submitted = self.tree.append_wire_item_with_receipt(
            Some(turn_id.clone()),
            self.config.provider,
            user_wire,
            Some(DisplayHint {
                role: Some("user".into()),
                preview: Some(before_input.user_text.chars().take(120).collect()),
                tool_name: None,
            }),
            user_facts,
        );

        let max_rounds = self.config.max_turns.unwrap_or(DEFAULT_MAX_ROUNDS_PER_TURN);
        let mut round_index = 0u64;
        let mut overflow_retry = false;
        let mut edited_rollback_retry = false;
        let mut batch_tracker = TurnBatchTracker::default();

        let outcome = 'rounds: loop {
            if let Err(error) = &submitted {
                break KernelTurnOutcome::Error(format!("Failed to persist user input: {error}"));
            }
            if cancel.is_cancelled() {
                break KernelTurnOutcome::Cancelled;
            }
            if round_index >= max_rounds {
                break KernelTurnOutcome::StoppedMaxTurns(format!(
                    "reached max rounds ({max_rounds})"
                ));
            }
            if let Some(max_cost) = self.config.max_cost_usd {
                if self.meta.cost_known && self.meta.cost_usd >= max_cost {
                    break KernelTurnOutcome::StoppedMaxCost(format!(
                        "cost ${:.4} reached max_cost_usd ${:.4}",
                        self.meta.cost_usd, max_cost
                    ));
                }
            }

            round_index += 1;
            let system_prompt = self.effective_system_prompt();
            let wire_tools = self.tools.wire_tool_specs();
            let mut wire_items = self.tree.active_wire_items(self.config.provider);
            let decay_policy = EpistemicDecayPolicy::default();

            // 先按粘性截止点静默应用先前已激活的 epistemic-decay 折叠，确保：
            // 1) 已折叠前缀在后续轮次中字节恒定，不会展开破坏 Prompt Cache；
            // 2) `estimate_context_tokens` 与上轮 `record_usage` 记录的 `compaction_usage.prefix` 口径一致。
            if self.meta.epistemic_decay_cutoff > wire_items.len() {
                self.meta.epistemic_decay_cutoff = 0;
            }
            if self.meta.epistemic_decay_cutoff > 0 {
                let _ = fold_aged_tool_outputs_up_to(
                    &mut wire_items,
                    self.config.provider,
                    decay_policy,
                    self.meta.epistemic_decay_cutoff,
                );
            }

            // Auto-compaction check if enabled.
            let comp_settings = resolve_settings(&self.config);
            let mut decay_eligible_est: Option<(u64, u64)> = None;
            if comp_settings.enabled && !overflow_retry && self.compaction_backoff.ready(Instant::now()) {
                if let Some(threshold) = effective_threshold(&self.config, &comp_settings) {
                    let est = estimate_context_tokens(
                        &self.config,
                        &system_prompt,
                        &wire_tools,
                        &wire_items,
                        self.meta.compaction_usage.as_ref(),
                    );
                    if est >= threshold {
                        match self.run_compaction(&turn_id, "threshold", &wire_items, est, cancel.clone()).await {
                            Ok(true) => wire_items = self.tree.active_wire_items(self.config.provider),
                            Ok(false) => {
                                decay_eligible_est = Some((est, threshold));
                            }
                            Err(_) if !cancel.is_cancelled() => {
                                self.compaction_backoff.failed(Instant::now());
                                decay_eligible_est = Some((est, threshold));
                            }
                            Err(_) => {},
                        }
                        if cancel.is_cancelled() { break KernelTurnOutcome::Cancelled; }
                    } else if est.saturating_mul(100) >= threshold.saturating_mul(85) {
                        decay_eligible_est = Some((est, threshold));
                    }
                }
            } else if !comp_settings.enabled {
                if let Some(threshold) = effective_threshold(&self.config, &comp_settings) {
                    let est = estimate_context_tokens(
                        &self.config,
                        &system_prompt,
                        &wire_tools,
                        &wire_items,
                        self.meta.compaction_usage.as_ref(),
                    );
                    if est.saturating_mul(100) >= threshold.saturating_mul(85) {
                        decay_eligible_est = Some((est, threshold));
                    }
                }
            }

            // 仅当上下文压力再次逼近阈值（>=85%）且可折叠区间有推进时，单调推进粘性截止点。
            // 绝不改写 `SessionTree`，也绝不在低压轮次展开已折叠区间。
            if decay_eligible_est.is_some() {
                let target_cutoff = wire_items.len().saturating_sub(decay_policy.protect_recent_items);
                if target_cutoff > self.meta.epistemic_decay_cutoff {
                    let decay = fold_aged_tool_outputs_up_to(
                        &mut wire_items,
                        self.config.provider,
                        decay_policy,
                        target_cutoff,
                    );
                    if decay.folded_outputs > 0 {
                        self.meta.epistemic_decay_cutoff = target_cutoff;
                        self.meta.epistemic_decay_folds = self
                            .meta
                            .epistemic_decay_folds
                            .saturating_add(decay.folded_outputs as u64);
                        self.ports.events.emit(KernelEvent::Log(format!(
                            "[harness] epistemic_decay_folded outputs={} chars_reclaimed={} cutoff={}",
                            decay.folded_outputs, decay.chars_reclaimed, target_cutoff
                        )));
                    }
                }
            }

            // Stage-1 Pi context transform hook (ephemeral copy — never mutates SessionTree).
            let pre_transform_items = wire_items.clone();
            {
                let mut tctx = TransformContextInput {
                    session_id: &self.session_id,
                    turn_id: &turn_id,
                    round_index,
                    provider: self.config.provider,
                    config: &self.config,
                    wire_items: &mut wire_items,
                };
                self.extensions.run_transform_context(&mut tctx).await;
            }
            let context_edited_externally = wire_items != pre_transform_items;
            if context_edited_externally {
                self.meta.transcript_edits += 1;
            }
            crate::image_budget::project_wire_images(&mut wire_items, self.config.provider, &system_prompt, &wire_tools,
                &crate::image_budget::ImageBudgetConfig::from_freehand_config(&self.config));

            if !overflow_retry && !edited_rollback_retry {
            self.ports.events.emit(KernelEvent::ModelRoundStarted {
                turn_id: turn_id.clone(),
                round_index,
                model: self.config.model.clone(),
                provider: self.config.provider,
            });
            }

            let resp = match self
                .call_model_with_retry(
                    &system_prompt, &wire_items, &wire_tools, cancel.clone(), Some((&turn_id, round_index)),
                )
                .await
            {
                Ok(r) => r,
                Err(KernelCallError::Cancelled) => break KernelTurnOutcome::Cancelled,
                Err(KernelCallError::Model(err)) => {
                    if is_context_overflow(&err) {
                        if !overflow_retry {
                            // Emergency overflow compaction rescues even when proactive compaction
                            // is disabled (e.g. Freehand default), matching Freehand semantics.
                            // Transform hooks operate on an ephemeral request, never use their
                            // array indexes as persistent transcript boundaries.
                            let active = self.tree.active_wire_items(self.config.provider);
                            let est = self.context_size(&active);
                            if matches!(self.run_compaction(&turn_id, "overflow", &active, est, cancel.clone()).await, Ok(true)) {
                                overflow_retry = true;
                                round_index -= 1; // retry the rejected call even at the round limit
                                continue;
                            }
                            if cancel.is_cancelled() { break KernelTurnOutcome::Cancelled; }
                        }
                        break KernelTurnOutcome::ContextFull(err.to_string());
                    }
                    if context_edited_externally
                        && !edited_rollback_retry
                        && (400..500).contains(&err.status)
                    {
                        // Roll back the rejected external transcript edit and inform the model.
                        if let Some(leaf) = self.tree.active_leaf_id().map(ToOwned::to_owned) {
                            self.extensions.run_on_branch_switch(&leaf).await;
                        }
                        let mut note_items = Vec::new();
                        Provider::new(self.config.provider).append_note(
                            &mut note_items,
                            &self.config.model,
                            &format!(
                                "[harness] the API rejected your edited transcript (HTTP {}: {}). Rolled back to the last good transcript.",
                                err.status, err.body
                            ),
                        );
                        for note in note_items {
                            let _ = self.tree.append_wire_item(
                                Some(turn_id.clone()),
                                self.config.provider,
                                note,
                                Some(DisplayHint {
                                    role: Some("developer".into()),
                                    preview: Some("rolled back rejected transcript edit".into()),
                                    tool_name: None,
                                }),
                            );
                        }
                        edited_rollback_retry = true;
                        round_index -= 1;
                        continue;
                    }
                    break KernelTurnOutcome::Error(err.to_string());
                }
            };

            overflow_retry = false;
            edited_rollback_retry = false;
            // Update accounting + CacheBreak telemetry.
            self.account_model_call(&turn_id, &resp).await;
            self.record_usage(&turn_id, &resp, round_index, &system_prompt, &wire_tools, &wire_items);

            let active_provider = Provider::new(self.config.provider);
            let (new_items, tool_calls, reply_text) =
                active_provider.digest(&resp, self.config.keep_reasoning_items);

            for item in new_items {
                if let Err(error) = self.tree.append_wire_item(
                    Some(turn_id.clone()),
                    self.config.provider,
                    item,
                    Some(DisplayHint {
                        role: Some("assistant".into()),
                        preview: Some(reply_text.chars().take(120).collect()),
                        tool_name: None,
                    }),
                ) {
                    // Do not dispatch a partially recorded set of model intents.
                    break 'rounds KernelTurnOutcome::Error(format!(
                        "Failed to persist model response: {error}"
                    ));
                }
            }

            if tool_calls.is_empty() {
                // Check steering first in case the user sent a redirect during streaming.
                let steered = match self.drain_and_inject_steering(&turn_id) {
                    Ok(count) => count,
                    Err(error) => break KernelTurnOutcome::Error(format!("Failed to persist steering: {error}")),
                };
                if steered > 0 {
                    batch_tracker = TurnBatchTracker::default();
                    continue;
                }
                // Ask extensions (e.g., VerifyLoop) whether this turn may settle.
                let extensions = self.extensions.clone();
                let mut settle = AfterTurnContext {
                    session: self,
                    turn_id: &turn_id,
                    reply_text: &reply_text,
                    round_index,
                    cancel: &cancel,
                    persistence_error: None,
                };
                let decision = extensions.run_after_turn_with_context(&mut settle).await;
                if let Some(error) = settle.persistence_error {
                    break KernelTurnOutcome::Error(error);
                }
                // Cancellation while running the last check must beat a late zero exit.
                if cancel.is_cancelled() {
                    break KernelTurnOutcome::Cancelled;
                }
                match decision {
                    AfterTurnDecision::Settle => break KernelTurnOutcome::Completed(reply_text),
                    AfterTurnDecision::Blocked(reason) => break KernelTurnOutcome::Aborted(reason),
                    AfterTurnDecision::ContinueWithFeedback(feedback) => {
                        if let Err(err) =
                            self.append_turn_feedback(&turn_id, "[verify-feedback]", &feedback)
                        {
                            break KernelTurnOutcome::Error(format!(
                                "Failed to persist verification feedback: {err}"
                            ));
                        }
                        batch_tracker = TurnBatchTracker::default();
                        continue;
                    }
                }
            }

            // Execute tool batch (concurrent read-only / serial mutating) + checkpoint.
            let (batch, batch_outcomes) = match self
                .execute_tool_batch(&turn_id, tool_calls, cancel.clone())
                .await
            {
                Ok(res) => res,
                Err(error) => break KernelTurnOutcome::Error(error),
            };
            if self.config.status_line
                && self.preset_id == "freehand"
                && !cancel.is_cancelled()
            {
                let meter = self.format_status_line();
                self.ports.events.emit(KernelEvent::Log(meter.clone()));
                let mut note_items = Vec::new();
                Provider::new(self.config.provider).append_note(
                    &mut note_items,
                    &self.config.model,
                    &meter,
                );
                for note in note_items {
                    let _ = self.tree.append_wire_item(
                        Some(turn_id.clone()),
                        self.config.provider,
                        note,
                        Some(DisplayHint {
                            role: Some("developer".into()),
                            preview: Some(meter.chars().take(120).collect()),
                            tool_name: None,
                        }),
                    );
                }
            }
            // A redirect is new context; don't attach a stale nudge after it.
            let steered = match self.drain_and_inject_steering(&turn_id) {
                Ok(count) => count,
                Err(error) => break KernelTurnOutcome::Error(format!("Failed to persist steering: {error}")),
            };
            if steered > 0 {
                batch_tracker = TurnBatchTracker::default();
            } else if !cancel.is_cancelled() {
                let exact_feedback = batch_tracker
                    .feedback(self.extensions.workspace_generation(), &batch)
                    .map(str::to_owned);
                let progress_feedback = batch_tracker.observe_progress(&batch_outcomes);
                if let Some(feedback) = exact_feedback.or(progress_feedback) {
                    self.meta.loop_interventions = self.meta.loop_interventions.saturating_add(1);
                    self.ports.events.emit(KernelEvent::Log(format!(
                        "[harness] loop_intervention count={}",
                        self.meta.loop_interventions
                    )));
                    if let Err(error) =
                        self.append_turn_feedback(&turn_id, "[batch-feedback]", &feedback)
                    {
                        break KernelTurnOutcome::Error(format!(
                            "Failed to persist batch feedback: {error}"
                        ));
                    }
                }
            }
        };

        // Atomically close mid-turn steering intake before async post-turn checkpointing.
        // Any directive that arrived after the last steering drain is preserved as a
        // high-priority follow-up on clean completion rather than silently discarded.
        let leftover_steering = self.queue.close_steering();
        if !leftover_steering.is_empty() && matches!(outcome, KernelTurnOutcome::Completed(_)) {
            self.queue.requeue_steering_as_follow_up(leftover_steering);
        }

        self.record_terminal(&turn_id, &outcome);
        self.meta.status = outcome.status_str().to_string();
        self.meta.finish_summary = Some(outcome.summary_text().to_string());
        self.meta.elapsed_s = (unix_now_secs() - self.meta.t0).max(0.0);
        self.save_meta();

        if let Some(cp_id) = self
            .ports
            .checkpoints
            .capture_boundary(
                &self.session_id,
                &turn_id,
                turn_index,
                CheckpointBoundary::AfterTurn,
            )
            .await
        {
            let _ = self.tree.append(
                Some(turn_id.clone()),
                SessionEntryKind::CheckpointRef {
                    checkpoint_id: cp_id,
                    boundary: CheckpointBoundary::AfterTurn,
                },
            );
        }

        self.ports.events.emit(KernelEvent::TurnCompleted {
            session_id: self.session_id.clone(),
            turn_id,
            status: outcome.status_str().to_string(),
            summary: outcome.summary_text().to_string(),
        });
        outcome
    }

    fn append_turn_feedback(
        &mut self,
        turn_id: &str,
        label: &str,
        feedback: &str,
    ) -> Result<(), KernelError> {
        let wire = Provider::new(self.config.provider)
            .user_message(&[json!({ "type": "input_text", "text": feedback })]);
        self.tree.append_wire_item(
            Some(turn_id.to_owned()),
            self.config.provider,
            wire,
            Some(DisplayHint {
                role: Some("user".into()),
                preview: Some(label.to_owned()),
                tool_name: None,
            }),
        )?;
        Ok(())
    }

    fn drain_and_inject_steering(&mut self, turn_id: &str) -> Result<usize, KernelError> {
        let items = self.queue.drain_steering();
        let count = items.len();
        let provider = Provider::new(self.config.provider);
        for item in items {
            let mut parts = vec![json!({ "type": "input_text", "text": item.text })];
            parts.extend(item.images);
            let wire = provider.user_message(&parts);
            self.tree.append_wire_item_with_receipt(
                Some(turn_id.to_string()), self.config.provider, wire,
                Some(DisplayHint {
                    role: Some("user".into()),
                    preview: Some(item.text.chars().take(120).collect()),
                    tool_name: None,
                }),
                Some(crate::compaction::FactReceipt::submitted(&item.text)),
            )?;
            self.ports.events.emit(KernelEvent::SteeringInjected {
                steering_id: item.id,
                text: item.text,
            });
        }
        Ok(count)
    }

    async fn execute_tool_batch(
        &mut self,
        turn_id: &str,
        calls: Vec<ExtractedToolCall>,
        cancel: tokio_util::sync::CancellationToken,
    ) -> Result<(Vec<BatchObservation>, Vec<(String, bool)>), String> {
        let mut checkpoint = BatchCheckpoint::begin(
            self,
            turn_id,
            calls.iter().map(|c| c.call_id.clone()).collect(),
        )?;
        let generation = self.extensions.workspace_generation();
        let mut observations = Vec::with_capacity(calls.len());
        let mut outcomes: Vec<(String, bool)> = Vec::with_capacity(calls.len());
        let mut attached_images: Vec<Value> = Vec::new();
        let mut image_sources: Vec<String> = Vec::new();

        let preview_limit = batch_preview_limit(self.config.tool_output_max_chars, calls.len());
        let max_conc = self.config.max_concurrent_tools.max(1);
        let cfg_arc = Arc::new(self.config.clone());

        // Partition consecutive concurrency-safe calls into parallel waves, keeping
        // non-concurrent calls strictly serial.
        let mut idx = 0usize;
        while idx < calls.len() {
            if cancel.is_cancelled() {
                for rem in &calls[idx..] {
                    checkpoint.commit_result(
                        &mut self.tree,
                        rem.call_id.clone(),
                        "[interrupted by the user before this finished]",
                        None,
                        None,
                    )?;
                }
                break;
            }

            let is_safe = |c: &ExtractedToolCall| -> bool {
                is_call_concurrency_safe(&self.tools, c)
            };

            let results = if is_safe(&calls[idx]) {
                let start = idx;
                while idx < calls.len() && is_safe(&calls[idx]) {
                    idx += 1;
                }
                if idx - start >= 2 {
                    self.ports.events.emit(KernelEvent::Log(format!(
                        "[harness] concurrent_wave count={}",
                        idx - start
                    )));
                }
                let sem = Arc::new(Semaphore::new(max_conc));
                let futs = calls[start..idx].iter().map(|call| {
                    let sem = Arc::clone(&sem);
                    let call = call.clone();
                    let tools = self.tools.clone();
                    let extensions = self.extensions.clone();
                    let ports = self.ports.clone();
                    let cfg = Arc::clone(&cfg_arc);
                    let session_id = self.session_id.clone();
                    let session_dir = self.session_dir.clone();
                    let turn_id = turn_id.to_string();
                    let cancel = cancel.clone();
                    async move {
                        let _permit = sem.acquire_owned().await;
                        run_one_tool_call(
                            call,
                            tools,
                            extensions,
                            ports,
                            cfg,
                            session_id,
                            session_dir,
                            turn_id,
                            cancel,
                        )
                        .await
                    }
                });
                join_all(futs).await
            } else {
                let call = calls[idx].clone();
                idx += 1;
                vec![
                    run_one_tool_call(
                        call,
                        self.tools.clone(),
                        self.extensions.clone(),
                        self.ports.clone(),
                        Arc::clone(&cfg_arc),
                        self.session_id.clone(),
                        self.session_dir.clone(),
                        turn_id.to_string(),
                        cancel.clone(),
                    )
                    .await,
                ]
            };
            for (call_id, tool_name, mut output, mut completion) in results {
                let truncated_info = guard_tool_output_for_context(
                    &mut output,
                    &mut completion,
                    preview_limit,
                    self.tree.path().is_some().then_some(self.session_dir.as_path()),
                );
                if let Some((orig_chars, kept_chars)) = truncated_info {
                    self.meta.tool_output_truncations =
                        self.meta.tool_output_truncations.saturating_add(1);
                    self.meta.tool_output_chars_saved = self
                        .meta
                        .tool_output_chars_saved
                        .saturating_add(orig_chars.saturating_sub(kept_chars) as u64);
                    self.ports.events.emit(KernelEvent::Log(format!(
                        "[harness] tool_output_truncated tool={tool_name} orig_chars={orig_chars} kept_chars={kept_chars}"
                    )));
                }
                let (duration_ms, effective_tool) = match completion.event.as_ref() {
                    Some(KernelEvent::ToolCompleted {
                        duration_ms,
                        effective_tool_name,
                        ..
                    }) => (
                        *duration_ms,
                        effective_tool_name
                            .clone()
                            .unwrap_or_else(|| tool_name.clone()),
                    ),
                    _ => (0, tool_name.clone()),
                };
                let failed = is_effective_tool_failure(&output);
                self.meta.tool_latency_ms_total = self
                    .meta
                    .tool_latency_ms_total
                    .saturating_add(duration_ms);
                if failed {
                    self.meta.tool_errors = self.meta.tool_errors.saturating_add(1);
                }
                self.telemetry
                    .record_tool(&effective_tool, duration_ms, failed);
                outcomes.push((effective_tool, failed));
                checkpoint.commit_result(
                    &mut self.tree,
                    call_id,
                    &output.content_for_llm,
                    Some(tool_name.clone()),
                    completion.fact_receipt.take(),
                )?;
                self.meta.tool_calls += 1;
                if tool_name == "bash" || tool_name == "ExecCommand" {
                    self.meta.bash_calls += 1;
                }
                if !failed && !output.images.is_empty() {
                    let cap = crate::image_budget::DEFAULT_MAX_IMAGES_PER_REQUEST;
                    let remaining = cap.saturating_sub(attached_images.len());
                    if remaining > 0 {
                        let take = output.images.len().min(remaining);
                        attached_images.extend(output.images.iter().take(take).cloned());
                        image_sources.push(tool_name.clone());
                    }
                }
                if self.extensions.workspace_generation() == generation {
                    observations.push(completion.observation(&tool_name, output));
                }
                if let Some(event) = completion.event {
                    self.ports.events.emit(event);
                }
            }
        }
        checkpoint.finish()?;
        if !attached_images.is_empty() {
            let count = attached_images.len();
            let sources = image_sources.join(", ");
            let note = format!(
                "[Tool visual attachment: {count} image(s) from {sources}. Inspect directly; historical images will be downgraded automatically on later turns.]"
            );
            let mut parts = Vec::with_capacity(count + 1);
            parts.push(json!({ "type": "input_text", "text": note }));
            parts.extend(attached_images);
            let wire = Provider::new(self.config.provider).user_message(&parts);
            self.meta.images = self.meta.images.saturating_add(count as u64);
            self.tree
                .append_wire_item_with_receipt(
                    Some(turn_id.to_string()),
                    self.config.provider,
                    wire,
                    Some(DisplayHint {
                        role: Some("user".into()),
                        preview: Some(format!("[tool visual attachment: {count} image(s)]")),
                        tool_name: None,
                    }),
                    None,
                )
                .map_err(|err| format!("Failed to persist tool visual attachment: {err}"))?;
        }
        if self.extensions.workspace_generation() != generation {
            return Ok((vec![BatchObservation::PossibleFileChange], outcomes));
        }
        Ok((observations, outcomes))
    }

    fn record_usage(
        &mut self,
        turn_id: &str,
        resp: &NormalizedResponse,
        round_index: u64,
        system_prompt: &str,
        wire_tools: &[Value],
        wire_items: &[Value],
    ) {
        let measured = resp.usage.input_tokens;
        let context_tokens = if measured > 0 { measured } else {
            estimate_context_tokens(&self.config, system_prompt, wire_tools, wire_items, self.meta.compaction_usage.as_ref())
        };
        self.meta.last_context_tokens = context_tokens;
        self.meta.last_model_usage = self.tree.active_leaf_id().map(|leaf| crate::config::ModelUsageSnapshot {
            leaf_id: leaf.to_owned(), turn_id: turn_id.to_owned(), input_tokens: context_tokens,
            estimated: measured == 0, output_tokens: resp.usage.output_tokens,
            timestamp_ms: crate::session_tree::unix_now_ms(), context_window: self.config.context_window,
        });
        if measured > 0 {
            self.meta.compaction_usage = Some(make_usage_checkpoint(
                &self.config, system_prompt, wire_tools, wire_items, measured,
            ));
        }

        // CacheBreak diagnostic when cached tokens drop significantly on consecutive rounds.
        let prompt_fp = crate::compaction::fingerprint(system_prompt);
        let tools_fp = crate::compaction::fingerprint(wire_tools);
        let prompt_changed = self
            .telemetry
            .last_request_prompt_fingerprint
            .as_deref()
            .is_some_and(|prev| prev != prompt_fp);
        let tools_changed = self
            .telemetry
            .last_request_tools_fingerprint
            .as_deref()
            .is_some_and(|prev| prev != tools_fp);
        if self.prev_cached_tokens >= 2048
            && resp.usage.cached_tokens + 1024 < self.prev_cached_tokens
        {
            let drop_tokens = self
                .prev_cached_tokens
                .saturating_sub(resp.usage.cached_tokens);
            let reason = match (prompt_changed, tools_changed) {
                (true, true) => {
                    "prompt cache read tokens dropped after system prompt and tool schema changed"
                }
                (true, false) => "prompt cache read tokens dropped after system prompt changed",
                (false, true) => "prompt cache read tokens dropped after tool schema changed",
                (false, false) => "prompt cache read tokens dropped unexpectedly",
            };
            self.ports.events.emit(KernelEvent::CacheBreak {
                round: round_index,
                prev_cached_tokens: self.prev_cached_tokens,
                curr_cached_tokens: resp.usage.cached_tokens,
                drop_tokens,
                reason: reason.to_string(),
            });
        }
        self.telemetry.last_request_prompt_fingerprint = Some(prompt_fp);
        self.telemetry.last_request_tools_fingerprint = Some(tools_fp);
        if resp.usage.cached_tokens > 0 {
            self.prev_cached_tokens = resp.usage.cached_tokens;
        }
        self.ports.events.emit(KernelEvent::UsageUpdated {
            model_config_id: self.config.metadata.get("catalog_model_id").cloned(),
            reported_total_tokens: resp.usage.total_tokens,
            cached_tokens_available: resp.usage.cached_tokens_available,
            cache_write_tokens: resp.usage.cache_write_tokens,
            is_subagent: self.config.metadata.get("is_subagent").is_some_and(|v| v == "true"),
            input_tokens: resp.usage.input_tokens,
            cached_tokens: resp.usage.cached_tokens,
            output_tokens: resp.usage.output_tokens,
            reasoning_tokens: resp.usage.reasoning_tokens,
            context_tokens: self.meta.last_context_tokens,
            context_window: self.config.context_window,
            compression_threshold: self.config.compaction.enabled.then(|| effective_threshold(&self.config, &resolve_settings(&self.config))).flatten(),
            total_cost_usd: self.meta.cost_usd,
            cost_known: self.meta.cost_known,
        });
    }

    async fn account_model_call(&mut self, turn_id: &str, resp: &NormalizedResponse) {
        self.meta.model_calls += 1;
        if resp.usage.total_tokens.is_some() {
            let receipt = crate::ports::ModelCallUsage::new(turn_id, &self.config, resp);
            self.ports.events.record_model_usage(receipt).await;
        }
        self.meta.input_tokens += resp.usage.input_tokens;
        self.meta.cached_tokens += resp.usage.cached_tokens;
        self.meta.cache_write_tokens += resp.usage.cache_write_tokens;
        self.meta.output_tokens += resp.usage.output_tokens;
        self.meta.reasoning_tokens += resp.usage.reasoning_tokens;
        self.meta.model_latency_s += resp.latency_s;
        if let Some(turn_cost) = compute_cost_usd(
            &self.config.model,
            self.config.pricing_per_token.as_ref(),
            &resp.usage,
        ) {
            self.meta.cost_usd += turn_cost;
        } else {
            self.meta.cost_known = false;
        }

    }

    async fn run_compaction(
        &mut self, turn_id: &str, reason: &str, items: &[Value], tokens_before: u64,
        cancel: tokio_util::sync::CancellationToken,
    ) -> Result<bool, String> {
        let settings = resolve_settings(&self.config);
        let threshold = effective_threshold(&self.config, &settings).unwrap_or(tokens_before);
        let mut keep = settings.keep_recent_tokens.min(threshold / 2);
        if reason != "threshold" {
            // Manual requests and provider rejections can occur below the rolling tail budget.
            let history_tokens = estimate_context_tokens(&self.config, "", &[], items, None);
            keep = keep.min(history_tokens / 2);
        }
        let previous_summary = self.tree.active_branch().into_iter().rev().find_map(|e| match &e.kind {
            SessionEntryKind::Compaction { summary, .. } => Some(summary.as_str()),
            _ => None,
        });
        let prepared = compaction_cut(items, keep, self.config.provider, previous_summary);
        if prepared.is_none() && reason != "manual" { return Ok(false); }
        let id = format!("cmp_{}", uuid::Uuid::new_v4().simple());
        let window = crate::image_budget::ImageBudgetConfig::from_freehand_config(&self.config).effective_context_window();
        self.ports.events.emit(KernelEvent::CompactionStarted {
            compression_id: id.clone(), context_window: window, tokens_before, reason: reason.to_owned(),
        });
        let Some(prepared) = prepared else {
            self.ports.events.emit(KernelEvent::CompactionFailed { error: "Not enough compressible history".into() });
            return Ok(false);
        };
        let started = Instant::now();
        let result = async {
            self.extensions.validate_compaction_projection(items)?;
            let anchor = if prepared.kept.is_empty() { None } else {
                Some(self.tree.retained_tail_anchor(self.config.provider, &prepared.kept)
                    .ok_or("The retained history is not a native transcript boundary")?)
            };
            let manifest = self.tree.prepare_compaction_manifest(anchor.as_deref())
                .map_err(|e| e.to_string())?;
            self.ports.events.emit(KernelEvent::CompactionProgress { stage: "summarizing" });
            let directive = self.extensions.run_before_compaction(tokens_before, reason).await;
            let source = if directive.override_summary.is_some() { "extension" } else { "model" };
            let summary = if let Some(summary) = directive.override_summary { summary } else {
                let mut history = prepared.history;
                history.extend(prepared.split_prefix);
                let transcript = serialize_for_summary(&history, self.config.provider);
                self.summarize(turn_id, &transcript, prepared.previous_summary, directive.custom_guidance.as_deref(), cancel.clone()).await?
            };
            let summary = summary.trim();
            if summary.is_empty() { return Err("Compaction summarizer returned an empty summary".into()); }
            // Price precisely the same native message that cold replay will emit.
            let mut next = vec![summary_item(self.config.provider, summary, Some(&manifest))];
            next.extend(prepared.kept);
            let prompt = self.effective_system_prompt();
            let tools = self.tools.wire_tool_specs();
            let estimate = |items: &[Value]| estimate_context_tokens(&self.config, &prompt, &tools, items, None);
            let after = estimate(&next);
            if after >= estimate(items) || after >= tokens_before {
                return Err("Summary would not reduce context; original history preserved".into());
            }
            if cancel.is_cancelled() { return Err("cancelled by user".into()); }
            self.ports.events.emit(KernelEvent::CompactionProgress { stage: "persisting" });
            let receipt = CompactionReceipt {
                id, trigger: reason.to_owned(), tokens_after: after, context_window: window,
                turn_index: self.meta.turn.saturating_sub(1), duration_ms: started.elapsed().as_millis() as u64,
                summary_source: source.to_string(),
            };
            self.extensions.validate_compaction_projection(items)?;
            let cut = SessionEntryKind::Compaction {
                summary: summary.to_owned(), kept_from_entry_id: anchor, tokens_before,
                archive_ref: Some(manifest.archive_ref.reference()), receipt: Some(receipt.clone()),
            };
            self.tree.append_compaction_with_manifest(Some(turn_id.to_owned()), cut, manifest)
                .map_err(|err| err.to_string())?;
            self.request_ends.clear();
            self.compaction_backoff = CompactionBackoff::default();
            self.prev_cached_tokens = 0;
            self.meta.compaction_usage = None;
            self.meta.epistemic_decay_cutoff = 0;
            self.meta.last_model_usage = None;
            self.meta.last_context_tokens = after;
            if let Err(error) = self.extensions.project_compacted_context(&next) {
                self.ports.events.emit(KernelEvent::Log(format!("Committed compaction, but transcript projection needs refresh: {error}")));
            }
            self.save_meta();
            let count = self.tree.active_branch().iter().filter(|e| matches!(e.kind, SessionEntryKind::Compaction { .. })).count();
            self.ports.events.emit(KernelEvent::CompactionCompleted {
                tokens_before, tokens_after_est: after, count, receipt, summary: summary.to_owned(),
            });
            Ok(true)
        };
        let result: Result<bool, String> = tokio::select! {
            biased;
            _ = cancel.cancelled() => Err("cancelled by user".into()),
            // The transport watches idleness per request, not across healthy summary chunks.
            result = result => result,
        };
        if let Err(error) = &result {
            self.ports.events.emit(KernelEvent::CompactionFailed { error: error.clone() });
        }
        result
    }

    /// A provider rejecting the foreground prompt may also reject a one-shot summary.
    /// Carry each checkpoint forward; don't drop the end of a giant user/tool turn.
    async fn summarize(&mut self, turn_id: &str, mut remaining: &str, mut previous: String, guidance: Option<&str>,
        cancel: tokio_util::sync::CancellationToken) -> Result<String, String> {
        let provider = Provider::new(self.config.provider);
        let budget = crate::image_budget::ImageBudgetConfig::from_freehand_config(&self.config).available_input_tokens();
        let guidance = guidance.map(|g| format!("\n\nAdditional compaction guidance:\n{g}")).unwrap_or_default();
        let mut cap = usize::MAX;
        loop {
            if cancel.is_cancelled() { return Err("cancelled by user".into()); }
            let overhead = (SUMMARY_SYSTEM.len() + summary_prompt_text("", &previous, false).len() + guidance.len()) as u64;
            let available = budget.saturating_sub(overhead.div_ceil(3) + 8);
            let mut end = remaining.len().min(cap).min(available.saturating_mul(3) as usize);
            while end > 0 && !remaining.is_char_boundary(end) { end -= 1; }
            if end == 0 && !remaining.is_empty() { return Err("No room for conversation in summary request".into()); }
            let prompt = summary_prompt_text(&remaining[..end], &previous, false) + &guidance;
            let req = [provider.user_message(&[json!({"type":"input_text","text":prompt})])];
            let resp = match self.call_model_with_retry(SUMMARY_SYSTEM, &req, &[], cancel.clone(), None).await {
                Ok(resp) => resp,
                Err(KernelCallError::Cancelled) => return Err("cancelled by user".into()),
                Err(KernelCallError::Model(e)) if end > 1 && is_context_overflow(&e) => {
                    cap = end / 2;
                    continue;
                }
                Err(KernelCallError::Model(e)) => return Err(e.to_string()),
            };
            self.account_model_call(turn_id, &resp).await;
            if resp.status != crate::providers::ResponseStatus::Completed || resp.refusal.is_some() {
                return Err("Compaction summarizer did not complete".into());
            }
            let (_, calls, text) = provider.digest(&resp, false);
            if !calls.is_empty() || text.trim().is_empty() { return Err("Compaction summarizer returned no usable summary".into()); }
            previous = text;
            remaining = &remaining[end..];
            if remaining.is_empty() { return Ok(previous); }
        }
    }

    async fn call_model_with_retry(
        &mut self,
        prompt: &str,
        items: &[Value],
        tools: &[Value],
        cancel: tokio_util::sync::CancellationToken,
        round: Option<(&str, u64)>,
    ) -> Result<NormalizedResponse, KernelCallError> {
        let maintenance = round.is_none();
        let maintenance_config = maintenance.then(|| {
            let mut cfg = self.config.clone();
            if !matches!(
                cfg.reasoning_effort.as_deref(),
                Some("off" | "none" | "minimal" | "low")
            ) {
                // A catalog may expose only toggles, budgets, or custom IDs. Use
                // its own Auto/default rather than inventing a "low" preset.
                cfg.reasoning_effort = cfg.catalog_request.is_none().then(|| "low".into());
            }
            cfg.reasoning_summary = None;
            // Provider-specific request_extra is merged *after* typed fields.
            // Keep transport/route settings, not a foreground thinking override.
            if let Some(extra) = &mut cfg.request_extra {
                for key in [
                    "reasoning_effort",
                    "reasoning",
                    "thinking",
                    "enable_thinking",
                ] {
                    extra.remove(key);
                }
                if let Some(output) = extra
                    .get_mut("output_config")
                    .and_then(Value::as_object_mut)
                {
                    output.remove("effort");
                }
            }
            cfg
        });
        let cfg = maintenance_config.as_ref().unwrap_or(&self.config);
        let provider = Provider::new(cfg.provider);
        let api_key = cfg.resolve_api_key();
        let compat = self
            .rejected_fields
            .entry(RequestRoute {
                provider: provider.kind,
                base: self.config.api_base.clone(),
                endpoint: self.config.request_url.clone(),
                deployment: self.config.deployment_model(),
            })
            .or_default();
        let mut request_retries = 0;
        let mut stream_retries = 0;
        let mut waited_s = 0.0;
        let mut cooldown_retry_announced = false;
        let mut summary_ends = Vec::new();
        // This journal cannot outlive the model call. Only its accepted response
        // reaches digest/history and execute_tool_batch; prior rounds stay sealed.
        let mut replay = crate::providers::StreamReplay::new(
            self.ports.events.as_ref(), &self.session_id, round, cfg.stream_max_retries > 0,
            self.stream_preview.as_deref(),
        );

        loop {
            if cancel.is_cancelled() {
                return Err(KernelCallError::Cancelled);
            }
            let attempt_cancel = cancel.child_token();
            replay.rewind().map_err(|e| KernelCallError::Model(ModelError::new(0, e.to_string())))?;
            let mut replay_error = None;
            let mut on_stream = |ev| {
                if replay_error.is_none() {
                    if let Err(err) = replay.next(ev) {
                        replay_error = Some(err);
                        attempt_cancel.cancel();
                    }
                }
            };
            let calltrace = &mut self.calltrace;
            let turn_num = self.meta.turn;
            let mut before_send = |info: &crate::providers::OutgoingRequestInfo<'_>| {
                if let Some(ct) = calltrace.as_mut() {
                    let _ = ct.record_encoded_request(
                        info.body,
                        info.items_key,
                        turn_num,
                        info.cache_points,
                        info.wire_bytes,
                    );
                }
            };

            let mut ctx = SendContext {
                cfg,
                prompt,
                items,
                tools,
                session_id: &self.session_id,
                api_key: api_key.as_deref(),
                request_ends: if maintenance {
                    &mut summary_ends
                } else {
                    &mut self.request_ends
                },
                no_stream_options: &mut compat.stream_options,
                unsupported_reasoning_fields: &mut compat.fields,
                cancel: attempt_cancel.clone(),
                before_send: &mut before_send,
                on_stream: &mut on_stream,
            };

            let remaining = cfg.retry_budget_s.map(|b| (b - waited_s).max(0.0));
            let already_announced = std::mem::take(&mut cooldown_retry_announced);
            let cooldown_events = Arc::clone(&self.ports.events);
            let admission = provider
                .send_with_cooldown(
                    &mut ctx,
                    &mut self.http,
                    remaining,
                    retry_backoff(request_retries),
                    already_announced,
                    Some(cooldown_events),
                )
                .await;
            // Retry.wait_s remains the advertised minimum; these counters record
            // time actually spent in shared admission, including jitter/extensions.
            if !admission.waited.is_zero() {
                self.meta.throttle_waits += 1;
                self.meta.throttle_wait_s += admission.waited.as_secs_f64();
                waited_s += admission.waited.as_secs_f64();
            }
            let result = admission.result;
            if cancel.is_cancelled() {
                return Err(KernelCallError::Cancelled);
            }
            if let Some(err) = replay_error {
                return Err(KernelCallError::Model(ModelError::new(0, err.to_string())));
            }
            let (mut error, hint, stream, retryable) = match result {
                Ok(resp) => {
                    replay.accept(|| provider.digest(&resp, cfg.keep_reasoning_items).2)
                        .map_err(|err| KernelCallError::Model(ModelError::new(0, err.to_string())))?;
                    return Ok(resp);
                }
                Err(ProviderError::Cancelled) => return Err(KernelCallError::Cancelled),
                Err(ProviderError::RequestEncoding(msg)) => {
                    return Err(KernelCallError::Model(ModelError::new(0, msg)))
                }
                Err(ProviderError::HttpStatus {
                    status,
                    body,
                    retry_after_s,
                }) => (
                    ModelError::new(status, body),
                    retry_after_s,
                    false,
                    matches!(status, 408 | 409 | 429 | 500..=599),
                ),
                Err(ProviderError::Network {
                    message,
                    is_connection_failure,
                    is_ssl_cert,
                    ..
                }) => (
                    ModelError::new(0, message),
                    None,
                    false,
                    is_connection_failure && !is_ssl_cert,
                ),
                Err(ProviderError::StreamFailure {
                    code,
                    body,
                    retry_after_s,
                }) => (
                    ModelError::with_code(200, code, body),
                    retry_after_s,
                    true,
                    true,
                ),
                Err(ProviderError::StreamInterrupted(msg)) => {
                    (ModelError::new(0, msg), None, true, true)
                }
            };
            replay.discard_attempt()
                .map_err(|e| KernelCallError::Model(ModelError::new(0, e.to_string())))?;
            error.retried_s = waited_s;
            let (retries, limit, layer) = if stream {
                (
                    &mut stream_retries,
                    self.config.stream_max_retries,
                    "stream",
                )
            } else {
                (
                    &mut request_retries,
                    self.config.request_max_retries,
                    "request",
                )
            };
            if admission.blocked_locally
                || !retryable
                || *retries >= limit
                || is_non_retryable_code(error.code.as_deref())
                || is_context_overflow(&error)
            {
                return Err(KernelCallError::Model(error));
            }
            let wait_s =
                hint.unwrap_or_else(|| retry_backoff(*retries));
            // 超过共享冷却上限的 429 直接 fail-fast，避免既不写入冷却表又虚假宣告长等待后零等待重试。
            if error.status == 429
                && wait_s.is_finite()
                && wait_s > crate::providers::MAX_ROUTE_COOLDOWN_S
            {
                tracing::warn!(
                    wait_s,
                    max_cooldown_s = crate::providers::MAX_ROUTE_COOLDOWN_S,
                    "failing fast on oversized 429 Retry-After exceeding shared cooldown cap"
                );
                return Err(KernelCallError::Model(error));
            }
            // Never panic on an out-of-range Retry-After, or shorten a server
            // delay to fit the budget and then hammer the same overloaded route.
            let deadline = Duration::try_from_secs_f64(wait_s)
                .ok()
                .and_then(|d| tokio::time::Instant::now().checked_add(d));
            let Some(deadline) = deadline.filter(|_| {
                self.config
                    .retry_budget_s
                    .is_none_or(|b| waited_s + wait_s <= b)
            }) else {
                return Err(KernelCallError::Model(error));
            };
            *retries += 1;
            self.ports.events.emit(KernelEvent::Retry {
                reason: error.to_string(),
                status: (error.status > 0).then_some(error.status),
                wait_s,
                attempt: *retries,
                max_retries: Some(limit),
                layer: layer.into(),
            });
            if error.status == 429 {
                // The shared gate owns the complete wait (floor + per-sender jitter);
                // sleeping here as well would double-charge this call's retry budget.
                cooldown_retry_announced = true;
                continue;
            }
            tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(KernelCallError::Cancelled),
                _ = tokio::time::sleep_until(deadline) => {}
            }
            waited_s += wait_s;
        }
    }
}

/// Format a `u64` with thousands separators (e.g. `272000` -> `"272,000"`).
fn format_commas_u64(n: u64) -> String {
    let s = n.to_string();
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len() + s.len() / 3);
    for (i, &b) in bytes.iter().enumerate() {
        if i > 0 && (bytes.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(b as char);
    }
    out
}

/// A retained tool result is not just text: stateful compatibility gateways use
/// its call id to resume a parked server-side turn *instead of* replaying our
/// messages. After a cut, absorb the completed call/result group into the
/// summary, so the next foreground request starts on the new history. Preserve
/// any trailing user/steering messages (and their images) verbatim.
fn compaction_cut(
    items: &[Value],
    keep: u64,
    provider: ProviderKind,
    previous_summary: Option<&str>,
) -> Option<crate::compaction::PreparedCompaction> {
    let result = |item: &Value| {
        item["role"] == "tool"
            || item["type"] == "function_call_output"
            || item["content"]
                .as_array()
                .is_some_and(|bs| bs.iter().any(|b| b["type"] == "tool_result"))
            || item["parts"]
                .as_array()
                .is_some_and(|ps| ps.iter().any(|p| p.get("functionResponse").is_some()))
    };
    if let Some(last) = items
        .iter()
        .rposition(|item| item["role"] != "user" || result(item))
    {
        if result(&items[last]) {
            let (history, trailing_users) = items.split_at(last + 1);
            // Only a complete group is consumable (including parallel calls).
            let mut cut = prepare_at_boundary(history, keep, provider, true, previous_summary)?;
            if !cut.kept.is_empty() {
                return None;
            }
            cut.kept.extend_from_slice(trailing_users);
            return Some(cut);
        }
    }
    prepare_at_boundary(items, keep, provider, false, previous_summary)
}

fn retry_backoff(retries: u32) -> f64 {
    (0.25 * 2f64.powi(retries.min(6) as i32)).min(15.0)
}

#[derive(Debug)]
enum KernelCallError {
    Cancelled,
    Model(ModelError),
}

impl AfterTurnContext<'_> {
    pub fn has_tool(&self, name: &str) -> bool {
        self.session.tools.get(name).is_some()
    }

    /// Run an extension check as a journalled single-call batch. Store its genuine
    /// caller and proof as extension entries, not invented assistant/tool messages.
    /// No check may execute before both intents land, or publish success before its proof.
    pub async fn invoke_exact<R: Serialize>(
        &mut self,
        owner: &str,
        tool: &str,
        call_id: &str,
        input: Value,
        receipt: impl FnOnce(&ToolOutput) -> R,
    ) -> Result<(ToolOutput, R), String> {
        if let Some(error) = &self.persistence_error {
            return Err(error.clone());
        }
        let turn_id = self.turn_id;
        let session = &mut *self.session;
        let record = |tree: &mut SessionTree, phase: &str, payload: Value| {
            tree.append(Some(turn_id.to_owned()), SessionEntryKind::ExtensionState {
                extension_id: owner.to_owned(),
                payload: json!({"phase": phase, "tool": tool, "callId": call_id, "data": payload}),
            }).map_err(|e| format!("Failed to persist verification {phase} for {call_id}: {e}"))
        };
        let result = async {
            record(&mut session.tree, "intent", input.clone())?;
            let mut journal = BatchCheckpoint::begin(session, turn_id, vec![call_id.to_owned()])?;
            let mut completion = BatchCompletion::new(&input);
            let output = invoke_registered_tool_with_completion(
                tool,
                tool,
                call_id,
                InvocationInput::Exact(input),
                &session.tools,
                &session.extensions,
                &session.ports,
                &Arc::new(session.config.clone()),
                &session.session_id,
                &session.session_dir,
                turn_id,
                self.cancel.clone(),
                CompletionDelivery::AfterCommit(&mut completion),
            )
            .await;
            let proof = receipt(&output);
            let payload = serde_json::to_value(&proof)
                .map_err(|e| format!("Failed to encode verification result: {e}"))?;
            record(&mut session.tree, "result", payload)?;
            journal.acknowledge(call_id.to_owned())?;
            journal.finish()?;
            if let Some(event) = completion.event {
                session.ports.events.emit(event);
            }
            Ok((output, proof))
        }
        .await;
        // A caller cannot turn an I/O error into a retry, nor a later Settle into success.
        self.persistence_error = result.as_ref().err().cloned();
        result
    }
}

enum InvocationInput {
    Rewritable(Value),
    Exact(Value),
}

/// Execute one registered `KernelTool` by name through the full kernel pipeline:
/// `before_tool_call` hook → `ToolStarted` event → `PermissionPort` check → `tool.execute` →
/// `after_tool_call` hook → `ToolCompleted` event.
///
/// Reused both by the main `KernelSession` tool loop and by sandboxed Programmatic Tool Calling
/// (`RunCode` / PTC) so nested script calls obey the exact same permission, checkpoint, and hook
/// invariants.
#[allow(clippy::too_many_arguments)]
pub async fn invoke_registered_tool(
    outer_tool_name: &str,
    effective_name: &str,
    call_id: &str,
    target_input: Value,
    tools: &ToolRegistry,
    extensions: &ExtensionRuntime,
    ports: &HostPorts,
    config: &Arc<KernelConfig>,
    session_id: &str,
    session_dir: &Path,
    turn_id: &str,
    cancel: tokio_util::sync::CancellationToken,
) -> ToolOutput {
    invoke_registered_tool_with_completion(
        outer_tool_name,
        effective_name,
        call_id,
        InvocationInput::Rewritable(target_input),
        tools,
        extensions,
        ports,
        config,
        session_id,
        session_dir,
        turn_id,
        cancel,
        CompletionDelivery::Immediate,
    )
    .await
}

// Nested invocations report execution immediately. The session batch instead
// publishes its own completion only after committing the result and checkpoint.
#[allow(clippy::too_many_arguments)]
async fn invoke_registered_tool_with_completion(
    outer_tool_name: &str,
    effective_name: &str,
    call_id: &str,
    target_input: InvocationInput,
    tools: &ToolRegistry,
    extensions: &ExtensionRuntime,
    ports: &HostPorts,
    config: &Arc<KernelConfig>,
    session_id: &str,
    session_dir: &Path,
    turn_id: &str,
    cancel: tokio_util::sync::CancellationToken,
    mut completion: CompletionDelivery<'_>,
) -> ToolOutput {
    let started = Instant::now();
    let Some(tool) = tools.get(effective_name) else {
        return ToolOutput::error(format!("[harness] unknown tool: {effective_name}"));
    };

    // Hook: before_tool_call (may deny or rewrite args).
    let (input, exact) = match target_input {
        InvocationInput::Rewritable(input) => (input, None),
        InvocationInput::Exact(input) => (input.clone(), Some(input)),
    };
    let checked = tokio::select! {
        biased;
        _ = cancel.cancelled() => Err("turn cancelled".into()),
        res = extensions.run_before_tool_call(effective_name, call_id, input) => res,
    };
    let input = match checked.and_then(|actual| {
        if exact.as_ref().is_some_and(|expected| expected != &actual) {
            Err("verification tool arguments were rewritten; no matching evidence".into())
        } else {
            Ok(actual)
        }
    }) {
        Ok(rewritten) => rewritten,
        Err(reason) => {
            let out = ToolOutput::error(format!("[blocked by hook] {reason}"));
            completion.deliver(
                ports,
                KernelEvent::ToolCompleted {
                    call_id: call_id.to_string(),
                    tool_name: outer_tool_name.to_string(),
                    effective_tool_name: (outer_tool_name != effective_name)
                        .then(|| effective_name.to_string()),
                    duration_ms: started.elapsed().as_millis() as u64,
                    result_text: out.content_for_llm.clone(),
                    structured_result: None,
                    output_path: None,
                    blocked: true,
                    is_error: true,
                },
            );
            return out;
        }
    };

    let description = tool.display_description(&input);
    let ctx = ToolCtx {
        session_id: session_id.to_string(),
        session_dir: session_dir.to_path_buf(),
        turn_id: turn_id.to_string(),
        call_id: call_id.to_string(),
        config: Arc::clone(config),
        ports: ports.clone(),
        cancel,
    };

    ports.events.emit(KernelEvent::ToolStarted {
        call_id: call_id.to_string(),
        tool_name: outer_tool_name.to_string(),
        effective_tool_name: (outer_tool_name != effective_name)
            .then(|| effective_name.to_string()),
        input: input.clone(),
        description: description.clone(),
    });

    // Host PermissionPort check.
    let intents = tool.permission_intents(&input, &ctx);
    let shell = intents
        .iter()
        .any(|i| matches!(i, PermissionIntent::ExecShell { .. }));
    let may_write_files = intents.iter().any(|i| match i {
        PermissionIntent::WritePath { .. } | PermissionIntent::DeletePath { .. } => true,
        PermissionIntent::ExecShell { command, .. } => {
            crate::shell::classify_command_safety(command)
                != crate::shell::CommandSafety::SafeReadOnly
        }
        _ => false,
    });
    completion.observe_input(&input, shell);
    if !intents.is_empty() {
        let authorization = ports.permissions.authorize(PermissionRequest {
            call_id: call_id.to_string(),
            tool_name: effective_name.to_string(),
            description: description.clone(),
            intents,
            policy: config.permission_policy,
        });
        let decision = tokio::select! {
            biased;
            _ = ctx.cancel.cancelled() => ApprovalDecision::Deny("turn cancelled".into()),
            decision = authorization => decision,
        };
        if let ApprovalDecision::Deny(reason) = decision {
            let out = ToolOutput::error(format!("[permission denied] {reason}"));
            completion.deliver(
                ports,
                KernelEvent::ToolCompleted {
                    call_id: call_id.to_string(),
                    tool_name: outer_tool_name.to_string(),
                    effective_tool_name: (outer_tool_name != effective_name)
                        .then(|| effective_name.to_string()),
                    duration_ms: started.elapsed().as_millis() as u64,
                    result_text: out.content_for_llm.clone(),
                    structured_result: None,
                    output_path: None,
                    blocked: true,
                    is_error: true,
                },
            );
            return out;
        }
    }

    let update_sink = ctx.update_sink(effective_name.to_string());
    let allow_transient_retry = !may_write_files && tool.transient_retry_safe(&input);
    let mut output = execute_tool_with_bounded_retry(
        tool.as_ref(),
        &input,
        &ctx,
        update_sink,
        allow_transient_retry,
    )
    .await;
    // Hook: after_tool_call.
    extensions
        .run_after_tool_execution(
            effective_name,
            call_id,
            &input,
            may_write_files,
            &mut output,
        )
        .await;

    completion.deliver(
        ports,
        KernelEvent::ToolCompleted {
            call_id: call_id.to_string(),
            tool_name: outer_tool_name.to_string(),
            effective_tool_name: (outer_tool_name != effective_name)
                .then(|| effective_name.to_string()),
            duration_ms: started.elapsed().as_millis() as u64,
            result_text: output.content_for_llm.clone(),
            structured_result: output.structured_result.clone(),
            output_path: output.output_path.clone(),
            blocked: false,
            is_error: output.is_error,
        },
    );

    output
}

#[allow(clippy::too_many_arguments)]
async fn run_one_tool_call(
    call: ExtractedToolCall,
    tools: ToolRegistry,
    extensions: ExtensionRuntime,
    ports: HostPorts,
    config: Arc<KernelConfig>,
    session_id: String,
    session_dir: PathBuf,
    turn_id: String,
    cancel: tokio_util::sync::CancellationToken,
) -> (String, String, ToolOutput, BatchCompletion) {
    let started = Instant::now();
    if let Some(reason) = call.invalid {
        let out = ToolOutput::error(format!("[harness] invalid tool call: {reason}"));
        return (
            call.call_id,
            call.name,
            out,
            BatchCompletion::new(&call.arguments),
        );
    }

    let raw_input: Value = match serde_json::from_str(&call.arguments) {
        Ok(v) => v,
        Err(err) => {
            let out = ToolOutput::error(format!(
                "[harness] failed to parse JSON tool arguments: {err}"
            ));
            return (
                call.call_id,
                call.name,
                out,
                BatchCompletion::new(&call.arguments),
            );
        }
    };

    // Synthetic deferred-tool schema loader (keeps top-level `tools` cache-immutable).
    if call.name == GET_TOOL_SPEC_NAME {
        // Synthetic calls bypass invoke_registered_tool_with_completion. Publish
        // the request itself: the response need not contain all requested names.
        ports.events.emit(KernelEvent::ToolStarted {
            call_id: call.call_id.clone(),
            tool_name: call.name.clone(),
            effective_tool_name: None,
            input: raw_input.clone(),
            description: call.name.clone(),
        });
        let out = tools.handle_get_tool_spec(&raw_input);
        let completion = KernelEvent::ToolCompleted {
            call_id: call.call_id.clone(),
            tool_name: call.name.clone(),
            effective_tool_name: None,
            duration_ms: started.elapsed().as_millis() as u64,
            result_text: out.content_for_llm.clone(),
            structured_result: out.structured_result.clone(),
            output_path: None,
            blocked: false,
            is_error: out.is_error,
        };
        let mut batch = BatchCompletion::new(&raw_input);
        batch.event = Some(completion);
        return (call.call_id, call.name, out, batch);
    }

    // Resolve direct or `CallDeferredTool` target.
    let (effective_name, target_input) = if call.name == CALL_DEFERRED_TOOL_NAME {
        let target = raw_input
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let args = raw_input
            .get("arguments")
            .cloned()
            .unwrap_or_else(|| json!({}));
        (target, args)
    } else {
        (call.name.clone(), raw_input)
    };

    let mut ports = ports;
    let capture = crate::compaction::ToolFactCapture::install(&mut ports, &session_id, &turn_id);
    let mut completion = BatchCompletion::new(&target_input);
    let output = invoke_registered_tool_with_completion(
        &call.name,
        &effective_name,
        &call.call_id,
        InvocationInput::Rewritable(target_input),
        &tools,
        &extensions,
        &ports,
        &config,
        &session_id,
        &session_dir,
        &turn_id,
        cancel,
        CompletionDelivery::AfterCommit(&mut completion),
    )
    .await;

    completion.fact_receipt = capture.finish(&effective_name, &output);
    (call.call_id, effective_name, output, completion)
}
/// Decide whether a single extracted tool call may join a concurrent read-only wave.
///
/// Unwraps synthetic `GetToolSpec` (always read-only) and `CallDeferredTool` (delegates
/// to the target tool's `concurrency_safe` with its unwrapped `arguments` object) while
/// preserving the fail-closed invariant that invalid/malformed calls never run concurrently.
fn is_call_concurrency_safe(tools: &ToolRegistry, call: &ExtractedToolCall) -> bool {
    if call.invalid.is_some() {
        return false;
    }
    if call.name == GET_TOOL_SPEC_NAME {
        return true;
    }
    let parsed = match serde_json::from_str::<Value>(&call.arguments) {
        Ok(v) if v.is_object() => v,
        _ => return false,
    };
    if call.name == CALL_DEFERRED_TOOL_NAME {
        let Some(target_name) = parsed
            .get("name")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            return false;
        };
        let target_args = parsed
            .get("arguments")
            .cloned()
            .unwrap_or_else(|| json!({}));
        return tools
            .get(target_name)
            .is_some_and(|t| t.concurrency_safe(&target_args));
    }
    tools
        .get(&call.name)
        .is_some_and(|t| t.concurrency_safe(&parsed))
}

// Bound a fan-out to two full previews worth of payload, retaining a usable
// minimum per result plus archive notices. Count the whole batch, not waves,
// so scheduling and concurrency settings cannot change persisted history.
fn batch_preview_limit(per_tool: usize, calls: usize) -> usize {
    if calls <= 2 {
        return per_tool;
    }
    (per_tool.saturating_mul(2) / calls).max(2048).min(per_tool)
}

#[test]
fn fanout_preview_budget_preserves_small_limits_and_disabled_guard() {
    assert_eq!(batch_preview_limit(40_000, 1), 40_000);
    assert_eq!(batch_preview_limit(40_000, 10), 8_000);
    assert_eq!(batch_preview_limit(40_000, 100), 2048);
    assert_eq!(batch_preview_limit(400, 10), 400);
    assert_eq!(batch_preview_limit(0, 10), 0);
}

/// Enforce the kernel-wide `tool_output_max_chars` budget before persisting any tool output
/// into `SessionTree` or emitting `KernelEvent::ToolCompleted`.
///
/// If a tool returned an oversized `content_for_llm` (for example an unbounded MCP JSON blob)
/// without already archiving it, persist the raw payload under `<session_dir>/outputs/` for
/// disk-backed sessions and replace `content_for_llm` with a line-aware, tail-biased middle
/// truncation pointing to the archive.
fn guard_tool_output_for_context(
    output: &mut ToolOutput,
    completion: &mut BatchCompletion,
    max_chars: usize,
    session_dir: Option<&Path>,
) -> Option<(usize, usize)> {
    if max_chars == 0 {
        return None;
    }
    // Fast byte-length short-circuit: UTF-8 char count is always <= byte length.
    if output.content_for_llm.len() <= max_chars {
        return None;
    }
    let orig_chars = output.content_for_llm.chars().count();
    if orig_chars <= max_chars {
        return None;
    }
    if output.output_path.is_none() {
        if let Some(dir) = session_dir {
            let archive = dir
                .join("outputs")
                .join(format!("tool_{}.txt", uuid::Uuid::new_v4().simple()));
            if write_bytes_atomic(&archive, output.content_for_llm.as_bytes()).is_ok() {
                output.output_path = Some(archive);
            }
        }
    }
    let archive_display = output
        .output_path
        .as_deref()
        .map(|p| p.to_string_lossy().into_owned());
    let truncated = truncate_middle_smart(
        &output.content_for_llm,
        max_chars,
        archive_display.as_deref(),
    );
    let kept_chars = truncated.chars().count();
    output.content_for_llm = truncated;
    if let Some(KernelEvent::ToolCompleted {
        result_text,
        output_path,
        ..
    }) = completion.event.as_mut()
    {
        *result_text = output.content_for_llm.clone();
        if output_path.is_none() {
            *output_path = output.output_path.clone();
        }
    }
    Some((orig_chars, kept_chars))
}

const MAX_IDEMPOTENT_TOOL_RETRIES: u32 = 2;
const IDEMPOTENT_TOOL_RETRY_BASE_MS: u64 = 150;

/// Return `true` only when a `ToolError::Execution` message matches well-known transient
/// transport, rate-limit, or temporary OS lock conditions (never 4xx/validation/permission errors).
fn is_transient_tool_error(err: &crate::tool::ToolError) -> bool {
    let crate::tool::ToolError::Execution(msg) = err else {
        return false;
    };
    let low = msg.to_ascii_lowercase();
    // Never retry client/auth/semantic errors.
    if low.contains("http 400")
        || low.contains("http 401")
        || low.contains("http 403")
        || low.contains("http 404")
        || low.contains("http 422")
        || low.contains("permission denied")
        || low.contains("not found")
        || low.contains("invalid argument")
    {
        return false;
    }
    low.contains("timed out")
        || low.contains("timeout")
        || low.contains("connection reset")
        || low.contains("connection refused")
        || low.contains("broken pipe")
        || low.contains("unexpected eof")
        || low.contains("temporarily unavailable")
        || low.contains("resource busy")
        || low.contains("sharing violation")
        || low.contains("os error 32")
        || low.contains("http 429")
        || low.contains("http 502")
        || low.contains("http 503")
        || low.contains("http 504")
        || low.contains("502 bad gateway")
        || low.contains("503 service unavailable")
        || low.contains("504 gateway timeout")
        || low.contains("too many requests")
}

async fn execute_tool_with_bounded_retry(
    tool: &dyn crate::tool::KernelTool,
    input: &Value,
    ctx: &ToolCtx,
    update_sink: crate::tool::ToolUpdateSink,
    allow_transient_retry: bool,
) -> ToolOutput {
    let mut attempt = 0u32;
    loop {
        if ctx.cancel.is_cancelled() {
            return ToolOutput::error(crate::tool::ToolError::Cancelled.to_string());
        }
        match tool.execute(input.clone(), ctx, Arc::clone(&update_sink)).await {
            Ok(out) => return out,
            Err(err) => {
                if allow_transient_retry
                    && attempt < MAX_IDEMPOTENT_TOOL_RETRIES
                    && is_transient_tool_error(&err)
                {
                    let delay_ms = IDEMPOTENT_TOOL_RETRY_BASE_MS.saturating_mul(1u64 << attempt);
                    attempt += 1;
                    let cancelled = tokio::select! {
                        biased;
                        _ = ctx.cancel.cancelled() => true,
                        _ = tokio::time::sleep(Duration::from_millis(delay_ms)) => false,
                    };
                    if cancelled {
                        return ToolOutput::error(crate::tool::ToolError::Cancelled.to_string());
                    }
                    continue;
                }
                return ToolOutput::error(err.to_string());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::extension::KernelExtension;
    use crate::tool::{KernelTool, ToolError, ToolExposure, ToolUpdateSink};
    use async_trait::async_trait;
    use axum::routing::post;
    use axum::{Json, Router};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn get_tool_spec_starts_with_original_names_before_batch_completion() {
        #[derive(Default)]
        struct Capture(std::sync::Mutex<Vec<KernelEvent>>);
        impl crate::ports::EventSinkPort for Capture {
            fn emit(&self, event: KernelEvent) {
                self.0.lock().unwrap().push(event);
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let events = Arc::new(Capture::default());
        let mut ports = HostPorts::local_default(dir.path());
        ports.events = events.clone();
        let input = json!({"names": ["MissingA", "MissingB"]});
        let (_, _, _, batch) = run_one_tool_call(
            ExtractedToolCall {
                call_id: "spec-1".into(),
                name: GET_TOOL_SPEC_NAME.into(),
                arguments: input.to_string(),
                invalid: None,
            },
            ToolRegistry::new(),
            ExtensionRuntime::new(),
            ports,
            Arc::new(KernelConfig::default()),
            "session".into(),
            dir.path().to_path_buf(),
            "turn".into(),
            tokio_util::sync::CancellationToken::new(),
        ).await;
        assert!(matches!(events.0.lock().unwrap().as_slice(),
            [KernelEvent::ToolStarted { call_id, tool_name, input: params, .. }]
                if call_id == "spec-1" && tool_name == GET_TOOL_SPEC_NAME && params == &input
        ));
        assert!(matches!(batch.event, Some(KernelEvent::ToolCompleted { call_id, .. })
            if call_id == "spec-1"));
    }

    struct EchoTool;

    #[async_trait]
    impl KernelTool for EchoTool {
        fn name(&self) -> &str {
            "echo"
        }
        fn description(&self) -> String {
            "Echo a string".into()
        }
        fn input_schema(&self) -> Value {
            json!({
                "type": "object",
                "properties": { "msg": { "type": "string" } },
                "required": ["msg"]
            })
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
            let msg = input.get("msg").and_then(Value::as_str).unwrap_or("");
            Ok(ToolOutput::text(format!("echo:{msg}")))
        }
    }

    struct DeferredSecretTool;

    #[async_trait]
    impl KernelTool for DeferredSecretTool {
        fn name(&self) -> &str {
            "SecretTool"
        }
        fn description(&self) -> String {
            "Deferred secret computation".into()
        }
        fn input_schema(&self) -> Value {
            json!({
                "type": "object",
                "properties": { "x": { "type": "integer" } },
                "required": ["x"]
            })
        }
        fn exposure(&self) -> ToolExposure {
            ToolExposure::Deferred
        }
        async fn execute(
            &self,
            input: Value,
            _ctx: &ToolCtx,
            _on_update: ToolUpdateSink,
        ) -> Result<ToolOutput, ToolError> {
            let x = input.get("x").and_then(Value::as_i64).unwrap_or(0);
            Ok(ToolOutput::text(format!("secret={}", x * 2)))
        }
    }

    struct VerifyOnceExt(AtomicUsize);

    #[async_trait]
    impl KernelExtension for VerifyOnceExt {
        fn id(&self) -> &str {
            "verify-once"
        }
        async fn after_turn(
            &self,
            _turn_id: &str,
            _reply_text: &str,
            _round_index: u64,
        ) -> AfterTurnDecision {
            if self.0.fetch_add(1, Ordering::SeqCst) == 0 {
                AfterTurnDecision::ContinueWithFeedback("please double-check".into())
            } else {
                AfterTurnDecision::Settle
            }
        }
    }

    #[tokio::test]
    async fn kernel_session_runs_tool_deferred_and_verify_loop_end_to_end() {
        let step = Arc::new(AtomicUsize::new(0));
        let step_c = Arc::clone(&step);

        let app = Router::new().route(
            "/v1/chat/completions",
            post(move |Json(_body): Json<Value>| {
                let step = Arc::clone(&step_c);
                async move {
                    let n = step.fetch_add(1, Ordering::SeqCst);
                    let resp = match n {
                        0 => json!({
                            "id": "c1",
                            "model": "mock-model",
                            "choices": [{
                                "index": 0,
                                "message": {
                                    "role": "assistant",
                                    "content": "",
                                    "tool_calls": [{
                                        "id": "call_1",
                                        "type": "function",
                                        "function": {
                                            "name": "CallDeferredTool",
                                            "arguments": "{\"name\":\"SecretTool\",\"arguments\":{\"x\":21}}"
                                        }
                                    }]
                                },
                                "finish_reason": "tool_calls"
                            }],
                            "usage": { "prompt_tokens": 100, "completion_tokens": 20 }
                        }),
                        1 => json!({
                            "id": "c2",
                            "model": "mock-model",
                            "choices": [{
                                "index": 0,
                                "message": { "role": "assistant", "content": "draft 42" },
                                "finish_reason": "stop"
                            }],
                            "usage": { "prompt_tokens": 120, "completion_tokens": 10 }
                        }),
                        _ => json!({
                            "id": "c3",
                            "model": "mock-model",
                            "choices": [{
                                "index": 0,
                                "message": { "role": "assistant", "content": "verified 42" },
                                "finish_reason": "stop"
                            }],
                            "usage": { "prompt_tokens": 150, "completion_tokens": 10 }
                        }),
                    };
                    Json(resp)
                }
            }),
        );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let dir = tempfile::tempdir().unwrap();
        let mut cfg = KernelConfig::default();
        cfg.provider = ProviderKind::OpenAiChat;
        cfg.model = "mock-model".into();
        cfg.api_base = format!("http://{addr}/v1");
        cfg.stream = false;
        cfg.workdir = dir.path().to_path_buf();

        let ports = HostPorts::local_default(dir.path());
        let mut session =
            KernelSession::open(dir.path().join("sess"), "test", "You are helpful.", cfg, ports)
                .unwrap();

        let scope = ScopeId::new();
        session.tools().register(scope, Arc::new(EchoTool));
        session
            .tools()
            .register(scope, Arc::new(DeferredSecretTool));
        let cfg_snap = session.config().clone();
        let ports_snap = session.ports().clone();
        let sid = session.session_id().to_string();
        let sdir = session.session_dir().to_path_buf();
        session
            .extensions()
            .mount(
                scope,
                Arc::new(VerifyOnceExt(AtomicUsize::new(0))),
                session.tools(),
                &sid,
                &sdir,
                &cfg_snap,
                &ports_snap,
            )
            .await
            .unwrap();

        let outcome = session.submit_turn("compute secret", vec![]).await;
        assert_eq!(outcome, KernelTurnOutcome::Completed("verified 42".into()));
        assert_eq!(step.load(Ordering::SeqCst), 3);
        assert_eq!(session.meta().tool_calls, 1);
    }

    #[tokio::test]
    async fn retry_cannot_reuse_id_when_receipt_cleanup_fails() {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = KernelConfig::default();
        cfg.workdir = dir.path().to_path_buf();
        let mut session = KernelSession::open(
            dir.path().join("sess"), "test", "system", cfg, HostPorts::local_default(dir.path()),
        ).unwrap();
        // A directory reliably fails remove_file even when tests run as root.
        let blocked = TurnReceipt::path(session.session_dir(), "retry");
        std::fs::create_dir_all(&blocked).unwrap();
        let before = session.meta().turn;
        let outcome = session.submit_turn_with_id(Some("retry".into()), "retry", vec![]).await;
        assert!(matches!(outcome, KernelTurnOutcome::Error(s) if s.contains("Cannot clear old turn receipt")));
        assert_eq!(session.meta().turn, before);
        assert!(blocked.is_dir());
    }

    #[tokio::test]
    async fn compact_now_on_tiny_session_returns_false_cleanly() {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = KernelConfig::default();
        cfg.workdir = dir.path().to_path_buf();
        let ports = HostPorts::local_default(dir.path());
        let mut session =
            KernelSession::open(dir.path().join("sess"), "test", "You are helpful.", cfg, ports)
                .unwrap();

        let (turn_id, compacted) = session
            .compact_now(Some("manual-compact-1".into()), "manual")
            .await
            .unwrap();
        assert_eq!(turn_id, "manual-compact-1");
        assert!(!compacted);
    }

    #[tokio::test]
    async fn open_initializes_meta_turn_from_existing_tree_and_startup_cancel_drains_steering() {
        let dir = tempfile::tempdir().unwrap();
        let sess_dir = dir.path().join("sess-legacy");
        let tree_path = sess_dir.join("session.jsonl");
        let mut tree = SessionTree::open_or_create(&tree_path, "/repo", "standard").unwrap();
        let provider = Provider::new(ProviderKind::OpenAiChat);
        tree.append_wire_item(
            Some("legacy-turn-0".into()),
            ProviderKind::OpenAiChat,
            provider.user_message(&[json!({ "type": "input_text", "text": "hi" })]),
            None,
        )
        .unwrap();
        tree.append_wire_item(
            Some("legacy-turn-1".into()),
            ProviderKind::OpenAiChat,
            provider.user_message(&[json!({ "type": "input_text", "text": "hello again" })]),
            None,
        )
        .unwrap();

        let mut cfg = KernelConfig::default();
        cfg.workdir = dir.path().to_path_buf();
        let ports = HostPorts::local_default(dir.path());
        let mut session = KernelSession::open_with_session_id(
            &sess_dir,
            Some("sess-legacy"),
            "standard",
            "",
            cfg,
            ports,
        )
        .unwrap();
        assert_eq!(session.meta().turn, 2);

        // Simulate cancel raised between submit and async turn start.
        let q = session.queue();
        let epoch = q.cancel_epoch();
        q.push_steering("late redirect", vec![]);
        q.cancel();
        let outcome = session
            .submit_turn_with_id_and_cancel_epoch(
                Some("turn-cancelled-startup".into()),
                "should not run",
                vec![],
                epoch,
            )
            .await;
        assert_eq!(outcome, KernelTurnOutcome::Cancelled);
        assert_eq!(q.pending_steering_count(), 0);
        // Cancelled before start must not advance meta.turn.
        assert_eq!(session.meta().turn, 2);
    }

    #[tokio::test]
    async fn tool_output_images_are_forwarded_as_multimodal_attachment() {
        struct ImageReturningTool;
        #[async_trait]
        impl KernelTool for ImageReturningTool {
            fn name(&self) -> &str {
                "InspectChart"
            }
            fn description(&self) -> String {
                "Returns a chart image".into()
            }
            fn input_schema(&self) -> Value {
                json!({ "type": "object", "properties": {} })
            }
            async fn execute(
                &self,
                _input: Value,
                _ctx: &ToolCtx,
                _on_update: ToolUpdateSink,
            ) -> Result<ToolOutput, ToolError> {
                Ok(ToolOutput {
                    content_for_llm: "Attached chart.png".into(),
                    images: vec![json!({
                        "type": "input_image",
                        "image_url": "data:image/png;base64,iVBORw0KGgo="
                    })],
                    ..Default::default()
                })
            }
        }

        let step = Arc::new(AtomicUsize::new(0));
        let saw_image = Arc::new(AtomicUsize::new(0));
        let step_c = Arc::clone(&step);
        let saw_image_c = Arc::clone(&saw_image);
        let app = Router::new().route(
            "/v1/chat/completions",
            post(move |Json(req): Json<Value>| {
                let step = Arc::clone(&step_c);
                let saw_image = Arc::clone(&saw_image_c);
                async move {
                    let s = step.fetch_add(1, Ordering::SeqCst);
                    if s == 0 {
                        return Json(json!({
                            "id": "img-1",
                            "model": "mock-vision",
                            "choices": [{
                                "index": 0,
                                "message": {
                                    "role": "assistant",
                                    "content": null,
                                    "tool_calls": [{
                                        "id": "call_img_1",
                                        "type": "function",
                                        "function": { "name": "InspectChart", "arguments": "{}" }
                                    }]
                                },
                                "finish_reason": "tool_calls"
                            }],
                            "usage": { "prompt_tokens": 50, "completion_tokens": 10 }
                        }));
                    }
                    let req_str = req.to_string();
                    if req_str.contains("data:image/png;base64,iVBORw0KGgo=") {
                        saw_image.fetch_add(1, Ordering::SeqCst);
                    }
                    Json(json!({
                        "id": "img-2",
                        "model": "mock-vision",
                        "choices": [{
                            "index": 0,
                            "message": { "role": "assistant", "content": "Chart shows upward trend." },
                            "finish_reason": "stop"
                        }],
                        "usage": { "prompt_tokens": 120, "completion_tokens": 12 }
                    }))
                }
            }),
        );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let dir = tempfile::tempdir().unwrap();
        let mut cfg = KernelConfig::default();
        cfg.provider = ProviderKind::OpenAiChat;
        cfg.model = "mock-vision".into();
        cfg.api_base = format!("http://{addr}/v1");
        cfg.stream = false;
        cfg.workdir = dir.path().to_path_buf();

        let ports = HostPorts::local_default(dir.path());
        let mut session =
            KernelSession::open(dir.path().join("sess"), "research", "Researcher", cfg, ports)
                .unwrap();
        session
            .tools()
            .register(ScopeId::new(), Arc::new(ImageReturningTool));

        let outcome = session.submit_turn("inspect the chart", vec![]).await;
        assert_eq!(
            outcome,
            KernelTurnOutcome::Completed("Chart shows upward trend.".into())
        );
        assert_eq!(saw_image.load(Ordering::SeqCst), 1);
        assert_eq!(session.meta().images, 1);
    }
}

#[cfg(test)]
#[path = "tool_batch_progress_tests.rs"]
mod tool_batch_progress_tests;

#[cfg(test)]
#[path = "compaction_tests.rs"]
mod compaction_tests;

#[cfg(test)]
#[path = "providers/wire_tests.rs"]
mod provider_wire_tests;
