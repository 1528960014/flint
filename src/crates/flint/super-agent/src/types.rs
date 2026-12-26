//! Domain contracts and DTOs for Flint's 3-tier Super-Agent backend:
//! - L2 Chief-of-Staff (dedicated pinned global assistant, proactive patrol, unified approval inbox)
//! - L1 Peer Persistent Assistants (isolated private memory, smooth 1v1 <-> Lead escalation)
//! - L0 Stateless Subagent Workers (heterogeneous engine pool, isolated worktrees, ephemeral handoff)

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const DEFAULT_CHIEF_ID: &str = "flint-chief";
pub const DEFAULT_CHIEF_NAME: &str = "Chief";
pub const DEFAULT_CHIEF_ENGINE: &str = "Standard";
pub const DEFAULT_MAX_CONCURRENT_WRITE_WORKERS: usize = 4;
pub const DEFAULT_MAX_RETRY_ROUNDS: u32 = 2;
pub const DEFAULT_VERIFY_MAX_REPAIR_ROUNDS: u32 = 2;
pub const DEFAULT_SEND_BACK_LIMIT: u32 = 2;
pub const DEFAULT_WORKFLOW_MAX_ROUNDS: u32 = 4;
pub const DEFAULT_PATROL_COOLDOWN_SECS: i64 = 900;
pub const DEFAULT_STALL_THRESHOLD_SECS: i64 = 1800;

/// Builds the proactive L1 -> L0 thin-subagent delegation policy injected into
/// L1 assistant sessions (both ACP harnesses and Flint's built-in engine).
///
/// Never inject this into L2 Chief sessions (which delegate L2 -> L1) or L0
/// worker sessions (which are leaf executors and must not spawn child agents).
pub fn build_l1_subagent_delegation_prompt(lead_assistant_id: Option<&str>) -> String {
    let lead_hint = lead_assistant_id
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(|id| format!("`leadAssistantId=\"{id}\"`"))
        .unwrap_or_else(|| "your own `leadAssistantId` (assistant ID or display name)".to_string());

    format!(
        "## Thin Subagent Delegation (L0 Workers)\n\n\
         You are an L1 assistant with access to Flint's `flint-orchestration` MCP tools for dispatching \
         stateless L0 thin subagent workers (`super_agent_dispatch`, `super_agent_reinforce`, `worker_start`).\n\n\
         ### When to dispatch proactively (without waiting to be asked)\n\
         - **Parallel or broad read-only research / codebase audits**: call `super_agent_dispatch` with \
         `callerTier=\"assistant\"`, {lead_hint}, `templateIds=[\"researcher\"]` (zero worktree required; \
         works on non-Git directories too) so exploration does not bloat your main context.\n\
         - **Parallel or isolated coding / UI / verification subtasks in a Git repo**: call `super_agent_dispatch` \
         with `callerTier=\"assistant\"`, {lead_hint}, `workspacePath=\"<git-repo>\"`, `kind=\"solo\"` or `\"squad\"`, \
         and `templateIds` chosen from `[\"coder\", \"frontend\", \"verifier\", \"researcher\"]` (write templates run in \
         isolated Git worktrees). Use `super_agent_reinforce` to add an extra template to an active squad, or \
         `worker_start` for a single focused background worker.\n\
         - **Independent verification**: spawn a `verifier` worker to run tests/regressions while you prepare \
         another part of the task.\n\n\
         ### When to handle directly (do NOT over-delegate)\n\
         - Everyday chat, quick Q&A, 1-3 targeted file reads/edits, or any task faster to complete directly \
         than to brief a worker.\n\n\
         ### Delegation discipline\n\
         - Always pass `callerTier=\"assistant\"` and {lead_hint}. Never call with `callerTier=\"chief\"` \
         and never delegate directly to another L1 assistant (L1->L1 is forbidden by topology).\n\
         - Provide a concrete `title`, `summary`, and `doneMeans` (plus `allowedPaths`/`forbiddenPaths` for \
         scoped edits) so the stateless L0 worker finishes cleanly in one pass."
    )
}

/// Builds the live L2 Chief-of-Staff orchestration & dynamic assistant roster prompt
/// injected into L2 Chief sessions so Chief knows every peer assistant's persona,
/// engine/model, specialties, active focus, and live workload from turn 1.
pub fn build_chief_orchestration_prompt(
    profiles: &[AssistantProfileCard],
    pool: &GlobalPoolStats,
    active_missions: &[MissionRecord],
    pending_approvals: &[ApprovalItem],
    active_alerts: &[ProactiveAlert],
) -> String {
    let mut out = String::from(
        "## Super Agent Chief-of-Staff Orchestration (L2)\n\n\
         You are the L2 Chief-of-Staff of Flint's shell-wide scheduling layer. \
         You coordinate L1 peer assistants via `flint-orchestration` MCP tools \
         (`super_agent_dispatch` with `callerTier=\"chief\"`, `super_agent_list_sessions`, \
         `super_agent_propose_workflow`, `super_agent_freeze_workflow_draft`, `super_agent_redo_mission`, \
         `super_agent_send_back_mission`, `super_agent_overview`, `super_agent_chief_search`, \
         `super_agent_patrol`, `super_agent_dismiss_alert`, `super_agent_cancel_mission`).\n\n\
         ### Orchestration Patterns\n\
         - **Reuse Existing History Windows (Context & Prompt-Cache Continuity)**: before delegating an \
         ongoing or recurring topic (e.g., updating a relay server, continuing an existing project thread), \
         call `super_agent_list_sessions(assistantId, query?)` to inspect the target assistant's active \
         historical sessions. When a matching active session already exists, pass `targetSessionId` \
         (or `sessionPolicy=\"auto\"`) to `super_agent_dispatch` / `super_agent_propose_workflow` so the \
         assistant continues directly inside that historical window, preserving prior context and prompt \
         cache instead of opening a cold new window. Only open a new window (`sessionPolicy=\"new\"`) for \
         genuinely unrelated topics or when the user asks for a fresh chat.\n\
         - **Visual Workflow Planning (Draft on Canvas)**: when the user asks to plan/design a multi-step \
         workflow before running it, or when a complex fork/join/relay plan benefits from human review first, \
         call `super_agent_propose_workflow` to push an editable DAG draft onto the Super Agent canvas. \
         The user can inspect, reassign assistants, edit prompts/dependencies, and click Launch.\n\
         - **Direct Delegation**: pick the best-fit L1 assistant from the roster below based on engine/model, \
         specialties, active focus, and current workload. Non-Git folders work directly via `workspacePath`. \
         Pass optional `modelId`, `reasoningEffort` (e.g. `low`/`medium`/`high`/`xhigh`/`max`), `serviceTier` \
         (e.g. `priority`/`ultra_fast`/`flex`/`default`/`auto`), `fastMode` (`true`/`false`), and `presetId` \
         (e.g. `standard`/`freehand`/`code`/`verify`/`research`) whenever the user requests specific model, \
         thinking intensity, speed tier, or harness mode overrides.\n\
         - **Chained Relay / Review**: dispatch upstream mission A, then dispatch downstream mission B with \
         `dependsOnMissionIds=[\"<missionA>\"]` and shared `workflowId` (e.g., Implement -> Independent Review, \
         or Research -> Implement -> Verify). Downstream missions auto-launch when upstream completes.\n\
         - **Parallel Race**: dispatch 2-3 heterogeneous assistants in parallel with the same `workflowId` \
         when comparing approaches or designs, then synthesize their deliverables for the user.\n\
         - **Alert & Mission Hygiene**: use `super_agent_dismiss_alert` to dismiss a single alert (`alertId`) \
         or batch-clear active alerts (`dismissAll=true`, optional `kind`), and `super_agent_cancel_mission` \
         to cancel/archive a planned, running, or interrupted mission (`missionId`) or clear all interrupted \
         missions (`clearInterrupted=true`) without disturbing unrelated running tasks.\n\
         - **Write-Scope Guardrails & Verify Gates**: specify `allowedPaths`/`forbiddenPaths` on steps and \
         dispatches (enforced with Git tree snapshot audits at handoff) and optional `verifySpec` \
         (`checkCommands`, `maxRepairRounds`) to automatically hold completion until checks pass or bounce \
         back for targeted repair within the retry cap.\n\
         - **Plan Freeze, Review Back-Edges & Clean Redo**: freeze reviewed DAG plans with \
         `super_agent_freeze_workflow_draft` (locks `planHash` against silent edits), wire independent \
         reviewers with `reviewOfStepId` + `onRejectStepId` + `sendBackLimit` (bounded by dual circuit \
         breakers: per-edge `sendBackLimit` and workflow-wide `maxRounds`), trigger explicit bounce-backs via \
         `super_agent_send_back_mission` (or emit `VERDICT: REQUEST CHANGES`), and restart polluted runs cleanly \
         with a mandatory discard reason via `super_agent_redo_mission`.\n\
         - **Completion & Handoff**: when delegated tasks finish, Flint automatically rolls outcomes back \
         into Chief memory and wakes you to summarize conclusions, file links, and trade-offs concisely.\n\n",
    );

    out.push_str("### Live Assistant Roster (Dynamic Profiles)\n");
    let peer_profiles: Vec<&AssistantProfileCard> = profiles
        .iter()
        .filter(|p| p.assistant_id != DEFAULT_CHIEF_ID)
        .collect();
    if peer_profiles.is_empty() {
        out.push_str("- No peer L1 assistants registered yet.\n");
    } else {
        for card in peer_profiles {
            let engine = if card.engine.trim().is_empty() {
                "Standard"
            } else {
                card.engine.trim()
            };
            let model_part = card
                .model_id
                .as_deref()
                .map(str::trim)
                .filter(|m| !m.is_empty())
                .map(|m| format!(" / {m}"))
                .unwrap_or_default();
            let active_count = active_missions
                .iter()
                .filter(|m| {
                    m.lead_assistant_id == card.assistant_id
                        && matches!(m.status, MissionStatus::Running | MissionStatus::Planned)
                })
                .count();
            let load = if active_count > 0 {
                format!("busy:{active_count}")
            } else {
                "idle".to_string()
            };
            let mut details = Vec::new();
            if !card.specialties.is_empty() {
                details.push(format!("specialties=[{}]", card.specialties.join(", ")));
            }
            if !card.active_focus.is_empty() {
                details.push(format!("focus=[{}]", card.active_focus.join(", ")));
            }
            if !card.persona_summary.trim().is_empty() {
                details.push(format!("persona=\"{}\"", card.persona_summary.trim()));
            }
            if !card.notes.trim().is_empty() {
                details.push(format!("notes=\"{}\"", card.notes.trim()));
            }
            if card.total_completed > 0 || card.total_failed > 0 {
                details.push(format!(
                    "track={}✓/{}✗",
                    card.total_completed, card.total_failed
                ));
            }
            let tail = if details.is_empty() {
                String::new()
            } else {
                format!(" | {}", details.join("; "))
            };
            out.push_str(&format!(
                "- **{}** (`id={}`, {}{}, {}){}\n",
                card.display_name, card.assistant_id, engine, model_part, load, tail
            ));
        }
    }

    out.push_str(&format!(
        "\n### Live Queue Snapshot\n\
         - Active missions: {} | Pending approvals: {} | Active alerts: {} | Write slots: {}/{}\n",
        active_missions.len(),
        pending_approvals.len(),
        active_alerts.len(),
        pool.active_write_workers,
        pool.max_concurrent_write_workers,
    ));
    for m in active_missions.iter().take(5) {
        out.push_str(&format!(
            "  - [{}] {} (`{}` -> `{}`)\n",
            m.status.as_str(),
            m.title,
            m.id,
            m.lead_assistant_id
        ));
    }
    for a in pending_approvals.iter().take(3) {
        out.push_str(&format!(
            "  - [approval:{}] {} (`{}`)\n",
            a.kind.as_str(),
            a.title,
            a.id
        ));
    }
    out
}

pub const SUPER_AGENT_UPDATED_EVENT: &str = "flint://super-agent-updated";
pub const CHIEF_ALERT_EVENT: &str = "flint://chief-alert";

pub fn now_rfc3339() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// Stable worktree claim key bound to the Flint Item when present, so worktree
/// ownership survives worker restarts and never collides across concurrent leads.
pub fn item_claim_key(item_id: Option<&str>, worker_id: &str) -> String {
    match item_id.map(str::trim).filter(|id| !id.is_empty()) {
        Some(id) => format!("item:{id}"),
        None => format!("worker:{worker_id}"),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentTier {
    /// L2: Dedicated pinned Chief-of-Staff with read-only global digest visibility.
    Chief,
    /// L1: Peer persistent assistant with isolated private memory, capable of leading L0 workers.
    Assistant,
    /// L0: Stateless ephemeral subagent drawn from the global engine pool.
    Worker,
}

impl AgentTier {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Chief => "chief",
            Self::Assistant => "assistant",
            Self::Worker => "worker",
        }
    }
}

/// Validates delegation edges against the strict L2 -> L1 -> L0 hierarchy:
/// - L2 -> L1 allowed (Chief delegates cross-domain missions to peer assistants)
/// - L1 -> L0 allowed (Any peer assistant dispatches stateless workers)
/// - L1 -> L1 forbidden (cross-assistant coordination must go through L2)
/// - L0 -> *  forbidden (workers are strictly leaf nodes; no recursive spawning)
pub fn validate_delegation_edge(from: AgentTier, to: AgentTier) -> Result<(), String> {
    match (from, to) {
        (AgentTier::Chief, AgentTier::Assistant) => Ok(()),
        (AgentTier::Assistant, AgentTier::Worker) => Ok(()),
        (AgentTier::Assistant, AgentTier::Assistant) => Err(
            "Direct L1-to-L1 delegation is forbidden; record a cross-assistant suggestion for the Chief instead"
                .to_string(),
        ),
        (AgentTier::Worker, _) => Err(
            "L0 stateless workers are leaf executors and cannot delegate or spawn child agents"
                .to_string(),
        ),
        (AgentTier::Chief, AgentTier::Worker) => Err(
            "L2 Chief delegates through an L1 domain assistant rather than spawning L0 workers directly"
                .to_string(),
        ),
        (_, AgentTier::Chief) => Err("Cannot delegate upward to the L2 Chief".to_string()),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct ChiefConfig {
    pub chief_id: String,
    pub display_name: String,
    /// Hot-swappable runtime engine for the pinned L2 Chief-of-Staff
    /// (e.g. `Standard`, `acp:antigravity`, `acp:claude-code`, `acp:codex`, `acp:omp`).
    pub engine: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    pub proactive_enabled: bool,
    pub patrol_cooldown_secs: i64,
    pub stall_threshold_secs: i64,
    pub max_concurrent_write_workers: usize,
    pub max_retry_rounds: u32,
    pub updated_at: String,
}

impl Default for ChiefConfig {
    fn default() -> Self {
        Self {
            chief_id: DEFAULT_CHIEF_ID.to_string(),
            display_name: DEFAULT_CHIEF_NAME.to_string(),
            engine: DEFAULT_CHIEF_ENGINE.to_string(),
            model_id: None,
            proactive_enabled: true,
            patrol_cooldown_secs: DEFAULT_PATROL_COOLDOWN_SECS,
            stall_threshold_secs: DEFAULT_STALL_THRESHOLD_SECS,
            max_concurrent_write_workers: DEFAULT_MAX_CONCURRENT_WRITE_WORKERS,
            max_retry_rounds: DEFAULT_MAX_RETRY_ROUNDS,
            updated_at: now_rfc3339(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ChiefConfigPatch {
    pub display_name: Option<String>,
    pub engine: Option<String>,
    pub model_id: Option<String>,
    pub proactive_enabled: Option<bool>,
    pub patrol_cooldown_secs: Option<i64>,
    pub stall_threshold_secs: Option<i64>,
    pub max_concurrent_write_workers: Option<usize>,
    pub max_retry_rounds: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SubagentTemplate {
    pub id: String,
    pub label: String,
    pub role_prefix: String,
    pub engine: String,
    pub uses_worktree: bool,
    pub readonly: bool,
    pub description: String,
}

pub fn builtin_subagent_templates() -> Vec<SubagentTemplate> {
    vec![
        SubagentTemplate {
            id: "coder".to_string(),
            label: "Code Implementation".to_string(),
            role_prefix: "coder".to_string(),
            engine: "acp:antigravity".to_string(),
            uses_worktree: true,
            readonly: false,
            description: "Isolated worktree coding and bug fixes".to_string(),
        },
        SubagentTemplate {
            id: "frontend".to_string(),
            label: "UI & Interaction".to_string(),
            role_prefix: "ui-dev".to_string(),
            engine: "acp:codex".to_string(),
            uses_worktree: true,
            readonly: false,
            description: "Isolated worktree frontend and interaction work".to_string(),
        },
        SubagentTemplate {
            id: "verifier".to_string(),
            label: "Independent Verification".to_string(),
            role_prefix: "qa-verifier".to_string(),
            engine: "acp:claude-code".to_string(),
            uses_worktree: true,
            readonly: false,
            description: "Independent tests, regressions, and verification".to_string(),
        },
        SubagentTemplate {
            id: "researcher".to_string(),
            label: "Read-only Research".to_string(),
            role_prefix: "researcher".to_string(),
            engine: "readonly".to_string(),
            uses_worktree: false,
            readonly: true,
            description: "Zero-worktree research, code audit, and notes".to_string(),
        },
    ]
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MissionKind {
    Solo,
    Squad,
}

impl MissionKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Solo => "solo",
            Self::Squad => "squad",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw {
            "squad" => Self::Squad,
            _ => Self::Solo,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MissionStatus {
    Planned,
    Running,
    NeedsApproval,
    Interrupted,
    Completed,
    Failed,
    Cancelled,
}

impl MissionStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Planned => "planned",
            Self::Running => "running",
            Self::NeedsApproval => "needs_approval",
            Self::Interrupted => "interrupted",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw {
            "planned" => Self::Planned,
            "running" => Self::Running,
            "needs_approval" => Self::NeedsApproval,
            "interrupted" => Self::Interrupted,
            "completed" => Self::Completed,
            "failed" => Self::Failed,
            "cancelled" => Self::Cancelled,
            _ => Self::Planned,
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Failed | Self::Cancelled)
    }
}

/// How Chief->L1 delegation should choose the receiving chat window in the target assistant.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionReusePolicy {
    /// Match and reuse a relevant active historical session (or explicit `targetSessionId`),
    /// falling back to a fresh receiving session if no strong match is available.
    Auto,
    /// Strictly continue inside `targetSessionId` (or a matched active session); fail instead
    /// of silently opening a fresh window if the target session is unavailable or archived.
    Reuse,
    /// Always open a brand-new receiving session window.
    New,
}

impl SessionReusePolicy {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Reuse => "reuse",
            Self::New => "new",
        }
    }
}

/// Compact summary of one historical session owned by an L1 assistant workspace.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct AssistantSessionSummary {
    pub session_id: String,
    pub title: String,
    pub assistant_id: String,
    pub workspace_id: String,
    pub agent_type: String,
    pub model_name: String,
    pub status: String,
    pub turn_count: usize,
    pub message_count: usize,
    pub last_active_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_turn_status: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ListAssistantSessionsRequest {
    pub assistant_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<usize>,
    #[serde(default)]
    pub include_archived: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct ListAssistantSessionsResponse {
    pub assistant_id: String,
    pub workspace_id: String,
    pub sessions: Vec<AssistantSessionSummary>,
}

/// Conservative turn ceiling for automatic session reuse (`sessionPolicy = "auto"`).
/// Explicit `targetSessionId` selections always bypass this ceiling.
pub const AUTO_REUSE_MAX_TURNS: usize = 120;

fn is_generic_session_title(trimmed_lower: &str) -> bool {
    matches!(
        trimmed_lower,
        "新对话"
            | "新建对话"
            | "新会话"
            | "新建会话"
            | "测试"
            | "更新"
            | "修复"
            | "new chat"
            | "new session"
            | "untitled"
            | "chat"
            | "test"
            | "fix"
            | "update"
            | "general"
    )
}

fn is_stop_token(token: &str) -> bool {
    matches!(
        token,
        // Common English glue / generic action words that should not trigger auto-reuse alone
        "about"
            | "after"
            | "again"
            | "also"
            | "build"
            | "change"
            | "check"
            | "clean"
            | "code"
            | "config"
            | "continue"
            | "create"
            | "current"
            | "debug"
            | "delete"
            | "done"
            | "error"
            | "file"
            | "files"
            | "find"
            | "from"
            | "have"
            | "help"
            | "into"
            | "issue"
            | "just"
            | "list"
            | "make"
            | "more"
            | "need"
            | "next"
            | "open"
            | "plan"
            | "please"
            | "project"
            | "read"
            | "remove"
            | "restart"
            | "review"
            | "server"
            | "session"
            | "show"
            | "some"
            | "start"
            | "status"
            | "stop"
            | "task"
            | "test"
            | "tests"
            | "that"
            | "then"
            | "this"
            | "update"
            | "using"
            | "verify"
            | "what"
            | "when"
            | "window"
            | "with"
            | "work"
            | "write"
            | "your"
            // Common 2-char CJK generic action/filler bigrams
            | "一下"
            | "一个"
            | "继续"
            | "更新"
            | "修复"
            | "检查"
            | "测试"
            | "处理"
            | "查看"
            | "帮我"
            | "进行"
            | "问题"
            | "任务"
            | "窗口"
            | "对话"
            | "会话"
    )
}

fn extract_match_tokens(text: &str) -> std::collections::HashSet<String> {
    let mut tokens = std::collections::HashSet::new();
    let mut ascii_buf = String::new();
    let mut cjk_run: Vec<char> = Vec::new();

    let flush_ascii = |buf: &mut String, out: &mut std::collections::HashSet<String>| {
        if buf.len() >= 2 {
            let lowered = buf.to_ascii_lowercase();
            if !is_stop_token(&lowered) {
                out.insert(lowered);
            }
        }
        buf.clear();
    };
    let flush_cjk = |run: &mut Vec<char>, out: &mut std::collections::HashSet<String>| {
        if run.len() >= 2 {
            for pair in run.windows(2) {
                let mut s = String::with_capacity(8);
                s.push(pair[0]);
                s.push(pair[1]);
                if !is_stop_token(&s) {
                    out.insert(s);
                }
            }
        }
        run.clear();
    };

    for ch in text.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            flush_cjk(&mut cjk_run, &mut tokens);
            ascii_buf.push(ch);
        } else if ('\u{4E00}'..='\u{9FFF}').contains(&ch)
            || ('\u{3400}'..='\u{4DBF}').contains(&ch)
        {
            flush_ascii(&mut ascii_buf, &mut tokens);
            cjk_run.push(ch);
        } else {
            flush_ascii(&mut ascii_buf, &mut tokens);
            flush_cjk(&mut cjk_run, &mut tokens);
        }
    }
    flush_ascii(&mut ascii_buf, &mut tokens);
    flush_cjk(&mut cjk_run, &mut tokens);
    tokens
}

/// Picks the best active historical session for `sessionPolicy = "auto"` by scoring
/// keyword & CJK-bigram overlap between the incoming mission `(title, summary)` and
/// candidate session titles, breaking ties by recency.
///
/// Archived sessions, empty/generic titles, and oversized sessions (`turn_count > AUTO_REUSE_MAX_TURNS`)
/// are skipped so auto-reuse never overloads a degraded giant history window or hijacks
/// an unrelated thread on a generic stopword.
pub fn select_reusable_assistant_session<'a>(
    candidates: &'a [AssistantSessionSummary],
    mission_title: &str,
    mission_summary: &str,
) -> Option<&'a AssistantSessionSummary> {
    let query_tokens = extract_match_tokens(&format!("{mission_title} {mission_summary}"));
    if query_tokens.is_empty() {
        return None;
    }

    let query_lower = format!("{mission_title} {mission_summary}").to_ascii_lowercase();
    let mut best: Option<(&AssistantSessionSummary, usize, u64)> = None;
    for candidate in candidates {
        let title_lower = candidate.title.trim().to_ascii_lowercase();
        if candidate.status.eq_ignore_ascii_case("archived")
            || candidate.turn_count > AUTO_REUSE_MAX_TURNS
            || title_lower.is_empty()
            || is_generic_session_title(&title_lower)
        {
            continue;
        }
        let title_tokens = extract_match_tokens(&candidate.title);
        if title_tokens.is_empty() {
            continue;
        }
        let overlap = title_tokens.intersection(&query_tokens).count();
        if overlap == 0 {
            continue;
        }
        // Require either >= 2 matching topic tokens (e.g. a 3-char CJK topic like "中转站"
        // produces 2 bigrams "中转" + "转站") or a single long non-stopword ASCII keyword (>= 4 chars)
        // or exact containment of a non-trivial title (>= 4 non-whitespace chars).
        let has_strong_token = title_tokens
            .intersection(&query_tokens)
            .any(|tok| tok.is_ascii() && tok.len() >= 4);
        let title_compact_chars = title_lower.chars().filter(|c| !c.is_whitespace()).count();
        let direct_hit = title_compact_chars >= 4 && query_lower.contains(&title_lower);
        if overlap < 2 && !has_strong_token && !direct_hit {
            continue;
        }
        let score = overlap * 10 + usize::from(direct_hit) * 20;
        match best {
            None => best = Some((candidate, score, candidate.last_active_at)),
            Some((_, best_score, best_ts))
                if score > best_score
                    || (score == best_score && candidate.last_active_at > best_ts) =>
            {
                best = Some((candidate, score, candidate.last_active_at));
            }
            _ => {}
        }
    }

    best.map(|(session, _, _)| session)
}

/// Trusted origin of a Chief delegation, distinct from the receiving L1 session.
#[derive(Clone, Debug, Serialize, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChiefDeliveryTarget {
    pub session_id: String,
    pub workspace_id: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct WorkerMandate {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chief_delivery: Option<ChiefDeliveryTarget>,
    pub goal: String,
    pub summary: String,
    pub allowed_paths: Vec<String>,
    pub forbidden_paths: Vec<String>,
    pub done_means: String,
    pub isolate_worktree: bool,
    pub readonly: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    /// Optional reasoning intensity override (e.g. `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `auto`).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "reasoning_effort",
        alias = "reasoningPreset",
        alias = "reasoning_preset"
    )]
    pub reasoning_effort: Option<String>,
    /// Optional provider service / speed tier override (e.g. `priority`, `ultra_fast`, `fast`, `flex`, `default`, `auto`).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "service_tier",
        alias = "speedTier",
        alias = "speed_tier"
    )]
    pub service_tier: Option<String>,
    /// Optional fast-mode toggle (applies ACP `fast-mode` and defaults kernel `service_tier` to `priority`).
    #[serde(default, skip_serializing_if = "Option::is_none", alias = "fast_mode")]
    pub fast_mode: Option<bool>,
    /// Optional Flint kernel harness preset override (e.g. `standard`, `freehand`, `code`, `verify`, `research`, `creator`).
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "preset_id",
        alias = "harnessPreset",
        alias = "harness_preset"
    )]
    pub preset_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_policy: Option<SessionReusePolicy>,
}

/// Normalizes a requested reasoning effort / preset string (trimmed, lowercased).
pub fn normalize_reasoning_effort(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase())
}

/// Normalizes a requested service tier + fast-mode flag into a wire `service_tier` value
/// (`priority` for OpenAI/Codex fast/ultra-fast aliases, or explicit `flex`/`default`/`auto`/custom).
pub fn normalize_service_tier(raw: Option<&str>, fast_mode: Option<bool>) -> Option<String> {
    if let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) {
        let normalized = match trimmed.to_ascii_lowercase().as_str() {
            "priority" | "fast" | "ultra" | "ultra_fast" | "ultra-fast" | "ultra fast"
            | "ultrafast" => "priority".to_owned(),
            "flex" => "flex".to_owned(),
            "default" | "standard" | "normal" => "default".to_owned(),
            "auto" => "auto".to_owned(),
            _ => trimmed.to_owned(),
        };
        return Some(normalized);
    }
    if fast_mode == Some(true) {
        return Some("priority".to_owned());
    }
    None
}

/// Resolves an effective ACP `fast-mode` boolean from explicit `fast_mode` or `service_tier`.
pub fn resolve_effective_fast_mode(
    service_tier: Option<&str>,
    fast_mode: Option<bool>,
) -> Option<bool> {
    if let Some(flag) = fast_mode {
        return Some(flag);
    }
    let tier = service_tier.map(str::trim).filter(|s| !s.is_empty())?;
    match tier.to_ascii_lowercase().as_str() {
        "priority" | "fast" | "ultra" | "ultra_fast" | "ultra-fast" | "ultra fast"
        | "ultrafast" => Some(true),
        "default" | "standard" | "normal" | "flex" => Some(false),
        _ => None,
    }
}

impl WorkerMandate {
    pub fn effective_reasoning_effort(&self) -> Option<String> {
        normalize_reasoning_effort(self.reasoning_effort.as_deref())
    }

    pub fn effective_service_tier(&self) -> Option<String> {
        normalize_service_tier(self.service_tier.as_deref(), self.fast_mode)
    }

    pub fn effective_fast_mode(&self) -> Option<bool> {
        resolve_effective_fast_mode(self.service_tier.as_deref(), self.fast_mode)
    }

    pub fn effective_preset_id(&self) -> Option<String> {
        self.preset_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
    }

    pub fn execution_prompt(&self) -> String {
        let allowed = if self.allowed_paths.is_empty() {
            "No additional path restriction".to_owned()
        } else {
            self.allowed_paths.join(", ")
        };
        let forbidden = if self.forbidden_paths.is_empty() {
            "None specified".to_owned()
        } else {
            self.forbidden_paths.join(", ")
        };
        let permissions = if self.readonly {
            "Read-only: do not modify files, Git state, configuration, or other persistent state, and do not delegate mutations."
        } else if self.isolate_worktree {
            "Perform project writes only in the assigned worktree."
        } else {
            "Follow the path restrictions below."
        };
        format!("{}\n\nSummary: {}\nDone means: {}\nPermissions: {permissions}\nAllowed paths: {allowed}\nForbidden paths (take precedence): {forbidden}", self.goal, self.summary, self.done_means)
    }
}

/// A read-only role is a permission constraint, not an execution engine.
pub fn resolve_worker_engine<'a>(
    template: &'a str,
    assistant: Option<&'a str>,
    chief: &'a str,
) -> &'a str {
    [Some(template), assistant, Some(chief)]
        .into_iter()
        .flatten()
        .map(str::trim)
        .find(|engine| !engine.is_empty() && !engine.eq_ignore_ascii_case("readonly"))
        .unwrap_or(DEFAULT_CHIEF_ENGINE)
}

/// Detects standalone fatal provider / quota / billing / authentication error banners emitted as
/// ordinary assistant text (e.g. Antigravity's
/// `"⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in ..."`),
/// preventing workers and delegations from being misclassified as `succeeded`.
///
/// Intentionally conservative so legitimate multi-paragraph reports or audit summaries that merely
/// quote or discuss quota errors are never false-positived:
/// - must be short (`<= 500` chars) and compact (`<= 4` non-empty lines)
/// - must either begin with an explicit warning/error prefix (`⚠`, `⚠️`, `❌`, `error:`, `fatal:`,
///   `api error:`, `http 4xx/5xx`, etc.) or begin directly with a recognized fatal error sentence.
pub fn detect_terminal_provider_error(text: &str) -> Option<&'static str> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.chars().count() > 500 {
        return None;
    }
    let non_empty_lines = trimmed.lines().filter(|l| !l.trim().is_empty()).count();
    if non_empty_lines > 4 {
        return None;
    }

    let lower = trimmed.to_ascii_lowercase();
    let mut has_error_prefix = false;
    let mut body = lower.as_str();
    loop {
        let before = body;
        body = body.trim_start();
        for prefix in [
            "⚠️",
            "⚠",
            "❌",
            "error:",
            "fatal:",
            "api error:",
            "provider error:",
            "[error]",
            "warning:",
        ] {
            if let Some(rest) = body.strip_prefix(prefix) {
                has_error_prefix = true;
                body = rest;
                break;
            }
        }
        if body == before {
            break;
        }
    }
    let body = body.trim();
    if body.is_empty() {
        return None;
    }

    const QUOTA_PREFIXES: &[&str] = &[
        "individual quota reached",
        "quota reached",
        "quota exceeded",
        "insufficient_quota",
        "insufficient quota",
        "you have exceeded your current quota",
        "you've exceeded your current quota",
        "you have exceeded your usage limit",
        "you've hit your limit",
        "you have hit your limit",
        "usage limit reached",
        "daily limit reached",
        "weekly limit reached",
        "rate limit exceeded",
        "rate_limit_exceeded",
        "too many requests",
        "out of quota",
        "credits exhausted",
        "your credit balance is too low",
        "credit balance is too low",
        "no credit or quota left",
    ];
    const QUOTA_SUBSTRINGS: &[&str] = &[
        "individual quota reached",
        "quota reached",
        "quota exceeded",
        "insufficient_quota",
        "insufficient quota",
        "exceeded your current quota",
        "exceeded your usage limit",
        "usage limit reached",
        "daily limit reached",
        "weekly limit reached",
        "rate limit exceeded",
        "rate_limit_exceeded",
        "hit your limit",
        "out of quota",
        "credits exhausted",
        "credit balance is too low",
        "no credit or quota left",
    ];

    if QUOTA_PREFIXES.iter().any(|p| body.starts_with(p))
        || (has_error_prefix && QUOTA_SUBSTRINGS.iter().any(|s| body.contains(s)))
    {
        return Some("provider_quota_reached");
    }

    const AUTH_OR_PROVIDER_PREFIXES: &[&str] = &[
        "authentication failed",
        "invalid api key",
        "invalid_api_key",
        "account suspended",
        "account disabled",
        "not authenticated",
        "not logged in",
        "please sign in",
        "please log in",
        "login required",
        "subscription required",
        "plan model not specified",
        "http 401",
        "http 402",
        "http 403",
        "http 429",
    ];
    const AUTH_OR_PROVIDER_SUBSTRINGS: &[&str] = &[
        "authentication failed",
        "invalid api key",
        "invalid_api_key",
        "account suspended",
        "account disabled",
        "not authenticated",
        "login required",
        "plan model not specified",
    ];

    if AUTH_OR_PROVIDER_PREFIXES.iter().any(|p| body.starts_with(p))
        || (has_error_prefix && AUTH_OR_PROVIDER_SUBSTRINGS.iter().any(|s| body.contains(s)))
    {
        return Some("provider_error_banner");
    }

    None
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DelegationStatus {
    Queued,
    Starting,
    Running,
    Waiting,
    Completed,
    Failed,
    Interrupted,
    Cancelled,
}

impl DelegationStatus {
    pub fn is_active(self) -> bool {
        matches!(self, Self::Starting | Self::Running | Self::Waiting)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Starting => "starting",
            Self::Running => "running",
            Self::Waiting => "waiting",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Interrupted => "interrupted",
            Self::Cancelled => "cancelled",
        }
    }

    pub(super) fn mission_status(self) -> MissionStatus {
        match self {
            Self::Queued => MissionStatus::Planned,
            Self::Starting | Self::Running | Self::Waiting => MissionStatus::Running,
            Self::Completed => MissionStatus::Completed,
            Self::Failed => MissionStatus::Failed,
            Self::Interrupted => MissionStatus::Interrupted,
            Self::Cancelled => MissionStatus::Cancelled,
        }
    }
}

/// Probe for host-managed background jobs bound to a delegated session.
///
/// Implemented by the daemon runtime; the orchestrator uses it to keep an
/// upstream delegation un-settled while its bound session still waits on a
/// `wake_on_complete` background job: the first turn ends early by design and
/// the wakeup turn (not the first turn) produces the final deliverable.
pub trait SessionWakeJobProbe: Send + Sync {
    /// Job IDs that will still wake `session_id` on completion: running
    /// `wake_on_complete` jobs plus finished jobs whose wakeup prompt has not
    /// been committed yet. Non-waking, dismissed, and cancelled jobs are
    /// excluded so they never block settlement.
    fn active_wake_jobs(&self, session_id: &str) -> Vec<String>;

    /// Best-effort cancellation of the session's active wake jobs, so mission
    /// or delegation cancellation leaves neither orphaned processes nor an
    /// eternal wait.
    fn cancel_session_jobs(&self, _session_id: &str) {}
}

/// Default probe: reports no background jobs, so settlement gating is inert.
pub struct NoSessionWakeJobs;

impl SessionWakeJobProbe for NoSessionWakeJobs {
    fn active_wake_jobs(&self, _session_id: &str) -> Vec<String> {
        Vec::new()
    }
}

/// Outcome of settling a delegation turn outcome.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DelegationSettlement {
    /// The requested transition was applied (or had already been applied).
    Settled,
    /// The bound session still has active `wake_on_complete` background jobs.
    /// The delegation is parked in `Waiting` until the background jobs and
    /// their wakeup turn close; downstream missions and Chief delivery must
    /// not be released from this state.
    DeferredToBackgroundJobs {
        /// IDs of the wake jobs the session is still waiting on.
        job_ids: Vec<String>,
    },
}

/// Marker appended to a deferred delegation's `last_report`.
pub fn deferred_waiting_suffix(job_ids: &[String]) -> String {
    format!(
        "\n[flint: turn ended; waiting for wake_on_complete background job(s): {}]",
        job_ids.join(", ")
    )
}

/// Report persisted while a delegation waits on background jobs: the original
/// turn report followed by [`deferred_waiting_suffix`].
pub fn deferred_waiting_report(base: Option<&str>, job_ids: &[String]) -> String {
    let mut report = base.unwrap_or_default().trim_end().to_string();
    report.push_str(&deferred_waiting_suffix(job_ids));
    report
}

/// Strips [`deferred_waiting_suffix`] from a waiting report, restoring the
/// original turn report for the final settlement.
pub fn strip_deferred_waiting_suffix(report: &str) -> String {
    const MARKER: &str = "\n[flint: turn ended; waiting for wake_on_complete background job(s):";
    match report.find(MARKER) {
        Some(idx) => report[..idx].trim_end().to_string(),
        None => report.trim_end().to_string(),
    }
}

/// Safe-to-display projection of the execution overrides in the persisted mandate.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct DelegationExecutionOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service_tier: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fast_mode: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset_id: Option<String>,
}

impl From<&WorkerMandate> for DelegationExecutionOptions {
    fn from(mandate: &WorkerMandate) -> Self {
        Self {
            reasoning_effort: mandate.reasoning_effort.clone(),
            service_tier: mandate.service_tier.clone(),
            fast_mode: mandate.fast_mode,
            preset_id: mandate.preset_id.clone(),
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DelegationPhase {
    Model,
    Thinking,
    Responding,
    Tool,
    Planning,
    #[serde(other)]
    Unknown,
}

/// Latest activity for the bound turn, not cumulative billing or transcript text.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct DelegationProgress {
    /// One-based display round, across kernel and ACP.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub round_index: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cached_tokens: Option<u64>,
    /// ACP may report context occupancy but no per-request usage.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_tool_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<DelegationPhase>,
    /// How many `wake_on_complete` continuation rounds the bound session has
    /// gone through (0 for delegations without background jobs).
    #[serde(default)]
    pub wake_count: u32,
}

/// Tail guard for background job output: keep only the first line, truncated
/// on a char boundary. Applied by the host before projecting job output and by
/// the patrol when embedding a tail line into alert summaries.
pub fn clamp_single_line(raw: &str, max_chars: usize) -> String {
    let first_line = raw.lines().next().unwrap_or("");
    let mut out: String = first_line.chars().take(max_chars).collect();
    if first_line.chars().count() > max_chars {
        out.push('…');
    }
    out
}

/// Byte-agnostic single-line budget for [`DelegationActiveJobView::last_output_line`].
pub const BG_JOB_OUTPUT_LINE_MAX_CHARS: usize = 240;

/// Frozen wire projection of one host-managed background job bound to a
/// delegation session (Lane 1 contract; daemon-rpc builds these from its
/// background job registry). New fields must keep container-level
/// `#[serde(default)]` so older stored JSON and consumers stay compatible.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct DelegationActiveJobView {
    #[serde(default)]
    pub job_id: String,
    #[serde(default)]
    pub title: String,
    /// Host job status such as `running`, `completed`, `failed`, `cancelled`.
    #[serde(default)]
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// Single-line tail clamped to [`BG_JOB_OUTPUT_LINE_MAX_CHARS`] chars.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_output_line: Option<String>,
    /// RFC3339 timestamp of the last observed output line.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_output_at: Option<String>,
    #[serde(default)]
    pub started_at: String,
    /// Seconds since the last observed output (host clock).
    #[serde(default)]
    pub silent_secs: u64,
    /// True once `silent_secs` reached the host's stall threshold.
    #[serde(default)]
    pub stalled: bool,
}

impl DelegationActiveJobView {
    /// Clamp `last_output_line` to a single line of at most
    /// [`BG_JOB_OUTPUT_LINE_MAX_CHARS`] chars. Idempotent.
    pub fn sanitized(mut self) -> Self {
        self.last_output_line = self
            .last_output_line
            .as_deref()
            .map(|line| clamp_single_line(line, BG_JOB_OUTPUT_LINE_MAX_CHARS));
        self
    }
}

/// Host-injected snapshot of one delegation session's background jobs plus the
/// failure counters the host observed for that session. Lane 2 (daemon-rpc)
/// passes these to `SuperAgentCoordinator::patrol_active_bg_jobs` and
/// `attach_active_jobs`; the snapshot must be complete for the delegation.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct DelegationBgJobPatrolInput {
    /// Delegation session the jobs are bound to.
    #[serde(default)]
    pub delegation_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mission_id: Option<String>,
    #[serde(default)]
    pub jobs: Vec<DelegationActiveJobView>,
    /// Consecutive failed background job finishes observed for this session.
    #[serde(default)]
    pub recent_consecutive_failures: u32,
    /// e.g. the job cwd disagrees with the delegation workspace directory.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd_mismatch_hint: Option<String>,
}

/// Patrol thresholds for host background jobs (parameter-injected so the
/// host can tune per call; defaults follow the Lane 1 contract: 180s of
/// silence, 2 consecutive failures).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BgJobPatrolConfig {
    pub stalled_silent_threshold_secs: u64,
    pub consecutive_failures_threshold: u32,
}

pub const DEFAULT_BG_JOB_STALLED_SILENT_SECS: u64 = 180;
pub const DEFAULT_BG_JOB_CONSECUTIVE_FAILURES: u32 = 2;

impl Default for BgJobPatrolConfig {
    fn default() -> Self {
        Self {
            stalled_silent_threshold_secs: DEFAULT_BG_JOB_STALLED_SILENT_SECS,
            consecutive_failures_threshold: DEFAULT_BG_JOB_CONSECUTIVE_FAILURES,
        }
    }
}

/// Result of one background-job patrol round.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BgJobPatrolOutcome {
    /// Alerts newly surfaced (or re-surfaced after cooldown) by this round.
    #[serde(default)]
    pub surfaced_alerts: Vec<ProactiveAlert>,
    /// Active `stalled_bg_job` alerts auto-closed because their job resumed
    /// output, exited, or disappeared from the snapshot.
    #[serde(default)]
    pub auto_resolved: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegationRecord {
    pub delegation_id: String,
    pub mission_id: String,
    pub target_assistant_id: String,
    pub target_workspace_id: Option<String>,
    pub project_workspace_id: Option<String>,
    pub session_id: Option<String>,
    pub turn_id: Option<String>,
    pub engine: Option<String>,
    #[serde(default)]
    pub reused_session: bool,
    pub status: DelegationStatus,
    pub title: String,
    pub summary: String,
    pub last_report: Option<String>,
    #[serde(flatten)]
    pub execution: DelegationExecutionOptions,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<DelegationProgress>,
    /// Host-injected projection of the delegation session's active background
    /// jobs. Runtime-only: never persisted in the delegations table.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub active_jobs: Vec<DelegationActiveJobView>,
    pub created_at: String,
    pub updated_at: String,
}

/// Compare-and-set only the four execution overrides of an unclaimed delegation.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateQueuedExecutionRequest {
    pub delegation_id: String,
    pub expected: DelegationExecutionOptions,
    pub execution: DelegationExecutionOptions,
}

pub struct DelegationBinding<'a> {
    pub target_workspace_id: &'a str,
    pub project_workspace_id: Option<&'a str>,
    pub session_id: &'a str,
    pub turn_id: &'a str,
    pub engine: &'a str,
    pub reused_session: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MissionArtifactKind {
    Web,
    Diff,
    Markdown,
    Code,
    Image,
    Pdf,
    #[default]
    Report,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct MissionArtifact {
    pub id: String,
    pub kind: MissionArtifactKind,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WriteScopeViolationKind {
    #[default]
    OutOfAllowedScope,
    HitForbiddenPath,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct WriteScopeViolation {
    pub path: String,
    pub kind: WriteScopeViolationKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rule: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct WriteScopeAudit {
    pub passed: bool,
    pub changed_paths: Vec<String>,
    pub violations: Vec<WriteScopeViolation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline_head: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct GitTreeSnapshot {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head: Option<String>,
    /// Maps normalized repo-relative paths to `<porcelain_xy>:<content_fingerprint>`
    /// captured before the run started so pre-existing dirty files are never blamed.
    #[serde(default)]
    pub dirty_paths: std::collections::BTreeMap<String, String>,
}

fn default_verify_max_repair_rounds() -> u32 {
    DEFAULT_VERIFY_MAX_REPAIR_ROUNDS
}

fn default_send_back_limit() -> u32 {
    DEFAULT_SEND_BACK_LIMIT
}

fn default_workflow_max_rounds() -> u32 {
    DEFAULT_WORKFLOW_MAX_ROUNDS
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct MissionVerifySpec {
    pub check_commands: Vec<String>,
    /// Default 2, clamped 1..=5.
    #[serde(default = "default_verify_max_repair_rounds")]
    pub max_repair_rounds: u32,
    /// Default true: daemon executes commands via non-blocking bg_jobs.
    #[serde(default = "default_true")]
    pub run_via_bg_job: bool,
}

impl Default for MissionVerifySpec {
    fn default() -> Self {
        Self {
            check_commands: Vec::new(),
            max_repair_rounds: DEFAULT_VERIFY_MAX_REPAIR_ROUNDS,
            run_via_bg_job: true,
        }
    }
}

impl MissionVerifySpec {
    pub fn normalized(mut self) -> Option<Self> {
        self.check_commands = self
            .check_commands
            .into_iter()
            .map(|c| c.trim().to_string())
            .filter(|c| !c.is_empty())
            .collect();
        if self.check_commands.is_empty() {
            return None;
        }
        self.max_repair_rounds = self.max_repair_rounds.clamp(1, 5);
        Some(self)
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct MissionVerifyEvidence {
    pub command: String,
    /// Internal tracking fields persisted via SQLite storage wrapper only; never leaked in public RPC JSON (N14).
    #[serde(skip)]
    pub command_index: Option<usize>,
    #[serde(skip)]
    pub attempt_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub job_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tail: Option<String>,
    pub passed: bool,
    pub round: u32,
    pub verified_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewVerdict {
    Pass,
    RequestChanges,
}

/// Conservatively parses an explicit terminal review verdict line (e.g.
/// `VERDICT: REQUEST CHANGES`, `终审裁决：REQUEST CHANGES`, `裁决: REQUEST_CHANGES`,
/// `VERDICT: PASS`, `终审裁决：PASS`) without false-positiving on prose,
/// Markdown blockquotes (`>`), or fenced code blocks (```` ``` ```` / `~~~`).
/// When multiple explicit verdict lines exist outside quotes and fences, the
/// last one wins.
pub fn parse_review_verdict(report: &str) -> Option<ReviewVerdict> {
    let mut last_verdict = None;
    let mut active_fence: Option<(char, usize)> = None;
    let mut prev_line_blank = true;
    let mut in_indented_code = false;
    for raw_line in report.lines() {
        let trimmed_start = raw_line.trim_start();
        if trimmed_start.is_empty() {
            prev_line_blank = true;
            continue;
        }
        // Compute CommonMark leading indentation (tabs expand to the next multiple of 4 columns).
        let mut indent_cols = 0usize;
        for ch in raw_line.chars() {
            match ch {
                ' ' => indent_cols += 1,
                '\t' => indent_cols = (indent_cols / 4 + 1) * 4,
                _ => break,
            }
        }
        // Track fenced code blocks (``` or ~~~ with up to 3 leading spaces per CommonMark).
        if active_fence.is_some() || (!in_indented_code && indent_cols <= 3) {
            let mut chars = trimmed_start.chars();
            if let Some(ch @ ('`' | '~')) = chars.next() {
                let fence_len = 1 + chars.take_while(|c| *c == ch).count();
                if fence_len >= 3 {
                    let rest = trimmed_start[fence_len..].trim();
                    match active_fence {
                        None => {
                            active_fence = Some((ch, fence_len));
                            prev_line_blank = false;
                            continue;
                        }
                        Some((open_ch, open_len))
                            if open_ch == ch && fence_len >= open_len && rest.is_empty() =>
                        {
                            active_fence = None;
                            prev_line_blank = false;
                            continue;
                        }
                        Some(_) => {}
                    }
                }
            }
        }
        if active_fence.is_some() {
            prev_line_blank = false;
            continue;
        }
        // Skip CommonMark indented code blocks (4+ columns after a blank line, or continuing one) (N16).
        if indent_cols >= 4 && (prev_line_blank || in_indented_code) {
            in_indented_code = true;
            prev_line_blank = false;
            continue;
        }
        in_indented_code = false;
        prev_line_blank = false;
        // Skip Markdown blockquotes so quoted prior review verdicts never bounce.
        if trimmed_start.starts_with('>') {
            continue;
        }
        let mut line = raw_line.trim();
        // Strip leading markdown decoration such as bullets or headings (never quotes).
        loop {
            let trimmed = line
                .trim_start_matches(['#', '-', '*', '•', ' '])
                .trim_start();
            if trimmed.len() == line.len() {
                break;
            }
            line = trimmed;
        }
        if line.is_empty() {
            continue;
        }
        // Strip optional surrounding bold/code markers on the whole line.
        let cleaned = line
            .trim_matches(['*', '_', '`'])
            .trim();
        let Some((raw_label, raw_value)) = cleaned.split_once(':').or_else(|| cleaned.split_once('：'))
        else {
            continue;
        };
        let label = raw_label
            .trim()
            .trim_matches(['*', '_', '`', '[', ']'])
            .trim()
            .to_ascii_lowercase();
        let is_verdict_label = matches!(
            label.as_str(),
            "verdict" | "final verdict" | "review verdict" | "终审裁决" | "裁决" | "审查裁决"
        );
        if !is_verdict_label {
            continue;
        }
        let value = raw_value
            .trim()
            .trim_matches(['*', '_', '`', '[', ']'])
            .trim()
            .trim_end_matches(['.', '。', '!', '！', ';', '；'])
            .trim()
            .to_ascii_uppercase();
        if matches!(
            value.as_str(),
            "REQUEST CHANGES"
                | "REQUEST_CHANGES"
                | "REQUEST-CHANGES"
                | "REJECT"
                | "REJECTED"
                | "退回"
                | "退回修改"
                | "打回"
                | "不通过"
                | "需要修改"
                | "需修改"
        ) {
            last_verdict = Some(ReviewVerdict::RequestChanges);
        } else if matches!(
            value.as_str(),
            "PASS" | "PASSED" | "APPROVE" | "APPROVED" | "LGTM" | "通过" | "审查通过" | "终审通过"
        ) {
            last_verdict = Some(ReviewVerdict::Pass);
        }
    }
    last_verdict
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MissionRecord {
    pub id: String,
    pub lead_assistant_id: String,
    #[serde(default)]
    pub delegated_by_chief: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub depends_on_mission_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub artifacts: Vec<MissionArtifact>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_path: Option<String>,
    pub title: String,
    #[serde(default)]
    pub summary: String,
    pub kind: MissionKind,
    pub status: MissionStatus,
    #[serde(default)]
    pub retry_count: u32,
    #[serde(default = "default_max_retries")]
    pub max_retries: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verify_spec: Option<MissionVerifySpec>,
    #[serde(default)]
    pub verify_rounds_used: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_verify_evidence: Option<MissionVerifyEvidence>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_of_mission_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_reject_mission_id: Option<String>,
    #[serde(default = "default_send_back_limit")]
    pub send_back_limit: u32,
    #[serde(default)]
    pub send_back_count: u32,
    #[serde(default)]
    pub workflow_round: u32,
    #[serde(default = "default_workflow_max_rounds")]
    pub max_rounds: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_send_back_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub discard_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub redone_from_mission_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope_audit: Option<WriteScopeAudit>,
    /// Internal pre-run Git tree snapshot persisted in SQLite only; never leaked in public RPC JSON.
    #[serde(skip)]
    pub baseline_snapshot: Option<GitTreeSnapshot>,
    /// Internal active verification-gate attempt token persisted in SQLite only.
    #[serde(skip)]
    pub verify_attempt_id: Option<String>,
    /// Internal active verification-gate background job ID persisted in SQLite only.
    #[serde(skip)]
    pub active_verify_job_id: Option<String>,
    /// Internal active verification-gate command index persisted in SQLite only.
    #[serde(skip)]
    pub active_verify_cmd_index: Option<usize>,
    pub created_at: String,
    pub updated_at: String,
}

fn default_max_retries() -> u32 {
    DEFAULT_MAX_RETRY_ROUNDS
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkerRunStatus {
    Queued,
    Starting,
    Running,
    Waiting,
    ReadyForApproval,
    Interrupted,
    Merged,
    Completed,
    Failed,
    Stopped,
}

impl WorkerRunStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Starting => "starting",
            Self::Running => "running",
            Self::Waiting => "waiting",
            Self::ReadyForApproval => "ready_for_approval",
            Self::Interrupted => "interrupted",
            Self::Merged => "merged",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Stopped => "stopped",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw {
            "queued" => Self::Queued,
            "starting" => Self::Starting,
            "running" => Self::Running,
            "waiting" => Self::Waiting,
            "ready_for_approval" => Self::ReadyForApproval,
            "interrupted" => Self::Interrupted,
            "merged" => Self::Merged,
            "completed" => Self::Completed,
            "failed" => Self::Failed,
            "stopped" => Self::Stopped,
            _ => Self::Queued,
        }
    }

    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Merged | Self::Completed | Self::Failed | Self::Stopped
        )
    }

    pub fn is_active_execution(self) -> bool {
        matches!(self, Self::Starting | Self::Running | Self::Waiting)
    }

    pub fn satisfies_dependency(self) -> bool {
        matches!(self, Self::Merged | Self::Completed)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HandoffOutcome {
    Succeeded,
    Failed,
    Rejected,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct WorkerHandoff {
    pub worker_id: String,
    pub mission_id: String,
    pub lead_assistant_id: String,
    pub engine: String,
    pub outcome: Option<HandoffOutcome>,
    pub summary: String,
    pub files_changed: Vec<String>,
    pub diff_stats: Option<String>,
    pub pitfalls: Vec<String>,
    /// Optional suggestion emitted by an L1 assistant when another assistant
    /// should follow up (e.g. docs sync). Routed to L2 Chief, never L1 -> L1.
    pub suggest_cross_assistant: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerRunRecord {
    pub id: String,
    pub mission_id: String,
    pub lead_assistant_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
    pub template_id: String,
    pub role_name: String,
    pub title: String,
    pub engine: String,
    #[serde(default)]
    pub layer: u32,
    pub status: WorkerRunStatus,
    #[serde(default)]
    pub uses_worktree: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claim_key: Option<String>,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default)]
    pub retry_round: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub superseded_by: Option<String>,
    #[serde(default)]
    pub mandate: WorkerMandate,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff: Option<WorkerHandoff>,
    pub started_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalKind {
    MergeWorktree,
    AcceptReadonly,
    Decision,
    Escalation,
    Recovery,
    ChiefProposal,
}

impl ApprovalKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::MergeWorktree => "merge_worktree",
            Self::AcceptReadonly => "accept_readonly",
            Self::Decision => "decision",
            Self::Escalation => "escalation",
            Self::Recovery => "recovery",
            Self::ChiefProposal => "chief_proposal",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw {
            "merge_worktree" => Self::MergeWorktree,
            "accept_readonly" => Self::AcceptReadonly,
            "decision" => Self::Decision,
            "escalation" => Self::Escalation,
            "recovery" => Self::Recovery,
            "chief_proposal" => Self::ChiefProposal,
            _ => Self::Decision,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalStatus {
    Pending,
    Applying,
    NeedsReview,
    Approved,
    Rejected,
    ConflictReturned,
    Superseded,
}

impl ApprovalStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Applying => "applying",
            Self::NeedsReview => "needs_review",
            Self::Approved => "approved",
            Self::Rejected => "rejected",
            Self::ConflictReturned => "conflict_returned",
            Self::Superseded => "superseded",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw {
            "pending" => Self::Pending,
            "applying" => Self::Applying,
            "needs_review" => Self::NeedsReview,
            "approved" => Self::Approved,
            "rejected" => Self::Rejected,
            "conflict_returned" => Self::ConflictReturned,
            "superseded" => Self::Superseded,
            _ => Self::Pending,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeReview {
    pub source_oid: String,
    pub target_ref: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalItem {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
    pub mission_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_id: Option<String>,
    pub lead_assistant_id: String,
    pub kind: ApprovalKind,
    pub title: String,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff_stats: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    #[serde(default)]
    pub options: Vec<String>,
    pub status: ApprovalStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge_review: Option<MergeReview>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_result: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claim_cleanup: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision_note: Option<String>,
    pub created_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_at: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalDecision {
    Approve,
    Reject,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalResolutionItem {
    pub approval_id: String,
    pub status: ApprovalStatus,
    pub message: String,
    #[serde(default)]
    pub conflicting_files: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rebase_worker_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchApprovalResult {
    pub results: Vec<ApprovalResolutionItem>,
    pub approved_count: usize,
    pub rejected_count: usize,
    pub conflict_count: usize,
    pub failed_count: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProactiveAlertKind {
    CrossAssistantConflict,
    StalledWorker,
    StalledBgJob,
    BatchReadyForApproval,
    InterruptedRecovery,
    CrossDomainSuggestion,
}

impl ProactiveAlertKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::CrossAssistantConflict => "cross_assistant_conflict",
            Self::StalledWorker => "stalled_worker",
            Self::StalledBgJob => "stalled_bg_job",
            Self::BatchReadyForApproval => "batch_ready_for_approval",
            Self::InterruptedRecovery => "interrupted_recovery",
            Self::CrossDomainSuggestion => "cross_domain_suggestion",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw {
            "cross_assistant_conflict" => Self::CrossAssistantConflict,
            "stalled_worker" => Self::StalledWorker,
            "stalled_bg_job" => Self::StalledBgJob,
            "batch_ready_for_approval" => Self::BatchReadyForApproval,
            "interrupted_recovery" => Self::InterruptedRecovery,
            "cross_domain_suggestion" => Self::CrossDomainSuggestion,
            _ => Self::CrossDomainSuggestion,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProactiveAlertStatus {
    Active,
    Snoozed,
    Dismissed,
    Applied,
}

impl ProactiveAlertStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Snoozed => "snoozed",
            Self::Dismissed => "dismissed",
            Self::Applied => "applied",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw {
            "active" => Self::Active,
            "snoozed" => Self::Snoozed,
            "dismissed" => Self::Dismissed,
            "applied" => Self::Applied,
            _ => Self::Active,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProactiveAlert {
    pub id: String,
    pub kind: ProactiveAlertKind,
    pub dedup_key: String,
    pub severity: String,
    pub title: String,
    pub summary: String,
    #[serde(default)]
    pub related_assistant_ids: Vec<String>,
    #[serde(default)]
    pub related_item_ids: Vec<String>,
    /// True whenever applying this alert causes side effects (merge, abort, new squad).
    #[serde(default = "default_true")]
    pub requires_user_approval: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft_action: Option<Value>,
    pub status: ProactiveAlertStatus,
    pub created_at: String,
    pub cooldown_until: String,
}

fn default_true() -> bool {
    true
}

// ---------------------------------------------------------------------------
// 3-Tier Memory, Two-Track Distillation, and Pluggable Vector Search Types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DigestTrack {
    /// Track 1: immediate structured roll-up on archive, approval, handoff, or failure.
    StructuredEvent,
    /// Track 2: 1v1 idle cooldown distillation (preferences, decisions, cross-lead clues).
    SessionCooldown,
}

impl DigestTrack {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::StructuredEvent => "structured_event",
            Self::SessionCooldown => "session_cooldown",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw {
            "session_cooldown" => Self::SessionCooldown,
            _ => Self::StructuredEvent,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DigestCategory {
    MissionOutcome,
    UserPreference,
    Decision,
    CrossLeadClue,
    Conflict,
}

impl DigestCategory {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::MissionOutcome => "mission_outcome",
            Self::UserPreference => "user_preference",
            Self::Decision => "decision",
            Self::CrossLeadClue => "cross_lead_clue",
            Self::Conflict => "conflict",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw {
            "user_preference" => Self::UserPreference,
            "decision" => Self::Decision,
            "cross_lead_clue" => Self::CrossLeadClue,
            "conflict" => Self::Conflict,
            _ => Self::MissionOutcome,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TimelineEntryStatus {
    Active,
    Superseded,
    Archived,
}

impl TimelineEntryStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Superseded => "superseded",
            Self::Archived => "archived",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw {
            "superseded" => Self::Superseded,
            "archived" => Self::Archived,
            _ => Self::Active,
        }
    }
}

/// Living Table #1 (L2 Chief): Global Episodic Timeline.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GlobalTimelineEntry {
    pub id: String,
    pub assistant_id: String,
    pub track: DigestTrack,
    pub category: DigestCategory,
    pub title: String,
    pub summary: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
    pub status: TimelineEntryStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub superseded_by: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// Living Table #2 (L2 Chief): Assistant Capability Profile Card.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct AssistantProfileCard {
    pub assistant_id: String,
    pub display_name: String,
    pub engine: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default)]
    pub persona_summary: String,
    pub specialties: Vec<String>,
    #[serde(default)]
    pub active_focus: Vec<String>,
    pub preferred_worker_engines: Vec<String>,
    pub total_completed: u64,
    pub total_failed: u64,
    pub total_rejected: u64,
    pub recent_pitfalls: Vec<String>,
    pub notes: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_active_at: Option<String>,
    pub updated_at: String,
}

/// Living Table #3 (L2 Chief): Active Cross-Assistant Threads & Conflicts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActiveThreadStatus {
    Active,
    Conflict,
    Blocked,
    Resolved,
}

impl ActiveThreadStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Conflict => "conflict",
            Self::Blocked => "blocked",
            Self::Resolved => "resolved",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw {
            "conflict" => Self::Conflict,
            "blocked" => Self::Blocked,
            "resolved" => Self::Resolved,
            _ => Self::Active,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ActiveThreadEntry {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub assistant_ids: Vec<String>,
    #[serde(default)]
    pub item_ids: Vec<String>,
    pub status: ActiveThreadStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conflict_note: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum VectorProviderKind {
    #[default]
    CloudOpenAi,
    LocalOllama,
    LocalOpenAiCompat,
}

/// User-controlled toggle and model binding for optional semantic vector recall.
/// Markdown + SQLite FTS5 remain the sole source of truth regardless of this switch.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct VectorModelConfig {
    pub enabled: bool,
    pub provider_kind: VectorProviderKind,
    pub endpoint: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dimensions: Option<usize>,
    pub has_api_key: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key_masked: Option<String>,
}

impl Default for VectorModelConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            provider_kind: VectorProviderKind::CloudOpenAi,
            endpoint: String::new(),
            model: String::new(),
            dimensions: None,
            has_api_key: false,
            api_key_masked: None,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct VectorModelConfigWrite {
    pub enabled: bool,
    pub provider_kind: VectorProviderKind,
    pub endpoint: String,
    pub model: String,
    pub dimensions: Option<usize>,
    pub api_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChiefMemoryHit {
    pub entry: GlobalTimelineEntry,
    pub score: f32,
    /// `"keyword"` (FTS5 / LIKE) or `"hybrid"` (FTS5 + Vector RRF) or `"semantic"`.
    pub matched_by: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChiefMemorySearchResponse {
    pub query: String,
    pub hits: Vec<ChiefMemoryHit>,
    pub vector_enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub embedding_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub degraded: Option<String>,
}

// ---------------------------------------------------------------------------
// High-Level Requests & Overview Snapshot
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DispatchMissionRequest {
    /// Set only by the host from the authenticated Chief turn, never tool arguments.
    #[serde(skip)]
    pub chief_delivery: Option<ChiefDeliveryTarget>,
    /// Who initiates the dispatch (`Chief` for L2->L1 delegation, `Assistant` for L1->L0 direct).
    pub caller_tier: Option<AgentTier>,
    pub lead_assistant_id: String,
    pub title: String,
    pub summary: Option<String>,
    pub kind: Option<MissionKind>,
    pub workflow_id: Option<String>,
    pub depends_on_mission_ids: Vec<String>,
    pub artifacts: Vec<MissionArtifact>,
    pub item_id: Option<String>,
    pub workspace_path: Option<String>,
    pub project_workspace_id: Option<String>,
    pub template_ids: Vec<String>,
    pub allowed_paths: Vec<String>,
    pub forbidden_paths: Vec<String>,
    pub done_means: Option<String>,
    #[serde(default)]
    pub model_id: Option<String>,
    /// Optional reasoning intensity override (e.g. `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `auto`).
    #[serde(
        default,
        alias = "reasoning_effort",
        alias = "reasoningPreset",
        alias = "reasoning_preset"
    )]
    pub reasoning_effort: Option<String>,
    /// Optional provider service / speed tier override (e.g. `priority`, `ultra_fast`, `fast`, `flex`, `default`, `auto`).
    #[serde(
        default,
        alias = "service_tier",
        alias = "speedTier",
        alias = "speed_tier"
    )]
    pub service_tier: Option<String>,
    /// Optional fast-mode toggle (enables ACP `fast-mode` and defaults kernel `service_tier` to `priority`).
    #[serde(default, alias = "fast_mode")]
    pub fast_mode: Option<bool>,
    /// Optional Flint kernel harness preset override (e.g. `standard`, `freehand`, `code`, `verify`, `research`, `creator`).
    #[serde(
        default,
        alias = "preset_id",
        alias = "harnessPreset",
        alias = "harness_preset"
    )]
    pub preset_id: Option<String>,
    /// Optional existing historical session ID owned by the target assistant to continue in-place.
    #[serde(default)]
    pub target_session_id: Option<String>,
    /// Optional session selection policy (`auto`, `reuse`, `new`).
    #[serde(default)]
    pub session_policy: Option<SessionReusePolicy>,
    /// Optional orchestrator-enforced verification gate commands.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verify_spec: Option<MissionVerifySpec>,
    /// Optional upstream mission ID that this mission independently reviews.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_of_mission_id: Option<String>,
    /// Optional upstream mission ID to bounce back to when review/gate requests changes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_reject_mission_id: Option<String>,
    /// Per-edge bounce-back limit (default 2, clamped 0..=5).
    #[serde(default)]
    pub send_back_limit: Option<u32>,
    /// Workflow-wide total execution/bounce round cap (default 4, clamped 1..=12).
    #[serde(default)]
    pub max_rounds: Option<u32>,
    /// Optional discard reason (populated when redoing a prior mission).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub discard_reason: Option<String>,
    /// Optional ID of the discarded mission this attempt replaces.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub redone_from_mission_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RecordMissionArtifactRequest {
    pub mission_id: String,
    pub kind: MissionArtifactKind,
    pub title: String,
    pub path: Option<String>,
    pub url: Option<String>,
    pub summary: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DispatchMissionResult {
    pub mission: MissionRecord,
    pub workers: Vec<WorkerRunRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegation: Option<DelegationRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReinforceSquadRequest {
    pub mission_id: String,
    pub template_id: String,
    pub title: Option<String>,
    pub done_means: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResumeWorkerRequest {
    pub worker_id: String,
    /// Optional alternate engine when resuming after a quota or provider outage.
    pub override_engine: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CooldownSignal {
    pub category: DigestCategory,
    pub title: String,
    pub summary: String,
    #[serde(default)]
    pub tags: Vec<String>,
    /// Marks a prior timeline entry as `superseded` when a newer decision overturns it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supersedes_entry_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DistillCooldownRequest {
    pub assistant_id: String,
    pub session_id: String,
    pub watermark_seq: i64,
    #[serde(default)]
    pub signals: Vec<CooldownSignal>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DistillCooldownResult {
    pub skipped_noop: bool,
    pub written_entries: Vec<GlobalTimelineEntry>,
    pub superseded_count: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdateAssistantProfileRequest {
    pub assistant_id: String,
    pub display_name: Option<String>,
    pub engine: Option<String>,
    pub model_id: Option<String>,
    pub specialties: Option<Vec<String>>,
    pub active_focus: Option<Vec<String>>,
    pub preferred_worker_engines: Option<Vec<String>>,
    pub notes: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalPoolStats {
    pub active_write_workers: usize,
    pub max_concurrent_write_workers: usize,
    pub active_readonly_workers: usize,
    pub active_lead_assistants: usize,
    pub interrupted_workers: usize,
    pub pending_approvals: usize,
    pub active_alerts: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowDraftStatus {
    Draft,
    Frozen,
    Launched,
    Discarded,
}

impl WorkflowDraftStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Draft => "draft",
            Self::Frozen => "frozen",
            Self::Launched => "launched",
            Self::Discarded => "discarded",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw {
            "frozen" => Self::Frozen,
            "launched" => Self::Launched,
            "discarded" => Self::Discarded,
            _ => Self::Draft,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct WorkflowDraftStep {
    pub id: String,
    pub title: String,
    pub summary: String,
    pub lead_assistant_id: String,
    pub depends_on_step_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub done_means: Option<String>,
    pub readonly: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "reasoning_effort",
        alias = "reasoningPreset",
        alias = "reasoning_preset"
    )]
    pub reasoning_effort: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "service_tier",
        alias = "speedTier",
        alias = "speed_tier"
    )]
    pub service_tier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", alias = "fast_mode")]
    pub fast_mode: Option<bool>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "preset_id",
        alias = "harnessPreset",
        alias = "harness_preset"
    )]
    pub preset_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_policy: Option<SessionReusePolicy>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allowed_paths: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub forbidden_paths: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verify_spec: Option<MissionVerifySpec>,
    /// Declares this step as an independent reviewer of an upstream step.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_of_step_id: Option<String>,
    /// Back-arrow target step ID when review/gate requests changes (must be an upstream ancestor).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_reject_step_id: Option<String>,
    /// Per-edge bounce-back limit (default 2, clamped 0..=5).
    #[serde(default = "default_send_back_limit")]
    pub send_back_limit: u32,
}

impl Default for WorkflowDraftStep {
    fn default() -> Self {
        Self {
            id: String::new(),
            title: String::new(),
            summary: String::new(),
            lead_assistant_id: String::new(),
            depends_on_step_ids: Vec::new(),
            done_means: None,
            readonly: false,
            workspace_path: None,
            model_id: None,
            reasoning_effort: None,
            service_tier: None,
            fast_mode: None,
            preset_id: None,
            target_session_id: None,
            session_policy: None,
            allowed_paths: Vec::new(),
            forbidden_paths: Vec::new(),
            verify_spec: None,
            review_of_step_id: None,
            on_reject_step_id: None,
            send_back_limit: DEFAULT_SEND_BACK_LIMIT,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowDraftRecord {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub summary: String,
    /// Origin of the draft: `"chief"` (proposed via MCP) or `"user"` (authored on canvas).
    #[serde(default = "default_draft_source")]
    pub source: String,
    pub status: WorkflowDraftStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_workspace_id: Option<String>,
    #[serde(default)]
    pub steps: Vec<WorkflowDraftStep>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launched_workflow_id: Option<String>,
    /// Workflow-wide total execution/bounce round cap (default 4, clamped 1..=12).
    #[serde(default = "default_workflow_max_rounds")]
    pub max_rounds: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frozen_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_hash: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

fn default_draft_source() -> String {
    "user".to_string()
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UpsertWorkflowDraftRequest {
    /// Set only by the host from the authenticated Chief turn, never tool arguments.
    #[serde(skip)]
    pub chief_delivery: Option<ChiefDeliveryTarget>,
    pub id: Option<String>,
    pub title: String,
    pub summary: Option<String>,
    pub source: Option<String>,
    pub workspace_path: Option<String>,
    pub project_workspace_id: Option<String>,
    pub steps: Vec<WorkflowDraftStep>,
    #[serde(default)]
    pub max_rounds: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FreezeWorkflowDraftRequest {
    pub draft_id: String,
    pub freeze: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RedoMissionRequest {
    pub mission_id: String,
    pub discard_reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub override_model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub override_reasoning_effort: Option<String>,
    #[serde(default)]
    pub reset_verify_rounds: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SendBackMissionRequest {
    pub mission_id: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SendBackMissionResult {
    pub bounced_to_mission_id: String,
    pub send_back_count: u32,
    pub workflow_round: u32,
    pub circuit_broken: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchWorkflowDraftRequest {
    pub draft_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchWorkflowDraftResult {
    pub draft: WorkflowDraftRecord,
    pub workflow_id: String,
    pub missions: Vec<MissionRecord>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SuperAgentOverviewRequest {
    /// On-demand, unabridged run records for this mission (including archived).
    pub mission_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverviewTotals {
    /// Unpinned terminal rows per category (0–20). Absent for full mission detail.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recent_terminal_window: Option<usize>,
    pub missions: usize,
    pub workers: usize,
    pub delegations: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SuperAgentOverview {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_totals: Option<OverviewTotals>,
    pub chief_config: ChiefConfig,
    pub templates: Vec<SubagentTemplate>,
    pub pool_stats: GlobalPoolStats,
    pub profiles: Vec<AssistantProfileCard>,
    pub missions: Vec<MissionRecord>,
    pub workers: Vec<WorkerRunRecord>,
    #[serde(default)]
    pub delegations: Vec<DelegationRecord>,
    #[serde(default)]
    pub workflow_drafts: Vec<WorkflowDraftRecord>,
    pub pending_approvals: Vec<ApprovalItem>,
    pub active_alerts: Vec<ProactiveAlert>,
    pub active_threads: Vec<ActiveThreadEntry>,
    pub recent_timeline: Vec<GlobalTimelineEntry>,
    pub vector_config: VectorModelConfig,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DismissAlertsResult {
    pub dismissed_count: usize,
    pub dismissed_alert_ids: Vec<String>,
    pub resolved_conflict_threads: usize,
    pub active_alert_count: usize,
    pub active_alerts: Vec<ProactiveAlert>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelMissionDetailedResult {
    pub cancelled_count: usize,
    pub cancelled_mission_ids: Vec<String>,
    pub cascaded_downstream_mission_ids: Vec<String>,
    pub cancelled_worker_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub cancelled_verify_job_ids: Vec<String>,
}
