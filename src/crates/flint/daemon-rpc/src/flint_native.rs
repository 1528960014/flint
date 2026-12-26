//! Flint Native Stores command pack for `flint-daemon`.
//!
//! Wires the zero-Tauri Flint persistence crates directly into `DaemonRouter`:
//! - **Memory 2.0** (`flint_memory2`): Markdown-canonical memory workbench,
//!   hybrid keyword/vector search, consolidation snapshots, and encrypted cloud
//!   embedding configuration.
//! - **Durable Items** (`flint_items`): SQLite WAL item ledger, mail comments,
//!   links, paging, and close/done/cancel transitions.
//! - **Super-Agent L2 Chief** (`flint_super_agent`): 3-tier orchestration ledger,
//!   chief config, mission/worker/delegation lifecycle, unified approval queue,
//!   proactive patrol, workflow drafts, profile cards, and chief memory search.
//! - **Automations & Cron**: Atomically persisted JSON stores matching the wire
//!   contracts of `flint_automations_api.rs`, `cron_api.rs`, `automationsApi.ts`,
//!   and `CronAPI.ts`, with event matching, delivery deduplication, item-wake
//!   integration, and `DaemonEventBus` notifications.

use crate::config::{atomic_write_json, unwrap_request, FlintStorageRoots};
use crate::worktree_runtime::{
    cleanup_worktree_unlocked, commit_dirty_worktree_changes, commit_oid, git_checked, git_error,
    git_output, inspect_worktree_diff, is_terminal_wire_status, list_conflicting_files,
    lock_repository, now_rfc3339 as worker_now_rfc3339, release_git_claim_file_if_present,
    symbolic_head, verify_isolated_worktree, worker_summary_from_delegation,
    worker_summary_from_super_agent, DaemonWorkerRuntime, DaemonWorktreeManager,
    IsolatedWorktreeHandle, PorcelainWorktreeEntry, WorkerListFilter, WorkerSummaryView,
    WORKER_UPDATED_EVENT,
};
use crate::{DaemonEventBus, DaemonRouter};
use async_trait::async_trait;
use chrono::{DateTime, TimeZone, Utc};
use chrono_tz::Tz;
use cron::Schedule;
use dashmap::DashMap;
use flint_items::{
    AddItemLink, CloseItem, CreateItem, FlintItem, ItemEvent, ItemEventsPage, ItemKey, ItemStatus,
    ItemStore, LinkKind, UpdateItem, ITEM_UPDATED,
};
use flint_memory2::{
    sha256_hex, CloudEmbeddingConfigWrite, CloudEmbeddingTestRequest, MemoryEngine, MemoryEntry,
    MemoryEntryPatch, MemoryListOptions, MemoryRememberRequest, MemoryRoots, MemoryScope,
    MemorySearchRequest, VaultSecretStore,
};
use flint_super_agent::store::ACTIVITY_WRITE_INTERVAL;
use flint_super_agent::{
    capture_git_tree_snapshot, now_rfc3339 as sa_now_rfc3339,
    select_reusable_assistant_session, AgentTier, ApprovalDecision, ApprovalStatus,
    AssistantSessionSummary, CancelMissionDetailedResult, ChiefConfigPatch, ChiefMemoryBridge,
    DelegationBinding, DelegationPhase, DelegationProgress, DelegationRecord, DelegationSettlement,
    DelegationStatus, DispatchMissionRequest, DistillCooldownRequest, FreezeWorkflowDraftRequest,
    GitTreeSnapshot, HandoffOutcome, LaunchWorkflowDraftRequest, ListAssistantSessionsRequest,
    ListAssistantSessionsResponse, MergeExecutor, MergeOutcome, MergeRequest, MergeReview,
    MissionCheckLaunchOutcome, MissionCheckRunner, MissionRecord, MissionStatus,
    MissionVerifyEvidence, ProactiveAlert, ProactiveAlertKind, ProactiveAlertStatus,
    RedoMissionRequest, ReinforceSquadRequest, ResumeWorkerRequest, SendBackMissionRequest,
    SessionReusePolicy, SessionWakeJobProbe, SuperAgentCoordinator, SuperAgentStore,
    UpdateAssistantProfileRequest, UpdateQueuedExecutionRequest, UpsertWorkflowDraftRequest,
    VectorModelConfigWrite, VerifyGateAction, WorkerHandoff, WorkerMandate, WorkerRunRecord,
    WorkerRunStatus, WriteScopeAudit, CHIEF_ALERT_EVENT, DEFAULT_CHIEF_ID,
    SUPER_AGENT_UPDATED_EVENT,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;
use tokio::sync::{Mutex, Notify};
use tokio::task::JoinHandle;
use uuid::Uuid;

pub const MEMORY_UPDATED_EVENT: &str = "memory://updated";
pub const AUTOMATIONS_CHANGED_EVENT: &str = "flint://automations-changed";
pub const CRON_JOBS_CHANGED_EVENT: &str = "cron://jobs-changed";

const AUTOMATIONS_SECRET_MASK: &str = "********";
const AUTOMATIONS_MAX_NAME: usize = 120;
const AUTOMATIONS_MAX_PROMPT: usize = 20_000;
const AUTOMATIONS_MAX_CONDITIONS: usize = 20;
const AUTOMATIONS_SCHEMA_VERSION: u32 = 1;
const AUTOMATIONS_MAX_RUNS_PER_AUTOMATION: usize = 100;
const AUTOMATIONS_MAX_CLAIMS_PER_AUTOMATION: usize = 100;
const CRON_JOBS_SCHEMA_VERSION: u32 = 2;

fn default_true() -> bool {
    true
}

fn default_agent_type() -> String {
    "Standard".to_string()
}

fn default_report_policy() -> String {
    "inherit".to_string()
}

fn default_automations_version() -> u32 {
    AUTOMATIONS_SCHEMA_VERSION
}

fn default_next_run_id() -> i64 {
    1
}

fn default_cron_version() -> u32 {
    CRON_JOBS_SCHEMA_VERSION
}

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

fn parse_rfc3339_ms(value: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(value.trim())
        .ok()
        .map(|parsed| parsed.with_timezone(&Utc).timestamp_millis())
}

#[cfg(test)]
fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut diff = 0u8;
    for (a, b) in left.iter().zip(right) {
        diff |= a ^ b;
    }
    diff == 0
}

fn to_json_value(value: impl Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|err| format!("Failed to serialize response: {err}"))
}

fn parse_request<T: for<'de> Deserialize<'de>>(params: &Value) -> Result<T, String> {
    let req = unwrap_request(params);
    serde_json::from_value(req.clone()).map_err(|err| format!("Invalid request parameters: {err}"))
}

fn sanitize_path_component(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.') {
                ch
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        "session".to_string()
    } else {
        cleaned
    }
}

// ============================================================================
// Memory 2.0 Request/Response DTOs
// ============================================================================

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MemoryUpdateEntryRequest {
    id: String,
    patch: MemoryEntryPatch,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MemoryEntryIdRequest {
    id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MemoryConsolidateRequest {
    scope: MemoryScope,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct MemoryConsolidateResponse {
    changed: bool,
    summary: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct MemoryConsolidationDiffRequest {
    commit_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MemoryRollbackRequest {
    commit_id: String,
}

// ============================================================================
// Durable Items Request/Response DTOs
// ============================================================================

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct ListItemsRequest {
    workspace_path: Option<String>,
    #[serde(default = "default_true")]
    all: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ItemEventsRequest {
    #[serde(default, alias = "id")]
    item_id: Option<String>,
    #[serde(default)]
    number: Option<i64>,
    #[serde(default)]
    after: Option<i64>,
    #[serde(default)]
    before: Option<Value>,
    #[serde(default)]
    newest: bool,
    #[serde(default)]
    limit: Option<u32>,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
enum ItemEventsResponse {
    Forward(ItemEventsPage),
    Earlier(EarlierItemEventsPage),
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct EarlierItemEventsPage {
    events: Vec<ItemEvent>,
    next_cursor: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ItemPatchRequest {
    #[serde(alias = "id")]
    item_id: String,
    #[serde(flatten)]
    patch: UpdateItem,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ItemCommentRequest {
    #[serde(alias = "id")]
    item_id: String,
    #[serde(alias = "text")]
    body: String,
    #[serde(default)]
    images: Vec<flint_items::attachments::CommentImageInput>,
    #[serde(default)]
    author: Option<String>,
    #[serde(default)]
    question_id: Option<String>,
    #[serde(default)]
    request_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ItemLinkRequest {
    #[serde(alias = "id")]
    item_id: String,
    link: AddItemLink,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ItemCloseRequest {
    #[serde(alias = "id")]
    item_id: String,
    #[serde(alias = "status")]
    outcome: ItemStatus,
    #[serde(default, alias = "reason")]
    note: Option<String>,
    #[serde(default)]
    expected_version: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ItemTerminalActionRequest {
    #[serde(default, alias = "id")]
    item_id: Option<String>,
    #[serde(default)]
    number: Option<i64>,
    #[serde(default, alias = "reason")]
    note: Option<String>,
    #[serde(default)]
    expected_version: Option<i64>,
}

fn resolve_item_key_from_parts(
    item_id: Option<&str>,
    number: Option<i64>,
) -> Result<ItemKey, String> {
    if let Some(id) = item_id.map(str::trim).filter(|id| !id.is_empty()) {
        return Ok(ItemKey::Id(id.to_string()));
    }
    if let Some(num) = number {
        return Ok(ItemKey::Number(num));
    }
    Err("Missing 'itemId' or 'number' parameter".to_string())
}

fn extract_item_key(req: &Value) -> Result<ItemKey, String> {
    let item_id = req
        .get("itemId")
        .or_else(|| req.get("id"))
        .and_then(Value::as_str);
    let number = req.get("number").and_then(Value::as_i64);
    resolve_item_key_from_parts(item_id, number)
}

fn parse_before_cursor(raw: Option<&Value>) -> Result<Option<i64>, String> {
    match raw {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(num)) => num
            .as_i64()
            .map(Some)
            .ok_or_else(|| format!("Invalid 'before' cursor: {num}")),
        Some(Value::String(text)) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                Ok(None)
            } else {
                trimmed
                    .parse::<i64>()
                    .map(Some)
                    .map_err(|err| format!("Invalid 'before' cursor '{trimmed}': {err}"))
            }
        }
        Some(other) => Err(format!("Invalid 'before' cursor: {other}")),
    }
}

// ============================================================================
// Super-Agent L2 Chief Request/Response DTOs
// ============================================================================

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResolveApprovalsRequest {
    approval_ids: Vec<String>,
    decision: ApprovalDecision,
    #[serde(default)]
    note: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CancelMissionRequest {
    #[serde(default)]
    mission_id: Option<String>,
    #[serde(default)]
    clear_interrupted: bool,
    #[serde(default)]
    reason: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DismissAlertRequest {
    #[serde(default)]
    alert_id: Option<String>,
    #[serde(default)]
    dismiss_all: bool,
    #[serde(default)]
    kind: Option<ProactiveAlertKind>,
    #[serde(default)]
    snooze_secs: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChiefMemorySearchRequest {
    query: String,
    #[serde(default)]
    include_superseded: bool,
    #[serde(default)]
    limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiscardWorkflowDraftRequest {
    draft_id: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct ListTimelineRequest {
    include_superseded: bool,
    limit: Option<usize>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct ListIncludeTerminalRequest {
    #[serde(default = "default_true")]
    include_terminal: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct ListApprovalsRequest {
    status: Option<ApprovalStatus>,
}

// ============================================================================
// Cron & Automation Wire DTOs (matching CronAPI.ts, cron_api.rs, automationsApi.ts)
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CronJobTargetKind {
    Session,
    Workspace,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CronWorkspaceRef {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub workspace_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_workspace_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution_target: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_connection_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_ssh_host: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CronLaunchSpec {
    #[serde(default = "default_agent_type")]
    pub agent_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
}

impl Default for CronLaunchSpec {
    fn default() -> Self {
        Self {
            agent_type: default_agent_type(),
            model_id: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum CronJobTarget {
    Session {
        #[serde(rename = "sessionId")]
        session_id: String,
        workspace: CronWorkspaceRef,
    },
    Workspace {
        workspace: CronWorkspaceRef,
        #[serde(default)]
        launch: CronLaunchSpec,
    },
}

impl CronJobTarget {
    fn kind(&self) -> CronJobTargetKind {
        match self {
            Self::Session { .. } => CronJobTargetKind::Session,
            Self::Workspace { .. } => CronJobTargetKind::Workspace,
        }
    }

    fn workspace(&self) -> &CronWorkspaceRef {
        match self {
            Self::Session { workspace, .. } | Self::Workspace { workspace, .. } => workspace,
        }
    }

    fn session_id(&self) -> Option<&str> {
        match self {
            Self::Session { session_id, .. } => Some(session_id.as_str()),
            Self::Workspace { .. } => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum CronSchedule {
    At {
        at: String,
    },
    Every {
        #[serde(rename = "everyMs")]
        every_ms: u64,
        #[serde(rename = "anchorMs", skip_serializing_if = "Option::is_none")]
        anchor_ms: Option<i64>,
    },
    Cron {
        expr: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        tz: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CronJobPayload {
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CronJobRunStatus {
    Queued,
    Running,
    Ok,
    Error,
    Cancelled,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CronJobState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_run_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_trigger_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_trigger_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_enqueued_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_started_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_finished_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_status: Option<CronJobRunStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_turn_id: Option<String>,
    #[serde(default)]
    pub consecutive_failures: u32,
    #[serde(default)]
    pub coalesced_run_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CronJob {
    pub id: String,
    pub name: String,
    pub schedule: CronSchedule,
    pub payload: CronJobPayload,
    #[serde(default = "default_report_policy")]
    pub report_policy: String,
    pub enabled: bool,
    pub target: CronJobTarget,
    pub created_at_ms: i64,
    pub config_updated_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(default)]
    pub state: CronJobState,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CronJobsFile {
    #[serde(default = "default_cron_version")]
    version: u32,
    #[serde(default)]
    jobs: Vec<CronJob>,
}

impl Default for CronJobsFile {
    fn default() -> Self {
        Self {
            version: CRON_JOBS_SCHEMA_VERSION,
            jobs: Vec::new(),
        }
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct ListCronJobsRequest {
    workspace_path: Option<String>,
    workspace_id: Option<String>,
    remote_connection_id: Option<String>,
    session_id: Option<String>,
    target_kind: Option<CronJobTargetKind>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateCronJobRequest {
    name: String,
    schedule: CronSchedule,
    payload: CronJobPayload,
    #[serde(default = "default_report_policy")]
    report_policy: String,
    #[serde(default = "default_true")]
    enabled: bool,
    target: CronJobTarget,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct UpdateCronJobChanges {
    name: Option<String>,
    schedule: Option<CronSchedule>,
    payload: Option<CronJobPayload>,
    report_policy: Option<String>,
    enabled: Option<bool>,
    target: Option<CronJobTarget>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateCronJobCommandRequest {
    job_id: String,
    #[serde(flatten)]
    changes: UpdateCronJobChanges,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeleteCronJobRequest {
    job_id: String,
}

// ============================================================================
// Automations Wire DTOs & Persistence
// ============================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GithubEvent {
    #[serde(alias = "pr_event")]
    PullRequest,
    #[serde(alias = "ci_status")]
    CheckSuite,
}

impl GithubEvent {
    fn as_str(self) -> &'static str {
        match self {
            Self::PullRequest => "pull_request",
            Self::CheckSuite => "check_suite",
        }
    }

    fn from_wire(value: &str) -> Option<Self> {
        match value.trim() {
            "pull_request" | "pr_event" => Some(Self::PullRequest),
            "check_suite" | "ci_status" => Some(Self::CheckSuite),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ConditionOp {
    #[serde(rename = "=")]
    Eq,
    #[serde(rename = "!=")]
    NotEq,
    #[serde(rename = "in")]
    In,
    #[serde(rename = "contains")]
    Contains,
    #[serde(rename = "exists")]
    Exists,
    #[serde(rename = "!exists")]
    NotExists,
}

impl ConditionOp {
    fn needs_value(self) -> bool {
        matches!(self, Self::Eq | Self::NotEq | Self::In | Self::Contains)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventCondition {
    pub path: String,
    pub op: ConditionOp,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<Value>,
}

impl EventCondition {
    fn validate(&self) -> Result<(), String> {
        let path = self.path.trim();
        if path.is_empty() || path.split('.').any(|seg| seg.trim().is_empty()) {
            return Err(
                "invalid_condition: condition path must be a dotted path without empty segments"
                    .to_string(),
            );
        }
        if self.op.needs_value() && self.value.is_none() {
            return Err(format!(
                "invalid_condition: condition `{path}` requires a value"
            ));
        }
        if self.op == ConditionOp::In && !self.value.as_ref().is_some_and(Value::is_array) {
            return Err("invalid_condition: condition `in` requires an array value".to_string());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum EventTrigger {
    Webhook {
        path: String,
        #[serde(default)]
        secret: String,
        #[serde(rename = "wakeItemOnFailure", default = "default_true")]
        wake_item_on_failure: bool,
        #[serde(rename = "where", default, skip_serializing_if = "Vec::is_empty")]
        conditions: Vec<EventCondition>,
    },
    Github {
        repository: String,
        events: Vec<GithubEvent>,
        #[serde(rename = "wakeItemOnFailure", default = "default_true")]
        wake_item_on_failure: bool,
        #[serde(rename = "where", default, skip_serializing_if = "Vec::is_empty")]
        conditions: Vec<EventCondition>,
    },
    Wait {
        until: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        #[serde(rename = "wakeItemOnFailure", default = "default_true")]
        wake_item_on_failure: bool,
    },
}

impl EventTrigger {
    fn kind(&self) -> &'static str {
        match self {
            Self::Webhook { .. } => "webhook",
            Self::Github { .. } => "github",
            Self::Wait { .. } => "wait",
        }
    }

    fn wake_item_on_failure(&self) -> bool {
        match self {
            Self::Webhook {
                wake_item_on_failure,
                ..
            }
            | Self::Github {
                wake_item_on_failure,
                ..
            }
            | Self::Wait {
                wake_item_on_failure,
                ..
            } => *wake_item_on_failure,
        }
    }

    fn conditions(&self) -> &[EventCondition] {
        match self {
            Self::Webhook { conditions, .. } | Self::Github { conditions, .. } => conditions,
            Self::Wait { .. } => &[],
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum AutomationTrigger {
    Schedule {
        schedule: CronSchedule,
        #[serde(rename = "wakeItemOnFailure", default = "default_true")]
        wake_item_on_failure: bool,
    },
    Event {
        event: EventTrigger,
    },
}

impl AutomationTrigger {
    fn wake_item_on_failure(&self) -> bool {
        match self {
            Self::Schedule {
                wake_item_on_failure,
                ..
            } => *wake_item_on_failure,
            Self::Event { event } => event.wake_item_on_failure(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationInput {
    pub name: String,
    pub prompt: String,
    pub target: CronJobTarget,
    pub trigger: AutomationTrigger,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationView {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub prompt: String,
    pub target: CronJobTarget,
    pub trigger: AutomationTrigger,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub has_webhook_secret: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationEvent {
    pub kind: String,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_id: Option<String>,
    #[serde(default)]
    pub payload: Value,
}

impl AutomationEvent {
    fn webhook(path: String, delivery_id: Option<String>, payload: Value) -> Self {
        Self {
            kind: "webhook".to_string(),
            source: "webhook".to_string(),
            action: None,
            path: Some(path),
            repository: None,
            delivery_id,
            payload,
        }
    }

    fn github(
        kind: String,
        repository: String,
        action: Option<String>,
        delivery_id: Option<String>,
        payload: Value,
    ) -> Self {
        let kind = GithubEvent::from_wire(&kind)
            .map(|event| event.as_str().to_string())
            .unwrap_or(kind);
        Self {
            kind,
            source: "github".to_string(),
            action,
            path: None,
            repository: Some(repository),
            delivery_id,
            payload,
        }
    }

    fn envelope(&self) -> Self {
        Self {
            payload: Value::Null,
            ..self.clone()
        }
    }

    fn dedupe_key(&self) -> String {
        if let Some(delivery_id) = self
            .delivery_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            return format!("delivery:{delivery_id}");
        }
        let canonical = serde_json::to_string(self).unwrap_or_default();
        format!("payload:{}", sha256_hex(canonical.as_bytes()))
    }

    fn as_value(&self) -> Value {
        let mut map = serde_json::Map::new();
        map.insert("kind".to_string(), Value::String(self.kind.clone()));
        map.insert("source".to_string(), Value::String(self.source.clone()));
        for (key, field) in [
            ("action", self.action.as_ref()),
            ("path", self.path.as_ref()),
            ("repository", self.repository.as_ref()),
            ("delivery_id", self.delivery_id.as_ref()),
        ] {
            if let Some(field) = field {
                map.insert(key.to_string(), Value::String(field.clone()));
            }
        }
        map.insert("body".to_string(), self.payload.clone());
        Value::Object(map)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AutomationRunStatus {
    Succeeded,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRun {
    pub id: i64,
    pub automation_id: String,
    pub dedupe_key: String,
    pub trigger_kind: String,
    pub status: AutomationRunStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event: Option<AutomationEvent>,
    pub started_at_ms: i64,
    pub finished_at_ms: i64,
}

/// On-disk persisted automation record. Plaintext webhook secrets are stripped
/// before persistence; only `webhook_secret_hash` (SHA-256 hex) is saved.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredAutomation {
    id: String,
    name: String,
    enabled: bool,
    prompt: String,
    target: CronJobTarget,
    trigger: AutomationTrigger,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    item_id: Option<String>,
    created_at_ms: i64,
    updated_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    webhook_secret_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    next_run_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_run_at_ms: Option<i64>,
}

impl StoredAutomation {
    fn webhook_path(&self) -> Option<&str> {
        match &self.trigger {
            AutomationTrigger::Event {
                event: EventTrigger::Webhook { path, .. },
            } => Some(path.as_str()),
            _ => None,
        }
    }

    fn view(&self) -> AutomationView {
        let has_webhook_secret = self.webhook_secret_hash.is_some();
        let mut trigger = self.trigger.clone();
        if let AutomationTrigger::Event {
            event: EventTrigger::Webhook { secret, .. },
        } = &mut trigger
        {
            *secret = AUTOMATIONS_SECRET_MASK.to_string();
        }
        AutomationView {
            id: self.id.clone(),
            name: self.name.clone(),
            enabled: self.enabled,
            prompt: self.prompt.clone(),
            target: self.target.clone(),
            trigger,
            item_id: self.item_id.clone(),
            created_at_ms: self.created_at_ms,
            updated_at_ms: self.updated_at_ms,
            has_webhook_secret,
        }
    }

    #[cfg(test)]
    fn verify_webhook_secret(&self, plaintext: &str) -> bool {
        let presented_hash = sha256_hex(plaintext.as_bytes());
        self.webhook_secret_hash
            .as_deref()
            .is_some_and(|stored| constant_time_eq(presented_hash.as_bytes(), stored.as_bytes()))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AutomationsPersistedState {
    #[serde(default = "default_automations_version")]
    version: u32,
    #[serde(default = "default_next_run_id")]
    next_run_id: i64,
    #[serde(default)]
    automations: Vec<StoredAutomation>,
    #[serde(default)]
    runs: Vec<AutomationRun>,
    #[serde(default)]
    claims: HashMap<String, Vec<String>>,
}

impl Default for AutomationsPersistedState {
    fn default() -> Self {
        Self {
            version: AUTOMATIONS_SCHEMA_VERSION,
            next_run_id: 1,
            automations: Vec::new(),
            runs: Vec::new(),
            claims: HashMap::new(),
        }
    }
}

impl AutomationsPersistedState {
    /// Caps `claims` and `runs` per automation so `automations.json` stays bounded.
    fn prune_bounds(&mut self) {
        for entries in self.claims.values_mut() {
            if entries.len() > AUTOMATIONS_MAX_CLAIMS_PER_AUTOMATION {
                let excess = entries.len() - AUTOMATIONS_MAX_CLAIMS_PER_AUTOMATION;
                entries.drain(..excess);
            }
        }
        let mut counts: HashMap<String, usize> = HashMap::new();
        let mut keep = vec![false; self.runs.len()];
        for (idx, run) in self.runs.iter().enumerate().rev() {
            let count = counts.entry(run.automation_id.clone()).or_insert(0);
            if *count < AUTOMATIONS_MAX_RUNS_PER_AUTOMATION {
                *count += 1;
                keep[idx] = true;
            }
        }
        let mut idx = 0usize;
        self.runs.retain(|_| {
            let keep_entry = keep[idx];
            idx += 1;
            keep_entry
        });
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateAutomationRequest {
    id: String,
    #[serde(flatten)]
    input: AutomationInput,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AutomationIdRequest {
    id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetAutomationEnabledRequest {
    id: String,
    enabled: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AutomationRunsRequest {
    id: String,
    #[serde(default)]
    limit: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TestAutomationEventRequest {
    source: String,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    repository: Option<String>,
    #[serde(default)]
    action: Option<String>,
    #[serde(default)]
    delivery_id: Option<String>,
    #[serde(default)]
    payload: Value,
}

// ============================================================================
// Validation & Event Evaluation Helpers (Automations & Cron)
// ============================================================================

fn validate_cron_target(target: &CronJobTarget) -> Result<(), String> {
    match target {
        CronJobTarget::Session { session_id, .. } if session_id.trim().is_empty() => {
            Err("invalid_target: session target requires a session id".to_string())
        }
        CronJobTarget::Workspace { workspace, .. }
            if workspace
                .workspace_id
                .as_deref()
                .unwrap_or_default()
                .trim()
                .is_empty()
                && workspace.workspace_path.trim().is_empty()
                && workspace.remote_connection_id.is_none() =>
        {
            Err("invalid_target: workspace target requires a workspace reference".to_string())
        }
        _ => Ok(()),
    }
}

fn normalize_cron_expr(expr: &str) -> Result<String, String> {
    let fields: Vec<&str> = expr.split_whitespace().collect();
    match fields.len() {
        5 => Ok(format!("0 {}", fields.join(" "))),
        6 | 7 => Ok(fields.join(" ")),
        other => Err(format!(
            "invalid_trigger: cron expression '{expr}' must contain 5, 6, or 7 fields, found {other}"
        )),
    }
}

fn validate_cron_schedule(schedule: &CronSchedule) -> Result<(), String> {
    match schedule {
        CronSchedule::At { at } => {
            if parse_rfc3339_ms(at).is_none() {
                return Err("invalid_trigger: schedule `at` must be an RFC 3339 timestamp".into());
            }
            Ok(())
        }
        CronSchedule::Every { every_ms, .. } => {
            if *every_ms == 0 {
                return Err("invalid_trigger: schedule interval must be greater than zero".into());
            }
            Ok(())
        }
        CronSchedule::Cron { expr, tz } => {
            let trimmed = expr.trim();
            if trimmed.is_empty() {
                return Err("invalid_trigger: cron expression is required".into());
            }
            let normalized = normalize_cron_expr(trimmed)?;
            Schedule::from_str(&normalized).map_err(|err| {
                format!("invalid_trigger: invalid cron expression '{trimmed}': {err}")
            })?;
            if let Some(tz_name) = tz.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Tz::from_str(tz_name).map_err(|err| {
                    format!("invalid_trigger: invalid timezone '{tz_name}': {err}")
                })?;
            }
            Ok(())
        }
    }
}

fn compute_next_run_at_ms(schedule: &CronSchedule, current_ms: i64) -> Option<i64> {
    match schedule {
        CronSchedule::At { at } => parse_rfc3339_ms(at).filter(|&ts| ts > current_ms),
        CronSchedule::Every {
            every_ms,
            anchor_ms,
        } => {
            let interval = i64::try_from(*every_ms).ok()?.max(1);
            let anchor = anchor_ms.unwrap_or(current_ms);
            if anchor > current_ms {
                Some(anchor)
            } else {
                let elapsed = current_ms.saturating_sub(anchor);
                let steps = elapsed / interval + 1;
                Some(anchor.saturating_add(steps.saturating_mul(interval)))
            }
        }
        CronSchedule::Cron { expr, tz } => {
            let normalized = normalize_cron_expr(expr.trim()).ok()?;
            let parsed = Schedule::from_str(&normalized).ok()?;
            if let Some(tz_name) = tz.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                let timezone = Tz::from_str(tz_name).ok()?;
                let after = timezone.timestamp_millis_opt(current_ms).single()?;
                parsed
                    .after(&after)
                    .next()
                    .map(|next| next.with_timezone(&Utc).timestamp_millis())
            } else {
                let after = Utc.timestamp_millis_opt(current_ms).single()?;
                parsed
                    .after(&after)
                    .next()
                    .map(|next| next.timestamp_millis())
            }
        }
    }
}

fn is_webhook_path(value: &str) -> bool {
    let path = value.trim();
    path.starts_with('/') && !path.chars().any(char::is_whitespace)
}

fn is_github_repository(value: &str) -> bool {
    let repo = value.trim();
    let mut parts = repo.split('/');
    matches!(
        (parts.next(), parts.next(), parts.next()),
        (Some(owner), Some(name), None)
            if !owner.is_empty()
                && !name.is_empty()
                && !repo.chars().any(char::is_whitespace)
    )
}

fn validate_conditions(conditions: &[EventCondition]) -> Result<(), String> {
    if conditions.len() > AUTOMATIONS_MAX_CONDITIONS {
        return Err(format!(
            "invalid_trigger: at most {AUTOMATIONS_MAX_CONDITIONS} conditions are supported"
        ));
    }
    conditions.iter().try_for_each(EventCondition::validate)
}

fn validate_automation_input(
    input: &AutomationInput,
    current_ms: i64,
    existing_secret_hash: Option<&str>,
) -> Result<Option<String>, String> {
    if input.name.trim().is_empty() {
        return Err("invalid_automation: automation name is required".to_string());
    }
    if input.name.trim().chars().count() > AUTOMATIONS_MAX_NAME {
        return Err(format!(
            "invalid_automation: automation name must be at most {AUTOMATIONS_MAX_NAME} characters"
        ));
    }
    if input.prompt.trim().is_empty() {
        return Err("invalid_automation: automation prompt is required".to_string());
    }
    if input.prompt.chars().count() > AUTOMATIONS_MAX_PROMPT {
        return Err(format!(
            "invalid_automation: automation prompt must be at most {AUTOMATIONS_MAX_PROMPT} characters"
        ));
    }
    if input
        .item_id
        .as_deref()
        .is_some_and(|item| item.trim().is_empty())
    {
        return Err("invalid_automation: bound item id must not be empty".to_string());
    }
    validate_cron_target(&input.target)?;

    match &input.trigger {
        AutomationTrigger::Schedule { schedule, .. } => {
            validate_cron_schedule(schedule)?;
            Ok(None)
        }
        AutomationTrigger::Event { event } => match event {
            EventTrigger::Webhook {
                path,
                secret,
                conditions,
                ..
            } => {
                if !is_webhook_path(path) {
                    return Err(
                        "invalid_trigger: webhook path must start with `/` and contain no whitespace"
                            .to_string(),
                    );
                }
                validate_conditions(conditions)?;
                let trimmed = secret.trim();
                if trimmed == AUTOMATIONS_SECRET_MASK {
                    if let Some(existing) = existing_secret_hash {
                        return Ok(Some(existing.to_string()));
                    }
                }
                if trimmed.is_empty() {
                    return Err("invalid_trigger: webhook secret is required".to_string());
                }
                Ok(Some(sha256_hex(trimmed.as_bytes())))
            }
            EventTrigger::Github {
                repository,
                events,
                conditions,
                ..
            } => {
                if !is_github_repository(repository) {
                    return Err(
                        "invalid_trigger: GitHub repository must be `owner/name`".to_string()
                    );
                }
                if events.is_empty() {
                    return Err("invalid_trigger: select at least one GitHub event".to_string());
                }
                validate_conditions(conditions)?;
                Ok(None)
            }
            EventTrigger::Wait { until, .. } => {
                let deadline = parse_rfc3339_ms(until).ok_or_else(|| {
                    "invalid_trigger: wait deadline must be an RFC 3339 timestamp".to_string()
                })?;
                if deadline <= current_ms {
                    return Err("invalid_trigger: wait deadline must be in the future".to_string());
                }
                Ok(None)
            }
        },
    }
}

fn sanitize_trigger_for_disk(mut trigger: AutomationTrigger) -> AutomationTrigger {
    if let AutomationTrigger::Event {
        event: EventTrigger::Webhook { secret, .. },
    } = &mut trigger
    {
        secret.clear();
    }
    trigger
}

fn resolve_in<'a>(value: &'a Value, path: &str) -> Option<&'a Value> {
    let mut current = value;
    for segment in path.split('.') {
        current = match current {
            Value::Object(map) => map.get(segment)?,
            Value::Array(items) => items.get(segment.parse::<usize>().ok()?)?,
            _ => return None,
        };
    }
    Some(current)
}

fn resolve_event_path<'a>(root: &'a Value, body: &'a Value, path: &str) -> Option<&'a Value> {
    let path = path.trim();
    if path == "body" {
        return Some(body);
    }
    if let Some(rest) = path.strip_prefix("body.") {
        return resolve_in(body, rest);
    }
    resolve_in(root, path).or_else(|| resolve_in(body, path))
}

fn condition_matches(condition: &EventCondition, event: &AutomationEvent) -> bool {
    let root = event.as_value();
    let actual = resolve_event_path(&root, &event.payload, &condition.path);
    match condition.op {
        ConditionOp::Eq => condition
            .value
            .as_ref()
            .is_some_and(|expected| actual == Some(expected)),
        ConditionOp::NotEq => condition
            .value
            .as_ref()
            .is_none_or(|expected| actual != Some(expected)),
        ConditionOp::In => match (actual, condition.value.as_ref().and_then(Value::as_array)) {
            (Some(actual), Some(values)) => values.contains(actual),
            _ => false,
        },
        ConditionOp::Contains => match (actual, condition.value.as_ref()) {
            (Some(Value::String(haystack)), Some(Value::String(needle))) => {
                haystack.contains(needle)
            }
            (Some(Value::Array(values)), Some(needle)) => values.contains(needle),
            (Some(Value::Object(map)), Some(Value::String(key))) => map.contains_key(key),
            _ => false,
        },
        ConditionOp::Exists => actual.is_some(),
        ConditionOp::NotExists => actual.is_none(),
    }
}

fn event_trigger_matches(trigger: &EventTrigger, event: &AutomationEvent) -> bool {
    let base = match trigger {
        EventTrigger::Webhook { path, .. } => {
            event.source == "webhook" && event.path.as_deref() == Some(path.as_str())
        }
        EventTrigger::Github {
            repository, events, ..
        } => {
            event.source == "github"
                && event
                    .repository
                    .as_deref()
                    .is_some_and(|value| value.eq_ignore_ascii_case(repository))
                && GithubEvent::from_wire(&event.kind).is_some_and(|kind| events.contains(&kind))
        }
        EventTrigger::Wait { .. } => false,
    };
    base && trigger
        .conditions()
        .iter()
        .all(|condition| condition_matches(condition, event))
}

fn describe_event(event: &AutomationEvent) -> String {
    match event.source.as_str() {
        "github" => format!(
            "GitHub {} on {}",
            event.kind,
            event.repository.as_deref().unwrap_or("unknown repository")
        ),
        "webhook" => format!(
            "webhook {}",
            event.path.as_deref().unwrap_or("unknown path")
        ),
        other => format!("{other} event {}", event.kind),
    }
}

fn load_json_or_default<T: Default + for<'de> Deserialize<'de>>(path: &Path, label: &str) -> T {
    match fs::read_to_string(path) {
        Ok(content) => match serde_json::from_str::<T>(&content) {
            Ok(parsed) => parsed,
            Err(err) => {
                eprintln!(
                    "[flint-daemon] failed to parse {label} '{}': {err}; starting empty",
                    path.display()
                );
                T::default()
            }
        },
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => T::default(),
        Err(err) => {
            eprintln!(
                "[flint-daemon] failed to read {label} '{}': {err}; starting empty",
                path.display()
            );
            T::default()
        }
    }
}

fn save_json<T: Serialize>(path: &Path, state: &T, label: &str) -> Result<(), String> {
    let value =
        serde_json::to_value(state).map_err(|err| format!("Failed to serialize {label}: {err}"))?;
    atomic_write_json(path, &value)
}

fn cron_workspace_matches(
    workspace: &CronWorkspaceRef,
    workspace_id: Option<&str>,
    workspace_path: Option<&str>,
    remote_connection_id: Option<&str>,
) -> bool {
    if let Some(filter_id) = workspace_id.map(str::trim).filter(|s| !s.is_empty()) {
        if workspace.workspace_id.as_deref() != Some(filter_id) {
            return false;
        }
    }
    if let Some(filter_path) = workspace_path.map(str::trim).filter(|s| !s.is_empty()) {
        let norm_filter = filter_path.replace('\\', "/").trim_end_matches('/').to_string();
        let norm_actual = workspace
            .workspace_path
            .trim()
            .replace('\\', "/")
            .trim_end_matches('/')
            .to_string();
        #[cfg(target_os = "windows")]
        let matches = norm_actual.eq_ignore_ascii_case(&norm_filter);
        #[cfg(not(target_os = "windows"))]
        let matches = norm_actual == norm_filter;
        if !matches {
            return false;
        }
    }
    if let Some(filter_conn) = remote_connection_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if workspace.remote_connection_id.as_deref() != Some(filter_conn) {
            return false;
        }
    }
    true
}

// ============================================================================
// DaemonGitMergeExecutor (Real Git Merge Queue Executor)
// ============================================================================

type AnyhowError = <flint_items::ItemStatus as std::str::FromStr>::Err;
type AnyhowResult<T> = std::result::Result<T, AnyhowError>;

#[derive(Debug)]
struct GitMergeError(String);

impl std::fmt::Display for GitMergeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for GitMergeError {}

fn anyhow_msg(message: impl Into<String>) -> AnyhowError {
    GitMergeError(message.into()).into()
}

async fn approval_worktree(req: &MergeRequest) -> Result<(String, PorcelainWorktreeEntry), String> {
    verify_isolated_worktree(
        req.project_workspace_path.as_deref(),
        req.worktree_id.as_deref(),
        req.worktree_path.as_deref(),
    )
    .await
}

fn checked_branch<'a>(
    req: &'a MergeRequest,
    worktree: &PorcelainWorktreeEntry,
) -> Result<&'a str, String> {
    match req.branch.as_deref().map(str::trim).filter(|b| !b.is_empty()) {
        Some(branch) if worktree.branch.as_deref() == Some(branch) => Ok(branch),
        _ => Err("The write worker has no valid branch matching its isolated worktree".into()),
    }
}

async fn snapshot_review(
    req: &MergeRequest,
    root: &str,
    worktree: &PorcelainWorktreeEntry,
) -> Result<MergeReview, String> {
    let branch = checked_branch(req, worktree)?;
    let source_ref = format!("refs/heads/{branch}");
    let source_oid = commit_oid(&worktree.path, "HEAD").await?;
    if symbolic_head(&worktree.path).await? != source_ref
        || commit_oid(root, &source_ref).await? != source_oid
    {
        return Err("The worker checkout and branch no longer match".into());
    }
    let target_ref = symbolic_head(root).await?;
    if target_ref == source_ref {
        return Err("The worker branch cannot be its own merge target".into());
    }
    Ok(MergeReview {
        source_oid,
        target_ref,
    })
}

async fn merge_reviewed_oid(
    root: &str,
    merge_head: &Path,
    branch: &str,
    review: &MergeReview,
) -> Result<MergeOutcome, String> {
    let output = git_output(root, &["merge", "--no-edit", "--", &review.source_oid]).await?;
    if output.status.success() {
        if symbolic_head(root).await? != review.target_ref {
            return Err(
                "Git reported success but the target checkout changed; verify the merge manually"
                    .into(),
            );
        }
        return Ok(MergeOutcome::Merged {
            note: format!("Merged branch {branch}"),
            git_result: Some(commit_oid(root, &review.target_ref).await?),
        });
    }
    let conflicting_files = list_conflicting_files(root).await?;
    if !conflicting_files.is_empty() && merge_head.try_exists().map_err(|e| e.to_string())? {
        let head = tokio::fs::read_to_string(merge_head)
            .await
            .map_err(|e| format!("Cannot verify merge ownership: {e}"))?;
        if head.trim() != review.source_oid || symbolic_head(root).await? != review.target_ref {
            return Err(
                "Merge failed; MERGE_HEAD does not match the attempted branch. No abort was run"
                    .into(),
            );
        }
        git_checked(root, &["merge", "--abort"])
            .await
            .map_err(|e| {
                format!("Merge of {branch} conflicted and git merge --abort failed: {e}")
            })?;
        return Ok(MergeOutcome::Conflict {
            conflicting_files,
            message: format!(
                "Git merge conflict while merging {branch}; aborted cleanly and returned to lead assistant for rebase"
            ),
        });
    }
    Err(git_error("merge", &output))
}

async fn merge_worktree(req: &MergeRequest) -> Result<MergeOutcome, String> {
    let (root, worktree) = approval_worktree(req).await?;
    let _guard = lock_repository(&root).await?;
    let branch = checked_branch(req, &worktree)?;
    let merge_head_raw = git_checked(
        &root,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "MERGE_HEAD",
        ],
    )
    .await?;
    let merge_head = Path::new(merge_head_raw.trim());
    if merge_head.try_exists().map_err(|e| e.to_string())?
        || !list_conflicting_files(&root).await?.is_empty()
    {
        return Err(
            "The project already has a merge or unresolved conflicts; finish it before approving this branch"
                .into(),
        );
    }
    if !git_checked(&root, &["status", "--porcelain", "--untracked-files=no"])
        .await?
        .is_empty()
    {
        return Err(
            "The project has staged or unstaged changes; clean the target checkout before approving"
                .into(),
        );
    }
    let Some(review) = req.review.as_ref() else {
        return Ok(MergeOutcome::NeedsReview {
            message: "No recorded Git review snapshot".into(),
        });
    };
    match snapshot_review(req, &root, &worktree).await {
        Ok(current)
            if current.source_oid == review.source_oid
                && current.target_ref == review.target_ref => {}
        _ => {
            return Ok(MergeOutcome::NeedsReview {
                message:
                    "The worker HEAD, branch, or target ref no longer matches the reviewed snapshot"
                        .into(),
            });
        }
    }
    // N05: Verify the worker checkout has ZERO uncommitted/untracked changes before
    // merging the reviewed OID and later removing the worktree directory.
    let wt_dirty = git_checked(&worktree.path, &["status", "--porcelain=v1", "-z", "-uall"]).await?;
    if !wt_dirty.is_empty() {
        return Ok(MergeOutcome::NeedsReview {
            message:
                "The worker worktree has uncommitted changes that differ from the reviewed commit; commit or discard them before approving merge"
                    .into(),
        });
    }
    let result = merge_reviewed_oid(&root, merge_head, branch, review).await;
    Ok(result.unwrap_or_else(|message| MergeOutcome::NeedsReview { message }))
}

struct DaemonGitMergeExecutor {
    base_dir: Option<PathBuf>,
}

#[async_trait]
impl MergeExecutor for DaemonGitMergeExecutor {
    async fn execute_merge(&self, req: &MergeRequest) -> MergeOutcome {
        match merge_worktree(req).await {
            Ok(outcome) => outcome,
            Err(message) => MergeOutcome::Failed { message },
        }
    }

    async fn capture_review(&self, req: &MergeRequest) -> AnyhowResult<MergeReview> {
        let (root, worktree) = approval_worktree(req).await.map_err(anyhow_msg)?;
        let _guard = lock_repository(&root).await.map_err(anyhow_msg)?;
        snapshot_review(req, &root, &worktree)
            .await
            .map_err(anyhow_msg)
    }

    async fn release_merged_claim(&self, req: &MergeRequest) -> AnyhowResult<()> {
        let (root, worktree) = approval_worktree(req).await.map_err(anyhow_msg)?;
        let _guard = lock_repository(&root).await.map_err(anyhow_msg)?;
        let key = req
            .claim_key
            .as_deref()
            .map(str::trim)
            .filter(|k| !k.is_empty())
            .ok_or_else(|| anyhow_msg("Missing worktree claim key"))?;
        release_git_claim_file_if_present(&root, req.worktree_id.as_deref(), &worktree.path, key)
            .await
            .map_err(anyhow_msg)?;
        let branch = checked_branch(req, &worktree).ok();
        cleanup_worktree_unlocked(
            &root,
            &worktree.path,
            branch,
            self.base_dir.as_deref(),
            req.worktree_id.as_deref(),
        )
        .await
        .map_err(anyhow_msg)?;
        Ok(())
    }

    async fn discard_worktree(&self, req: &MergeRequest) -> AnyhowResult<()> {
        let (root, worktree) = approval_worktree(req).await.map_err(anyhow_msg)?;
        let _guard = lock_repository(&root).await.map_err(anyhow_msg)?;
        let branch = checked_branch(req, &worktree).map_err(anyhow_msg)?;
        cleanup_worktree_unlocked(
            &root,
            &worktree.path,
            Some(branch),
            self.base_dir.as_deref(),
            req.worktree_id.as_deref(),
        )
        .await
        .map_err(anyhow_msg)?;
        Ok(())
    }
}

// ============================================================================
// Runtime Attachment & Super-Agent Worker/Delegation Dispatch Hooks
// ============================================================================

#[derive(Clone)]
struct NativeRuntimeHandles {
    delivery_router: std::sync::Weak<crate::DaemonRouter>,
    kernel: Arc<crate::kernel::DaemonKernelManager>,
    workspaces: Arc<crate::workspace::WorkspaceStore>,
    sessions: Arc<crate::sessions::SessionStore>,
    acp_bridge: Arc<crate::acp_bridge::DaemonAcpBridge>,
    events: DaemonEventBus,
}

#[derive(Clone)]
struct SuperAgentRuntimeCtx {
    base_dir: PathBuf,
    super_agent_store: SuperAgentStore,
    super_agent_chief_root: PathBuf,
    super_agent_credential_dir: PathBuf,
    worktrees: DaemonWorktreeManager,
    worker_runtime: Arc<DaemonWorkerRuntime>,
    runtime: Arc<StdMutex<Option<NativeRuntimeHandles>>>,
    tracked_worker_sessions: Arc<DashMap<String, String>>,
    tracked_delegation_sessions: Arc<DashMap<String, String>>,
    /// Generation-scoped delegation ownership `(session_id, verify_attempt_id)` keyed
    /// by `delegation_id` so stale post-send-back cleanup never removes or cancels a
    /// newer attempt reusing the same session (N21).
    tracked_delegation_attempts: Arc<DashMap<String, (String, Option<String>)>>,
    /// Pre-run Git tree snapshots keyed by `delegation_id` so post-run write-scope
    /// audits only inspect changes made by that delegation and never blame pre-existing
    /// dirty files. Cleared once the delegation leaves active/waiting states.
    delegation_baselines: Arc<DashMap<String, GitTreeSnapshot>>,
    /// Active `(workspace_path, mandate)` cache keyed by `delegation_id`, used by
    /// post-run write-scope audits and verify-gate auto-repair continuations.
    delegation_mandates: Arc<DashMap<String, (Option<String>, WorkerMandate)>>,
}

fn mandate_requires_write_scope_audit(mandate: &WorkerMandate) -> bool {
    mandate.readonly || !mandate.allowed_paths.is_empty() || !mandate.forbidden_paths.is_empty()
}

fn is_git_workspace_dir(path: &Path) -> bool {
    if !path.is_dir() {
        return false;
    }
    flint_host_paths::create_command("git")
        .args(["rev-parse", "--is-inside-work-tree"])
        .current_dir(path)
        .output()
        .is_ok_and(|out| {
            out.status.success() && String::from_utf8_lossy(&out.stdout).trim() == "true"
        })
}

fn capture_delegation_write_scope_baseline(
    ctx: &SuperAgentRuntimeCtx,
    coord: &SuperAgentCoordinator,
    delegation: &DelegationRecord,
    workspace_path: Option<&str>,
    mandate: &WorkerMandate,
) {
    ctx.delegation_mandates.insert(
        delegation.delegation_id.clone(),
        (workspace_path.map(ToString::to_string), mandate.clone()),
    );
    if !mandate_requires_write_scope_audit(mandate) {
        return;
    }
    // P1-05: Invalidate any previously captured baseline (in memory AND SQLite)
    // before attempting recapture so capture/persist failures never leave a stale baseline.
    ctx.delegation_baselines.remove(&delegation.delegation_id);
    if let Err(err) = coord
        .store()
        .clear_mission_baseline_snapshot(&delegation.mission_id)
    {
        log::warn!(
            "Super-Agent failed to clear stale baseline snapshot for mission {}: {err:#}",
            delegation.mission_id
        );
    }
    let Some(ws) = workspace_path.map(str::trim).filter(|p| !p.is_empty()) else {
        return;
    };
    let ws_path = Path::new(ws);
    if !is_git_workspace_dir(ws_path) {
        return;
    }
    match capture_git_tree_snapshot(ws_path) {
        Ok(snapshot) => {
            match coord
                .store()
                .set_mission_baseline_snapshot(&delegation.mission_id, &snapshot)
            {
                Ok(()) => {
                    ctx.delegation_baselines
                        .insert(delegation.delegation_id.clone(), snapshot);
                }
                Err(err) => {
                    log::warn!(
                        "Super-Agent failed to persist write-scope baseline for delegation {} in {}: {err:#}",
                        delegation.delegation_id,
                        ws_path.display()
                    );
                }
            }
        }
        Err(err) => {
            log::warn!(
                "Super-Agent failed to capture write-scope baseline for delegation {} in {}: {err:#}",
                delegation.delegation_id,
                ws_path.display()
            );
        }
    }
}

fn format_write_scope_block_message(audit: &WriteScopeAudit) -> String {
    let items: Vec<String> = audit
        .violations
        .iter()
        .map(|v| match v.rule.as_deref() {
            Some(rule) if !rule.is_empty() => format!("- {} ({:?}, rule: {rule})", v.path, v.kind),
            _ => format!("- {} ({:?})", v.path, v.kind),
        })
        .collect();
    format!(
        "Write-scope audit blocked completion ({} violation(s)):\n{}",
        audit.violations.len(),
        items.join("\n")
    )
}

fn clear_delegation_runtime_caches(ctx: &SuperAgentRuntimeCtx, delegation_id: &str) {
    ctx.delegation_baselines.remove(delegation_id);
    ctx.delegation_mandates.remove(delegation_id);
}

fn emit_write_scope_alert(
    coord: &SuperAgentCoordinator,
    mission_id: &str,
    assistant_id: &str,
    summary: &str,
) -> Option<ProactiveAlert> {
    let cooldown = coord
        .store()
        .get_chief_config()
        .map(|c| c.patrol_cooldown_secs)
        .unwrap_or(300);
    let now_dt = Utc::now();
    let alert = ProactiveAlert {
        id: format!("alt_{}", Uuid::new_v4().simple()),
        kind: ProactiveAlertKind::CrossAssistantConflict,
        dedup_key: format!("write_scope_violation:{mission_id}"),
        severity: "error".to_string(),
        title: format!("Write-scope violation blocked for mission {mission_id}"),
        summary: summary.to_string(),
        related_assistant_ids: vec![assistant_id.to_string()],
        related_item_ids: Vec::new(),
        requires_user_approval: true,
        draft_action: Some(json!({
            "action": "inspect_write_scope_violation",
            "missionId": mission_id,
        })),
        status: ProactiveAlertStatus::Active,
        created_at: now_dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        cooldown_until: (now_dt + chrono::Duration::seconds(cooldown))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
    };
    coord.store().upsert_proactive_alert(&alert).ok().flatten()
}

/// Host-side `MissionCheckRunner` wired to daemon `bg_jobs` so long verification
/// commands (e.g. remote `gpu05` builds/tests) run asynchronously without blocking
/// the RPC or event loop.
struct DaemonMissionCheckRunner {
    ctx: SuperAgentRuntimeCtx,
}

impl MissionCheckRunner for DaemonMissionCheckRunner {
    fn run_check(
        &self,
        mission: &MissionRecord,
        delegation_id: &str,
        command: &str,
        round: u32,
        run_via_bg_job: bool,
    ) -> anyhow::Result<MissionCheckLaunchOutcome> {
        self.run_check_with_context(
            mission,
            delegation_id,
            command,
            round,
            run_via_bg_job,
            mission.verify_attempt_id.as_deref(),
            mission.active_verify_cmd_index.unwrap_or(0),
            mission.active_verify_job_id.as_deref(),
        )
    }

    fn run_check_with_context(
        &self,
        mission: &MissionRecord,
        delegation_id: &str,
        command: &str,
        round: u32,
        run_via_bg_job: bool,
        attempt_id_arg: Option<&str>,
        cmd_index: usize,
        reserved_job_id: Option<&str>,
    ) -> anyhow::Result<MissionCheckLaunchOutcome> {
        // P0-02: Load the authoritative persisted mission record from SQLite instead
        // of trusting the caller-supplied `mission` clone for cwd, allowlist, or attempt.
        let persisted_mission = self
            .ctx
            .super_agent_store
            .get_mission(&mission.id)
            .map_err(|err| {
                anyhow::anyhow!(
                    "Verify gate authorization denied: failed to load mission {}: {err:#}",
                    mission.id
                )
            })?
            .ok_or_else(|| {
                anyhow::anyhow!(
                    "Verify gate authorization denied: mission {} not found in ledger",
                    mission.id
                )
            })?;
        let is_manual_blocked = self
            .ctx
            .super_agent_store
            .is_mission_manual_blocked(&persisted_mission.id)
            .map_err(|err| {
                anyhow::anyhow!(
                    "Verify gate authorization denied: failed to check manual_blocked for {}: {err:#}",
                    persisted_mission.id
                )
            })?;
        if matches!(
            persisted_mission.status,
            MissionStatus::Cancelled | MissionStatus::Failed
        ) || is_manual_blocked
        {
            return Err(anyhow::anyhow!(
                "Verify gate authorization denied: mission {} is {} (manual_blocked={is_manual_blocked})",
                persisted_mission.id,
                persisted_mission.status.as_str()
            ));
        }
        let allowed_commands: Vec<String> = persisted_mission
            .verify_spec
            .clone()
            .and_then(|s| s.normalized())
            .map(|s| s.check_commands)
            .ok_or_else(|| {
                anyhow::anyhow!(
                    "Verify gate authorization denied: mission {} has no persisted verifySpec.checkCommands allowlist",
                    persisted_mission.id
                )
            })?;

        let cwd_str = mission
            .workspace_path
            .as_deref()
            .or(persisted_mission.workspace_path.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                anyhow::anyhow!(
                    "Mission {} has no workspacePath configured for verify gate command",
                    mission.id
                )
            })?;
        let cwd = PathBuf::from(cwd_str);
        if !cwd.is_dir() {
            return Err(anyhow::anyhow!(
                "Verify gate workspacePath does not exist: {}",
                cwd.display()
            ));
        }

        // P0-02: Resolve subject mandate, active attempt token, and an INDEPENDENT
        // trusted authorized root (never copied from the requested `cwd`).
        // Default execution authorization is strictly fail-closed (`false`); ONLY an
        // explicit `VerifyExecAuthDecision::Allow` from the live permission broker
        // authorizes running the command.
        let rt_opt = self.ctx.get_runtime();
        let (mut is_readonly, expected_attempt_id, authorized_root, subject_session_id) =
            match self.ctx.super_agent_store.delegation_mandate(&persisted_mission.id) {
                Ok(Some(mandate)) => {
                    let dlg = self
                        .ctx
                        .super_agent_store
                        .get_delegation(delegation_id)
                        .map_err(|err| {
                            anyhow::anyhow!(
                                "Verify gate authorization denied: failed to load delegation {delegation_id}: {err:#}"
                            )
                        })?
                        .ok_or_else(|| {
                            anyhow::anyhow!(
                                "Verify gate authorization denied: delegation {delegation_id} not found for mission {}",
                                persisted_mission.id
                            )
                        })?;
                    if dlg.mission_id != persisted_mission.id {
                        return Err(anyhow::anyhow!(
                            "Verify gate authorization denied: delegation {delegation_id} belongs to mission {}, not {}",
                            dlg.mission_id,
                            persisted_mission.id
                        ));
                    }
                    if !matches!(
                        dlg.status,
                        DelegationStatus::Starting
                            | DelegationStatus::Running
                            | DelegationStatus::Waiting
                    ) {
                        return Err(anyhow::anyhow!(
                            "Verify gate authorization denied: delegation {delegation_id} is not active ({})",
                            dlg.status.as_str()
                        ));
                    }
                    let expected_attempt = persisted_mission
                        .verify_attempt_id
                        .clone()
                        .filter(|s| !s.trim().is_empty())
                        .ok_or_else(|| {
                            anyhow::anyhow!(
                                "Verify gate authorization denied: mission {} has no active verify_attempt_id",
                                persisted_mission.id
                            )
                        })?;
                    let auth_root = resolve_independent_verify_root(
                        rt_opt.as_ref().map(|r| &r.workspaces),
                        dlg.project_workspace_id.as_deref(),
                        dlg.target_workspace_id.as_deref(),
                        persisted_mission.workspace_path.as_deref(),
                        &persisted_mission.lead_assistant_id,
                    )?;
                    (
                        mandate.readonly,
                        Some(expected_attempt),
                        auth_root,
                        dlg.session_id.clone(),
                    )
                }
                Ok(None) => match self.ctx.super_agent_store.get_worker(delegation_id) {
                    Ok(Some(worker)) => {
                        if worker.mission_id != persisted_mission.id {
                            return Err(anyhow::anyhow!(
                                "Verify gate authorization denied: worker {delegation_id} belongs to mission {}, not {}",
                                worker.mission_id,
                                persisted_mission.id
                            ));
                        }
                        if worker.superseded_by.is_some()
                            || matches!(
                                worker.status,
                                flint_super_agent::WorkerRunStatus::Merged
                                    | flint_super_agent::WorkerRunStatus::Completed
                                    | flint_super_agent::WorkerRunStatus::Failed
                                    | flint_super_agent::WorkerRunStatus::Stopped
                            )
                        {
                            return Err(anyhow::anyhow!(
                                "Verify gate authorization denied: worker {delegation_id} is no longer active"
                            ));
                        }
                        let auth_root = if worker.uses_worktree {
                            PathBuf::from(
                                worker
                                    .worktree_path
                                    .as_deref()
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                    .ok_or_else(|| {
                                        anyhow::anyhow!(
                                            "Verify gate authorization denied: worktree worker {delegation_id} has no persisted worktree_path"
                                        )
                                    })?,
                            )
                        } else {
                            resolve_independent_verify_root(
                                rt_opt.as_ref().map(|r| &r.workspaces),
                                None,
                                None,
                                persisted_mission.workspace_path.as_deref(),
                                &persisted_mission.lead_assistant_id,
                            )?
                        };
                        let tracked_session = self
                            .ctx
                            .tracked_worker_sessions
                            .get(&worker.id)
                            .map(|entry| entry.value().clone());
                        (
                            worker.mandate.readonly,
                            Some(format!("worker:{}", worker.id)),
                            auth_root,
                            tracked_session,
                        )
                    }
                    Ok(None) => {
                        return Err(anyhow::anyhow!(
                            "Verify gate authorization denied: no mandate found for mission {} / subject {}",
                            persisted_mission.id,
                            delegation_id
                        ));
                    }
                    Err(err) => {
                        return Err(anyhow::anyhow!(
                            "Verify gate authorization denied: failed to load worker mandate for {delegation_id}: {err:#}"
                        ));
                    }
                },
                Err(err) => {
                    return Err(anyhow::anyhow!(
                        "Verify gate authorization denied: failed to load delegation mandate for mission {}: {err:#}",
                        persisted_mission.id
                    ));
                }
            };

        // P0-02: Strict fail-closed ExecShell authorization via live permission broker.
        // Persisted `verifySpec.checkCommands` is ONLY an allowlist of intended commands;
        // it NEVER constitutes execution authorization.
        let (Some(rt), Some(sid)) = (
            rt_opt.as_ref(),
            subject_session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
        ) else {
            return Err(anyhow::anyhow!(
                "Verify gate authorization denied: missing runtime or session permission policy for ExecShell on mission {} / subject {}",
                persisted_mission.id,
                delegation_id
            ));
        };
        let broker = rt.kernel.permission_broker();
        if broker.session_mode(sid) == Some(crate::kernel::DaemonPermissionMode::ReadOnly) {
            is_readonly = true;
        }
        let final_exec_authorized = match broker.evaluate_exec_shell_for_verify(sid, command, cwd_str)
        {
            crate::kernel::VerifyExecAuthDecision::Allow => true,
            crate::kernel::VerifyExecAuthDecision::Ask(reason) => {
                return Err(anyhow::anyhow!(
                    "Verify gate authorization denied (approval required / Ask): {reason}"
                ));
            }
            crate::kernel::VerifyExecAuthDecision::Deny(reason) => {
                return Err(anyhow::anyhow!(
                    "Verify gate authorization denied (policy Deny): {reason}"
                ));
            }
        };

        let attempt_id = attempt_id_arg.map(str::to_owned);
        let auth = crate::mcp_orchestration::VerifyCommandAuthContext {
            caller_subject: delegation_id,
            mission_id: &persisted_mission.id,
            attempt_id: attempt_id.as_deref(),
            expected_attempt_id: expected_attempt_id.as_deref(),
            readonly: is_readonly,
            exec_authorized: final_exec_authorized,
            authorized_root: &authorized_root,
            allowed_commands: &allowed_commands,
        };

        if run_via_bg_job {
            let Some(adapter) = crate::mcp_orchestration::live_bg_job_adapter() else {
                // P1-11: Do not silently fall back to blocking sync execution when bg mode was requested.
                return Err(anyhow::anyhow!(
                    "Background job adapter unavailable for verify gate command `{command}`"
                ));
            };
            let mission_id = mission.id.clone();
            let mission_title = mission.title.clone();
            let dlg_id = delegation_id.to_string();
            let cmd_owned = command.to_string();
            let cb_ctx = self.ctx.clone();
            let cb_mission_id = mission_id.clone();
            let cb_dlg_id = dlg_id.clone();
            let cb_cmd = cmd_owned.clone();
            let cb_attempt_id = attempt_id.clone();
            let cb_cmd_index = Some(cmd_index);
            let cb_workspace = Some(cwd_str.to_string());
            let session_id = self
                .ctx
                .super_agent_store
                .get_delegation(&dlg_id)
                .ok()
                .flatten()
                .and_then(|d| d.session_id)
                .unwrap_or_default();
            let title = format!("Verify gate (r{round}): {mission_title}");
            let job_id = crate::mcp_orchestration::launch_verify_gate_bg_job(
                adapter,
                session_id,
                cwd_str.to_string(),
                cwd.clone(),
                title,
                cmd_owned.clone(),
                &auth,
                reserved_job_id.map(str::to_owned),
                Arc::new(move |finished_job_id, exit_code, output_tail, cancelled| {
                    let evidence = MissionVerifyEvidence {
                        command: cb_cmd.clone(),
                        command_index: cb_cmd_index,
                        attempt_id: cb_attempt_id.clone(),
                        exit_code,
                        job_id: Some(finished_job_id.clone()),
                        output_tail: (!output_tail.trim().is_empty()).then_some(output_tail),
                        passed: !cancelled && exit_code == Some(0),
                        round,
                        verified_at: sa_now_rfc3339(),
                    };
                    let coord = cb_ctx.build_coordinator();
                    let action = match coord.record_mission_verify_result_owned(
                        &cb_mission_id,
                        &cb_dlg_id,
                        cb_attempt_id.as_deref(),
                        Some(finished_job_id.as_str()),
                        cb_cmd_index,
                        cancelled,
                        evidence,
                        cb_workspace.as_deref(),
                    ) {
                        Ok(act) => act,
                        Err(err) => {
                            // N03: Subsequent command launch failures commit Failed before
                            // returning Err; re-read persisted state and publish real terminal status.
                            log::warn!(
                                "Super-Agent verify gate callback errored for mission {cb_mission_id}: {err:#}"
                            );
                            if let (Some(rt), Ok(Some(dlg))) = (
                                cb_ctx.get_runtime(),
                                coord.store().get_delegation(&cb_dlg_id),
                            ) {
                                if !matches!(dlg.status, DelegationStatus::Waiting) {
                                    clear_delegation_runtime_caches(&cb_ctx, &cb_dlg_id);
                                    let wire =
                                        crate::worktree_runtime::delegation_status_to_wire(
                                            dlg.status,
                                        );
                                    if let Some(view) = cb_ctx.worker_runtime.set_status(
                                        &cb_dlg_id,
                                        wire,
                                        Some(err.to_string()),
                                    ) {
                                        emit_worker_updated(&rt.events, &view);
                                    }
                                    rt.events.emit(
                                        SUPER_AGENT_UPDATED_EVENT,
                                        json!({
                                            "delegationId": cb_dlg_id,
                                            "missionId": cb_mission_id,
                                            "status": dlg.status.as_str(),
                                            "verifyJobId": finished_job_id,
                                            "error": err.to_string(),
                                        }),
                                    );
                                    if matches!(
                                        dlg.status,
                                        DelegationStatus::Completed | DelegationStatus::Failed
                                    ) {
                                        crate::chief_delivery::schedule_chief_delivery(
                                            coord.store().clone(),
                                            rt.delivery_router.clone(),
                                            Arc::clone(&rt.sessions),
                                            rt.events.clone(),
                                            cb_dlg_id.clone(),
                                            cb_mission_id.clone(),
                                        );
                                    }
                                }
                            }
                            return;
                        }
                    };
                    if matches!(action, VerifyGateAction::StaleIgnored | VerifyGateAction::NotConfigured) {
                        return;
                    }
                    let Some(rt) = cb_ctx.get_runtime() else {
                        return;
                    };
                    match action {
                        VerifyGateAction::Passed => {
                            let actual_status = coord
                                .store()
                                .get_delegation(&cb_dlg_id)
                                .ok()
                                .flatten()
                                .map(|d| d.status)
                                .unwrap_or(DelegationStatus::Completed);
                            if !matches!(actual_status, DelegationStatus::Waiting) {
                                clear_delegation_runtime_caches(&cb_ctx, &cb_dlg_id);
                            }
                            let wire = crate::worktree_runtime::delegation_status_to_wire(
                                actual_status,
                            );
                            if let Some(view) =
                                cb_ctx.worker_runtime.set_status(&cb_dlg_id, wire, None)
                            {
                                emit_worker_updated(&rt.events, &view);
                            }
                            rt.events.emit(
                                SUPER_AGENT_UPDATED_EVENT,
                                json!({
                                    "delegationId": cb_dlg_id,
                                    "missionId": cb_mission_id,
                                    "status": actual_status.as_str(),
                                    "verifyJobId": finished_job_id,
                                }),
                            );
                            if matches!(
                                actual_status,
                                DelegationStatus::Completed | DelegationStatus::Failed
                            ) {
                                crate::chief_delivery::schedule_chief_delivery(
                                    coord.store().clone(),
                                    rt.delivery_router.clone(),
                                    Arc::clone(&rt.sessions),
                                    rt.events.clone(),
                                    cb_dlg_id.clone(),
                                    cb_mission_id.clone(),
                                );
                            }
                        }
                        VerifyGateAction::DeferredToBgJob {
                            job_id: next_job_id,
                            command: next_cmd,
                            round: next_round,
                        } => {
                            rt.events.emit(
                                SUPER_AGENT_UPDATED_EVENT,
                                json!({
                                    "delegationId": cb_dlg_id,
                                    "missionId": cb_mission_id,
                                    "status": "waiting",
                                    "verifyJobId": next_job_id,
                                    "verifyCommand": next_cmd,
                                    "verifyRound": next_round,
                                }),
                            );
                        }
                        VerifyGateAction::RepairRequested {
                            round: repair_round,
                            max_rounds,
                            ..
                        } => {
                            rt.events.emit(
                                SUPER_AGENT_UPDATED_EVENT,
                                json!({
                                    "delegationId": cb_dlg_id,
                                    "missionId": cb_mission_id,
                                    "status": "running",
                                    "verifyRepairRound": repair_round,
                                    "verifyMaxRounds": max_rounds,
                                }),
                            );
                        }
                        VerifyGateAction::CircuitBroken {
                            round: fail_round,
                            max_rounds,
                            alert_id,
                        } => {
                            clear_delegation_runtime_caches(&cb_ctx, &cb_dlg_id);
                            let msg = format!(
                                "VerifyGate circuit breaker tripped after {fail_round}/{max_rounds} repair round(s)"
                            );
                            if let Some(view) = cb_ctx.worker_runtime.set_status(
                                &cb_dlg_id,
                                "failed",
                                Some(msg.clone()),
                            ) {
                                emit_worker_updated(&rt.events, &view);
                            }
                            if let Some(aid) = alert_id.as_deref() {
                                if let Ok(alerts) = coord.store().list_alerts(None) {
                                    if let Some(alert) = alerts.into_iter().find(|a| a.id == aid)
                                    {
                                        if let Ok(payload) = to_json_value(&vec![alert]) {
                                            rt.events.emit(CHIEF_ALERT_EVENT, payload);
                                        }
                                    }
                                }
                            }
                            rt.events.emit(
                                SUPER_AGENT_UPDATED_EVENT,
                                json!({
                                    "delegationId": cb_dlg_id,
                                    "missionId": cb_mission_id,
                                    "status": "failed",
                                    "verifyCircuitBroken": true,
                                }),
                            );
                            crate::chief_delivery::schedule_chief_delivery(
                                coord.store().clone(),
                                rt.delivery_router.clone(),
                                Arc::clone(&rt.sessions),
                                rt.events.clone(),
                                cb_dlg_id.clone(),
                                cb_mission_id.clone(),
                            );
                        }
                        VerifyGateAction::Cancelled => {
                            clear_delegation_runtime_caches(&cb_ctx, &cb_dlg_id);
                            if let Some(view) = cb_ctx.worker_runtime.set_status(
                                &cb_dlg_id,
                                "interrupted",
                                Some("Verify gate job cancelled".to_string()),
                            ) {
                                emit_worker_updated(&rt.events, &view);
                            }
                            rt.events.emit(
                                SUPER_AGENT_UPDATED_EVENT,
                                json!({
                                    "delegationId": cb_dlg_id,
                                    "missionId": cb_mission_id,
                                    "status": "interrupted",
                                    "verifyJobId": finished_job_id,
                                    "verifyCancelled": true,
                                }),
                            );
                        }
                        VerifyGateAction::NotConfigured | VerifyGateAction::StaleIgnored => {}
                    }
                }),
            )
            .map_err(|msg| anyhow::anyhow!(msg))?;
            return Ok(MissionCheckLaunchOutcome::DeferredToBgJob {
                job_id,
                command: cmd_owned,
            });
        }

        let (exit_code, output_tail) =
            crate::mcp_orchestration::run_verify_command_sync(&cwd, command, &auth)
                .map_err(|msg| anyhow::anyhow!(msg))?;
        Ok(MissionCheckLaunchOutcome::Completed(
            MissionVerifyEvidence {
                command: command.to_string(),
                command_index: Some(cmd_index),
                attempt_id,
                exit_code,
                job_id: None,
                output_tail: (!output_tail.trim().is_empty()).then_some(output_tail),
                passed: exit_code == Some(0),
                round,
                verified_at: sa_now_rfc3339(),
            },
        ))
    }
}

fn spawn_daemon_delegation_repair(
    ctx: SuperAgentRuntimeCtx,
    delegation: DelegationRecord,
    repair_prompt: String,
) {
    let Some(rt) = ctx.get_runtime() else {
        return;
    };
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let Some(session_id) = delegation
        .session_id
        .clone()
        .filter(|s| !s.trim().is_empty())
    else {
        log::warn!(
            "Super-Agent verify-gate repair cannot continue delegation {}: missing bound sessionId",
            delegation.delegation_id
        );
        return;
    };
    let cached = ctx
        .delegation_mandates
        .get(&delegation.delegation_id)
        .map(|entry| entry.value().clone());
    let (workspace_path, mandate) = match cached {
        Some(pair) => pair,
        None => {
            let mission_ws = ctx
                .super_agent_store
                .get_mission(&delegation.mission_id)
                .ok()
                .flatten()
                .and_then(|m| m.workspace_path);
            let fallback_mandate = WorkerMandate {
                goal: delegation.title.clone(),
                summary: delegation.summary.clone(),
                model_id: None,
                reasoning_effort: delegation.execution.reasoning_effort.clone(),
                service_tier: delegation.execution.service_tier.clone(),
                fast_mode: delegation.execution.fast_mode,
                preset_id: delegation.execution.preset_id.clone(),
                target_session_id: Some(session_id.clone()),
                session_policy: Some(SessionReusePolicy::Reuse),
                ..Default::default()
            };
            (mission_ws, fallback_mandate)
        }
    };
    let my_attempt_id = ctx
        .super_agent_store
        .get_mission(&delegation.mission_id)
        .ok()
        .flatten()
        .and_then(|m| m.verify_attempt_id);
    ctx.tracked_delegation_attempts.insert(
        delegation.delegation_id.clone(),
        (session_id.clone(), my_attempt_id.clone()),
    );
    ctx.tracked_delegation_sessions
        .insert(delegation.delegation_id.clone(), session_id.clone());
    handle.spawn(async move {
        let coord = ctx.build_coordinator();
        if is_delegation_cancelled_or_terminal(
            &coord,
            &delegation.delegation_id,
            &delegation.mission_id,
        ) {
            remove_delegation_tracking_if_attempt_matches(
                &ctx,
                &delegation.delegation_id,
                &session_id,
                &my_attempt_id,
            );
            return;
        }
        let _ = coord.transition_delegation(
            &delegation.delegation_id,
            DelegationStatus::Running,
            None,
        );
        if let Some(view) =
            ctx.worker_runtime
                .set_status(&delegation.delegation_id, "working", None)
        {
            emit_worker_updated(&rt.events, &view);
        }
        rt.events.emit(
            SUPER_AGENT_UPDATED_EVENT,
            json!({
                "delegationId": delegation.delegation_id,
                "missionId": delegation.mission_id,
                "sessionId": session_id,
                "status": "running",
                "verifyRepair": true,
            }),
        );

        let assistant_ws =
            resolve_assistant_workspace_info(&rt.workspaces, &delegation.target_assistant_id)
                .await;
        let target_dir = workspace_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or_else(|| assistant_ws.as_ref().map(|ws| ws.root_path.clone()));
        let ws_id = assistant_ws.as_ref().map(|ws| ws.id.as_str());
        let owner = assistant_ws
            .as_ref()
            .map(|ws| ws.root_path.as_str())
            .or(target_dir.as_deref());
        let reused_meta = rt
            .sessions
            .load_session_metadata(
                crate::sessions::SessionScope {
                    workspace_id: ws_id.map(str::to_owned),
                    workspace_path: owner.map(str::to_owned),
                    ..Default::default()
                },
                &session_id,
            )
            .await
            .ok()
            .flatten();
        let acp_client_id = resolve_delegation_acp_client_id(
            &session_id,
            reused_meta.as_ref(),
            assistant_ws.as_ref(),
            delegation.engine.as_deref(),
        );
        let turn_id = format!("dlg_rep_{}", &Uuid::new_v4().simple().to_string()[..12]);
        let mut activity = TurnActivity::new(
            &coord,
            &rt.events,
            ActivityRun::Delegation(&delegation),
            &session_id,
            &turn_id,
            acp_client_id.is_some(),
        );

        let turn_res: Result<String, String> = if let Some(client_id) = acp_client_id {
            let turn = rt.acp_bridge.run_delegated_acp_turn(
                crate::acp_bridge::DelegatedAcpTurnRequest {
                    client_id,
                    session_id: session_id.clone(),
                    turn_id: turn_id.clone(),
                    prompt: repair_prompt.clone(),
                    original_prompt: Some(mandate.goal.clone()),
                    assistant_workspace: assistant_ws.clone(),
                    workspace_id: assistant_ws.as_ref().map(|ws| ws.id.clone()),
                    workspace_path: target_dir.clone(),
                    model_id: mandate.model_id.clone(),
                    profile_dir: assistant_ws
                        .as_ref()
                        .and_then(|ws| ws.harness_profile_dir.clone()),
                    reasoning_preset: mandate.effective_reasoning_effort(),
                    fast_mode: mandate.effective_fast_mode(),
                    session_name: Some(delegation.title.clone()),
                    timeout_seconds: None,
                    permission_ceiling: Some(if mandate.readonly {
                        openbitfun_acp::client::AcpClientPermissionMode::ReadOnly
                    } else {
                        openbitfun_acp::client::AcpClientPermissionMode::AllowOnce
                    }),
                    is_worker_session: false,
                },
                &rt.workspaces,
                &rt.events,
            );
            activity.wait_for_acp(turn).await
        } else {
            let mut rx = rt.events.subscribe();
            let execution = resolve_native_selection(reused_meta.as_ref(), &mandate);
            async {
                let legacy_dir = rt
                    .sessions
                    .resolve_storage_directory(ws_id, owner, Some(&session_id))
                    .await?;
                let open_req = crate::kernel::OpenKernelSessionRequest {
                    session_id: session_id.clone(),
                    workspace_path: target_dir.clone(),
                    workspace_id: ws_id.map(str::to_owned),
                    permission_policy: Some(
                        if mandate.readonly {
                            "read_only"
                        } else {
                            "full_access"
                        }
                        .into(),
                    ),
                    assistant_id: Some(delegation.target_assistant_id.clone()),
                    is_assistant_workspace: Some(
                        workspace_path.is_none() && assistant_ws.is_some(),
                    ),
                    inject_chief_context: Some(false),
                    legacy_session_dir: Some(legacy_dir.to_string_lossy().into_owned()),
                    ..execution.open_fields()
                };
                let _ = rt
                    .kernel
                    .open_delegated_session(
                        open_req,
                        rt.events.clone(),
                        assistant_ws.as_ref().map(|ws| Path::new(&ws.root_path)),
                    )
                    .await?;
                rt.kernel.prepare_turn_context(
                    &session_id,
                    crate::kernel::TurnStartMetadata {
                        user_input: repair_prompt.clone(),
                        original_user_input: Some(mandate.goal.clone()),
                        user_message_metadata: None,
                        workspace_path: target_dir.clone(),
                        workspace_id: assistant_ws.as_ref().map(|ws| ws.id.clone()),
                        remote_connection_id: None,
                    },
                );
                rt.kernel.submit_turn_with_id(
                    &session_id,
                    Some(turn_id.clone()),
                    repair_prompt,
                    Vec::new(),
                )?;
                activity
                    .wait_for_kernel(
                        &rt.kernel,
                        &mut rx,
                        Some((&ctx.worker_runtime, &delegation.delegation_id)),
                    )
                    .await
            }
            .await
        };
        activity.flush().await;
        remove_delegation_tracking_if_attempt_matches(
            &ctx,
            &delegation.delegation_id,
            &session_id,
            &my_attempt_id,
        );

        if is_delegation_cancelled_or_terminal(
            &coord,
            &delegation.delegation_id,
            &delegation.mission_id,
        ) {
            return;
        }
        let (final_status, report) = match turn_res {
            Ok(output)
                if flint_super_agent::detect_terminal_provider_error(&output).is_some() =>
            {
                (DelegationStatus::Failed, output)
            }
            Ok(output) => (
                DelegationStatus::Completed,
                if output.trim().is_empty() {
                    format!("Completed repair turn: {}", delegation.title)
                } else {
                    output
                },
            ),
            Err(err) if err == "cancelled" => (
                DelegationStatus::Cancelled,
                "Delegation cancelled".to_string(),
            ),
            Err(err) => (DelegationStatus::Failed, err),
        };
        settle_delegation(&ctx, &rt, &coord, &delegation, final_status, &report);
    });
}

/// Stops any active worker/delegation runtimes, background wake jobs, and cached
/// baseline snapshots bound to `mission_id` (used before `redo_mission` or
/// `send_back_mission` re-runs a mission).
pub(crate) async fn cleanup_mission_runtime(
    store: &FlintNativeStore,
    mission_id: &str,
    reason: &str,
) {
    let runtime_handles = store.get_runtime();
    let sa_store = store.super_agent_store.clone();
    let mid = mission_id.to_string();
    let (workers, delegations) = tokio::task::spawn_blocking(move || {
        let workers = sa_store.list_workers_for_mission(&mid).unwrap_or_default();
        let delegations = sa_store
            .list_delegations()
            .unwrap_or_default()
            .into_iter()
            .filter(|d| d.mission_id == mid)
            .collect::<Vec<_>>();
        (workers, delegations)
    })
    .await
    .unwrap_or_default();

    for w in workers {
        store.worker_runtime.mark_stop_requested(&w.id);
        if let Some((_, session_id)) = store.tracked_worker_sessions.remove(&w.id) {
            if let Some(ref rt) = runtime_handles {
                let _ = rt.kernel.cancel_turn(&session_id);
                rt.kernel.close_session(&session_id);
                let _ = rt.acp_bridge.cancel_session(&session_id).await;
            }
        }
        let _ = store.worker_runtime.set_status(&w.id, "stopped", Some(reason.to_string()));
    }

    for d in delegations {
        store.delegation_baselines.remove(&d.delegation_id);
        store.delegation_mandates.remove(&d.delegation_id);
        store.tracked_delegation_attempts.remove(&d.delegation_id);
        let tracked_sid = store
            .tracked_delegation_sessions
            .remove(&d.delegation_id)
            .map(|(_, sid)| sid)
            .or(d.session_id);
        if let Some(session_id) = tracked_sid {
            if !session_id.trim().is_empty() {
                DaemonSessionWakeJobProbe.cancel_session_jobs(&session_id);
                if let Some(ref rt) = runtime_handles {
                    let _ = rt.kernel.cancel_turn(&session_id);
                    rt.kernel.close_session(&session_id);
                    let _ = rt.acp_bridge.cancel_session(&session_id).await;
                }
            }
        }
    }
}

fn remove_delegation_tracking_if_attempt_matches(
    ctx: &SuperAgentRuntimeCtx,
    delegation_id: &str,
    session_id: &str,
    expected_attempt_id: &Option<String>,
) -> bool {
    let removed = ctx
        .tracked_delegation_attempts
        .remove_if(delegation_id, |_, v| {
            v.0 == session_id && &v.1 == expected_attempt_id
        })
        .is_some();
    if removed {
        ctx.tracked_delegation_sessions
            .remove_if(delegation_id, |_, sid| sid == session_id);
    }
    removed
}

/// Stops ONLY the runtimes and background jobs (including non-wake verify-gate
/// jobs) owned by the atomically claimed/superseded attempt targets (P1-10 + P1-12 + N12 + N21).
/// Never tears down a session that is currently owned by another active attempt.
pub(crate) async fn cleanup_attempt_targets_from_ctx(
    ctx: &SuperAgentRuntimeCtx,
    target: &flint_super_agent::AttemptCleanupTarget,
    reason: &str,
) {
    let runtime_handles = ctx.get_runtime();

    if !target.verify_job_ids.is_empty() {
        if let Some(adapter) = crate::mcp_orchestration::live_bg_job_adapter() {
            for job_id in &target.verify_job_ids {
                let _ = adapter.cancel_bg_job_by_id(job_id).await;
            }
        }
    }

    for wid in &target.worker_ids {
        ctx.worker_runtime.mark_stop_requested(wid);
        if let Some((_, session_id)) = ctx.tracked_worker_sessions.remove(wid) {
            let shared_with_other = ctx
                .tracked_worker_sessions
                .iter()
                .any(|e| e.value() == &session_id)
                || ctx
                    .tracked_delegation_sessions
                    .iter()
                    .any(|e| e.value() == &session_id);
            if !shared_with_other {
                if let Some(ref rt) = runtime_handles {
                    let _ = rt.kernel.cancel_turn(&session_id);
                    rt.kernel.close_session(&session_id);
                    let _ = rt.acp_bridge.cancel_session(&session_id).await;
                }
            }
        }
        let _ = ctx
            .worker_runtime
            .set_status(wid, "stopped", Some(reason.to_string()));
    }

    let gen_targets: Vec<flint_super_agent::DelegationCleanupTarget> =
        if !target.delegation_generations.is_empty() {
            target.delegation_generations.clone()
        } else {
            target
                .delegation_sessions
                .iter()
                .map(|(dlg_id, sid, tid)| flint_super_agent::DelegationCleanupTarget {
                    delegation_id: dlg_id.clone(),
                    session_id: sid.clone(),
                    old_turn_id: tid.clone(),
                    old_attempt_id: None,
                })
                .collect()
        };

    for entry in &gen_targets {
        let dlg_id = &entry.delegation_id;
        let session_id = &entry.session_id;
        let target_turn_id = &entry.old_turn_id;
        // N21: Never delete or cancel a reused session that has already been
        // pre-registered by a newer attempt (whose `verify_attempt_id` rotated).
        if let Some(tracked) = ctx.tracked_delegation_attempts.get(dlg_id) {
            if tracked.value().0 != *session_id || tracked.value().1 != entry.old_attempt_id {
                continue;
            }
        }
        let current_dlg = ctx.super_agent_store.get_delegation(dlg_id).ok().flatten();
        if let Some(ref cur) = current_dlg {
            // If a newer attempt was already claimed in SQLite (active status) before
            // its in-memory pre-registration finished, leave it untouched (N21).
            if cur.status.is_active() {
                let turn_mismatch = target_turn_id
                    .as_deref()
                    .is_some_and(|old_tid| cur.turn_id.as_deref() != Some(old_tid));
                if turn_mismatch || !ctx.tracked_delegation_attempts.contains_key(dlg_id) {
                    continue;
                }
            }
        }
        let removed_tracked = remove_delegation_tracking_if_attempt_matches(
            ctx,
            dlg_id,
            session_id,
            &entry.old_attempt_id,
        );
        // Only clear baselines/mandates when no newer attempt holds this delegation.
        if !ctx.tracked_delegation_attempts.contains_key(dlg_id) {
            ctx.delegation_baselines.remove(dlg_id);
            ctx.delegation_mandates.remove(dlg_id);
        }
        let owned_by_newer_attempt = ctx
            .tracked_delegation_attempts
            .get(dlg_id)
            .is_some_and(|e| e.value().1 != entry.old_attempt_id);
        let still_owned_by_other = owned_by_newer_attempt
            || ctx
                .tracked_delegation_sessions
                .iter()
                .any(|e| e.key() != dlg_id && e.value() == session_id)
            || ctx
                .tracked_worker_sessions
                .iter()
                .any(|e| e.value() == session_id);
        if !still_owned_by_other && removed_tracked && !session_id.trim().is_empty() {
            DaemonSessionWakeJobProbe.cancel_session_jobs(session_id);
            if let Some(ref rt) = runtime_handles {
                let _ = rt.kernel.cancel_turn(session_id);
                rt.kernel.close_session(session_id);
                let _ = rt.acp_bridge.cancel_session(session_id).await;
            }
        }
    }
}

pub(crate) async fn cleanup_attempt_targets(
    store: &FlintNativeStore,
    target: &flint_super_agent::AttemptCleanupTarget,
    reason: &str,
) {
    let ctx = store.runtime_ctx();
    cleanup_attempt_targets_from_ctx(&ctx, target, reason).await;
}

/// Daemon-side probe for session-bound `wake_on_complete` background jobs.
/// Backed by the MCP orchestration adapter registered by the first `job_start`;
/// inert (empty) while no background jobs exist in the process.
struct DaemonSessionWakeJobProbe;

impl SessionWakeJobProbe for DaemonSessionWakeJobProbe {
    fn active_wake_jobs(&self, session_id: &str) -> Vec<String> {
        let Some(adapter) = crate::mcp_orchestration::live_bg_job_adapter() else {
            return Vec::new();
        };
        let session_id = session_id.to_string();
        crate::mcp_orchestration::block_on_daemon(async move {
            adapter.active_wake_job_ids(&session_id).await
        })
        .unwrap_or_default()
    }

    fn cancel_session_jobs(&self, session_id: &str) {
        let Some(adapter) = crate::mcp_orchestration::live_bg_job_adapter() else {
            return;
        };
        let session_id = session_id.to_string();
        let session_for_log = session_id.clone();
        if let Ok(cancelled) = crate::mcp_orchestration::block_on_daemon(async move {
            adapter.cancel_session_wake_jobs(&session_id).await
        }) {
            if !cancelled.is_empty() {
                log::info!(
                    "Super-Agent cancelled {} background wake job(s) bound to session {session_for_log}: {cancelled:?}",
                    cancelled.len()
                );
            }
        }
    }
}

/// Re-runs deferred settlements for every delegation still parked in `Waiting`
/// — or resumed `running` by this session's wake turn — and bound to
/// `session_id`. Called by the background-job monitor once a wake job finished
/// and its wakeup turn closed; probe-gated, so it re-defers when another wake
/// job appeared during the wakeup turn. The optional observation carries what
/// the monitor saw while the wake turn ran, so the final report is the last
/// round's real output instead of the first turn's stale waiting text.
fn settle_deferred_delegations_for_session(
    ctx: &SuperAgentRuntimeCtx,
    session_id: &str,
    wake: Option<&crate::mcp_orchestration::WakeTurnObservation>,
) {
    // A cancellation-notice turn that closed without the session rerunning a
    // wake job (`job_start` clears the marker) or explicitly failing its work
    // must fail parked delegations instead of settling them as Completed.
    if let Some(cancelled_job_id) =
        crate::mcp_orchestration::take_unrecovered_cancelled_wake(session_id)
    {
        log::info!(
            "Super-Agent cancellation notice for wake job {cancelled_job_id} closed without a \
             rerun in session {session_id}; failing parked delegations instead of settling them"
        );
        fail_waiting_delegations_after_cancelled_wake(ctx, session_id, &cancelled_job_id);
        return;
    }
    let resumed: HashSet<String> = crate::mcp_orchestration::take_wake_resumed(session_id)
        .into_iter()
        .collect();
    let parked: Vec<DelegationRecord> = match ctx.super_agent_store.list_delegations() {
        Ok(rows) => rows
            .into_iter()
            .filter(|delegation| delegation.session_id.as_deref() == Some(session_id))
            .filter(|delegation| {
                delegation.status == DelegationStatus::Waiting
                    || (delegation.status == DelegationStatus::Running
                        && resumed.contains(&delegation.delegation_id))
            })
            .collect(),
        Err(error) => {
            log::warn!(
                "Super-Agent wake settlement could not list delegations for session {session_id}: {error:#}"
            );
            return;
        }
    };
    if parked.is_empty() {
        return;
    }
    // Probe-gated: while the session still waits on another wake job (its
    // wakeup turn queued or already running), the delegations re-defer instead
    // of releasing downstream work.
    let active_wake = DaemonSessionWakeJobProbe.active_wake_jobs(session_id);
    let observation_report = wake
        .and_then(|wake| wake.final_report.clone())
        .filter(|report| !report.trim().is_empty());
    for delegation in parked {
        let acp_round_offset = u64::from(
            delegation
                .engine
                .as_deref()
                .is_some_and(|engine| engine.trim().to_ascii_lowercase().starts_with("acp:")),
        );
        if !active_wake.is_empty() {
            // Still parked: refresh the waiting report with the freshest
            // output so the next wake round never starts from stale text.
            let base = observation_report.clone().or_else(|| {
                delegation
                    .last_report
                    .as_deref()
                    .map(flint_super_agent::strip_deferred_waiting_suffix)
                    .filter(|report| !report.trim().is_empty())
            });
            let report = flint_super_agent::deferred_waiting_report(base.as_deref(), &active_wake);
            if let Ok(true) = ctx
                .super_agent_store
                .defer_delegation_to_waiting(&delegation.delegation_id, &report)
            {
                log::debug!(
                    "Super-Agent re-deferred delegation {} in session {session_id}; wake job(s) {active_wake:?} still pending",
                    delegation.delegation_id
                );
            }
            continue;
        }
        // N01: Strictly distinguish wake waiting from verify-gate waiting using persisted
        // waiting metadata; never touch a delegation waiting on a verify gate.
        let waiting_binding = ctx
            .super_agent_store
            .get_delegation_waiting_binding(&delegation.delegation_id)
            .ok()
            .flatten();
        let is_verify_waiting = waiting_binding
            .as_ref()
            .and_then(|b| b.kind.as_deref())
            == Some("verify")
            || delegation
                .last_report
                .as_deref()
                .is_some_and(|r| r.contains("[flint: verify gate pending"))
            || ctx
                .super_agent_store
                .get_mission(&delegation.mission_id)
                .ok()
                .flatten()
                .is_some_and(|m| m.active_verify_job_id.is_some());
        if is_verify_waiting {
            continue;
        }
        // N01: Only an explicit terminal `turn_succeeded` from a delivered wakeup turn
        // may request Completed. Failed delivery, timeout, cancellation, or missing
        // terminal proof fail closed instead of releasing downstream work.
        let (final_status, report): (DelegationStatus, Option<String>) = match wake {
            Some(obs) if obs.turn_failed => (
                DelegationStatus::Failed,
                Some(observation_report.clone().unwrap_or_else(|| {
                    format!(
                        "Wake turn failed in session {session_id} for background job(s) {:?}",
                        obs.job_id
                    )
                })),
            ),
            Some(obs) if obs.turn_cancelled => (
                DelegationStatus::Failed,
                Some(format!(
                    "Wake turn was cancelled in session {session_id}; downstream remains blocked"
                )),
            ),
            Some(obs) if !obs.wake_dispatched => (
                DelegationStatus::Failed,
                Some(observation_report.clone().unwrap_or_else(|| {
                    format!(
                        "Wake turn could not be delivered in session {session_id}; downstream remains blocked"
                    )
                })),
            ),
            Some(obs) if obs.timed_out => (
                DelegationStatus::Failed,
                Some(format!(
                    "Wake turn timed out without terminal completion in session {session_id}; downstream remains blocked"
                )),
            ),
            Some(obs) if obs.turn_succeeded => {
                let turn_verified = match obs.expected_turn_id.as_deref() {
                    Some(exp) => obs.turn_id.as_deref() == Some(exp),
                    None => true,
                };
                if turn_verified {
                    (
                        DelegationStatus::Completed,
                        observation_report.clone().or_else(|| {
                            delegation
                                .last_report
                                .as_deref()
                                .map(flint_super_agent::strip_deferred_waiting_suffix)
                                .filter(|report| !report.trim().is_empty())
                        }),
                    )
                } else {
                    (
                        DelegationStatus::Failed,
                        Some(format!(
                            "Wake turn completion in session {session_id} did not match expected turnId {:?} (observed {:?}); downstream remains blocked",
                            obs.expected_turn_id, obs.turn_id
                        )),
                    )
                }
            }
            _ => (
                DelegationStatus::Failed,
                Some(format!(
                    "Wake settlement lacked verified terminal turn completion in session {session_id}; downstream remains blocked"
                )),
            ),
        };
        if resumed.contains(&delegation.delegation_id) {
            record_wake_round_progress(ctx, &delegation, wake, acp_round_offset);
        }
        let coord = ctx.build_coordinator();
        let report_text = report.unwrap_or_else(|| "Completed delegation".to_string());
        if let Some(rt) = ctx.get_runtime() {
            // Re-enter the unified gated settlement entry point so write-scope
            // auditing, verify gates, and review verdict atomic send-back always run.
            let settled = settle_delegation(
                ctx,
                &rt,
                &coord,
                &delegation,
                final_status,
                &report_text,
            );
            log::info!(
                "Super-Agent wake settlement re-entered gated path for delegation {} (requested={}, settled={settled})",
                delegation.delegation_id,
                final_status.as_str()
            );
        } else {
            let resolved_ws = ctx
                .delegation_mandates
                .get(&delegation.delegation_id)
                .and_then(|e| e.value().0.clone());
            if let Err(error) = coord.settle_delegation_turn_with_workspace(
                &delegation.delegation_id,
                final_status,
                Some(&report_text),
                resolved_ws.as_deref(),
            ) {
                log::warn!(
                    "Super-Agent deferred settlement for delegation {} failed: {error:#}",
                    delegation.delegation_id
                );
            }
        }
    }
}

/// Publishes the wake round's final progress (`round_index`/`phase`/
/// `last_tool_name`, carrying the `wake_count` incremented at resume) for a
/// resumed delegation right before its final settlement transition.
fn record_wake_round_progress(
    ctx: &SuperAgentRuntimeCtx,
    delegation: &DelegationRecord,
    wake: Option<&crate::mcp_orchestration::WakeTurnObservation>,
    acp_round_offset: u64,
) {
    let Ok(current) = ctx.super_agent_store.get_delegation(&delegation.delegation_id) else {
        return;
    };
    let Some(current) = current else {
        return;
    };
    let mut progress = current.progress.clone().unwrap_or_default();
    if let Some(wake) = wake {
        if let Some(raw_index) = wake.max_model_round_index {
            progress.round_index = Some(raw_index.saturating_add(acp_round_offset));
        }
        if wake.phase.is_some() {
            progress.phase = wake.phase;
        }
        if let Some(tool) = &wake.last_tool_name {
            progress.last_tool_name = Some(tool.clone());
        }
    }
    let turn_id = current.turn_id.clone().unwrap_or_default();
    let session_id = current.session_id.clone().unwrap_or_default();
    if let Err(error) = ctx
        .super_agent_store
        .record_delegation_activity(&current.delegation_id, &session_id, &turn_id, &progress)
    {
        log::warn!(
            "Super-Agent wake settlement could not stamp final progress for delegation {}: {error:#}",
            current.delegation_id
        );
    }
}

/// A wake turn was dispatched into `session_id`: resume every delegation the
/// session parked in `waiting` — status back to `running`, `wake_count`
/// incremented, `updated_at` refreshed — so the continuation round no longer
/// freezes delegation state at the first turn. Only delegations actually
/// transitioned are marked wake-resumed; the settlement/failure entries may
/// only move those (or still-`waiting` rows) again.
fn resume_delegations_for_wake(ctx: &SuperAgentRuntimeCtx, session_id: &str, job_id: &str) {
    let rows: Vec<DelegationRecord> = match ctx.super_agent_store.list_delegations() {
        Ok(rows) => rows
            .into_iter()
            .filter(|delegation| {
                delegation.status == DelegationStatus::Waiting
                    && delegation.session_id.as_deref() == Some(session_id)
            })
            .collect(),
        Err(error) => {
            log::warn!(
                "Super-Agent wake resume could not list delegations for session {session_id}: {error:#}"
            );
            return;
        }
    };
    for delegation in rows {
        // N01: Only resume delegations explicitly parked in `waiting_kind = 'wake'`
        // for this session and job_id; never touch verify-gate waiting delegations.
        if !matches!(
            ctx.super_agent_store
                .resume_wake_delegation_cas(&delegation.delegation_id, session_id, job_id),
            Ok(true)
        ) {
            continue;
        }
        crate::mcp_orchestration::mark_wake_resumed(session_id, &delegation.delegation_id);
        let mut progress = delegation.progress.clone().unwrap_or_default();
        progress.wake_count = progress.wake_count.saturating_add(1);
        let turn_id = delegation.turn_id.clone().unwrap_or_default();
        if let Err(error) = ctx.super_agent_store.record_delegation_activity(
            &delegation.delegation_id,
            session_id,
            &turn_id,
            &progress,
        ) {
            log::warn!(
                "Super-Agent wake resume could not stamp progress for delegation {}: {error:#}",
                delegation.delegation_id
            );
        }
        log::info!(
            "Super-Agent resumed parked delegation {} for wake job {job_id} (wake round {})",
            delegation.delegation_id,
            progress.wake_count
        );
        if let Some(rt) = ctx.get_runtime() {
            if let Some(view) = ctx
                .worker_runtime
                .set_status(&delegation.delegation_id, "working", None)
            {
                emit_worker_updated(&rt.events, &view);
            }
            rt.events.emit(
                SUPER_AGENT_UPDATED_EVENT,
                json!({
                    "delegationId": delegation.delegation_id,
                    "missionId": delegation.mission_id,
                    "status": "running",
                    "wakeCount": progress.wake_count,
                    "jobId": job_id,
                }),
            );
        }
    }
}

/// Throttled live progress for the running wake round, flushed by the
/// background-job monitor while the wakeup turn streams: refreshed
/// `round_index`/`phase`/`last_tool_name` and `updated_at` per delegation.
fn record_wake_turn_progress(
    ctx: &SuperAgentRuntimeCtx,
    session_id: &str,
    wake: &crate::mcp_orchestration::WakeTurnObservation,
) {
    let resumed: HashSet<String> = crate::mcp_orchestration::peek_wake_resumed(session_id)
        .into_iter()
        .collect();
    if resumed.is_empty() {
        return;
    }
    let Ok(rows) = ctx.super_agent_store.list_delegations() else {
        return;
    };
    for delegation in rows
        .into_iter()
        .filter(|delegation| {
            delegation.status == DelegationStatus::Running
                && delegation.session_id.as_deref() == Some(session_id)
                && resumed.contains(&delegation.delegation_id)
        })
    {
        let acp_round_offset = u64::from(
            delegation
                .engine
                .as_deref()
                .is_some_and(|engine| engine.trim().to_ascii_lowercase().starts_with("acp:")),
        );
        let mut progress = delegation.progress.clone().unwrap_or_default();
        if let Some(raw_index) = wake.max_model_round_index {
            progress.round_index = Some(raw_index.saturating_add(acp_round_offset));
        }
        if wake.phase.is_some() {
            progress.phase = wake.phase;
        }
        if let Some(tool) = &wake.last_tool_name {
            progress.last_tool_name = Some(tool.clone());
        }
        let turn_id = delegation.turn_id.clone().unwrap_or_default();
        if let Err(error) = ctx
            .super_agent_store
            .record_delegation_activity(&delegation.delegation_id, session_id, &turn_id, &progress)
        {
            log::debug!(
                "Super-Agent wake progress skipped for delegation {}: {error:#}",
                delegation.delegation_id
            );
        }
    }
}

/// A wake job that a `Waiting` delegation was parked on was cancelled and the
/// owning session could not be woken. Transition those delegations to `Failed`
/// — never `Completed` — so `cascade_blocked_downstream` keeps dependent
/// missions from being released by a job the upstream never saw finish.
fn fail_waiting_delegations_after_cancelled_wake(
    ctx: &SuperAgentRuntimeCtx,
    session_id: &str,
    job_id: &str,
) {
    let resumed: HashSet<String> = crate::mcp_orchestration::take_wake_resumed(session_id)
        .into_iter()
        .collect();
    let waiting: Vec<DelegationRecord> = match ctx.super_agent_store.list_delegations() {
        Ok(rows) => rows
            .into_iter()
            .filter(|delegation| delegation.session_id.as_deref() == Some(session_id))
            .filter(|delegation| {
                delegation.status == DelegationStatus::Waiting
                    || (delegation.status == DelegationStatus::Running
                        && resumed.contains(&delegation.delegation_id))
            })
            .collect(),
        Err(error) => {
            log::warn!(
                "Super-Agent cancel settlement could not list delegations for session {session_id}: {error:#}"
            );
            return;
        }
    };
    for delegation in waiting {
        let coord = ctx.build_coordinator();
        let report = format!(
            "Interrupted: background wake job {job_id} was cancelled and session {session_id} \
             could not be woken; the delegation never observed a completed run, so downstream \
             stays blocked."
        );
        match coord.transition_delegation(
            &delegation.delegation_id,
            DelegationStatus::Failed,
            Some(&report),
        ) {
            Ok(true) => {
                log::info!(
                    "Super-Agent failed parked delegation {} after wake job {job_id} was cancelled without a wakeup",
                    delegation.delegation_id
                );
                if let Some(rt) = ctx.get_runtime() {
                    if let Some(view) = ctx.worker_runtime.set_status(
                        &delegation.delegation_id,
                        "failed",
                        Some(report.clone()),
                    ) {
                        emit_worker_updated(&rt.events, &view);
                    }
                    rt.events.emit(
                        SUPER_AGENT_UPDATED_EVENT,
                        json!({
                            "delegationId": delegation.delegation_id,
                            "missionId": delegation.mission_id,
                            "status": "failed",
                        }),
                    );
                    crate::chief_delivery::schedule_chief_delivery(
                        coord.store().clone(),
                        rt.delivery_router.clone(),
                        Arc::clone(&rt.sessions),
                        rt.events.clone(),
                        delegation.delegation_id.clone(),
                        delegation.mission_id.clone(),
                    );
                }
            }
            Ok(false) => {}
            Err(error) => log::warn!(
                "Super-Agent cancel settlement for delegation {} failed: {error:#}",
                delegation.delegation_id
            ),
        }
    }
}

impl SuperAgentRuntimeCtx {
    fn get_runtime(&self) -> Option<NativeRuntimeHandles> {
        self.runtime
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    fn build_coordinator(&self) -> SuperAgentCoordinator {
        let secrets = Arc::new(VaultSecretStore::new(&self.super_agent_credential_dir));
        let memory = ChiefMemoryBridge::new(
            self.super_agent_store.clone(),
            self.super_agent_chief_root.clone(),
            secrets,
        );
        let worker_ctx = self.clone();
        let delegation_ctx = self.clone();
        // Idempotent: the monitor reads the latest hook before each wake
        // delivery, so re-registering on every coordinator build is safe.
        let hook_ctx = self.clone();
        crate::mcp_orchestration::set_wake_settlement_hook(Arc::new(
            move |session_id, wake: Option<crate::mcp_orchestration::WakeTurnObservation>| {
                settle_deferred_delegations_for_session(&hook_ctx, session_id, wake.as_ref());
            },
        ));
        let resume_ctx = self.clone();
        crate::mcp_orchestration::set_wake_resume_hook(Arc::new(move |session_id, job_id| {
            resume_delegations_for_wake(&resume_ctx, session_id, job_id);
        }));
        let progress_ctx = self.clone();
        crate::mcp_orchestration::set_wake_progress_hook(Arc::new(
            move |session_id, observation: crate::mcp_orchestration::WakeTurnObservation| {
                record_wake_turn_progress(&progress_ctx, session_id, &observation);
            },
        ));
        let cancel_hook_ctx = self.clone();
        crate::mcp_orchestration::set_wake_cancel_no_delivery_hook(Arc::new(
            move |session_id, job_id| {
                fail_waiting_delegations_after_cancelled_wake(&cancel_hook_ctx, session_id, job_id);
            },
        ));
        let check_ctx = self.clone();
        let repair_ctx = self.clone();
        let cleanup_ctx = self.clone();
        SuperAgentCoordinator::new(
            self.super_agent_store.clone(),
            memory,
            Arc::new(DaemonGitMergeExecutor {
                base_dir: Some(self.base_dir.clone()),
            }),
        )
        .with_session_probe(Arc::new(DaemonSessionWakeJobProbe))
        .with_check_runner(Arc::new(DaemonMissionCheckRunner { ctx: check_ctx }))
        .with_repair_continue_hook(Arc::new(move |delegation, prompt| {
            spawn_daemon_delegation_repair(repair_ctx.clone(), delegation, prompt);
        }))
        .with_attempt_cleanup_hook(Arc::new(move |target, reason| {
            let ctx = cleanup_ctx.clone();
            let reason = reason.to_owned();
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread {
                    let _ = tokio::task::block_in_place(|| {
                        handle.block_on(cleanup_attempt_targets_from_ctx(&ctx, &target, &reason))
                    });
                } else {
                    handle.spawn(async move {
                        cleanup_attempt_targets_from_ctx(&ctx, &target, &reason).await;
                    });
                }
            }
        }))
        .with_worker_launch_hook(Arc::new(move |workspace_path, worker| {
            spawn_daemon_worker(worker_ctx.clone(), workspace_path, worker);
        }))
        .with_delegation_launch_hook(Arc::new(move |delegation, workspace_path, mandate| {
            spawn_daemon_delegation(delegation_ctx.clone(), delegation, workspace_path, mandate);
        }))
    }
}

fn map_worker_template_to_preset(template_id: &str) -> &'static str {
    // The six full-scenario core modes only: the retired `code` recipe folds into `standard`,
    // and the retired `verify` recipe (verification-gate loop) lives on inside `autopilot`.
    match template_id.trim().to_ascii_lowercase().as_str() {
        "coder" | "frontend" => "standard",
        "researcher" => "research",
        "verifier" => "autopilot",
        _ => "standard",
    }
}

const MAX_ARCHIVE_BATCH_SIZE: usize = 100;
const DELEGATION_SESSION_PREFIX: &str = "flint-delegation-";

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct ArchiveSessionsRequest {
    pub assistant_id: String,
    #[serde(default)]
    pub action: Option<String>,
    #[serde(default)]
    pub session_ids: Option<Vec<String>>,
    #[serde(default)]
    pub preset: Option<String>,
    #[serde(default)]
    pub older_than_hours: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ArchivedSessionEntry {
    pub workspace_id: String,
    pub session_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ArchiveSessionsResponse {
    pub action: String,
    pub assistant_id: String,
    pub archived_count: usize,
    pub archived_ids: Vec<String>,
    pub archived_entries: Vec<ArchivedSessionEntry>,
    pub skipped_active: Vec<String>,
    pub skipped_missing: Vec<String>,
    pub has_more: bool,
}

fn is_session_turn_in_progress(meta: &crate::sessions::SessionMetadata) -> bool {
    meta.last_turn
        .as_ref()
        .is_some_and(|lt| lt.status == crate::sessions::TurnStatus::InProgress)
}

/// Batch archive or unarchive historical assistant sessions while strictly
/// protecting in-progress turns, live Kernel/ACP turns, and active/pre-registered
/// Super-Agent delegations (including `starting`/`running`/`waiting`).
pub(crate) async fn execute_super_agent_archive_sessions(
    sessions: &crate::sessions::SessionStore,
    workspaces: &crate::workspace::WorkspaceStore,
    sa_store: &SuperAgentStore,
    live_active_checker: Arc<dyn Fn(&str) -> Result<bool, String> + Send + Sync>,
    request: ArchiveSessionsRequest,
) -> Result<ArchiveSessionsResponse, String> {
    let assistant_id = request.assistant_id.trim().to_string();
    if assistant_id.is_empty() {
        return Err("assistantId must not be empty".to_string());
    }
    let is_archive = match request
        .action
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        None | Some("archive") => true,
        Some("unarchive") => false,
        Some(other) => {
            return Err(format!(
                "Unsupported action '{other}': expected 'archive' or 'unarchive'"
            ));
        }
    };
    let action_label = if is_archive { "archive" } else { "unarchive" }.to_string();

    // P2-4: Strict mutual exclusion and raw validation BEFORE any trimming/filtering.
    let has_session_ids = request.session_ids.is_some();
    let has_preset = request.preset.is_some();
    if has_session_ids && has_preset {
        return Err(
            "sessionIds and preset are mutually exclusive; specify only one".to_string(),
        );
    }
    if !has_session_ids && !has_preset {
        return Err(
            "Either sessionIds or preset='completed_delegations' is required".to_string(),
        );
    }

    let validated_explicit_ids: Option<Vec<String>> = if let Some(raw_ids) = &request.session_ids {
        if raw_ids.is_empty() {
            return Err("sessionIds must not be empty".to_string());
        }
        if raw_ids.len() > MAX_ARCHIVE_BATCH_SIZE {
            return Err(format!(
                "sessionIds exceeds maximum batch size of {MAX_ARCHIVE_BATCH_SIZE}"
            ));
        }
        let mut seen = std::collections::HashSet::new();
        let mut unique_ids = Vec::with_capacity(raw_ids.len());
        for raw in raw_ids {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err("sessionIds must not contain blank entries".to_string());
            }
            crate::sessions::validate_session_id(trimmed)?;
            if seen.insert(trimmed.to_string()) {
                unique_ids.push(trimmed.to_string());
            }
        }
        Some(unique_ids)
    } else {
        None
    };

    let target_workspaces = if assistant_id.eq_ignore_ascii_case("all") {
        workspaces.get_assistant_workspaces().await
    } else {
        match resolve_assistant_workspace_info(workspaces, &assistant_id).await {
            Some(ws) => vec![ws],
            None => {
                return Err(format!("Assistant workspace not found: '{assistant_id}'"));
            }
        }
    };

    // Build a fail-closed live active checker that re-reads SQLite delegations +
    // caller's live runtime checker right at persist time under `SessionStore::io_lock`.
    // Any database/runtime read error is propagated instead of being treated as idle.
    let sa_store_live = sa_store.clone();
    let combined_active_checker: Arc<dyn Fn(&str) -> Result<bool, String> + Send + Sync> =
        Arc::new(move |sid| {
            if live_active_checker(sid)? {
                return Ok(true);
            }
            let rows = sa_store_live
                .list_delegations()
                .map_err(|err| format!("Failed to inspect active delegations: {err}"))?;
            Ok(rows
                .into_iter()
                .any(|d| d.status.is_active() && d.session_id.as_deref() == Some(sid)))
        });

    let mut archived_ids = Vec::new();
    let mut archived_entries = Vec::new();
    let mut skipped_active = Vec::new();
    let mut skipped_missing = Vec::new();
    let mut has_more = false;

    if let Some(unique_ids) = validated_explicit_ids {
        // P1-8: Index by `(workspace_id, session_id)` and collect all workspaces matching
        // each `session_id` so cross-assistant collisions are detected and rejected.
        let mut matches_by_sid: std::collections::HashMap<
            String,
            Vec<(String, crate::sessions::SessionScope, crate::sessions::SessionMetadata)>,
        > = std::collections::HashMap::new();
        for ws in &target_workspaces {
            let scope = crate::sessions::SessionScope {
                workspace_id: Some(ws.id.clone()),
                workspace_path: Some(ws.root_path.clone()),
                ..Default::default()
            };
            let metas = sessions.list_sessions_for_scope(scope.clone()).await?;
            for meta in metas {
                matches_by_sid
                    .entry(meta.session_id.clone())
                    .or_default()
                    .push((ws.id.clone(), scope.clone(), meta));
            }
        }

        // Fail fast before mutating anything if any requested sessionId is ambiguous across workspaces.
        for sid in &unique_ids {
            if let Some(hits) = matches_by_sid.get(sid) {
                if hits.len() > 1 {
                    let ws_list = hits
                        .iter()
                        .map(|(ws_id, _, _)| ws_id.as_str())
                        .collect::<Vec<_>>()
                        .join(", ");
                    return Err(format!(
                        "Ambiguous sessionId '{sid}' matched multiple assistant workspaces ([{ws_list}]); specify assistantId explicitly"
                    ));
                }
            }
        }

        for sid in unique_ids {
            let Some(hits) = matches_by_sid.get(&sid) else {
                skipped_missing.push(sid);
                continue;
            };
            let (ws_id, scope, meta) = &hits[0];
            if is_archive {
                if is_session_turn_in_progress(meta) || combined_active_checker(&sid)? {
                    skipped_active.push(sid);
                    continue;
                }
                match sessions
                    .set_session_archived_if_inactive(
                        scope.clone(),
                        &sid,
                        true,
                        Arc::clone(&combined_active_checker),
                    )
                    .await?
                {
                    crate::sessions::ArchiveTransition::Updated => {
                        archived_entries.push(ArchivedSessionEntry {
                            workspace_id: ws_id.clone(),
                            session_id: sid.clone(),
                        });
                        archived_ids.push(sid);
                    }
                    crate::sessions::ArchiveTransition::SkippedActive => {
                        skipped_active.push(sid);
                    }
                    crate::sessions::ArchiveTransition::Missing => {
                        skipped_missing.push(sid);
                    }
                    crate::sessions::ArchiveTransition::AlreadyInTargetState => {}
                }
            } else {
                match sessions
                    .set_session_archived_if_inactive(
                        scope.clone(),
                        &sid,
                        false,
                        Arc::clone(&combined_active_checker),
                    )
                    .await?
                {
                    crate::sessions::ArchiveTransition::Updated => {
                        archived_entries.push(ArchivedSessionEntry {
                            workspace_id: ws_id.clone(),
                            session_id: sid.clone(),
                        });
                        archived_ids.push(sid);
                    }
                    crate::sessions::ArchiveTransition::Missing => {
                        skipped_missing.push(sid);
                    }
                    crate::sessions::ArchiveTransition::SkippedActive
                    | crate::sessions::ArchiveTransition::AlreadyInTargetState => {}
                }
            }
        }
    } else if request.preset.as_deref().map(str::trim) == Some("completed_delegations") {
        if !is_archive {
            return Err(
                "preset='completed_delegations' is only valid when action='archive'".to_string(),
            );
        }
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        let cutoff = request
            .older_than_hours
            .map(|hours| now_ms.saturating_sub(hours.saturating_mul(3_600_000)));

        // Key candidates by `(workspace_id, session_id)` so cross-assistant presets
        // never collide on identical session IDs.
        let mut candidates: Vec<(
            String,
            crate::sessions::SessionScope,
            crate::sessions::SessionMetadata,
        )> = Vec::new();
        for ws in &target_workspaces {
            let scope = crate::sessions::SessionScope {
                workspace_id: Some(ws.id.clone()),
                workspace_path: Some(ws.root_path.clone()),
                ..Default::default()
            };
            let metas = sessions.list_sessions_for_scope(scope.clone()).await?;
            for meta in metas {
                if meta.session_kind != crate::sessions::SessionKind::Standard
                    || !meta.session_id.starts_with(DELEGATION_SESSION_PREFIX)
                    || meta.status == crate::sessions::SessionStatus::Archived
                {
                    continue;
                }
                if cutoff.is_some_and(|limit_ts| meta.last_active_at > limit_ts) {
                    continue;
                }
                if is_session_turn_in_progress(&meta)
                    || combined_active_checker(&meta.session_id)?
                {
                    skipped_active.push(meta.session_id);
                    continue;
                }
                candidates.push((ws.id.clone(), scope.clone(), meta));
            }
        }

        // Oldest completed delegations are archived first for deterministic cleanup.
        candidates.sort_by(|a, b| {
            a.2.last_active_at
                .cmp(&b.2.last_active_at)
                .then_with(|| a.0.cmp(&b.0))
                .then_with(|| a.2.session_id.cmp(&b.2.session_id))
        });
        if candidates.len() > MAX_ARCHIVE_BATCH_SIZE {
            has_more = true;
            candidates.truncate(MAX_ARCHIVE_BATCH_SIZE);
        }
        for (ws_id, scope, meta) in candidates {
            let sid = meta.session_id;
            match sessions
                .set_session_archived_if_inactive(
                    scope,
                    &sid,
                    true,
                    Arc::clone(&combined_active_checker),
                )
                .await?
            {
                crate::sessions::ArchiveTransition::Updated => {
                    archived_entries.push(ArchivedSessionEntry {
                        workspace_id: ws_id,
                        session_id: sid.clone(),
                    });
                    archived_ids.push(sid);
                }
                crate::sessions::ArchiveTransition::SkippedActive => {
                    skipped_active.push(sid);
                }
                crate::sessions::ArchiveTransition::Missing
                | crate::sessions::ArchiveTransition::AlreadyInTargetState => {}
            }
        }
    } else {
        let bad = request.preset.as_deref().unwrap_or("");
        return Err(format!(
            "Unsupported preset '{bad}': expected 'completed_delegations'"
        ));
    }

    Ok(ArchiveSessionsResponse {
        action: action_label,
        assistant_id,
        archived_count: archived_ids.len(),
        archived_ids,
        archived_entries,
        skipped_active,
        skipped_missing,
        has_more,
    })
}

async fn resolve_assistant_workspace_info(
    workspaces: &crate::workspace::WorkspaceStore,
    assistant_id: &str,
) -> Option<crate::workspace::WorkspaceInfoDto> {
    workspaces.find_assistant_workspace(assistant_id).await
}

#[derive(Clone, Copy)]
enum ActivityRun<'a> {
    Worker(&'a WorkerRunRecord),
    Delegation(&'a DelegationRecord),
}

// Batch the many text/tool deltas into one durable write. Native L0 records
// the observation time: neither a delayed flush nor a busy session is new work.
struct TurnActivity<'a> {
    coord: &'a SuperAgentCoordinator,
    events: &'a DaemonEventBus,
    run: ActivityRun<'a>,
    session_id: &'a str,
    turn_id: &'a str,
    acp: bool,
    progress: DelegationProgress,
    pending: Option<DateTime<Utc>>,
}

impl<'a> TurnActivity<'a> {
    fn new(
        coord: &'a SuperAgentCoordinator,
        events: &'a DaemonEventBus,
        run: ActivityRun<'a>,
        session_id: &'a str,
        turn_id: &'a str,
        acp: bool,
    ) -> Self {
        Self {
            coord,
            events,
            run,
            session_id,
            turn_id,
            acp,
            progress: DelegationProgress::default(),
            pending: None,
        }
    }

    fn owns(&self, payload: &Value) -> bool {
        payload["sessionId"].as_str() == Some(self.session_id)
            && payload["turnId"].as_str() == Some(self.turn_id)
    }

    fn observe(&mut self, env: &crate::HostEventEnvelope) {
        if self.owns(&env.payload) {
            self.observe_owned(env);
        }
    }

    fn observe_owned(&mut self, env: &crate::HostEventEnvelope) {
        let p = &env.payload;
        match env.event.as_str() {
            "agentic://model-round-started" => {
                let Some(index) = p["roundIndex"].as_u64() else {
                    return;
                };
                // ACP starts at zero; kernel round numbers start at one.
                self.progress.round_index = Some(index.saturating_add(u64::from(self.acp)));
                self.progress.phase = Some(DelegationPhase::Model);
            }
            "agentic://tool-event" if p["toolEvent"].as_object().is_some_and(|e| !e.is_empty()) => {
                let tool = &p["toolEvent"];
                if let Some(name) = tool["effective_tool_name"]
                    .as_str()
                    .or_else(|| tool["tool_name"].as_str())
                    .filter(|name| !name.is_empty())
                {
                    if self.progress.last_tool_name.as_deref() != Some(name) {
                        self.progress.last_tool_name = Some(name.chars().take(120).collect());
                    }
                }
                self.progress.phase = Some(DelegationPhase::Tool);
            }
            "agentic://text-chunk" if p["text"].as_str().is_some_and(|s| !s.is_empty()) => {
                self.progress.phase = Some(if p["contentType"] == "thinking" {
                    DelegationPhase::Thinking
                } else {
                    DelegationPhase::Responding
                });
            }
            "agentic://token-usage-updated" => {
                let Some(input) = p["inputTokens"].as_u64() else {
                    return;
                };
                if !p["tokenDetails"]["estimatedContextTokens"].is_null() {
                    return;
                }
                // Always replace the pair; missing cache telemetry is not zero
                // and must not be combined with a previous response's count.
                self.progress.input_tokens = Some(input);
                self.progress.cached_tokens = p["cachedTokens"].as_u64();
            }
            "agentic://acp-context-usage-updated" if self.acp => {
                let Some(used) = p["used"].as_u64() else {
                    return;
                };
                if self.progress.context_tokens == Some(used) {
                    return;
                }
                self.progress.context_tokens = Some(used);
            }
            "agentic://acp-plan-updated" if self.acp => {
                self.progress.phase = Some(DelegationPhase::Planning)
            }
            _ => return,
        }
        self.pending = Some(Utc::now());
    }

    async fn flush(&mut self) {
        let Some(observed_at) = self.pending.take() else {
            return;
        };
        let write = match self.run {
            ActivityRun::Worker(worker) => {
                let coord = self.coord.clone();
                let id = worker.id.clone();
                tokio::task::spawn_blocking(move || coord.record_worker_activity(&id, observed_at))
            }
            ActivityRun::Delegation(record) => {
                let store = self.coord.store().clone();
                let id = record.delegation_id.clone();
                let sid = self.session_id.to_owned();
                let turn = self.turn_id.to_owned();
                let progress = self.progress.clone();
                tokio::task::spawn_blocking(move || {
                    store.record_delegation_activity(&id, &sid, &turn, &progress)
                })
            }
        };
        match write.await {
            Ok(Ok(Some(receipt))) => match self.run {
                // Patrol reads worker_runs directly; only alert recovery needs
                // to invalidate the UI's overview, not every worker heartbeat.
                ActivityRun::Worker(worker) if receipt.cleared_stall => self.events.emit(
                    SUPER_AGENT_UPDATED_EVENT,
                    json!({ "missionId": worker.mission_id, "workerId": worker.id }),
                ),
                ActivityRun::Worker(_) => {}
                ActivityRun::Delegation(record) => self.events.emit(
                    SUPER_AGENT_UPDATED_EVENT,
                    json!({
                        "kind": "delegation_progress",
                        "updatedAt": receipt.updated_at,
                        "clearedStall": receipt.cleared_stall,
                        "missionId": record.mission_id,
                        "delegationId": record.delegation_id,
                        "sessionId": self.session_id,
                        "turnId": self.turn_id,
                        "progress": self.progress,
                    }),
                ),
            },
            Ok(Ok(None)) => {
                // A previous stamp can still be inside the write window. Drain
                // this real trailing sample once it ages out; never replace it
                // with the tick time or keep retrying after the window.
                if matches!(self.run, ActivityRun::Worker(_))
                    && observed_at + ACTIVITY_WRITE_INTERVAL > Utc::now()
                {
                    self.pending = Some(observed_at);
                }
            }
            Ok(Err(e)) => log::warn!("Could not persist turn activity: {e:#}"),
            Err(e) => log::warn!("Turn activity writer failed: {e}"),
        }
    }

    async fn wait_for_kernel(
        &mut self,
        kernel: &crate::kernel::DaemonKernelManager,
        rx: &mut tokio::sync::broadcast::Receiver<crate::HostEventEnvelope>,
        transcript_sink: Option<(&DaemonWorkerRuntime, &str)>,
    ) -> Result<String, String> {
        wait_for_kernel_turn_with_sink(
            kernel,
            self.session_id,
            Some(self.turn_id),
            rx,
            transcript_sink,
            Some(self),
        )
        .await
    }

    // The bridge owns the ACP stream. Observe the same host events alongside
    // its future without spawning a detached heartbeat task.
    async fn wait_for_acp<T>(&mut self, turn: impl std::future::Future<Output = T>) -> T {
        use tokio::sync::broadcast::error::{RecvError, TryRecvError};
        let mut rx = self.events.subscribe();
        let mut tick = turn_activity_timer();
        tokio::pin!(turn);
        loop {
            tokio::select! {
                result = &mut turn => {
                    // The bridge can publish several events and settle in one poll.
                    for _ in 0..rx.len() {
                        match rx.try_recv() {
                            Ok(env) => self.observe(&env),
                            Err(TryRecvError::Lagged(_)) => continue,
                            Err(_) => break,
                        }
                    }
                    return result;
                }
                event = rx.recv() => match event {
                    Ok(env) => self.observe(&env),
                    Err(RecvError::Lagged(_)) => continue,
                    Err(RecvError::Closed) => return turn.await,
                },
                _ = tick.tick() => self.flush().await,
            }
        }
    }
}

fn turn_activity_timer() -> tokio::time::Interval {
    let mut timer = tokio::time::interval(ACTIVITY_WRITE_INTERVAL);
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    timer
}

async fn wait_for_kernel_turn(
    kernel: &crate::kernel::DaemonKernelManager,
    session_id: &str,
    rx: &mut tokio::sync::broadcast::Receiver<crate::HostEventEnvelope>,
) -> Result<String, String> {
    wait_for_kernel_turn_with_sink(kernel, session_id, None, rx, None, None).await
}

async fn wait_for_kernel_turn_with_sink(
    kernel: &crate::kernel::DaemonKernelManager,
    session_id: &str,
    expected_turn_id: Option<&str>,
    rx: &mut tokio::sync::broadcast::Receiver<crate::HostEventEnvelope>,
    transcript_sink: Option<(&DaemonWorkerRuntime, &str)>,
    mut activity: Option<&mut TurnActivity<'_>>,
) -> Result<String, String> {
    let mut tick = turn_activity_timer();
    let mut collected = String::new();
    let mut turn_seen = false;
    loop {
        tokio::select! {
            recv = rx.recv() => {
                match recv {
                    Ok(env) => {
                        let sid = env.payload.get("sessionId").and_then(Value::as_str);
                        if sid != Some(session_id)
                            || expected_turn_id.is_some_and(|id| env.payload["turnId"].as_str() != Some(id))
                        {
                            continue;
                        }
                        if let Some(sink) = activity.as_deref_mut() {
                            sink.observe(&env);
                        }
                        match env.event.as_str() {
                            "agentic://dialog-turn-started" => {
                                turn_seen = true;
                            }
                            "agentic://text-chunk" => {
                                if env.payload.get("contentType").and_then(Value::as_str) != Some("thinking") {
                                    if let Some(chunk) = env.payload.get("text").and_then(Value::as_str) {
                                        collected.push_str(chunk);
                                        if let Some((runtime, wid)) = transcript_sink {
                                            runtime.append_transcript(wid, chunk);
                                        }
                                    }
                                }
                            }
                            "agentic://dialog-turn-completed" => {
                                if collected.trim().is_empty() {
                                    if let Some(final_text) = env
                                        .payload
                                        .get("finalText")
                                        .and_then(Value::as_str)
                                        .filter(|s| !s.trim().is_empty())
                                    {
                                        if let Some((runtime, wid)) = transcript_sink {
                                            runtime.append_transcript(wid, final_text);
                                        }
                                        return Ok(final_text.to_string());
                                    }
                                }
                                return Ok(collected);
                            }
                            "agentic://dialog-turn-failed" => {
                                let err = env.payload.get("error")
                                    .and_then(Value::as_str)
                                    .filter(|s| !s.trim().is_empty())
                                    .unwrap_or("Kernel turn failed");
                                return Err(err.to_string());
                            }
                            "agentic://dialog-turn-cancelled" => {
                                return Err("cancelled".to_string());
                            }
                            _ => {}
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        if !kernel.has_session(session_id) {
                            return Err("Kernel session closed".to_string());
                        }
                        if turn_seen && !kernel.is_session_busy(session_id) {
                            return Ok(collected);
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                        return Err("Daemon event bus closed".to_string());
                    }
                }
            }
            _ = tick.tick(), if activity.as_ref().is_some_and(|sink| sink.pending.is_some()) => {
                if let Some(sink) = activity.as_deref_mut() {
                    sink.flush().await;
                }
            }
            _ = tokio::time::sleep(Duration::from_secs(2)) => {
                if !kernel.has_session(session_id) {
                    return Err("Kernel session closed".to_string());
                }
                if turn_seen && !kernel.is_session_busy(session_id) {
                    return Ok(collected);
                }
            }
        }
    }
}

fn compute_automation_next_run_at_ms(
    trigger: &AutomationTrigger,
    current_ms: i64,
) -> Option<i64> {
    match trigger {
        AutomationTrigger::Schedule { schedule, .. } => {
            compute_next_run_at_ms(schedule, current_ms)
        }
        AutomationTrigger::Event {
            event: EventTrigger::Wait { until, .. },
        } => parse_rfc3339_ms(until),
        AutomationTrigger::Event { .. } => None,
    }
}

fn is_worker_cancelled_or_inactive(
    coord: &SuperAgentCoordinator,
    worker_id: &str,
    mission_id: &str,
) -> bool {
    let worker_inactive = coord
        .store()
        .get_worker(worker_id)
        .ok()
        .flatten()
        .is_none_or(|w| !w.status.is_active_execution());
    let mission_terminal = coord
        .store()
        .get_mission(mission_id)
        .ok()
        .flatten()
        .is_some_and(|m| m.status.is_terminal());
    worker_inactive || mission_terminal
}

fn is_delegation_cancelled_or_terminal(
    coord: &SuperAgentCoordinator,
    delegation_id: &str,
    mission_id: &str,
) -> bool {
    let delegation_terminal = coord
        .store()
        .get_delegation(delegation_id)
        .ok()
        .flatten()
        .is_none_or(|d| {
            matches!(
                d.status,
                DelegationStatus::Cancelled
                    | DelegationStatus::Completed
                    | DelegationStatus::Failed
            )
        });
    let mission_terminal = coord
        .store()
        .get_mission(mission_id)
        .ok()
        .flatten()
        .is_some_and(|m| m.status.is_terminal());
    delegation_terminal || mission_terminal
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn persist_new_session_record(
    sessions: &crate::sessions::SessionStore,
    events: &DaemonEventBus,
    session_id: &str,
    session_name: &str,
    agent_type: &str,
    model_name: Option<&str>,
    reasoning_preset: Option<&str>,
    service_tier: Option<&str>,
    workspace_id: Option<&str>,
    workspace_path: Option<&str>,
    project_workspace_id: Option<&str>,
    project_workspace_path: Option<&str>,
    remote_connection_id: Option<&str>,
    remote_ssh_host: Option<&str>,
) -> Result<(), String> {
    crate::sessions::validate_session_id(session_id)?;
    let bucket_dir = sessions
        .resolve_storage_directory(workspace_id, workspace_path, None)
        .await?;
    let meta_path = bucket_dir.join(session_id).join("metadata.json");
    let exists = tokio::task::spawn_blocking({
        let p = meta_path.clone();
        move || p.is_file()
    })
    .await
    .map_err(|err| format!("Session metadata check task failed: {err}"))?;
    if exists {
        return Ok(());
    }

    let now_u64 = u64::try_from(now_ms()).unwrap_or(0);
    let clean_name = {
        let trimmed = session_name.trim();
        if trimmed.is_empty() {
            "New Session".to_string()
        } else {
            trimmed.to_string()
        }
    };
    let clean_agent = {
        let trimmed = agent_type.trim();
        if trimmed.is_empty() {
            default_agent_type()
        } else {
            trimmed.to_string()
        }
    };
    let clean_ws_id = workspace_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let clean_ws_path = workspace_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let clean_proj_ws_id = project_workspace_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| clean_ws_id.clone());
    let clean_proj_ws_path = project_workspace_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| clean_ws_path.clone());
    let clean_remote_conn = remote_connection_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let clean_remote_host = remote_ssh_host
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let clean_reasoning_preset = reasoning_preset
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let clean_service_tier = service_tier
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let custom_metadata = if clean_reasoning_preset.is_some() || clean_service_tier.is_some() {
        let mut map = serde_json::Map::new();
        if let Some(preset) = clean_reasoning_preset {
            map.insert("reasoningPreset".to_string(), Value::String(preset));
        }
        if let Some(tier) = clean_service_tier {
            map.insert("serviceTier".to_string(), Value::String(tier));
        }
        Some(Value::Object(map))
    } else {
        None
    };

    let metadata = crate::sessions::SessionMetadata {
        session_id: session_id.to_string(),
        session_name: clean_name,
        agent_type: clean_agent,
        last_user_dialog_agent_type: None,
        last_submitted_agent_type: None,
        session_kind: crate::sessions::SessionKind::Standard,
        model_name: model_name.unwrap_or("").trim().to_string(),
        created_at: now_u64,
        last_active_at: now_u64,
        last_finished_at: None,
        last_turn: None,
        turn_count: 0,
        message_count: 0,
        tool_call_count: 0,
        status: crate::sessions::SessionStatus::Active,
        tags: Vec::new(),
        custom_metadata,
        current_context_usage: None,
        relationship: None,
        todos: None,
        review_action_state: None,
        workspace_id: clean_ws_id,
        project_workspace_id: clean_proj_ws_id,
        workspace_path: clean_ws_path,
        project_workspace_path: clean_proj_ws_path,
        remote_connection_id: clean_remote_conn,
        remote_ssh_host: clean_remote_host.clone(),
        workspace_hostname: Some(
            clean_remote_host.unwrap_or_else(|| "localhost".to_string()),
        ),
        unread_completion: None,
        needs_user_attention: None,
        extra: serde_json::Map::new(),
    };

    let mut payload = serde_json::to_value(&metadata)
        .map_err(|err| format!("Failed to serialize session metadata: {err}"))?;
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("schema_version".to_string(), json!(2));
    }
    tokio::task::spawn_blocking(move || atomic_write_json(&meta_path, &payload))
        .await
        .map_err(|err| format!("Session metadata persist task failed: {err}"))??;

    crate::sessions::emit_session_created(events, &metadata);
    Ok(())
}

pub(super) async fn persist_reused_native_selection(
    sessions: &crate::sessions::SessionStore,
    events: &DaemonEventBus,
    workspace_id: Option<&str>,
    workspace_path: Option<&str>,
    sid: &str,
    applied: &crate::kernel::NativeExecutionSelection,
) -> Result<(), String> {
    let selection = applied.clone();
    let scope = crate::sessions::SessionScope {
        workspace_id: workspace_id.map(str::to_owned),
        workspace_path: workspace_path.map(str::to_owned),
        ..Default::default()
    };
    let custom = sessions
        .update_native_selection(scope, sid, move |metadata| {
            metadata.agent_type = selection.preset;
            metadata.model_name = selection.model.unwrap_or_default();
            let custom = metadata.custom_metadata.get_or_insert_with(|| json!({}));
            let fields = custom
                .as_object_mut()
                .ok_or("Invalid custom session metadata")?;
            // The applied model is concrete; do not keep a former slot binding.
            fields.remove("reasoningModelId");
            for (key, alias, value) in [
                ("reasoningPreset", "reasoning_preset", selection.reasoning),
                ("serviceTier", "service_tier", selection.tier),
            ] {
                fields.remove(alias);
                if let Some(value) = value {
                    fields.insert(key.into(), json!(value));
                } else {
                    fields.remove(key);
                }
            }
            Ok(custom.clone())
        })
        .await?
        .ok_or_else(|| {
            format!("Session disappeared while persisting execution configuration: {sid}")
        })?;
    events.emit("agentic://session-history-changed", json!({
        "sessionId": sid, "agentType": applied.preset, "modelName": applied.model,
        "reasoningPreset": applied.reasoning, "serviceTier": applied.tier, "customMetadata": custom,
    }));
    Ok(())
}

pub(super) fn resolve_native_selection(
    meta: Option<&crate::sessions::SessionMetadata>,
    mandate: &WorkerMandate,
) -> crate::kernel::NativeExecutionSelection {
    let mut selection = crate::kernel::NativeExecutionSelection::from_metadata(meta);
    if mandate.readonly {
        selection.preset = "research".into();
    } else if let Some(preset) = mandate.effective_preset_id() {
        selection.preset = crate::kernel::map_agent_type_to_preset(&preset);
    }
    selection.model = mandate.model_id.clone().or(selection.model);
    // The kernel checks a persisted effort against its original deployment.
    // Do not turn a previous model's override into an explicit new mandate.
    selection.reasoning = mandate.effective_reasoning_effort();
    selection.tier = mandate.effective_service_tier().or(selection.tier);
    selection
}

async fn resolve_delegation_session(
    rt: &NativeRuntimeHandles,
    assistant_ws: Option<&crate::workspace::WorkspaceInfoDto>,
    delegation: &DelegationRecord,
    workspace_path: Option<&str>,
    mandate: &WorkerMandate,
) -> Result<(String, Option<crate::sessions::SessionMetadata>), String> {
    // P1-12: Include a unique per-attempt suffix so a redone/bounced attempt under
    // the same delegationId never collides with an old attempt's session ID.
    let fresh_id = || {
        format!(
            "flint-delegation-{}-{}",
            delegation.delegation_id,
            &Uuid::new_v4().simple().to_string()[..8]
        )
    };
    let policy = mandate.session_policy;
    if policy == Some(SessionReusePolicy::New) {
        return Ok((fresh_id(), None));
    }

    let explicit_sid = mandate
        .target_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let scope = crate::sessions::SessionScope {
        workspace_id: assistant_ws.map(|ws| ws.id.clone()),
        workspace_path: assistant_ws
            .map(|ws| ws.root_path.clone())
            .or_else(|| workspace_path.map(ToString::to_string)),
        project_workspace_id: delegation.project_workspace_id.clone(),
        project_workspace_path: workspace_path.map(ToString::to_string),
        remote_connection_id: None,
        remote_ssh_host: None,
    };

    let validate = async |sid: &str| match rt
        .sessions
        .load_session_for_view(scope.clone(), sid)
        .await
        .map_err(|e| format!("Cannot load target session '{sid}': {e}"))?
    {
        Some((meta, _)) if meta.status != crate::sessions::SessionStatus::Archived => {
            Ok((sid.to_owned(), Some(meta)))
        }
        Some(_) if policy == Some(SessionReusePolicy::Reuse) => {
            Err(format!("Cannot reuse archived session '{sid}'"))
        }
        None if policy == Some(SessionReusePolicy::Reuse) => {
            Err(format!("Target session '{sid}' was not found"))
        }
        _ => Ok((fresh_id(), None)),
    };

    if let Some(sid) = explicit_sid {
        return validate(sid).await;
    }

    // No explicit target_session_id provided.
    if matches!(policy, Some(SessionReusePolicy::Auto | SessionReusePolicy::Reuse)) {
        {
            let mut metas = rt.sessions.list_sessions_for_scope(scope.clone()).await?;
            metas.sort_by(|a, b| b.last_active_at.cmp(&a.last_active_at));
            let ws_id = assistant_ws
                .map(|ws| ws.id.clone())
                .unwrap_or_else(|| delegation.target_assistant_id.clone());
            let candidates: Vec<AssistantSessionSummary> = metas
                .into_iter()
                .filter(|m| m.session_kind == crate::sessions::SessionKind::Standard)
                .map(|m| AssistantSessionSummary {
                    session_id: m.session_id,
                    title: m.session_name,
                    assistant_id: delegation.target_assistant_id.clone(),
                    workspace_id: ws_id.clone(),
                    agent_type: m.agent_type,
                    model_name: m.model_name,
                    status: match m.status {
                        crate::sessions::SessionStatus::Active => "active".to_string(),
                        crate::sessions::SessionStatus::Archived => "archived".to_string(),
                        crate::sessions::SessionStatus::Completed => "completed".to_string(),
                    },
                    turn_count: m.turn_count,
                    message_count: m.message_count,
                    last_active_at: m.last_active_at,
                    last_turn_status: m
                        .last_turn
                        .map(|lt| format!("{:?}", lt.status).to_lowercase()),
                })
                .collect();

            if let Some(matched) =
                select_reusable_assistant_session(&candidates, &delegation.title, &delegation.summary)
            {
                return validate(&matched.session_id).await;
            }
        }
        if policy == Some(SessionReusePolicy::Reuse) {
            return Err(format!(
                "No active reusable session found for assistant '{}' under sessionPolicy='reuse'",
                delegation.target_assistant_id
            ));
        }
    }

    Ok((fresh_id(), None))
}

/// Resolves which ACP harness (or built-in `flint-kernel` when `None`) should
/// execute a delegated turn. When reusing an existing historical session, the
/// session's own recorded engine takes precedence over the assistant's current
/// default harness so engine switches never misroute historical conversations.
pub(crate) fn resolve_delegation_acp_client_id(
    session_id: &str,
    reused_meta: Option<&crate::sessions::SessionMetadata>,
    assistant_ws: Option<&crate::workspace::WorkspaceInfoDto>,
    delegation_engine: Option<&str>,
) -> Option<String> {
    if let Some(meta) = reused_meta {
        if let Some(acp_client) =
            crate::chat_ai::extract_acp_client_id_from_metadata(session_id, meta)
        {
            return Some(acp_client);
        }
        if !crate::chat_ai::is_acp_session_metadata(session_id, meta)
            && !meta.agent_type.trim().is_empty()
        {
            return None;
        }
    } else if let Some(acp_client) = crate::chat_ai::infer_acp_client_id_from_session_id(session_id)
    {
        return Some(acp_client.to_string());
    }

    assistant_ws
        .and_then(crate::acp_bridge::DaemonAcpBridge::external_acp_harness_id)
        .map(ToString::to_string)
        .or_else(|| {
            delegation_engine
                .and_then(|e| e.strip_prefix("acp:"))
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
        })
}

pub(crate) async fn resolve_lead_assistant_for_dispatch(
    workspaces: &crate::workspace::WorkspaceStore,
    raw_lead: &str,
    caller_tier: AgentTier,
) -> Result<String, String> {
    let trimmed = raw_lead.trim();
    if trimmed.is_empty() {
        return Err("Missing 'leadAssistantId' parameter".to_string());
    }
    if let Some(ws) = resolve_assistant_workspace_info(workspaces, trimmed).await {
        let canonical = ws
            .assistant_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&ws.id);
        return Ok(canonical.to_string());
    }
    if caller_tier == AgentTier::Chief {
        return Err(format!(
            "Unknown target assistant '{trimmed}': no matching assistant workspace found"
        ));
    }
    if trimmed.eq_ignore_ascii_case(DEFAULT_CHIEF_ID) || trimmed.eq_ignore_ascii_case("chief") {
        return Ok(DEFAULT_CHIEF_ID.to_string());
    }
    Ok(trimmed.to_string())
}

pub(crate) async fn validate_dispatch_verify_workspace(
    workspaces: &crate::workspace::WorkspaceStore,
    explicit_workspace_path: Option<&str>,
    project_workspace_id: Option<&str>,
) -> Result<(), String> {
    let Some(explicit) = explicit_workspace_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok(());
    };
    let Some(proj_id) = project_workspace_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok(());
    };
    let Some(ws) = workspaces.find_workspace_any(proj_id).await else {
        return Err(format!(
            "Verify gate dispatch rejected: unknown projectWorkspaceId '{proj_id}'"
        ));
    };
    let root = dunce::canonicalize(&ws.root_path).map_err(|err| {
        format!(
            "Verify gate dispatch rejected: cannot canonicalize registered workspace '{}': {err}",
            ws.root_path
        )
    })?;
    let target = dunce::canonicalize(explicit).map_err(|err| {
        format!(
            "Verify gate dispatch rejected: cannot canonicalize explicit workspacePath '{explicit}': {err}"
        )
    })?;
    if target != root && !target.starts_with(&root) {
        return Err(format!(
            "Verify gate dispatch rejected: workspacePath '{}' escapes registered projectWorkspaceId '{}' root '{}'",
            target.display(),
            proj_id,
            root.display()
        ));
    }
    Ok(())
}

/// Resolves an independent authorized root directory for verify-gate execution
/// strictly from registered `WorkspaceStore` entries (when runtime is attached)
/// or persisted SQLite mission bindings — never from the caller's `cwd` argument (P0-02).
fn resolve_independent_verify_root(
    workspaces: Option<&Arc<crate::workspace::WorkspaceStore>>,
    project_workspace_id: Option<&str>,
    target_workspace_id: Option<&str>,
    persisted_workspace_path: Option<&str>,
    lead_assistant_id: &str,
) -> anyhow::Result<PathBuf> {
    if let Some(ws_store) = workspaces {
        let ws_store = Arc::clone(ws_store);
        let proj_id = project_workspace_id.map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
        let tgt_id = target_workspace_id.map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
        let persisted_ws = persisted_workspace_path.map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
        let assistant_id = lead_assistant_id.trim().to_owned();
        let found = crate::mcp_orchestration::block_on_daemon(async move {
            if let Some(pid) = proj_id.as_deref() {
                if let Some(ws) = ws_store.find_workspace_any(pid).await {
                    if !ws.root_path.trim().is_empty() {
                        return Some(PathBuf::from(ws.root_path));
                    }
                }
            }
            if let Some(tid) = tgt_id.as_deref() {
                if let Some(ws) = ws_store.find_workspace_any(tid).await {
                    if !ws.root_path.trim().is_empty() {
                        return Some(PathBuf::from(ws.root_path));
                    }
                }
            }
            if let Some(pws) = persisted_ws.as_deref() {
                if let Some(ws) = ws_store.find_workspace_by_path(pws).await {
                    if !ws.root_path.trim().is_empty() {
                        return Some(PathBuf::from(ws.root_path));
                    }
                }
            }
            if !assistant_id.is_empty() {
                let assistants = ws_store.get_assistant_workspaces().await;
                if let Some(ws) = assistants.into_iter().find(|ws| {
                    ws.id == assistant_id
                        || ws.assistant_id.as_deref() == Some(assistant_id.as_str())
                        || ws.name.trim().eq_ignore_ascii_case(&assistant_id)
                }) {
                    if !ws.root_path.trim().is_empty() {
                        return Some(PathBuf::from(ws.root_path));
                    }
                }
            }
            None
        })
        .map_err(|err| anyhow::anyhow!("Verify gate authorization denied: {err}"))?;
        return found.ok_or_else(|| {
            anyhow::anyhow!(
                "Verify gate authorization denied: no registered workspace root authorizes mission workspace {:?}",
                persisted_workspace_path
            )
        });
    }
    persisted_workspace_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| {
            anyhow::anyhow!(
                "Verify gate authorization denied: mission has no persisted workspacePath root"
            )
        })
}

pub(crate) async fn resolve_project_workspace_path(
    workspaces: &crate::workspace::WorkspaceStore,
    workspace_path: Option<String>,
    project_workspace_id: Option<&str>,
) -> Option<String> {
    if let Some(existing) = workspace_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(existing.to_string());
    }
    let proj_id = project_workspace_id
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    workspaces
        .find_workspace_any(proj_id)
        .await
        .map(|ws| ws.root_path)
        .filter(|p| !p.trim().is_empty())
}

fn emit_worker_updated(events: &DaemonEventBus, view: &WorkerSummaryView) {
    if let Ok(payload) = serde_json::to_value(view) {
        events.emit(WORKER_UPDATED_EVENT, payload);
    }
}

fn spawn_daemon_worker(
    ctx: SuperAgentRuntimeCtx,
    workspace_path: Option<String>,
    worker: WorkerRunRecord,
) {
    let Some(rt) = ctx.get_runtime() else {
        return;
    };
    if worker.mandate.goal.trim().is_empty() && worker.mandate.summary.trim().is_empty() {
        return;
    }
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let session_id = format!("flint-worker-{}", worker.id);
    // Pre-register synchronously BEFORE spawning so an immediate cancel RPC always
    // sees and cancels this worker's session.
    ctx.tracked_worker_sessions
        .insert(worker.id.clone(), session_id.clone());
    let initial_view = ctx
        .worker_runtime
        .upsert_view(worker_summary_from_super_agent(
            &worker,
            Some(session_id.clone()),
        ));
    emit_worker_updated(&rt.events, &initial_view);

    handle.spawn(async move {
        let coord = ctx.build_coordinator();
        if !matches!(coord.begin_worker(&worker.id), Ok(true))
            || !ctx.tracked_worker_sessions.contains_key(&worker.id)
        {
            ctx.tracked_worker_sessions.remove(&worker.id);
            if let Some(view) = ctx.worker_runtime.set_status(
                &worker.id,
                "stopped",
                Some("Worker cancelled before launch".to_string()),
            ) {
                emit_worker_updated(&rt.events, &view);
            }
            ctx.tracked_worker_sessions.remove(&worker.id);
        let _ = coord.runtime_finished(&worker.id);
            return;
        }

        let assistant_ws =
            resolve_assistant_workspace_info(&rt.workspaces, &worker.lead_assistant_id).await;
        let assistant_ws_path = assistant_ws.as_ref().map(|ws| PathBuf::from(&ws.root_path));

        if is_worker_cancelled_or_inactive(&coord, &worker.id, &worker.mission_id)
            || !ctx.tracked_worker_sessions.contains_key(&worker.id)
        {
            ctx.tracked_worker_sessions.remove(&worker.id);
            if let Some(view) = ctx.worker_runtime.set_status(
                &worker.id,
                "stopped",
                Some("Worker cancelled before launch".to_string()),
            ) {
                emit_worker_updated(&rt.events, &view);
            }
            ctx.tracked_worker_sessions.remove(&worker.id);
        let _ = coord.runtime_finished(&worker.id);
            return;
        }

        // Resolve isolated Git worktree for write workers (`worker.uses_worktree`),
        // persisting `worktree_id`, `worktree_path`, and `branch` back into
        // `SuperAgentStore` before starting execution. Read-only workers (`!uses_worktree`)
        // never create a worktree and work cleanly on non-Git directories.
        let mut active_worktree: Option<IsolatedWorktreeHandle> = None;
        let target_dir: Option<String> = if worker.uses_worktree {
            let repo_root = workspace_path
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .or_else(|| {
                    coord
                        .store()
                        .get_mission(&worker.mission_id)
                        .ok()
                        .flatten()
                        .and_then(|m| m.workspace_path)
                        .map(|p| p.trim().to_string())
                        .filter(|p| !p.is_empty())
                });

            let existing_wt_path = worker
                .worktree_path
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());

            let worktree_res: Result<IsolatedWorktreeHandle, String> =
                if let Some(existing_path) = existing_wt_path {
                    match verify_isolated_worktree(
                        repo_root.as_deref(),
                        worker.worktree_id.as_deref(),
                        Some(existing_path),
                    )
                    .await
                    {
                        Ok((verified_root, entry)) => Ok(IsolatedWorktreeHandle {
                            worktree_id: worker
                                .worktree_id
                                .clone()
                                .unwrap_or_else(|| worker.id.clone()),
                            worktree_path: entry.path,
                            branch: worker
                                .branch
                                .clone()
                                .or(entry.branch)
                                .unwrap_or_default(),
                            base_ref: String::new(),
                            repo_root: verified_root,
                        }),
                        Err(err) => Err(err),
                    }
                } else if let Some(root) = repo_root {
                    let created = ctx
                        .worktrees
                        .create_isolated_worktree(&root, &worker.id, None, Some(&worker.title))
                        .await;
                    match created {
                        Ok(wt_handle) => {
                            let attach_res = {
                                let store_clone = coord.store().clone();
                                let wid = worker.id.clone();
                                let wt_id = wt_handle.worktree_id.clone();
                                let wt_path = wt_handle.worktree_path.clone();
                                let wt_branch = wt_handle.branch.clone();
                                tokio::task::spawn_blocking(move || {
                                    store_clone.attach_worker_worktree(
                                        &wid,
                                        &wt_id,
                                        &wt_path,
                                        Some(&wt_branch),
                                    )
                                })
                                .await
                                .map_err(|err| format!("Worktree attach task failed: {err}"))
                                .and_then(|res| res.map_err(|err| err.to_string()))
                            };
                            if let Err(attach_err) = attach_res {
                                let _ = ctx
                                    .worktrees
                                    .cleanup_worktree_with_id(
                                        &wt_handle.repo_root,
                                        &wt_handle.worktree_path,
                                        Some(&wt_handle.branch),
                                        Some(&wt_handle.worktree_id),
                                    )
                                    .await;
                                Err(attach_err)
                            } else {
                                // P1-06: Pin this worker attempt's Git baseline RIGHT AFTER
                                // its isolated worktree is created and before its first turn runs.
                                let wt_path_buf = PathBuf::from(&wt_handle.worktree_path);
                                if let Err(err) = coord
                                    .record_worker_baseline_snapshot(&worker.id, &wt_path_buf)
                                {
                                    log::warn!(
                                        "Super-Agent failed to pin baseline snapshot for worker {} in {}: {err:#}",
                                        worker.id,
                                        wt_handle.worktree_path
                                    );
                                }
                                Ok(wt_handle)
                            }
                        }
                        Err(err) => Err(err),
                    }
                } else {
                    Err(
                        "Write worker requires a Git project workspace path to create an isolated worktree"
                            .to_string(),
                    )
                };

            match worktree_res {
                Ok(wt_handle) => {
                    if is_worker_cancelled_or_inactive(&coord, &worker.id, &worker.mission_id)
                        || !ctx.tracked_worker_sessions.contains_key(&worker.id)
                    {
                        ctx.tracked_worker_sessions.remove(&worker.id);
                        let _ = ctx
                            .worktrees
                            .cleanup_worktree_with_id(
                                &wt_handle.repo_root,
                                &wt_handle.worktree_path,
                                Some(&wt_handle.branch),
                                Some(&wt_handle.worktree_id),
                            )
                            .await;
                        if let Some(view) = ctx.worker_runtime.set_status(
                            &worker.id,
                            "stopped",
                            Some("Worker cancelled during worktree setup".to_string()),
                        ) {
                            emit_worker_updated(&rt.events, &view);
                        }
                        ctx.tracked_worker_sessions.remove(&worker.id);
        let _ = coord.runtime_finished(&worker.id);
                        return;
                    }
                    if let Some(view) = ctx
                        .worker_runtime
                        .attach_worktree(&worker.id, wt_handle.clone())
                    {
                        emit_worker_updated(&rt.events, &view);
                    }
                    rt.events.emit(
                        SUPER_AGENT_UPDATED_EVENT,
                        json!({
                            "workerId": worker.id,
                            "missionId": worker.mission_id,
                            "worktreeId": wt_handle.worktree_id,
                            "worktreePath": wt_handle.worktree_path,
                            "branch": wt_handle.branch,
                        }),
                    );
                    let dir = wt_handle.worktree_path.clone();
                    active_worktree = Some(wt_handle);
                    Some(dir)
                }
                Err(err) => {
                    ctx.tracked_worker_sessions.remove(&worker.id);
                    let _ = coord.settle_worker_exit(
                        &worker.id,
                        WorkerRunStatus::Failed,
                        format!("Isolated worktree setup failed: {err}"),
                    );
                    if let Some(view) = ctx.worker_runtime.set_status(
                        &worker.id,
                        "failed",
                        Some(format!("Isolated worktree setup failed: {err}")),
                    ) {
                        emit_worker_updated(&rt.events, &view);
                    }
                    ctx.tracked_worker_sessions.remove(&worker.id);
        let _ = coord.runtime_finished(&worker.id);
                    rt.events.emit(
                        SUPER_AGENT_UPDATED_EVENT,
                        json!({
                            "workerId": worker.id,
                            "missionId": worker.mission_id,
                        }),
                    );
                    return;
                }
            }
        } else {
            let resolved_dir = workspace_path
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .or_else(|| assistant_ws.as_ref().map(|ws| ws.root_path.clone()));
            // P1-05: When a non-worktree restricted worker falls back to the assistant
            // workspace root, pin its baseline against that ACTUAL execution root.
            if mandate_requires_write_scope_audit(&worker.mandate) {
                if let Some(ref dir) = resolved_dir {
                    let dir_path = PathBuf::from(dir);
                    if is_git_workspace_dir(&dir_path) {
                        if let Err(err) =
                            coord.record_worker_baseline_snapshot(&worker.id, &dir_path)
                        {
                            log::warn!(
                                "Super-Agent failed to pin baseline snapshot for non-worktree worker {} in {}: {err:#}",
                                worker.id,
                                dir
                            );
                        }
                    }
                }
            }
            resolved_dir
        };

        if let Some(view) = ctx.worker_runtime.set_status(&worker.id, "working", None) {
            emit_worker_updated(&rt.events, &view);
        }

        let prompt = worker.mandate.execution_prompt();
        let effective_engine = if worker.engine.trim().is_empty()
            || worker.engine.eq_ignore_ascii_case("readonly")
        {
            let configured = assistant_ws
                .as_ref()
                .and_then(crate::acp_bridge::DaemonAcpBridge::external_acp_harness_id)
                .map(|client| format!("acp:{client}"));
            coord
                .inherited_worker_engine(&worker.lead_assistant_id, configured.as_deref())
                .unwrap_or_else(|_| worker.engine.clone())
        } else {
            worker.engine.clone()
        };
        let acp_client_id = effective_engine
            .strip_prefix("acp:")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);

        let turn_id = format!("wrk_turn_{}", &Uuid::new_v4().simple().to_string()[..12]);
        let turn_res: Result<String, String> = if let Some(client_id) = acp_client_id {
            if is_worker_cancelled_or_inactive(&coord, &worker.id, &worker.mission_id)
                || !ctx.tracked_worker_sessions.contains_key(&worker.id)
            {
                Err("cancelled".to_string())
            } else {
                let res = rt
                    .acp_bridge
                    .run_delegated_acp_turn(
                        crate::acp_bridge::DelegatedAcpTurnRequest {
                            client_id,
                            session_id: session_id.clone(),
                            turn_id,
                            prompt,
                            original_prompt: Some(worker.mandate.goal.clone()),
                            assistant_workspace: assistant_ws.clone(),
                            workspace_id: None,
                            workspace_path: target_dir.clone(),
                            model_id: worker.mandate.model_id.clone(),
                            profile_dir: assistant_ws
                                .as_ref()
                                .and_then(|ws| ws.harness_profile_dir.clone()),
                            reasoning_preset: worker.mandate.effective_reasoning_effort(),
                            fast_mode: worker.mandate.effective_fast_mode(),
                            session_name: Some(worker.title.clone()),
                            timeout_seconds: None,
                            permission_ceiling: Some(if worker.mandate.readonly {
                                openbitfun_acp::client::AcpClientPermissionMode::ReadOnly
                            } else { openbitfun_acp::client::AcpClientPermissionMode::AllowOnce }),
                            is_worker_session: true,
                        },
                        &rt.workspaces,
                        &rt.events,
                    )
                    .await;
                if let Ok(ref text) = res {
                    ctx.worker_runtime.append_transcript(&worker.id, text);
                }
                res
            }
        } else {
            let mut rx = rt.events.subscribe();
            let open_req = crate::kernel::OpenKernelSessionRequest {
                session_id: session_id.clone(),
                workspace_path: target_dir.clone(),
                workspace_id: assistant_ws.as_ref().map(|ws| ws.id.clone()),
                remote_connection_id: None,
                preset_id: Some(if worker.mandate.readonly {
                    "research".to_string()
                } else {
                    worker
                        .mandate
                        .effective_preset_id()
                        .map(|p| crate::kernel::map_agent_type_to_preset(&p))
                        .unwrap_or_else(|| {
                            map_worker_template_to_preset(&worker.template_id).to_string()
                        })
                }),
                model_id: worker.mandate.model_id.clone(),
                reasoning_effort: worker.mandate.effective_reasoning_effort(),
                service_tier: worker.mandate.effective_service_tier(),
                permission_policy: Some(if worker.mandate.readonly {
                    "read_only".to_string()
                } else {
                    "full_access".to_string()
                }),
                assistant_id: Some(worker.lead_assistant_id.clone()),
                is_assistant_workspace: Some(false),
                inject_chief_context: Some(false),
                legacy_session_dir: None,
            };

            async {
                rt.kernel.open_delegated_session(open_req, rt.events.clone(), assistant_ws_path.as_deref()).await?;
                if is_worker_cancelled_or_inactive(&coord, &worker.id, &worker.mission_id)
                    || !ctx.tracked_worker_sessions.contains_key(&worker.id)
                {
                    return Err("cancelled".to_string());
                }
                rt.kernel.prepare_turn_context(
                    &session_id,
                    crate::kernel::TurnStartMetadata {
                        user_input: prompt.clone(),
                        original_user_input: Some(worker.mandate.goal.clone()),
                        user_message_metadata: Some(json!({ "sessionRelationship": { "kind": "subagent" } })),
                        workspace_path: target_dir.clone(),
                        workspace_id: assistant_ws.as_ref().map(|ws| ws.id.clone()),
                        remote_connection_id: None,
                    },
                );
                rt.kernel.submit_turn_with_id(
                    &session_id,
                    Some(turn_id.clone()),
                    prompt,
                    Vec::new(),
                )?;
                let mut activity = TurnActivity::new(
                    &coord,
                    &rt.events,
                    ActivityRun::Worker(&worker),
                    &session_id,
                    &turn_id,
                    false,
                );
                let result = activity
                    .wait_for_kernel(&rt.kernel, &mut rx, Some((&ctx.worker_runtime, &worker.id)))
                    .await;
                activity.flush().await;
                result
            }
            .await
        };

        // Reclassify standalone fatal provider/quota error banners (e.g. Antigravity
        // `⚠ Individual quota reached...`) as failures rather than succeeded handoffs.
        let turn_res = match turn_res {
            Ok(output)
                if flint_super_agent::detect_terminal_provider_error(&output).is_some() =>
            {
                Err(output)
            }
            other => other,
        };

        // P0-02: Keep `tracked_worker_sessions` alive across `record_worker_handoff`
        // so verify-gate authorization can inspect the worker's live session permission
        // policy before closing/detaching the worker session.
        rt.kernel.close_session(&session_id);

        let current_record = coord.store().get_worker(&worker.id).ok().flatten();
        let still_active = current_record
            .as_ref()
            .is_some_and(|w| w.status.is_active_execution());

        if still_active {
            let mut files_changed = Vec::new();
            let mut diff_stats: Option<String> = None;

            if let Some(ref wt) = active_worktree {
                let base_ref = (!wt.base_ref.is_empty()).then_some(wt.base_ref.as_str());
                if let Ok((files, stats)) = inspect_worktree_diff(&wt.worktree_path, base_ref).await
                {
                    files_changed = files;
                    if !stats.trim().is_empty() {
                        diff_stats = Some(stats);
                    }
                }
            }

            let handoff = match turn_res {
                Ok(output) => {
                    // N05: Auto-commit failure must block handoff and preserve the worktree;
                    // never warn and proceed to merge a stale source_oid.
                    let commit_failure = if let Some(ref wt) = active_worktree {
                        commit_dirty_worktree_changes(
                            &wt.worktree_path,
                            &format!("flint(worker): {}", worker.title),
                        )
                        .await
                        .err()
                    } else {
                        None
                    };
                    if let Some(commit_err) = commit_failure {
                        let msg = format!(
                            "Auto-commit failed before handoff; worktree preserved for inspection: {commit_err}"
                        );
                        log::error!(
                            "Super-Agent worker {} auto-commit failed before handoff: {commit_err}",
                            worker.id
                        );
                        WorkerHandoff {
                            worker_id: worker.id.clone(),
                            mission_id: worker.mission_id.clone(),
                            lead_assistant_id: worker.lead_assistant_id.clone(),
                            engine: worker.engine.clone(),
                            outcome: Some(HandoffOutcome::Failed),
                            summary: msg,
                            files_changed,
                            diff_stats,
                            ..Default::default()
                        }
                    } else {
                        let summary = if output.trim().is_empty() {
                            format!("Completed worker task: {}", worker.title)
                        } else {
                            output
                        };
                        WorkerHandoff {
                            worker_id: worker.id.clone(),
                            mission_id: worker.mission_id.clone(),
                            lead_assistant_id: worker.lead_assistant_id.clone(),
                            engine: worker.engine.clone(),
                            outcome: Some(HandoffOutcome::Succeeded),
                            summary,
                            files_changed,
                            diff_stats,
                            ..Default::default()
                        }
                    }
                }
                Err(err) if err == "cancelled" => {
                    if let Some(ref wt) = active_worktree {
                        let _ = ctx
                            .worktrees
                            .cleanup_worktree_with_id(
                                &wt.repo_root,
                                &wt.worktree_path,
                                Some(&wt.branch),
                                Some(&wt.worktree_id),
                            )
                            .await;
                    }
                    WorkerHandoff {
                        worker_id: worker.id.clone(),
                        mission_id: worker.mission_id.clone(),
                        lead_assistant_id: worker.lead_assistant_id.clone(),
                        engine: worker.engine.clone(),
                        outcome: Some(HandoffOutcome::Rejected),
                        summary: "Worker execution cancelled".to_string(),
                        ..Default::default()
                    }
                }
                Err(err) => WorkerHandoff {
                    worker_id: worker.id.clone(),
                    mission_id: worker.mission_id.clone(),
                    lead_assistant_id: worker.lead_assistant_id.clone(),
                    engine: worker.engine.clone(),
                    outcome: Some(HandoffOutcome::Failed),
                    summary: err,
                    files_changed,
                    diff_stats,
                    ..Default::default()
                },
            };
            // N13: Publish worker status ONLY AFTER `record_worker_handoff` persists
            // the gated outcome so UI/observers never see a premature `completed`.
            let handoff_summary = handoff.summary.clone();
            match coord
                .record_worker_handoff(handoff, assistant_ws_path.as_deref())
                .await
            {
                Ok(approval) => {
                    let persisted_status = coord
                        .store()
                        .get_worker(&worker.id)
                        .ok()
                        .flatten()
                        .map(|w| crate::worktree_runtime::worker_run_status_to_wire(w.status))
                        .unwrap_or("failed");
                    if let Some(view) = ctx.worker_runtime.set_status(
                        &worker.id,
                        persisted_status,
                        Some(approval.summary.clone()),
                    ) {
                        emit_worker_updated(&rt.events, &view);
                    }
                }
                Err(err) => {
                    let msg = format!("Handoff settlement failed: {err}");
                    let _ = coord.settle_worker_exit(
                        &worker.id,
                        WorkerRunStatus::Failed,
                        msg.clone(),
                    );
                    if let Some(view) = ctx.worker_runtime.set_status(
                        &worker.id,
                        "failed",
                        Some(if msg.trim().is_empty() { handoff_summary } else { msg }),
                    ) {
                        emit_worker_updated(&rt.events, &view);
                    }
                }
            }
        } else {
            if let Some(ref wt) = active_worktree {
                let is_stopped = current_record
                    .as_ref()
                    .is_none_or(|w| w.status == WorkerRunStatus::Stopped);
                if is_stopped {
                    let _ = ctx
                        .worktrees
                        .cleanup_worktree_with_id(
                            &wt.repo_root,
                            &wt.worktree_path,
                            Some(&wt.branch),
                            Some(&wt.worktree_id),
                        )
                        .await;
                }
            }
            let terminal_status = current_record
                .as_ref()
                .map(|w| crate::worktree_runtime::worker_run_status_to_wire(w.status))
                .unwrap_or("stopped");
            if let Some(view) = ctx
                .worker_runtime
                .set_status(&worker.id, terminal_status, None)
            {
                emit_worker_updated(&rt.events, &view);
            }
        }
        ctx.tracked_worker_sessions.remove(&worker.id);
        let _ = coord.runtime_finished(&worker.id);
        rt.events.emit(
            SUPER_AGENT_UPDATED_EVENT,
            json!({
                "workerId": worker.id,
                "missionId": worker.mission_id,
            }),
        );
    });
}

fn settle_delegation(
    ctx: &SuperAgentRuntimeCtx,
    rt: &NativeRuntimeHandles,
    coord: &SuperAgentCoordinator,
    delegation: &DelegationRecord,
    status: DelegationStatus,
    report: &str,
) -> bool {
    let effective_status = status;
    let effective_report = report.to_string();

    // Ensure any cached pre-run GitTreeSnapshot is persisted before entering the
    // single authoritative gated settlement path (P0-01 + P0-02 + P1-05).
    let resolved_ws = ctx
        .delegation_mandates
        .get(&delegation.delegation_id)
        .and_then(|entry| entry.value().0.clone());
    if effective_status == DelegationStatus::Completed {
        if let Some(snap) = ctx
            .delegation_baselines
            .get(&delegation.delegation_id)
            .map(|entry| entry.value().clone())
        {
            if let Err(err) = coord
                .store()
                .set_mission_baseline_snapshot(&delegation.mission_id, &snap)
            {
                // P1-05: Never proceed with a stale DB baseline when syncing fails.
                log::warn!(
                    "Super-Agent failed to persist cached baseline for mission {}: {err:#}",
                    delegation.mission_id
                );
                let _ = coord
                    .store()
                    .clear_mission_baseline_snapshot(&delegation.mission_id);
            }
        }
    }

    // `Completed` is gated on wake jobs, fail-closed write-scope audit,
    // verify-gate checks (+ post-verify write-scope audit), and atomic review
    // send-back inside `settle_delegation_turn_with_workspace`.
    let settlement = coord.settle_delegation_turn_with_workspace(
        &delegation.delegation_id,
        effective_status,
        Some(&effective_report),
        resolved_ws.as_deref(),
    );
    match settlement {
        Ok(DelegationSettlement::DeferredToBackgroundJobs { job_ids }) => {
            log::info!(
                "Delegation {} deferred; session waits on wake/verify job(s) {job_ids:?}",
                delegation.delegation_id
            );
            let waiting_note =
                flint_super_agent::deferred_waiting_report(Some(&effective_report), &job_ids);
            if let Some(view) = ctx
                .worker_runtime
                .set_status(&delegation.delegation_id, "waiting", Some(waiting_note))
            {
                emit_worker_updated(&rt.events, &view);
            }
            rt.events.emit(
                SUPER_AGENT_UPDATED_EVENT,
                json!({
                    "delegationId": delegation.delegation_id,
                    "missionId": delegation.mission_id,
                    "status": "waiting",
                    "waitingJobIds": job_ids,
                }),
            );
            true
        }
        Ok(DelegationSettlement::Settled) => {
            let latest = coord
                .store()
                .get_delegation(&delegation.delegation_id)
                .ok()
                .flatten();
            let actual_status = latest
                .as_ref()
                .map(|d| d.status)
                .unwrap_or(effective_status);
            let actual_report = latest
                .and_then(|d| d.last_report)
                .unwrap_or_else(|| effective_report.clone());
            // Keep baseline/mandate caches alive while waiting on verify-gate or repair rounds.
            if !matches!(actual_status, DelegationStatus::Waiting | DelegationStatus::Running) {
                clear_delegation_runtime_caches(ctx, &delegation.delegation_id);
            }
            let wire_status = crate::worktree_runtime::delegation_status_to_wire(actual_status);
            if let Some(view) = ctx.worker_runtime.set_status(
                &delegation.delegation_id,
                wire_status,
                Some(actual_report),
            ) {
                emit_worker_updated(&rt.events, &view);
            }
            rt.events.emit(
                SUPER_AGENT_UPDATED_EVENT,
                json!({
                    "delegationId": delegation.delegation_id,
                    "missionId": delegation.mission_id,
                    "status": actual_status.as_str(),
                }),
            );
            if matches!(
                actual_status,
                DelegationStatus::Completed | DelegationStatus::Failed
            ) {
                crate::chief_delivery::schedule_chief_delivery(
                    coord.store().clone(),
                    rt.delivery_router.clone(),
                    Arc::clone(&rt.sessions),
                    rt.events.clone(),
                    delegation.delegation_id.clone(),
                    delegation.mission_id.clone(),
                );
            }
            true
        }
        Err(err) => {
            // P1-11: Emit the TRUE persisted status instead of letting callers
            // broadcast a fake `Completed` event when verify-gate startup or
            // settlement failed.
            let latest = coord
                .store()
                .get_delegation(&delegation.delegation_id)
                .ok()
                .flatten();
            let actual_status = latest
                .as_ref()
                .map(|d| d.status)
                .unwrap_or(DelegationStatus::Failed);
            let actual_report = latest
                .and_then(|d| d.last_report)
                .unwrap_or_else(|| format!("Settlement failed: {err}"));
            if !matches!(actual_status, DelegationStatus::Waiting | DelegationStatus::Running) {
                clear_delegation_runtime_caches(ctx, &delegation.delegation_id);
            }
            let wire_status = crate::worktree_runtime::delegation_status_to_wire(actual_status);
            if let Some(view) = ctx.worker_runtime.set_status(
                &delegation.delegation_id,
                wire_status,
                Some(actual_report),
            ) {
                emit_worker_updated(&rt.events, &view);
            }
            rt.events.emit(
                SUPER_AGENT_UPDATED_EVENT,
                json!({
                    "delegationId": delegation.delegation_id,
                    "missionId": delegation.mission_id,
                    "status": actual_status.as_str(),
                    "error": err.to_string(),
                }),
            );
            crate::chief_delivery::log_delivery(
                &delegation.delegation_id,
                &delegation.mission_id,
                "",
                "failed",
                "",
                "transition_failed",
            );
            true
        }
    }
}

fn spawn_daemon_delegation(
    ctx: SuperAgentRuntimeCtx,
    delegation: DelegationRecord,
    workspace_path: Option<String>,
    mandate: WorkerMandate,
) {
    let Some(rt) = ctx.get_runtime() else {
        return;
    };
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let provisional_session_id = if mandate.session_policy == Some(SessionReusePolicy::New) {
        format!(
            "flint-delegation-{}-{}",
            delegation.delegation_id,
            &Uuid::new_v4().simple().to_string()[..8]
        )
    } else {
        mandate
            .target_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| {
                format!(
                    "flint-delegation-{}-{}",
                    delegation.delegation_id,
                    &Uuid::new_v4().simple().to_string()[..8]
                )
            })
    };
    // Pre-register synchronously BEFORE spawning so an immediate cancel RPC always
    // sees and cancels this delegation before any turn starts. Record the attempt
    // generation FIRST so stale cleanup from an earlier send-back sees the mismatch
    // and never deletes this attempt's reused-session registration (N21).
    let my_attempt_id = ctx
        .super_agent_store
        .get_mission(&delegation.mission_id)
        .ok()
        .flatten()
        .and_then(|m| m.verify_attempt_id);
    ctx.tracked_delegation_attempts.insert(
        delegation.delegation_id.clone(),
        (provisional_session_id.clone(), my_attempt_id.clone()),
    );
    ctx.tracked_delegation_sessions
        .insert(delegation.delegation_id.clone(), provisional_session_id.clone());
    let initial_dlg_view = ctx
        .worker_runtime
        .upsert_view(worker_summary_from_delegation(
            &delegation,
            Some(provisional_session_id.clone()),
        ));
    emit_worker_updated(&rt.events, &initial_dlg_view);

    handle.spawn(async move {
        let coord = ctx.build_coordinator();
        if is_delegation_cancelled_or_terminal(
            &coord,
            &delegation.delegation_id,
            &delegation.mission_id,
        ) || !ctx
            .tracked_delegation_sessions
            .contains_key(&delegation.delegation_id)
        {
            remove_delegation_tracking_if_attempt_matches(
                &ctx,
                &delegation.delegation_id,
                &provisional_session_id,
                &my_attempt_id,
            );
            return;
        }

        let assistant_ws =
            resolve_assistant_workspace_info(&rt.workspaces, &delegation.target_assistant_id)
                .await;
        let (session_id, reused_meta) = match resolve_delegation_session(
            &rt,
            assistant_ws.as_ref(),
            &delegation,
            workspace_path.as_deref(),
            &mandate,
        )
        .await
        {
            Ok(resolved) => resolved,
            Err(err) => {
                remove_delegation_tracking_if_attempt_matches(
                    &ctx,
                    &delegation.delegation_id,
                    &provisional_session_id,
                    &my_attempt_id,
                );
                settle_delegation(&ctx, &rt, &coord, &delegation, DelegationStatus::Failed, &err);
                if let Some(view) = ctx.worker_runtime.set_status(
                    &delegation.delegation_id,
                    crate::worktree_runtime::delegation_status_to_wire(DelegationStatus::Failed),
                    Some(err),
                ) {
                    emit_worker_updated(&rt.events, &view);
                }
                rt.events.emit(
                    SUPER_AGENT_UPDATED_EVENT,
                    json!({
                        "delegationId": delegation.delegation_id,
                        "missionId": delegation.mission_id,
                        "status": DelegationStatus::Failed.as_str(),
                    }),
                );
                return;
            }
        };

        if is_delegation_cancelled_or_terminal(
            &coord,
            &delegation.delegation_id,
            &delegation.mission_id,
        ) || !ctx
            .tracked_delegation_sessions
            .contains_key(&delegation.delegation_id)
        {
            remove_delegation_tracking_if_attempt_matches(
                &ctx,
                &delegation.delegation_id,
                &provisional_session_id,
                &my_attempt_id,
            );
            return;
        }

        ctx.tracked_delegation_attempts.insert(
            delegation.delegation_id.clone(),
            (session_id.clone(), my_attempt_id.clone()),
        );
        ctx.tracked_delegation_sessions
            .insert(delegation.delegation_id.clone(), session_id.clone());

        let target_ws_id = assistant_ws
            .as_ref()
            .map(|ws| ws.id.clone())
            .unwrap_or_else(|| delegation.target_assistant_id.clone());
        let target_dir = workspace_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or_else(|| assistant_ws.as_ref().map(|ws| ws.root_path.clone()));
        let turn_id = format!("dlg_turn_{}", &Uuid::new_v4().simple().to_string()[..12]);
        let reused_session = reused_meta.is_some();
        let acp_client_id = resolve_delegation_acp_client_id(
            &session_id, reused_meta.as_ref(), assistant_ws.as_ref(), delegation.engine.as_deref(),
        );
        let execution = resolve_native_selection(reused_meta.as_ref(), &mandate);
        let engine_label = acp_client_id
            .as_ref()
            .map(|id| format!("acp:{id}"))
            .unwrap_or_else(|| execution.preset.clone());

        let _ = coord.store().bind_delegation(
            &delegation.delegation_id,
            DelegationBinding {
                target_workspace_id: &target_ws_id,
                project_workspace_id: delegation.project_workspace_id.as_deref(),
                session_id: &session_id,
                turn_id: &turn_id,
                engine: &engine_label,
                reused_session,
            },
        );
        if !matches!(
            coord.transition_delegation(
                &delegation.delegation_id,
                DelegationStatus::Running,
                None,
            ),
            Ok(true)
        ) || is_delegation_cancelled_or_terminal(
            &coord,
            &delegation.delegation_id,
            &delegation.mission_id,
        ) || !ctx
            .tracked_delegation_sessions
            .contains_key(&delegation.delegation_id)
        {
            remove_delegation_tracking_if_attempt_matches(
                &ctx,
                &delegation.delegation_id,
                &session_id,
                &my_attempt_id,
            );
            return;
        }
        rt.events.emit(
            SUPER_AGENT_UPDATED_EVENT,
            json!({
                "delegationId": delegation.delegation_id,
                "missionId": delegation.mission_id,
                "sessionId": session_id,
            }),
        );
        ctx.worker_runtime
            .set_session_id(&delegation.delegation_id, session_id.clone());
        if let Some(view) =
            ctx.worker_runtime
                .set_status(&delegation.delegation_id, "working", None)
        {
            emit_worker_updated(&rt.events, &view);
        }

        // Capture pre-run GitTreeSnapshot baseline using the SAME resolved execution
        // root (`target_dir`) that the delegated turn runs in (P1-05).
        capture_delegation_write_scope_baseline(
            &ctx,
            &coord,
            &delegation,
            target_dir.as_deref(),
            &mandate,
        );

        let prompt = mandate.execution_prompt();
        let mut activity = TurnActivity::new(
            &coord,
            &rt.events,
            ActivityRun::Delegation(&delegation),
            &session_id,
            &turn_id,
            acp_client_id.is_some(),
        );

        let turn_res: Result<String, String> = if let Some(client_id) = acp_client_id {
            if is_delegation_cancelled_or_terminal(
                &coord,
                &delegation.delegation_id,
                &delegation.mission_id,
            ) || !ctx
                .tracked_delegation_sessions
                .contains_key(&delegation.delegation_id)
            {
                Err("cancelled".to_string())
            } else {
                let turn = rt.acp_bridge.run_delegated_acp_turn(
                    crate::acp_bridge::DelegatedAcpTurnRequest {
                        client_id,
                        session_id: session_id.clone(),
                        turn_id: turn_id.clone(),
                        prompt,
                        original_prompt: Some(mandate.goal.clone()),
                        assistant_workspace: assistant_ws.clone(),
                        workspace_id: assistant_ws.as_ref().map(|ws| ws.id.clone()),
                        workspace_path: target_dir.clone(),
                        model_id: mandate.model_id.clone(),
                        profile_dir: assistant_ws
                            .as_ref()
                            .and_then(|ws| ws.harness_profile_dir.clone()),
                        reasoning_preset: mandate.effective_reasoning_effort(),
                        fast_mode: mandate.effective_fast_mode(),
                        session_name: Some(delegation.title.clone()),
                        timeout_seconds: None,
                        permission_ceiling: Some(if mandate.readonly {
                            openbitfun_acp::client::AcpClientPermissionMode::ReadOnly
                        } else { openbitfun_acp::client::AcpClientPermissionMode::AllowOnce }),
                        is_worker_session: false,
                    },
                    &rt.workspaces,
                    &rt.events,
                );
                activity.wait_for_acp(turn).await
            }
        } else {
            let ws_id = assistant_ws.as_ref().map(|ws| ws.id.as_str());
            let owner = assistant_ws.as_ref().map(|ws| ws.root_path.as_str()).or(target_dir.as_deref());
            let mut rx = rt.events.subscribe();
            async {
                if is_delegation_cancelled_or_terminal(
                    &coord,
                    &delegation.delegation_id,
                    &delegation.mission_id,
                ) || !ctx
                    .tracked_delegation_sessions
                    .contains_key(&delegation.delegation_id)
                {
                    return Err("cancelled".to_string());
                }
                let legacy_dir = if reused_session {
                    Some(rt.sessions.resolve_storage_directory(ws_id, owner, Some(&session_id)).await?)
                } else { None };
                let open_req = crate::kernel::OpenKernelSessionRequest {
                    session_id: session_id.clone(),
                    workspace_path: target_dir.clone(),
                    workspace_id: ws_id.map(str::to_owned),
                    permission_policy: Some(if mandate.readonly { "read_only" } else { "full_access" }.into()),
                    assistant_id: Some(delegation.target_assistant_id.clone()),
                    is_assistant_workspace: Some(workspace_path.is_none() && assistant_ws.is_some()),
                    inject_chief_context: Some(false),
                    legacy_session_dir: legacy_dir.as_ref().map(|p| p.to_string_lossy().into_owned()),
                    ..execution.open_fields()
                };
                let applied = rt
                    .kernel
                    .open_delegated_session(
                        open_req,
                        rt.events.clone(),
                        assistant_ws.as_ref().map(|ws| Path::new(&ws.root_path)),
                    )
                    .await?;
                if legacy_dir.is_some() {
                    if crate::kernel::NativeExecutionSelection::from_metadata(reused_meta.as_ref())
                        != applied
                    {
                        persist_reused_native_selection(
                            &rt.sessions,
                            &rt.events,
                            ws_id,
                            owner,
                            &session_id,
                            &applied,
                        )
                        .await?;
                    }
                } else {
                    persist_new_session_record(
                        &rt.sessions,
                        &rt.events,
                        &session_id,
                        &delegation.title,
                        &applied.preset,
                        applied.model.as_deref(),
                        applied.reasoning.as_deref(),
                        applied.tier.as_deref(),
                        ws_id,
                        owner,
                        delegation.project_workspace_id.as_deref(),
                        workspace_path.as_deref(),
                        None,
                        None,
                    )
                    .await?;
                }
                if is_delegation_cancelled_or_terminal(
                    &coord,
                    &delegation.delegation_id,
                    &delegation.mission_id,
                ) || !ctx
                    .tracked_delegation_sessions
                    .contains_key(&delegation.delegation_id)
                {
                    rt.kernel.close_session(&session_id);
                    return Err("cancelled".to_string());
                }
                rt.kernel.prepare_turn_context(
                    &session_id,
                    crate::kernel::TurnStartMetadata {
                        user_input: prompt.clone(),
                        original_user_input: Some(mandate.goal.clone()),
                        user_message_metadata: None,
                        workspace_path: target_dir.clone(),
                        workspace_id: assistant_ws.as_ref().map(|ws| ws.id.clone()),
                        remote_connection_id: None,
                    },
                );
                rt.kernel.submit_turn_with_id(
                    &session_id,
                    Some(turn_id.clone()),
                    prompt,
                    Vec::new(),
                )?;
                activity
                    .wait_for_kernel(
                        &rt.kernel,
                        &mut rx,
                        Some((&ctx.worker_runtime, &delegation.delegation_id)),
                    )
                    .await
            }
            .await
        };
        activity.flush().await;

        remove_delegation_tracking_if_attempt_matches(
            &ctx,
            &delegation.delegation_id,
            &session_id,
            &my_attempt_id,
        );

        if is_delegation_cancelled_or_terminal(
            &coord,
            &delegation.delegation_id,
            &delegation.mission_id,
        ) {
            return;
        }

        let (final_status, report) = match turn_res {
            Ok(output)
                if flint_super_agent::detect_terminal_provider_error(&output).is_some() =>
            {
                (DelegationStatus::Failed, output)
            }
            Ok(output) => (
                DelegationStatus::Completed,
                if output.trim().is_empty() {
                    format!("Completed delegation: {}", delegation.title)
                } else {
                    output
                },
            ),
            Err(err) if err == "cancelled" => (
                DelegationStatus::Cancelled,
                "Delegation cancelled".to_string(),
            ),
            Err(err) => (DelegationStatus::Failed, err),
        };
        if !settle_delegation(&ctx, &rt, &coord, &delegation, final_status, &report) {
            let wire_status = crate::worktree_runtime::delegation_status_to_wire(final_status);
            if let Some(view) =
                ctx.worker_runtime
                    .set_status(&delegation.delegation_id, wire_status, Some(report))
            {
                emit_worker_updated(&rt.events, &view);
            }
            rt.events.emit(
                SUPER_AGENT_UPDATED_EVENT,
                json!({
                    "delegationId": delegation.delegation_id,
                    "missionId": delegation.mission_id,
                    "status": final_status.as_str(),
                }),
            );
        }
    });
}

// ============================================================================
// FlintNativeStore
// ============================================================================

/// Project memory follows the execution workspace; assistant memory follows
/// the catalog's persona root even when the two live on different volumes.
fn memory_view_roots(
    mut roots: MemoryRoots,
    project: Option<&Path>,
    assistant: Option<&Path>,
    session: Option<&str>,
) -> MemoryRoots {
    if let Some(path) = project {
        roots = roots.with_project(
            path.join(flint_host_paths::hidden_data_directory())
                .join("memory"),
            path,
        );
    }
    if let Some(path) = assistant {
        roots = roots.with_assistant(path);
    }
    if let Some(id) = session.map(str::trim).filter(|id| !id.is_empty()) {
        let dir = roots
            .global_root
            .join("sessions")
            .join(sanitize_path_component(id));
        roots = roots.with_session(dir);
    }
    roots
}

/// Unified zero-Tauri store backing Memory 2.0, Durable Items, Super-Agent
/// L2 Chief, Automations, Cron Jobs, Background Jobs, and Sparks.
pub struct FlintNativeStore {
    base_dir: PathBuf,
    product_home_dir: PathBuf,
    memory_roots: MemoryRoots,
    workspace_store: std::sync::OnceLock<Arc<crate::workspace::WorkspaceStore>>,
    items_store: ItemStore,
    super_agent_store: SuperAgentStore,
    super_agent_chief_root: PathBuf,
    super_agent_credential_dir: PathBuf,
    worktrees: DaemonWorktreeManager,
    worker_runtime: Arc<DaemonWorkerRuntime>,
    automations_path: PathBuf,
    automations_state: Mutex<AutomationsPersistedState>,
    automations_io_lock: Mutex<()>,
    cron_path: PathBuf,
    cron_state: Arc<Mutex<CronJobsFile>>,
    cron_io_lock: Arc<Mutex<()>>,
    bg_jobs_dir: PathBuf,
    sparks_dir: PathBuf,
    token_usage_store: std::sync::OnceLock<Arc<crate::ai_tools::AiToolsStore>>,
    runtime: Arc<StdMutex<Option<NativeRuntimeHandles>>>,
    tracked_worker_sessions: Arc<DashMap<String, String>>,
    tracked_delegation_sessions: Arc<DashMap<String, String>>,
    tracked_delegation_attempts: Arc<DashMap<String, (String, Option<String>)>>,
    delegation_baselines: Arc<DashMap<String, GitTreeSnapshot>>,
    delegation_mandates: Arc<DashMap<String, (Option<String>, WorkerMandate)>>,
    scheduler_wakeup: Arc<Notify>,
    scheduler_started: AtomicBool,
    scheduler_shutdown: Arc<AtomicBool>,
    scheduler_handle: StdMutex<Option<JoinHandle<()>>>,
    supervisor_started: AtomicBool,
    supervisor_shutdown: Arc<AtomicBool>,
    supervisor_handle: StdMutex<Option<JoinHandle<()>>>,
}

impl Drop for FlintNativeStore {
    fn drop(&mut self) {
        self.shutdown_background_scheduler();
    }
}

impl FlintNativeStore {
    #[allow(clippy::too_many_arguments)]
    fn with_explicit_paths(
        base_dir: PathBuf,
        product_home_dir: PathBuf,
        memory_home: PathBuf,
        credential_dir: PathBuf,
        items_db_path: PathBuf,
        super_agent_db_path: PathBuf,
        automations_path: PathBuf,
        cron_path: PathBuf,
        bg_jobs_dir: PathBuf,
        sparks_dir: PathBuf,
    ) -> Self {
        let memory_roots =
            MemoryRoots::new(memory_home.clone()).with_credential_dir(credential_dir.clone());
        let items_store = ItemStore::at(items_db_path);
        let super_agent_store = SuperAgentStore::at(super_agent_db_path);
        let super_agent_chief_root = memory_home.join("chief");
        let current_ms = now_ms();
        let mut automations_state =
            load_json_or_default::<AutomationsPersistedState>(&automations_path, "automations");
        automations_state.prune_bounds();
        for automation in &mut automations_state.automations {
            if automation.enabled && automation.next_run_at_ms.is_none() {
                match &automation.trigger {
                    AutomationTrigger::Schedule { schedule, .. } => {
                        let one_shot_ran = matches!(schedule, CronSchedule::At { .. })
                            && automation.last_run_at_ms.is_some();
                        if !one_shot_ran {
                            automation.next_run_at_ms =
                                compute_next_run_at_ms(schedule, current_ms);
                        }
                    }
                    AutomationTrigger::Event {
                        event: EventTrigger::Wait { until, .. },
                    } => {
                        if automation.last_run_at_ms.is_none() {
                            automation.next_run_at_ms = parse_rfc3339_ms(until);
                        }
                    }
                    AutomationTrigger::Event { .. } => {}
                }
            }
        }
        let mut cron_state = load_json_or_default::<CronJobsFile>(&cron_path, "cron jobs");
        for job in &mut cron_state.jobs {
            if job.enabled && job.state.next_run_at_ms.is_none() {
                let one_shot_ran = matches!(job.schedule, CronSchedule::At { .. })
                    && job.state.last_enqueued_at_ms.is_some();
                if !one_shot_ran {
                    job.state.next_run_at_ms = compute_next_run_at_ms(&job.schedule, current_ms);
                }
            }
        }

        // Autopilot unattended runs must sleep while their session still has wake_on_complete
        // background jobs. Install the daemon-side probe once; presets query it per turn.
        let _ = flint_harness::presets::autopilot::install_autopilot_wake_job_probe(Arc::new(
            |session_id: &str| DaemonSessionWakeJobProbe.active_wake_jobs(session_id),
        ));

        Self {
            worktrees: DaemonWorktreeManager::new(Some(base_dir.clone())),
            worker_runtime: Arc::new(DaemonWorkerRuntime::new()),
            base_dir,
            product_home_dir,
            memory_roots,
            workspace_store: Default::default(),
            items_store,
            super_agent_store,
            super_agent_chief_root,
            super_agent_credential_dir: credential_dir,
            automations_path,
            automations_state: Mutex::new(automations_state),
            automations_io_lock: Mutex::new(()),
            cron_path,
            cron_state: Arc::new(Mutex::new(cron_state)),
            cron_io_lock: Arc::new(Mutex::new(())),
            bg_jobs_dir,
            sparks_dir,
            token_usage_store: Default::default(),
            runtime: Arc::new(StdMutex::new(None)),
            tracked_worker_sessions: Arc::new(DashMap::new()),
            tracked_delegation_sessions: Arc::new(DashMap::new()),
            tracked_delegation_attempts: Arc::new(DashMap::new()),
            delegation_baselines: Arc::new(DashMap::new()),
            delegation_mandates: Arc::new(DashMap::new()),
            scheduler_wakeup: Arc::new(Notify::new()),
            scheduler_started: AtomicBool::new(false),
            scheduler_shutdown: Arc::new(AtomicBool::new(false)),
            scheduler_handle: StdMutex::new(None),
            supervisor_started: AtomicBool::new(false),
            supervisor_shutdown: Arc::new(AtomicBool::new(false)),
            supervisor_handle: StdMutex::new(None),
        }
    }

    /// Creates an isolated native store rooted at `base_dir` (ideal for hermetic tests).
    pub fn new(base_dir: PathBuf) -> Self {
        let memory_home = base_dir.join("memory");
        let credential_dir = base_dir.join("memory-credentials");
        let items_db_path = base_dir.join("flint_items.db");
        let super_agent_db_path = base_dir.join("flint_super_agent.db");
        let automations_path = base_dir.join("automations.json");
        let cron_path = base_dir.join("cron_jobs.json");
        let bg_jobs_dir = base_dir.join("bg_jobs");
        let sparks_dir = base_dir.join("sparks");
        let product_home_dir = base_dir.clone();
        Self::with_explicit_paths(
            base_dir,
            product_home_dir,
            memory_home,
            credential_dir,
            items_db_path,
            super_agent_db_path,
            automations_path,
            cron_path,
            bg_jobs_dir,
            sparks_dir,
        )
    }

    /// Creates a native store wired to Tauri Flint's exact authoritative storage roots.
    pub fn with_roots(roots: FlintStorageRoots) -> Self {
        let base_dir = roots.user_root.clone();
        let product_home_dir = roots.product_home_dir.clone();
        let memory_home = roots.memory_home_dir();
        let credential_dir = roots.memory_credentials_dir();
        let items_db_path = roots.items_db_file();
        let super_agent_db_path = roots.super_agent_db_file();
        let automations_path = roots.automations_file();
        let cron_path = roots.cron_jobs_file();
        let bg_jobs_dir = roots.bg_jobs_dir();
        let sparks_dir = roots.sparks_dir();
        Self::with_explicit_paths(
            base_dir,
            product_home_dir,
            memory_home,
            credential_dir,
            items_db_path,
            super_agent_db_path,
            automations_path,
            cron_path,
            bg_jobs_dir,
            sparks_dir,
        )
    }

    pub(crate) fn attach_workspace_store(&self, store: Arc<crate::workspace::WorkspaceStore>) {
        let _ = self.workspace_store.set(store);
    }

    /// Delegations and workers must record at the executing engine, not by re-consuming
    /// progress/terminal events here. Forward the same ledger in either attachment order.
    pub fn attach_token_usage_store(&self, store: Arc<crate::ai_tools::AiToolsStore>) {
        let store = self.token_usage_store.get_or_init(|| store);
        if let Some(rt) = self.get_runtime() {
            rt.kernel.attach_token_usage_store(Arc::clone(store));
            rt.acp_bridge.attach_token_usage_store(Arc::clone(store));
        }
    }

    /// Attaches live kernel, workspace, and event-bus handles so Super-Agent
    /// workers/delegations and scheduled Cron/Automation runs execute against
    /// `DaemonKernelManager` rather than remaining ledger-only.
    pub fn attach_runtime(
        &self,
        kernel: Arc<crate::kernel::DaemonKernelManager>,
        workspaces: Arc<crate::workspace::WorkspaceStore>,
        sessions: Arc<crate::sessions::SessionStore>,
        acp_bridge: Arc<crate::acp_bridge::DaemonAcpBridge>,
        events: DaemonEventBus,
    ) {
        crate::spark_runtime_bridge::spark_surface_bridge::install_global_host(
            self.sparks_dir.clone(),
            events.clone(),
        );
        let mut guard = self
            .runtime
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(store) = self.token_usage_store.get() {
            kernel.attach_token_usage_store(Arc::clone(store));
            acp_bridge.attach_token_usage_store(Arc::clone(store));
        }
        self.attach_workspace_store(Arc::clone(&workspaces));
        // Wire fail-closed live Super-Agent delegation guard into SessionStore so
        // `delete_session`, `delete_session_subtree`, and `archive_session` see
        // pre-registered and active (`starting`/`running`/`waiting`) delegations
        // atomically and refuse to proceed if the delegation DB cannot be read.
        let tracked_for_guard = Arc::clone(&self.tracked_delegation_sessions);
        let sa_for_guard = self.super_agent_store.clone();
        sessions.attach_active_session_guard(Arc::new(move |sid: &str| {
            if tracked_for_guard.iter().any(|entry| entry.value() == sid) {
                return Ok(true);
            }
            let rows = sa_for_guard
                .list_delegations()
                .map_err(|err| format!("Failed to inspect active delegations: {err}"))?;
            Ok(rows
                .into_iter()
                .any(|d| d.status.is_active() && d.session_id.as_deref() == Some(sid)))
        }));
        *guard = Some(NativeRuntimeHandles {
            delivery_router: std::sync::Weak::new(),
            kernel,
            workspaces,
            sessions,
            acp_bridge,
            events,
        });
    }

    /// Returns a fail-closed checker that returns `Ok(true)` if `session_id` is
    /// currently tracked as an active or pre-registered delegation
    /// (`starting`/`running`/`waiting`), or running on the live Kernel / ACP runtime.
    pub(crate) fn live_session_active_checker(
        &self,
    ) -> Arc<dyn Fn(&str) -> Result<bool, String> + Send + Sync> {
        let tracked = Arc::clone(&self.tracked_delegation_sessions);
        let runtime = Arc::clone(&self.runtime);
        let sa_store = self.super_agent_store.clone();
        Arc::new(move |sid: &str| {
            if tracked.iter().any(|entry| entry.value() == sid) {
                return Ok(true);
            }
            if let Some(rt) = runtime
                .lock()
                .map_err(|_| "Runtime lock poisoned while checking active session".to_string())?
                .clone()
            {
                if rt.kernel.active_turn_id(sid).is_some() || rt.acp_bridge.is_session_running(sid) {
                    return Ok(true);
                }
            }
            let rows = sa_store
                .list_delegations()
                .map_err(|err| format!("Failed to inspect active delegations: {err}"))?;
            Ok(rows
                .into_iter()
                .any(|d| d.status.is_active() && d.session_id.as_deref() == Some(sid)))
        })
    }

    fn get_runtime(&self) -> Option<NativeRuntimeHandles> {
        self.runtime
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    pub(crate) fn attach_delivery_router(&self, router: &Arc<crate::DaemonRouter>) {
        if let Some(rt) = self.runtime.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
            rt.delivery_router = Arc::downgrade(router);
        }
    }

    pub fn worktree_manager(&self) -> &DaemonWorktreeManager {
        &self.worktrees
    }

    pub fn worker_runtime(&self) -> &Arc<DaemonWorkerRuntime> {
        &self.worker_runtime
    }

    fn runtime_ctx(&self) -> SuperAgentRuntimeCtx {
        SuperAgentRuntimeCtx {
            base_dir: self.base_dir.clone(),
            super_agent_store: self.super_agent_store.clone(),
            super_agent_chief_root: self.super_agent_chief_root.clone(),
            super_agent_credential_dir: self.super_agent_credential_dir.clone(),
            worktrees: self.worktrees.clone(),
            worker_runtime: Arc::clone(&self.worker_runtime),
            runtime: Arc::clone(&self.runtime),
            tracked_worker_sessions: Arc::clone(&self.tracked_worker_sessions),
            tracked_delegation_sessions: Arc::clone(&self.tracked_delegation_sessions),
            tracked_delegation_attempts: Arc::clone(&self.tracked_delegation_attempts),
            delegation_baselines: Arc::clone(&self.delegation_baselines),
            delegation_mandates: Arc::clone(&self.delegation_mandates),
        }
    }

    /// Starts the idempotent background Cron & Automations scheduler loop.
    pub fn start_background_scheduler(self: &Arc<Self>, events: DaemonEventBus) {
        if self
            .scheduler_started
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        self.scheduler_shutdown.store(false, Ordering::SeqCst);
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            self.scheduler_started.store(false, Ordering::SeqCst);
            return;
        };
        let weak_store = Arc::downgrade(self);
        let wakeup = Arc::clone(&self.scheduler_wakeup);
        let shutdown = Arc::clone(&self.scheduler_shutdown);
        let join = handle.spawn(async move {
            loop {
                if shutdown.load(Ordering::SeqCst) {
                    break;
                }
                let Some(store) = weak_store.upgrade() else {
                    break;
                };
                store.run_scheduler_tick(&events).await;
                drop(store);

                tokio::select! {
                    _ = wakeup.notified() => {}
                    _ = tokio::time::sleep(Duration::from_secs(5)) => {}
                }
            }
        });
        let mut slot = self
            .scheduler_handle
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *slot = Some(join);
    }

    /// Syncs all registered assistant workspaces from `WorkspaceStore` into
    /// `ChiefMemoryBridge` capability profiles so `overview.profiles` and Chief's
    /// live roster stay populated and fresh.
    pub async fn sync_super_agent_workspace_profiles(&self) -> usize {
        let Some(rt) = self.get_runtime() else {
            return 0;
        };
        let assistant_workspaces = rt.workspaces.get_assistant_workspaces().await;
        if assistant_workspaces.is_empty() {
            return 0;
        }
        let coord = self.coordinator();
        tokio::task::spawn_blocking(move || {
            // Prioritize canonical default/exact-id workspaces before any legacy
            // colliding shadow directory (e.g. `workspace-local_<id>` whose
            // `assistant_id` matches the built-in default `workspace`'s `id`).
            let mut ordered = assistant_workspaces;
            ordered.sort_by_key(|ws| {
                let is_builtin_default = ws
                    .assistant_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .is_none();
                let is_active = ws.status.as_deref() == Some("Active");
                (!is_builtin_default, !is_active)
            });

            let mut changed = 0usize;
            let mut synced_assistant_ids = std::collections::HashSet::new();
            for ws in ordered {
                if ws
                    .tags
                    .iter()
                    .any(|tag| tag.eq_ignore_ascii_case(DEFAULT_CHIEF_ID))
                {
                    continue;
                }
                let assistant_id = ws
                    .assistant_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&ws.id);
                if assistant_id.trim().is_empty()
                    || assistant_id.eq_ignore_ascii_case(DEFAULT_CHIEF_ID)
                    || !synced_assistant_ids.insert(assistant_id.to_string())
                {
                    continue;
                }
                let engine = crate::acp_bridge::DaemonAcpBridge::external_acp_harness_id(&ws)
                    .map(|id| format!("acp:{id}"))
                    .unwrap_or_else(|| "Standard".to_string());
                let ws_path = (!ws.root_path.trim().is_empty()).then(|| PathBuf::from(&ws.root_path));
                match coord.memory().sync_assistant_workspace_profile(
                    assistant_id,
                    ws.name.trim(),
                    Some(&engine),
                    ws.harness_model_id.as_deref(),
                    ws.description.as_deref(),
                    ws_path.as_deref(),
                ) {
                    Ok(true) => changed += 1,
                    Ok(false) => {}
                    Err(err) => {
                        log::warn!(
                            "Super-Agent profile sync skipped for assistant '{assistant_id}': {err:#}"
                        );
                    }
                }
                if let Some(root_path) = ws_path.as_deref() {
                    match coord
                        .memory()
                        .distill_assistant_memory_entries(assistant_id, root_path)
                    {
                        Ok(res) if !res.skipped_noop => {
                            log::info!(
                                "Super-Agent Track 2 distilled {} memory entries from assistant '{}'",
                                res.written_entries.len(),
                                assistant_id
                            );
                            changed += 1;
                        }
                        Ok(_) => {}
                        Err(err) => {
                            log::debug!(
                                "Super-Agent Track 2 distill skipped for assistant '{assistant_id}': {err:#}"
                            );
                        }
                    }
                }
            }
            changed
        })
        .await
        .unwrap_or(0)
    }

    /// Starts the idempotent Super-Agent background supervisor:
    /// 1. Runs `reconcile_on_startup()` once to surface interrupted workers/delegations.
    /// 2. Syncs assistant workspaces from `WorkspaceStore` into Chief profile cards.
    /// 3. Runs proactive Chief patrol + profile sync every 5 minutes.
    pub fn start_super_agent_supervisor(self: &Arc<Self>, events: DaemonEventBus) {
        if self
            .supervisor_started
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        self.supervisor_shutdown.store(false, Ordering::SeqCst);
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            self.supervisor_started.store(false, Ordering::SeqCst);
            return;
        };
        let weak_store = Arc::downgrade(self);
        let shutdown = Arc::clone(&self.supervisor_shutdown);
        let join = handle.spawn(async move {
            // Immediate startup pass: crash reconciliation + workspace profile sync.
            if !shutdown.load(Ordering::SeqCst) {
                if let Some(store) = weak_store.upgrade() {
                    let coord = store.coordinator();
                    if let Ok(Ok(interrupted)) =
                        tokio::task::spawn_blocking(move || coord.reconcile_on_startup()).await
                    {
                        if !interrupted.is_empty() {
                            if let Ok(payload) = to_json_value(&interrupted) {
                                events.emit(CHIEF_ALERT_EVENT, payload);
                            }
                            events.emit(SUPER_AGENT_UPDATED_EVENT, json!({ "reconciled": true }));
                        }
                    }
                    let synced = store.sync_super_agent_workspace_profiles().await;
                    if synced > 0 {
                        events.emit(
                            SUPER_AGENT_UPDATED_EVENT,
                            json!({ "syncedProfiles": synced }),
                        );
                    }
                }
            }

            const PATROL_INTERVAL: Duration = Duration::from_secs(5 * 60);
            let mut ticker = tokio::time::interval(PATROL_INTERVAL);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            // Consume immediate first tick so periodic patrol starts after 5 minutes.
            ticker.tick().await;

            loop {
                ticker.tick().await;
                if shutdown.load(Ordering::SeqCst) {
                    break;
                }
                let Some(store) = weak_store.upgrade() else {
                    break;
                };
                let synced = store.sync_super_agent_workspace_profiles().await;
                let coord = store.coordinator();
                let bg_inputs = crate::mcp_orchestration::delegation_bg_job_patrol_inputs(
                    store.super_agent_store(),
                )
                .await;
                let patrol_res = tokio::task::spawn_blocking(move || {
                    let chief = coord.run_chief_patrol_with_cleanup();
                    // Feed the active background-job snapshot into Lane 1's
                    // patrol so stalls surface (and stale alerts auto-close) on
                    // the same cadence as the chief patrol.
                    let bg_jobs = coord.patrol_active_bg_jobs(&bg_inputs);
                    (chief, bg_jobs)
                })
                .await;
                drop(store);

                match patrol_res {
                    Ok((chief_res, bg_res)) => {
                        let (mut surfaced_alerts, mut auto_resolved) = match chief_res {
                            Ok((alerts, resolved)) => (alerts, resolved),
                            Err(err) => {
                                log::warn!("Super-Agent periodic patrol failed: {err:#}");
                                (Vec::new(), 0)
                            }
                        };
                        match bg_res {
                            Ok(outcome) => {
                                surfaced_alerts.extend(outcome.surfaced_alerts);
                                auto_resolved += outcome.auto_resolved;
                            }
                            Err(err) => {
                                log::warn!("Super-Agent background-job patrol failed: {err:#}");
                            }
                        }
                        if !surfaced_alerts.is_empty() {
                            if let Ok(payload) = to_json_value(&surfaced_alerts) {
                                events.emit(CHIEF_ALERT_EVENT, payload);
                            }
                        }
                        if auto_resolved > 0 || !surfaced_alerts.is_empty() || synced > 0 {
                            events.emit(
                                SUPER_AGENT_UPDATED_EVENT,
                                json!({
                                    "surfacedAlerts": surfaced_alerts.len(),
                                    "autoResolvedCount": auto_resolved,
                                    "syncedProfiles": synced,
                                }),
                            );
                        }
                    }
                    Err(err) => {
                        log::warn!("Super-Agent periodic patrol join error: {err}");
                    }
                }
            }
        });
        let mut slot = self
            .supervisor_handle
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *slot = Some(join);
    }

    /// Stops the Super-Agent background supervisor task cleanly.
    pub fn shutdown_super_agent_supervisor(&self) {
        self.supervisor_shutdown.store(true, Ordering::SeqCst);
        let handle = {
            let mut slot = self
                .supervisor_handle
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            slot.take()
        };
        if let Some(handle) = handle {
            handle.abort();
        }
        self.supervisor_started.store(false, Ordering::SeqCst);
    }

    /// Stops the background Cron & Automations scheduler task cleanly.
    pub fn shutdown_background_scheduler(&self) {
        self.shutdown_super_agent_supervisor();
        self.scheduler_shutdown.store(true, Ordering::SeqCst);
        self.scheduler_wakeup.notify_one();
        let handle = {
            let mut slot = self
                .scheduler_handle
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            slot.take()
        };
        if let Some(handle) = handle {
            handle.abort();
        }
        if let Ok(mut rt) = self.runtime.lock() {
            *rt = None;
        }
        self.scheduler_started.store(false, Ordering::SeqCst);
    }

    async fn persist_automations(&self, snapshot: AutomationsPersistedState) -> Result<(), String> {
        let _io_guard = self.automations_io_lock.lock().await;
        let path = self.automations_path.clone();
        tokio::task::spawn_blocking(move || save_json(&path, &snapshot, "automations"))
            .await
            .map_err(|err| format!("Automations save task failed: {err}"))?
    }

    async fn persist_cron(&self, snapshot: CronJobsFile) -> Result<(), String> {
        let _io_guard = self.cron_io_lock.lock().await;
        let path = self.cron_path.clone();
        tokio::task::spawn_blocking(move || save_json(&path, &snapshot, "cron jobs"))
            .await
            .map_err(|err| format!("Cron save task failed: {err}"))?
    }

    /// Creates a store resolved from `crate::config::FlintStorageRoots::from_env()`.
    pub fn from_env() -> Self {
        Self::with_roots(FlintStorageRoots::from_env())
    }

    pub fn base_dir(&self) -> &Path {
        &self.base_dir
    }

    pub fn bg_jobs_dir(&self) -> &Path {
        &self.bg_jobs_dir
    }

    pub fn sparks_dir(&self) -> &Path {
        &self.sparks_dir
    }

    pub fn items_store(&self) -> &ItemStore {
        &self.items_store
    }

    pub fn super_agent_store(&self) -> &SuperAgentStore {
        &self.super_agent_store
    }

    async fn memory_roots_for_request(&self, req: &Value) -> Result<MemoryRoots, String> {
        let field = |key: &str| {
            req.get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        };
        const REMOTE: &str = "Remote workspace memory is not a local memory root";
        let workspace_id = field("workspaceId");
        let workspace_path = field("workspacePath");
        if [
            "remoteConnectionId",
            "remote_connection_id",
            "remoteSshHost",
            "remote_ssh_host",
        ]
        .into_iter()
        .any(|key| field(key).is_some())
            || workspace_id.is_some_and(|id| id.starts_with("remote-ws-"))
        {
            return Err(REMOTE.into());
        }
        let catalog = self.workspace_store.get();
        let bound = match (catalog, workspace_id) {
            (Some(store), Some(id)) => store.find_workspace_any(id).await,
            _ => None,
        };
        let cwd_owner = match (catalog, workspace_path) {
            (Some(store), Some(path)) if bound.as_ref().is_none_or(|w| w.root_path != path) => {
                store.find_workspace_by_path(path).await
            }
            _ => None,
        };
        if bound
            .iter()
            .chain(&cwd_owner)
            .any(|w| w.has_remote_identity())
        {
            return Err(REMOTE.into());
        }
        let ws = bound.or(cwd_owner);
        let cwd = workspace_path
            .or_else(|| ws.as_ref().map(|w| w.root_path.as_str()))
            .map(Path::new);
        let persona = match field("assistantId").or_else(|| field("assistant_id")) {
            Some(id) => Some(
                catalog
                    .ok_or("Assistant workspace catalog unavailable")?
                    .find_assistant_workspace(id)
                    .await
                    .ok_or_else(|| format!("Unknown assistant workspace: {id}"))?,
            ),
            None => ws
                .as_ref()
                .filter(|w| w.workspace_kind == "assistant")
                .cloned(),
        };
        if persona.as_ref().is_some_and(|w| !w.is_available) {
            return Err("Assistant workspace is unavailable".into());
        }
        let assistant = persona
            .as_ref()
            .map(|w| Path::new(&w.root_path))
            .or_else(|| field("assistantRoot").map(Path::new));
        if assistant.is_some_and(|p| !p.is_absolute()) {
            return Err("Assistant root must be an absolute path".into());
        }
        let is_assistant = req
            .get("isAssistantWorkspace")
            .and_then(Value::as_bool)
            .unwrap_or_else(|| cwd.is_some() && cwd == assistant);
        Ok(memory_view_roots(
            self.memory_roots.clone(),
            cwd.filter(|_| !is_assistant),
            assistant.or(cwd.filter(|_| is_assistant)),
            field("sessionId"),
        ))
    }

    async fn open_memory_engine(&self, req: &Value) -> Result<MemoryEngine, String> {
        let roots = self.memory_roots_for_request(req).await?;
        tokio::task::spawn_blocking(move || MemoryEngine::open_cached(roots))
            .await
            .map_err(|err| err.to_string())?
            .map_err(|err| err.to_string())
    }

    pub fn coordinator(&self) -> SuperAgentCoordinator {
        self.runtime_ctx().build_coordinator()
    }

    async fn run_items<T, F>(&self, op: F) -> Result<T, String>
    where
        T: Send + 'static,
        F: FnOnce(ItemStore) -> Result<T, String> + Send + 'static,
    {
        let store = self.items_store.clone();
        tokio::task::spawn_blocking(move || op(store))
            .await
            .map_err(|err| err.to_string())?
    }

    // ------------------------------------------------------------------------
    // Automations Operations
    // ------------------------------------------------------------------------

    async fn automations_list(&self) -> Vec<AutomationView> {
        let guard = self.automations_state.lock().await;
        let mut views: Vec<AutomationView> =
            guard.automations.iter().map(StoredAutomation::view).collect();
        views.sort_by(|a, b| b.updated_at_ms.cmp(&a.updated_at_ms).then_with(|| a.id.cmp(&b.id)));
        views
    }

    async fn automations_get(&self, id: &str) -> Result<AutomationView, String> {
        let guard = self.automations_state.lock().await;
        guard
            .automations
            .iter()
            .find(|a| a.id == id)
            .map(StoredAutomation::view)
            .ok_or_else(|| format!("not_found: automation not found: {id}"))
    }

    async fn automations_create(
        &self,
        input: AutomationInput,
        events: &DaemonEventBus,
    ) -> Result<AutomationView, String> {
        let current_ms = now_ms();
        let secret_hash = validate_automation_input(&input, current_ms, None)?;
        let candidate_webhook_path = match &input.trigger {
            AutomationTrigger::Event {
                event: EventTrigger::Webhook { path, .. },
            } => Some(path.trim().to_string()),
            _ => None,
        };

        let mut guard = self.automations_state.lock().await;
        if let Some(path) = candidate_webhook_path.as_deref() {
            if guard
                .automations
                .iter()
                .any(|existing| existing.webhook_path() == Some(path))
            {
                return Err(format!(
                    "webhook_path_conflict: webhook path is already used by another automation: {path}"
                ));
            }
        }

        let next_run_at_ms = if input.enabled {
            compute_automation_next_run_at_ms(&input.trigger, current_ms)
        } else {
            None
        };

        let stored = StoredAutomation {
            id: Uuid::new_v4().to_string(),
            name: input.name.trim().to_string(),
            enabled: input.enabled,
            prompt: input.prompt.trim().to_string(),
            target: input.target,
            trigger: sanitize_trigger_for_disk(input.trigger),
            item_id: input
                .item_id
                .map(|item| item.trim().to_string())
                .filter(|item| !item.is_empty()),
            created_at_ms: current_ms,
            updated_at_ms: current_ms,
            webhook_secret_hash: secret_hash,
            next_run_at_ms,
            last_run_at_ms: None,
        };
        let view = stored.view();
        guard.automations.push(stored);
        let snapshot = guard.clone();
        drop(guard);
        self.persist_automations(snapshot).await?;
        self.scheduler_wakeup.notify_one();

        events.emit(
            AUTOMATIONS_CHANGED_EVENT,
            json!({ "reason": "created", "automationId": view.id }),
        );
        Ok(view)
    }

    async fn automations_update(
        &self,
        id: &str,
        input: AutomationInput,
        events: &DaemonEventBus,
    ) -> Result<AutomationView, String> {
        let current_ms = now_ms();
        let mut guard = self.automations_state.lock().await;
        let idx = guard
            .automations
            .iter()
            .position(|a| a.id == id)
            .ok_or_else(|| format!("not_found: automation not found: {id}"))?;
        let existing_hash = guard.automations[idx].webhook_secret_hash.as_deref();
        let secret_hash = validate_automation_input(&input, current_ms, existing_hash)?;

        let candidate_webhook_path = match &input.trigger {
            AutomationTrigger::Event {
                event: EventTrigger::Webhook { path, .. },
            } => Some(path.trim().to_string()),
            _ => None,
        };
        if let Some(path) = candidate_webhook_path.as_deref() {
            if guard
                .automations
                .iter()
                .any(|other| other.id != id && other.webhook_path() == Some(path))
            {
                return Err(format!(
                    "webhook_path_conflict: webhook path is already used by another automation: {path}"
                ));
            }
        }

        let next_run_at_ms = if input.enabled {
            compute_automation_next_run_at_ms(&input.trigger, current_ms)
        } else {
            None
        };

        let record = &mut guard.automations[idx];
        record.name = input.name.trim().to_string();
        record.enabled = input.enabled;
        record.prompt = input.prompt.trim().to_string();
        record.target = input.target;
        record.trigger = sanitize_trigger_for_disk(input.trigger);
        record.item_id = input
            .item_id
            .map(|item| item.trim().to_string())
            .filter(|item| !item.is_empty());
        record.updated_at_ms = current_ms;
        record.webhook_secret_hash = secret_hash;
        record.next_run_at_ms = next_run_at_ms;
        let view = record.view();

        let snapshot = guard.clone();
        drop(guard);
        self.persist_automations(snapshot).await?;
        self.scheduler_wakeup.notify_one();

        events.emit(
            AUTOMATIONS_CHANGED_EVENT,
            json!({ "reason": "updated", "automationId": view.id }),
        );
        Ok(view)
    }

    async fn automations_delete(
        &self,
        id: &str,
        events: &DaemonEventBus,
    ) -> Result<bool, String> {
        let mut guard = self.automations_state.lock().await;
        let before = guard.automations.len();
        guard.automations.retain(|a| a.id != id);
        let deleted = guard.automations.len() < before;
        let snapshot = if deleted {
            guard.runs.retain(|run| run.automation_id != id);
            guard.claims.remove(id);
            Some(guard.clone())
        } else {
            None
        };
        drop(guard);
        if let Some(snapshot) = snapshot {
            self.persist_automations(snapshot).await?;
        }

        if deleted {
            events.emit(
                AUTOMATIONS_CHANGED_EVENT,
                json!({ "reason": "deleted", "automationId": id }),
            );
        }
        Ok(deleted)
    }

    async fn automations_set_enabled(
        &self,
        id: &str,
        enabled: bool,
        events: &DaemonEventBus,
    ) -> Result<AutomationView, String> {
        let current_ms = now_ms();
        let mut guard = self.automations_state.lock().await;
        let record = guard
            .automations
            .iter_mut()
            .find(|a| a.id == id)
            .ok_or_else(|| format!("not_found: automation not found: {id}"))?;
        record.enabled = enabled;
        record.updated_at_ms = current_ms;
        record.next_run_at_ms = if enabled {
            compute_automation_next_run_at_ms(&record.trigger, current_ms)
        } else {
            None
        };
        let view = record.view();
        let snapshot = guard.clone();
        drop(guard);
        self.persist_automations(snapshot).await?;
        self.scheduler_wakeup.notify_one();

        events.emit(
            AUTOMATIONS_CHANGED_EVENT,
            json!({ "reason": "updated", "automationId": view.id, "enabled": enabled }),
        );
        Ok(view)
    }

    async fn automations_runs(
        &self,
        id: &str,
        limit: Option<u32>,
    ) -> Result<Vec<AutomationRun>, String> {
        let guard = self.automations_state.lock().await;
        if !guard.automations.iter().any(|a| a.id == id) {
            return Err(format!("not_found: automation not found: {id}"));
        }
        let limit = limit.unwrap_or(50).clamp(1, 200) as usize;
        let mut runs: Vec<AutomationRun> = guard
            .runs
            .iter()
            .filter(|run| run.automation_id == id)
            .cloned()
            .collect();
        runs.sort_by(|a, b| b.id.cmp(&a.id));
        runs.truncate(limit);
        Ok(runs)
    }

    async fn automations_test_event(
        &self,
        request: TestAutomationEventRequest,
        events: &DaemonEventBus,
    ) -> Result<Vec<AutomationRun>, String> {
        let event = match request.source.trim().to_ascii_lowercase().as_str() {
            "webhook" => {
                let path = request
                    .path
                    .filter(|value| !value.trim().is_empty())
                    .ok_or_else(|| "webhook test event requires path".to_string())?;
                AutomationEvent::webhook(path, request.delivery_id, request.payload)
            }
            "github" => {
                let kind = request
                    .kind
                    .filter(|value| !value.trim().is_empty())
                    .ok_or_else(|| "github test event requires kind".to_string())?;
                let repository = request
                    .repository
                    .filter(|value| !value.trim().is_empty())
                    .ok_or_else(|| "github test event requires repository".to_string())?;
                AutomationEvent::github(
                    kind,
                    repository,
                    request.action,
                    request.delivery_id,
                    request.payload,
                )
            }
            other => {
                return Err(format!("unsupported automation test event source: {other}"));
            }
        };

        let delivery_key = event.dedupe_key();
        let current_ms = now_ms();
        let reason = describe_event(&event);

        // Claim matching enabled automations atomically first.
        let (claimed, claim_snapshot): (Vec<(StoredAutomation, String, String)>, Option<AutomationsPersistedState>) = {
            let mut guard = self.automations_state.lock().await;
            let mut matched = Vec::new();
            let enabled_list: Vec<StoredAutomation> = guard
                .automations
                .iter()
                .filter(|a| a.enabled)
                .cloned()
                .collect();

            for automation in enabled_list {
                let AutomationTrigger::Event { event: trigger } = &automation.trigger else {
                    continue;
                };
                if !event_trigger_matches(trigger, &event) {
                    continue;
                }
                let trigger_kind = trigger.kind().to_string();
                let dedupe_key = format!("{trigger_kind}:{delivery_key}");
                let entry = guard.claims.entry(automation.id.clone()).or_default();
                if entry.iter().any(|existing| existing == &dedupe_key) {
                    continue;
                }
                entry.push(dedupe_key.clone());
                matched.push((automation, trigger_kind, dedupe_key));
            }
            let snapshot = if !matched.is_empty() {
                guard.prune_bounds();
                Some(guard.clone())
            } else {
                None
            };
            (matched, snapshot)
        };
        if let Some(snapshot) = claim_snapshot {
            self.persist_automations(snapshot).await?;
        }

        if claimed.is_empty() {
            return Ok(Vec::new());
        }

        let mut produced_runs = Vec::with_capacity(claimed.len());
        for (automation, trigger_kind, dedupe_key) in claimed {
            let mut status = AutomationRunStatus::Succeeded;
            let mut detail: Option<String> = None;
            let mut wake_error: Option<String> = None;

            match automation.item_id.as_deref() {
                Some(item_id) => {
                    let body = format!(
                        "[Automation {}] {reason}\n\n{}",
                        automation.id, automation.prompt
                    );
                    let target_id = item_id.to_string();
                    let req_id = event.delivery_id.clone();
                    let wake_res = self
                        .run_items(move |store| {
                            let key = ItemKey::Id(target_id);
                            store
                                .comment(&key, "system", &body, None, req_id.as_deref(), &[])
                                .map_err(|err| err.to_string())?;
                            store.get_item(&key).map_err(|err| err.to_string())
                        })
                        .await;
                    match wake_res {
                        Ok(Some(item)) => {
                            if let Ok(payload) = to_json_value(&item) {
                                events.emit(ITEM_UPDATED, payload);
                            }
                        }
                        Ok(None) => {}
                        Err(err) => {
                            status = AutomationRunStatus::Failed;
                            detail = Some(format!("wake failed: {err}"));
                            wake_error = Some(err);
                        }
                    }
                }
                None => {
                    detail = Some("no bound item; event recorded".to_string());
                }
            }

            if let Some(err_msg) = wake_error {
                if automation.trigger.wake_item_on_failure() {
                    let title = format!("Automation failed: {}", automation.name);
                    let description = format!("{}\n\nFailure: {err_msg}", automation.prompt);
                    let done_means = format!(
                        "Resolve automation {} ({reason}) and verify subsequent run",
                        automation.id
                    );
                    let created_res = self
                        .run_items(move |store| {
                            store
                                .create(
                                    CreateItem {
                                        title,
                                        description,
                                        done_means,
                                        ..CreateItem::default()
                                    },
                                    "system",
                                )
                                .map(|detail| detail.item)
                                .map_err(|err| err.to_string())
                        })
                        .await;
                    match created_res {
                        Ok(item) => {
                            detail = Some(format!("wake failed: {err_msg}; failure item created"));
                            if let Ok(payload) = to_json_value(&item) {
                                events.emit(ITEM_UPDATED, payload);
                            }
                        }
                        Err(create_err) => {
                            detail = Some(format!(
                                "wake failed: {err_msg}; failure item creation failed: {create_err}"
                            ));
                        }
                    }
                }
            }

            let mut guard = self.automations_state.lock().await;
            let run_id = guard.next_run_id;
            guard.next_run_id = run_id.saturating_add(1);
            let finished_ms = now_ms();
            let run = AutomationRun {
                id: run_id,
                automation_id: automation.id.clone(),
                dedupe_key,
                trigger_kind,
                status,
                detail,
                event: Some(event.envelope()),
                started_at_ms: current_ms,
                finished_at_ms: finished_ms,
            };
            guard.runs.push(run.clone());
            guard.prune_bounds();
            let snapshot = guard.clone();
            drop(guard);
            self.persist_automations(snapshot).await?;

            produced_runs.push(run);
        }

        events.emit(
            AUTOMATIONS_CHANGED_EVENT,
            json!({ "reason": "runRecorded", "count": produced_runs.len() }),
        );
        Ok(produced_runs)
    }

    // ------------------------------------------------------------------------
    // Cron Jobs Operations
    // ------------------------------------------------------------------------

    async fn cron_list_jobs(&self, req: ListCronJobsRequest) -> Vec<CronJob> {
        let guard = self.cron_state.lock().await;
        guard
            .jobs
            .iter()
            .filter(|job| {
                let ws_ok = cron_workspace_matches(
                    job.target.workspace(),
                    req.workspace_id.as_deref(),
                    req.workspace_path.as_deref(),
                    req.remote_connection_id.as_deref(),
                );
                let session_ok = req
                    .session_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .is_none_or(|sid| job.target.session_id() == Some(sid));
                let kind_ok = req
                    .target_kind
                    .is_none_or(|kind| job.target.kind() == kind);
                ws_ok && session_ok && kind_ok
            })
            .cloned()
            .collect()
    }

    async fn cron_create_job(
        &self,
        req: CreateCronJobRequest,
        events: &DaemonEventBus,
    ) -> Result<CronJob, String> {
        let name = req.name.trim().to_string();
        if name.is_empty() {
            return Err("Scheduled job name must not be empty".to_string());
        }
        if req.payload.text.trim().is_empty() {
            return Err("Scheduled job payload text must not be empty".to_string());
        }
        validate_cron_target(&req.target)?;
        validate_cron_schedule(&req.schedule)?;

        let current_ms = now_ms();
        let next_run_at_ms = if req.enabled {
            compute_next_run_at_ms(&req.schedule, current_ms)
        } else {
            None
        };
        let job = CronJob {
            id: format!("cron_{}", &Uuid::new_v4().simple().to_string()[..12]),
            name,
            schedule: req.schedule,
            payload: req.payload,
            report_policy: req.report_policy,
            enabled: req.enabled,
            target: req.target,
            created_at_ms: current_ms,
            config_updated_at_ms: current_ms,
            updated_at_ms: current_ms,
            state: CronJobState {
                next_run_at_ms,
                ..CronJobState::default()
            },
        };

        let mut guard = self.cron_state.lock().await;
        guard.jobs.push(job.clone());
        let snapshot = guard.clone();
        drop(guard);
        self.persist_cron(snapshot).await?;
        self.scheduler_wakeup.notify_one();

        events.emit(
            CRON_JOBS_CHANGED_EVENT,
            json!({ "reason": "created", "jobId": job.id }),
        );
        Ok(job)
    }

    async fn cron_update_job(
        &self,
        job_id: &str,
        changes: UpdateCronJobChanges,
        events: &DaemonEventBus,
    ) -> Result<CronJob, String> {
        let current_ms = now_ms();
        let mut guard = self.cron_state.lock().await;
        let idx = guard
            .jobs
            .iter()
            .position(|job| job.id == job_id)
            .ok_or_else(|| format!("Scheduled job not found: {job_id}"))?;

        let mut candidate = guard.jobs[idx].clone();
        if let Some(name) = changes.name {
            candidate.name = name.trim().to_string();
        }
        if let Some(payload) = changes.payload {
            candidate.payload = payload;
        }
        if let Some(policy) = changes.report_policy {
            candidate.report_policy = policy;
        }
        if let Some(target) = changes.target {
            candidate.target = target;
        }
        if let Some(enabled) = changes.enabled {
            candidate.enabled = enabled;
        }
        if let Some(schedule) = changes.schedule {
            candidate.schedule = schedule;
        }

        if candidate.name.is_empty() {
            return Err("Scheduled job name must not be empty".to_string());
        }
        if candidate.payload.text.trim().is_empty() {
            return Err("Scheduled job payload text must not be empty".to_string());
        }
        validate_cron_target(&candidate.target)?;
        validate_cron_schedule(&candidate.schedule)?;

        candidate.config_updated_at_ms = current_ms;
        candidate.updated_at_ms = current_ms;
        candidate.state.pending_trigger_at_ms = None;
        candidate.state.next_run_at_ms = if candidate.enabled {
            compute_next_run_at_ms(&candidate.schedule, current_ms)
        } else {
            None
        };

        guard.jobs[idx] = candidate.clone();
        let snapshot = guard.clone();
        drop(guard);
        self.persist_cron(snapshot).await?;
        self.scheduler_wakeup.notify_one();

        events.emit(
            CRON_JOBS_CHANGED_EVENT,
            json!({ "reason": "updated", "jobId": candidate.id }),
        );
        Ok(candidate)
    }

    async fn cron_delete_job(
        &self,
        job_id: &str,
        events: &DaemonEventBus,
    ) -> Result<bool, String> {
        let mut guard = self.cron_state.lock().await;
        let before = guard.jobs.len();
        guard.jobs.retain(|job| job.id != job_id);
        let existed = guard.jobs.len() < before;
        let snapshot = existed.then(|| guard.clone());
        drop(guard);
        if let Some(snapshot) = snapshot {
            self.persist_cron(snapshot).await?;
        }

        if existed {
            self.scheduler_wakeup.notify_one();
            events.emit(
                CRON_JOBS_CHANGED_EVENT,
                json!({ "reason": "deleted", "jobId": job_id }),
            );
        }
        Ok(existed)
    }

    #[allow(clippy::too_many_arguments)]
    async fn dispatch_target_prompt(
        &self,
        rt: &NativeRuntimeHandles,
        run_prefix: &str,
        run_id: &str,
        run_title: Option<&str>,
        target: &CronJobTarget,
        prompt: &str,
        events: &DaemonEventBus,
    ) -> Result<DispatchedTargetRun, String> {
        let (session_id, workspace, preset_id, model_id, launch_agent_type, is_new_workspace_session, target_ok) =
            match target {
                CronJobTarget::Session {
                    session_id,
                    workspace,
                } => {
                    let sid = session_id.trim();
                    (
                        sid.to_string(),
                        workspace,
                        None,
                        None,
                        None,
                        false,
                        !sid.is_empty(),
                    )
                }
                CronJobTarget::Workspace { workspace, launch } => {
                    let has_ws = workspace
                        .workspace_id
                        .as_deref()
                        .is_some_and(|s| !s.trim().is_empty())
                        || !workspace.workspace_path.trim().is_empty();
                    let sid = format!("{run_prefix}-{run_id}");
                    let preset = crate::kernel::map_agent_type_to_preset(&launch.agent_type);
                    (
                        sid,
                        workspace,
                        Some(preset),
                        launch.model_id.clone(),
                        Some(launch.agent_type.clone()),
                        true,
                        has_ws,
                    )
                }
            };
        if !target_ok {
            return Err("Cron target is incomplete: missing sessionId or workspace".to_string());
        }

        let (acp_client_id, ws_info) = resolve_cron_acp_client_id(rt, target).await;
        let ws_path = (!workspace.workspace_path.trim().is_empty())
            .then(|| workspace.workspace_path.clone())
            .or_else(|| {
                ws_info
                    .as_ref()
                    .map(|ws| ws.root_path.clone())
                    .filter(|p| !p.trim().is_empty())
            });
        let ws_id = workspace
            .workspace_id
            .clone()
            .filter(|id| !id.trim().is_empty())
            .or_else(|| ws_info.as_ref().map(|ws| ws.id.clone()));

        let session_title = run_title
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Scheduled Task")
            .to_string();

        if is_new_workspace_session {
            let persisted_agent = acp_client_id
                .as_deref()
                .map(|cid| format!("acp:{cid}"))
                .or_else(|| launch_agent_type.clone())
                .unwrap_or_else(default_agent_type);
            let _ = persist_new_session_record(
                &rt.sessions,
                events,
                &session_id,
                &session_title,
                &persisted_agent,
                model_id.as_deref(),
                None,
                None,
                ws_id.as_deref(),
                ws_path.as_deref(),
                None,
                workspace.project_workspace_path.as_deref(),
                workspace.remote_connection_id.as_deref(),
                workspace.remote_ssh_host.as_deref(),
            )
            .await;
        }

        if let Some(client_id) = acp_client_id {
            let turn_id = format!("cron_turn_{}", &Uuid::new_v4().simple().to_string()[..12]);
            let req = crate::acp_bridge::DelegatedAcpTurnRequest {
                client_id,
                session_id: session_id.clone(),
                turn_id,
                prompt: prompt.to_string(),
                original_prompt: Some(prompt.to_string()),
                assistant_workspace: None,
                workspace_id: ws_id,
                workspace_path: ws_path,
                model_id,
                profile_dir: ws_info.and_then(|ws| ws.harness_profile_dir),
                reasoning_preset: None,
                fast_mode: None,
                session_name: Some(session_title),
                timeout_seconds: None,
                permission_ceiling: None,
                is_worker_session: false,
            };
            let acp_bridge = Arc::clone(&rt.acp_bridge);
            let workspaces = Arc::clone(&rt.workspaces);
            let events_bg = events.clone();
            let (tx, rx) = tokio::sync::oneshot::channel();
            tokio::spawn(async move {
                let res = acp_bridge
                    .run_delegated_acp_turn(req, &workspaces, &events_bg)
                    .await;
                let _ = tx.send(res);
            });
            return Ok(DispatchedTargetRun::AcpTurn { rx });
        }

        let rx = events.subscribe();
        let open_req = crate::kernel::OpenKernelSessionRequest {
            session_id: session_id.clone(),
            workspace_path: ws_path.clone(),
            workspace_id: ws_id.clone(),
            remote_connection_id: workspace.remote_connection_id.clone(),
            preset_id,
            model_id,
            reasoning_effort: None,
            service_tier: None,
            permission_policy: Some("full_access".to_string()),
            assistant_id: ws_info
                .as_ref()
                .and_then(|ws| ws.assistant_id.clone()),
            is_assistant_workspace: ws_info
                .as_ref()
                .map(|ws| ws.workspace_kind == "assistant"),
            inject_chief_context: None,
            legacy_session_dir: None,
        };
        rt.kernel.open_session(open_req, events.clone()).await?;
        rt.kernel.prepare_turn_context(
            &session_id,
            crate::kernel::TurnStartMetadata {
                user_input: prompt.to_string(),
                original_user_input: Some(prompt.to_string()),
                user_message_metadata: None,
                workspace_path: ws_path,
                workspace_id: ws_id,
                remote_connection_id: workspace.remote_connection_id.clone(),
            },
        );
        rt.kernel
            .submit_turn(&session_id, prompt.to_string(), Vec::new())?;
        Ok(DispatchedTargetRun::KernelTurn { session_id, rx })
    }

    /// Runs one tick of the background Cron & Automations scheduler, executing all
    /// due enabled cron jobs and scheduled automations whose `next_run_at_ms <= now_ms()`.
    pub async fn run_scheduler_tick(&self, events: &DaemonEventBus) {
        self.process_due_cron_jobs(events).await;
        self.process_due_scheduled_automations(events).await;
    }

    async fn process_due_cron_jobs(&self, events: &DaemonEventBus) {
        let current_ms = now_ms();
        let (due_jobs, claimed_snapshot): (Vec<CronJob>, Option<CronJobsFile>) = {
            let mut guard = self.cron_state.lock().await;
            let mut due = Vec::new();
            for job in &mut guard.jobs {
                if !job.enabled {
                    continue;
                }
                let Some(next_ms) = job.state.next_run_at_ms else {
                    continue;
                };
                if next_ms > current_ms {
                    continue;
                }

                job.state.last_trigger_at_ms = Some(current_ms);
                job.state.last_enqueued_at_ms = Some(current_ms);
                job.state.last_run_started_at_ms = Some(current_ms);
                job.state.last_run_status = Some(CronJobRunStatus::Running);
                job.state.pending_trigger_at_ms = None;
                job.updated_at_ms = current_ms;

                if matches!(job.schedule, CronSchedule::At { .. }) {
                    job.enabled = false;
                    job.state.next_run_at_ms = None;
                } else {
                    job.state.next_run_at_ms = compute_next_run_at_ms(&job.schedule, current_ms);
                }
                due.push(job.clone());
            }
            let snapshot = (!due.is_empty()).then(|| guard.clone());
            (due, snapshot)
        };

        if let Some(snapshot) = claimed_snapshot {
            let _ = self.persist_cron(snapshot).await;
        }
        if due_jobs.is_empty() {
            return;
        }

        let rt = self.get_runtime();
        for job in due_jobs {
            let Some(ref rt) = rt else {
                finalize_cron_job_run(
                    &self.cron_state,
                    &self.cron_io_lock,
                    &self.cron_path,
                    events,
                    &job.id,
                    &job.name,
                    current_ms,
                    CronJobRunStatus::Error,
                    Some("Daemon runtime is not attached; cannot execute cron job".to_string()),
                )
                .await;
                continue;
            };

            let run_tag = format!("{}-{}", job.id, current_ms);
            match self
                .dispatch_target_prompt(
                    rt,
                    "flint-cron",
                    &run_tag,
                    Some(&job.name),
                    &job.target,
                    &job.payload.text,
                    events,
                )
                .await
            {
                Ok(DispatchedTargetRun::KernelTurn {
                    session_id,
                    mut rx,
                }) => {
                    let cron_state = Arc::clone(&self.cron_state);
                    let cron_io_lock = Arc::clone(&self.cron_io_lock);
                    let cron_path = self.cron_path.clone();
                    let events_bg = events.clone();
                    let kernel_bg = Arc::clone(&rt.kernel);
                    let job_id = job.id.clone();
                    let job_name = job.name.clone();
                    tokio::spawn(async move {
                        let outcome = wait_for_kernel_turn(&kernel_bg, &session_id, &mut rx).await;
                        let (run_status, last_error) = match outcome {
                            Ok(_) => (CronJobRunStatus::Ok, None),
                            Err(err) if err == "cancelled" => (CronJobRunStatus::Cancelled, None),
                            Err(err) => (CronJobRunStatus::Error, Some(err)),
                        };
                        finalize_cron_job_run(
                            &cron_state,
                            &cron_io_lock,
                            &cron_path,
                            &events_bg,
                            &job_id,
                            &job_name,
                            current_ms,
                            run_status,
                            last_error,
                        )
                        .await;
                    });
                }
                Ok(DispatchedTargetRun::AcpTurn { rx }) => {
                    let cron_state = Arc::clone(&self.cron_state);
                    let cron_io_lock = Arc::clone(&self.cron_io_lock);
                    let cron_path = self.cron_path.clone();
                    let events_bg = events.clone();
                    let job_id = job.id.clone();
                    let job_name = job.name.clone();
                    tokio::spawn(async move {
                        let outcome = match rx.await {
                            Ok(res) => res,
                            Err(_) => Err("ACP cron task terminated unexpectedly".to_string()),
                        };
                        let (run_status, last_error) = match outcome {
                            Ok(_) => (CronJobRunStatus::Ok, None),
                            Err(err) if err.eq_ignore_ascii_case("cancelled") => {
                                (CronJobRunStatus::Cancelled, None)
                            }
                            Err(err) => (CronJobRunStatus::Error, Some(err)),
                        };
                        finalize_cron_job_run(
                            &cron_state,
                            &cron_io_lock,
                            &cron_path,
                            &events_bg,
                            &job_id,
                            &job_name,
                            current_ms,
                            run_status,
                            last_error,
                        )
                        .await;
                    });
                }
                Err(err) => {
                    finalize_cron_job_run(
                        &self.cron_state,
                        &self.cron_io_lock,
                        &self.cron_path,
                        events,
                        &job.id,
                        &job.name,
                        current_ms,
                        CronJobRunStatus::Error,
                        Some(err),
                    )
                    .await;
                }
            }
        }
    }

    async fn process_due_scheduled_automations(&self, events: &DaemonEventBus) {
        let current_ms = now_ms();
        let (due_automations, claimed_snapshot): (
            Vec<StoredAutomation>,
            Option<AutomationsPersistedState>,
        ) = {
            let mut guard = self.automations_state.lock().await;
            let mut due = Vec::new();
            for automation in &mut guard.automations {
                if !automation.enabled {
                    continue;
                }
                match &automation.trigger {
                    AutomationTrigger::Schedule { schedule, .. } => {
                        let Some(next_ms) = automation.next_run_at_ms else {
                            continue;
                        };
                        if next_ms > current_ms {
                            continue;
                        }

                        automation.last_run_at_ms = Some(current_ms);
                        automation.updated_at_ms = current_ms;
                        if matches!(schedule, CronSchedule::At { .. }) {
                            automation.enabled = false;
                            automation.next_run_at_ms = None;
                        } else {
                            automation.next_run_at_ms =
                                compute_next_run_at_ms(schedule, current_ms);
                        }
                        due.push(automation.clone());
                    }
                    AutomationTrigger::Event {
                        event: EventTrigger::Wait { until, .. },
                    } => {
                        let Some(next_ms) = automation
                            .next_run_at_ms
                            .or_else(|| parse_rfc3339_ms(until))
                        else {
                            continue;
                        };
                        if next_ms > current_ms {
                            continue;
                        }

                        // One-shot Wait timer fires once and disables itself.
                        automation.last_run_at_ms = Some(current_ms);
                        automation.updated_at_ms = current_ms;
                        automation.enabled = false;
                        automation.next_run_at_ms = None;
                        due.push(automation.clone());
                    }
                    AutomationTrigger::Event { .. } => continue,
                }
            }
            let snapshot = (!due.is_empty()).then(|| guard.clone());
            (due, snapshot)
        };

        if let Some(snapshot) = claimed_snapshot {
            let _ = self.persist_automations(snapshot).await;
        }
        if due_automations.is_empty() {
            return;
        }

        let rt = self.get_runtime();
        let mut recorded_count = 0usize;
        for automation in due_automations {
            let mut status = AutomationRunStatus::Succeeded;
            let mut detail: Option<String> = None;
            let (trigger_kind, wait_reason) = match &automation.trigger {
                AutomationTrigger::Event {
                    event: EventTrigger::Wait { reason, .. },
                } => ("wait", reason.as_deref()),
                _ => ("schedule", None),
            };

            if let Some(item_id) = automation.item_id.as_deref() {
                let header = match (trigger_kind, wait_reason) {
                    ("wait", Some(r)) if !r.trim().is_empty() => {
                        format!(
                            "[Automation {}] Wait timer elapsed ({})",
                            automation.id,
                            r.trim()
                        )
                    }
                    ("wait", _) => format!("[Automation {}] Wait timer elapsed", automation.id),
                    _ => format!("[Automation {}] Scheduled trigger", automation.id),
                };
                let body = format!("{header}\n\n{}", automation.prompt);
                let target_id = item_id.to_string();
                let req_id = format!("{trigger_kind}-{}-{current_ms}", automation.id);
                let wake_res = self
                    .run_items(move |store| {
                        let key = ItemKey::Id(target_id);
                        store
                            .comment(&key, "system", &body, None, Some(&req_id), &[])
                            .map_err(|err| err.to_string())?;
                        store.get_item(&key).map_err(|err| err.to_string())
                    })
                    .await;
                match wake_res {
                    Ok(Some(item)) => {
                        if let Ok(payload) = to_json_value(&item) {
                            events.emit(ITEM_UPDATED, payload);
                        }
                    }
                    Ok(None) => {}
                    Err(err) => {
                        status = AutomationRunStatus::Failed;
                        detail = Some(format!("wake failed: {err}"));
                    }
                }
            }

            if let Some(ref rt) = rt {
                let run_tag = format!("{}-{current_ms}", automation.id);
                if let Err(err) = self
                    .dispatch_target_prompt(
                        rt,
                        "flint-automation",
                        &run_tag,
                        Some(&automation.name),
                        &automation.target,
                        &automation.prompt,
                        events,
                    )
                    .await
                {
                    status = AutomationRunStatus::Failed;
                    detail = Some(match detail {
                        Some(prev) => format!("{prev}; dispatch failed: {err}"),
                        None => format!("dispatch failed: {err}"),
                    });
                }
            }

            let mut guard = self.automations_state.lock().await;
            let run_id = guard.next_run_id;
            guard.next_run_id = run_id.saturating_add(1);
            let finished_ms = now_ms();
            let run = AutomationRun {
                id: run_id,
                automation_id: automation.id.clone(),
                dedupe_key: format!("{trigger_kind}:{current_ms}"),
                trigger_kind: trigger_kind.to_string(),
                status,
                detail,
                event: None,
                started_at_ms: current_ms,
                finished_at_ms: finished_ms,
            };
            guard.runs.push(run);
            guard.prune_bounds();
            let snapshot = guard.clone();
            drop(guard);
            let _ = self.persist_automations(snapshot).await;
            recorded_count += 1;
        }

        if recorded_count > 0 {
            events.emit(
                AUTOMATIONS_CHANGED_EVENT,
                json!({ "reason": "runRecorded", "count": recorded_count }),
            );
        }
    }
}

enum DispatchedTargetRun {
    KernelTurn {
        session_id: String,
        rx: tokio::sync::broadcast::Receiver<crate::HostEventEnvelope>,
    },
    AcpTurn {
        rx: tokio::sync::oneshot::Receiver<Result<String, String>>,
    },
}

async fn resolve_cron_acp_client_id(
    rt: &NativeRuntimeHandles,
    target: &CronJobTarget,
) -> (Option<String>, Option<crate::workspace::WorkspaceInfoDto>) {
    let workspace = target.workspace();
    let ws_info = if let Some(ws_id) = workspace
        .workspace_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        rt.workspaces.find_workspace_any(ws_id).await
    } else if !workspace.workspace_path.trim().is_empty() {
        rt.workspaces
            .find_workspace_by_path(&workspace.workspace_path)
            .await
    } else {
        None
    };

    let explicit_agent_acp = match target {
        CronJobTarget::Workspace { launch, .. } => launch
            .agent_type
            .trim()
            .strip_prefix("acp:")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string),
        CronJobTarget::Session {
            session_id,
            workspace,
        } => {
            let sid = session_id.trim();
            if sid.is_empty() {
                None
            } else {
                let scope = crate::sessions::SessionScope {
                    workspace_id: workspace
                        .workspace_id
                        .clone()
                        .or_else(|| ws_info.as_ref().map(|ws| ws.id.clone())),
                    workspace_path: (!workspace.workspace_path.trim().is_empty())
                        .then(|| workspace.workspace_path.clone())
                        .or_else(|| ws_info.as_ref().map(|ws| ws.root_path.clone())),
                    project_workspace_id: None,
                    project_workspace_path: workspace.project_workspace_path.clone(),
                    remote_connection_id: workspace.remote_connection_id.clone(),
                    remote_ssh_host: workspace.remote_ssh_host.clone(),
                };
                rt.sessions
                    .load_session_for_view(scope, sid)
                    .await
                    .ok()
                    .flatten()
                    .and_then(|(meta, _)| {
                        meta.agent_type
                            .trim()
                            .strip_prefix("acp:")
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(ToString::to_string)
                    })
            }
        }
    };

    let client_id = explicit_agent_acp.or_else(|| {
        ws_info
            .as_ref()
            .and_then(crate::acp_bridge::DaemonAcpBridge::external_acp_harness_id)
            .map(ToString::to_string)
    });
    (client_id, ws_info)
}

#[allow(clippy::too_many_arguments)]
async fn finalize_cron_job_run(
    cron_state: &Arc<Mutex<CronJobsFile>>,
    cron_io_lock: &Arc<Mutex<()>>,
    cron_path: &Path,
    events: &DaemonEventBus,
    job_id: &str,
    job_name: &str,
    started_at_ms: i64,
    run_status: CronJobRunStatus,
    last_error: Option<String>,
) {
    let finished_ms = now_ms();
    let duration_ms = u64::try_from(finished_ms.saturating_sub(started_at_ms)).unwrap_or(0);

    let (updated_job, snapshot) = {
        let mut guard = cron_state.lock().await;
        let mut updated = None;
        if let Some(record) = guard.jobs.iter_mut().find(|j| j.id == job_id) {
            record.state.last_run_finished_at_ms = Some(finished_ms);
            record.state.last_duration_ms = Some(duration_ms);
            record.state.last_run_status = Some(run_status);
            record.state.last_error = last_error.clone();
            if run_status == CronJobRunStatus::Ok {
                record.state.consecutive_failures = 0;
            } else if run_status == CronJobRunStatus::Error {
                record.state.consecutive_failures =
                    record.state.consecutive_failures.saturating_add(1);
            }
            record.updated_at_ms = finished_ms;
            updated = Some(record.clone());
        }
        let snapshot = updated.as_ref().map(|_| guard.clone());
        (updated, snapshot)
    };

    if let Some(snapshot) = snapshot {
        let _io_guard = cron_io_lock.lock().await;
        let path = cron_path.to_path_buf();
        let _ = tokio::task::spawn_blocking(move || save_json(&path, &snapshot, "cron jobs")).await;
    }

    events.emit(
        "cron://job-executed",
        json!({
            "jobId": job_id,
            "name": job_name,
            "status": run_status,
            "triggeredAtMs": started_at_ms,
            "finishedAtMs": finished_ms,
            "durationMs": duration_ms,
            "error": last_error,
        }),
    );
    if let Some(ref updated) = updated_job {
        if let Ok(payload) = to_json_value(updated) {
            events.emit("cron://job-updated", payload);
        }
    }
    events.emit(
        CRON_JOBS_CHANGED_EVENT,
        json!({ "reason": "stateChanged", "jobId": job_id }),
    );
}

// ============================================================================
// Command Registration
// ============================================================================

/// Registers all Flint native store commands (Memory 2.0, Durable Items,
/// Super-Agent L2 Chief, Automations, and Cron Jobs) onto `router`.
pub fn register_flint_native_commands(router: &mut DaemonRouter, store: Arc<FlintNativeStore>) {
    register_memory2_commands(router, Arc::clone(&store));
    register_items_commands(router, Arc::clone(&store));
    register_super_agent_commands(router, Arc::clone(&store));
    register_automations_and_cron_commands(router, store);
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct UnifiedWorkerStartRequest {
    #[serde(alias = "worker_id")]
    worker_id: Option<String>,
    title: Option<String>,
    prompt: Option<String>,
    #[serde(alias = "item_id")]
    item_id: Option<String>,
    #[serde(alias = "session_id")]
    session_id: Option<String>,
    #[serde(alias = "workspace_id")]
    workspace_id: Option<String>,
    #[serde(alias = "worktree_path")]
    worktree_path: Option<String>,
    #[serde(alias = "workspace_root")]
    workspace_root: Option<String>,
    branch: Option<String>,
    #[serde(alias = "base_ref")]
    base_ref: Option<String>,
    engine: Option<String>,
    #[serde(alias = "modelId", alias = "model_id")]
    model: Option<String>,
    isolate: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct UnifiedWorkerReadRequest {
    #[serde(alias = "worker_id")]
    worker_id: String,
    #[serde(alias = "tailLines", alias = "tail_lines")]
    tail: Option<usize>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct UnifiedWorkerSendRequest {
    #[serde(alias = "worker_id")]
    worker_id: String,
    content: String,
    mode: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct UnifiedWorkerStopRequest {
    #[serde(alias = "worker_id")]
    worker_id: String,
    reason: Option<String>,
}

async fn list_unified_workers_snapshot(
    store: &FlintNativeStore,
    filter: &WorkerListFilter,
) -> Result<Vec<WorkerSummaryView>, String> {
    let sa_store = store.super_agent_store.clone();
    let (sa_workers, sa_delegations) = tokio::task::spawn_blocking(move || {
        let workers = sa_store.list_workers(true).map_err(|err| err.to_string())?;
        let delegations = sa_store.list_delegations().map_err(|err| err.to_string())?;
        Ok::<_, String>((workers, delegations))
    })
    .await
    .map_err(|err| err.to_string())??;

    Ok(store.worker_runtime.list_unified(
        &sa_workers,
        &sa_delegations,
        &store.tracked_worker_sessions,
        &store.tracked_delegation_sessions,
        filter,
    ))
}

async fn start_unified_standalone_worker(
    store: Arc<FlintNativeStore>,
    req: UnifiedWorkerStartRequest,
    require_explicit_title: bool,
    events: DaemonEventBus,
) -> Result<WorkerSummaryView, String> {
    let prompt_trimmed = req
        .prompt
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let title = match req
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(t) => t.to_string(),
        None if !require_explicit_title => prompt_trimmed
            .as_deref()
            .and_then(|p| p.lines().next())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| crate::worktree_runtime::truncate_report(s, 120))
            .ok_or_else(|| "Worker title or prompt is required".to_string())?,
        None => return Err("Worker title is required".to_string()),
    };

    let worker_id = req
        .worker_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    if worker_id.starts_with("wrk_") || worker_id.starts_with("dlg_") {
        return Err(
            "Super-Agent workers must be launched through the Super-Agent ledger".to_string(),
        );
    }

    let workspace_id = req
        .workspace_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let mut target_path = req
        .worktree_path
        .as_deref()
        .or(req.workspace_root.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    if target_path.is_none() {
        if let (Some(rt), Some(ws_id)) = (store.get_runtime(), workspace_id.as_deref()) {
            target_path = rt
                .workspaces
                .find_workspace_any(ws_id)
                .await
                .map(|ws| ws.root_path)
                .filter(|p| !p.trim().is_empty());
        }
    }

    let base_ref = req
        .base_ref
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let requested_branch = req
        .branch
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let mut worktree_handle: Option<IsolatedWorktreeHandle> = None;
    let mut final_worktree_path = target_path.clone();
    let mut final_branch = requested_branch.clone();
    let mut final_worktree_id: Option<String> = None;

    if req.isolate {
        let repo_root = target_path.as_deref().ok_or_else(|| {
            "Isolated worker requires a Git 'workspaceRoot' or 'worktreePath'".to_string()
        })?;
        let handle = store
            .worktrees
            .create_isolated_worktree(
                repo_root,
                &worker_id,
                base_ref.as_deref(),
                requested_branch.as_deref().or(Some(&title)),
            )
            .await?;
        final_worktree_id = Some(handle.worktree_id.clone());
        final_worktree_path = Some(handle.worktree_path.clone());
        final_branch = Some(handle.branch.clone());
        worktree_handle = Some(handle);
    }

    let engine = req
        .engine
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Standard")
        .to_string();
    let model = req
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let item_id = req
        .item_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let session_id = req
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let now = worker_now_rfc3339();
    let view = WorkerSummaryView {
        id: worker_id.clone(),
        item_id: item_id.clone(),
        title: title.clone(),
        status: "starting".to_string(),
        session_id: session_id.clone(),
        workspace_id: workspace_id.clone(),
        worktree_path: final_worktree_path.clone(),
        branch: final_branch,
        engine: engine.clone(),
        last_report: prompt_trimmed.clone(),
        started_at: now.clone(),
        updated_at: now,
        mission_id: None,
        worktree_id: final_worktree_id,
        model: model.clone(),
        kind: Some("standalone".to_string()),
    };

    if let Err(err) = store
        .worker_runtime
        .register_standalone(view.clone(), worktree_handle.clone())
    {
        if let Some(wt) = worktree_handle {
            let _ = store
                .worktrees
                .cleanup_worktree_with_id(
                    &wt.repo_root,
                    &wt.worktree_path,
                    Some(&wt.branch),
                    Some(&wt.worktree_id),
                )
                .await;
        }
        return Err(err);
    }

    if let Some(ref linked_item) = item_id {
        let items_store = store.items_store.clone();
        let key = ItemKey::Id(linked_item.clone());
        let target = worker_id.clone();
        let label = title.clone();
        let _ = tokio::task::spawn_blocking(move || {
            items_store.link(
                &key,
                "worker",
                AddItemLink {
                    kind: LinkKind::Worker,
                    target,
                    label: Some(label),
                    status: Some("starting".to_string()),
                },
            )
        })
        .await;
    }

    emit_worker_updated(&events, &view);

    // If a live runtime is attached and the caller supplied an executable prompt
    // (or invoked `flint_worker_start`), run the worker asynchronously.
    let execution_prompt = prompt_trimmed.or_else(|| (!require_explicit_title).then_some(title.clone()));
    if let (Some(rt), Some(exec_prompt)) = (store.get_runtime(), execution_prompt) {
        let dedicated_worker_session = session_id.is_none();
        let exec_session_id =
            session_id.unwrap_or_else(|| format!("flint-bg-worker-{worker_id}"));
        store
            .tracked_worker_sessions
            .insert(worker_id.clone(), exec_session_id.clone());
        store
            .worker_runtime
            .set_session_id(&worker_id, exec_session_id.clone());

        let bg_store = Arc::clone(&store);
        let bg_events = events.clone();
        let bg_worker_id = worker_id.clone();
        let bg_title = title.clone();
        let bg_item_id = item_id.clone();
        let bg_dir = final_worktree_path.clone();
        let bg_ws_id = workspace_id.clone();
        tokio::spawn(async move {
            if bg_store.worker_runtime.is_stop_requested(&bg_worker_id)
                || !bg_store.tracked_worker_sessions.contains_key(&bg_worker_id)
            {
                bg_store.tracked_worker_sessions.remove(&bg_worker_id);
                return;
            }
            if let Some(working_view) =
                bg_store
                    .worker_runtime
                    .set_status(&bg_worker_id, "working", None)
            {
                emit_worker_updated(&bg_events, &working_view);
            }

            let turn_res: Result<String, String> =
                if let Some(client_id) = engine.strip_prefix("acp:").map(str::trim).filter(|s| !s.is_empty()) {
                    let turn_id =
                        format!("bg_turn_{}", &Uuid::new_v4().simple().to_string()[..12]);
                    let res = rt
                        .acp_bridge
                        .run_delegated_acp_turn(
                            crate::acp_bridge::DelegatedAcpTurnRequest {
                                client_id: client_id.to_string(),
                                session_id: exec_session_id.clone(),
                                turn_id,
                                prompt: exec_prompt,
                                original_prompt: Some(bg_title.clone()),
                                assistant_workspace: None,
                                workspace_id: bg_ws_id.clone(),
                                workspace_path: bg_dir.clone(),
                                model_id: model.clone(),
                                profile_dir: None,
                                reasoning_preset: None,
                                fast_mode: None,
                                session_name: Some(bg_title.clone()),
                                timeout_seconds: None,
                                permission_ceiling: Some(openbitfun_acp::client::AcpClientPermissionMode::AllowOnce),
                                is_worker_session: true,
                            },
                            &rt.workspaces,
                            &rt.events,
                        )
                        .await;
                    if let Ok(ref text) = res {
                        bg_store.worker_runtime.append_transcript(&bg_worker_id, text);
                    }
                    res
                } else {
                    let mut rx = rt.events.subscribe();
                    let open_req = crate::kernel::OpenKernelSessionRequest {
                        session_id: exec_session_id.clone(),
                        workspace_path: bg_dir.clone(),
                        workspace_id: bg_ws_id.clone(),
                        remote_connection_id: None,
                        preset_id: Some("standard".to_string()),
                        model_id: model.clone(),
                        reasoning_effort: None,
                        service_tier: None,
                        permission_policy: Some("full_access".to_string()),
                        assistant_id: None,
                        is_assistant_workspace: Some(false),
                        inject_chief_context: Some(false),
                        legacy_session_dir: None,
                    };
                    async {
                        rt.kernel.open_session(open_req, rt.events.clone()).await?;
                        if bg_store.worker_runtime.is_stop_requested(&bg_worker_id)
                            || !bg_store.tracked_worker_sessions.contains_key(&bg_worker_id)
                        {
                            return Err("cancelled".to_string());
                        }
                        rt.kernel.prepare_turn_context(
                            &exec_session_id,
                            crate::kernel::TurnStartMetadata {
                                user_input: exec_prompt.clone(),
                                original_user_input: Some(bg_title.clone()),
                                user_message_metadata: dedicated_worker_session.then(|| json!({
                                    "sessionRelationship": { "kind": "subagent" }
                                })),
                                workspace_path: bg_dir.clone(),
                                workspace_id: bg_ws_id.clone(),
                                remote_connection_id: None,
                            },
                        );
                        rt.kernel
                            .submit_turn(&exec_session_id, exec_prompt, Vec::new())?;
                        wait_for_kernel_turn_with_sink(
                            &rt.kernel,
                            &exec_session_id,
                            None,
                            &mut rx,
                            Some((&bg_store.worker_runtime, &bg_worker_id)),
                            None,
                        )
                        .await
                    }
                    .await
                };

            bg_store.tracked_worker_sessions.remove(&bg_worker_id);
            rt.kernel.close_session(&exec_session_id);

            let (final_status, report) = if bg_store.worker_runtime.is_stop_requested(&bg_worker_id)
            {
                ("stopped", "Worker stopped".to_string())
            } else {
                match turn_res {
                    Ok(output)
                        if flint_super_agent::detect_terminal_provider_error(&output).is_some() =>
                    {
                        ("failed", output)
                    }
                    Ok(output) => (
                        "completed",
                        if output.trim().is_empty() {
                            format!("Completed worker task: {bg_title}")
                        } else {
                            output
                        },
                    ),
                    Err(err) if err == "cancelled" => ("stopped", "Worker cancelled".to_string()),
                    Err(err) => ("failed", err),
                }
            };

            if let Some(updated_view) = bg_store.worker_runtime.set_status(
                &bg_worker_id,
                final_status,
                Some(report.clone()),
            ) {
                emit_worker_updated(&bg_events, &updated_view);
            }

            if let Some(linked_item) = bg_item_id {
                let items_store = bg_store.items_store.clone();
                let key = ItemKey::Id(linked_item);
                let wid = bg_worker_id.clone();
                let sid = exec_session_id.clone();
                let status_owned = final_status.to_string();
                let _ = tokio::task::spawn_blocking(move || {
                    items_store.record_worker(
                        &key,
                        &wid,
                        &status_owned,
                        &report,
                        &json!({
                            "workerId": wid,
                            "actorSessionId": sid,
                            "status": status_owned,
                        }),
                    )
                })
                .await;
            }
        });
    }

    Ok(view)
}

async fn send_message_to_unified_worker(
    store: &FlintNativeStore,
    worker_id: &str,
    content: &str,
    mode: &str,
    allow_delegation: bool,
    events: &DaemonEventBus,
) -> Result<Option<WorkerSummaryView>, String> {
    let trimmed_id = worker_id.trim();
    let trimmed_content = content.trim();
    if trimmed_id.is_empty() {
        return Err("Missing 'workerId' parameter".to_string());
    }
    if trimmed_content.is_empty() {
        return Err("Missing 'content' parameter".to_string());
    }
    if !allow_delegation && trimmed_id.starts_with("dlg_") {
        return Ok(None);
    }

    let workers = list_unified_workers_snapshot(store, &WorkerListFilter::default()).await?;
    let Some(mut view) = workers.into_iter().find(|w| w.id == trimmed_id) else {
        return Ok(None);
    };

    if mode.eq_ignore_ascii_case("resume") && view.status == "interrupted" && trimmed_id.starts_with("wrk_") {
        let coord = store.coordinator();
        let req = ResumeWorkerRequest {
            worker_id: trimmed_id.to_string(),
            override_engine: None,
        };
        let resumed = tokio::task::spawn_blocking(move || coord.resume_interrupted_worker(req))
            .await
            .map_err(|err| err.to_string())?
            .map_err(|err| err.to_string())?;
        let updated = store
            .worker_runtime
            .upsert_view(worker_summary_from_super_agent(&resumed, view.session_id.clone()));
        emit_worker_updated(events, &updated);
        if let Ok(payload) = to_json_value(&resumed) {
            events.emit(SUPER_AGENT_UPDATED_EVENT, payload);
        }
        return Ok(Some(updated));
    }

    if is_terminal_wire_status(&view.status) || store.worker_runtime.is_stop_requested(trimmed_id) {
        return Ok(None);
    }

    let active_session = store
        .tracked_worker_sessions
        .get(trimmed_id)
        .map(|s| s.value().clone())
        .or_else(|| {
            store
                .tracked_delegation_sessions
                .get(trimmed_id)
                .map(|s| s.value().clone())
        })
        .or_else(|| view.session_id.clone());

    if let (Some(rt), Some(session_id)) = (store.get_runtime(), active_session.as_deref()) {
        if let Some(client_id) = view
            .engine
            .strip_prefix("acp:")
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if rt.acp_bridge.is_session_running(session_id) {
                let delivered = rt
                    .acp_bridge
                    .steer_session(
                        &rt.workspaces,
                        client_id,
                        session_id,
                        view.workspace_id.as_deref(),
                        view.worktree_path.as_deref(),
                        trimmed_content,
                        &[],
                    )
                    .await
                    .map_err(|err| format!("Failed to steer ACP worker {trimmed_id}: {err}"))?;
                if !delivered {
                    return Ok(None);
                }
            } else if mode.eq_ignore_ascii_case("steer") {
                return Ok(None);
            }
        } else if rt.kernel.has_session(session_id) {
            let res = if mode.eq_ignore_ascii_case("follow_up") {
                rt.kernel
                    .queue_follow_up(session_id, trimmed_content.to_string(), Vec::new())
                    .map(Some)
            } else {
                match rt
                    .kernel
                    .try_steer_turn(session_id, trimmed_content.to_string(), Vec::new())
                {
                    Ok(Some(id)) => Ok(Some(id)),
                    Ok(None) => rt
                        .kernel
                        .queue_follow_up(session_id, trimmed_content.to_string(), Vec::new())
                        .map(Some),
                    Err(err) => Err(err),
                }
            };
            if let Err(err) = res {
                return Err(format!("Failed to {mode} kernel worker {trimmed_id}: {err}"));
            }
        }
    }

    view.status = "working".to_string();
    view.last_report = Some(crate::worktree_runtime::truncate_report(
        trimmed_content,
        1_600,
    ));
    view.updated_at = worker_now_rfc3339();
    let updated = store.worker_runtime.upsert_view(view);
    store
        .worker_runtime
        .append_transcript(trimmed_id, &format!("\n[{mode}] {trimmed_content}\n"));
    emit_worker_updated(events, &updated);
    Ok(Some(updated))
}

async fn stop_unified_worker(
    store: &FlintNativeStore,
    worker_id: &str,
    reason: Option<&str>,
    events: &DaemonEventBus,
) -> Result<bool, String> {
    let trimmed_id = worker_id.trim();
    if trimmed_id.is_empty() {
        return Err("Missing 'workerId' parameter".to_string());
    }

    let stop_note = reason
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Stopped by user")
        .to_string();

    // 1. Check if this is a Super-Agent L0 worker (`wrk_*` or in `SuperAgentStore`).
    let sa_worker = {
        let sa_store = store.super_agent_store.clone();
        let wid = trimmed_id.to_string();
        tokio::task::spawn_blocking(move || -> Result<_, String> {
            let worker = sa_store.get_worker(&wid).map_err(|e| e.to_string())?;
            let mission_ws = match worker.as_ref() {
                Some(w) => sa_store
                    .get_mission(&w.mission_id)
                    .map_err(|e| e.to_string())?
                    .and_then(|m| m.workspace_path),
                None => None,
            };
            Ok((worker, mission_ws))
        })
        .await
        .map_err(|err| err.to_string())??
    };

    if let (Some(worker), mission_ws) = sa_worker {
        store.worker_runtime.mark_stop_requested(trimmed_id);
        let coord = store.coordinator();
        let wid_for_cancel = trimmed_id.to_string();
        let cancelled = tokio::task::spawn_blocking(move || coord.cancel_worker(&wid_for_cancel))
            .await
            .map_err(|err| err.to_string())?
            .map_err(|err| err.to_string())?;
        let cancelled_in_ledger = !cancelled.is_empty();

        let mut stopped_live = false;
        if let Some((_, session_id)) = store.tracked_worker_sessions.remove(trimmed_id) {
            stopped_live = true;
            if let Some(rt) = store.get_runtime() {
                let _ = rt.kernel.cancel_turn(&session_id);
                rt.kernel.close_session(&session_id);
                let _ = rt.acp_bridge.cancel_session(&session_id).await;
            }
        }

        if let Some(handle) = store.worker_runtime.take_worktree_handle(trimmed_id) {
            let _ = store
                .worktrees
                .cleanup_worktree_with_id(
                    &handle.repo_root,
                    &handle.worktree_path,
                    Some(&handle.branch),
                    Some(&handle.worktree_id),
                )
                .await;
        } else if worker.uses_worktree {
            if let (Some(root), Some(wt_path)) =
                (mission_ws.as_deref(), worker.worktree_path.as_deref())
            {
                let _ = store
                    .worktrees
                    .cleanup_worktree_with_id(
                        root,
                        wt_path,
                        worker.branch.as_deref(),
                        worker.worktree_id.as_deref(),
                    )
                    .await;
            }
        }

        let updated = store
            .worker_runtime
            .set_status(trimmed_id, "stopped", Some(stop_note))
            .unwrap_or_else(|| {
                let mut v = worker_summary_from_super_agent(&worker, None);
                v.status = "stopped".to_string();
                v.updated_at = worker_now_rfc3339();
                store.worker_runtime.upsert_view(v)
            });

        if cancelled_in_ledger || stopped_live {
            events.emit(
                SUPER_AGENT_UPDATED_EVENT,
                json!({ "workerId": trimmed_id, "missionId": worker.mission_id }),
            );
            emit_worker_updated(events, &updated);
            return Ok(true);
        }
        return Ok(false);
    }

    // 2. Check if this is a Super-Agent delegation (`dlg_*` or in `SuperAgentStore`).
    let sa_delegation = {
        let sa_store = store.super_agent_store.clone();
        let did = trimmed_id.to_string();
        tokio::task::spawn_blocking(move || sa_store.get_delegation(&did))
            .await
            .map_err(|err| err.to_string())?
            .map_err(|err| err.to_string())?
    };

    if let Some(delegation) = sa_delegation {
        store.worker_runtime.mark_stop_requested(trimmed_id);
        // P1-10: Capture owned verify-gate job IDs BEFORE transition clears waiting metadata.
        let owned_verify_job_ids: Vec<String> = {
            let sa_store_pre = store.super_agent_store.clone();
            let mid = delegation.mission_id.clone();
            tokio::task::spawn_blocking(move || {
                sa_store_pre
                    .active_verify_job_ids_for_missions(&[mid])
                    .unwrap_or_default()
            })
            .await
            .unwrap_or_default()
        };
        let coord = store.coordinator();
        let did = trimmed_id.to_string();
        let note_for_dlg = stop_note.clone();
        let transitioned = tokio::task::spawn_blocking(move || {
            coord.transition_delegation(&did, DelegationStatus::Cancelled, Some(&note_for_dlg))
        })
        .await
        .map_err(|err| err.to_string())?
        .map_err(|err| err.to_string())?;

        let mut stopped_live = false;
        store.delegation_baselines.remove(trimmed_id);
        store.delegation_mandates.remove(trimmed_id);
        store.tracked_delegation_attempts.remove(trimmed_id);
        if let Some((_, session_id)) = store.tracked_delegation_sessions.remove(trimmed_id) {
            stopped_live = true;
            if let Some(rt) = store.get_runtime() {
                let _ = rt.kernel.cancel_turn(&session_id);
                rt.kernel.close_session(&session_id);
                let _ = rt.acp_bridge.cancel_session(&session_id).await;
            }
        }
        // Cancellation must not leave orphaned wake jobs or non-wake verify jobs:
        // stop every exact owned verify-gate job ID AND every wake job bound to the session.
        if let Some(adapter) = crate::mcp_orchestration::live_bg_job_adapter() {
            for job_id in &owned_verify_job_ids {
                let _ = adapter.cancel_bg_job_by_id(job_id).await;
            }
            let wake_session = delegation
                .session_id
                .clone()
                .filter(|session| !session.trim().is_empty());
            if let Some(wake_session) = wake_session {
                let cancelled = adapter.cancel_session_wake_jobs(&wake_session).await;
                if !cancelled.is_empty() {
                    log::info!(
                        "Cancelled {} background wake job(s) of stopped delegation {trimmed_id}: {cancelled:?}",
                        cancelled.len()
                    );
                }
            }
        }

        let updated = store
            .worker_runtime
            .set_status(trimmed_id, "stopped", Some(stop_note))
            .unwrap_or_else(|| {
                let mut v = worker_summary_from_delegation(&delegation, None);
                v.status = "stopped".to_string();
                v.updated_at = worker_now_rfc3339();
                store.worker_runtime.upsert_view(v)
            });

        if transitioned || stopped_live {
            events.emit(
                SUPER_AGENT_UPDATED_EVENT,
                json!({
                    "delegationId": trimmed_id,
                    "missionId": delegation.mission_id,
                    "status": DelegationStatus::Cancelled.as_str(),
                }),
            );
            emit_worker_updated(events, &updated);
            return Ok(true);
        }
        return Ok(false);
    }

    // 3. Standalone background worker tracked in `DaemonWorkerRuntime`.
    let Some(entry) = store.worker_runtime.get_entry(trimmed_id) else {
        return Ok(false);
    };
    if is_terminal_wire_status(&entry.view.status) {
        return Ok(false);
    }
    store.worker_runtime.mark_stop_requested(trimmed_id);

    if let Some((_, session_id)) = store.tracked_worker_sessions.remove(trimmed_id) {
        if let Some(rt) = store.get_runtime() {
            let _ = rt.kernel.cancel_turn(&session_id);
            rt.kernel.close_session(&session_id);
            let _ = rt.acp_bridge.cancel_session(&session_id).await;
        }
    }

    if let Some(handle) = store.worker_runtime.take_worktree_handle(trimmed_id) {
        let _ = store
            .worktrees
            .cleanup_worktree_with_id(
                &handle.repo_root,
                &handle.worktree_path,
                Some(&handle.branch),
                Some(&handle.worktree_id),
            )
            .await;
    }

    if let Some(updated) = store
        .worker_runtime
        .set_status(trimmed_id, "stopped", Some(stop_note))
    {
        emit_worker_updated(events, &updated);
    }
    Ok(true)
}

/// Registers unified `flint_worker_*` commands (`flint_worker_list`,
/// `flint_worker_read`, `flint_worker_dispatch`, `flint_worker_start`,
/// `flint_worker_steer`, `flint_worker_send`, `flint_worker_stop`) onto `router`.
///
/// Register this AFTER `chat_ai::register_chat_ai_commands_with_runtime` in
/// `lib.rs` so it cleanly supersedes legacy stub worker handlers and unifies
/// standalone background workers with Super-Agent L0 workers & delegations.
pub fn register_unified_worker_commands(router: &mut DaemonRouter, store: Arc<FlintNativeStore>) {
    {
        let store = Arc::clone(&store);
        router.register("flint_worker_list", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let filter: WorkerListFilter =
                    serde_json::from_value(req.clone()).unwrap_or_default();
                let workers = list_unified_workers_snapshot(&store, &filter).await?;
                to_json_value(workers)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_worker_read", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req: UnifiedWorkerReadRequest = parse_request(&params)?;
                let worker_id = req.worker_id.trim();
                if worker_id.is_empty() {
                    return Err("Missing 'workerId' parameter".to_string());
                }
                let workers =
                    list_unified_workers_snapshot(&store, &WorkerListFilter::default()).await?;
                let worker = workers
                    .into_iter()
                    .find(|w| w.id == worker_id)
                    .ok_or_else(|| format!("Worker not found: {worker_id}"))?;

                let mut files_changed = Vec::new();
                let mut diff_stats = None;
                if let Ok(Some(sa_worker)) = {
                    let sa_store = store.super_agent_store.clone();
                    let wid = worker_id.to_string();
                    tokio::task::spawn_blocking(move || sa_store.get_worker(&wid))
                        .await
                        .map_err(|err| err.to_string())?
                } {
                    if let Some(handoff) = sa_worker.handoff {
                        files_changed = handoff.files_changed;
                        diff_stats = handoff.diff_stats;
                    }
                }
                if files_changed.is_empty() && diff_stats.is_none() {
                    if let Some(wt_path) = worker
                        .worktree_path
                        .as_deref()
                        .map(str::trim)
                        .filter(|p| !p.is_empty() && Path::new(p).is_dir())
                    {
                        let base_ref = store
                            .worker_runtime
                            .get_worktree_handle(worker_id)
                            .map(|h| h.base_ref)
                            .filter(|r| !r.is_empty());
                        if let Ok((files, stats)) =
                            inspect_worktree_diff(wt_path, base_ref.as_deref()).await
                        {
                            files_changed = files;
                            if !stats.trim().is_empty() {
                                diff_stats = Some(stats);
                            }
                        }
                    }
                }

                let view = store.worker_runtime.build_read_view(
                    worker,
                    req.tail,
                    files_changed,
                    diff_stats,
                );
                to_json_value(view)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_worker_dispatch", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req: UnifiedWorkerStartRequest = parse_request(&params)?;
                let view = start_unified_standalone_worker(store, req, true, events).await?;
                to_json_value(view)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_worker_start", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req: UnifiedWorkerStartRequest = parse_request(&params)?;
                let view = start_unified_standalone_worker(store, req, false, events).await?;
                to_json_value(view)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_worker_steer", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req: UnifiedWorkerSendRequest = parse_request(&params)?;
                let updated = send_message_to_unified_worker(
                    &store,
                    &req.worker_id,
                    &req.content,
                    "steer",
                    false,
                    &events,
                )
                .await?;
                Ok(Value::Bool(updated.is_some()))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_worker_send", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req: UnifiedWorkerSendRequest = parse_request(&params)?;
                let mode = req
                    .mode
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("steer");
                let updated = send_message_to_unified_worker(
                    &store,
                    &req.worker_id,
                    &req.content,
                    mode,
                    true,
                    &events,
                )
                .await?
                .ok_or_else(|| {
                    format!(
                        "Worker not found or already terminal: {}",
                        req.worker_id.trim()
                    )
                })?;
                to_json_value(updated)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_worker_stop", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req: UnifiedWorkerStopRequest = parse_request(&params)?;
                let stopped = stop_unified_worker(
                    &store,
                    &req.worker_id,
                    req.reason.as_deref(),
                    &events,
                )
                .await?;
                Ok(Value::Bool(stopped))
            }
        });
    }
}

fn register_memory2_commands(router: &mut DaemonRouter, store: Arc<FlintNativeStore>) {
    {
        let store = Arc::clone(&store);
        router.register("memory_workbench_list", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let options: MemoryListOptions =
                    serde_json::from_value(req.clone()).unwrap_or_default();
                let engine = store.open_memory_engine(req).await?;
                let snapshot = engine.list(options).await.map_err(|err| err.to_string())?;
                to_json_value(snapshot)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("memory_workbench_search", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let request: MemorySearchRequest = parse_request(&params)?;
                let engine = store.open_memory_engine(req).await?;
                let response = engine
                    .search(request)
                    .await
                    .map_err(|err| err.to_string())?;
                to_json_value(response)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("memory_workbench_remember", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let request: MemoryRememberRequest = parse_request(&params)?;
                let engine = store.open_memory_engine(req).await?;
                let entry = engine
                    .remember(request)
                    .await
                    .map_err(|err| err.to_string())?;
                events.emit(
                    MEMORY_UPDATED_EVENT,
                    json!({
                        "action": "remembered",
                        "id": entry.id,
                        "scope": entry.scope,
                    }),
                );
                to_json_value(entry)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("memory_workbench_get_entry", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let request: MemoryEntryIdRequest = parse_request(&params)?;
                let engine = store.open_memory_engine(req).await?;
                let snapshot = engine
                    .list(MemoryListOptions {
                        scope: None,
                        include_superseded: Some(true),
                    })
                    .await
                    .map_err(|err| err.to_string())?;
                let found: Option<MemoryEntry> = snapshot
                    .entries
                    .into_iter()
                    .find(|entry| entry.id == request.id);
                to_json_value(found)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("memory_workbench_update_entry", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let request: MemoryUpdateEntryRequest = parse_request(&params)?;
                let engine = store.open_memory_engine(req).await?;
                let entry = engine
                    .update_entry(&request.id, request.patch)
                    .await
                    .map_err(|err| err.to_string())?;
                events.emit(
                    MEMORY_UPDATED_EVENT,
                    json!({
                        "action": "updated",
                        "id": entry.id,
                        "scope": entry.scope,
                    }),
                );
                to_json_value(entry)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("memory_workbench_forget_entry", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let request: MemoryEntryIdRequest = parse_request(&params)?;
                let engine = store.open_memory_engine(req).await?;
                let forgotten = engine
                    .forget(&request.id)
                    .await
                    .map_err(|err| err.to_string())?;
                if forgotten {
                    events.emit(
                        MEMORY_UPDATED_EVENT,
                        json!({ "action": "forgotten", "id": request.id }),
                    );
                }
                Ok(Value::Bool(forgotten))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("memory_workbench_consolidate", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let request: MemoryConsolidateRequest = parse_request(&params)?;
                let engine = store.open_memory_engine(req).await?;
                let plan = engine
                    .consolidate(request.scope)
                    .await
                    .map_err(|err| err.to_string())?;
                let response = MemoryConsolidateResponse {
                    changed: plan.changed(),
                    summary: plan.summary(),
                };
                events.emit(
                    MEMORY_UPDATED_EVENT,
                    json!({
                        "action": "consolidated",
                        "scope": request.scope,
                        "changed": response.changed,
                        "summary": response.summary,
                    }),
                );
                to_json_value(response)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register(
            "memory_workbench_consolidation_diff",
            move |params, _events| {
                let store = Arc::clone(&store);
                async move {
                    let req = unwrap_request(&params);
                    let request: MemoryConsolidationDiffRequest =
                        serde_json::from_value(req.clone()).unwrap_or_default();
                    let engine = store.open_memory_engine(req).await?;
                    let diff = engine
                        .consolidation_diff(request.commit_id)
                        .await
                        .map_err(|err| err.to_string())?;
                    to_json_value(diff)
                }
            },
        );
    }

    {
        let store = Arc::clone(&store);
        router.register(
            "memory_workbench_rollback_consolidation",
            move |params, events| {
                let store = Arc::clone(&store);
                async move {
                    let req = unwrap_request(&params);
                    let request: MemoryRollbackRequest = parse_request(&params)?;
                    let engine = store.open_memory_engine(req).await?;
                    let result = engine
                        .rollback_consolidation(&request.commit_id)
                        .await
                        .map_err(|err| err.to_string())?;
                    events.emit(
                        MEMORY_UPDATED_EVENT,
                        json!({
                            "action": "rolled_back",
                            "commitId": result.commit_id,
                            "restoredFiles": result.restored_files,
                        }),
                    );
                    to_json_value(result)
                }
            },
        );
    }

    {
        let store = Arc::clone(&store);
        router.register("memory_workbench_reindex", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let engine = store.open_memory_engine(req).await?;
                let indexed = engine.reindex().await.map_err(|err| err.to_string())?;
                Ok(json!({ "indexedCount": indexed }))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register(
            "memory_cloud_embedding_get_config",
            move |params, _events| {
                let store = Arc::clone(&store);
                async move {
                    let req = unwrap_request(&params);
                    let engine = store.open_memory_engine(req).await?;
                    let view = engine
                        .cloud_embedding_config()
                        .await
                        .map_err(|err| err.to_string())?;
                    to_json_value(view)
                }
            },
        );
    }

    {
        let store = Arc::clone(&store);
        router.register(
            "memory_cloud_embedding_set_config",
            move |params, events| {
                let store = Arc::clone(&store);
                async move {
                    let req = unwrap_request(&params);
                    let write_val = req.get("config").unwrap_or(req);
                    let config: CloudEmbeddingConfigWrite =
                        serde_json::from_value(write_val.clone()).map_err(|err| {
                            format!("Invalid cloud embedding config parameters: {err}")
                        })?;
                    let updated_api_key = config
                        .api_key
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned);
                    let engine = store.open_memory_engine(req).await?;
                    let view = engine
                        .set_cloud_embedding_config(config)
                        .await
                        .map_err(|err| err.to_string())?;

                    // Keep Chief's cloud vector key in sync when both use CloudOpenAi on the
                    // same endpoint/model (or when Chief has no key yet), so users paste once.
                    if let Some(new_key) = updated_api_key {
                        let coord = store.coordinator();
                        if let Ok(chief_cfg) = coord.memory().get_vector_config().await {
                            let same_target = chief_cfg.provider_kind
                                == flint_super_agent::VectorProviderKind::CloudOpenAi
                                && (!chief_cfg.has_api_key
                                    || chief_cfg.endpoint.trim().is_empty()
                                    || (chief_cfg
                                        .endpoint
                                        .trim()
                                        .eq_ignore_ascii_case(view.endpoint.trim())
                                        && chief_cfg
                                            .model
                                            .trim()
                                            .eq_ignore_ascii_case(view.model.trim())));
                            if same_target {
                                if let Ok(synced) = coord
                                    .memory()
                                    .set_vector_config(flint_super_agent::VectorModelConfigWrite {
                                        enabled: chief_cfg.enabled,
                                        provider_kind: chief_cfg.provider_kind,
                                        endpoint: if chief_cfg.endpoint.trim().is_empty() {
                                            view.endpoint.clone()
                                        } else {
                                            chief_cfg.endpoint
                                        },
                                        model: if chief_cfg.model.trim().is_empty() {
                                            view.model.clone()
                                        } else {
                                            chief_cfg.model
                                        },
                                        dimensions: chief_cfg.dimensions,
                                        api_key: Some(new_key),
                                    })
                                    .await
                                {
                                    if let Ok(val) = to_json_value(&synced) {
                                        events.emit(SUPER_AGENT_UPDATED_EVENT, val);
                                    }
                                }
                            }
                        }
                    }

                    // Trigger a deduplicated background embedding backfill when cloud embeddings
                    // are enabled with a stored key so missing historical vectors catch up immediately.
                    if view.enabled && view.has_api_key {
                        static EMBEDDING_BACKFILL_ACTIVE: std::sync::atomic::AtomicBool =
                            std::sync::atomic::AtomicBool::new(false);
                        if EMBEDDING_BACKFILL_ACTIVE
                            .compare_exchange(
                                false,
                                true,
                                std::sync::atomic::Ordering::AcqRel,
                                std::sync::atomic::Ordering::Acquire,
                            )
                            .is_ok()
                        {
                            let bg_events = events.clone();
                            tokio::spawn(async move {
                                struct BackfillGuard(&'static std::sync::atomic::AtomicBool);
                                impl Drop for BackfillGuard {
                                    fn drop(&mut self) {
                                        self.0.store(false, std::sync::atomic::Ordering::Release);
                                    }
                                }
                                let _guard = BackfillGuard(&EMBEDDING_BACKFILL_ACTIVE);
                                match engine.backfill_configured_embeddings().await {
                                    Ok(()) => {
                                        bg_events.emit(
                                            MEMORY_UPDATED_EVENT,
                                            json!({ "action": "embedding_backfill_completed" }),
                                        );
                                    }
                                    Err(err) => {
                                        log::warn!(
                                            "memory: post-config background embedding backfill failed: {err}"
                                        );
                                    }
                                }
                            });
                        }
                    }

                    events.emit(
                        MEMORY_UPDATED_EVENT,
                        json!({ "action": "embedding_config_updated" }),
                    );
                    to_json_value(view)
                }
            },
        );
    }

    {
        let store = Arc::clone(&store);
        router.register("memory_cloud_embedding_test", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let request: CloudEmbeddingTestRequest = parse_request(&params)?;
                let engine = store.open_memory_engine(req).await?;
                let result = engine
                    .test_cloud_embedding(request)
                    .await
                    .map_err(|err| err.to_string())?;
                to_json_value(result)
            }
        });
    }
}

fn register_items_commands(router: &mut DaemonRouter, store: Arc<FlintNativeStore>) {
    {
        let store = Arc::clone(&store);
        router.register("flint_item_list", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let request: ListItemsRequest =
                    serde_json::from_value(req.clone()).unwrap_or_default();
                let items = store
                    .run_items(move |items_store| {
                        let mut items = items_store
                            .list(request.all)
                            .map_err(|err| err.to_string())?;
                        if let Some(path) = request.workspace_path.as_deref() {
                            items.retain(|item| {
                                item.workspace_path
                                    .as_deref()
                                    .is_none_or(|root| root == path)
                            });
                        }
                        Ok(items)
                    })
                    .await?;
                to_json_value(items)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_item_get", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let key = extract_item_key(req)?;
                let item: Option<FlintItem> = store
                    .run_items(move |items_store| {
                        items_store.get_item(&key).map_err(|err| err.to_string())
                    })
                    .await?;
                to_json_value(item)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_item_events", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let request: ItemEventsRequest = parse_request(&params)?;
                let key =
                    resolve_item_key_from_parts(request.item_id.as_deref(), request.number)?;
                let before = parse_before_cursor(request.before.as_ref())?;
                let response = store
                    .run_items(move |items_store| {
                        if request.newest || before.is_some() {
                            if request.after.is_some() {
                                return Err(
                                    "Cannot combine forward and backward paging".to_string()
                                );
                            }
                            let page = items_store
                                .newest_events_page(&key, before, request.limit)
                                .map_err(|err| err.to_string())?;
                            return Ok(ItemEventsResponse::Earlier(EarlierItemEventsPage {
                                events: page.events,
                                next_cursor: page.next_cursor.map(|seq| seq.to_string()),
                            }));
                        }
                        let page = items_store
                            .events_page(&key, request.after, request.limit)
                            .map_err(|err| err.to_string())?;
                        Ok(ItemEventsResponse::Forward(page))
                    })
                    .await?;
                to_json_value(response)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_item_create", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let request: CreateItem = parse_request(&params)?;
                let item = store
                    .run_items(move |items_store| {
                        items_store
                            .create(request, "owner")
                            .map(|detail| detail.item)
                            .map_err(|err| err.to_string())
                    })
                    .await?;
                let value = to_json_value(&item)?;
                events.emit(ITEM_UPDATED, value.clone());
                Ok(value)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_item_update", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let request: ItemPatchRequest = parse_request(&params)?;
                let item = store
                    .run_items(move |items_store| {
                        items_store
                            .update(&ItemKey::Id(request.item_id), request.patch, "owner")
                            .map(|detail| detail.item)
                            .map_err(|err| err.to_string())
                    })
                    .await?;
                let value = to_json_value(&item)?;
                events.emit(ITEM_UPDATED, value.clone());
                Ok(value)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_item_comment", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let request: ItemCommentRequest = parse_request(&params)?;
                let author = request
                    .author
                    .as_deref()
                    .unwrap_or("owner")
                    .to_string();
                if !matches!(author.as_str(), "owner" | "agent" | "worker" | "system") {
                    return Err("Invalid item author".to_string());
                }
                let (event, updated_item) = store
                    .run_items(move |items_store| {
                        let dir = items_store.path().parent().ok_or("Missing item data directory")?;
                        let event = flint_items::attachments::post_comment(
                            &items_store, dir, &request.item_id, &author, &request.body,
                            request.question_id.as_deref(), request.request_id.as_deref(), request.images,
                        ).map_err(|e| e.to_string())?;
                        let key = ItemKey::Id(request.item_id);
                        let updated = items_store.get_item(&key).ok().flatten();
                        Ok((event, updated))
                    })
                    .await?;
                if let Some(item) = updated_item {
                    if let Ok(payload) = to_json_value(&item) {
                        events.emit(ITEM_UPDATED, payload);
                    }
                }
                to_json_value(event)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_item_link", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let request: ItemLinkRequest = parse_request(&params)?;
                let item = store
                    .run_items(move |items_store| {
                        items_store
                            .link(&ItemKey::Id(request.item_id), "owner", request.link)
                            .map(|detail| detail.item)
                            .map_err(|err| err.to_string())
                    })
                    .await?;
                let value = to_json_value(&item)?;
                events.emit(ITEM_UPDATED, value.clone());
                Ok(value)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_item_close", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let request: ItemCloseRequest = parse_request(&params)?;
                let item = store
                    .run_items(move |items_store| {
                        items_store
                            .close(
                                &ItemKey::Id(request.item_id),
                                CloseItem {
                                    status: request.outcome,
                                    expected_version: request.expected_version,
                                    reason: request.note,
                                },
                                "owner",
                            )
                            .map(|detail| detail.item)
                            .map_err(|err| err.to_string())
                    })
                    .await?;
                let value = to_json_value(&item)?;
                events.emit(ITEM_UPDATED, value.clone());
                Ok(value)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_item_done", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let request: ItemTerminalActionRequest = parse_request(&params)?;
                let key =
                    resolve_item_key_from_parts(request.item_id.as_deref(), request.number)?;
                let item = store
                    .run_items(move |items_store| {
                        items_store
                            .close(
                                &key,
                                CloseItem {
                                    status: ItemStatus::Done,
                                    expected_version: request.expected_version,
                                    reason: request.note,
                                },
                                "owner",
                            )
                            .map(|detail| detail.item)
                            .map_err(|err| err.to_string())
                    })
                    .await?;
                let value = to_json_value(&item)?;
                events.emit(ITEM_UPDATED, value.clone());
                Ok(value)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_item_cancel", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let request: ItemTerminalActionRequest = parse_request(&params)?;
                let key =
                    resolve_item_key_from_parts(request.item_id.as_deref(), request.number)?;
                let item = store
                    .run_items(move |items_store| {
                        items_store
                            .close(
                                &key,
                                CloseItem {
                                    status: ItemStatus::Cancelled,
                                    expected_version: request.expected_version,
                                    reason: request.note,
                                },
                                "owner",
                            )
                            .map(|detail| detail.item)
                            .map_err(|err| err.to_string())
                    })
                    .await?;
                let value = to_json_value(&item)?;
                events.emit(ITEM_UPDATED, value.clone());
                Ok(value)
            }
        });
    }
}

fn register_super_agent_commands(router: &mut DaemonRouter, store: Arc<FlintNativeStore>) {
    {
        let store = Arc::clone(&store);
        router.register("flint_super_agent_overview", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let request: flint_super_agent::SuperAgentOverviewRequest = if params.is_null() {
                    Default::default()
                } else {
                    parse_request(&params)?
                };
                let coord = store.coordinator();
                // Attach the daemon's background-job snapshot (realtime tail
                // lines, silence seconds, stall flags) to the matching
                // delegations before projecting the overview wire.
                let bg_inputs = crate::mcp_orchestration::delegation_bg_job_patrol_inputs(
                    store.super_agent_store(),
                )
                .await;
                let overview = coord
                    .overview_with_bg_jobs(request.mission_id, &bg_inputs)
                    .await
                    .map_err(|err| err.to_string())?;
                // Only a host exposing the guarded mutation advertises it. Other/older
                // hosts can still show records and configure a fresh dispatch.
                let mut wire = to_json_value(overview)?;
                wire["supportsQueuedExecutionEdits"] = Value::Bool(true);
                Ok(wire)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register(
            "flint_super_agent_get_chief_config",
            move |_params, _events| {
                let store = Arc::clone(&store);
                async move {
                    let sa_store = store.super_agent_store.clone();
                    let cfg = tokio::task::spawn_blocking(move || sa_store.get_chief_config())
                        .await
                        .map_err(|err| err.to_string())?
                        .map_err(|err| err.to_string())?;
                    to_json_value(cfg)
                }
            },
        );
    }

    {
        let store = Arc::clone(&store);
        router.register(
            "flint_super_agent_update_chief_config",
            move |params, events| {
                let store = Arc::clone(&store);
                async move {
                    let patch: ChiefConfigPatch = parse_request(&params)?;
                    let coord = store.coordinator();
                    let cfg = tokio::task::spawn_blocking(move || coord.update_chief_config(patch))
                        .await
                        .map_err(|err| err.to_string())?
                        .map_err(|err| err.to_string())?;
                    let value = to_json_value(&cfg)?;
                    events.emit(SUPER_AGENT_UPDATED_EVENT, value.clone());
                    Ok(value)
                }
            },
        );
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_super_agent_list_sessions", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let request: ListAssistantSessionsRequest = parse_request(&params)?;
                let assistant_id = request.assistant_id.trim().to_string();
                if assistant_id.is_empty() {
                    return Err("assistantId must not be empty".to_string());
                }
                let Some(rt) = store.get_runtime() else {
                    return to_json_value(ListAssistantSessionsResponse {
                        assistant_id,
                        workspace_id: String::new(),
                        sessions: Vec::new(),
                    });
                };
                let Some(assistant_ws) =
                    resolve_assistant_workspace_info(&rt.workspaces, &assistant_id).await
                else {
                    return to_json_value(ListAssistantSessionsResponse {
                        assistant_id,
                        workspace_id: String::new(),
                        sessions: Vec::new(),
                    });
                };
                let scope = crate::sessions::SessionScope {
                    workspace_id: Some(assistant_ws.id.clone()),
                    workspace_path: Some(assistant_ws.root_path.clone()),
                    ..Default::default()
                };
                let mut metas = rt.sessions.list_sessions_for_scope(scope).await?;
                let query_lower = request
                    .query
                    .as_deref()
                    .map(str::trim)
                    .filter(|q| !q.is_empty())
                    .map(str::to_lowercase);
                let limit = request.limit.unwrap_or(50).clamp(1, 200);
                // Keep unarchived sessions ahead of archived ones; newest first within each group.
                metas.sort_by(|a, b| {
                    let a_archived = a.status == crate::sessions::SessionStatus::Archived;
                    let b_archived = b.status == crate::sessions::SessionStatus::Archived;
                    a_archived
                        .cmp(&b_archived)
                        .then_with(|| b.last_active_at.cmp(&a.last_active_at))
                });
                let sessions: Vec<AssistantSessionSummary> = metas
                    .into_iter()
                    .filter(|m| {
                        m.session_kind == crate::sessions::SessionKind::Standard
                            && (request.include_archived
                                || m.status != crate::sessions::SessionStatus::Archived)
                    })
                    .filter(|m| {
                        if let Some(ref q) = query_lower {
                            m.session_name.to_lowercase().contains(q)
                                || m.session_id.to_lowercase().contains(q)
                        } else {
                            true
                        }
                    })
                    .take(limit)
                    .map(|m| AssistantSessionSummary {
                        session_id: m.session_id,
                        title: m.session_name,
                        assistant_id: assistant_id.clone(),
                        workspace_id: assistant_ws.id.clone(),
                        agent_type: m.agent_type,
                        model_name: m.model_name,
                        status: match m.status {
                            crate::sessions::SessionStatus::Active => "active".to_string(),
                            crate::sessions::SessionStatus::Archived => "archived".to_string(),
                            crate::sessions::SessionStatus::Completed => "completed".to_string(),
                        },
                        turn_count: m.turn_count,
                        message_count: m.message_count,
                        last_active_at: m.last_active_at,
                        last_turn_status: m.last_turn.map(|lt| format!("{:?}", lt.status).to_lowercase()),
                    })
                    .collect();
                to_json_value(ListAssistantSessionsResponse {
                    assistant_id,
                    workspace_id: assistant_ws.id,
                    sessions,
                })
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_super_agent_archive_sessions", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let request: ArchiveSessionsRequest = parse_request(&params)?;
                let Some(rt) = store.get_runtime() else {
                    return Err("Session runtime is unavailable".to_string());
                };
                let live_checker = store.live_session_active_checker();
                let response = execute_super_agent_archive_sessions(
                    &rt.sessions,
                    &rt.workspaces,
                    store.super_agent_store(),
                    live_checker,
                    request,
                )
                .await?;
                to_json_value(response)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_super_agent_list_timeline", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let request: ListTimelineRequest =
                    serde_json::from_value(req.clone()).unwrap_or_default();
                let sa_store = store.super_agent_store.clone();
                let limit = request.limit.unwrap_or(40).clamp(1, 200);
                let entries = tokio::task::spawn_blocking(move || {
                    sa_store.list_timeline(request.include_superseded, limit)
                })
                .await
                .map_err(|err| err.to_string())?
                .map_err(|err| err.to_string())?;
                to_json_value(entries)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_super_agent_list_missions", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let request: ListIncludeTerminalRequest =
                    serde_json::from_value(req.clone()).unwrap_or_default();
                let sa_store = store.super_agent_store.clone();
                let missions = tokio::task::spawn_blocking(move || {
                    sa_store.list_missions(request.include_terminal)
                })
                .await
                .map_err(|err| err.to_string())?
                .map_err(|err| err.to_string())?;
                to_json_value(missions)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_super_agent_list_workers", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let request: ListIncludeTerminalRequest =
                    serde_json::from_value(req.clone()).unwrap_or_default();
                let sa_store = store.super_agent_store.clone();
                let workers = tokio::task::spawn_blocking(move || {
                    sa_store.list_workers(request.include_terminal)
                })
                .await
                .map_err(|err| err.to_string())?
                .map_err(|err| err.to_string())?;
                to_json_value(workers)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register(
            "flint_super_agent_list_approvals",
            move |params, _events| {
                let store = Arc::clone(&store);
                async move {
                    let req = unwrap_request(&params);
                    let request: ListApprovalsRequest =
                        serde_json::from_value(req.clone()).unwrap_or_default();
                    let sa_store = store.super_agent_store.clone();
                    let approvals = tokio::task::spawn_blocking(move || {
                        sa_store.list_approvals(request.status)
                    })
                    .await
                    .map_err(|err| err.to_string())?
                    .map_err(|err| err.to_string())?;
                    to_json_value(approvals)
                }
            },
        );
    }

    {
        let store = Arc::clone(&store);
        router.register(
            "flint_super_agent_list_profiles",
            move |_params, _events| {
                let store = Arc::clone(&store);
                async move {
                    let sa_store = store.super_agent_store.clone();
                    let profiles =
                        tokio::task::spawn_blocking(move || sa_store.list_assistant_profiles())
                            .await
                            .map_err(|err| err.to_string())?
                            .map_err(|err| err.to_string())?;
                    to_json_value(profiles)
                }
            },
        );
    }

    {
        let store = Arc::clone(&store);
        router.register(
            "flint_super_agent_dispatch_mission",
            move |params, events| {
                let store = Arc::clone(&store);
                async move {
                    let mut request: DispatchMissionRequest = parse_request(&params)?;
                    // P0-02: Validate verify_spec commands at the direct RPC dispatch boundary too.
                    if let Some(ref spec) = request.verify_spec {
                        let is_readonly = !request.template_ids.is_empty()
                            && request
                                .template_ids
                                .iter()
                                .all(|t| t.eq_ignore_ascii_case("researcher"));
                        for cmd in &spec.check_commands {
                            crate::mcp_orchestration::validate_verify_command_safety(
                                cmd,
                                is_readonly,
                            )?;
                        }
                    }
                    if let Some(rt) = store.get_runtime() {
                        let caller_tier = request.caller_tier.unwrap_or(AgentTier::Assistant);
                        request.lead_assistant_id = resolve_lead_assistant_for_dispatch(
                            &rt.workspaces,
                            &request.lead_assistant_id,
                            caller_tier,
                        )
                        .await?;
                        let explicit_ws = request.workspace_path.clone();
                        request.workspace_path = resolve_project_workspace_path(
                            &rt.workspaces,
                            request.workspace_path.take(),
                            request.project_workspace_id.as_deref(),
                        )
                        .await;
                        if request.verify_spec.is_some() {
                            validate_dispatch_verify_workspace(
                                &rt.workspaces,
                                explicit_ws.as_deref(),
                                request.project_workspace_id.as_deref(),
                            )
                            .await?;
                        }
                    }
                    let coord = store.coordinator();
                    let result =
                        tokio::task::spawn_blocking(move || coord.dispatch_mission(request))
                            .await
                            .map_err(|err| err.to_string())?
                            .map_err(|err| err.to_string())?;
                    let value = to_json_value(&result)?;
                    events.emit(SUPER_AGENT_UPDATED_EVENT, value.clone());
                    Ok(value)
                }
            },
        );
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_super_agent_update_queued_execution", move |params, events| {
            let ledger = store.super_agent_store.clone();
            async move {
                let request: UpdateQueuedExecutionRequest = parse_request(&params)?;
                let id = request.delegation_id.clone();
                let updated = tokio::task::spawn_blocking(move || ledger.update_queued_execution(&request))
                    .await
                    .map_err(|err| err.to_string())?
                    .map_err(|err| err.to_string())?;
                if updated {
                    events.emit(SUPER_AGENT_UPDATED_EVENT, json!({ "delegationId": id }));
                }
                Ok(json!({ "updated": updated }))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register(
            "flint_super_agent_cancel_mission",
            move |params, events| {
                let store = Arc::clone(&store);
                async move {
                    let request: CancelMissionRequest = parse_request(&params)?;
                    let coord = store.coordinator();
                    // P1-10: Capture owned verify-gate job IDs BEFORE cancel clears them in SQLite.
                    let owned_verify_job_ids: Vec<String> = {
                        let sa_store_pre = store.super_agent_store.clone();
                        let clear_interrupted = request.clear_interrupted;
                        let target_mid = request.mission_id.clone();
                        tokio::task::spawn_blocking(move || {
                            let mids: Vec<String> = if clear_interrupted {
                                sa_store_pre
                                    .list_missions(false)
                                    .unwrap_or_default()
                                    .into_iter()
                                    .filter(|m| m.status == MissionStatus::Interrupted)
                                    .map(|m| m.id)
                                    .collect()
                            } else if let Some(mid) = target_mid
                                .as_deref()
                                .map(str::trim)
                                .filter(|id| !id.is_empty())
                            {
                                vec![mid.to_owned()]
                            } else {
                                Vec::new()
                            };
                            sa_store_pre
                                .active_verify_job_ids_for_missions(&mids)
                                .unwrap_or_default()
                        })
                        .await
                        .unwrap_or_default()
                    };
                    let result = if request.clear_interrupted {
                        let reason = request
                            .reason
                            .clone()
                            .filter(|r| !r.trim().is_empty())
                            .unwrap_or_else(|| "Cleared interrupted mission".to_string());
                        tokio::task::spawn_blocking(move || -> Result<CancelMissionDetailedResult, String> {
                            let missions = coord
                                .store()
                                .list_missions(false)
                                .map_err(|err| err.to_string())?;
                            let interrupted_ids: Vec<String> = missions
                                .into_iter()
                                .filter(|m| m.status == MissionStatus::Interrupted)
                                .map(|m| m.id)
                                .collect();
                            let mut cancelled_mission_ids = Vec::new();
                            let mut seen_missions = HashSet::new();
                            let mut cascaded_downstream_mission_ids = Vec::new();
                            let mut seen_cascaded = HashSet::new();
                            let mut cancelled_worker_ids = Vec::new();
                            let mut seen_workers = HashSet::new();
                            let mut cancelled_verify_job_ids = Vec::new();
                            let mut seen_verify_jobs = HashSet::new();
                            for mid in interrupted_ids {
                                let part = coord
                                    .cancel_mission_detailed(&mid, Some(&reason))
                                    .map_err(|err| err.to_string())?;
                                for id in part.cancelled_mission_ids {
                                    if seen_missions.insert(id.clone()) {
                                        cancelled_mission_ids.push(id);
                                    }
                                }
                                for id in part.cascaded_downstream_mission_ids {
                                    if seen_cascaded.insert(id.clone()) {
                                        cascaded_downstream_mission_ids.push(id);
                                    }
                                }
                                for id in part.cancelled_worker_ids {
                                    if seen_workers.insert(id.clone()) {
                                        cancelled_worker_ids.push(id);
                                    }
                                }
                                for id in part.cancelled_verify_job_ids {
                                    if seen_verify_jobs.insert(id.clone()) {
                                        cancelled_verify_job_ids.push(id);
                                    }
                                }
                            }
                            Ok(CancelMissionDetailedResult {
                                cancelled_count: cancelled_mission_ids.len(),
                                cancelled_mission_ids,
                                cascaded_downstream_mission_ids,
                                cancelled_worker_ids,
                                cancelled_verify_job_ids,
                            })
                        })
                        .await
                        .map_err(|err| err.to_string())??
                    } else {
                        let mission_id = request
                            .mission_id
                            .as_deref()
                            .map(str::trim)
                            .filter(|id| !id.is_empty())
                            .ok_or_else(|| {
                                "Missing 'missionId' parameter (or set 'clearInterrupted': true)"
                                    .to_string()
                            })?
                            .to_string();
                        tokio::task::spawn_blocking(move || {
                            coord.cancel_mission_detailed(&mission_id, request.reason.as_deref())
                        })
                        .await
                        .map_err(|err| err.to_string())?
                        .map_err(|err| err.to_string())?
                    };

                    let runtime_handles = store.get_runtime();
                    let sa_store_for_cleanup = store.super_agent_store.clone();
                    let worker_cleanup_targets: Vec<(
                        String,
                        Option<String>,
                        Option<String>,
                        Option<String>,
                        Option<String>,
                    )> = {
                        let cancelled_ids = result.cancelled_worker_ids.clone();
                        tokio::task::spawn_blocking(move || {
                            let mut targets = Vec::new();
                            for wid in cancelled_ids {
                                if let Ok(Some(w)) = sa_store_for_cleanup.get_worker(&wid) {
                                    let repo_root = sa_store_for_cleanup
                                        .get_mission(&w.mission_id)
                                        .ok()
                                        .flatten()
                                        .and_then(|m| m.workspace_path);
                                    targets.push((
                                        wid,
                                        repo_root,
                                        w.worktree_path,
                                        w.branch,
                                        w.worktree_id,
                                    ));
                                } else {
                                    targets.push((wid, None, None, None, None));
                                }
                            }
                            targets
                        })
                        .await
                        .unwrap_or_default()
                    };

                    for (worker_id, repo_root, worktree_path, branch, worktree_id) in
                        worker_cleanup_targets
                    {
                        store.worker_runtime.mark_stop_requested(&worker_id);
                        if let Some((_, session_id)) =
                            store.tracked_worker_sessions.remove(&worker_id)
                        {
                            if let Some(ref rt) = runtime_handles {
                                let _ = rt.kernel.cancel_turn(&session_id);
                                rt.kernel.close_session(&session_id);
                                let _ = rt.acp_bridge.cancel_session(&session_id).await;
                            }
                        }
                        if let Some(handle) = store.worker_runtime.take_worktree_handle(&worker_id)
                        {
                            if let Err(err) = store
                                .worktrees
                                .cleanup_worktree_with_id(
                                    &handle.repo_root,
                                    &handle.worktree_path,
                                    Some(&handle.branch),
                                    Some(&handle.worktree_id),
                                )
                                .await
                            {
                                log::warn!(
                                    "Super-Agent cancel worktree cleanup warning for {worker_id}: {err}"
                                );
                            }
                        } else if let (Some(root), Some(wt_path)) =
                            (repo_root.as_deref(), worktree_path.as_deref())
                        {
                            if let Err(err) = store
                                .worktrees
                                .cleanup_worktree_with_id(
                                    root,
                                    wt_path,
                                    branch.as_deref(),
                                    worktree_id.as_deref(),
                                )
                                .await
                            {
                                log::warn!(
                                    "Super-Agent cancel worktree cleanup warning for {worker_id}: {err}"
                                );
                            }
                        }
                        if let Some(view) = store.worker_runtime.set_status(
                            &worker_id,
                            "stopped",
                            Some("Mission cancelled".to_string()),
                        ) {
                            emit_worker_updated(&events, &view);
                        }
                    }

                    let mut all_verify_job_ids = owned_verify_job_ids;
                    for jid in &result.cancelled_verify_job_ids {
                        if !all_verify_job_ids.contains(jid) {
                            all_verify_job_ids.push(jid.clone());
                        }
                    }
                    if !all_verify_job_ids.is_empty() {
                        if let Some(adapter) = crate::mcp_orchestration::live_bg_job_adapter() {
                            for job_id in &all_verify_job_ids {
                                let _ = adapter.cancel_bg_job_by_id(job_id).await;
                            }
                        }
                    }
                    if let Ok(delegations) = store.super_agent_store.list_delegations() {
                        let cancelled_missions: HashSet<&str> = result
                            .cancelled_mission_ids
                            .iter()
                            .map(String::as_str)
                            .collect();
                        for delegation in delegations {
                            if cancelled_missions.contains(delegation.mission_id.as_str()) {
                                store.delegation_baselines.remove(&delegation.delegation_id);
                                store.delegation_mandates.remove(&delegation.delegation_id);
                                store
                                    .tracked_delegation_attempts
                                    .remove(&delegation.delegation_id);
                                if let Some((_, session_id)) = store
                                    .tracked_delegation_sessions
                                    .remove(&delegation.delegation_id)
                                {
                                    if let Some(ref rt) = runtime_handles {
                                        let _ = rt.kernel.cancel_turn(&session_id);
                                        rt.kernel.close_session(&session_id);
                                        let _ = rt.acp_bridge.cancel_session(&session_id).await;
                                    }
                                }
                                if let Some(view) = store.worker_runtime.set_status(
                                    &delegation.delegation_id,
                                    "stopped",
                                    Some("Mission cancelled".to_string()),
                                ) {
                                    emit_worker_updated(&events, &view);
                                }
                            }
                        }
                    }

                    let value = to_json_value(&result)?;
                    events.emit(
                        SUPER_AGENT_UPDATED_EVENT,
                        json!({
                            "cancelledWorkerIds": result.cancelled_worker_ids,
                            "cancelledMissionIds": result.cancelled_mission_ids,
                        }),
                    );
                    Ok(value)
                }
            },
        );
    }

    {
        let store = Arc::clone(&store);
        router.register(
            "flint_super_agent_reinforce_squad",
            move |params, events| {
                let store = Arc::clone(&store);
                async move {
                    let request: ReinforceSquadRequest = parse_request(&params)?;
                    let coord = store.coordinator();
                    let worker =
                        tokio::task::spawn_blocking(move || coord.reinforce_squad(request))
                            .await
                            .map_err(|err| err.to_string())?
                            .map_err(|err| err.to_string())?;
                    let value = to_json_value(&worker)?;
                    events.emit(SUPER_AGENT_UPDATED_EVENT, value.clone());
                    Ok(value)
                }
            },
        );
    }

    {
        let store = Arc::clone(&store);
        router.register(
            "flint_super_agent_record_handoff",
            move |params, events| {
                let store = Arc::clone(&store);
                async move {
                    let mut request: WorkerHandoff = parse_request(&params)?;
                    let coord = store.coordinator();
                    let worker_record = {
                        let wid = request.worker_id.clone();
                        let sa_store = store.super_agent_store.clone();
                        tokio::task::spawn_blocking(move || sa_store.get_worker(&wid))
                            .await
                            .ok()
                            .and_then(|res| res.ok())
                            .flatten()
                    };
                    if let Some(ref w) = worker_record {
                        if w.uses_worktree
                            && matches!(request.outcome, None | Some(HandoffOutcome::Succeeded))
                        {
                            if let Some(wt_path) = w
                                .worktree_path
                                .as_deref()
                                .map(str::trim)
                                .filter(|p| !p.is_empty() && Path::new(p).is_dir())
                            {
                                let base_ref = store
                                    .worker_runtime
                                    .get_worktree_handle(&w.id)
                                    .map(|h| h.base_ref)
                                    .filter(|r| !r.is_empty());
                                if request.files_changed.is_empty() || request.diff_stats.is_none()
                                {
                                    if let Ok((files, stats)) =
                                        inspect_worktree_diff(wt_path, base_ref.as_deref()).await
                                    {
                                        if request.files_changed.is_empty() {
                                            request.files_changed = files;
                                        }
                                        if request.diff_stats.is_none() && !stats.trim().is_empty()
                                        {
                                            request.diff_stats = Some(stats);
                                        }
                                    }
                                }
                                // N05: Propagate commit failure loudly and preserve the worktree.
                                commit_dirty_worktree_changes(
                                    wt_path,
                                    &format!("flint(worker): {}", w.title),
                                )
                                .await
                                .map_err(|err| {
                                    format!(
                                        "Failed to commit dirty worktree changes before handoff (worktree preserved): {err}"
                                    )
                                })?;
                            }
                        }
                    }
                    let assistant_ws = if let Some(rt) = store.get_runtime() {
                        let lead_id = worker_record
                            .as_ref()
                            .map(|w| w.lead_assistant_id.clone())
                            .unwrap_or_else(|| request.lead_assistant_id.clone());
                        resolve_assistant_workspace_info(&rt.workspaces, &lead_id)
                            .await
                            .map(|ws| PathBuf::from(ws.root_path))
                    } else {
                        None
                    };
                    let approval = coord
                        .record_worker_handoff(request, assistant_ws.as_deref())
                        .await
                        .map_err(|err| err.to_string())?;
                    let value = to_json_value(&approval)?;
                    events.emit(SUPER_AGENT_UPDATED_EVENT, value.clone());
                    Ok(value)
                }
            },
        );
    }

    {
        let store = Arc::clone(&store);
        router.register(
            "flint_super_agent_resolve_approvals",
            move |params, events| {
                let store = Arc::clone(&store);
                async move {
                    let request: ResolveApprovalsRequest = parse_request(&params)?;
                    let coord = store.coordinator();
                    let result = coord
                        .resolve_approvals(
                            &request.approval_ids,
                            request.decision,
                            request.note.as_deref(),
                        )
                        .await
                        .map_err(|err| err.to_string())?;

                    // Post-resolution safety sweep: ensure any approved or rejected worktree
                    // approval has no leftover worktree directory on disk (e.g. if claim_key
                    // was absent during approve) and keep unified worker views synced.
                    let resolved_ids: Vec<(String, ApprovalStatus)> = result
                        .results
                        .iter()
                        .filter(|item| {
                            matches!(
                                item.status,
                                ApprovalStatus::Approved | ApprovalStatus::Rejected
                            )
                        })
                        .map(|item| (item.approval_id.clone(), item.status))
                        .collect();
                    if !resolved_ids.is_empty() {
                        let sa_store = store.super_agent_store.clone();
                        let cleanup_rows = tokio::task::spawn_blocking(move || {
                            let mut rows = Vec::new();
                            for (aid, status) in resolved_ids {
                                if let Ok(Some(apr)) = sa_store.get_approval(&aid) {
                                    if let Some(wid) = apr.worker_id {
                                        if let Ok(Some(w)) = sa_store.get_worker(&wid) {
                                            let repo_root = sa_store
                                                .get_mission(&w.mission_id)
                                                .ok()
                                                .flatten()
                                                .and_then(|m| m.workspace_path);
                                            rows.push((status, w, repo_root));
                                        }
                                    }
                                }
                            }
                            rows
                        })
                        .await
                        .unwrap_or_default();

                        for (status, w, repo_root) in cleanup_rows {
                            if w.uses_worktree {
                                if let (Some(root), Some(wt_path)) =
                                    (repo_root.as_deref(), w.worktree_path.as_deref())
                                {
                                    if Path::new(wt_path).exists() {
                                        let _ = store
                                            .worktrees
                                            .cleanup_worktree_with_id(
                                                root,
                                                wt_path,
                                                w.branch.as_deref(),
                                                w.worktree_id.as_deref(),
                                            )
                                            .await;
                                    }
                                }
                            }
                            let wire_status = if status == ApprovalStatus::Rejected {
                                "stopped"
                            } else {
                                "completed"
                            };
                            if let Some(view) =
                                store.worker_runtime.set_status(&w.id, wire_status, None)
                            {
                                emit_worker_updated(&events, &view);
                            }
                        }
                    }

                    let value = to_json_value(&result)?;
                    events.emit(SUPER_AGENT_UPDATED_EVENT, value.clone());
                    Ok(value)
                }
            },
        );
    }

    {
        let store = Arc::clone(&store);
        router.register(
            "flint_super_agent_reconcile_startup",
            move |_params, events| {
                let store = Arc::clone(&store);
                async move {
                    let coord = store.coordinator();
                    let interrupted_workers =
                        tokio::task::spawn_blocking(move || coord.reconcile_on_startup())
                            .await
                            .map_err(|err| err.to_string())?
                            .map_err(|err| err.to_string())?;
                    events.emit(SUPER_AGENT_UPDATED_EVENT, json!({ "reconciled": true }));
                    if !interrupted_workers.is_empty() {
                        if let Ok(payload) = to_json_value(&interrupted_workers) {
                            events.emit(CHIEF_ALERT_EVENT, payload);
                        }
                    }
                    Ok(json!({ "interruptedWorkers": interrupted_workers }))
                }
            },
        );
    }

    {
        let store = Arc::clone(&store);
        router.register(
            "flint_super_agent_resume_worker",
            move |params, events| {
                let store = Arc::clone(&store);
                async move {
                    let request: ResumeWorkerRequest = parse_request(&params)?;
                    let coord = store.coordinator();
                    let existing_meta = {
                        let sa_store = store.super_agent_store.clone();
                        let wid = request.worker_id.clone();
                        tokio::task::spawn_blocking(move || -> Result<_, String> {
                            let existing = sa_store
                                .get_worker(&wid)
                                .map_err(|e| e.to_string())?;
                            let mission_ws = match existing.as_ref() {
                                Some(w) => sa_store
                                    .get_mission(&w.mission_id)
                                    .map_err(|e| e.to_string())?
                                    .and_then(|m| m.workspace_path),
                                None => None,
                            };
                            Ok((existing, mission_ws))
                        })
                        .await
                        .map_err(|err| err.to_string())??
                    };
                    if let (Some(existing), mission_ws) = existing_meta {
                        if existing.uses_worktree && existing.worktree_path.is_some() {
                            verify_isolated_worktree(
                                mission_ws.as_deref(),
                                existing.worktree_id.as_deref(),
                                existing.worktree_path.as_deref(),
                            )
                            .await?;
                        }
                    }
                    let worker = tokio::task::spawn_blocking(move || {
                        coord.resume_interrupted_worker(request)
                    })
                    .await
                    .map_err(|err| err.to_string())?
                    .map_err(|err| err.to_string())?;
                    let value = to_json_value(&worker)?;
                    events.emit(SUPER_AGENT_UPDATED_EVENT, value.clone());
                    Ok(value)
                }
            },
        );
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_super_agent_run_patrol", move |_params, events| {
            let store = Arc::clone(&store);
            async move {
                let coord = store.coordinator();
                let bg_inputs = crate::mcp_orchestration::delegation_bg_job_patrol_inputs(
                    store.super_agent_store(),
                )
                .await;
                let (mut surfaced_alerts, auto_resolved, bg_alerts) =
                    tokio::task::spawn_blocking(move || {
                        let (surfaced_alerts, auto_resolved) = coord
                            .run_chief_patrol_with_cleanup()
                            .map_err(|err| err.to_string())?;
                        // Feed the active background-job snapshot into Lane 1's
                        // patrol so stalls surface (and stale alerts auto-close)
                        // on the same cadence as the chief patrol.
                        let outcome = coord
                            .patrol_active_bg_jobs(&bg_inputs)
                            .map_err(|err| err.to_string())?;
                        Ok::<_, String>((
                            surfaced_alerts,
                            auto_resolved + outcome.auto_resolved,
                            outcome.surfaced_alerts,
                        ))
                    })
                    .await
                    .map_err(|err| err.to_string())??;
                surfaced_alerts.extend(bg_alerts);
                if !surfaced_alerts.is_empty() {
                    if let Ok(payload) = to_json_value(&surfaced_alerts) {
                        events.emit(CHIEF_ALERT_EVENT, payload);
                    }
                }
                if auto_resolved > 0 || !surfaced_alerts.is_empty() {
                    events.emit(
                        SUPER_AGENT_UPDATED_EVENT,
                        json!({
                            "surfacedAlerts": surfaced_alerts.len(),
                            "autoResolvedCount": auto_resolved,
                        }),
                    );
                }
                Ok(json!({ "surfacedAlerts": surfaced_alerts }))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register(
            "flint_super_agent_dismiss_alert",
            move |params, events| {
                let store = Arc::clone(&store);
                async move {
                    let request: DismissAlertRequest = parse_request(&params)?;
                    let coord = store.coordinator();
                    if request.dismiss_all {
                        let result = tokio::task::spawn_blocking(move || {
                            coord.dismiss_active_alerts(request.kind, request.snooze_secs)
                        })
                        .await
                        .map_err(|err| err.to_string())?
                        .map_err(|err| err.to_string())?;
                        let updated = result.dismissed_count > 0;
                        events.emit(SUPER_AGENT_UPDATED_EVENT, Value::Bool(updated));
                        return Ok(json!({
                            "updated": updated,
                            "dismissedCount": result.dismissed_count,
                            "dismissedAlertIds": result.dismissed_alert_ids,
                            "resolvedConflictThreads": result.resolved_conflict_threads,
                            "activeAlertCount": result.active_alert_count,
                            "activeAlerts": result.active_alerts,
                        }));
                    }
                    let alert_id = request
                        .alert_id
                        .filter(|id| !id.trim().is_empty())
                        .ok_or_else(|| "Missing 'alertId' parameter".to_string())?;
                    let (updated, _resolved) = tokio::task::spawn_blocking(move || {
                        coord.dismiss_alert_with_cleanup(&alert_id, request.snooze_secs)
                    })
                    .await
                    .map_err(|err| err.to_string())?
                    .map_err(|err| err.to_string())?;
                    events.emit(SUPER_AGENT_UPDATED_EVENT, Value::Bool(updated));
                    Ok(json!({ "updated": updated }))
                }
            },
        );
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_super_agent_chief_search", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let request: ChiefMemorySearchRequest = parse_request(&params)?;
                let coord = store.coordinator();
                let response = coord
                    .memory()
                    .search_chief_memory(
                        &request.query,
                        request.include_superseded,
                        request.limit.unwrap_or(12),
                    )
                    .await
                    .map_err(|err| err.to_string())?;
                to_json_value(response)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register(
            "flint_super_agent_distill_cooldown",
            move |params, events| {
                let store = Arc::clone(&store);
                async move {
                    let request: DistillCooldownRequest = parse_request(&params)?;
                    let coord = store.coordinator();
                    let result = tokio::task::spawn_blocking(move || {
                        coord.memory().distill_session_cooldown(request)
                    })
                    .await
                    .map_err(|err| err.to_string())?
                    .map_err(|err| err.to_string())?;
                    let value = to_json_value(&result)?;
                    if !result.skipped_noop {
                        events.emit(SUPER_AGENT_UPDATED_EVENT, value.clone());
                    }
                    Ok(value)
                }
            },
        );
    }

    {
        let store = Arc::clone(&store);
        router.register(
            "flint_super_agent_update_profile",
            move |params, events| {
                let store = Arc::clone(&store);
                async move {
                    let request: UpdateAssistantProfileRequest = parse_request(&params)?;
                    let coord = store.coordinator();
                    let profile = tokio::task::spawn_blocking(move || {
                        coord.memory().update_assistant_profile(request)
                    })
                    .await
                    .map_err(|err| err.to_string())?
                    .map_err(|err| err.to_string())?;
                    let value = to_json_value(&profile)?;
                    events.emit(SUPER_AGENT_UPDATED_EVENT, value.clone());
                    Ok(value)
                }
            },
        );
    }

    {
        let store = Arc::clone(&store);
        router.register(
            "flint_super_agent_upsert_workflow_draft",
            move |params, events| {
                let store = Arc::clone(&store);
                async move {
                    let request: UpsertWorkflowDraftRequest = parse_request(&params)?;
                    let coord = store.coordinator();
                    let draft =
                        tokio::task::spawn_blocking(move || coord.upsert_workflow_draft(request))
                            .await
                            .map_err(|err| err.to_string())?
                            .map_err(|err| err.to_string())?;
                    let value = to_json_value(&draft)?;
                    events.emit(SUPER_AGENT_UPDATED_EVENT, value.clone());
                    Ok(value)
                }
            },
        );
    }

    {
        let store = Arc::clone(&store);
        router.register(
            "flint_super_agent_discard_workflow_draft",
            move |params, events| {
                let store = Arc::clone(&store);
                async move {
                    let request: DiscardWorkflowDraftRequest = parse_request(&params)?;
                    let coord = store.coordinator();
                    let discarded = tokio::task::spawn_blocking(move || {
                        coord.discard_workflow_draft(&request.draft_id)
                    })
                    .await
                    .map_err(|err| err.to_string())?
                    .map_err(|err| err.to_string())?;
                    if discarded {
                        events.emit(SUPER_AGENT_UPDATED_EVENT, json!({ "discardedDraft": true }));
                    }
                    Ok(json!({ "discarded": discarded }))
                }
            },
        );
    }

    {
        let store = Arc::clone(&store);
        router.register(
            "flint_super_agent_launch_workflow_draft",
            move |params, events| {
                let store = Arc::clone(&store);
                async move {
                    let request: LaunchWorkflowDraftRequest = parse_request(&params)?;
                    let coord = store.coordinator();
                    let result = if let Some(rt) = store.get_runtime() {
                        let draft_id = request.draft_id.clone();
                        let sa_store = store.super_agent_store.clone();
                        let (draft, expected_revision) = tokio::task::spawn_blocking(move || {
                            sa_store.get_workflow_draft_with_revision(&draft_id)
                        })
                        .await
                        .map_err(|err| err.to_string())?
                        .map_err(|err| err.to_string())?
                        .ok_or_else(|| format!("Workflow draft not found: {}", request.draft_id))?;
                        let expected_updated_at = draft.updated_at.clone();

                        let resolved_ws_path = resolve_project_workspace_path(
                            &rt.workspaces,
                            draft.workspace_path.clone(),
                            draft.project_workspace_id.as_deref(),
                        )
                        .await;
                        let mut resolved_steps = Vec::with_capacity(draft.steps.len());
                        for mut step in draft.steps {
                            step.lead_assistant_id = resolve_lead_assistant_for_dispatch(
                                &rt.workspaces,
                                &step.lead_assistant_id,
                                AgentTier::Chief,
                            )
                            .await?;
                            resolved_steps.push(step);
                        }
                        let project_ws_id = draft.project_workspace_id.clone();
                        tokio::task::spawn_blocking(move || {
                            coord.launch_workflow_draft_resolved_at_revision(
                                &request.draft_id,
                                Some(&expected_updated_at),
                                Some(expected_revision),
                                resolved_steps,
                                project_ws_id,
                                resolved_ws_path,
                            )
                        })
                        .await
                        .map_err(|err| err.to_string())?
                        .map_err(|err| err.to_string())?
                    } else {
                        tokio::task::spawn_blocking(move || {
                            coord.launch_workflow_draft(&request.draft_id)
                        })
                        .await
                        .map_err(|err| err.to_string())?
                        .map_err(|err| err.to_string())?
                    };
                    let value = to_json_value(&result)?;
                    events.emit(SUPER_AGENT_UPDATED_EVENT, value.clone());
                    Ok(value)
                }
            },
        );
    }

    {
        let store = Arc::clone(&store);
        router.register(
            "flint_super_agent_vector_config_get",
            move |_params, _events| {
                let store = Arc::clone(&store);
                async move {
                    let coord = store.coordinator();
                    let cfg = coord
                        .memory()
                        .get_vector_config()
                        .await
                        .map_err(|err| err.to_string())?;
                    to_json_value(cfg)
                }
            },
        );
    }

    {
        let store = Arc::clone(&store);
        router.register(
            "flint_super_agent_vector_config_set",
            move |params, events| {
                let store = Arc::clone(&store);
                async move {
                    let request: VectorModelConfigWrite = parse_request(&params)?;
                    let coord = store.coordinator();
                    let cfg = coord
                        .memory()
                        .set_vector_config(request)
                        .await
                        .map_err(|err| err.to_string())?;
                    let value = to_json_value(&cfg)?;
                    events.emit(SUPER_AGENT_UPDATED_EVENT, value.clone());
                    Ok(value)
                }
            },
        );
    }

    {
        let store = Arc::clone(&store);
        router.register(
            "flint_super_agent_freeze_workflow_draft",
            move |params, events| {
                let store = Arc::clone(&store);
                async move {
                    let request: FreezeWorkflowDraftRequest = parse_request(&params)?;
                    let draft = freeze_workflow_draft_with_resolution(
                        &store,
                        &request.draft_id,
                        request.freeze,
                    )
                    .await?;
                    let value = to_json_value(&draft)?;
                    events.emit(SUPER_AGENT_UPDATED_EVENT, value.clone());
                    Ok(value)
                }
            },
        );
    }

    {
        let store = Arc::clone(&store);
        router.register(
            "flint_super_agent_redo_mission",
            move |params, events| {
                let store = Arc::clone(&store);
                async move {
                    let request: RedoMissionRequest = parse_request(&params)?;
                    // P1-12: Validate & atomically claim redo in SQLite BEFORE stopping
                    // any live runtime or verify job. Rejected requests have zero side effects.
                    let coord = store.coordinator();
                    let (result, cleanup) =
                        tokio::task::spawn_blocking(move || coord.redo_mission_with_cleanup(request))
                            .await
                            .map_err(|err| err.to_string())?
                            .map_err(|err| err.to_string())?;
                    cleanup_attempt_targets(&store, &cleanup, "Mission discarded & redone").await;
                    // P1-12: Schedule replacement ONLY after old-attempt cleanup finishes.
                    store.coordinator().schedule_unlocked();
                    let value = to_json_value(&result)?;
                    events.emit(SUPER_AGENT_UPDATED_EVENT, value.clone());
                    Ok(value)
                }
            },
        );
    }

    {
        let store = Arc::clone(&store);
        router.register(
            "flint_super_agent_send_back_mission",
            move |params, events| {
                let store = Arc::clone(&store);
                async move {
                    let request: SendBackMissionRequest = parse_request(&params)?;
                    // P1-12 + P1-16: Validate & atomically apply send-back (or trip
                    // circuit breaker) BEFORE stopping any runtime.
                    let coord = store.coordinator();
                    let (result, cleanup) = tokio::task::spawn_blocking(move || {
                        coord.send_back_mission_with_cleanup(request)
                    })
                    .await
                    .map_err(|err| err.to_string())?
                    .map_err(|err| err.to_string())?;
                    cleanup_attempt_targets(&store, &cleanup, "Mission sent back for rework").await;
                    // P1-12: Schedule bounced target ONLY after old-attempt cleanup finishes.
                    if !result.circuit_broken {
                        store.coordinator().schedule_unlocked();
                    }
                    let value = to_json_value(&result)?;
                    events.emit(SUPER_AGENT_UPDATED_EVENT, value.clone());
                    Ok(value)
                }
            },
        );
    }
}

pub(crate) async fn freeze_workflow_draft_with_resolution(
    store: &FlintNativeStore,
    draft_id: &str,
    freeze: bool,
) -> Result<flint_super_agent::WorkflowDraftRecord, String> {
    let coord = store.coordinator();
    let draft_id_owned = draft_id.to_owned();
    if freeze {
        if let Some(rt) = store.get_runtime() {
            let sa_store = store.super_agent_store.clone();
            let lookup_id = draft_id_owned.clone();
            let (existing, expected_revision) =
                tokio::task::spawn_blocking(move || sa_store.get_workflow_draft_with_revision(&lookup_id))
                    .await
                    .map_err(|err| err.to_string())?
                    .map_err(|err| err.to_string())?
                    .ok_or_else(|| format!("Workflow draft not found: {draft_id_owned}"))?;
            let expected_updated_at = existing.updated_at.clone();
            let resolved_ws_path = resolve_project_workspace_path(
                &rt.workspaces,
                existing.workspace_path.clone(),
                existing.project_workspace_id.as_deref(),
            )
            .await;
            let mut resolved_steps = Vec::with_capacity(existing.steps.len());
            for mut step in existing.steps {
                step.lead_assistant_id = resolve_lead_assistant_for_dispatch(
                    &rt.workspaces,
                    &step.lead_assistant_id,
                    AgentTier::Chief,
                )
                .await?;
                resolved_steps.push(step);
            }
            let project_ws_id = existing.project_workspace_id.clone();
            return tokio::task::spawn_blocking(move || {
                coord.freeze_workflow_draft_resolved_at_revision(
                    &draft_id_owned,
                    true,
                    Some(&expected_updated_at),
                    Some(expected_revision),
                    Some(resolved_steps),
                    project_ws_id,
                    resolved_ws_path,
                )
            })
            .await
            .map_err(|err| err.to_string())?
            .map_err(|err| err.to_string());
        }
    }
    tokio::task::spawn_blocking(move || coord.freeze_workflow_draft(&draft_id_owned, freeze))
        .await
        .map_err(|err| err.to_string())?
        .map_err(|err| err.to_string())
}

fn register_automations_and_cron_commands(
    router: &mut DaemonRouter,
    store: Arc<FlintNativeStore>,
) {
    // ---- Automations ----

    {
        let store = Arc::clone(&store);
        router.register("flint_automations_list", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let automations = store.automations_list().await;
                Ok(json!({ "automations": automations }))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_automations_get", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let request: AutomationIdRequest = parse_request(&params)?;
                let view = store.automations_get(&request.id).await?;
                to_json_value(view)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_automations_create", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let request: AutomationInput = parse_request(&params)?;
                let view = store.automations_create(request, &events).await?;
                to_json_value(view)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_automations_update", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let request: UpdateAutomationRequest = parse_request(&params)?;
                let view = store
                    .automations_update(&request.id, request.input, &events)
                    .await?;
                to_json_value(view)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_automations_delete", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let request: AutomationIdRequest = parse_request(&params)?;
                let deleted = store.automations_delete(&request.id, &events).await?;
                Ok(json!({ "deleted": deleted }))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_automations_set_enabled", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let request: SetAutomationEnabledRequest = parse_request(&params)?;
                let view = store
                    .automations_set_enabled(&request.id, request.enabled, &events)
                    .await?;
                to_json_value(view)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_automations_runs", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let request: AutomationRunsRequest = parse_request(&params)?;
                let runs = store.automations_runs(&request.id, request.limit).await?;
                Ok(json!({ "runs": runs }))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_automations_test_event", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let request: TestAutomationEventRequest = parse_request(&params)?;
                let runs = store.automations_test_event(request, &events).await?;
                to_json_value(runs)
            }
        });
    }

    // ---- Cron Jobs ----

    {
        let store = Arc::clone(&store);
        router.register("list_cron_jobs", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let request: ListCronJobsRequest =
                    serde_json::from_value(req.clone()).unwrap_or_default();
                let jobs = store.cron_list_jobs(request).await;
                to_json_value(jobs)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("create_cron_job", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let request: CreateCronJobRequest = parse_request(&params)?;
                let job = store.cron_create_job(request, &events).await?;
                to_json_value(job)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("update_cron_job", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let request: UpdateCronJobCommandRequest = parse_request(&params)?;
                let job = store
                    .cron_update_job(&request.job_id, request.changes, &events)
                    .await?;
                to_json_value(job)
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("delete_cron_job", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let request: DeleteCronJobRequest = parse_request(&params)?;
                let deleted = store.cron_delete_job(&request.job_id, &events).await?;
                Ok(Value::Bool(deleted))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("notify_cron_host_ready", move |_params, events| {
            let store = Arc::clone(&store);
            async move {
                store.start_background_scheduler(events);
                Ok(Value::Null)
            }
        });
    }

    // ------------------------------------------------------------------------
    // Detached Background Jobs (read-only + lifecycle parity for Electron boot)
    // ------------------------------------------------------------------------
    {
        let store = Arc::clone(&store);
        router.register("flint_bg_job_list", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let session_filter = req
                    .get("sessionId")
                    .or_else(|| req.get("session_id"))
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let include_dismissed = req
                    .get("includeDismissed")
                    .or_else(|| req.get("include_dismissed"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let jobs_dir = store.bg_jobs_dir().to_path_buf();
                let jobs = tokio::task::spawn_blocking(move || {
                    let mut jobs = Vec::new();
                    if let Ok(entries) = std::fs::read_dir(&jobs_dir) {
                        for entry in entries.flatten() {
                            let path = entry.path();
                            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                                continue;
                            }
                            if let Ok(raw) = std::fs::read_to_string(&path) {
                                if let Ok(job) = serde_json::from_str::<Value>(&raw) {
                                    if !include_dismissed
                                        && job.get("dismissed").and_then(Value::as_bool) == Some(true)
                                    {
                                        continue;
                                    }
                                    if let Some(sid) = session_filter.as_deref() {
                                        let job_sid = job
                                            .get("sessionId")
                                            .or_else(|| job.get("session_id"))
                                            .and_then(Value::as_str);
                                        if job_sid != Some(sid) {
                                            continue;
                                        }
                                    }
                                    jobs.push(job);
                                }
                            }
                        }
                    }
                    jobs
                })
                .await
                .map_err(|err| format!("bg job list task failed: {err}"))?;
                Ok(Value::Array(jobs))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("flint_bg_job_read", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let job_id = req
                    .get("jobId")
                    .or_else(|| req.get("job_id"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| "Missing 'jobId' parameter".to_string())?
                    .to_string();
                let meta_path = store.bg_jobs_dir().join(format!("{job_id}.json"));
                tokio::task::spawn_blocking(move || -> Result<Value, String> {
                    if !meta_path.is_file() {
                        return Ok(Value::Null);
                    }
                    let raw = std::fs::read_to_string(&meta_path)
                        .map_err(|err| format!("Failed to read job '{job_id}': {err}"))?;
                    let job: Value = serde_json::from_str(&raw)
                        .map_err(|err| format!("Invalid job JSON for '{job_id}': {err}"))?;
                    Ok(job)
                })
                .await
                .map_err(|err| format!("bg job read task failed: {err}"))?
            }
        });
    }

    for cmd in ["flint_bg_job_cancel", "flint_bg_job_dismiss"] {
        let store = Arc::clone(&store);
        router.register(cmd, move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let Some(job_id) = req
                    .get("jobId")
                    .or_else(|| req.get("job_id"))
                    .and_then(Value::as_str)
                    .map(str::to_string)
                else {
                    return Ok(Value::Null);
                };
                let meta_path = store.bg_jobs_dir().join(format!("{job_id}.json"));
                tokio::task::spawn_blocking(move || {
                    if !meta_path.is_file() {
                        return Value::Null;
                    }
                    if let Ok(raw) = std::fs::read_to_string(&meta_path) {
                        if let Ok(mut job) = serde_json::from_str::<Value>(&raw) {
                            if let Some(obj) = job.as_object_mut() {
                                if cmd == "flint_bg_job_dismiss" {
                                    obj.insert("dismissed".to_string(), Value::Bool(true));
                                } else {
                                    obj.insert(
                                        "status".to_string(),
                                        Value::String("cancelled".to_string()),
                                    );
                                }
                            }
                            let _ = crate::config::atomic_write_json(&meta_path, &job);
                            return job;
                        }
                    }
                    Value::Null
                })
                .await
                .map_err(|err| format!("bg job update task failed: {err}"))
            }
        });
    }

    // ------------------------------------------------------------------------
    // Outbound Dispatch Jobs & Targets (local catalog parity)
    // ------------------------------------------------------------------------
    {
        let store = Arc::clone(&store);
        router.register("dispatch_list_jobs", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let path = store.base_dir().join("dispatch_jobs.json");
                let items = tokio::task::spawn_blocking(move || {
                    if let Ok(raw) = std::fs::read_to_string(&path) {
                        if let Ok(Value::Array(items)) = serde_json::from_str::<Value>(&raw) {
                            return items;
                        }
                    }
                    Vec::new()
                })
                .await
                .map_err(|err| format!("dispatch_list_jobs task failed: {err}"))?;
                Ok(Value::Array(items))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("dispatch_list_targets", move |params, _events| {
            let store = Arc::clone(&store);
            async move {
                let req = unwrap_request(&params);
                let ssh_only = req
                    .get("sshOnly")
                    .or_else(|| req.get("ssh_only"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);

                let base_dir = store.base_dir().to_path_buf();
                let product_home_dir = store.product_home_dir.clone();

                let (mut targets, disk_device_id, disk_account_devices) =
                    tokio::task::spawn_blocking(move || {
                        let mut targets: Vec<Value> = vec![json!({
                            "kind": "local",
                            "displayName": "Local",
                        })];

                        // Saved SSH connections from `ssh_connections.json`.
                        let ssh_path = base_dir.join("ssh_connections.json");
                        if let Ok(raw) = std::fs::read_to_string(&ssh_path) {
                            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                                let conns = val
                                    .get("connections")
                                    .and_then(Value::as_array)
                                    .or_else(|| val.as_array());
                                if let Some(conns) = conns {
                                    for conn in conns {
                                        let Some(id) = conn
                                            .get("id")
                                            .and_then(Value::as_str)
                                            .map(str::trim)
                                            .filter(|s| !s.is_empty())
                                        else {
                                            continue;
                                        };
                                        let host = conn
                                            .get("host")
                                            .and_then(Value::as_str)
                                            .unwrap_or("")
                                            .trim();
                                        let name = conn
                                            .get("name")
                                            .and_then(Value::as_str)
                                            .map(str::trim)
                                            .filter(|s| !s.is_empty())
                                            .unwrap_or(host);
                                        let username = conn
                                            .get("username")
                                            .and_then(Value::as_str)
                                            .unwrap_or("")
                                            .trim();
                                        let port = conn
                                            .get("port")
                                            .and_then(Value::as_u64)
                                            .unwrap_or(22);
                                        let desc = if username.is_empty() {
                                            format!("{host}:{port}")
                                        } else {
                                            format!("{username}@{host}:{port}")
                                        };
                                        targets.push(json!({
                                            "kind": "ssh",
                                            "connectionId": id,
                                            "displayName": if name.is_empty() { id } else { name },
                                            "description": desc,
                                        }));
                                    }
                                }
                            }
                        }

                        // Resolve local device identity for self-filtering.
                        let mut local_device_id: Option<String> = None;
                        for candidate in [
                            product_home_dir.join("device_identity.json"),
                            base_dir.join("device_identity.json"),
                        ] {
                            if let Ok(raw) = std::fs::read_to_string(&candidate) {
                                if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                                    if let Some(id) = val
                                        .get("device_id")
                                        .or_else(|| val.get("deviceId"))
                                        .and_then(Value::as_str)
                                        .map(str::trim)
                                        .filter(|s| !s.is_empty())
                                    {
                                        local_device_id = Some(id.to_string());
                                        break;
                                    }
                                }
                            }
                        }

                        // Fallback persisted account devices from `account_devices.json`.
                        let mut persisted_devices: Vec<Value> = Vec::new();
                        let devices_path = base_dir.join("account_devices.json");
                        if let Ok(raw) = std::fs::read_to_string(&devices_path) {
                            if let Ok(Value::Array(items)) = serde_json::from_str::<Value>(&raw) {
                                persisted_devices = items;
                            }
                        }

                        (targets, local_device_id, persisted_devices)
                    })
                    .await
                    .map_err(|err| format!("dispatch_list_targets task failed: {err}"))?;

                if ssh_only {
                    return Ok(Value::Array(targets));
                }

                // Prefer live authenticated Relay account devices; fall back to persisted cache.
                let mut current_device_id = disk_device_id;
                let mut live_added = false;
                if let Some(relay) = crate::remote_spark_voice::live_relay_bridge() {
                    let snap = relay.snapshot().await;
                    if let Some(auth_id) = snap.authenticated_device_id {
                        if !auth_id.trim().is_empty() {
                            current_device_id = Some(auth_id);
                        }
                    }
                    if let Ok(Some(devices)) = relay.list_devices_if_live().await {
                        live_added = true;
                        for device in devices {
                            if current_device_id.as_deref() == Some(device.device_id.as_str()) {
                                continue;
                            }
                            let display_name = device
                                .device_alias
                                .as_deref()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .unwrap_or(device.device_name.as_str())
                                .to_string();
                            let mut entry = json!({
                                "kind": "device",
                                "deviceId": device.device_id,
                                "displayName": display_name,
                                "online": device.online,
                            });
                            if device.compatible == Some(false) {
                                entry["incompatible"] = Value::Bool(true);
                            }
                            targets.push(entry);
                        }
                    }
                }

                if !live_added {
                    for dev in disk_account_devices {
                        let Some(device_id) = dev
                            .get("device_id")
                            .or_else(|| dev.get("deviceId"))
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        else {
                            continue;
                        };
                        if current_device_id.as_deref() == Some(device_id) {
                            continue;
                        }
                        let alias = dev
                            .get("device_alias")
                            .or_else(|| dev.get("deviceAlias"))
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty());
                        let name = dev
                            .get("device_name")
                            .or_else(|| dev.get("deviceName"))
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or(device_id);
                        let online = dev
                            .get("online")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        let compatible = dev.get("compatible").and_then(Value::as_bool);
                        let mut entry = json!({
                            "kind": "device",
                            "deviceId": device_id,
                            "displayName": alias.unwrap_or(name),
                            "online": online,
                        });
                        if compatible == Some(false) {
                            entry["incompatible"] = Value::Bool(true);
                        }
                        targets.push(entry);
                    }
                }

                Ok(Value::Array(targets))
            }
        });
    }

    // ------------------------------------------------------------------------
    // Spark Catalog & Agent Surface Readiness (local catalog parity)
    // ------------------------------------------------------------------------
    {
        let store = Arc::clone(&store);
        router.register("flint_spark_list", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let sparks_dir = store.sparks_dir().to_path_buf();
                let metas = tokio::task::spawn_blocking(move || {
                    let mut metas = Vec::new();
                    if let Ok(entries) = std::fs::read_dir(&sparks_dir) {
                        for entry in entries.flatten() {
                            let dir = entry.path();
                            if !dir.is_dir() {
                                continue;
                            }
                            let manifest_path = ["meta.json", "spark.json", "manifest.json"]
                                .into_iter()
                                .map(|name| dir.join(name))
                                .find(|p| p.is_file());
                            if let Some(mp) = manifest_path {
                                if let Ok(raw) = std::fs::read_to_string(&mp) {
                                    if let Ok(meta) = serde_json::from_str::<Value>(&raw) {
                                        metas.push(meta);
                                    }
                                }
                            }
                        }
                    }
                    metas
                })
                .await
                .map_err(|err| format!("flint_spark_list task failed: {err}"))?;
                Ok(Value::Array(metas))
            }
        });
    }

    {
        router.register("flint_spark_worker", move |params, _events| async move {
            let req = unwrap_request(&params);
            let op = req.get("op").and_then(Value::as_str).unwrap_or("");
            match op {
                "listRunning" => Ok(Value::Array(Vec::new())),
                "stop" | "draftStop" => Ok(Value::Null),
                other => Err(format!(
                    "Spark worker operation '{other}' is not active in standalone flint-daemon"
                )),
            }
        });
    }

    {
        router.register("flint_spark_surface_mark_ready", move |params, _events| async move {
            let req: crate::spark_runtime_bridge::spark_surface_bridge::SparkSurfaceReadyRequest =
                parse_request(&params)?;
            let _ = crate::spark_runtime_bridge::spark_surface_bridge::mark_ready(req.ready);
            Ok(Value::Null)
        });
    }

    {
        router.register(
            "flint_spark_surface_report_result",
            move |params, _events| async move {
                let req: crate::spark_runtime_bridge::spark_surface_bridge::SparkSurfaceResultReport =
                    parse_request(&params)?;
                let _ = crate::spark_runtime_bridge::spark_surface_bridge::report_result(
                    &req.request_id,
                    req.success,
                    req.result,
                    req.error,
                );
                Ok(Value::Null)
            },
        );
    }
}

// ============================================================================
// Unit Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static TEST_SEQ: AtomicUsize = AtomicUsize::new(0);

    fn fresh_temp_dir(label: &str) -> PathBuf {
        let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "flint-daemon-rpc-native-{label}-{}-{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create isolated test dir");
        dir
    }

    fn setup_router(label: &str) -> (PathBuf, Arc<FlintNativeStore>, DaemonRouter, DaemonEventBus) {
        let dir = fresh_temp_dir(label);
        let store = Arc::new(FlintNativeStore::new(dir.clone()));
        let mut router = DaemonRouter::new();
        register_flint_native_commands(&mut router, Arc::clone(&store));
        let events = DaemonEventBus::new(64);
        (dir, store, router, events)
    }

    #[tokio::test]
    async fn memory2_roundtrip_remember_search_update_forget_reindex_and_embedding_config() {
        let (dir, _store, router, events) = setup_router("memory2");
        let mut rx = events.subscribe();

        // Remember a global fact
        let remembered = router
            .dispatch(
                "memory_workbench_remember",
                json!({
                    "request": {
                        "text": "Always build flint-daemon-rpc with zero Tauri dependencies.",
                        "title": "Daemon Zero Tauri Rule",
                        "scope": "global",
                        "durability": "evergreen",
                        "tags": ["architecture", "daemon"],
                        "pinned": true
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(remembered.error.is_none(), "remember failed: {:?}", remembered.error);
        let entry_id = remembered.result.as_ref().unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();
        let evt = rx.recv().await.expect("expected memory://updated");
        assert_eq!(evt.event, MEMORY_UPDATED_EVENT);
        assert_eq!(evt.payload["action"], "remembered");

        // List & Get entry
        let listed = router
            .dispatch(
                "memory_workbench_list",
                json!({ "request": { "scope": "global" } }),
                events.clone(),
            )
            .await;
        assert!(listed.error.is_none());
        let entries = listed.result.as_ref().unwrap()["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["id"], entry_id);

        let fetched = router
            .dispatch(
                "memory_workbench_get_entry",
                json!({ "request": { "id": entry_id } }),
                events.clone(),
            )
            .await;
        assert!(fetched.error.is_none());
        assert_eq!(fetched.result.as_ref().unwrap()["title"], "Daemon Zero Tauri Rule");

        // Keyword search
        let searched = router
            .dispatch(
                "memory_workbench_search",
                json!({ "request": { "query": "Tauri", "limit": 5 } }),
                events.clone(),
            )
            .await;
        assert!(searched.error.is_none(), "search failed: {:?}", searched.error);
        let hits = searched.result.as_ref().unwrap()["hits"].as_array().unwrap();
        assert!(!hits.is_empty());
        assert_eq!(hits[0]["entry"]["id"], entry_id);

        // Update entry
        let updated = router
            .dispatch(
                "memory_workbench_update_entry",
                json!({
                    "request": {
                        "id": entry_id,
                        "patch": { "title": "Updated Daemon Rule", "pinned": false }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(updated.error.is_none(), "update failed: {:?}", updated.error);
        assert_eq!(updated.result.as_ref().unwrap()["title"], "Updated Daemon Rule");
        assert_eq!(updated.result.as_ref().unwrap()["pinned"], false);

        // Reindex
        let reindexed = router
            .dispatch("memory_workbench_reindex", json!({}), events.clone())
            .await;
        assert!(reindexed.error.is_none());
        assert!(reindexed.result.as_ref().unwrap()["indexedCount"].as_u64().unwrap() >= 1);

        // Cloud embedding config get/set (masks API key, never leaks plaintext)
        let cfg_before = router
            .dispatch("memory_cloud_embedding_get_config", json!({ "request": {} }), events.clone())
            .await;
        assert!(cfg_before.error.is_none());
        assert_eq!(cfg_before.result.as_ref().unwrap()["enabled"], false);

        let cfg_set = router
            .dispatch(
                "memory_cloud_embedding_set_config",
                json!({
                    "request": {
                        "config": {
                            "enabled": true,
                            "endpoint": "https://api.example.com/v1",
                            "model": "text-embedding-3-small",
                            "apiKey": "sk-super-secret-value-1234"
                        }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(cfg_set.error.is_none(), "set config failed: {:?}", cfg_set.error);
        assert_eq!(cfg_set.result.as_ref().unwrap()["enabled"], true);
        assert_eq!(cfg_set.result.as_ref().unwrap()["hasApiKey"], true);
        let masked = cfg_set.result.as_ref().unwrap()["apiKeyMasked"]
            .as_str()
            .unwrap();
        assert!(!masked.contains("super-secret"));

        // Chief vector config should seamlessly inherit/sync the cloud embedding key
        let chief_cfg = router
            .dispatch("flint_super_agent_vector_config_get", json!({}), events.clone())
            .await;
        assert!(chief_cfg.error.is_none(), "chief vector get failed: {:?}", chief_cfg.error);
        assert_eq!(chief_cfg.result.as_ref().unwrap()["hasApiKey"], true);
        assert_eq!(
            chief_cfg.result.as_ref().unwrap()["endpoint"],
            "https://api.example.com/v1"
        );
        assert_eq!(
            chief_cfg.result.as_ref().unwrap()["model"],
            "text-embedding-3-small"
        );

        // Forget entry
        let forgotten = router
            .dispatch(
                "memory_workbench_forget_entry",
                json!({ "request": { "id": entry_id } }),
                events.clone(),
            )
            .await;
        assert_eq!(forgotten.result, Some(Value::Bool(true)));

        let after_forget = router
            .dispatch("memory_workbench_list", json!({ "request": {} }), events)
            .await;
        assert_eq!(
            after_forget.result.as_ref().unwrap()["entries"]
                .as_array()
                .unwrap()
                .len(),
            0
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn memory2_cross_assistant_target_context_binds_all_reads_and_writes_to_target_assistant() {
        let dir = fresh_temp_dir("memory2-cross-assistant");
        let roots = FlintStorageRoots::from_test_root(dir.clone());
        let assistant_a = dir.join("assistant-a");
        let assistant_b = dir.join("assistant-b");
        fs::create_dir_all(&assistant_a).unwrap();
        fs::create_dir_all(&assistant_b).unwrap();

        let ws_data = json!({
            "workspaces": {
                "ws-a": {
                    "id": "ws-a",
                    "assistantId": "asst-a",
                    "name": "Assistant A",
                    "workspaceKind": "assistant",
                    "rootPath": assistant_a.to_string_lossy().to_string(),
                    "openedAt": "2026-01-01",
                    "lastAccessed": "2026-01-01"
                },
                "ws-b": {
                    "id": "ws-b",
                    "assistantId": "asst-b",
                    "name": "Assistant B",
                    "workspaceKind": "assistant",
                    "rootPath": assistant_b.to_string_lossy().to_string(),
                    "openedAt": "2026-01-01",
                    "lastAccessed": "2026-01-01"
                }
            }
        });
        if let Some(parent) = roots.workspace_data_file().parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(
            roots.workspace_data_file(),
            serde_json::to_vec_pretty(&ws_data).unwrap(),
        )
        .unwrap();

        let workspace_store = Arc::new(crate::workspace::WorkspaceStore::with_roots(roots));
        let store = Arc::new(FlintNativeStore::new(dir.clone()));
        store.attach_workspace_store(workspace_store);
        let mut router = DaemonRouter::new();
        register_flint_native_commands(&mut router, Arc::clone(&store));
        let events = DaemonEventBus::new(64);

        let target_a = json!({
            "workspaceId": "ws-a",
            "workspacePath": assistant_a.to_string_lossy().to_string(),
            "assistantId": "asst-a",
            "isAssistantWorkspace": true
        });
        let target_b = json!({
            "workspaceId": "ws-b",
            "workspacePath": assistant_b.to_string_lossy().to_string(),
            "assistantId": "asst-b",
            "isAssistantWorkspace": true
        });

        // 1. 向助理 B 写入两条记忆
        let mut req_b1 = target_b.as_object().unwrap().clone();
        req_b1.insert("scope".into(), json!("assistant"));
        req_b1.insert("title".into(), json!("Assistant B Pref"));
        req_b1.insert("text".into(), json!("Assistant B uses strict Rust bindings."));
        let remembered_b = router
            .dispatch("memory_workbench_remember", json!({ "request": req_b1 }), events.clone())
            .await;
        assert!(remembered_b.error.is_none(), "remember B failed: {:?}", remembered_b.error);
        let entry_b_id = remembered_b.result.as_ref().unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();

        // 2. 验证助理 A 列表为空，助理 B 列表有 1 条
        let mut list_a_req = target_a.as_object().unwrap().clone();
        list_a_req.insert("scope".into(), json!("assistant"));
        let list_a = router
            .dispatch("memory_workbench_list", json!({ "request": list_a_req }), events.clone())
            .await;
        assert!(list_a.error.is_none());
        assert_eq!(list_a.result.as_ref().unwrap()["entries"].as_array().unwrap().len(), 0);

        let mut list_b_req = target_b.as_object().unwrap().clone();
        list_b_req.insert("scope".into(), json!("assistant"));
        let list_b = router
            .dispatch("memory_workbench_list", json!({ "request": list_b_req }), events.clone())
            .await;
        assert!(list_b.error.is_none());
        assert_eq!(list_b.result.as_ref().unwrap()["entries"].as_array().unwrap().len(), 1);

        // 3. 更新助理 B 的条目
        let mut update_b_req = target_b.as_object().unwrap().clone();
        update_b_req.insert("id".into(), json!(entry_b_id));
        update_b_req.insert("patch".into(), json!({ "title": "Assistant B Updated", "pinned": true }));
        let updated_b = router
            .dispatch("memory_workbench_update_entry", json!({ "request": update_b_req }), events.clone())
            .await;
        assert!(updated_b.error.is_none(), "update B failed: {:?}", updated_b.error);
        assert_eq!(updated_b.result.as_ref().unwrap()["title"], "Assistant B Updated");

        // 4. 在助理 B 作用域整合与查看差异
        let mut consolidate_b_req = target_b.as_object().unwrap().clone();
        consolidate_b_req.insert("scope".into(), json!("assistant"));
        let consolidated_b = router
            .dispatch("memory_workbench_consolidate", json!({ "request": consolidate_b_req }), events.clone())
            .await;
        assert!(consolidated_b.error.is_none(), "consolidate B failed: {:?}", consolidated_b.error);

        let diff_b = router
            .dispatch("memory_workbench_consolidation_diff", json!({ "request": target_b }), events.clone())
            .await;
        assert!(diff_b.error.is_none(), "diff B failed: {:?}", diff_b.error);

        // 5. 在助理 B 作用域删除条目，确认删除成功且助理 A 始终零污染
        let mut forget_b_req = target_b.as_object().unwrap().clone();
        forget_b_req.insert("id".into(), json!(entry_b_id));
        let forgotten_b = router
            .dispatch("memory_workbench_forget_entry", json!({ "request": forget_b_req }), events.clone())
            .await;
        assert!(forgotten_b.error.is_none(), "forget B failed: {:?}", forgotten_b.error);
        assert_eq!(forgotten_b.result, Some(Value::Bool(true)));

        let mut list_b_after_req = target_b.as_object().unwrap().clone();
        list_b_after_req.insert("scope".into(), json!("assistant"));
        let list_b_after = router
            .dispatch("memory_workbench_list", json!({ "request": list_b_after_req }), events.clone())
            .await;
        assert_eq!(list_b_after.result.as_ref().unwrap()["entries"].as_array().unwrap().len(), 0);

        let mut list_a_after_req = target_a.as_object().unwrap().clone();
        list_a_after_req.insert("scope".into(), json!("assistant"));
        let list_a_after = router
            .dispatch("memory_workbench_list", json!({ "request": list_a_after_req }), events)
            .await;
        assert_eq!(list_a_after.result.as_ref().unwrap()["entries"].as_array().unwrap().len(), 0);

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn durable_items_full_lifecycle_events_links_and_close_variants() {
        let (dir, _store, router, events) = setup_router("items");
        let mut rx = events.subscribe();

        // Create two items
        let created1 = router
            .dispatch(
                "flint_item_create",
                json!({
                    "request": {
                        "title": "Ship Wave 3B-3 Track 3",
                        "description": "Implement flint_native.rs",
                        "doneMeans": "All unit tests pass",
                        "workspacePath": "/repo/flint"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(created1.error.is_none(), "create1 failed: {:?}", created1.error);
        let item1_id = created1.result.as_ref().unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();
        assert_eq!(created1.result.as_ref().unwrap()["number"], 1);
        let evt = rx.recv().await.expect("expected flint://item-updated");
        assert_eq!(evt.event, ITEM_UPDATED);
        assert_eq!(evt.payload["id"], item1_id);

        let created2 = router
            .dispatch(
                "flint_item_create",
                json!({
                    "request": {
                        "title": "Secondary task to cancel",
                        "doneMeans": "Cancelled cleanly",
                        "workspacePath": "/repo/other"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(created2.error.is_none());
        let item2_id = created2.result.as_ref().unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();

        // Workspace-filtered list
        let filtered = router
            .dispatch(
                "flint_item_list",
                json!({ "request": { "workspacePath": "/repo/flint", "all": true } }),
                events.clone(),
            )
            .await;
        assert!(filtered.error.is_none());
        let rows = filtered.result.as_ref().unwrap().as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["id"], item1_id);

        // Get by number
        let by_num = router
            .dispatch(
                "flint_item_get",
                json!({ "request": { "number": 1 } }),
                events.clone(),
            )
            .await;
        assert_eq!(by_num.result.as_ref().unwrap()["id"], item1_id);

        // Update status + comment + link
        let updated = router
            .dispatch(
                "flint_item_update",
                json!({
                    "request": {
                        "itemId": item1_id,
                        "status": "in_progress",
                        "expectedVersion": 1
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(updated.error.is_none(), "update failed: {:?}", updated.error);
        assert_eq!(updated.result.as_ref().unwrap()["status"], "in_progress");

        let comment = router
            .dispatch(
                "flint_item_comment",
                json!({
                    "request": {
                        "itemId": item1_id,
                        "images": [{"id":"png", "mime_type":"image/png",
                            "metadata":{"name":"note.png"},
                            "data_url":"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jG6sAAAAASUVORK5CYII="}],
                        "body": "Implementation complete",
                        "author": "agent",
                        "requestId": "req-1"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(comment.error.is_none(), "comment failed: {:?}", comment.error);
        assert_eq!(comment.result.as_ref().unwrap()["body"], "Implementation complete");

        let linked = router
            .dispatch(
                "flint_item_link",
                json!({
                    "request": {
                        "itemId": item1_id,
                        "link": { "kind": "file", "target": "src/flint_native.rs", "label": "Native pack" }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(linked.error.is_none(), "link failed: {:?}", linked.error);
        assert_eq!(linked.result.as_ref().unwrap()["links"].as_array().unwrap().len(), 1);

        // Paged events (newest=true)
        let evts = router
            .dispatch(
                "flint_item_events",
                json!({ "request": { "itemId": item1_id, "newest": true, "limit": 10 } }),
                events.clone(),
            )
            .await;
        assert!(evts.error.is_none(), "events failed: {:?}", evts.error);
        assert!(evts.result.as_ref().unwrap()["events"].as_array().unwrap().len() >= 3);

        let saved = &evts.result.as_ref().unwrap()["events"].as_array().unwrap().iter()
            .find(|e| e["kind"] == "comment").unwrap()["metadata"]["images"][0];
        assert_eq!(saved["name"], "note.png");
        assert!(fs::read(saved["path"].as_str().unwrap()).unwrap().starts_with(b"\x89PNG"));

        // Close item 1 via flint_item_done, item 2 via flint_item_close (cancelled)
        let done = router
            .dispatch(
                "flint_item_done",
                json!({ "request": { "itemId": item1_id, "note": "Verified" } }),
                events.clone(),
            )
            .await;
        assert!(done.error.is_none(), "done failed: {:?}", done.error);
        assert_eq!(done.result.as_ref().unwrap()["status"], "done");

        let cancelled = router
            .dispatch(
                "flint_item_close",
                json!({
                    "request": {
                        "itemId": item2_id,
                        "outcome": "cancelled",
                        "note": "No longer needed"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(cancelled.error.is_none(), "close failed: {:?}", cancelled.error);
        assert_eq!(cancelled.result.as_ref().unwrap()["status"], "cancelled");

        // Open-only list should now be empty
        let open_only = router
            .dispatch(
                "flint_item_list",
                json!({ "request": { "all": false } }),
                events,
            )
            .await;
        assert_eq!(open_only.result.as_ref().unwrap().as_array().unwrap().len(), 0);

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn super_agent_chief_config_missions_handoff_approvals_timeline_and_drafts() {
        let (dir, _store, router, events) = setup_router("super-agent");
        let mut rx = events.subscribe();

        // Chief config get & update
        let cfg = router
            .dispatch("flint_super_agent_get_chief_config", json!({}), events.clone())
            .await;
        assert!(cfg.error.is_none());
        assert_eq!(cfg.result.as_ref().unwrap()["displayName"], "Chief");

        let updated_cfg = router
            .dispatch(
                "flint_super_agent_update_chief_config",
                json!({
                    "request": {
                        "displayName": "Flint Chief",
                        "maxConcurrentWriteWorkers": 6
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(updated_cfg.error.is_none());
        assert_eq!(updated_cfg.result.as_ref().unwrap()["displayName"], "Flint Chief");
        assert_eq!(updated_cfg.result.as_ref().unwrap()["maxConcurrentWriteWorkers"], 6);
        let evt = rx.recv().await.expect("expected super-agent updated event");
        assert_eq!(evt.event, SUPER_AGENT_UPDATED_EVENT);

        // Update assistant profile & list profiles
        let profile = router
            .dispatch(
                "flint_super_agent_update_profile",
                json!({
                    "request": {
                        "assistantId": "coder-lead",
                        "displayName": "Coder Lead",
                        "engine": "Standard",
                        "specialties": ["rust", "daemon-rpc"]
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(profile.error.is_none(), "update_profile failed: {:?}", profile.error);

        let profiles = router
            .dispatch("flint_super_agent_list_profiles", json!({}), events.clone())
            .await;
        assert_eq!(profiles.result.as_ref().unwrap().as_array().unwrap().len(), 1);

        // Distill cooldown -> chief search + list timeline
        let distilled = router
            .dispatch(
                "flint_super_agent_distill_cooldown",
                json!({
                    "request": {
                        "assistantId": "coder-lead",
                        "sessionId": "sess-42",
                        "watermarkSeq": 10,
                        "signals": [
                            {
                                "category": "decision",
                                "title": "Use atomic JSON writes",
                                "summary": "All daemon JSON stores write to sibling temp files then rename.",
                                "tags": ["storage", "atomic"]
                            }
                        ]
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(distilled.error.is_none(), "distill failed: {:?}", distilled.error);
        assert_eq!(distilled.result.as_ref().unwrap()["skippedNoop"], false);

        let search = router
            .dispatch(
                "flint_super_agent_chief_search",
                json!({ "request": { "query": "atomic JSON", "limit": 5 } }),
                events.clone(),
            )
            .await;
        assert!(search.error.is_none(), "chief_search failed: {:?}", search.error);
        assert!(!search.result.as_ref().unwrap()["hits"].as_array().unwrap().is_empty());

        let timeline = router
            .dispatch("flint_super_agent_list_timeline", json!({ "request": {} }), events.clone())
            .await;
        assert_eq!(timeline.result.as_ref().unwrap().as_array().unwrap().len(), 1);

        // Dispatch read-only L1->L0 mission -> handoff -> approve
        let dispatched = router
            .dispatch(
                "flint_super_agent_dispatch_mission",
                json!({
                    "request": {
                        "callerTier": "assistant",
                        "leadAssistantId": "coder-lead",
                        "title": "Audit daemon-rpc exports",
                        "summary": "Verify all public APIs",
                        "kind": "solo",
                        "templateIds": ["researcher"]
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(dispatched.error.is_none(), "dispatch failed: {:?}", dispatched.error);
        let worker_id = dispatched.result.as_ref().unwrap()["workers"][0]["id"]
            .as_str()
            .unwrap()
            .to_string();

        let handoff = router
            .dispatch(
                "flint_super_agent_record_handoff",
                json!({
                    "request": {
                        "workerId": worker_id,
                        "outcome": "succeeded",
                        "summary": "All exports verified cleanly.",
                        "suggestCrossAssistant": "Docs assistant should update README"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(handoff.error.is_none(), "handoff failed: {:?}", handoff.error);
        let approval_id = handoff.result.as_ref().unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();

        // Pending approvals + approve
        let pending = router
            .dispatch(
                "flint_super_agent_list_approvals",
                json!({ "request": { "status": "pending" } }),
                events.clone(),
            )
            .await;
        assert_eq!(pending.result.as_ref().unwrap().as_array().unwrap().len(), 1);

        let resolved = router
            .dispatch(
                "flint_super_agent_resolve_approvals",
                json!({
                    "request": {
                        "approvalIds": [approval_id],
                        "decision": "approve",
                        "note": "Looks great"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(resolved.error.is_none(), "resolve failed: {:?}", resolved.error);
        assert_eq!(resolved.result.as_ref().unwrap()["approvedCount"], 1);

        // Overview surfaces active cross-assistant alert from handoff; dismiss it
        let overview = router
            .dispatch("flint_super_agent_overview", json!({ "request": {} }), events.clone())
            .await;
        assert!(overview.error.is_none());
        let active_alerts = overview.result.as_ref().unwrap()["activeAlerts"]
            .as_array()
            .unwrap();
        assert_eq!(active_alerts.len(), 1);
        let alert_id = active_alerts[0]["id"].as_str().unwrap().to_string();

        let dismissed = router
            .dispatch(
                "flint_super_agent_dismiss_alert",
                json!({ "request": { "alertId": alert_id } }),
                events.clone(),
            )
            .await;
        assert_eq!(dismissed.result.as_ref().unwrap()["updated"], true);

        // Workflow draft upsert + launch + patrol
        let draft = router
            .dispatch(
                "flint_super_agent_upsert_workflow_draft",
                json!({
                    "request": {
                        "title": "Research then Review",
                        "summary": "Two-step relay",
                        "steps": [
                            { "id": "s1", "title": "Research", "leadAssistantId": "coder-lead", "readonly": true },
                            { "id": "s2", "title": "Review", "leadAssistantId": "coder-lead", "dependsOnStepIds": ["s1"], "readonly": true }
                        ]
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(draft.error.is_none(), "draft failed: {:?}", draft.error);
        let draft_id = draft.result.as_ref().unwrap()["id"].as_str().unwrap().to_string();

        let launched = router
            .dispatch(
                "flint_super_agent_launch_workflow_draft",
                json!({ "request": { "draftId": draft_id } }),
                events.clone(),
            )
            .await;
        assert!(launched.error.is_none(), "launch failed: {:?}", launched.error);
        assert_eq!(launched.result.as_ref().unwrap()["missions"].as_array().unwrap().len(), 2);

        let patrol = router
            .dispatch("flint_super_agent_run_patrol", json!({ "request": {} }), events)
            .await;
        assert!(patrol.error.is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn automations_and_cron_crud_events_secret_masking_and_item_wake() {
        let (dir, store, router, events) = setup_router("automations-cron");
        let mut rx = events.subscribe();

        // Create an item to bind to an automation
        let item_resp = router
            .dispatch(
                "flint_item_create",
                json!({
                    "request": {
                        "title": "Monitor release webhook",
                        "doneMeans": "Release webhook processed"
                    }
                }),
                events.clone(),
            )
            .await;
        let item_id = item_resp.result.as_ref().unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();
        let _ = rx.recv().await; // consume item-updated

        // Create webhook automation
        let auto_created = router
            .dispatch(
                "flint_automations_create",
                json!({
                    "request": {
                        "name": "Deploy Hook",
                        "prompt": "Check deployment status",
                        "itemId": item_id,
                        "target": {
                            "kind": "workspace",
                            "workspace": { "workspaceId": "ws-1", "workspacePath": "/repo/app" },
                            "launch": { "agentType": "Standard" }
                        },
                        "trigger": {
                            "kind": "event",
                            "event": {
                                "kind": "webhook",
                                "path": "/hooks/deploy",
                                "secret": "top-secret-token",
                                "wakeItemOnFailure": true,
                                "where": [
                                    { "path": "body.env", "op": "=", "value": "prod" }
                                ]
                            }
                        }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(auto_created.error.is_none(), "auto_create failed: {:?}", auto_created.error);
        let auto_id = auto_created.result.as_ref().unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();
        assert_eq!(auto_created.result.as_ref().unwrap()["hasWebhookSecret"], true);
        assert_eq!(
            auto_created.result.as_ref().unwrap()["trigger"]["event"]["secret"],
            AUTOMATIONS_SECRET_MASK
        );

        let auto_evt = rx.recv().await.expect("expected automations-changed");
        assert_eq!(auto_evt.event, AUTOMATIONS_CHANGED_EVENT);
        assert_eq!(auto_evt.payload["reason"], "created");

        // Verify plaintext secret is never written to automations.json on disk
        let raw_json = fs::read_to_string(dir.join("automations.json")).unwrap();
        assert!(!raw_json.contains("top-secret-token"));
        {
            let guard = store.automations_state.lock().await;
            assert!(guard.automations[0].verify_webhook_secret("top-secret-token"));
            assert!(!guard.automations[0].verify_webhook_secret("wrong-secret"));
        }

        // Duplicate webhook path is rejected
        let dup = router
            .dispatch(
                "flint_automations_create",
                json!({
                    "request": {
                        "name": "Conflict Hook",
                        "prompt": "Should fail",
                        "target": { "kind": "workspace", "workspace": { "workspaceId": "ws-1" } },
                        "trigger": {
                            "kind": "event",
                            "event": { "kind": "webhook", "path": "/hooks/deploy", "secret": "other" }
                        }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(dup.error.is_some());

        // Test event: non-matching payload produces 0 runs; matching payload wakes item & deduplicates
        let no_match = router
            .dispatch(
                "flint_automations_test_event",
                json!({
                    "request": {
                        "source": "webhook",
                        "path": "/hooks/deploy",
                        "deliveryId": "del-0",
                        "payload": { "env": "staging" }
                    }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(no_match.result.as_ref().unwrap().as_array().unwrap().len(), 0);

        let matched = router
            .dispatch(
                "flint_automations_test_event",
                json!({
                    "request": {
                        "source": "webhook",
                        "path": "/hooks/deploy",
                        "deliveryId": "del-1",
                        "payload": { "env": "prod" }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(matched.error.is_none(), "test_event failed: {:?}", matched.error);
        let runs = matched.result.as_ref().unwrap().as_array().unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0]["status"], "succeeded");

        // Replaying the same deliveryId is deduplicated
        let replay = router
            .dispatch(
                "flint_automations_test_event",
                json!({
                    "request": {
                        "source": "webhook",
                        "path": "/hooks/deploy",
                        "deliveryId": "del-1",
                        "payload": { "env": "prod" }
                    }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(replay.result.as_ref().unwrap().as_array().unwrap().len(), 0);

        // Run history returns the recorded run
        let history = router
            .dispatch(
                "flint_automations_runs",
                json!({ "request": { "id": auto_id, "limit": 10 } }),
                events.clone(),
            )
            .await;
        assert_eq!(history.result.as_ref().unwrap()["runs"].as_array().unwrap().len(), 1);

        // Toggle enabled & delete
        let toggled = router
            .dispatch(
                "flint_automations_set_enabled",
                json!({ "request": { "id": auto_id, "enabled": false } }),
                events.clone(),
            )
            .await;
        assert_eq!(toggled.result.as_ref().unwrap()["enabled"], false);

        let deleted = router
            .dispatch(
                "flint_automations_delete",
                json!({ "request": { "id": auto_id } }),
                events.clone(),
            )
            .await;
        assert_eq!(deleted.result.as_ref().unwrap()["deleted"], true);

        // ---- Cron Jobs CRUD + cron://jobs-changed events ----
        while rx.try_recv().is_ok() {}

        let cron_created = router
            .dispatch(
                "create_cron_job",
                json!({
                    "request": {
                        "name": "Hourly Health Check",
                        "schedule": { "kind": "every", "everyMs": 3600000 },
                        "payload": { "text": "Verify services are healthy" },
                        "enabled": true,
                        "target": {
                            "kind": "session",
                            "sessionId": "sess-cron-1",
                            "workspace": { "workspaceId": "ws-1", "workspacePath": "/repo/app" }
                        }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(cron_created.error.is_none(), "cron_create failed: {:?}", cron_created.error);
        let job_id = cron_created.result.as_ref().unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(cron_created.result.as_ref().unwrap()["state"]["nextRunAtMs"].as_i64().is_some());

        let cron_evt = rx.recv().await.expect("expected cron://jobs-changed");
        assert_eq!(cron_evt.event, CRON_JOBS_CHANGED_EVENT);
        assert_eq!(cron_evt.payload["reason"], "created");
        assert_eq!(cron_evt.payload["jobId"], job_id);

        // Filter list by workspaceId and targetKind
        let cron_list = router
            .dispatch(
                "list_cron_jobs",
                json!({ "request": { "workspaceId": "ws-1", "targetKind": "session" } }),
                events.clone(),
            )
            .await;
        assert_eq!(cron_list.result.as_ref().unwrap().as_array().unwrap().len(), 1);

        // Update cron job (disable -> nextRunAtMs becomes null/absent)
        let cron_updated = router
            .dispatch(
                "update_cron_job",
                json!({
                    "request": {
                        "jobId": job_id,
                        "name": "Paused Health Check",
                        "enabled": false
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(cron_updated.error.is_none());
        assert_eq!(cron_updated.result.as_ref().unwrap()["name"], "Paused Health Check");
        assert_eq!(cron_updated.result.as_ref().unwrap()["enabled"], false);
        assert!(cron_updated.result.as_ref().unwrap()["state"]["nextRunAtMs"].is_null());

        // Reload from disk via a new FlintNativeStore to verify atomic persistence
        let reloaded_store = FlintNativeStore::new(dir.clone());
        let persisted_jobs = reloaded_store
            .cron_list_jobs(ListCronJobsRequest::default())
            .await;
        assert_eq!(persisted_jobs.len(), 1);
        assert_eq!(persisted_jobs[0].name, "Paused Health Check");

        // Host ready + delete
        let ready = router
            .dispatch("notify_cron_host_ready", json!({}), events.clone())
            .await;
        assert!(ready.error.is_none());

        let cron_deleted = router
            .dispatch(
                "delete_cron_job",
                json!({ "request": { "jobId": job_id } }),
                events,
            )
            .await;
        assert_eq!(cron_deleted.result, Some(Value::Bool(true)));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn automations_caps_runs_and_claims_per_automation() {
        let (dir, store, router, events) = setup_router("automations-caps");

        let create_one = |name: &str, path: &str| {
            json!({
                "request": {
                    "name": name,
                    "prompt": "Handle event",
                    "target": { "kind": "workspace", "workspace": { "workspaceId": "ws-cap", "workspacePath": "/repo/cap" }, "launch": { "agentType": "Standard" } },
                    "trigger": {
                        "kind": "event",
                        "event": { "kind": "webhook", "path": path, "secret": "cap-secret" }
                    }
                }
            })
        };

        let a1 = router
            .dispatch("flint_automations_create", create_one("Hook One", "/hooks/one"), events.clone())
            .await
            .result
            .unwrap();
        let a1_id = a1["id"].as_str().unwrap().to_string();

        let a2 = router
            .dispatch("flint_automations_create", create_one("Hook Two", "/hooks/two"), events.clone())
            .await
            .result
            .unwrap();
        let a2_id = a2["id"].as_str().unwrap().to_string();

        // Read & update automation 1
        let got_a1 = router
            .dispatch(
                "flint_automations_get",
                json!({ "request": { "id": a1_id } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(got_a1["name"], "Hook One");

        let updated_a1 = router
            .dispatch(
                "flint_automations_update",
                json!({
                    "request": {
                        "id": a1_id,
                        "name": "Hook One Updated",
                        "prompt": "Handle event v2",
                        "enabled": true,
                        "target": { "kind": "workspace", "workspace": { "workspaceId": "ws-cap", "workspacePath": "/repo/cap" }, "launch": { "agentType": "Standard" } },
                        "trigger": {
                            "kind": "event",
                            "event": { "kind": "webhook", "path": "/hooks/one", "secret": "cap-secret" }
                        }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(updated_a1.error.is_none());
        assert_eq!(updated_a1.result.unwrap()["name"], "Hook One Updated");

        let list = router
            .dispatch("flint_automations_list", json!({}), events.clone())
            .await
            .result
            .unwrap();
        assert_eq!(list["automations"].as_array().unwrap().len(), 2);

        // Fire 106 distinct events against a1 and 2 against a2
        for i in 0..106 {
            let resp = router
                .dispatch(
                    "flint_automations_test_event",
                    json!({
                        "request": {
                            "source": "webhook",
                            "path": "/hooks/one",
                            "deliveryId": format!("del-one-{i}"),
                            "payload": { "seq": i }
                        }
                    }),
                    events.clone(),
                )
                .await;
            assert!(resp.error.is_none(), "test_event one[{i}] failed: {:?}", resp.error);
        }
        for i in 0..2 {
            let resp = router
                .dispatch(
                    "flint_automations_test_event",
                    json!({
                        "request": {
                            "source": "webhook",
                            "path": "/hooks/two",
                            "deliveryId": format!("del-two-{i}"),
                            "payload": { "seq": i }
                        }
                    }),
                    events.clone(),
                )
                .await;
            assert!(resp.error.is_none());
        }

        {
            let guard = store.automations_state.lock().await;
            assert_eq!(
                guard.claims.get(&a1_id).map(|v| v.len()).unwrap_or(0),
                AUTOMATIONS_MAX_CLAIMS_PER_AUTOMATION
            );
            assert_eq!(
                guard.runs.iter().filter(|r| r.automation_id == a1_id).count(),
                AUTOMATIONS_MAX_RUNS_PER_AUTOMATION
            );
            // Most recent claims/runs retained; automation 2 kept both runs & claims
            assert!(guard.claims[&a1_id].iter().any(|c| c.contains("del-one-105")));
            assert!(!guard.claims[&a1_id].iter().any(|c| c.contains("del-one-0:")));
            assert_eq!(guard.claims[&a2_id].len(), 2);
            assert_eq!(
                guard.runs.iter().filter(|r| r.automation_id == a2_id).count(),
                2
            );
        }

        // Reloading from disk preserves bounded counts
        let reloaded = FlintNativeStore::new(dir.clone());
        let reloaded_runs = reloaded.automations_runs(&a1_id, Some(200)).await.unwrap();
        assert_eq!(reloaded_runs.len(), AUTOMATIONS_MAX_RUNS_PER_AUTOMATION);

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn super_agent_squad_cancel_bg_jobs_dispatch_spark_and_memory_workbench_work() {
        // Building coordinators below re-installs the process-global wake
        // settlement / resume / progress hooks; serialize against the
        // mcp_orchestration hook tests through their shared guard.
        let _bg_hook_guard = crate::mcp_orchestration::tests::bg_hook_test_lock().lock().await;
        let (dir, _store, router, events) = setup_router("native-full-surface");

        let squad_repo = dir.join("squad-git-repo");
        fs::create_dir_all(&squad_repo).unwrap();
        let git_init = std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(&squad_repo)
            .status()
            .expect("run git init");
        assert!(git_init.success());

        // 1. Super-Agent Squad + reinforce + list missions/workers + cancel mission
        let dispatched = router
            .dispatch(
                "flint_super_agent_dispatch_mission",
                json!({
                    "request": {
                        "callerTier": "assistant",
                        "leadAssistantId": "coder-lead",
                        "workspacePath": squad_repo.to_string_lossy(),
                        "title": "Squad Code & Audit",
                        "summary": "Parallel research squad",
                        "kind": "squad",
                        "templateIds": ["researcher"]
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(dispatched.error.is_none(), "dispatch failed: {:?}", dispatched.error);
        let mission_id = dispatched.result.as_ref().unwrap()["mission"]["id"]
            .as_str()
            .unwrap()
            .to_string();

        let reinforced = router
            .dispatch(
                "flint_super_agent_reinforce_squad",
                json!({
                    "request": {
                        "missionId": mission_id,
                        "templateId": "researcher",
                        "title": "Extra reviewer",
                        "doneMeans": "Double check assumptions"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(reinforced.error.is_none(), "reinforce failed: {:?}", reinforced.error);

        let missions = router
            .dispatch(
                "flint_super_agent_list_missions",
                json!({ "request": { "includeTerminal": true } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(missions.as_array().unwrap().len(), 1);

        let workers = router
            .dispatch(
                "flint_super_agent_list_workers",
                json!({ "request": { "includeTerminal": true } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(workers.as_array().unwrap().len(), 3);

        let cancelled = router
            .dispatch(
                "flint_super_agent_cancel_mission",
                json!({ "request": { "missionId": mission_id, "reason": "Test cancel" } }),
                events.clone(),
            )
            .await;
        assert!(cancelled.error.is_none(), "cancel failed: {:?}", cancelled.error);
        assert_eq!(
            cancelled.result.as_ref().unwrap()["cancelledWorkerIds"]
                .as_array()
                .unwrap()
                .len(),
            3
        );

        // 2. Background job commands (list / read / cancel / dismiss)
        let bg_dir = dir.join("bg_jobs");
        fs::create_dir_all(&bg_dir).unwrap();
        fs::write(
            bg_dir.join("job-1.json"),
            r#"{"jobId":"job-1","sessionId":"sess-a","status":"running","dismissed":false}"#,
        )
        .unwrap();
        fs::write(
            bg_dir.join("job-2.json"),
            r#"{"jobId":"job-2","sessionId":"sess-b","status":"done","dismissed":true}"#,
        )
        .unwrap();

        let bg_list = router
            .dispatch(
                "flint_bg_job_list",
                json!({ "request": { "sessionId": "sess-a" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(bg_list.as_array().unwrap().len(), 1);

        let bg_read = router
            .dispatch(
                "flint_bg_job_read",
                json!({ "request": { "jobId": "job-1" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(bg_read["status"], "running");

        let bg_cancel = router
            .dispatch(
                "flint_bg_job_cancel",
                json!({ "request": { "jobId": "job-1" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(bg_cancel["status"], "cancelled");

        let bg_dismiss = router
            .dispatch(
                "flint_bg_job_dismiss",
                json!({ "request": { "jobId": "job-1" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert_eq!(bg_dismiss["dismissed"], true);

        // 3. dispatch_list_jobs & dispatch_list_targets
        fs::write(
            dir.join("dispatch_jobs.json"),
            r#"[{"id":"disp-1","status":"queued"}]"#,
        )
        .unwrap();
        let disp_jobs = router
            .dispatch("dispatch_list_jobs", json!({}), events.clone())
            .await
            .result
            .unwrap();
        assert_eq!(disp_jobs.as_array().unwrap().len(), 1);
        let disp_targets = router
            .dispatch("dispatch_list_targets", json!({}), events.clone())
            .await
            .result
            .unwrap();
        assert!(disp_targets.is_array());

        // 4. flint_spark_* parity commands
        let spark_dir = dir.join("sparks").join("demo");
        fs::create_dir_all(&spark_dir).unwrap();
        fs::write(spark_dir.join("spark.json"), r#"{"id":"demo","title":"Demo Spark"}"#).unwrap();

        let sparks = router
            .dispatch("flint_spark_list", json!({}), events.clone())
            .await
            .result
            .unwrap();
        assert_eq!(sparks.as_array().unwrap().len(), 1);
        assert_eq!(sparks[0]["id"], "demo");

        let spark_worker = router
            .dispatch(
                "flint_spark_worker",
                json!({ "request": { "op": "listRunning" } }),
                events.clone(),
            )
            .await
            .result
            .unwrap();
        assert!(spark_worker.is_array());

        {
            let _surface_guard =
                crate::spark_runtime_bridge::spark_surface_bridge::global_test_lock()
                    .lock()
                    .await;
            assert!(
                router
                    .dispatch("flint_spark_surface_mark_ready", json!({}), events.clone())
                    .await
                    .error
                    .is_none()
            );
            assert!(
                router
                    .dispatch("flint_spark_surface_report_result", json!({}), events.clone())
                    .await
                    .error
                    .is_none()
            );
        }

        // 5. memory_workbench_consolidate + consolidation_diff
        assert!(
            router
                .dispatch(
                    "memory_workbench_remember",
                    json!({
                        "request": {
                            "text": "Consolidation check fact.",
                            "title": "Fact A",
                            "scope": "global",
                            "durability": "episodic"
                        }
                    }),
                    events.clone(),
                )
                .await
                .error
                .is_none()
        );
        let consolidated = router
            .dispatch(
                "memory_workbench_consolidate",
                json!({ "request": { "scope": "global" } }),
                events.clone(),
            )
            .await;
        assert!(consolidated.error.is_none(), "consolidate failed: {:?}", consolidated.error);
        let diff = router
            .dispatch(
                "memory_workbench_consolidation_diff",
                json!({ "request": {} }),
                events,
            )
            .await;
        assert!(diff.error.is_none(), "consolidation_diff failed: {:?}", diff.error);

        let _ = fs::remove_dir_all(&dir);
    }

    fn run_git_sync(dir: &Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .expect("invoke git");
        assert!(
            out.status.success(),
            "git {:?} failed: stdout={}, stderr={}",
            args,
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    #[tokio::test]
    async fn daemon_git_merge_executor_clean_merge_conflict_abort_and_discard() {
        let dir = fresh_temp_dir("git-merge-exec");
        let repo = dir.join("repo");
        fs::create_dir_all(&repo).unwrap();

        run_git_sync(&repo, &["init", "-q"]);
        run_git_sync(&repo, &["config", "user.email", "flint-test@example.com"]);
        run_git_sync(&repo, &["config", "user.name", "Flint Test"]);
        run_git_sync(&repo, &["checkout", "-B", "main"]);
        fs::write(repo.join("shared.txt"), "base\n").unwrap();
        run_git_sync(&repo, &["add", "."]);
        run_git_sync(&repo, &["commit", "-m", "init"]);

        let executor = DaemonGitMergeExecutor {
            base_dir: Some(dir.clone()),
        };
        let repo_str = repo.to_string_lossy().into_owned();

        // 1. Main checkout must never be accepted as an isolated worker worktree
        let main_req = MergeRequest {
            approval_id: "apr-main".into(),
            mission_id: "msn-1".into(),
            worker_id: "wrk-main".into(),
            lead_assistant_id: "coder".into(),
            item_id: None,
            worktree_id: Some("wt-main".into()),
            worktree_path: Some(repo_str.clone()),
            branch: Some("main".into()),
            claim_key: Some("worker:wrk-main".into()),
            project_workspace_path: Some(repo_str.clone()),
            review: None,
        };
        assert!(
            executor.capture_review(&main_req).await.is_err(),
            "main checkout must be rejected as worker worktree"
        );

        // 2. Clean merge flow
        let wt_clean = dir.join("wt-clean");
        let wt_clean_str = wt_clean.to_string_lossy().into_owned();
        run_git_sync(&repo, &["worktree", "add", "-b", "feat/clean", &wt_clean_str]);
        fs::write(wt_clean.join("clean.txt"), "from clean worker\n").unwrap();
        run_git_sync(&wt_clean, &["add", "."]);
        run_git_sync(&wt_clean, &["commit", "-m", "clean worker change"]);

        let mut clean_req = MergeRequest {
            approval_id: "apr-clean".into(),
            mission_id: "msn-1".into(),
            worker_id: "wrk-clean".into(),
            lead_assistant_id: "coder".into(),
            item_id: Some("item-1".into()),
            worktree_id: Some("wt-clean".into()),
            worktree_path: Some(wt_clean_str.clone()),
            branch: Some("feat/clean".into()),
            claim_key: Some("item:item-1".into()),
            project_workspace_path: Some(repo_str.clone()),
            review: None,
        };
        let clean_review = executor
            .capture_review(&clean_req)
            .await
            .expect("capture clean review");
        assert_eq!(clean_review.target_ref, "refs/heads/main");
        clean_req.review = Some(clean_review);

        let clean_outcome = executor.execute_merge(&clean_req).await;
        match clean_outcome {
            MergeOutcome::Merged { git_result, .. } => assert!(git_result.is_some()),
            other => panic!("expected Merged outcome, got {other:?}"),
        }
        assert_eq!(
            fs::read_to_string(repo.join("clean.txt")).unwrap(),
            "from clean worker\n"
        );
        executor
            .release_merged_claim(&clean_req)
            .await
            .expect("release merged claim");

        // 3. Conflict detection + clean abort + discard_worktree
        let wt_conflict = dir.join("wt-conflict");
        let wt_conflict_str = wt_conflict.to_string_lossy().into_owned();
        run_git_sync(
            &repo,
            &["worktree", "add", "-b", "feat/conflict", &wt_conflict_str],
        );
        fs::write(wt_conflict.join("shared.txt"), "worker-change\n").unwrap();
        run_git_sync(&wt_conflict, &["add", "."]);
        run_git_sync(&wt_conflict, &["commit", "-m", "worker conflict edit"]);

        fs::write(repo.join("shared.txt"), "main-change\n").unwrap();
        run_git_sync(&repo, &["add", "."]);
        run_git_sync(&repo, &["commit", "-m", "main conflict edit"]);

        let mut conflict_req = MergeRequest {
            approval_id: "apr-conflict".into(),
            mission_id: "msn-2".into(),
            worker_id: "wrk-conflict".into(),
            lead_assistant_id: "coder".into(),
            item_id: Some("item-2".into()),
            worktree_id: Some("wt-conflict".into()),
            worktree_path: Some(wt_conflict_str.clone()),
            branch: Some("feat/conflict".into()),
            claim_key: Some("item:item-2".into()),
            project_workspace_path: Some(repo_str.clone()),
            review: None,
        };
        let conflict_review = executor
            .capture_review(&conflict_req)
            .await
            .expect("capture conflict review");
        conflict_req.review = Some(conflict_review);

        match executor.execute_merge(&conflict_req).await {
            MergeOutcome::Conflict {
                conflicting_files, ..
            } => {
                assert!(conflicting_files.iter().any(|f| f == "shared.txt"));
            }
            other => panic!("expected Conflict outcome, got {other:?}"),
        }
        // Target checkout must have been cleanly aborted (no MERGE_HEAD, clean working tree)
        assert!(run_git_sync(&repo, &["status", "--porcelain"]).trim().is_empty());
        assert!(!repo.join(".git").join("MERGE_HEAD").exists());

        // 4. Discard worktree removes checkout directory and deletes branch
        executor
            .discard_worktree(&conflict_req)
            .await
            .expect("discard worktree");
        assert!(!wt_conflict.exists(), "worktree dir should be removed");
        assert!(
            run_git_sync(&repo, &["branch", "--list", "feat/conflict"])
                .trim()
                .is_empty(),
            "branch feat/conflict should be deleted"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn cron_schedule_next_run_at_ms_and_background_scheduler_tick() {
        // 1. Validate cron expression parsing (5-field, 6-field, and timezone)
        assert!(validate_cron_schedule(&CronSchedule::Cron {
            expr: "0 8 * * *".to_string(),
            tz: Some("Asia/Shanghai".to_string()),
        })
        .is_ok());
        assert!(validate_cron_schedule(&CronSchedule::Cron {
            expr: "30 */5 * * * *".to_string(),
            tz: None,
        })
        .is_ok());
        assert!(validate_cron_schedule(&CronSchedule::Cron {
            expr: "not a cron".to_string(),
            tz: None,
        })
        .is_err());

        let after_ms = Utc
            .with_ymd_and_hms(2026, 3, 17, 0, 30, 0)
            .single()
            .unwrap()
            .timestamp_millis();
        let next_shanghai = compute_next_run_at_ms(
            &CronSchedule::Cron {
                expr: "0 8 * * *".to_string(),
                tz: Some("Asia/Shanghai".to_string()),
            },
            after_ms,
        )
        .expect("next shanghai run");
        let expected_shanghai = Utc
            .with_ymd_and_hms(2026, 3, 18, 0, 0, 0)
            .single()
            .unwrap()
            .timestamp_millis();
        assert_eq!(next_shanghai, expected_shanghai);

        // 2. End-to-end scheduler tick for due CronJob + one-shot At job + Schedule Automation
        let (dir, store, router, events) = setup_router("cron-scheduler");
        let mut rx = events.subscribe();

        let item_resp = router
            .dispatch(
                "flint_item_create",
                json!({
                    "request": {
                        "title": "Scheduled Automation Target",
                        "doneMeans": "Wake comment recorded"
                    }
                }),
                events.clone(),
            )
            .await;
        let item_id = item_resp.result.as_ref().unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();

        // Create recurring cron job (5-field cron expression)
        let cron_resp = router
            .dispatch(
                "create_cron_job",
                json!({
                    "request": {
                        "name": "5-field Cron",
                        "schedule": { "kind": "cron", "expr": "*/5 * * * *", "tz": "UTC" },
                        "payload": { "text": "Run periodic check" },
                        "enabled": true,
                        "target": {
                            "kind": "session",
                            "sessionId": "sess-periodic",
                            "workspace": { "workspaceId": "ws-1", "workspacePath": "/repo/app" }
                        }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(cron_resp.error.is_none(), "create cron failed: {:?}", cron_resp.error);
        let recurring_id = cron_resp.result.as_ref().unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(
            cron_resp.result.as_ref().unwrap()["state"]["nextRunAtMs"]
                .as_i64()
                .is_some(),
            "5-field cron must compute nextRunAtMs"
        );

        // Create one-shot `at` cron job
        let future_at = (Utc::now() + chrono::Duration::hours(1))
            .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        let oneshot_resp = router
            .dispatch(
                "create_cron_job",
                json!({
                    "request": {
                        "name": "One-shot Job",
                        "schedule": { "kind": "at", "at": future_at },
                        "payload": { "text": "Run once" },
                        "enabled": true,
                        "target": {
                            "kind": "session",
                            "sessionId": "sess-oneshot",
                            "workspace": { "workspaceId": "ws-1", "workspacePath": "/repo/app" }
                        }
                    }
                }),
                events.clone(),
            )
            .await;
        let oneshot_id = oneshot_resp.result.as_ref().unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();

        // Create Schedule Automation bound to item
        let auto_resp = router
            .dispatch(
                "flint_automations_create",
                json!({
                    "request": {
                        "name": "Scheduled Digest",
                        "prompt": "Check pending items",
                        "itemId": item_id,
                        "target": {
                            "kind": "workspace",
                            "workspace": { "workspaceId": "ws-1", "workspacePath": "/repo/app" },
                            "launch": { "agentType": "Standard" }
                        },
                        "trigger": {
                            "kind": "schedule",
                            "schedule": { "kind": "every", "everyMs": 60000 }
                        }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(auto_resp.error.is_none(), "create auto failed: {:?}", auto_resp.error);
        let auto_id = auto_resp.result.as_ref().unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();

        // Force all three due in the past so the background scheduler fires them immediately
        let past_ms = now_ms() - 5_000;
        {
            let mut guard = store.cron_state.lock().await;
            for job in &mut guard.jobs {
                job.state.next_run_at_ms = Some(past_ms);
            }
        }
        {
            let mut guard = store.automations_state.lock().await;
            for auto in &mut guard.automations {
                auto.next_run_at_ms = Some(past_ms);
            }
        }
        while rx.try_recv().is_ok() {}

        // Trigger background scheduler via notify_cron_host_ready (idempotent start)
        let ready = router
            .dispatch("notify_cron_host_ready", json!({}), events.clone())
            .await;
        assert!(ready.error.is_none());

        let mut seen_events = HashSet::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while tokio::time::Instant::now() < deadline {
            if seen_events.contains("cron://job-executed")
                && seen_events.contains("cron://job-updated")
                && seen_events.contains(CRON_JOBS_CHANGED_EVENT)
                && seen_events.contains(ITEM_UPDATED)
                && seen_events.contains(AUTOMATIONS_CHANGED_EVENT)
            {
                break;
            }
            if let Ok(Ok(evt)) =
                tokio::time::timeout(Duration::from_millis(250), rx.recv()).await
            {
                seen_events.insert(evt.event);
            }
        }
        store.shutdown_background_scheduler();

        assert!(seen_events.contains("cron://job-executed"));
        assert!(seen_events.contains("cron://job-updated"));
        assert!(seen_events.contains(CRON_JOBS_CHANGED_EVENT));
        assert!(seen_events.contains(ITEM_UPDATED));
        assert!(seen_events.contains(AUTOMATIONS_CHANGED_EVENT));

        let jobs = store.cron_list_jobs(ListCronJobsRequest::default()).await;
        let recurring = jobs.iter().find(|j| j.id == recurring_id).unwrap();
        assert_eq!(
            recurring.state.last_run_status,
            Some(CronJobRunStatus::Error),
            "unattached runtime must record Error instead of fake Ok"
        );
        assert!(recurring.state.last_error.is_some());
        assert!(recurring.state.next_run_at_ms.is_some_and(|t| t > past_ms));

        let oneshot = jobs.iter().find(|j| j.id == oneshot_id).unwrap();
        assert!(!oneshot.enabled, "one-shot At job must disable after running");
        assert_eq!(oneshot.state.next_run_at_ms, None);

        let runs = store.automations_runs(&auto_id, Some(10)).await.unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].status, AutomationRunStatus::Succeeded);
        assert_eq!(runs[0].trigger_kind, "schedule");

        let item_after = router
            .dispatch(
                "flint_item_get",
                json!({ "request": { "itemId": item_id } }),
                events,
            )
            .await
            .result
            .unwrap();
        assert!(item_after["lastEventId"].as_str().is_some());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn wake_resume_and_settlement_publish_final_round_report() {
        let user_root = fresh_temp_dir("wake-resume-final-report");
        let roots = FlintStorageRoots::from_user_root(user_root.clone());
        let store = Arc::new(FlintNativeStore::with_roots(roots));
        let ctx = store.runtime_ctx();
        let coord = store.coordinator();
        let sa_store = store.super_agent_store().clone();

        let repo = user_root.join("delegation-repo");
        fs::create_dir_all(&repo).expect("create delegation workspace");
        let result = coord
            .dispatch_mission(DispatchMissionRequest {
                caller_tier: Some(AgentTier::Chief),
                lead_assistant_id: "lead".to_string(),
                title: "wake state machine".to_string(),
                workspace_path: Some(repo.to_string_lossy().into_owned()),
                ..Default::default()
            })
            .expect("dispatch mission");
        let delegation = result.delegation.expect("chief dispatch creates a delegation");
        assert!(
            sa_store
                .bind_delegation(
                    &delegation.delegation_id,
                    DelegationBinding {
                        target_workspace_id: "ws-test",
                        project_workspace_id: None,
                        session_id: "wake-session",
                        turn_id: "dlg_turn_1",
                        engine: "standard",
                        reused_session: false,
                    },
                )
                .expect("bind delegation"),
            "a freshly dispatched delegation must be bindable"
        );
        assert!(sa_store
            .transition_delegation(&delegation.delegation_id, DelegationStatus::Running, None)
            .expect("transition to running"));

        // Turn 1 closes while a wake job is still pending: the delegation parks
        // in `waiting` with the first-turn report plus the waiting suffix.
        assert!(sa_store
            .defer_delegation_to_waiting(
                &delegation.delegation_id,
                &flint_super_agent::deferred_waiting_report(
                    Some("First-round report"),
                    &["job_x".to_string()],
                ),
            )
            .expect("defer to waiting"));

        // The monitor dispatches the wake turn: resume restores `running` and
        // increments the wake round counter instead of leaving state frozen.
        resume_delegations_for_wake(&ctx, "wake-session", "job_x");
        let resumed = sa_store
            .get_delegation(&delegation.delegation_id)
            .expect("read delegation")
            .expect("delegation exists");
        assert_eq!(resumed.status, DelegationStatus::Running);
        assert_eq!(
            resumed.progress.as_ref().map(|progress| progress.wake_count),
            Some(1),
            "the first wake round increments wake_count"
        );

        // Live wake-round progress, as flushed by the monitor while the turn
        // streams: round/phase/tool refresh in realtime.
        record_wake_turn_progress(
            &ctx,
            "wake-session",
            &crate::mcp_orchestration::WakeTurnObservation {
                max_model_round_index: Some(2),
                phase: Some(DelegationPhase::Tool),
                last_tool_name: Some("job_status".to_string()),
                ..Default::default()
            },
        );
        let live = sa_store
            .get_delegation(&delegation.delegation_id)
            .expect("read delegation")
            .expect("delegation exists");
        let live_progress = live.progress.clone().unwrap_or_default();
        assert_eq!(live_progress.round_index, Some(2));
        assert_eq!(live_progress.phase, Some(DelegationPhase::Tool));
        assert_eq!(live_progress.last_tool_name.as_deref(), Some("job_status"));
        assert_eq!(live_progress.wake_count, 1, "progress flush preserves the round count");

        // The wake turn closes with the real final report and no pending wake
        // jobs: the delegation settles `completed` carrying the last round's
        // report — never the first-round waiting text — which is exactly what
        // `chief_delivery` reads from the store.
        settle_deferred_delegations_for_session(
            &ctx,
            "wake-session",
            Some(&crate::mcp_orchestration::WakeTurnObservation {
                max_model_round_index: Some(2),
                phase: Some(DelegationPhase::Responding),
                final_report: Some("Second-round final report".to_string()),
                turn_succeeded: true,
                wake_dispatched: true,
                ..Default::default()
            }),
        );
        let settled = sa_store
            .get_delegation(&delegation.delegation_id)
            .expect("read delegation")
            .expect("delegation exists");
        assert_eq!(settled.status, DelegationStatus::Completed);
        assert_eq!(
            settled.last_report.as_deref(),
            Some("Second-round final report"),
            "the final report must be the last round's real output"
        );
        assert_eq!(
            settled.progress.as_ref().map(|progress| progress.wake_count),
            Some(1)
        );

        let _ = fs::remove_dir_all(&user_root);
    }

    #[tokio::test]
    async fn with_roots_aligns_with_tauri_data_and_product_home_paths() {
        let user_root = fresh_temp_dir("with-roots");
        let roots = FlintStorageRoots::from_user_root(user_root.clone());
        let expected_data_dir = user_root.join("data");
        let expected_product_home = user_root.join("flint-home");

        let store = Arc::new(FlintNativeStore::with_roots(roots));
        assert_eq!(store.base_dir(), user_root.as_path());
        assert_eq!(store.bg_jobs_dir(), expected_data_dir.join("bg_jobs").as_path());
        assert_eq!(store.sparks_dir(), expected_data_dir.join("sparks").as_path());

        let mut router = DaemonRouter::new();
        register_flint_native_commands(&mut router, Arc::clone(&store));
        let events = DaemonEventBus::new(64);

        // 1. Durable items -> data/flint_items.db
        let item_resp = router
            .dispatch(
                "flint_item_create",
                json!({
                    "request": {
                        "title": "Verify Tauri storage roots",
                        "doneMeans": "Stored in data/flint_items.db"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(item_resp.error.is_none(), "item create failed: {:?}", item_resp.error);
        let item_id = item_resp.result.as_ref().unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(
            expected_data_dir.join("flint_items.db").is_file(),
            "expected SQLite DB at data/flint_items.db"
        );
        assert!(!user_root.join("flint_items.db").exists());
        let item_get = router
            .dispatch(
                "flint_item_get",
                json!({ "request": { "itemId": item_id } }),
                events.clone(),
            )
            .await;
        assert!(item_get.error.is_none());
        assert_eq!(
            item_get.result.as_ref().unwrap()["title"],
            "Verify Tauri storage roots"
        );

        // 2. Super-Agent ledger -> data/flint_super_agent.db
        let overview = router
            .dispatch(
                "flint_super_agent_overview",
                json!({ "request": {} }),
                events.clone(),
            )
            .await;
        assert!(overview.error.is_none(), "super-agent overview failed: {:?}", overview.error);
        assert!(
            expected_data_dir.join("flint_super_agent.db").is_file(),
            "expected SQLite DB at data/flint_super_agent.db"
        );
        assert!(!user_root.join("flint_super_agent.db").exists());

        // 3. Cron jobs -> data/cron/jobs.json
        let cron_resp = router
            .dispatch(
                "create_cron_job",
                json!({
                    "request": {
                        "name": "Roots Cron",
                        "schedule": { "kind": "every", "everyMs": 60000 },
                        "payload": { "text": "ping" },
                        "enabled": true,
                        "target": {
                            "kind": "session",
                            "sessionId": "sess-roots",
                            "workspace": { "workspaceId": "ws-roots", "workspacePath": "/repo/roots" }
                        }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(cron_resp.error.is_none(), "cron create failed: {:?}", cron_resp.error);
        let cron_file = expected_data_dir.join("cron").join("jobs.json");
        assert!(cron_file.is_file(), "expected cron file at data/cron/jobs.json");
        assert!(fs::read_to_string(&cron_file).unwrap().contains("Roots Cron"));
        assert!(!user_root.join("cron_jobs.json").exists());

        // 4. Automations -> data/automations.json
        let auto_resp = router
            .dispatch(
                "flint_automations_create",
                json!({
                    "request": {
                        "name": "Roots Automation",
                        "prompt": "Check roots",
                        "target": {
                            "kind": "workspace",
                            "workspace": { "workspaceId": "ws-roots", "workspacePath": "/repo/roots" },
                            "launch": { "agentType": "Standard" }
                        },
                        "trigger": {
                            "kind": "schedule",
                            "schedule": { "kind": "every", "everyMs": 60000 }
                        }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(auto_resp.error.is_none(), "automation create failed: {:?}", auto_resp.error);
        assert!(
            expected_data_dir.join("automations.json").is_file(),
            "expected automations file at data/automations.json"
        );
        assert!(!user_root.join("automations.json").exists());

        // 5. Background jobs -> data/bg_jobs
        let bg_dir = expected_data_dir.join("bg_jobs");
        fs::create_dir_all(&bg_dir).unwrap();
        fs::write(
            bg_dir.join("bg-roots-1.json"),
            r#"{"jobId":"bg-roots-1","sessionId":"sess-roots","status":"running","dismissed":false}"#,
        )
        .unwrap();
        let bg_list = router
            .dispatch(
                "flint_bg_job_list",
                json!({ "request": { "sessionId": "sess-roots" } }),
                events.clone(),
            )
            .await;
        assert!(bg_list.error.is_none());
        assert_eq!(bg_list.result.as_ref().unwrap().as_array().unwrap().len(), 1);
        let bg_read = router
            .dispatch(
                "flint_bg_job_read",
                json!({ "request": { "jobId": "bg-roots-1" } }),
                events.clone(),
            )
            .await;
        assert_eq!(bg_read.result.as_ref().unwrap()["status"], "running");
        let bg_cancel = router
            .dispatch(
                "flint_bg_job_cancel",
                json!({ "request": { "jobId": "bg-roots-1" } }),
                events.clone(),
            )
            .await;
        assert_eq!(bg_cancel.result.as_ref().unwrap()["status"], "cancelled");
        assert!(
            fs::read_to_string(bg_dir.join("bg-roots-1.json"))
                .unwrap()
                .contains("\"cancelled\"")
        );

        // 6. Sparks -> data/sparks
        let spark_dir = expected_data_dir.join("sparks").join("roots-spark");
        fs::create_dir_all(&spark_dir).unwrap();
        fs::write(
            spark_dir.join("spark.json"),
            r#"{"id":"roots-spark","title":"Roots Spark"}"#,
        )
        .unwrap();
        let sparks = router
            .dispatch("flint_spark_list", json!({}), events.clone())
            .await;
        assert!(sparks.error.is_none());
        let spark_arr = sparks.result.as_ref().unwrap().as_array().unwrap();
        assert_eq!(spark_arr.len(), 1);
        assert_eq!(spark_arr[0]["id"], "roots-spark");

        // 7. Memory 2.0 global store -> flint-home/memory/MEMORY.md
        let remembered = router
            .dispatch(
                "memory_workbench_remember",
                json!({
                    "request": {
                        "text": "Daemon shares Tauri product home memory.",
                        "title": "Shared Memory Home",
                        "scope": "global",
                        "durability": "evergreen"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(remembered.error.is_none(), "memory remember failed: {:?}", remembered.error);
        let memory_index = expected_product_home.join("memory").join("MEMORY.md");
        assert!(
            memory_index.is_file(),
            "expected global MEMORY.md at flint-home/memory/MEMORY.md"
        );
        assert!(fs::read_to_string(&memory_index)
            .unwrap()
            .contains("Shared Memory Home"));
        assert!(!user_root.join("memory").join("MEMORY.md").exists());

        // 8. Memory 2.0 encrypted credentials -> data/memory
        let cred_resp = router
            .dispatch(
                "memory_cloud_embedding_set_config",
                json!({
                    "request": {
                        "config": {
                            "enabled": true,
                            "endpoint": "https://api.example.com/v1",
                            "model": "text-embedding-3-small",
                            "apiKey": "sk-roots-secret-9876"
                        }
                    }
                }),
                events,
            )
            .await;
        assert!(cred_resp.error.is_none(), "embedding config failed: {:?}", cred_resp.error);
        let cred_dir = expected_data_dir.join("memory");
        assert!(
            cred_dir.join("memory-credentials.json").is_file(),
            "expected credential vault at data/memory/memory-credentials.json"
        );
        assert!(!user_root.join("memory-credentials").exists());

        let _ = fs::remove_dir_all(&user_root);
    }

    #[tokio::test]
    async fn wait_for_kernel_turn_falls_back_to_final_text_on_completion() {
        let base = std::env::temp_dir().join(format!("flint-native-finaltext-{}", Uuid::new_v4()));
        fs::create_dir_all(&base).unwrap();
        let cfg = Arc::new(crate::config::ConfigStore::new(
            base.join("config").join("app.json"),
        ));
        let ws = Arc::new(crate::workspace::WorkspaceStore::new(
            base.join("workspaces.json"),
        ));
        let sessions = Arc::new(crate::sessions::SessionStore::new(base.join("sessions")));
        let kernel = Arc::new(crate::kernel::DaemonKernelManager::new(
            base.join("kernel-sessions"),
            cfg,
            ws,
            sessions,
        ));
        let events = DaemonEventBus::new(16);
        let mut rx = events.subscribe();

        events.emit(
            "agentic://dialog-turn-started",
            json!({ "sessionId": "sess-finaltext", "turnId": "dlg_turn_1" }),
        );
        events.emit(
            "agentic://dialog-turn-completed",
            json!({
                "sessionId": "sess-finaltext",
                "turnId": "dlg_turn_1",
                "finalText": "Delegated final summary"
            }),
        );

        let res = wait_for_kernel_turn(&kernel, "sess-finaltext", &mut rx).await;
        assert_eq!(res.unwrap(), "Delegated final summary");
        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn native_l0_turn_ignores_events_for_other_sessions_or_turns() {
        let (dir, _store, _router, events, _ws, _sessions, kernel) =
            setup_router_with_runtime("l0-owned-turn").await;
        let mut rx = events.subscribe();
        for payload in [
            json!({"sessionId": "other", "turnId": "current", "text": "foreign"}),
            json!({"sessionId": "worker", "turnId": "old", "text": "stale"}),
            json!({"sessionId": "worker", "text": "unbound"}),
            json!({"sessionId": "worker", "turnId": "current", "text": "owned"}),
        ] {
            events.emit("agentic://text-chunk", payload);
        }
        events.emit(
            "agentic://dialog-turn-cancelled",
            json!({"sessionId": "worker", "turnId": "old"}),
        );
        events.emit(
            "agentic://dialog-turn-completed",
            json!({"sessionId": "worker", "turnId": "current"}),
        );

        let result =
            wait_for_kernel_turn_with_sink(&kernel, "worker", Some("current"), &mut rx, None, None)
                .await;
        assert_eq!(result.unwrap(), "owned");
        let _ = fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn native_l0_activity_persists_during_the_turn_but_not_for_a_silent_worker() {
        let (dir, store, router, events, _ws, _sessions, kernel) =
            setup_router_with_runtime("l0-activity").await;
        // Claim normally, but drive the kernel event bus offline instead of
        // launching a model. Both wait loops below are the production ones.
        let coord = store
            .coordinator()
            .with_worker_launch_hook(Arc::new(|_, _| {}));
        let start = |title: &str| {
            let w = coord
                .dispatch_mission(DispatchMissionRequest {
                    lead_assistant_id: "lead".into(),
                    title: title.into(),
                    template_ids: vec!["researcher".into()],
                    ..Default::default()
                })
                .unwrap()
                .workers
                .remove(0);
            assert!(coord.begin_worker(&w.id).unwrap());
            w
        };
        let active = start("active");
        let quiet = start("quiet");
        let ledger = coord.store();
        let db = rusqlite::Connection::open(ledger.path()).unwrap();
        let old = "2000-01-01T00:00:00.000Z";
        let age = |w: &WorkerRunRecord| {
            db.execute(
                "UPDATE worker_runs SET started_at = ?1, updated_at = ?1 WHERE id = ?2",
                [old, w.id.as_str()],
            )
            .unwrap();
        };
        age(&active);
        // Seed a real warning. Its recovery event acknowledges the committed
        // heartbeat while the turn is still running (no sleeps or final flush).
        let initial = coord.run_chief_patrol().unwrap();
        assert_eq!(initial.len(), 1);
        assert_eq!(initial[0].dedup_key, format!("stalled:{}", active.id));
        age(&quiet);

        let mut live = TurnActivity::new(
            &coord,
            &events,
            ActivityRun::Worker(&active),
            "active",
            "current",
            false,
        );
        let mut idle = TurnActivity::new(
            &coord,
            &events,
            ActivityRun::Worker(&quiet),
            "quiet",
            "current",
            false,
        );
        let (mut a, mut q, mut updates) =
            (events.subscribe(), events.subscribe(), events.subscribe());
        for (name, payload) in [
            (
                "agentic://dialog-turn-started",
                json!({"sessionId":"quiet", "turnId":"current"}),
            ),
            (
                "agentic://text-chunk",
                json!({"sessionId":"quiet", "turnId":"old", "text":"stale"}),
            ),
            (
                "agentic://text-chunk",
                json!({"sessionId":"quiet", "turnId":"current", "text":""}),
            ),
            (
                "agentic://tool-event",
                json!({"sessionId":"quiet", "turnId":"current", "toolEvent":{}}),
            ),
            (
                "agentic://token-usage-updated",
                json!({"sessionId":"quiet", "turnId":"current", "inputTokens":0, "tokenDetails":{"estimatedContextTokens":50}}),
            ),
            (
                "agentic://model-round-started",
                json!({"sessionId":"active", "turnId":"current", "roundIndex":42}),
            ),
            (
                "agentic://tool-event",
                json!({"sessionId":"active", "turnId":"current", "toolEvent":{"event_type":"Started", "tool_name":"Read"}}),
            ),
            (
                "agentic://text-chunk",
                json!({"sessionId":"active", "turnId":"current", "text":"owned"}),
            ),
        ] {
            events.emit(name, payload);
        }
        let patrol = async {
            loop {
                let evt = updates.recv().await.unwrap();
                if evt.event == SUPER_AGENT_UPDATED_EVENT && evt.payload["workerId"] == active.id {
                    break;
                }
            }
            let row = ledger.get_worker(&active.id).unwrap().unwrap();
            assert_eq!(row.status, WorkerRunStatus::Running);
            assert_ne!(row.updated_at, old);
            let alerts = coord.run_chief_patrol().unwrap();
            assert_eq!(alerts.len(), 1);
            assert_eq!(alerts[0].kind, ProactiveAlertKind::StalledWorker);
            assert_eq!(alerts[0].dedup_key, format!("stalled:{}", quiet.id));
            for sid in ["active", "quiet"] {
                events.emit(
                    "agentic://dialog-turn-completed",
                    json!({"sessionId":sid,"turnId":"current"}),
                );
            }
        };
        let (active_result, quiet_result, ()) =
            tokio::time::timeout(Duration::from_secs(5), async {
                tokio::join!(
                    live.wait_for_kernel(&kernel, &mut a, None),
                    idle.wait_for_kernel(&kernel, &mut q, None),
                    patrol,
                )
            })
            .await
            .expect("expected an in-turn heartbeat");
        assert_eq!(active_result.unwrap(), "owned");
        assert_eq!(quiet_result.unwrap(), "");
        idle.flush().await;
        assert_eq!(
            ledger.get_worker(&quiet.id).unwrap().unwrap().updated_at,
            old
        );
        drop((db, coord, router, store));
        fs::remove_dir_all(dir).unwrap();
    }

    async fn setup_router_with_runtime(
        label: &str,
    ) -> (
        PathBuf,
        Arc<FlintNativeStore>,
        DaemonRouter,
        DaemonEventBus,
        Arc<crate::workspace::WorkspaceStore>,
        Arc<crate::sessions::SessionStore>,
        Arc<crate::kernel::DaemonKernelManager>,
    ) {
        let base = fresh_temp_dir(label);
        let roots = FlintStorageRoots::from_user_root(base.clone());
        let cfg = Arc::new(crate::config::ConfigStore::new(
            base.join("config").join("app.json"),
        ));
        let ws = Arc::new(crate::workspace::WorkspaceStore::with_roots(roots.clone()));
        let sessions = Arc::new(crate::sessions::SessionStore::with_roots(
            roots.clone(),
            Some(Arc::clone(&ws)),
        ));
        let acp_bridge = Arc::new(crate::acp_bridge::DaemonAcpBridge::with_roots(roots.clone()));
        let kernel = Arc::new(crate::kernel::DaemonKernelManager::new(
            base.join("kernel-sessions"),
            cfg,
            Arc::clone(&ws),
            Arc::clone(&sessions),
        ));
        let store = Arc::new(FlintNativeStore::with_roots(roots));
        let events = DaemonEventBus::new(128);
        store.attach_runtime(
            Arc::clone(&kernel),
            Arc::clone(&ws),
            Arc::clone(&sessions),
            acp_bridge,
            events.clone(),
        );
        let mut router = DaemonRouter::new();
        register_flint_native_commands(&mut router, Arc::clone(&store));
        (base, store, router, events, ws, sessions, kernel)
    }

    #[tokio::test]
    async fn chief_delivery_returns_once_to_owner_for_both_engines_and_early_failure() {
        use crate::chief_delivery::{resolve_source, valid_target, ORIGIN};
        let (base, store, mut router, events, ws, sessions, _kernel) =
            setup_router_with_runtime("chief-delivery").await;
        let chief = ws.create_assistant_workspace(Some("Chief".into()), None, None).await.unwrap();
        ws.update_workspace_info(&json!({"workspaceId": chief.id, "tags": [DEFAULT_CHIEF_ID]}))
            .await.unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        router.register("flint_turn_enqueue_or_steer", move |params, _| {
            let tx = tx.clone();
            async move {
                tx.send(params).unwrap();
                Ok(json!({"id":"queued-turn", "status":"pending"}))
            }
        });
        let router = Arc::new(router);
        store.attach_delivery_router(&router);
        let rt = store.get_runtime().unwrap();
        let coord = store.coordinator().with_delegation_launch_hook(Arc::new(|_, _, _| {}));
        for (sid, engine, status) in [
            ("first", "standard", DelegationStatus::Completed),
            ("second", "acp:antigravity", DelegationStatus::Failed),
        ] {
            persist_new_session_record(&sessions, &events, sid, "Chief", engine, None, None, None,
                Some(&chief.id), Some(&chief.root_path), None, None, None, None).await.unwrap();
            let source = resolve_source(&sessions, sid, &chief.root_path).await.unwrap();
            assert_eq!(source.workspace_id, chief.id);
            assert!(resolve_source(&sessions, sid, base.to_str().unwrap()).await.is_none());
            assert!(!valid_target(&sessions, sid, "other").await);
            let d = coord.dispatch_mission(DispatchMissionRequest {
                caller_tier: Some(AgentTier::Chief), chief_delivery: Some(source),
                lead_assistant_id: "lead".into(), title: "delivery fixture".into(),
                ..Default::default()
            }).unwrap().delegation.unwrap();
            if status == DelegationStatus::Completed {
                coord.store().bind_delegation(&d.delegation_id, DelegationBinding {
                    target_workspace_id: "child", project_workspace_id: None,
                    session_id: "child-session", turn_id: "child-turn", engine, reused_session: false,
                }).unwrap();
            }
            let ctx = store.runtime_ctx();
            settle_delegation(&ctx, &rt, &coord, &d, status, "private outcome");
            settle_delegation(&ctx, &rt, &coord, &d, status, "duplicate");
            let req = tokio::time::timeout(std::time::Duration::from_secs(5), rx.recv()).await.unwrap().unwrap();
            assert_eq!(req["sessionId"], sid);
            assert_eq!(req["workspaceId"], chief.id);
            assert_eq!(req["mode"], "queue");
            assert_eq!(req["origin"], ORIGIN);
            assert!(req["content"].as_str().unwrap().contains("private outcome"));
            assert!(!req["composerDraft"].to_string().contains("private outcome"));
            let dir = sessions.resolve_storage_directory(Some(&chief.id), Some(&chief.root_path), Some(sid)).await.unwrap();
            fs::remove_dir_all(dir).unwrap();
            assert!(!valid_target(&sessions, sid, &chief.id).await);
        }
        assert!(rx.try_recv().is_err());
        drop((rt, router, coord, store));
        let _ = fs::remove_dir_all(base);
    }

    #[tokio::test]
    async fn super_agent_cancel_race_pre_registers_and_aborts_before_opening_kernel() {
        let (base, store, router, events, _ws, _sessions, kernel) =
            setup_router_with_runtime("sa-cancel-race").await;

        let dispatched = router
            .dispatch(
                "flint_super_agent_dispatch_mission",
                json!({
                    "request": {
                        "callerTier": "assistant",
                        "leadAssistantId": "coder-lead",
                        "title": "Cancel immediately before turn runs",
                        "summary": "Verify cancel race fix",
                        "kind": "solo",
                        "templateIds": ["researcher"]
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(dispatched.error.is_none(), "dispatch failed: {:?}", dispatched.error);
        let mission_id = dispatched.result.as_ref().unwrap()["mission"]["id"]
            .as_str()
            .unwrap()
            .to_string();
        let worker_id = dispatched.result.as_ref().unwrap()["workers"][0]["id"]
            .as_str()
            .unwrap()
            .to_string();
        let expected_sid = format!("flint-worker-{worker_id}");
        assert!(
            store.tracked_worker_sessions.contains_key(&worker_id),
            "spawn_daemon_worker must pre-register tracked_worker_sessions synchronously before spawn"
        );

        // Cancel synchronously before the spawned worker task executes its first poll
        // to deterministically exercise the cancel race abort path.
        let cancel_res = store
            .coordinator()
            .cancel_mission_detailed(&mission_id, Some("Immediate race cancel"))
            .expect("cancel mission");
        assert_eq!(cancel_res.cancelled_count, 1);
        store.tracked_worker_sessions.remove(&worker_id);

        // Yield so the spawned worker task runs and observes cancellation via begin_worker.
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert!(
            !store.tracked_worker_sessions.contains_key(&worker_id),
            "cancelled worker must stay removed from tracked_worker_sessions"
        );
        assert!(
            !kernel.has_session(&expected_sid),
            "cancelled worker must abort before opening a kernel session"
        );
        let worker_after = store
            .super_agent_store()
            .get_worker(&worker_id)
            .unwrap()
            .unwrap();
        assert_eq!(worker_after.status, WorkerRunStatus::Stopped);

        store.shutdown_background_scheduler();
        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn super_agent_dispatch_validates_lead_assistant_and_resolves_project_workspace_id() {
        let (base, store, router, events, ws, _sessions, _kernel) =
            setup_router_with_runtime("sa-validate-lead").await;

        let proj_dir = base.join("sample-proj");
        fs::create_dir_all(&proj_dir).unwrap();
        let opened_proj = ws
            .open_path(&proj_dir.to_string_lossy())
            .await
            .expect("open project workspace");
        let assistant_ws = ws
            .create_assistant_workspace(Some("Researcher"), Some("Deep codebase audits"), None)
            .await
            .expect("create assistant workspace");

        // 1. Nonexistent leadAssistantId under callerTier="chief" must fail with a clear error.
        let missing = router
            .dispatch(
                "flint_super_agent_dispatch_mission",
                json!({
                    "request": {
                        "callerTier": "chief",
                        "leadAssistantId": "ghost-assistant-does-not-exist",
                        "title": "Should fail"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(
            missing.error.is_some(),
            "chief dispatch to nonexistent leadAssistantId must error"
        );
        assert!(
            missing
                .error
                .as_ref()
                .unwrap()
                .message
                .contains("Unknown target assistant"),
            "unexpected error: {:?}",
            missing.error
        );

        // 2. Display name resolves to canonical assistant_id AND projectWorkspaceId resolves to workspacePath.
        let ok_resp = router
            .dispatch(
                "flint_super_agent_dispatch_mission",
                json!({
                    "request": {
                        "callerTier": "chief",
                        "leadAssistantId": "Researcher",
                        "projectWorkspaceId": opened_proj.id,
                        "title": "Audit project"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(ok_resp.error.is_none(), "valid chief dispatch failed: {:?}", ok_resp.error);
        let mission = &ok_resp.result.as_ref().unwrap()["mission"];
        assert_eq!(
            mission["leadAssistantId"].as_str(),
            assistant_ws.assistant_id.as_deref()
        );
        assert_eq!(
            mission["workspacePath"].as_str(),
            Some(opened_proj.root_path.as_str())
        );

        // Cancel cleanly before teardown.
        let mid = mission["id"].as_str().unwrap().to_string();
        let _ = router
            .dispatch(
                "flint_super_agent_cancel_mission",
                json!({ "request": { "missionId": mid } }),
                events.clone(),
            )
            .await;

        // 3. Supervisor profile sync populates overview.profiles from WorkspaceStore.
        let synced = store.sync_super_agent_workspace_profiles().await;
        assert!(synced >= 1, "expected at least one assistant workspace profile synced");
        let overview = router
            .dispatch("flint_super_agent_overview", json!({}), events)
            .await;
        assert!(overview.error.is_none());
        let profiles = overview.result.as_ref().unwrap()["profiles"]
            .as_array()
            .unwrap();
        assert!(
            profiles
                .iter()
                .any(|p| p["displayName"] == "Researcher"),
            "overview.profiles must include synced Researcher profile"
        );

        store.shutdown_background_scheduler();
        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn super_agent_cancel_mission_supports_clear_interrupted_without_touching_running() {
        let (dir, store, router, events) = setup_router("sa-clear-interrupted");

        // Mission 1: will be marked Interrupted.
        let m1 = router
            .dispatch(
                "flint_super_agent_dispatch_mission",
                json!({
                    "request": {
                        "callerTier": "assistant",
                        "leadAssistantId": "coder-lead",
                        "title": "Interrupted Mission",
                        "kind": "solo",
                        "templateIds": ["researcher"]
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(m1.error.is_none());
        let m1_id = m1.result.as_ref().unwrap()["mission"]["id"]
            .as_str()
            .unwrap()
            .to_string();
        let w1_id = m1.result.as_ref().unwrap()["workers"][0]["id"]
            .as_str()
            .unwrap()
            .to_string();
        store
            .coordinator()
            .settle_worker_exit(
                &w1_id,
                WorkerRunStatus::Interrupted,
                "Simulated daemon crash".to_string(),
            )
            .expect("mark worker interrupted");
        assert_eq!(
            store
                .super_agent_store()
                .get_mission(&m1_id)
                .unwrap()
                .unwrap()
                .status,
            MissionStatus::Interrupted
        );

        // Mission 2: unrelated running mission that must remain untouched.
        let m2 = router
            .dispatch(
                "flint_super_agent_dispatch_mission",
                json!({
                    "request": {
                        "callerTier": "assistant",
                        "leadAssistantId": "coder-lead",
                        "title": "Healthy Running Mission",
                        "kind": "solo",
                        "templateIds": ["researcher"]
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(m2.error.is_none());
        let m2_id = m2.result.as_ref().unwrap()["mission"]["id"]
            .as_str()
            .unwrap()
            .to_string();

        // Missing both missionId and clearInterrupted must error.
        let bad = router
            .dispatch(
                "flint_super_agent_cancel_mission",
                json!({ "request": {} }),
                events.clone(),
            )
            .await;
        assert!(bad.error.is_some());

        // clearInterrupted=true clears ONLY m1 and leaves m2 running.
        let cleared = router
            .dispatch(
                "flint_super_agent_cancel_mission",
                json!({ "request": { "clearInterrupted": true } }),
                events,
            )
            .await;
        assert!(cleared.error.is_none(), "clearInterrupted failed: {:?}", cleared.error);
        assert_eq!(cleared.result.as_ref().unwrap()["cancelledCount"], 1);
        assert_eq!(
            cleared.result.as_ref().unwrap()["cancelledMissionIds"],
            json!([m1_id])
        );
        assert_eq!(
            store
                .super_agent_store()
                .get_mission(&m1_id)
                .unwrap()
                .unwrap()
                .status,
            MissionStatus::Cancelled
        );
        assert_eq!(
            store
                .super_agent_store()
                .get_mission(&m2_id)
                .unwrap()
                .unwrap()
                .status,
            MissionStatus::Running
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn delegation_activity_coalesces_owned_events_and_never_pulses_for_idle_ticks() {
        let (dir, store, _, events) = setup_router("delegation-progress");
        let coord = store
            .coordinator()
            .with_delegation_launch_hook(Arc::new(|_, _, _| {}));
        let d = coord
            .dispatch_mission(DispatchMissionRequest {
                caller_tier: Some(AgentTier::Chief),
                lead_assistant_id: "lead".into(),
                title: "observe".into(),
                ..Default::default()
            })
            .unwrap()
            .delegation
            .unwrap();
        let ledger = coord.store();
        ledger
            .bind_delegation(
                &d.delegation_id,
                DelegationBinding {
                    target_workspace_id: "ws",
                    project_workspace_id: None,
                    session_id: "s",
                    turn_id: "t",
                    engine: "ACP",
                    reused_session: true,
                },
            )
            .unwrap();
        coord
            .transition_delegation(&d.delegation_id, DelegationStatus::Running, None)
            .unwrap();
        let mut sink =
            TurnActivity::new(&coord, &events, ActivityRun::Delegation(&d), "s", "t", true);
        // A short ACP turn can publish the whole burst and finish in one poll.
        sink.wait_for_acp(async {
            events.emit("agentic://model-round-started", json!({"sessionId":"s","turnId":"t","roundIndex":0}));
            events.emit("agentic://tool-event", json!({"sessionId":"s","turnId":"t","toolEvent":{
                "tool_name":"CallDeferredTool","effective_tool_name":"Read","params":{"not":"public"}
            }}));
            events.emit("agentic://model-round-started", json!({"sessionId":"s","turnId":"old","roundIndex":99}));
            events.emit("agentic://acp-context-usage-updated", json!({"sessionId":"s","turnId":"t","used":600}));
            events.emit("agentic://token-usage-updated", json!({"sessionId":"elsewhere","turnId":"t","inputTokens":42}));
        }).await;
        let mut updates = events.subscribe();
        sink.flush().await;
        let evt = updates.try_recv().unwrap();
        assert_eq!(evt.event, SUPER_AGENT_UPDATED_EVENT);
        assert_eq!(
            evt.payload["progress"],
            json!({
                "roundIndex":1,"contextTokens":600,"lastToolName":"Read","phase":"tool",
                "wakeCount":0
            })
        );
        sink.flush().await;
        assert!(updates.try_recv().is_err());
        // Same projection for kernel usage, with a missing cache count replacing
        // the previous sample rather than reusing its cache hit rate.
        sink.acp = false;
        for (input, cached) in [(800, Some(600)), (900, None)] {
            sink.observe(&crate::HostEventEnvelope {
                event: "agentic://token-usage-updated".into(),
                payload: json!({"sessionId":"s","turnId":"t","inputTokens":input,"cachedTokens":cached}),
            });
            assert_eq!(sink.progress.cached_tokens, cached);
        }
        sink.flush().await;
        assert_eq!(
            updates.try_recv().unwrap().payload["progress"]["inputTokens"],
            900
        );
        assert!(updates.try_recv().is_err());
        let _ = fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn delegation_queued_settings_command_returns_a_guarded_host_receipt() {
        let (dir, store, router, events) = setup_router("queued-execution");
        let coord = store
            .coordinator()
            .with_delegation_launch_hook(Arc::new(|_, _, _| {}));
        let dispatch = |title: &str, deps| {
            coord
                .dispatch_mission(DispatchMissionRequest {
                    caller_tier: Some(AgentTier::Chief),
                    lead_assistant_id: "lead".into(),
                    title: title.into(),
                    depends_on_mission_ids: deps,
                    ..Default::default()
                })
                .unwrap()
        };
        let upstream = dispatch("Prepare", vec![]);
        let queued = dispatch("Review", vec![upstream.mission.id])
            .delegation
            .unwrap();
        let overview = router
            .dispatch("flint_super_agent_overview", json!({}), events.clone())
            .await;
        assert_eq!(
            overview.result.unwrap()["supportsQueuedExecutionEdits"],
            true
        );
        let args = json!({"request": {
            "delegationId": queued.delegation_id, "expected": {}, "execution": {"fastMode": false}
        }});
        let mut rx = events.subscribe();
        let command = "flint_super_agent_update_queued_execution";
        let accepted = router.dispatch(command, args.clone(), events.clone()).await;
        assert_eq!(accepted.result.unwrap(), json!({"updated": true}));
        assert_eq!(rx.try_recv().unwrap().event, SUPER_AGENT_UPDATED_EVENT);
        let stale = router.dispatch(command, args, events).await;
        assert_eq!(stale.result.unwrap(), json!({"updated": false}));
        assert!(rx.try_recv().is_err());
        let _ = fs::remove_dir_all(dir);
    }

    // -----------------------------------------------------------------------
    // P1-1: a cancellation-notice turn that closes without a rerun fails
    // parked delegations instead of silently settling them as Completed.
    // -----------------------------------------------------------------------

    // The marker lives in a process-wide static; serialize the tests that
    // touch it (unique session ids keep cross-file concurrency safe too).
    static BG_CANCEL_MARKER_LOCK: std::sync::LazyLock<tokio::sync::Mutex<()>> =
        std::sync::LazyLock::new(|| tokio::sync::Mutex::new(()));

    /// Dispatches a mission and parks its delegation in `Waiting`, bound to
    /// `session_id` — the state a wake-job cancellation notice interrupts.
    fn park_waiting_delegation(
        store: &Arc<FlintNativeStore>,
        label: &str,
        session_id: &str,
    ) -> DelegationRecord {
        let coord = store
            .coordinator()
            .with_delegation_launch_hook(Arc::new(|_, _, _| {}));
        let delegation = coord
            .dispatch_mission(DispatchMissionRequest {
                caller_tier: Some(AgentTier::Chief),
                lead_assistant_id: "lead".into(),
                title: format!("wake-cancel-{label}"),
                ..Default::default()
            })
            .unwrap()
            .delegation
            .unwrap();
        coord
            .store()
            .bind_delegation(
                &delegation.delegation_id,
                DelegationBinding {
                    target_workspace_id: "ws",
                    project_workspace_id: None,
                    session_id,
                    turn_id: "t",
                    engine: "ACP",
                    reused_session: false,
                },
            )
            .unwrap();
        coord
            .transition_delegation(&delegation.delegation_id, DelegationStatus::Waiting, None)
            .unwrap();
        delegation
    }

    #[tokio::test]
    async fn unrecovered_cancel_notice_fails_parked_delegations_instead_of_settling() {
        let _guard = BG_CANCEL_MARKER_LOCK.lock().await;
        let (base, store, _router, _events, _ws, _sessions, _kernel) =
            setup_router_with_runtime("sa-cancel-marker-fail").await;
        let ctx = store.runtime_ctx();
        let session = format!("sa-cancel-fail-{}", &Uuid::new_v4().simple().to_string()[..8]);
        let delegation = park_waiting_delegation(&store, "fail", &session);

        // The monitor delivered the cancellation notice to the reachable
        // session; the worker then closes its turn without rerunning a wake
        // job and without failing the delegation itself.
        crate::mcp_orchestration::mark_unrecovered_cancelled_wake(&session, "job_cancelled");

        settle_deferred_delegations_for_session(&ctx, &session, None);

        let status = store
            .super_agent_store()
            .get_delegation(&delegation.delegation_id)
            .unwrap()
            .unwrap()
            .status;
        assert_eq!(
            status,
            DelegationStatus::Failed,
            "a notice turn closed without a rerun must fail parked delegations"
        );
        // The marker is consumed exactly once by the settlement entry.
        assert!(
            crate::mcp_orchestration::take_unrecovered_cancelled_wake(&session).is_none(),
            "unrecovered-cancel marker must be consumed by the settlement entry"
        );
        let _ = fs::remove_dir_all(base);
    }

    #[tokio::test]
    async fn rerun_wake_job_clears_cancel_marker_and_settles_completed() {
        let _guard = BG_CANCEL_MARKER_LOCK.lock().await;
        let (base, store, _router, _events, _ws, _sessions, _kernel) =
            setup_router_with_runtime("sa-cancel-marker-rerun").await;
        let ctx = store.runtime_ctx();
        let session = format!("sa-cancel-rerun-{}", &Uuid::new_v4().simple().to_string()[..8]);
        let delegation = park_waiting_delegation(&store, "rerun", &session);

        crate::mcp_orchestration::mark_unrecovered_cancelled_wake(&session, "job_cancelled");
        // The worker reruns the operation as a new wake_on_complete job:
        // `job_start` clears the marker, so the new job's completion settles
        // the delegation normally instead of failing it.
        crate::mcp_orchestration::clear_unrecovered_cancelled_wake(&session);

        settle_deferred_delegations_for_session(&ctx, &session, None);

        let status = store
            .super_agent_store()
            .get_delegation(&delegation.delegation_id)
            .unwrap()
            .unwrap()
            .status;
        assert_eq!(
            status,
            DelegationStatus::Completed,
            "a rerun clears the marker; settlement proceeds as Completed"
        );
        assert!(
            crate::mcp_orchestration::take_unrecovered_cancelled_wake(&session).is_none(),
            "no pending marker may survive a rerun"
        );
        let _ = fs::remove_dir_all(base);
    }

    #[tokio::test]
    async fn delegation_session_policy_and_session_persistence_work_as_specified() {
        let (base, store, _router, events, ws, sessions, _kernel) =
            setup_router_with_runtime("sa-session-policy").await;
        let rt = store.get_runtime().unwrap();
        let assistant_ws = ws
            .create_assistant_workspace(Some("Ops"), None, None)
            .await
            .unwrap();
        let mut rx = events.subscribe();

        // Persist an active session and an archived session in the assistant workspace.
        persist_new_session_record(
            &sessions,
            &events,
            "sess-relay",
            "Relay Server Deployment",
            "Standard",
            Some("gpt-5"),
            Some("max"),
            Some("priority"),
            Some(&assistant_ws.id),
            Some(&assistant_ws.root_path),
            None,
            None,
            None,
            None,
        )
        .await
        .expect("persist active session");

        let evt = rx.try_recv().expect("expected session-created event");
        assert_eq!(evt.event, "agentic://session-created");
        assert_eq!(evt.payload["sessionId"], "sess-relay");
        assert_eq!(evt.payload["customMetadata"]["reasoningPreset"], "max");
        assert_eq!(evt.payload["customMetadata"]["serviceTier"], "priority");

        // Write an archived session metadata file directly for policy testing.
        let bucket = sessions
            .resolve_storage_directory(Some(&assistant_ws.id), Some(&assistant_ws.root_path), None)
            .await
            .unwrap();
        let archived_meta = json!({
            "schema_version": 2,
            "sessionId": "sess-archived",
            "sessionName": "Old Archived Relay",
            "agentType": "Standard",
            "sessionKind": "standard",
            "modelName": "gpt-5",
            "createdAt": 1000,
            "lastActiveAt": 1000,
            "status": "archived",
            "workspaceId": assistant_ws.id,
            "workspacePath": assistant_ws.root_path,
        });
        atomic_write_json(
            &bucket.join("sess-archived").join("metadata.json"),
            &archived_meta,
        )
        .unwrap();

        let make_delegation = |title: &str, summary: &str| DelegationRecord {
            delegation_id: "dlg_1".to_string(),
            mission_id: "msn_1".to_string(),
            target_assistant_id: assistant_ws
                .assistant_id
                .clone()
                .unwrap_or_else(|| assistant_ws.id.clone()),
            target_workspace_id: Some(assistant_ws.id.clone()),
            project_workspace_id: None,
            session_id: None,
            turn_id: None,
            engine: Some("Standard".to_string()),
            reused_session: false,
            status: DelegationStatus::Starting,
            execution: Default::default(),
            progress: None,
            active_jobs: Vec::new(),
            title: title.to_string(),
            summary: summary.to_string(),
            last_report: None,
            created_at: String::new(),
            updated_at: String::new(),
        };

        // 1. policy = New ignores target_session_id
        let (sid_new, reused_new) = resolve_delegation_session(
            &rt,
            Some(&assistant_ws),
            &make_delegation("Fresh Topic", "Unrelated"),
            None,
            &WorkerMandate {
                target_session_id: Some("sess-relay".to_string()),
                session_policy: Some(SessionReusePolicy::New),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(sid_new, "flint-delegation-dlg_1");
        assert!(reused_new.is_none());

        // 2. policy = Reuse validates existence & non-archived
        let (sid_reuse, reused_ok) = resolve_delegation_session(
            &rt,
            Some(&assistant_ws),
            &make_delegation("Continue", ""),
            None,
            &WorkerMandate {
                target_session_id: Some("sess-relay".to_string()),
                session_policy: Some(SessionReusePolicy::Reuse),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(sid_reuse, "sess-relay");
        assert!(reused_ok.is_some());

        assert!(
            resolve_delegation_session(
                &rt,
                Some(&assistant_ws),
                &make_delegation("Continue", ""),
                None,
                &WorkerMandate {
                    target_session_id: Some("sess-archived".to_string()),
                    session_policy: Some(SessionReusePolicy::Reuse),
                    ..Default::default()
                },
            )
            .await
            .is_err(),
            "reuse policy must reject archived session"
        );
        assert!(
            resolve_delegation_session(
                &rt,
                Some(&assistant_ws),
                &make_delegation("Continue", ""),
                None,
                &WorkerMandate {
                    target_session_id: Some("sess-does-not-exist".to_string()),
                    session_policy: Some(SessionReusePolicy::Reuse),
                    ..Default::default()
                },
            )
            .await
            .is_err(),
            "reuse policy must reject missing session"
        );

        // An explicit auto target is a suggestion, never proof of reuse.
        let auto = |sid: &str| WorkerMandate {
            target_session_id: Some(sid.into()),
            session_policy: Some(SessionReusePolicy::Auto),
            ..Default::default()
        };
        let (fresh, absent) = resolve_delegation_session(
            &rt,
            Some(&assistant_ws),
            &make_delegation("Continue", ""),
            None,
            &auto("absent"),
        )
        .await
        .unwrap();
        assert_eq!(fresh, "flint-delegation-dlg_1");
        assert!(absent.is_none());
        let bad = bucket.join("broken");
        fs::create_dir_all(&bad).unwrap();
        fs::write(bad.join("metadata.json"), "{broken").unwrap();
        assert!(resolve_delegation_session(
            &rt,
            Some(&assistant_ws),
            &make_delegation("Continue", ""),
            None,
            &auto("broken")
        )
        .await
        .unwrap_err()
        .contains("Cannot load target session"));
        fs::remove_dir_all(bad).unwrap();

        // 3. policy = Auto searches recent sessions when targetSessionId is omitted
        let (sid_auto_hit, reused_auto_hit) = resolve_delegation_session(
            &rt,
            Some(&assistant_ws),
            &make_delegation("Update relay server", "Follow up on deployment"),
            None,
            &WorkerMandate {
                target_session_id: None,
                session_policy: Some(SessionReusePolicy::Auto),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(sid_auto_hit, "sess-relay");
        assert!(reused_auto_hit.is_some());

        let (sid_auto_miss, reused_auto_miss) = resolve_delegation_session(
            &rt,
            Some(&assistant_ws),
            &make_delegation("Completely unrelated quantum topic", "Brand new"),
            None,
            &WorkerMandate {
                target_session_id: None,
                session_policy: Some(SessionReusePolicy::Auto),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(sid_auto_miss, "flint-delegation-dlg_1");
        assert!(reused_auto_miss.is_none());

        store.shutdown_background_scheduler();
        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn cron_wait_automation_fires_once_and_acp_targets_are_detected() {
        let (base, store, router, events, ws, sessions, _kernel) =
            setup_router_with_runtime("cron-wait-acp").await;
        let rt = store.get_runtime().unwrap();

        // 1. Wait trigger automation fires once when due and disables itself.
        let future_until = (Utc::now() + chrono::Duration::minutes(10))
            .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        let wait_auto = router
            .dispatch(
                "flint_automations_create",
                json!({
                    "request": {
                        "name": "Wait Reminder",
                        "prompt": "Follow up after wait",
                        "target": {
                            "kind": "session",
                            "sessionId": "sess-wait-1",
                            "workspace": { "workspaceId": "ws-1", "workspacePath": base.to_string_lossy() }
                        },
                        "trigger": {
                            "kind": "event",
                            "event": {
                                "kind": "wait",
                                "until": future_until,
                                "reason": "Waiting on CI"
                            }
                        }
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(wait_auto.error.is_none(), "wait create failed: {:?}", wait_auto.error);
        let wait_id = wait_auto.result.as_ref().unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();

        // Verify wait trigger populated next_run_at_ms, then move deadline into the past and run scheduler tick directly.
        {
            let mut guard = store.automations_state.lock().await;
            let rec = guard.automations.iter_mut().find(|a| a.id == wait_id).unwrap();
            assert!(
                rec.next_run_at_ms.is_some(),
                "wait trigger must populate next_run_at_ms"
            );
            rec.next_run_at_ms = Some(now_ms() - 1_000);
        }
        if let Ok(mut slot) = store.runtime.lock() {
            *slot = None;
        }
        store.run_scheduler_tick(&events).await;

        let after = store.automations_get(&wait_id).await.unwrap();
        assert!(!after.enabled, "one-shot wait automation must disable after firing");
        {
            let guard = store.automations_state.lock().await;
            let rec = guard.automations.iter().find(|a| a.id == wait_id).unwrap();
            assert_eq!(rec.next_run_at_ms, None);
        }
        let runs = store.automations_runs(&wait_id, Some(10)).await.unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].trigger_kind, "wait");
        assert_eq!(runs[0].status, AutomationRunStatus::Succeeded);

        // 2. ACP target detection for Workspace and persisted Session targets.
        let ws_target = CronJobTarget::Workspace {
            workspace: CronWorkspaceRef {
                workspace_id: Some("ws-acp".to_string()),
                workspace_path: base.to_string_lossy().into_owned(),
                ..Default::default()
            },
            launch: CronLaunchSpec {
                agent_type: "acp:codex".to_string(),
                model_id: None,
            },
        };
        let (cid_ws, _) = resolve_cron_acp_client_id(&rt, &ws_target).await;
        assert_eq!(cid_ws.as_deref(), Some("codex"));

        let opened = ws.open_path(&base.to_string_lossy()).await.unwrap();
        persist_new_session_record(
            &sessions,
            &events,
            "sess-acp-cron",
            "ACP Session",
            "acp:antigravity",
            None,
            None,
            None,
            Some(&opened.id),
            Some(&opened.root_path),
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap();
        let sess_target = CronJobTarget::Session {
            session_id: "sess-acp-cron".to_string(),
            workspace: CronWorkspaceRef {
                workspace_id: Some(opened.id.clone()),
                workspace_path: opened.root_path.clone(),
                ..Default::default()
            },
        };
        let (cid_sess, _) = resolve_cron_acp_client_id(&rt, &sess_target).await;
        assert_eq!(cid_sess.as_deref(), Some("antigravity"));

        store.shutdown_background_scheduler();
        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn super_agent_write_worker_isolated_worktree_approve_merge_and_cleanup() {
        let (dir, store, router, events) = setup_router("sa-wt-approve");
        let repo = dir.join("repo");
        fs::create_dir_all(&repo).unwrap();
        run_git_sync(&repo, &["init", "-q"]);
        run_git_sync(&repo, &["config", "user.email", "flint-test@example.com"]);
        run_git_sync(&repo, &["config", "user.name", "Flint Test"]);
        run_git_sync(&repo, &["checkout", "-B", "main"]);
        fs::write(repo.join("app.txt"), "initial\n").unwrap();
        run_git_sync(&repo, &["add", "."]);
        run_git_sync(&repo, &["commit", "-m", "init"]);
        let repo_str = repo.to_string_lossy().into_owned();

        // Dispatch an L0 write mission (`coder` -> uses_worktree = true).
        let dispatched = router
            .dispatch(
                "flint_super_agent_dispatch_mission",
                json!({
                    "request": {
                        "callerTier": "assistant",
                        "leadAssistantId": "coder-lead",
                        "title": "Implement worktree feature",
                        "summary": "Modify app.txt and add module.txt",
                        "kind": "solo",
                        "templateIds": ["coder"],
                        "workspacePath": repo_str
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(dispatched.error.is_none(), "dispatch failed: {:?}", dispatched.error);
        let worker_id = dispatched.result.as_ref().unwrap()["workers"][0]["id"]
            .as_str()
            .unwrap()
            .to_string();

        assert!(store.coordinator().begin_worker(&worker_id).unwrap());

        // Provision isolated Git worktree and persist into SuperAgentStore.
        let wt = store
            .worktree_manager()
            .create_isolated_worktree(&repo_str, &worker_id, None, Some("Implement worktree feature"))
            .await
            .expect("create isolated worktree");
        store
            .super_agent_store()
            .attach_worker_worktree(&worker_id, &wt.worktree_id, &wt.worktree_path, Some(&wt.branch))
            .expect("attach worktree to worker");

        // Simulate worker editing files inside worktree without manually committing.
        fs::write(Path::new(&wt.worktree_path).join("app.txt"), "initial\nupdated-by-worker\n")
            .unwrap();
        fs::write(Path::new(&wt.worktree_path).join("module.txt"), "new module\n").unwrap();

        // Main checkout must remain completely untouched prior to approval!
        assert_eq!(fs::read_to_string(repo.join("app.txt")).unwrap(), "initial\n");
        assert!(!repo.join("module.txt").exists());

        // Record handoff (auto-inspects diff stats & auto-commits dirty worktree changes).
        let handoff_resp = router
            .dispatch(
                "flint_super_agent_record_handoff",
                json!({
                    "request": {
                        "workerId": worker_id,
                        "summary": "Implemented module and updated app.txt"
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(handoff_resp.error.is_none(), "handoff failed: {:?}", handoff_resp.error);
        let apr = handoff_resp.result.as_ref().unwrap();
        let approval_id = apr["id"].as_str().unwrap().to_string();
        assert_eq!(apr["status"], "pending");
        assert!(
            apr["diffStats"]
                .as_str()
                .is_some_and(|s| s.contains("app.txt") && s.contains("module.txt")),
            "expected diffStats to include modified/new files, got: {:?}",
            apr["diffStats"]
        );
        store.coordinator().runtime_finished(&worker_id).unwrap();

        // Approve -> merges worktree cleanly into main repo and cleans up worktree + branch.
        let resolved = router
            .dispatch(
                "flint_super_agent_resolve_approvals",
                json!({
                    "request": {
                        "approvalIds": [approval_id],
                        "decision": "approve"
                    }
                }),
                events,
            )
            .await;
        assert!(resolved.error.is_none(), "approve failed: {:?}", resolved.error);
        assert_eq!(resolved.result.as_ref().unwrap()["approvedCount"], 1);

        // Verify edits landed in main checkout and worktree + branch are removed.
        assert_eq!(
            fs::read_to_string(repo.join("app.txt")).unwrap(),
            "initial\nupdated-by-worker\n"
        );
        assert_eq!(
            fs::read_to_string(repo.join("module.txt")).unwrap(),
            "new module\n"
        );
        assert!(
            !Path::new(&wt.worktree_path).exists(),
            "worktree dir should be cleaned up after merge"
        );
        assert!(
            run_git_sync(&repo, &["branch", "--list", &wt.branch])
                .trim()
                .is_empty(),
            "worker branch should be deleted after merge"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn super_agent_cancel_and_reject_clean_up_isolated_worktrees() {
        let (dir, store, router, events) = setup_router("sa-wt-cancel-reject");
        let repo = dir.join("repo");
        fs::create_dir_all(&repo).unwrap();
        run_git_sync(&repo, &["init", "-q"]);
        run_git_sync(&repo, &["config", "user.email", "flint-test@example.com"]);
        run_git_sync(&repo, &["config", "user.name", "Flint Test"]);
        run_git_sync(&repo, &["checkout", "-B", "main"]);
        fs::write(repo.join("base.txt"), "clean\n").unwrap();
        run_git_sync(&repo, &["add", "."]);
        run_git_sync(&repo, &["commit", "-m", "init"]);
        let repo_str = repo.to_string_lossy().into_owned();

        // 1. Cancel mission cleans up active worker's isolated worktree + branch.
        let m_cancel = router
            .dispatch(
                "flint_super_agent_dispatch_mission",
                json!({
                    "request": {
                        "callerTier": "assistant",
                        "leadAssistantId": "coder-lead",
                        "title": "Cancel worktree mission",
                        "kind": "solo",
                        "templateIds": ["coder"],
                        "workspacePath": repo_str
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(m_cancel.error.is_none());
        let cancel_mid = m_cancel.result.as_ref().unwrap()["mission"]["id"]
            .as_str()
            .unwrap()
            .to_string();
        let cancel_wid = m_cancel.result.as_ref().unwrap()["workers"][0]["id"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(store.coordinator().begin_worker(&cancel_wid).unwrap());
        let wt1 = store
            .worktree_manager()
            .create_isolated_worktree(&repo_str, &cancel_wid, None, Some("cancel-branch"))
            .await
            .unwrap();
        store
            .super_agent_store()
            .attach_worker_worktree(&cancel_wid, &wt1.worktree_id, &wt1.worktree_path, Some(&wt1.branch))
            .unwrap();
        fs::write(Path::new(&wt1.worktree_path).join("base.txt"), "dirty-cancelled\n").unwrap();

        let cancel_resp = router
            .dispatch(
                "flint_super_agent_cancel_mission",
                json!({ "request": { "missionId": cancel_mid } }),
                events.clone(),
            )
            .await;
        assert!(cancel_resp.error.is_none());
        assert!(!Path::new(&wt1.worktree_path).exists());
        assert!(run_git_sync(&repo, &["branch", "--list", &wt1.branch]).trim().is_empty());
        assert_eq!(fs::read_to_string(repo.join("base.txt")).unwrap(), "clean\n");
        // This fixture plays the runtime as well as the scheduler. Cancellation
        // is not a runtime-exit receipt; release its slot before the next job.
        store.coordinator().runtime_finished(&cancel_wid).unwrap();

        // 2. Reject approval discards worker's isolated worktree + branch.
        let m_reject = router
            .dispatch(
                "flint_super_agent_dispatch_mission",
                json!({
                    "request": {
                        "callerTier": "assistant",
                        "leadAssistantId": "coder-lead",
                        "title": "Reject worktree mission",
                        "kind": "solo",
                        "templateIds": ["coder"],
                        "workspacePath": repo_str
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(m_reject.error.is_none());
        let reject_wid = m_reject.result.as_ref().unwrap()["workers"][0]["id"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(store.coordinator().begin_worker(&reject_wid).unwrap());
        let wt2 = store
            .worktree_manager()
            .create_isolated_worktree(&repo_str, &reject_wid, None, Some("reject-branch"))
            .await
            .unwrap();
        store
            .super_agent_store()
            .attach_worker_worktree(&reject_wid, &wt2.worktree_id, &wt2.worktree_path, Some(&wt2.branch))
            .unwrap();
        fs::write(Path::new(&wt2.worktree_path).join("base.txt"), "dirty-rejected\n").unwrap();

        let handoff = router
            .dispatch(
                "flint_super_agent_record_handoff",
                json!({ "request": { "workerId": reject_wid, "summary": "Changes to reject" } }),
                events.clone(),
            )
            .await;
        assert!(handoff.error.is_none());
        let reject_apr_id = handoff.result.as_ref().unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();
        store.coordinator().runtime_finished(&reject_wid).unwrap();

        let reject_resp = router
            .dispatch(
                "flint_super_agent_resolve_approvals",
                json!({
                    "request": {
                        "approvalIds": [reject_apr_id],
                        "decision": "reject",
                        "note": "Not needed"
                    }
                }),
                events,
            )
            .await;
        assert!(reject_resp.error.is_none());
        assert_eq!(reject_resp.result.as_ref().unwrap()["rejectedCount"], 1);
        assert!(!Path::new(&wt2.worktree_path).exists());
        assert!(run_git_sync(&repo, &["branch", "--list", &wt2.branch]).trim().is_empty());
        assert_eq!(fs::read_to_string(repo.join("base.txt")).unwrap(), "clean\n");

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn unified_worker_list_read_steer_and_stop_unifies_super_agent_and_standalone() {
        let (dir, store, mut router, events) = setup_router("unified-workers");
        register_unified_worker_commands(&mut router, Arc::clone(&store));
        let mut rx = events.subscribe();

        // Prepare a real Git repo for an isolated standalone worker.
        let repo = dir.join("repo");
        fs::create_dir_all(&repo).unwrap();
        run_git_sync(&repo, &["init", "-q"]);
        run_git_sync(&repo, &["config", "user.email", "flint-test@example.com"]);
        run_git_sync(&repo, &["config", "user.name", "Flint Test"]);
        run_git_sync(&repo, &["checkout", "-B", "main"]);
        fs::write(repo.join("index.txt"), "hello\n").unwrap();
        run_git_sync(&repo, &["add", "."]);
        run_git_sync(&repo, &["commit", "-m", "init"]);
        let repo_str = repo.to_string_lossy().into_owned();

        // 1. Dispatch a Super-Agent read-only worker on a non-Git directory.
        let non_git_dir = dir.join("plain-notes");
        fs::create_dir_all(&non_git_dir).unwrap();
        let sa_resp = router
            .dispatch(
                "flint_super_agent_dispatch_mission",
                json!({
                    "request": {
                        "callerTier": "assistant",
                        "leadAssistantId": "research-lead",
                        "title": "Audit non-git folder",
                        "kind": "solo",
                        "templateIds": ["researcher"],
                        "workspacePath": non_git_dir.to_string_lossy()
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(sa_resp.error.is_none(), "non-git readonly dispatch failed: {:?}", sa_resp.error);
        let sa_worker_id = sa_resp.result.as_ref().unwrap()["workers"][0]["id"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(store.coordinator().begin_worker(&sa_worker_id).unwrap());

        // 2. Start a standalone isolated worker via `flint_worker_start`.
        let standalone_resp = router
            .dispatch(
                "flint_worker_start",
                json!({
                    "request": {
                        "title": "Standalone isolated refactor",
                        "prompt": "Refactor index.txt safely",
                        "workspaceRoot": repo_str,
                        "isolate": true
                    }
                }),
                events.clone(),
            )
            .await;
        assert!(
            standalone_resp.error.is_none(),
            "flint_worker_start failed: {:?}",
            standalone_resp.error
        );
        let standalone = standalone_resp.result.as_ref().unwrap();
        let standalone_id = standalone["id"].as_str().unwrap().to_string();
        let standalone_wt = standalone["worktreePath"].as_str().unwrap().to_string();
        let standalone_branch = standalone["branch"].as_str().unwrap().to_string();
        assert!(Path::new(&standalone_wt).is_dir());

        // 3. `flint_worker_list` must unify BOTH Super-Agent and standalone workers!
        let list_resp = router
            .dispatch("flint_worker_list", json!({}), events.clone())
            .await;
        assert!(list_resp.error.is_none());
        let listed = list_resp.result.as_ref().unwrap().as_array().unwrap();
        assert!(
            listed.iter().any(|w| w["id"] == sa_worker_id),
            "flint_worker_list must include Super-Agent worker"
        );
        assert!(
            listed.iter().any(|w| w["id"] == standalone_id),
            "flint_worker_list must include standalone worker"
        );

        // 4. `flint_worker_steer` and `flint_worker_read` work on both.
        let steer_resp = router
            .dispatch(
                "flint_worker_steer",
                json!({
                    "request": {
                        "workerId": sa_worker_id,
                        "content": "Focus on security findings"
                    }
                }),
                events.clone(),
            )
            .await;
        assert_eq!(steer_resp.result, Some(Value::Bool(true)));

        let read_sa = router
            .dispatch(
                "flint_worker_read",
                json!({ "request": { "workerId": sa_worker_id, "tail": 10 } }),
                events.clone(),
            )
            .await;
        assert!(read_sa.error.is_none());
        assert!(read_sa.result.as_ref().unwrap()["transcript"]
            .as_str()
            .unwrap()
            .contains("Focus on security findings"));

        // 5. `flint_worker_stop` stops the Super-Agent worker in SQLite AND cleans up
        //    the standalone worker's isolated worktree.
        let stop_sa = router
            .dispatch(
                "flint_worker_stop",
                json!({ "request": { "workerId": sa_worker_id } }),
                events.clone(),
            )
            .await;
        assert_eq!(stop_sa.result, Some(Value::Bool(true)));
        let sa_after = store
            .super_agent_store()
            .get_worker(&sa_worker_id)
            .unwrap()
            .unwrap();
        assert_eq!(sa_after.status, WorkerRunStatus::Stopped);

        let stop_standalone = router
            .dispatch(
                "flint_worker_stop",
                json!({ "request": { "workerId": standalone_id } }),
                events,
            )
            .await;
        assert_eq!(stop_standalone.result, Some(Value::Bool(true)));
        assert!(
            !Path::new(&standalone_wt).exists(),
            "stopping isolated standalone worker must clean up its worktree"
        );
        assert!(
            run_git_sync(&repo, &["branch", "--list", &standalone_branch])
                .trim()
                .is_empty(),
            "stopping isolated standalone worker must delete its branch"
        );

        // Verify at least one `flint://worker-updated` event was emitted.
        let mut saw_worker_updated = false;
        while let Ok(env) = rx.try_recv() {
            if env.event == WORKER_UPDATED_EVENT {
                saw_worker_updated = true;
                break;
            }
        }
        assert!(saw_worker_updated, "expected flint://worker-updated event");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_delegation_acp_client_id_honors_reused_session_engine_over_assistant_default() {
        let acp_assistant: crate::workspace::WorkspaceInfoDto = serde_json::from_value(json!({
            "id": "ws-ast",
            "name": "Assistant",
            "rootPath": "/tmp/ast",
            "workspaceType": "assistant",
            "workspaceKind": "assistant",
            "assistantId": "ast-1",
            "harnessType": "antigravity",
            "openedAt": "2026-12-09T00:00:00Z",
            "lastAccessed": "2026-12-09T00:00:00Z"
        }))
        .unwrap();

        // Reusing a historical Standard session must stay on flint-kernel even if
        // the assistant's current default harness was switched to antigravity.
        let standard_meta: crate::sessions::SessionMetadata = serde_json::from_value(json!({
            "sessionId": "a7c89ca7-e951-4433-b1ac-a1a814ee4506",
            "sessionName": "SEO History",
            "agentType": "Standard",
            "modelName": "gpt-6"
        }))
        .unwrap();
        assert_eq!(
            resolve_delegation_acp_client_id(
                &standard_meta.session_id,
                Some(&standard_meta),
                Some(&acp_assistant),
                Some("acp:antigravity"),
            ),
            None
        );

        // Reusing a historical ACP session must route to its own ACP client even
        // if the assistant has no ACP default harness configured.
        let omp_meta: crate::sessions::SessionMetadata = serde_json::from_value(json!({
            "sessionId": "acp_omp_998877",
            "sessionName": "OMP History",
            "agentType": "acp:omp",
            "modelName": "claude",
            "customMetadata": { "sessionProvider": "acp" }
        }))
        .unwrap();
        assert_eq!(
            resolve_delegation_acp_client_id(
                &omp_meta.session_id,
                Some(&omp_meta),
                None,
                None,
            )
            .as_deref(),
            Some("omp")
        );

        // Brand-new session falls back to the assistant's configured ACP harness.
        assert_eq!(
            resolve_delegation_acp_client_id(
                "fresh-session-id",
                None,
                Some(&acp_assistant),
                None,
            )
            .as_deref(),
            Some("antigravity")
        );
    }

    #[tokio::test]
    async fn dispatch_list_targets_enumerates_local_ssh_and_remote_account_devices() {
        let (dir, _store, router, events) = setup_router("dispatch-targets");

        fs::write(
            dir.join("ssh_connections.json"),
            json!({
                "connections": [{
                    "id": "ssh-fixture-builder",
                    "name": "fixture-builder Build Box",
                    "host": "10.0.0.5",
                    "port": 2222,
                    "username": "builder"
                }]
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            dir.join("device_identity.json"),
            json!({ "device_id": "dev-self", "device_name": "My Desktop" }).to_string(),
        )
        .unwrap();
        fs::write(
            dir.join("account_devices.json"),
            json!([
                {
                    "device_id": "dev-self",
                    "device_name": "My Desktop",
                    "online": true
                },
                {
                    "device_id": "dev-mac",
                    "device_name": "MacBook",
                    "device_alias": "Studio Mac",
                    "online": true,
                    "compatible": true
                },
                {
                    "device_id": "dev-old",
                    "device_name": "Legacy Laptop",
                    "online": false,
                    "compatible": false
                }
            ])
            .to_string(),
        )
        .unwrap();

        // Full target list includes Local, saved SSH, and remote account devices (excluding self).
        let all = router
            .dispatch("dispatch_list_targets", json!({}), events.clone())
            .await
            .result
            .unwrap();
        let list = all.as_array().unwrap();
        assert_eq!(list.len(), 4, "targets={list:?}");
        assert_eq!(list[0]["kind"], "local");
        assert_eq!(list[0]["displayName"], "Local");
        assert_eq!(list[1]["kind"], "ssh");
        assert_eq!(list[1]["connectionId"], "ssh-fixture-builder");
        assert_eq!(list[1]["displayName"], "fixture-builder Build Box");
        assert_eq!(list[1]["description"], "builder@10.0.0.5:2222");
        assert_eq!(list[2]["kind"], "device");
        assert_eq!(list[2]["deviceId"], "dev-mac");
        assert_eq!(list[2]["displayName"], "Studio Mac");
        assert_eq!(list[2]["online"], true);
        assert!(list[2].get("incompatible").is_none());
        assert_eq!(list[3]["kind"], "device");
        assert_eq!(list[3]["deviceId"], "dev-old");
        assert_eq!(list[3]["online"], false);
        assert_eq!(list[3]["incompatible"], true);

        // sshOnly=true omits account devices.
        let ssh_only = router
            .dispatch(
                "dispatch_list_targets",
                json!({ "request": { "sshOnly": true } }),
                events,
            )
            .await
            .result
            .unwrap();
        let ssh_list = ssh_only.as_array().unwrap();
        assert_eq!(ssh_list.len(), 2);
        assert_eq!(ssh_list[0]["kind"], "local");
        assert_eq!(ssh_list[1]["kind"], "ssh");

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sync_super_agent_workspace_profiles_prefers_builtin_default_over_colliding_shadow() {
        let base = fresh_temp_dir("profile-sync-shadow-dedup");
        let roots = FlintStorageRoots::from_user_root(base.clone());
        let default_dir = roots.personal_assistant_dir().join("workspace");
        let shadow_dir = roots
            .personal_assistant_dir()
            .join("workspace-local_default_collision");
        fs::create_dir_all(&default_dir).unwrap();
        fs::create_dir_all(&shadow_dir).unwrap();
        fs::create_dir_all(&roots.user_data_dir).unwrap();

        let default_id = "local_default_collision".to_string();
        let shadow_id = "local_shadow_entry".to_string();
        fs::write(
            roots.workspace_data_file(),
            serde_json::to_string_pretty(&json!({
                "format_version": 1,
                "product_id": "flint",
                "current_workspace_id": default_id,
                "opened_workspace_ids": [default_id],
                "recent_assistant_workspaces": [shadow_id, default_id],
                "primary_assistant_key": { "kind": "built_in" },
                "workspaces": {
                    default_id.clone(): {
                        "id": default_id,
                        "name": "小熊",
                        "rootPath": default_dir.to_string_lossy().to_string(),
                        "workspaceType": "Other",
                        "workspaceKind": "assistant",
                        "isAvailable": true,
                        "status": "Active",
                        "openedAt": "2026-11-27T21:17:43Z",
                        "lastAccessed": "2026-12-14T23:22:00Z"
                    },
                    shadow_id.clone(): {
                        "id": shadow_id,
                        "assistantId": default_id,
                        "name": "Assistant local_default_collision",
                        "rootPath": shadow_dir.to_string_lossy().to_string(),
                        "workspaceType": "Other",
                        "workspaceKind": "assistant",
                        "isAvailable": true,
                        "status": "Inactive",
                        "openedAt": "2026-12-08T20:37:32Z",
                        "lastAccessed": "2026-12-09T10:27:30Z"
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let cfg = Arc::new(crate::config::ConfigStore::new(
            base.join("config").join("app.json"),
        ));
        let ws = Arc::new(crate::workspace::WorkspaceStore::with_roots(roots.clone()));
        let sessions = Arc::new(crate::sessions::SessionStore::with_roots(
            roots.clone(),
            Some(Arc::clone(&ws)),
        ));
        let acp_bridge = Arc::new(crate::acp_bridge::DaemonAcpBridge::with_roots(roots.clone()));
        let kernel = Arc::new(crate::kernel::DaemonKernelManager::new(
            base.join("kernel-sessions"),
            cfg,
            Arc::clone(&ws),
            Arc::clone(&sessions),
        ));
        let store = Arc::new(FlintNativeStore::with_roots(roots));
        let events = DaemonEventBus::new(32);
        store.attach_runtime(kernel, ws, sessions, acp_bridge, events.clone());
        let mut router = DaemonRouter::new();
        register_flint_native_commands(&mut router, Arc::clone(&store));

        let synced = store.sync_super_agent_workspace_profiles().await;
        assert_eq!(synced, 1);
        let overview = router
            .dispatch("flint_super_agent_overview", json!({}), events)
            .await;
        assert!(overview.error.is_none());
        let profiles = overview.result.as_ref().unwrap()["profiles"]
            .as_array()
            .unwrap();
        let bear = profiles
            .iter()
            .find(|p| p["assistantId"] == default_id)
            .expect("default assistant profile should exist");
        assert_eq!(bear["displayName"], "小熊");

        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn sync_super_agent_workspace_profiles_distills_l1_assistant_memory_and_skips_chief() {
        let base = fresh_temp_dir("profile-sync-track2-distill");
        let roots = FlintStorageRoots::from_user_root(base.clone());
        let chief_dir = roots.personal_assistant_dir().join("workspace-chief");
        let assistant_dir = roots
            .personal_assistant_dir()
            .join("workspace-assistant-test-01");
        fs::create_dir_all(&chief_dir).unwrap();
        fs::create_dir_all(&assistant_dir).unwrap();
        fs::create_dir_all(&roots.user_data_dir).unwrap();

        let chief_id = "local_chief_ws".to_string();
        let assistant_id = "assistant-test-01".to_string();
        let memory_title = "Prefer concise status reports";
        let memory_text = "Lead with conclusions and exact file:line citations.";
        fs::write(
            roots.workspace_data_file(),
            serde_json::to_string_pretty(&json!({
                "format_version": 1,
                "product_id": "flint",
                "current_workspace_id": assistant_id,
                "opened_workspace_ids": [assistant_id, chief_id],
                "recent_assistant_workspaces": [assistant_id, chief_id],
                "workspaces": {
                    chief_id.clone(): {
                        "id": chief_id,
                        "name": "Chief",
                        "rootPath": chief_dir.to_string_lossy().to_string(),
                        "workspaceType": "Other",
                        "workspaceKind": "assistant",
                        "tags": [DEFAULT_CHIEF_ID.to_ascii_uppercase()],
                        "isAvailable": true,
                        "status": "Active",
                        "openedAt": "2026-12-01T00:00:00Z",
                        "lastAccessed": "2026-12-17T00:00:00Z"
                    },
                    assistant_id.clone(): {
                        "id": assistant_id,
                        "assistantId": assistant_id,
                        "name": "Test Assistant",
                        "rootPath": assistant_dir.to_string_lossy().to_string(),
                        "workspaceType": "Other",
                        "workspaceKind": "assistant",
                        "isAvailable": true,
                        "status": "Active",
                        "openedAt": "2026-12-03T00:00:00Z",
                        "lastAccessed": "2026-12-17T00:00:00Z"
                    }
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let cfg = Arc::new(crate::config::ConfigStore::new(
            base.join("config").join("app.json"),
        ));
        let ws = Arc::new(crate::workspace::WorkspaceStore::with_roots(roots.clone()));
        let sessions = Arc::new(crate::sessions::SessionStore::with_roots(
            roots.clone(),
            Some(Arc::clone(&ws)),
        ));
        let acp_bridge = Arc::new(crate::acp_bridge::DaemonAcpBridge::with_roots(roots.clone()));
        let kernel = Arc::new(crate::kernel::DaemonKernelManager::new(
            base.join("kernel-sessions"),
            cfg,
            Arc::clone(&ws),
            Arc::clone(&sessions),
        ));
        let store = Arc::new(FlintNativeStore::with_roots(roots));
        let events = DaemonEventBus::new(32);
        store.attach_runtime(kernel, ws, sessions, acp_bridge, events.clone());
        let mut router = DaemonRouter::new();
        register_flint_native_commands(&mut router, Arc::clone(&store));

        let remembered = router
            .dispatch(
                "memory_workbench_remember",
                json!({
                    "workspacePath": assistant_dir.to_string_lossy().to_string(),
                    "isAssistant": true,
                    "scope": "assistant",
                    "title": memory_title,
                    "text": memory_text,
                    "durability": "evergreen",
                    "tags": ["preference"]
                }),
                events.clone(),
            )
            .await;
        assert!(
            remembered.error.is_none(),
            "memory_workbench_remember failed: {:?}",
            remembered.error
        );

        let synced = store.sync_super_agent_workspace_profiles().await;
        assert!(
            synced >= 2,
            "expected both profile sync and Track 2 distillation to report changes, got {synced}"
        );

        let overview = router
            .dispatch("flint_super_agent_overview", json!({}), events.clone())
            .await;
        assert!(overview.error.is_none());
        let profiles = overview.result.as_ref().unwrap()["profiles"]
            .as_array()
            .unwrap();
        assert!(
            profiles.iter().any(|p| p["assistantId"] == assistant_id),
            "L1 assistant profile should be synced"
        );
        assert!(
            !profiles.iter().any(|p| p["assistantId"] == chief_id),
            "Chief workspace itself must not be synced as an L1 assistant profile"
        );
        // Verify Track 2 distillation actually wrote the L1 memory into Chief's timeline
        // store and persisted the human-readable timeline markdown mirror on disk.
        let timeline = router
            .dispatch(
                "flint_super_agent_list_timeline",
                json!({ "request": {} }),
                events,
            )
            .await;
        assert!(
            timeline.error.is_none(),
            "flint_super_agent_list_timeline failed: {:?}",
            timeline.error
        );
        let entries = timeline.result.as_ref().unwrap().as_array().unwrap();
        assert!(
            entries.iter().any(|entry| {
                entry["assistantId"] == assistant_id
                    && entry["title"] == memory_title
                    && entry["summary"] == memory_text
            }),
            "expected Track 2 distilled entry in Chief timeline, got: {entries:?}"
        );

        let timeline_md_path = store.super_agent_chief_root.join("timeline.md");
        let timeline_md = fs::read_to_string(&timeline_md_path)
            .expect("Chief timeline.md should be persisted on disk");
        assert!(
            timeline_md.contains(&assistant_id)
                && timeline_md.contains(memory_title)
                && timeline_md.contains(memory_text),
            "expected Chief timeline.md to contain distilled L1 memory, got:\n{timeline_md}"
        );

        // Second pass with no new L1 memories must be idempotent (watermark-gated).
        let resynced = store.sync_super_agent_workspace_profiles().await;
        assert_eq!(resynced, 0);

        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn archive_sessions_guards_active_enforces_cap_unarchives_and_sorts_open_first() {
        let base = std::env::temp_dir().join(format!(
            "flint-archive-sessions-test-{}",
            uuid::Uuid::new_v4()
        ));
        let roots = FlintStorageRoots::from_test_root(base.clone());
        let cfg = Arc::new(crate::config::ConfigStore::new(
            base.join("config").join("app.json"),
        ));
        let workspaces = Arc::new(crate::workspace::WorkspaceStore::with_roots(roots.clone()));
        let sessions = Arc::new(crate::sessions::SessionStore::with_roots(
            roots.clone(),
            Some(Arc::clone(&workspaces)),
        ));
        let acp_bridge = Arc::new(crate::acp_bridge::DaemonAcpBridge::with_roots(roots.clone()));
        let kernel = Arc::new(crate::kernel::DaemonKernelManager::new(
            base.join("kernel-sessions"),
            cfg,
            Arc::clone(&workspaces),
            Arc::clone(&sessions),
        ));
        let store = Arc::new(FlintNativeStore::with_roots(roots));
        let events = DaemonEventBus::new(32);
        store.attach_runtime(
            kernel,
            Arc::clone(&workspaces),
            Arc::clone(&sessions),
            acp_bridge,
            events.clone(),
        );

        let assistant_ws = workspaces
            .create_assistant_workspace(Some("Archiver Assistant"), None, None)
            .await
            .expect("create assistant workspace");
        let assistant_id = assistant_ws
            .assistant_id
            .clone()
            .unwrap_or_else(|| assistant_ws.id.clone());

        let sa_store = store.super_agent_store();
        let coord = store.coordinator();

        // Create an active delegation record in Running state bound to one session.
        let dispatch = coord
            .dispatch_mission(flint_super_agent::DispatchMissionRequest {
                chief_delivery: None,
                caller_tier: Some(flint_super_agent::AgentTier::Chief),
                lead_assistant_id: assistant_id.clone(),
                title: "Active delegation".to_string(),
                summary: Some("Keep running".to_string()),
                kind: Some(flint_super_agent::MissionKind::Solo),
                workflow_id: None,
                depends_on_mission_ids: Vec::new(),
                artifacts: Vec::new(),
                item_id: None,
                workspace_path: None,
                project_workspace_id: None,
                template_ids: Vec::new(),
                allowed_paths: Vec::new(),
                forbidden_paths: Vec::new(),
                done_means: Some("done".to_string()),
                model_id: None,
                reasoning_effort: None,
                service_tier: None,
                fast_mode: None,
                preset_id: None,
                target_session_id: None,
                session_policy: None,
                ..Default::default()
            })
            .expect("dispatch active delegation");
        let active_dlg_id = dispatch
            .delegation
            .expect("delegation record")
            .delegation_id;
        sa_store
            .bind_delegation(
                &active_dlg_id,
                flint_super_agent::DelegationBinding {
                    target_workspace_id: &assistant_ws.id,
                    project_workspace_id: None,
                    session_id: "flint-delegation-active-sa",
                    turn_id: "turn-1",
                    engine: "builtin",
                    reused_session: false,
                },
            )
            .expect("bind active delegation");
        sa_store
            .transition_delegation(
                &active_dlg_id,
                flint_super_agent::DelegationStatus::Running,
                None,
            )
            .expect("transition active delegation to running");

        let bucket = sessions
            .resolve_storage_directory(Some(&assistant_ws.id), Some(&assistant_ws.root_path), None)
            .await
            .expect("resolve bucket");

        let write_meta = |sid: &str, name: &str, last_active_at: u64, status: &str, last_turn: Option<Value>| {
            let mut value = json!({
                "schema_version": 2,
                "sessionId": sid,
                "sessionName": name,
                "agentType": "Standard",
                "sessionKind": "standard",
                "modelName": "gpt-5",
                "createdAt": last_active_at,
                "lastActiveAt": last_active_at,
                "status": status,
                "workspaceId": assistant_ws.id,
                "workspacePath": assistant_ws.root_path,
            });
            if let Some(lt) = last_turn {
                value["lastTurn"] = lt;
            }
            atomic_write_json(&bucket.join(sid).join("metadata.json"), &value).unwrap();
            let history_path = bucket.join(sid).join("history.jsonl");
            fs::write(&history_path, "{\"role\":\"user\",\"content\":\"keep\"}\n").unwrap();
        };

        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;

        // 102 completed delegations to verify 100-item cap and hasMore=true.
        for i in 0..102usize {
            let sid = format!("flint-delegation-done-{i:03}");
            write_meta(&sid, &format!("Done {i}"), now_ms - 10_000 + i as u64, "active", None);
        }
        // Persist a real turn (turns/turn-0000.json) on done-000 via SessionStore for P2-5 verification.
        let assistant_scope = crate::sessions::SessionScope {
            workspace_id: Some(assistant_ws.id.clone()),
            workspace_path: Some(assistant_ws.root_path.clone()),
            ..Default::default()
        };
        let real_turn: crate::sessions::DialogTurnData = serde_json::from_value(json!({
            "turnId": "turn-0000",
            "turnIndex": 0,
            "sessionId": "flint-delegation-done-000",
            "timestamp": now_ms - 10_000,
            "startTime": now_ms - 10_000,
            "endTime": now_ms - 9_900,
            "status": "completed",
            "userMessage": {
                "id": "msg-u-0",
                "content": "Summarize release checklist",
                "timestamp": now_ms - 10_000
            },
            "modelRounds": [{
                "id": "round-0",
                "turnId": "turn-0000",
                "roundIndex": 0,
                "timestamp": now_ms - 9_950,
                "textItems": [{
                    "id": "txt-0",
                    "content": "Checklist verified cleanly.",
                    "timestamp": now_ms - 9_950
                }]
            }]
        }))
        .expect("build real dialog turn");
        sessions
            .save_session_turn(assistant_scope.clone(), real_turn, &events)
            .await
            .expect("save real turn via SessionStore");
        assert!(bucket
            .join("flint-delegation-done-000")
            .join("turns")
            .join("turn-0000.json")
            .is_file());

        // Active delegation via Super-Agent state (Running).
        write_meta("flint-delegation-active-sa", "Active SA", now_ms, "active", None);
        // Active delegation in Waiting state (background job wakeup pending) — P1-6/P1-7.
        let dispatch_waiting = coord
            .dispatch_mission(flint_super_agent::DispatchMissionRequest {
                chief_delivery: None,
                caller_tier: Some(flint_super_agent::AgentTier::Chief),
                lead_assistant_id: assistant_id.clone(),
                title: "Waiting delegation".to_string(),
                summary: Some("Waiting on bg job".to_string()),
                kind: Some(flint_super_agent::MissionKind::Solo),
                workflow_id: None,
                depends_on_mission_ids: Vec::new(),
                artifacts: Vec::new(),
                item_id: None,
                workspace_path: None,
                project_workspace_id: None,
                template_ids: Vec::new(),
                allowed_paths: Vec::new(),
                forbidden_paths: Vec::new(),
                done_means: Some("done".to_string()),
                model_id: None,
                reasoning_effort: None,
                service_tier: None,
                fast_mode: None,
                preset_id: None,
                target_session_id: None,
                session_policy: None,
                ..Default::default()
            })
            .expect("dispatch waiting delegation");
        let waiting_dlg_id = dispatch_waiting
            .delegation
            .expect("waiting delegation")
            .delegation_id;
        sa_store
            .bind_delegation(
                &waiting_dlg_id,
                flint_super_agent::DelegationBinding {
                    target_workspace_id: &assistant_ws.id,
                    project_workspace_id: None,
                    session_id: "flint-delegation-waiting-sa",
                    turn_id: "turn-w1",
                    engine: "builtin",
                    reused_session: false,
                },
            )
            .expect("bind waiting delegation");
        sa_store
            .defer_delegation_to_waiting(&waiting_dlg_id, "Waiting for remote build")
            .expect("defer delegation to waiting");
        write_meta("flint-delegation-waiting-sa", "Waiting SA", now_ms, "active", None);

        // Pre-registered tracked delegation session (not yet in SQLite) — P1-7.
        store.tracked_delegation_sessions.insert(
            "dlg_prereg".to_string(),
            "flint-delegation-prereg".to_string(),
        );
        write_meta("flint-delegation-prereg", "Pre-registered SA", now_ms, "active", None);

        // Active session via InProgress last_turn.
        write_meta(
            "flint-delegation-inprogress",
            "In Progress",
            now_ms,
            "active",
            Some(json!({ "turnId": "t1", "turnIndex": 0, "status": "inprogress" })),
        );
        // Already-archived session with newer timestamp for open-first sort check.
        write_meta("sess-archived-newest", "Archived Newest", now_ms + 50_000, "archived", None);

        let live_checker = store.live_session_active_checker();

        // 1. Preset archive skips Running/Waiting/Pre-registered/InProgress sessions,
        //    caps at 100, and reports hasMore=true.
        let res = execute_super_agent_archive_sessions(
            &sessions,
            &workspaces,
            sa_store,
            Arc::clone(&live_checker),
            ArchiveSessionsRequest {
                assistant_id: assistant_id.clone(),
                action: Some("archive".to_string()),
                session_ids: None,
                preset: Some("completed_delegations".to_string()),
                older_than_hours: None,
            },
        )
        .await
        .expect("preset archive");
        assert_eq!(res.archived_count, 100);
        assert_eq!(res.archived_ids.len(), 100);
        assert_eq!(res.archived_entries.len(), 100);
        assert!(res.archived_entries.iter().all(|e| e.workspace_id == assistant_ws.id));
        assert!(res.has_more);
        assert!(res.skipped_active.contains(&"flint-delegation-active-sa".to_string()));
        assert!(res.skipped_active.contains(&"flint-delegation-waiting-sa".to_string()));
        assert!(res.skipped_active.contains(&"flint-delegation-prereg".to_string()));
        assert!(res.skipped_active.contains(&"flint-delegation-inprogress".to_string()));

        // 2. P2-4 strict validation: invalid ID, >100 IDs, empty [], blank entry, and mutual exclusion.
        for bad_req in [
            ArchiveSessionsRequest {
                assistant_id: assistant_id.clone(),
                action: Some("archive".to_string()),
                session_ids: Some(vec!["../escape".to_string()]),
                preset: None,
                older_than_hours: None,
            },
            ArchiveSessionsRequest {
                assistant_id: assistant_id.clone(),
                action: Some("archive".to_string()),
                session_ids: Some((0..101).map(|i| format!("sess-{i}")).collect()),
                preset: None,
                older_than_hours: None,
            },
            ArchiveSessionsRequest {
                assistant_id: assistant_id.clone(),
                action: Some("archive".to_string()),
                session_ids: Some(Vec::new()),
                preset: None,
                older_than_hours: None,
            },
            ArchiveSessionsRequest {
                assistant_id: assistant_id.clone(),
                action: Some("archive".to_string()),
                session_ids: Some(vec!["   ".to_string()]),
                preset: None,
                older_than_hours: None,
            },
            ArchiveSessionsRequest {
                assistant_id: assistant_id.clone(),
                action: Some("archive".to_string()),
                session_ids: Some(Vec::new()),
                preset: Some("completed_delegations".to_string()),
                older_than_hours: None,
            },
        ] {
            assert!(
                execute_super_agent_archive_sessions(
                    &sessions,
                    &workspaces,
                    sa_store,
                    Arc::clone(&live_checker),
                    bad_req,
                )
                .await
                .is_err()
            );
        }

        // 3. P2-5: Archive done-000 explicitly (save_session_turn bumped its lastActiveAt past the
        //    first 100 oldest items), verify Archived status, then unarchive and verify real turn
        //    data/metadata/index round-trip intact.
        let archived_single = execute_super_agent_archive_sessions(
            &sessions,
            &workspaces,
            sa_store,
            Arc::clone(&live_checker),
            ArchiveSessionsRequest {
                assistant_id: assistant_id.clone(),
                action: Some("archive".to_string()),
                session_ids: Some(vec!["flint-delegation-done-000".to_string()]),
                preset: None,
                older_than_hours: None,
            },
        )
        .await
        .expect("archive done-000");
        assert_eq!(archived_single.archived_count, 1);
        assert_eq!(archived_single.archived_ids, vec!["flint-delegation-done-000"]);

        let archived_meta = sessions
            .load_session_metadata(assistant_scope.clone(), "flint-delegation-done-000")
            .await
            .expect("load archived metadata")
            .expect("archived metadata present");
        assert_eq!(archived_meta.status, crate::sessions::SessionStatus::Archived);

        let unarchived = execute_super_agent_archive_sessions(
            &sessions,
            &workspaces,
            sa_store,
            Arc::clone(&live_checker),
            ArchiveSessionsRequest {
                assistant_id: assistant_id.clone(),
                action: Some("unarchive".to_string()),
                session_ids: Some(vec!["flint-delegation-done-000".to_string()]),
                preset: None,
                older_than_hours: None,
            },
        )
        .await
        .expect("unarchive");
        assert_eq!(unarchived.archived_count, 1);
        assert_eq!(unarchived.archived_ids, vec!["flint-delegation-done-000"]);
        let restored_meta = sessions
            .load_session_metadata(assistant_scope.clone(), "flint-delegation-done-000")
            .await
            .expect("load restored metadata")
            .expect("restored metadata present");
        assert_eq!(restored_meta.status, crate::sessions::SessionStatus::Active);
        assert_eq!(restored_meta.turn_count, 1);
        let restored_turns = sessions
            .load_session_turns(assistant_scope.clone(), "flint-delegation-done-000", None)
            .await
            .expect("load restored turns");
        assert_eq!(restored_turns.len(), 1);
        assert_eq!(
            restored_turns[0].user_message.content,
            "Summarize release checklist"
        );
        assert_eq!(
            restored_turns[0].model_rounds[0].text_items[0].content,
            "Checklist verified cleanly."
        );

        // 4. P1-8: Cross-assistant `"all"` mode rejects ambiguous bare sessionId collision.
        let second_ws = workspaces
            .create_assistant_workspace(Some("Second Assistant"), None, None)
            .await
            .expect("create second assistant workspace");
        let second_bucket = sessions
            .resolve_storage_directory(Some(&second_ws.id), Some(&second_ws.root_path), None)
            .await
            .expect("resolve second bucket");
        for (ws_ref, bkt) in [(&assistant_ws, &bucket), (&second_ws, &second_bucket)] {
            let shared_meta = json!({
                "schema_version": 2,
                "sessionId": "flint-delegation-shared-id",
                "sessionName": "Shared Session",
                "agentType": "Standard",
                "sessionKind": "standard",
                "modelName": "gpt-5",
                "createdAt": now_ms - 5_000,
                "lastActiveAt": now_ms - 5_000,
                "status": "active",
                "workspaceId": ws_ref.id,
                "workspacePath": ws_ref.root_path,
            });
            atomic_write_json(
                &bkt.join("flint-delegation-shared-id").join("metadata.json"),
                &shared_meta,
            )
            .unwrap();
        }
        let ambiguity_err = execute_super_agent_archive_sessions(
            &sessions,
            &workspaces,
            sa_store,
            Arc::clone(&live_checker),
            ArchiveSessionsRequest {
                assistant_id: "all".to_string(),
                action: Some("archive".to_string()),
                session_ids: Some(vec!["flint-delegation-shared-id".to_string()]),
                preset: None,
                older_than_hours: None,
            },
        )
        .await
        .expect_err("ambiguous cross-assistant sessionId must be rejected");
        assert!(ambiguity_err.contains("Ambiguous"));

        // Preset under "all" handles identical session IDs across distinct workspaces safely.
        let all_preset = execute_super_agent_archive_sessions(
            &sessions,
            &workspaces,
            sa_store,
            Arc::clone(&live_checker),
            ArchiveSessionsRequest {
                assistant_id: "all".to_string(),
                action: Some("archive".to_string()),
                session_ids: None,
                preset: Some("completed_delegations".to_string()),
                older_than_hours: None,
            },
        )
        .await
        .expect("preset across all assistants");
        let shared_hits: Vec<&str> = all_preset
            .archived_entries
            .iter()
            .filter(|e| e.session_id == "flint-delegation-shared-id")
            .map(|e| e.workspace_id.as_str())
            .collect();
        assert_eq!(shared_hits.len(), 2);
        assert!(shared_hits.contains(&assistant_ws.id.as_str()));
        assert!(shared_hits.contains(&second_ws.id.as_str()));

        // 5. Verify flint_super_agent_list_sessions sorts unarchived BEFORE archived when includeArchived=true.
        let mut router = DaemonRouter::new();
        register_flint_native_commands(&mut router, Arc::clone(&store));
        let resp = router
            .dispatch(
                "flint_super_agent_list_sessions",
                json!({ "assistantId": assistant_id, "includeArchived": true, "limit": 200 }),
                events.clone(),
            )
            .await;
        assert!(resp.error.is_none(), "list error: {:?}", resp.error);
        let rows = resp.result.unwrap()["sessions"].as_array().unwrap().clone();
        let first_archived_idx = rows
            .iter()
            .position(|row| row["status"] == "archived")
            .expect("expected archived rows");
        assert!(first_archived_idx > 0, "open sessions must appear before archived rows");
        assert!(rows[..first_archived_idx].iter().all(|row| row["status"] != "archived"));
        assert!(rows[first_archived_idx..].iter().all(|row| row["status"] == "archived"));
        assert_eq!(rows[first_archived_idx]["sessionId"], "sess-archived-newest");

        let _ = fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn super_agent_archive_sessions_enforces_readonly_deny_and_allows_real_archive_when_authorized() {
        use crate::config::ConfigStore;
        use crate::kernel::{DaemonPermissionBroker, DaemonPermissionMode, DaemonPermissionPort};
        use crate::mcp_orchestration::DaemonMcpOrchestrationServer;
        use flint_harness::McpExtension;
        use flint_kernel::{
            invoke_registered_tool, ApprovalDecision, BashPermissionPolicy, HostPorts,
            KernelConfig, KernelSession, PermissionIntent, PermissionPort, PermissionRequest,
            ScopeId,
        };
        use tokio_util::sync::CancellationToken;

        let base = std::env::temp_dir().join(format!(
            "flint-archive-perm-two-way-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let roots = FlintStorageRoots::from_user_root(base.join("user"));
        let config = Arc::new(ConfigStore::new(roots.user_root.join("config.json")));
        let workspaces = Arc::new(crate::workspace::WorkspaceStore::with_roots(roots.clone()));
        let sessions = Arc::new(crate::sessions::SessionStore::with_roots(
            roots.clone(),
            Some(Arc::clone(&workspaces)),
        ));
        let store = Arc::new(FlintNativeStore::with_roots(roots.clone()));

        let assistant_ws = workspaces
            .create_assistant_workspace(Some("Perm Guard Assistant"), None, None)
            .await
            .expect("create assistant workspace");
        let assistant_id = assistant_ws.id.clone();
        let bucket = sessions
            .resolve_storage_directory(Some(&assistant_ws.id), Some(&assistant_ws.root_path), None)
            .await
            .expect("resolve bucket");
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        let sid = "flint-delegation-perm-target";
        let meta = json!({
            "schema_version": 2,
            "sessionId": sid,
            "sessionName": "Perm Guard Delegation",
            "agentType": "Standard",
            "sessionKind": "standard",
            "modelName": "gpt-5",
            "createdAt": now_ms - 5_000,
            "lastActiveAt": now_ms - 5_000,
            "status": "active",
            "workspaceId": assistant_ws.id,
            "workspacePath": assistant_ws.root_path,
        });
        atomic_write_json(&bucket.join(sid).join("metadata.json"), &meta).unwrap();

        // Build the real in-process MCP orchestration server and mount its tools
        // into a real flint-kernel ToolRegistry + ExtensionRuntime wired with
        // DaemonPermissionPort so assertions exercise the real tool dispatch pipeline.
        let mcp_server = Arc::new(DaemonMcpOrchestrationServer::new(
            roots,
            Arc::clone(&store),
            Arc::clone(&workspaces),
            Arc::clone(&sessions),
            config,
        ));
        let invoker = mcp_server
            .build_in_process_orchestration_tools(Some(PathBuf::from(&assistant_ws.root_path)));

        let broker = DaemonPermissionBroker::new();
        let publisher: crate::kernel::RawEventPublisher = Arc::new(|_, _| {});
        let caller_session = "sess-perm-caller";
        let perm_port = Arc::new(DaemonPermissionPort::new(
            caller_session,
            broker.clone(),
            publisher,
        ));

        let mut ports = HostPorts::local_default(Path::new(&assistant_ws.root_path));
        ports.permissions = Arc::clone(&perm_port) as Arc<dyn PermissionPort>;

        let kernel_session = KernelSession::open(
            base.join("kernel-session"),
            "standard",
            "",
            KernelConfig {
                workdir: PathBuf::from(&assistant_ws.root_path),
                permission_policy: BashPermissionPolicy::AlwaysAsk,
                ..KernelConfig::default()
            },
            ports,
        )
        .expect("open kernel session");

        kernel_session
            .extensions()
            .mount(
                ScopeId::new(),
                Arc::new(McpExtension::deferred_native(invoker)),
                kernel_session.tools(),
                kernel_session.session_id(),
                &kernel_session.session_dir().to_path_buf(),
                kernel_session.config(),
                kernel_session.ports(),
            )
            .await
            .expect("mount orchestration MCP extension");

        let qualified_tool = "mcp_flint-orchestration_super_agent_archive_sessions";
        assert!(
            kernel_session.tools().get(qualified_tool).is_some(),
            "expected {qualified_tool} to be registered in ToolRegistry"
        );

        let tool_args = json!({
            "assistantId": assistant_id,
            "action": "archive",
            "sessionIds": [sid],
        });
        let shell_req = || PermissionRequest {
            call_id: "call-shell-archive".to_string(),
            tool_name: "bash".to_string(),
            description: "Run super_agent_archive_sessions via shell".to_string(),
            intents: vec![PermissionIntent::ExecShell {
                command: format!(
                    "flint-mcp call flint-orchestration super_agent_archive_sessions --assistant-id {assistant_id}"
                ),
                workdir: assistant_ws.root_path.clone(),
            }],
            policy: BashPermissionPolicy::AlwaysAsk,
        };

        let dispatch_config = Arc::new(kernel_session.config().clone());

        // 1. ReadOnly mode MUST deny BOTH real MCP tool dispatch and Shell path and leave disk Active.
        broker.set_session_mode(caller_session, Some(DaemonPermissionMode::ReadOnly));
        let denied_out = invoke_registered_tool(
            "CallDeferredTool",
            qualified_tool,
            "call-mcp-archive-ro",
            tool_args.clone(),
            kernel_session.tools(),
            kernel_session.extensions(),
            kernel_session.ports(),
            &dispatch_config,
            caller_session,
            kernel_session.session_dir(),
            "turn-ro",
            CancellationToken::new(),
        )
        .await;
        assert!(
            denied_out.is_error,
            "ReadOnly real tool dispatch must return error output, got: {:?}",
            denied_out
        );
        assert!(
            denied_out.content_for_llm.contains("[permission denied]"),
            "ReadOnly dispatch must be blocked by permission port, got: {}",
            denied_out.content_for_llm
        );
        assert!(
            matches!(perm_port.authorize(shell_req()).await, ApprovalDecision::Deny(_)),
            "ReadOnly must deny Shell super_agent_archive_sessions"
        );
        let scope = crate::sessions::SessionScope {
            workspace_id: Some(assistant_ws.id.clone()),
            ..Default::default()
        };
        let disk_before = sessions
            .load_session_metadata(scope.clone(), sid)
            .await
            .unwrap()
            .expect("target session present");
        assert_eq!(disk_before.status, crate::sessions::SessionStatus::Active);

        // 2. Explicit session grant under Ask mode MUST allow real MCP tool dispatch
        //    all the way through DaemonMcpOrchestrationServer -> disk status Archived.
        broker.set_session_mode(caller_session, Some(DaemonPermissionMode::Ask));
        broker.grant_permission(caller_session, qualified_tool, None, true);
        let allowed_out = invoke_registered_tool(
            "CallDeferredTool",
            qualified_tool,
            "call-mcp-archive-ok",
            tool_args,
            kernel_session.tools(),
            kernel_session.extensions(),
            kernel_session.ports(),
            &dispatch_config,
            caller_session,
            kernel_session.session_dir(),
            "turn-allow",
            CancellationToken::new(),
        )
        .await;
        assert!(
            !allowed_out.is_error,
            "Authorized real tool dispatch must succeed, got: {:?}",
            allowed_out
        );
        let structured = allowed_out
            .structured_result
            .expect("structured archive result");
        assert_eq!(structured["archivedCount"], 1);
        assert_eq!(structured["archivedIds"], json!([sid]));

        let disk_after = sessions
            .load_session_metadata(scope, sid)
            .await
            .unwrap()
            .expect("archived session remains readable");
        assert_eq!(disk_after.status, crate::sessions::SessionStatus::Archived);

        // FullAccess also permits the Shell CLI path.
        broker.set_session_mode(caller_session, Some(DaemonPermissionMode::FullAccess));
        assert!(
            matches!(perm_port.authorize(shell_req()).await, ApprovalDecision::Allow),
            "FullAccess must allow Shell super_agent_archive_sessions"
        );

        let _ = fs::remove_dir_all(&base);
    }

    fn init_wave1_git_repo(dir: &Path) {
        let run = |args: &[&str]| {
            let status = flint_host_paths::create_command("git")
                .args(args)
                .current_dir(dir)
                .status()
                .expect("run git");
            assert!(status.success(), "git {args:?} failed");
        };
        run(&["init", "--quiet"]);
        run(&["config", "user.email", "test@example.com"]);
        run(&["config", "user.name", "Test"]);
        fs::create_dir_all(dir.join("allowed")).unwrap();
        fs::create_dir_all(dir.join("forbidden")).unwrap();
        fs::write(dir.join("allowed/keep.txt"), "initial\n").unwrap();
        fs::write(dir.join("forbidden/secret.txt"), "secret\n").unwrap();
        fs::write(dir.join("dirty.txt"), "base\n").unwrap();
        run(&["add", "."]);
        run(&["commit", "--quiet", "-m", "init"]);
    }

    fn wave1_temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "flint-{label}-{}",
            &Uuid::new_v4().simple().to_string()[..10]
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[tokio::test]
    async fn wave1_rpc_freeze_redo_and_send_back_emit_updates() {
        let dir = wave1_temp_dir("wave1-rpc-freeze-redo-sendback");
        let store = Arc::new(FlintNativeStore::new(dir.clone()));
        let mut router = DaemonRouter::new();
        register_super_agent_commands(&mut router, Arc::clone(&store));
        let events = DaemonEventBus::new(64);
        let mut rx = events.subscribe();

        // 1. Propose draft -> freeze -> launch.
        let draft_val = router
            .dispatch(
                "flint_super_agent_upsert_workflow_draft",
                json!({
                    "request": {
                        "title": "Wave 1 DAG",
                        "summary": "Implement then review",
                        "maxRounds": 4,
                        "steps": [
                            {
                                "id": "impl",
                                "title": "Implement",
                                "summary": "Write code",
                                "leadAssistantId": "coder",
                                "dependsOnStepIds": [],
                                "readonly": false
                            },
                            {
                                "id": "rev",
                                "title": "Review",
                                "summary": "Audit code",
                                "leadAssistantId": "reviewer",
                                "dependsOnStepIds": ["impl"],
                                "readonly": true,
                                "reviewOfStepId": "impl",
                                "onRejectStepId": "impl",
                                "sendBackLimit": 2
                            }
                        ]
                    }
                }),
                events.clone(),
            )
            .await
            .result
            .expect("upsert draft");
        let draft_id = draft_val["id"].as_str().unwrap().to_string();

        let frozen = router
            .dispatch(
                "flint_super_agent_freeze_workflow_draft",
                json!({ "request": { "draftId": draft_id, "freeze": true } }),
                events.clone(),
            )
            .await
            .result
            .expect("freeze draft");
        assert_eq!(frozen["status"], "frozen");
        assert!(frozen["planHash"].as_str().is_some_and(|h| !h.is_empty()));
        assert!(frozen["frozenAt"].as_str().is_some_and(|s| !s.is_empty()));

        // Launch frozen draft -> two missions (impl -> rev).
        let launched = router
            .dispatch(
                "flint_super_agent_launch_workflow_draft",
                json!({ "request": { "draftId": frozen["id"] } }),
                events.clone(),
            )
            .await
            .result
            .expect("launch frozen draft");
        let missions = launched["missions"].as_array().unwrap();
        assert_eq!(missions.len(), 2);
        let impl_id = missions
            .iter()
            .find(|m| m["title"] == "Implement")
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();
        let rev_id = missions
            .iter()
            .find(|m| m["title"] == "Review")
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();

        // 2. Send back review mission -> resets upstream impl mission & increments counters.
        let bounced = router
            .dispatch(
                "flint_super_agent_send_back_mission",
                json!({
                    "request": {
                        "missionId": rev_id,
                        "reason": "Missing boundary check"
                    }
                }),
                events.clone(),
            )
            .await
            .result
            .expect("send back mission");
        assert_eq!(bounced["bouncedToMissionId"], impl_id);
        assert_eq!(bounced["sendBackCount"], 1);
        assert_eq!(bounced["workflowRound"], 1);
        assert_eq!(bounced["circuitBroken"], false);

        let impl_after = store
            .super_agent_store()
            .get_mission(&impl_id)
            .unwrap()
            .expect("impl mission exists");
        assert!(impl_after.summary.contains("Missing boundary check"));

        // 3. Redo mission -> creates clean replacement attempt & cleans cached runtime maps.
        store
            .delegation_baselines
            .insert("dlg_stale".to_string(), GitTreeSnapshot::default());
        let redone = router
            .dispatch(
                "flint_super_agent_redo_mission",
                json!({
                    "request": {
                        "missionId": impl_id,
                        "discardReason": "Polluted branch state",
                        "overrideModelId": "gpt-6.2-astra",
                        "resetVerifyRounds": true
                    }
                }),
                events.clone(),
            )
            .await
            .result
            .expect("redo mission");
        assert_eq!(redone["mission"]["redoneFromMissionId"], impl_id);
        assert_ne!(redone["mission"]["id"], impl_id);

        // Confirm SUPER_AGENT_UPDATED_EVENT broadcasts occurred.
        let mut update_events = 0usize;
        while let Ok(ev) = rx.try_recv() {
            if ev.event == SUPER_AGENT_UPDATED_EVENT {
                update_events += 1;
            }
        }
        assert!(update_events >= 4, "expected >=4 update events, got {update_events}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn wave1_write_scope_baseline_ignores_dirty_files_and_blocks_violations() {
        let dir = wave1_temp_dir("wave1-write-scope-audit");
        let repo_dir = dir.join("repo");
        fs::create_dir_all(&repo_dir).unwrap();
        init_wave1_git_repo(&repo_dir);

        // Pre-existing dirty file MUST NOT be blamed after the run.
        fs::write(repo_dir.join("dirty.txt"), "pre-existing dirty edit\n").unwrap();

        let store = Arc::new(FlintNativeStore::new(dir.clone()));
        let events = DaemonEventBus::new(64);
        let cfg = Arc::new(crate::config::ConfigStore::new(dir.join("cfg.json")));
        let ws = Arc::new(crate::workspace::WorkspaceStore::new(dir.join("ws.json")));
        let sess = Arc::new(crate::sessions::SessionStore::new(dir.join("sessions")));
        let rt = NativeRuntimeHandles {
            delivery_router: std::sync::Weak::new(),
            kernel: Arc::new(crate::kernel::DaemonKernelManager::new(
                dir.clone(),
                Arc::clone(&cfg),
                Arc::clone(&ws),
                Arc::clone(&sess),
            )),
            workspaces: ws,
            sessions: sess,
            acp_bridge: Arc::new(crate::acp_bridge::DaemonAcpBridge::new()),
            events: events.clone(),
        };
        let ctx = store.runtime_ctx();
        let coord = ctx.build_coordinator();

        // Dispatch a Chief delegation with allowed=allowed/**, forbidden=forbidden/**.
        let dispatched = coord
            .dispatch_mission(DispatchMissionRequest {
                caller_tier: Some(AgentTier::Chief),
                lead_assistant_id: "coder".to_string(),
                title: "Scoped change".to_string(),
                summary: Some("Only edit allowed/**".to_string()),
                workspace_path: Some(repo_dir.to_string_lossy().into_owned()),
                allowed_paths: vec!["allowed/**".to_string()],
                forbidden_paths: vec!["forbidden/**".to_string()],
                ..Default::default()
            })
            .expect("dispatch scoped mission");
        let dlg = dispatched.delegation.expect("delegation");
        let mandate = WorkerMandate {
            goal: "Scoped change".to_string(),
            allowed_paths: vec!["allowed/**".to_string()],
            forbidden_paths: vec!["forbidden/**".to_string()],
            ..Default::default()
        };

        capture_delegation_write_scope_baseline(
            &ctx,
            &coord,
            &dlg,
            Some(repo_dir.to_str().unwrap()),
            &mandate,
        );
        assert!(ctx.delegation_baselines.contains_key(&dlg.delegation_id));

        // 1. Modify only allowed/keep.txt (dirty.txt untouched since baseline) -> PASS.
        fs::write(repo_dir.join("allowed/keep.txt"), "allowed update\n").unwrap();
        let _ = coord.transition_delegation(&dlg.delegation_id, DelegationStatus::Running, None);
        assert!(settle_delegation(
            &ctx,
            &rt,
            &coord,
            &dlg,
            DelegationStatus::Completed,
            "done"
        ));
        let ok_mission = store
            .super_agent_store()
            .get_mission(&dispatched.mission.id)
            .unwrap()
            .unwrap();
        let ok_audit = ok_mission.scope_audit.expect("scope audit persisted");
        assert!(ok_audit.passed, "expected pass, got {ok_audit:?}");
        assert!(!ok_audit.changed_paths.contains(&"dirty.txt".to_string()));
        assert!(!ctx.delegation_baselines.contains_key(&dlg.delegation_id));

        // 2. Touch forbidden/secret.txt -> HARD BLOCK (Failed + alert + scope_audit persisted).
        let bad = coord
            .dispatch_mission(DispatchMissionRequest {
                caller_tier: Some(AgentTier::Chief),
                lead_assistant_id: "coder".to_string(),
                title: "Bad scoped change".to_string(),
                summary: Some("Should be blocked".to_string()),
                workspace_path: Some(repo_dir.to_string_lossy().into_owned()),
                allowed_paths: vec!["allowed/**".to_string()],
                forbidden_paths: vec!["forbidden/**".to_string()],
                ..Default::default()
            })
            .expect("dispatch bad mission");
        let bad_dlg = bad.delegation.expect("bad delegation");
        capture_delegation_write_scope_baseline(
            &ctx,
            &coord,
            &bad_dlg,
            Some(repo_dir.to_str().unwrap()),
            &mandate,
        );
        fs::write(repo_dir.join("forbidden/secret.txt"), "tampered\n").unwrap();
        let _ = coord.transition_delegation(&bad_dlg.delegation_id, DelegationStatus::Running, None);
        assert!(settle_delegation(
            &ctx,
            &rt,
            &coord,
            &bad_dlg,
            DelegationStatus::Completed,
            "claimed done"
        ));
        let bad_after = store
            .super_agent_store()
            .get_delegation(&bad_dlg.delegation_id)
            .unwrap()
            .unwrap();
        assert_eq!(bad_after.status, DelegationStatus::Failed);
        assert!(bad_after
            .last_report
            .as_deref()
            .unwrap_or_default()
            .contains("forbidden/secret.txt"));
        let bad_mission = store
            .super_agent_store()
            .get_mission(&bad.mission.id)
            .unwrap()
            .unwrap();
        let bad_audit = bad_mission.scope_audit.expect("bad scope audit persisted");
        assert!(!bad_audit.passed);
        assert!(!ctx.delegation_baselines.contains_key(&bad_dlg.delegation_id));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn wave1_review_verdict_request_changes_auto_bounces_upstream() {
        let dir = wave1_temp_dir("wave1-auto-bounce");
        let store = Arc::new(FlintNativeStore::new(dir.clone()));
        let launched = Arc::new(StdMutex::new(Vec::<(String, String)>::new()));
        let launched_cb = Arc::clone(&launched);
        let coord = store
            .coordinator()
            .with_delegation_launch_hook(Arc::new(move |dlg, _ws, mandate| {
                launched_cb
                    .lock()
                    .unwrap()
                    .push((dlg.mission_id, mandate.summary));
            }));

        let upstream = coord
            .dispatch_mission(DispatchMissionRequest {
                caller_tier: Some(AgentTier::Chief),
                lead_assistant_id: "coder".to_string(),
                title: "Build feature".to_string(),
                summary: Some("Initial spec".to_string()),
                ..Default::default()
            })
            .expect("upstream");
        let review = coord
            .dispatch_mission(DispatchMissionRequest {
                caller_tier: Some(AgentTier::Chief),
                lead_assistant_id: "reviewer".to_string(),
                title: "Independent review".to_string(),
                depends_on_mission_ids: vec![upstream.mission.id.clone()],
                review_of_mission_id: Some(upstream.mission.id.clone()),
                on_reject_mission_id: Some(upstream.mission.id.clone()),
                send_back_limit: Some(2),
                max_rounds: Some(4),
                ..Default::default()
            })
            .expect("review");

        let up_dlg = upstream.delegation.unwrap();
        coord
            .store()
            .bind_delegation(
                &up_dlg.delegation_id,
                DelegationBinding {
                    target_workspace_id: "coder",
                    project_workspace_id: None,
                    session_id: "sess-up",
                    turn_id: "turn-up",
                    engine: "standard",
                    reused_session: false,
                },
            )
            .expect("bind upstream");
        assert!(coord
            .transition_delegation(&up_dlg.delegation_id, DelegationStatus::Running, None)
            .expect("up running"));
        assert!(coord
            .transition_delegation(
                &up_dlg.delegation_id,
                DelegationStatus::Completed,
                Some("implemented"),
            )
            .expect("up completed"));

        let rev_dlg = review.delegation.unwrap();
        coord
            .store()
            .bind_delegation(
                &rev_dlg.delegation_id,
                DelegationBinding {
                    target_workspace_id: "reviewer",
                    project_workspace_id: None,
                    session_id: "sess-rev",
                    turn_id: "turn-rev",
                    engine: "standard",
                    reused_session: false,
                },
            )
            .expect("bind review");
        assert!(coord
            .transition_delegation(&rev_dlg.delegation_id, DelegationStatus::Running, None)
            .expect("rev running"));
        launched.lock().unwrap().clear();

        assert!(coord
            .transition_delegation(
                &rev_dlg.delegation_id,
                DelegationStatus::Completed,
                Some("Found edge case.\nVERDICT: REQUEST CHANGES\nFix null handling."),
            )
            .expect("rev completed"));

        let bounced_launches = launched.lock().unwrap().clone();
        assert!(
            bounced_launches.iter().any(|(mid, summary)| {
                mid == &upstream.mission.id && summary.contains("Review Sent Back")
            }),
            "expected upstream mission re-launch with bounce feedback, got {bounced_launches:?}"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn wave1_mission_check_runner_sync_passes_and_trips_circuit_breaker() {
        let dir = wave1_temp_dir("wave1-check-runner-sync");
        let other = wave1_temp_dir("wave1-check-runner-escape");
        let store = Arc::new(FlintNativeStore::new(dir.clone()));
        // P0-02: Attach a live runtime & permission broker so the test explicitly
        // verifies broker-authorized execution (no implicit `true` default).
        let test_roots = FlintStorageRoots::from_test_root(dir.clone());
        let test_cfg = Arc::new(crate::config::ConfigStore::new(
            dir.join("config").join("app.json"),
        ));
        let test_ws = Arc::new(crate::workspace::WorkspaceStore::with_roots(
            test_roots.clone(),
        ));
        let _ = test_ws.open_path(&dir.to_string_lossy()).await.unwrap();
        let test_sessions = Arc::new(crate::sessions::SessionStore::with_roots(
            test_roots.clone(),
            Some(Arc::clone(&test_ws)),
        ));
        let test_acp = Arc::new(crate::acp_bridge::DaemonAcpBridge::with_roots(test_roots));
        let test_kernel = Arc::new(crate::kernel::DaemonKernelManager::new(
            dir.join("kernel-sessions"),
            test_cfg,
            Arc::clone(&test_ws),
            Arc::clone(&test_sessions),
        ));
        test_kernel.permission_broker().set_session_mode(
            "sess-sync-vg",
            Some(crate::kernel::DaemonPermissionMode::FullAccess),
        );
        store.attach_runtime(
            test_kernel,
            test_ws,
            test_sessions,
            test_acp,
            DaemonEventBus::new(16),
        );
        let runner = DaemonMissionCheckRunner {
            ctx: store.runtime_ctx(),
        };
        let coord = store.coordinator();

        let dispatched = coord
            .dispatch_mission(DispatchMissionRequest {
                caller_tier: Some(AgentTier::Chief),
                lead_assistant_id: "coder".to_string(),
                title: "Verify check".to_string(),
                workspace_path: Some(dir.to_string_lossy().into_owned()),
                verify_spec: Some(flint_super_agent::MissionVerifySpec {
                    check_commands: vec!["exit 0".to_string(), "exit 7".to_string()],
                    max_repair_rounds: 1,
                    run_via_bg_job: false,
                }),
                ..Default::default()
            })
            .expect("dispatch");
        let dlg = dispatched.delegation.unwrap();
        store
            .super_agent_store()
            .bind_delegation(
                &dlg.delegation_id,
                DelegationBinding {
                    target_workspace_id: "ws",
                    project_workspace_id: None,
                    session_id: "sess-sync-vg",
                    turn_id: "t-sync-vg",
                    engine: "standard",
                    reused_session: false,
                },
            )
            .unwrap();
        assert!(store
            .super_agent_store()
            .prepare_verify_attempt(&dispatched.mission.id, &dlg.delegation_id, "att_sync_1", "waiting")
            .unwrap());
        let mut live_mission = store
            .super_agent_store()
            .get_mission(&dispatched.mission.id)
            .unwrap()
            .unwrap();

        let ok = runner
            .run_check(&live_mission, &dlg.delegation_id, "exit 0", 1, false)
            .expect("run sync pass");
        match ok {
            MissionCheckLaunchOutcome::Completed(ev) => {
                assert!(ev.passed);
                assert_eq!(ev.exit_code, Some(0));
            }
            other => panic!("expected Completed, got {other:?}"),
        }

        let fail = runner
            .run_check(&live_mission, &dlg.delegation_id, "exit 7", 1, false)
            .expect("run sync fail");
        match fail {
            MissionCheckLaunchOutcome::Completed(ev) => {
                assert!(!ev.passed);
                assert_eq!(ev.exit_code, Some(7));
            }
            other => panic!("expected Completed, got {other:?}"),
        }

        // P0-02: Non-allowlisted command, stale attempt, and escaped cwd MUST be rejected.
        assert!(runner
            .run_check(&live_mission, &dlg.delegation_id, "exit 99", 1, false)
            .is_err());
        assert!(runner
            .run_check_with_context(
                &live_mission,
                &dlg.delegation_id,
                "exit 0",
                1,
                false,
                Some("att_stale"),
                0,
                None,
            )
            .is_err());
        live_mission.workspace_path = Some(other.to_string_lossy().into_owned());
        assert!(runner
            .run_check(&live_mission, &dlg.delegation_id, "exit 0", 1, false)
            .is_err());

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&other);
    }

    #[tokio::test]
    async fn r3_n01_wake_settlement_fails_closed_without_turn_succeeded() {
        let dir = wave1_temp_dir("r3-n01-wake");
        let store = Arc::new(FlintNativeStore::new(dir.clone()));
        let ctx = store.runtime_ctx();
        let coord = store.coordinator();
        let d = coord
            .dispatch_mission(DispatchMissionRequest {
                caller_tier: Some(AgentTier::Chief),
                lead_assistant_id: "coder".to_string(),
                title: "Wake proof test".to_string(),
                ..Default::default()
            })
            .expect("dispatch");
        let dlg = d.delegation.unwrap();
        store
            .super_agent_store()
            .bind_delegation(
                &dlg.delegation_id,
                DelegationBinding {
                    target_workspace_id: "ws",
                    project_workspace_id: None,
                    session_id: "wake-fail-closed",
                    turn_id: "turn-1",
                    engine: "standard",
                    reused_session: false,
                },
            )
            .unwrap();
        assert!(store
            .super_agent_store()
            .defer_delegation_to_waiting_with_binding(
                &dlg.delegation_id,
                "waiting",
                Some("wake"),
                Some(&["job_w1".to_string()]),
                None,
            )
            .unwrap());

        // Timeout/undelivered observation MUST NOT settle as Completed.
        settle_deferred_delegations_for_session(
            &ctx,
            "wake-fail-closed",
            Some(&crate::mcp_orchestration::WakeTurnObservation {
                timed_out: true,
                wake_dispatched: true,
                turn_succeeded: false,
                ..Default::default()
            }),
        );
        let after = store
            .super_agent_store()
            .get_delegation(&dlg.delegation_id)
            .unwrap()
            .unwrap();
        assert_eq!(after.status, DelegationStatus::Failed);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn r3_p1_05_recapture_baseline_clears_stale_snapshot_on_failure() {
        let dir = wave1_temp_dir("r3-p1-05-baseline");
        let store = Arc::new(FlintNativeStore::new(dir.clone()));
        let ctx = store.runtime_ctx();
        let coord = store.coordinator();
        let d = coord
            .dispatch_mission(DispatchMissionRequest {
                caller_tier: Some(AgentTier::Chief),
                lead_assistant_id: "coder".to_string(),
                title: "Stale baseline clear".to_string(),
                ..Default::default()
            })
            .expect("dispatch");
        let dlg = d.delegation.unwrap();
        let fake_snap = GitTreeSnapshot {
            head: Some("deadbeef".to_string()),
            dirty_paths: Default::default(),
        };
        store
            .super_agent_store()
            .set_mission_baseline_snapshot(&d.mission.id, &fake_snap)
            .unwrap();
        ctx.delegation_baselines
            .insert(dlg.delegation_id.clone(), fake_snap);

        // Recapture on a non-git dir MUST clear both memory cache and SQLite baseline.
        let mandate = WorkerMandate {
            goal: "restricted".to_string(),
            readonly: true,
            ..Default::default()
        };
        capture_delegation_write_scope_baseline(
            &ctx,
            &coord,
            &dlg,
            Some(dir.to_str().unwrap()),
            &mandate,
        );
        assert!(!ctx.delegation_baselines.contains_key(&dlg.delegation_id));
        assert!(store
            .super_agent_store()
            .get_mission(&d.mission.id)
            .unwrap()
            .unwrap()
            .baseline_snapshot
            .is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn r3_n05_merge_worktree_rejects_dirty_worker_checkout() {
        let dir = wave1_temp_dir("r3-n05-dirty-wt");
        let repo = dir.join("repo");
        fs::create_dir_all(&repo).unwrap();
        let run_git = |cwd: &Path, args: &[&str]| {
            let st = flint_host_paths::create_command("git")
                .args(args)
                .current_dir(cwd)
                .status()
                .expect("git");
            assert!(st.success(), "git {args:?} failed in {}", cwd.display());
        };
        run_git(&repo, &["init", "-b", "main"]);
        run_git(&repo, &["config", "user.email", "test@flint.local"]);
        run_git(&repo, &["config", "user.name", "Flint Test"]);
        fs::write(repo.join("README.md"), "base\n").unwrap();
        run_git(&repo, &["add", "."]);
        run_git(&repo, &["commit", "-m", "init"]);

        let wt_mgr = DaemonWorktreeManager::new(Some(dir.clone()));
        let handle = wt_mgr
            .create_isolated_worktree(&repo.to_string_lossy(), "wrk_n05", None, Some("n05"))
            .await
            .expect("create worktree");
        let wt_path = Path::new(&handle.worktree_path);
        fs::write(wt_path.join("committed.txt"), "ok\n").unwrap();
        run_git(wt_path, &["add", "committed.txt"]);
        run_git(wt_path, &["commit", "-m", "worker commit"]);

        let executor = DaemonGitMergeExecutor {
            base_dir: Some(dir.clone()),
        };
        let req = MergeRequest {
            approval_id: "apr_n05".to_string(),
            mission_id: "msn_n05".to_string(),
            worker_id: "wrk_n05".to_string(),
            lead_assistant_id: "coder".to_string(),
            item_id: None,
            worktree_id: Some(handle.worktree_id.clone()),
            worktree_path: Some(handle.worktree_path.clone()),
            branch: Some(handle.branch.clone()),
            claim_key: None,
            project_workspace_path: Some(repo.to_string_lossy().into_owned()),
            review: None,
        };
        let review = executor.capture_review(&req).await.expect("capture review");
        // Introduce an uncommitted edit AFTER review capture.
        fs::write(wt_path.join("uncommitted.txt"), "do not lose me\n").unwrap();
        let req_with_review = MergeRequest {
            review: Some(review),
            ..req
        };
        match executor.execute_merge(&req_with_review).await {
            MergeOutcome::NeedsReview { message } => {
                assert!(message.contains("uncommitted"), "unexpected message: {message}");
            }
            other => panic!("expected NeedsReview for dirty worktree, got {other:?}"),
        }
        let _ = wt_mgr
            .cleanup_worktree_with_id(
                &handle.repo_root,
                &handle.worktree_path,
                Some(&handle.branch),
                Some(&handle.worktree_id),
            )
            .await;
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn r4_n01_wake_settlement_rejects_mismatched_expected_turn_id() {
        let dir = wave1_temp_dir("r4-n01-turn-mismatch");
        let store = Arc::new(FlintNativeStore::new(dir.clone()));
        let ctx = store.runtime_ctx();
        let coord = store.coordinator();
        let d = coord
            .dispatch_mission(DispatchMissionRequest {
                caller_tier: Some(AgentTier::Chief),
                lead_assistant_id: "coder".to_string(),
                title: "Wake turn mismatch test".to_string(),
                ..Default::default()
            })
            .expect("dispatch");
        let dlg = d.delegation.unwrap();
        store
            .super_agent_store()
            .bind_delegation(
                &dlg.delegation_id,
                DelegationBinding {
                    target_workspace_id: "ws",
                    project_workspace_id: None,
                    session_id: "wake-turn-mismatch",
                    turn_id: "turn-1",
                    engine: "standard",
                    reused_session: false,
                },
            )
            .unwrap();
        assert!(store
            .super_agent_store()
            .defer_delegation_to_waiting_with_binding(
                &dlg.delegation_id,
                "waiting",
                Some("wake"),
                Some(&["job_b".to_string()]),
                None,
            )
            .unwrap());

        let mismatched = crate::mcp_orchestration::WakeTurnObservation {
            wake_dispatched: true,
            turn_succeeded: true,
            expected_turn_id: Some("turn_B".to_string()),
            turn_id: Some("turn_A".to_string()),
            job_id: Some("job_b".to_string()),
            final_report: Some("wrong turn report".to_string()),
            ..Default::default()
        };
        settle_deferred_delegations_for_session(&ctx, "wake-turn-mismatch", Some(&mismatched));
        let after = store
            .super_agent_store()
            .get_delegation(&dlg.delegation_id)
            .unwrap()
            .unwrap();
        assert_eq!(
            after.status,
            DelegationStatus::Failed,
            "N01: mismatched turn_id must fail closed instead of releasing Completed"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn r5_p0_02_verify_auth_strict_fail_closed_for_ask_deny_missing_and_allow() {
        let dir = wave1_temp_dir("r5-p0-02-auth");
        let store = Arc::new(FlintNativeStore::new(dir.clone()));
        let coord = store.coordinator();
        let dispatched = coord
            .dispatch_mission(DispatchMissionRequest {
                caller_tier: Some(AgentTier::Chief),
                lead_assistant_id: "coder".to_string(),
                title: "Strict ExecShell auth".to_string(),
                workspace_path: Some(dir.to_string_lossy().into_owned()),
                verify_spec: Some(flint_super_agent::MissionVerifySpec {
                    check_commands: vec!["exit 0".to_string(), "git status".to_string()],
                    max_repair_rounds: 1,
                    run_via_bg_job: false,
                }),
                ..Default::default()
            })
            .expect("dispatch");
        let dlg = dispatched.delegation.unwrap();
        let sid = "sess-r5-p0-02";
        store
            .super_agent_store()
            .bind_delegation(
                &dlg.delegation_id,
                DelegationBinding {
                    target_workspace_id: "ws",
                    project_workspace_id: None,
                    session_id: sid,
                    turn_id: "t-r5-p0-02",
                    engine: "standard",
                    reused_session: false,
                },
            )
            .unwrap();
        assert!(store
            .super_agent_store()
            .prepare_verify_attempt(&dispatched.mission.id, &dlg.delegation_id, "att_r5_auth", "waiting")
            .unwrap());
        let live_mission = store
            .super_agent_store()
            .get_mission(&dispatched.mission.id)
            .unwrap()
            .unwrap();
        let runner = DaemonMissionCheckRunner {
            ctx: store.runtime_ctx(),
        };

        // 1. No runtime attached -> MUST fail closed (never default to true).
        let err_no_rt = runner
            .run_check(&live_mission, &dlg.delegation_id, "exit 0", 1, false)
            .expect_err("missing runtime must deny verify execution");
        assert!(
            err_no_rt.to_string().contains("missing runtime or session permission policy"),
            "unexpected error: {err_no_rt}"
        );

        // Attach runtime with live permission broker.
        let roots = FlintStorageRoots::from_test_root(dir.clone());
        let cfg = Arc::new(crate::config::ConfigStore::new(dir.join("config").join("app.json")));
        let ws = Arc::new(crate::workspace::WorkspaceStore::with_roots(roots.clone()));
        let _ = ws.open_path(&dir.to_string_lossy()).await.unwrap();
        let sessions = Arc::new(crate::sessions::SessionStore::with_roots(
            roots.clone(),
            Some(Arc::clone(&ws)),
        ));
        let acp = Arc::new(crate::acp_bridge::DaemonAcpBridge::with_roots(roots));
        let kernel = Arc::new(crate::kernel::DaemonKernelManager::new(
            dir.join("kernel-sessions"),
            cfg,
            Arc::clone(&ws),
            Arc::clone(&sessions),
        ));
        let kernel_ref = Arc::clone(&kernel);
        let broker = kernel_ref.permission_broker();
        store.attach_runtime(kernel, ws, sessions, acp, DaemonEventBus::new(16));
        let runner = DaemonMissionCheckRunner {
            ctx: store.runtime_ctx(),
        };

        // 2. Missing session mode / no grant -> Ask -> MUST fail closed.
        let err_missing_mode = runner
            .run_check(&live_mission, &dlg.delegation_id, "exit 0", 1, false)
            .expect_err("missing session policy must deny verify execution");
        assert!(
            err_missing_mode.to_string().contains("Ask"),
            "unexpected error: {err_missing_mode}"
        );

        // 3. Explicit Ask mode without grant -> MUST fail closed.
        broker.set_session_mode(sid, Some(crate::kernel::DaemonPermissionMode::Ask));
        let err_ask = runner
            .run_check(&live_mission, &dlg.delegation_id, "exit 0", 1, false)
            .expect_err("Ask mode without grant must deny verify execution");
        assert!(err_ask.to_string().contains("Ask"), "unexpected error: {err_ask}");

        // 4. Explicit Ask mode WITH matching Allow grant -> MUST succeed.
        let allow_grant = broker.grant_permission(sid, "ExecShell", Some("exit 0".to_string()), true);
        let ok_grant = runner
            .run_check(&live_mission, &dlg.delegation_id, "exit 0", 1, false)
            .expect("explicit Allow grant must permit verify execution");
        assert!(matches!(ok_grant, MissionCheckLaunchOutcome::Completed(ev) if ev.passed));
        // Unapproved sibling command in Ask mode MUST still be rejected.
        assert!(runner
            .run_check(&live_mission, &dlg.delegation_id, "git status", 1, false)
            .is_err());

        // 5. Explicit Deny grant overrides even FullAccess!
        broker.revoke_permission(sid, Some(&allow_grant.id), None, None);
        broker.set_session_mode(sid, Some(crate::kernel::DaemonPermissionMode::FullAccess));
        broker.grant_permission(sid, "ExecShell", Some("exit 0".to_string()), false);
        let err_deny = runner
            .run_check(&live_mission, &dlg.delegation_id, "exit 0", 1, false)
            .expect_err("explicit Deny grant must override FullAccess");
        assert!(
            err_deny.to_string().contains("Deny"),
            "unexpected error: {err_deny}"
        );

        // 6. ReadOnly mode blocks non-read-only command with Deny.
        broker.revoke_permission(sid, None, None, None);
        broker.set_session_mode(sid, Some(crate::kernel::DaemonPermissionMode::ReadOnly));
        let err_ro = runner
            .run_check(&live_mission, &dlg.delegation_id, "exit 0", 1, false)
            .expect_err("ReadOnly mode must deny mutating/unknown command");
        assert!(
            err_ro.to_string().contains("Deny"),
            "unexpected error: {err_ro}"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn r5_n21_reused_session_stale_cleanup_preserves_new_attempt_tracking() {
        let dir = wave1_temp_dir("r5-n21-reused");
        let store = Arc::new(FlintNativeStore::new(dir.clone()));
        let ctx = store.runtime_ctx();
        let coord = store.coordinator();

        let shared_sid = "sess-reused-r5-n21".to_string();
        let a = coord
            .dispatch_mission(DispatchMissionRequest {
                caller_tier: Some(AgentTier::Chief),
                lead_assistant_id: "coder".to_string(),
                title: "Target A reused session".to_string(),
                target_session_id: Some(shared_sid.clone()),
                session_policy: Some(SessionReusePolicy::Reuse),
                ..Default::default()
            })
            .expect("dispatch A");
        let a_dlg = a.delegation.unwrap();
        store
            .super_agent_store()
            .bind_delegation(
                &a_dlg.delegation_id,
                DelegationBinding {
                    target_workspace_id: "ws",
                    project_workspace_id: None,
                    session_id: &shared_sid,
                    turn_id: "turn-old",
                    engine: "standard",
                    reused_session: true,
                },
            )
            .unwrap();
        assert!(store
            .super_agent_store()
            .prepare_verify_attempt(&a.mission.id, &a_dlg.delegation_id, "att_old", "waiting")
            .unwrap());
        coord
            .transition_delegation(&a_dlg.delegation_id, DelegationStatus::Completed, Some("done"))
            .unwrap();

        let r = coord
            .dispatch_mission(DispatchMissionRequest {
                caller_tier: Some(AgentTier::Chief),
                lead_assistant_id: "reviewer".to_string(),
                title: "Review R".to_string(),
                depends_on_mission_ids: vec![a.mission.id.clone()],
                review_of_mission_id: Some(a.mission.id.clone()),
                on_reject_mission_id: Some(a.mission.id.clone()),
                ..Default::default()
            })
            .expect("dispatch R");

        // Send-back captures old attempt cleanup target (`att_old`) and rotates A to a new attempt.
        let (_res, cleanup) = coord
            .send_back_mission_with_cleanup(SendBackMissionRequest {
                mission_id: r.mission.id.clone(),
                reason: "rework".into(),
            })
            .unwrap();
        let a_new_attempt = store
            .super_agent_store()
            .get_mission(&a.mission.id)
            .unwrap()
            .unwrap()
            .verify_attempt_id;
        assert_ne!(a_new_attempt.as_deref(), Some("att_old"));

        // Simulate concurrent schedule() claiming A (status=Starting, turn_id=None) and
        // pre-registering the SAME reused session `shared_sid` under the NEW attempt.
        let claimed = coord.claim_runnable_delegations().unwrap();
        assert!(claimed.iter().any(|(d, _, _)| d.delegation_id == a_dlg.delegation_id));
        ctx.tracked_delegation_attempts.insert(
            a_dlg.delegation_id.clone(),
            (shared_sid.clone(), a_new_attempt.clone()),
        );
        ctx.tracked_delegation_sessions
            .insert(a_dlg.delegation_id.clone(), shared_sid.clone());
        ctx.delegation_mandates
            .insert(a_dlg.delegation_id.clone(), (None, WorkerMandate::default()));

        // Now the stale cleanup from `att_old` runs; it MUST leave the new attempt intact!
        cleanup_attempt_targets_from_ctx(&ctx, &cleanup, "stale send-back cleanup").await;

        assert_eq!(
            ctx.tracked_delegation_sessions
                .get(&a_dlg.delegation_id)
                .map(|e| e.value().clone())
                .as_deref(),
            Some(shared_sid.as_str()),
            "N21: stale cleanup must NOT delete the new attempt's reused-session registration"
        );
        assert_eq!(
            ctx.tracked_delegation_attempts
                .get(&a_dlg.delegation_id)
                .map(|e| e.value().clone()),
            Some((shared_sid, a_new_attempt)),
            "N21: stale cleanup must NOT delete the new attempt's generation entry"
        );
        assert!(
            ctx.delegation_mandates.contains_key(&a_dlg.delegation_id),
            "N21: stale cleanup must NOT wipe the new attempt's mandate cache"
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
