use serde::{Deserialize, Serialize};
use serde_json::Value;

/// JSON-RPC 2.0 version constant.
pub const JSONRPC_VERSION: &str = "2.0";

/// JSON-RPC notification method name for server-pushed mobile events.
pub const MOBILE_EVENT_METHOD: &str = "mobile.event";

/// Canonical `mobile/v1` JSON-RPC method name constants (14 MVP methods).
pub mod methods {
    pub const MOBILE_HOST_STATUS: &str = "mobile.host.status";
    pub const MOBILE_EVENTS_SYNC: &str = "mobile.events.sync";
    pub const MOBILE_ASSISTANTS_LIST: &str = "mobile.assistants.list";
    pub const MOBILE_SESSIONS_LIST: &str = "mobile.sessions.list";
    pub const MOBILE_SESSION_HISTORY: &str = "mobile.session.history";
    pub const MOBILE_CHAT_SEND: &str = "mobile.chat.send";
    pub const MOBILE_CHAT_ABORT: &str = "mobile.chat.abort";
    pub const MOBILE_SESSION_SUBSCRIBE: &str = "mobile.session.subscribe";
    pub const MOBILE_APPROVALS_LIST: &str = "mobile.approvals.list";
    pub const MOBILE_APPROVALS_RESOLVE: &str = "mobile.approvals.resolve";
    pub const MOBILE_COCKPIT_OVERVIEW: &str = "mobile.cockpit.overview";
    pub const MOBILE_JOB_DETAIL: &str = "mobile.job.detail";
    pub const MOBILE_JOB_ACTION: &str = "mobile.job.action";
    pub const MOBILE_ALERT_DISMISS: &str = "mobile.alert.dismiss";
}

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 Envelopes
// ---------------------------------------------------------------------------

/// JSON-RPC 2.0 request/response identifier.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RpcId {
    String(String),
    Number(i64),
}

impl From<&str> for RpcId {
    fn from(value: &str) -> Self {
        Self::String(value.to_string())
    }
}

impl From<String> for RpcId {
    fn from(value: String) -> Self {
        Self::String(value)
    }
}

impl From<i64> for RpcId {
    fn from(value: i64) -> Self {
        Self::Number(value)
    }
}

/// JSON-RPC 2.0 request message.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JsonRpcRequest {
    pub jsonrpc: String,
    pub id: RpcId,
    pub method: String,
    #[serde(default = "default_empty_object")]
    pub params: Value,
}

fn default_empty_object() -> Value {
    Value::Object(serde_json::Map::new())
}

impl JsonRpcRequest {
    /// Construct a JSON-RPC 2.0 request with serializable parameters.
    pub fn new<P: Serialize>(
        id: impl Into<RpcId>,
        method: impl Into<String>,
        params: &P,
    ) -> Result<Self, serde_json::Error> {
        Ok(Self {
            jsonrpc: JSONRPC_VERSION.to_string(),
            id: id.into(),
            method: method.into(),
            params: serde_json::to_value(params)?,
        })
    }

    /// Construct a JSON-RPC 2.0 request with empty `{}` parameters.
    pub fn with_empty_params(id: impl Into<RpcId>, method: impl Into<String>) -> Self {
        Self {
            jsonrpc: JSONRPC_VERSION.to_string(),
            id: id.into(),
            method: method.into(),
            params: default_empty_object(),
        }
    }
}

/// JSON-RPC 2.0 error object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JsonRpcError {
    pub code: i64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl JsonRpcError {
    pub fn new(code: i64, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            data: None,
        }
    }

    pub fn with_data(code: i64, message: impl Into<String>, data: Value) -> Self {
        Self {
            code,
            message: message.into(),
            data: Some(data),
        }
    }
}

/// JSON-RPC 2.0 response message.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JsonRpcResponse {
    pub jsonrpc: String,
    pub id: RpcId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<JsonRpcError>,
}

impl JsonRpcResponse {
    /// Construct a successful JSON-RPC 2.0 response.
    pub fn ok<R: Serialize>(id: RpcId, result: &R) -> Result<Self, serde_json::Error> {
        Ok(Self {
            jsonrpc: JSONRPC_VERSION.to_string(),
            id,
            result: Some(serde_json::to_value(result)?),
            error: None,
        })
    }

    /// Construct an error JSON-RPC 2.0 response.
    pub fn err(id: RpcId, code: i64, message: impl Into<String>) -> Self {
        Self {
            jsonrpc: JSONRPC_VERSION.to_string(),
            id,
            result: None,
            error: Some(JsonRpcError::new(code, message)),
        }
    }
}

/// JSON-RPC 2.0 server notification for `mobile.event`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JsonRpcEventNotification {
    pub jsonrpc: String,
    pub method: String,
    pub params: MobileEventEnvelope,
}

impl JsonRpcEventNotification {
    pub fn new(event: MobileEventEnvelope) -> Self {
        Self {
            jsonrpc: JSONRPC_VERSION.to_string(),
            method: MOBILE_EVENT_METHOD.to_string(),
            params: event,
        }
    }
}

/// Unified decrypted JSON-RPC 2.0 message carried inside `EncryptedEnvelope`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum JsonRpcMessage {
    Request(JsonRpcRequest),
    Response(JsonRpcResponse),
    Event(JsonRpcEventNotification),
}

// ---------------------------------------------------------------------------
// 5 MVP Events
// ---------------------------------------------------------------------------

/// Event kinds delivered via `mobile.event` notifications and `mobile.events.sync`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum MobileEventKind {
    #[serde(rename = "mobile.chat.delta")]
    ChatDelta,
    #[serde(rename = "mobile.chat.turn_state")]
    ChatTurnState,
    #[serde(rename = "mobile.approval.changed")]
    ApprovalChanged,
    #[serde(rename = "mobile.cockpit.updated")]
    CockpitUpdated,
    #[serde(rename = "mobile.host.heartbeat")]
    HostHeartbeat,
}

/// Sequenced event envelope carried inside `mobile.event` notifications and sync batches.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileEventEnvelope {
    pub seq: u64,
    pub epoch: i64,
    pub event: MobileEventKind,
    pub payload: Value,
}

impl MobileEventEnvelope {
    pub fn new<P: Serialize>(
        seq: u64,
        epoch: i64,
        event: MobileEventKind,
        payload: &P,
    ) -> Result<Self, serde_json::Error> {
        Ok(Self {
            seq,
            epoch,
            event,
            payload: serde_json::to_value(payload)?,
        })
    }
}

/// Payload for `mobile.chat.delta`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileChatDeltaEvent {
    pub assistant_id: String,
    pub session_id: String,
    pub turn_id: String,
    pub delta: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
}

/// Payload for `mobile.chat.turn_state`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileChatTurnStateEvent {
    pub assistant_id: String,
    pub session_id: String,
    pub turn_id: String,
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Payload for `mobile.approval.changed`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileApprovalChangedEvent {
    pub action: String,
    pub approval: MobileApprovalItem,
    pub pending_count: u32,
}

/// Payload for `mobile.cockpit.updated`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileCockpitUpdatedEvent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_missions: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub running_jobs: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_approvals: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alerts_count: Option<u32>,
    pub updated_at: i64,
}

/// Payload for `mobile.host.heartbeat`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileHostHeartbeatEvent {
    pub host_id: String,
    pub epoch: i64,
    pub latest_seq: u64,
    pub ts: i64,
}

// ---------------------------------------------------------------------------
// Domain Summary Types
// ---------------------------------------------------------------------------

/// Summary of an L1 assistant shown in the mobile assistant list and cockpit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileAssistantSummary {
    pub assistant_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub emoji: Option<String>,
    #[serde(default)]
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_session_id: Option<String>,
    #[serde(default)]
    pub unread_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<i64>,
}

/// Summary of an assistant chat session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSessionSummary {
    pub session_id: String,
    pub assistant_id: String,
    pub title: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub turn_count: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_message_preview: Option<String>,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
}

/// Compact summary of a tool call inside a chat turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileToolCallSummary {
    pub id: String,
    pub name: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
}

/// A single turn in mobile chat history.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileChatTurn {
    pub turn_id: String,
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tool_calls: Vec<MobileToolCallSummary>,
}

/// User approval decision for `mobile.approvals.resolve`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalDecision {
    AllowOnce,
    AllowSession,
    Deny,
}

/// Approval item exposed to the mobile client.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileApprovalItem {
    pub approval_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assistant_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub kind: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub risk_level: Option<String>,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<ApprovalDecision>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// Background job or worker kind for `mobile.job.detail` and `mobile.job.action`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MobileJobKind {
    BgJob,
    Worker,
}

/// Action supported by `mobile.job.action`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MobileJobAction {
    Cancel,
    Stop,
    Dismiss,
    Send,
}

/// Mission summary inside `mobile.cockpit.overview`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileCockpitMission {
    pub mission_id: String,
    pub title: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lead_assistant_id: Option<String>,
    #[serde(default)]
    pub updated_at: i64,
}

/// Background job or worker summary inside `mobile.cockpit.overview`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileJobSummary {
    pub id: String,
    pub kind: MobileJobKind,
    pub title: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(default)]
    pub updated_at: i64,
}

/// Alert item inside `mobile.cockpit.overview`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileCockpitAlert {
    pub alert_id: String,
    pub kind: String,
    #[serde(default)]
    pub severity: String,
    pub title: String,
    pub message: String,
    #[serde(default)]
    pub created_at: i64,
}

// ---------------------------------------------------------------------------
// 14 MVP Methods: Params & Results
// ---------------------------------------------------------------------------

/// 1. `mobile.host.status` params (empty).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileHostStatusParams {}

/// 1. `mobile.host.status` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileHostStatusResult {
    pub host_id: String,
    pub host_name: String,
    pub daemon_version: String,
    pub active_assistants: u32,
    pub pending_approvals: u32,
    pub running_jobs: u32,
    pub epoch: i64,
    pub latest_seq: u64,
}

/// 2. `mobile.events.sync` params.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileEventsSyncParams {
    pub after_seq: u64,
    pub epoch: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

/// 2. `mobile.events.sync` result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileEventsSyncResult {
    pub epoch: i64,
    pub latest_seq: u64,
    pub truncated: bool,
    pub events: Vec<MobileEventEnvelope>,
}

/// 3. `mobile.assistants.list` params (empty).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileAssistantsListParams {}

/// 3. `mobile.assistants.list` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileAssistantsListResult {
    pub assistants: Vec<MobileAssistantSummary>,
}

/// 4. `mobile.sessions.list` params.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSessionsListParams {
    pub assistant_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

/// 4. `mobile.sessions.list` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSessionsListResult {
    pub sessions: Vec<MobileSessionSummary>,
}

/// 5. `mobile.session.history` params.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSessionHistoryParams {
    pub assistant_id: String,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
}

/// 5. `mobile.session.history` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSessionHistoryResult {
    pub session_id: String,
    pub turns: Vec<MobileChatTurn>,
    pub has_more: bool,
}

/// 6. `mobile.chat.send` params.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileChatSendParams {
    pub assistant_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
}

/// 6. `mobile.chat.send` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileChatSendResult {
    pub session_id: String,
    pub turn_id: String,
    pub queued: bool,
}

/// 7. `mobile.chat.abort` params.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileChatAbortParams {
    pub assistant_id: String,
    pub session_id: String,
}

/// 7. `mobile.chat.abort` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileChatAbortResult {
    pub aborted: bool,
}

/// 8. `mobile.session.subscribe` params.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSessionSubscribeParams {
    pub assistant_id: String,
    #[serde(default)]
    pub session_id: Option<String>,
}

/// 8. `mobile.session.subscribe` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSessionSubscribeResult {
    pub subscribed: bool,
    pub latest_seq: u64,
    pub epoch: i64,
}

/// 9. `mobile.approvals.list` params.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileApprovalsListParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_resolved: Option<bool>,
}

/// 9. `mobile.approvals.list` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileApprovalsListResult {
    pub pending: Vec<MobileApprovalItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recent_resolved: Option<Vec<MobileApprovalItem>>,
}

/// 10. `mobile.approvals.resolve` params.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileApprovalsResolveParams {
    pub approval_id: String,
    pub decision: ApprovalDecision,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// 10. `mobile.approvals.resolve` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileApprovalsResolveResult {
    pub ok: bool,
    pub approval_id: String,
}

/// 11. `mobile.cockpit.overview` params (empty).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileCockpitOverviewParams {}

/// 11. `mobile.cockpit.overview` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileCockpitOverviewResult {
    pub missions: Vec<MobileCockpitMission>,
    pub assistants: Vec<MobileAssistantSummary>,
    pub bg_jobs: Vec<MobileJobSummary>,
    pub workers: Vec<MobileJobSummary>,
    pub alerts: Vec<MobileCockpitAlert>,
    pub updated_at: i64,
}

/// 12. `mobile.job.detail` params.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileJobDetailParams {
    pub kind: MobileJobKind,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tail_lines: Option<u32>,
}

/// 12. `mobile.job.detail` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileJobDetailResult {
    pub id: String,
    pub kind: MobileJobKind,
    pub title: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    pub log_tail: Vec<String>,
    pub updated_at: i64,
}

/// 13. `mobile.job.action` params.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileJobActionParams {
    pub kind: MobileJobKind,
    pub id: String,
    pub action: MobileJobAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// 13. `mobile.job.action` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileJobActionResult {
    pub ok: bool,
}

/// 14. `mobile.alert.dismiss` params.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileAlertDismissParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alert_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dismiss_all: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_patrol: Option<bool>,
}

/// 14. `mobile.alert.dismiss` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileAlertDismissResult {
    pub ok: bool,
}
