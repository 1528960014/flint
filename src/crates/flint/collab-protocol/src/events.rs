use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::COLLAB_PROTOCOL_VERSION;

/// Four-tier authorization boundary for external peers driving a locally mounted agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RoomAccessTier {
    /// L0: Observe only — external peers cannot trigger this host's AI agent.
    #[default]
    Observe,
    /// L1: Read-only — Q&A, code explanation, review, read-only tools & room-isolated memory.
    ReadOnly,
    /// L2: Sandbox write — Phase 2 isolated managed worktree + whitelisted build/test.
    SandboxWrite,
    /// L3: Privileged with owner-only approval — Phase 3 gated high-risk actions.
    PrivilegedWithApproval,
}

impl RoomAccessTier {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Observe => "observe",
            Self::ReadOnly => "read_only",
            Self::SandboxWrite => "sandbox_write",
            Self::PrivilegedWithApproval => "privileged_with_approval",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "observe" | "l0" => Some(Self::Observe),
            "read_only" | "readonly" | "l1" => Some(Self::ReadOnly),
            "sandbox_write" | "sandboxwrite" | "l2" => Some(Self::SandboxWrite),
            "privileged_with_approval" | "privileged" | "l3" => Some(Self::PrivilegedWithApproval),
            _ => None,
        }
    }

    /// True if external peers may wake the locally mounted agent via explicit `@mention`.
    pub fn allows_agent_trigger(self) -> bool {
        !matches!(self, Self::Observe)
    }

    /// True if workspace mutation tools (within managed worktree) are permitted.
    pub fn allows_sandbox_write(self) -> bool {
        matches!(self, Self::SandboxWrite | Self::PrivilegedWithApproval)
    }

    /// True if privileged operations may request owner-only approval instead of immediate deny.
    pub fn allows_owner_approved_privilege(self) -> bool {
        matches!(self, Self::PrivilegedWithApproval)
    }
}

/// Role of a human principal inside a Collab Room.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemberRole {
    Owner,
    Admin,
    #[default]
    Member,
}

impl MemberRole {
    pub fn can_manage_members(self) -> bool {
        matches!(self, Self::Owner | Self::Admin)
    }
}

/// Runtime availability status of a mounted agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentStatus {
    #[default]
    Idle,
    Busy,
    Offline,
    Paused,
}

/// Sender role of a chat message.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SenderRole {
    #[default]
    Human,
    Agent,
    System,
}

/// Built-in mounted agent engine types.
pub const ENGINE_TYPE_STANDARD: &str = "standard";
pub const ENGINE_TYPE_DOT_WEBHOOK: &str = "dot_webhook";
/// Phase 2 engine type: native ACP (Agent Client Protocol) clients driven by the host daemon.
pub const ENGINE_TYPE_ACP: &str = "acp";

/// Canonical switchable role presets for mounted Dot / external agents.
pub const DOT_ROLE_BUILDER: &str = "builder";
pub const DOT_ROLE_REVIEWER: &str = "reviewer";
pub const DOT_ROLE_GENERAL: &str = "general";

/// Descriptor for an L1 assistant mounted into a Collab Room by its owner host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MountedAgentInfo {
    /// Canonical room-scoped agent ID (`"<principal_short>:<assistant_id>"`).
    pub room_agent_id: String,
    pub principal_id: String,
    pub assistant_id: String,
    pub display_name: String,
    #[serde(default = "default_engine_type")]
    pub engine_type: String,
    #[serde(default)]
    pub role_tags: Vec<String>,
    #[serde(default)]
    pub access_tier: RoomAccessTier,
    #[serde(default)]
    pub offline_access_tier: RoomAccessTier,
    #[serde(default)]
    pub status: AgentStatus,
    /// Arbitration priority when multiple hosts of the same principal are online.
    #[serde(default = "default_priority")]
    pub priority: u32,
    /// Optional explicit permission for read-only Project memory (default false).
    #[serde(default)]
    pub allow_project_memory_read: bool,
    /// Optional switchable role preset (`"builder"` | `"reviewer"` | `"general"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role_preset: Option<String>,
    /// Optional local endpoint slug for `dot_webhook` mounted assistants (e.g. `"dot1"`).
    /// SECURITY: Strictly a short opaque identifier — NEVER a URL, secret, or host path!
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint_slug: Option<String>,
    /// Phase 2: opaque ACP client id for `acp` engine agents (never a secret).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acp_client_id: Option<String>,
    /// Phase 2: advertised agent capabilities (e.g. `"macos-arm64"`, `"gpu05-gate"`, `"electron-build"`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub capabilities: Vec<String>,
    /// Phase 2: same-owner multi-host self-use trust mode. When `true` the host may skip the
    /// external untrusted peer prompt wrapping for this agent's own messages. NEVER set for
    /// third-party peers; path traversal & worktree boundary validation always stay enforced.
    #[serde(default)]
    pub self_owned_trusted: bool,
}

impl MountedAgentInfo {
    /// Returns true if this mounted agent routes through the native Dot Webhook bridge.
    pub fn is_dot_webhook(&self) -> bool {
        self.engine_type.eq_ignore_ascii_case(ENGINE_TYPE_DOT_WEBHOOK)
    }

    /// Returns true if this mounted agent is driven through the native ACP client bridge.
    pub fn is_acp(&self) -> bool {
        self.engine_type.eq_ignore_ascii_case(ENGINE_TYPE_ACP)
    }

    /// Normalize a role preset string to one of `"builder"`, `"reviewer"`, or `"general"`.
    pub fn normalize_role_preset(raw: &str) -> Option<&'static str> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "builder" => Some(DOT_ROLE_BUILDER),
            "reviewer" => Some(DOT_ROLE_REVIEWER),
            "general" => Some(DOT_ROLE_GENERAL),
            _ => None,
        }
    }

    /// Validate that an endpoint slug is a safe opaque identifier (`[A-Za-z0-9][A-Za-z0-9_-]{0,47}`).
    /// Rejects URLs, paths, secrets with special delimiters, and empty/overlong values.
    pub fn validate_endpoint_slug(raw: &str) -> bool {
        let s = raw.trim();
        if s.is_empty() || s.len() > 48 {
            return false;
        }
        let mut bytes = s.bytes();
        let Some(first) = bytes.next() else {
            return false;
        };
        if !first.is_ascii_alphanumeric() {
            return false;
        }
        bytes.all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    }
}

fn default_engine_type() -> String {
    "standard".to_string()
}

fn default_priority() -> u32 {
    100
}

/// Explicit `@mention` target carried inside a `chat.message` event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MentionTarget {
    pub room_agent_id: String,
    #[serde(default)]
    pub principal_id: Option<String>,
    #[serde(default)]
    pub display_name: Option<String>,
}

/// Shared Git Remote collaboration branch reference (Phase 1 metadata contract).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBranchRef {
    pub principal_id: String,
    pub branch: String,
    #[serde(default)]
    pub last_commit_sha: Option<String>,
}

/// Shared Git Remote collaboration metadata stored in `room.meta` (Decision #2).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCollabMetadata {
    #[serde(default)]
    pub remote_name: Option<String>,
    #[serde(default)]
    pub remote_url_hint: Option<String>,
    #[serde(default)]
    pub branch_prefix: String,
    #[serde(default)]
    pub default_branch: Option<String>,
    #[serde(default)]
    pub branches: Vec<GitBranchRef>,
}

/// Phase 2 room playbook: repo guide files + shared rules injected into agent prompts.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomPlaybook {
    /// Relative POSIX paths inside the shared repo that agents should read first.
    #[serde(default)]
    pub repo_guide_paths: Vec<String>,
    /// Shared room rules markdown injected into every agent invocation.
    #[serde(default)]
    pub shared_rules_markdown: String,
}

/// `room.meta` event payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomMetaPayload {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub project_slug: Option<String>,
    #[serde(default)]
    pub git_collab: Option<GitCollabMetadata>,
    /// Phase 2 room playbook (backward compatible: absent in older payloads).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub playbook: Option<RoomPlaybook>,
}

/// Action kind for `member.update`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemberUpdateAction {
    Joined,
    Updated,
    Removed,
    Rekeyed,
}

/// `member.update` event payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberUpdatePayload {
    pub action: MemberUpdateAction,
    pub device_id: String,
    #[serde(default)]
    pub principal_id: Option<String>,
    #[serde(default)]
    pub x25519_pub: Option<String>,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub role: MemberRole,
    #[serde(default)]
    pub new_epoch: Option<u64>,
    #[serde(default)]
    pub mounted_agents: Vec<MountedAgentInfo>,
}

/// `chat.message` event payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessagePayload {
    #[serde(default)]
    pub thread_id: Option<String>,
    pub body_markdown: String,
    #[serde(default)]
    pub mentions: Vec<MentionTarget>,
    #[serde(default)]
    pub reply_to_event_id: Option<String>,
    #[serde(default)]
    pub sender_role: SenderRole,
    #[serde(default)]
    pub sender_agent_id: Option<String>,
    #[serde(default)]
    pub sender_display_name: Option<String>,
}

/// `artifact.ref` event payload (Phase 1 shared Git Remote branch/commit references).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactRefPayload {
    #[serde(default)]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub git_remote_ref: Option<String>,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub commit_sha: Option<String>,
    #[serde(default)]
    pub diff_stats: Option<String>,
    #[serde(default)]
    pub summary: String,
    /// Relative POSIX file paths touched (never OS absolute paths).
    #[serde(default)]
    pub relative_paths: Vec<String>,
    /// Phase 2: `room_agent_id` of the mounted agent that produced this artifact.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_agent_id: Option<String>,
}

/// Forward-compatible `item.op` action (Phase 2 shared item board).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ItemOpAction {
    Add,
    Assign,
    Status,
    Comment,
    Close,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemOpPayload {
    pub action: ItemOpAction,
    pub item_id: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub assignee: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
}

/// Forward-compatible `handoff.dispatch` payload (Phase 2 Autopilot).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffDispatchPayload {
    pub handoff_id: String,
    pub autopilot_run_id: String,
    pub hop_index: u32,
    pub target_agent_id: String,
    pub objective: String,
    #[serde(default)]
    pub expected_action: String,
    #[serde(default)]
    pub done_criteria: Vec<String>,
    #[serde(default)]
    pub summary: String,
    /// Phase 2: artifact event ids / refs produced so far for this handoff chain.
    #[serde(default)]
    pub artifact_refs: Vec<String>,
    /// Phase 2: true when initiated manually by a user/UI action (does not advance an active
    /// Autopilot run's hop/stagnation counters or trigger its circuit breakers).
    #[serde(default)]
    pub is_manual: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HandoffAckStatus {
    Claimed,
    Completed,
    Rejected,
    Yielded,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffAckPayload {
    pub handoff_id: String,
    pub status: HandoffAckStatus,
    #[serde(default)]
    pub note: Option<String>,
}

/// Sanitized approval notice broadcast when a host blocks a privileged action for owner approval.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalNoticePayload {
    pub approval_id: String,
    pub owner_principal_id: String,
    pub room_agent_id: String,
    pub summary: String,
    #[serde(default)]
    pub resolved: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AutopilotAction {
    Start,
    Pause,
    Resume,
    Stop,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutopilotControlPayload {
    pub autopilot_run_id: String,
    pub action: AutopilotAction,
    #[serde(default)]
    pub max_handoff_hops: Option<u32>,
    #[serde(default)]
    pub goal: Option<String>,
}

fn default_schema_version() -> u32 {
    COLLAB_PROTOCOL_VERSION
}

/// Decrypted versioned room event payload.
///
/// Unknown event kinds from newer clients deserialize into `Unknown` via
/// `RoomEventPayload::from_json_tolerant` so older hosts never drop or corrupt ledger rows.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomEventPayload {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    pub kind: String,
    #[serde(default)]
    pub data: Value,
}

impl RoomEventPayload {
    pub const KIND_ROOM_META: &'static str = "room.meta";
    pub const KIND_MEMBER_UPDATE: &'static str = "member.update";
    pub const KIND_CHAT_MESSAGE: &'static str = "chat.message";
    pub const KIND_ARTIFACT_REF: &'static str = "artifact.ref";
    pub const KIND_ITEM_OP: &'static str = "item.op";
    pub const KIND_HANDOFF_DISPATCH: &'static str = "handoff.dispatch";
    pub const KIND_HANDOFF_ACK: &'static str = "handoff.ack";
    pub const KIND_APPROVAL_NOTICE: &'static str = "approval.notice";
    pub const KIND_AUTOPILOT_CONTROL: &'static str = "autopilot.control";

    pub fn room_meta(payload: RoomMetaPayload) -> Result<Self, serde_json::Error> {
        Ok(Self {
            schema_version: COLLAB_PROTOCOL_VERSION,
            kind: Self::KIND_ROOM_META.to_string(),
            data: serde_json::to_value(payload)?,
        })
    }

    pub fn member_update(payload: MemberUpdatePayload) -> Result<Self, serde_json::Error> {
        Ok(Self {
            schema_version: COLLAB_PROTOCOL_VERSION,
            kind: Self::KIND_MEMBER_UPDATE.to_string(),
            data: serde_json::to_value(payload)?,
        })
    }

    pub fn chat_message(payload: ChatMessagePayload) -> Result<Self, serde_json::Error> {
        Ok(Self {
            schema_version: COLLAB_PROTOCOL_VERSION,
            kind: Self::KIND_CHAT_MESSAGE.to_string(),
            data: serde_json::to_value(payload)?,
        })
    }

    pub fn artifact_ref(payload: ArtifactRefPayload) -> Result<Self, serde_json::Error> {
        Ok(Self {
            schema_version: COLLAB_PROTOCOL_VERSION,
            kind: Self::KIND_ARTIFACT_REF.to_string(),
            data: serde_json::to_value(payload)?,
        })
    }

    pub fn item_op(payload: ItemOpPayload) -> Result<Self, serde_json::Error> {
        Ok(Self {
            schema_version: COLLAB_PROTOCOL_VERSION,
            kind: Self::KIND_ITEM_OP.to_string(),
            data: serde_json::to_value(payload)?,
        })
    }

    pub fn handoff_dispatch(payload: HandoffDispatchPayload) -> Result<Self, serde_json::Error> {
        Ok(Self {
            schema_version: COLLAB_PROTOCOL_VERSION,
            kind: Self::KIND_HANDOFF_DISPATCH.to_string(),
            data: serde_json::to_value(payload)?,
        })
    }

    pub fn handoff_ack(payload: HandoffAckPayload) -> Result<Self, serde_json::Error> {
        Ok(Self {
            schema_version: COLLAB_PROTOCOL_VERSION,
            kind: Self::KIND_HANDOFF_ACK.to_string(),
            data: serde_json::to_value(payload)?,
        })
    }

    pub fn autopilot_control(payload: AutopilotControlPayload) -> Result<Self, serde_json::Error> {
        Ok(Self {
            schema_version: COLLAB_PROTOCOL_VERSION,
            kind: Self::KIND_AUTOPILOT_CONTROL.to_string(),
            data: serde_json::to_value(payload)?,
        })
    }

    pub fn approval_notice(payload: ApprovalNoticePayload) -> Result<Self, serde_json::Error> {
        Ok(Self {
            schema_version: COLLAB_PROTOCOL_VERSION,
            kind: Self::KIND_APPROVAL_NOTICE.to_string(),
            data: serde_json::to_value(payload)?,
        })
    }

    pub fn as_room_meta(&self) -> Option<RoomMetaPayload> {
        (self.kind == Self::KIND_ROOM_META)
            .then(|| serde_json::from_value(self.data.clone()).ok())
            .flatten()
    }

    pub fn as_member_update(&self) -> Option<MemberUpdatePayload> {
        (self.kind == Self::KIND_MEMBER_UPDATE)
            .then(|| serde_json::from_value(self.data.clone()).ok())
            .flatten()
    }

    pub fn as_chat_message(&self) -> Option<ChatMessagePayload> {
        (self.kind == Self::KIND_CHAT_MESSAGE)
            .then(|| serde_json::from_value(self.data.clone()).ok())
            .flatten()
    }

    pub fn as_artifact_ref(&self) -> Option<ArtifactRefPayload> {
        (self.kind == Self::KIND_ARTIFACT_REF)
            .then(|| serde_json::from_value(self.data.clone()).ok())
            .flatten()
    }

    pub fn as_item_op(&self) -> Option<ItemOpPayload> {
        (self.kind == Self::KIND_ITEM_OP)
            .then(|| serde_json::from_value(self.data.clone()).ok())
            .flatten()
    }

    pub fn as_handoff_dispatch(&self) -> Option<HandoffDispatchPayload> {
        (self.kind == Self::KIND_HANDOFF_DISPATCH)
            .then(|| serde_json::from_value(self.data.clone()).ok())
            .flatten()
    }

    pub fn as_handoff_ack(&self) -> Option<HandoffAckPayload> {
        (self.kind == Self::KIND_HANDOFF_ACK)
            .then(|| serde_json::from_value(self.data.clone()).ok())
            .flatten()
    }

    pub fn as_autopilot_control(&self) -> Option<AutopilotControlPayload> {
        (self.kind == Self::KIND_AUTOPILOT_CONTROL)
            .then(|| serde_json::from_value(self.data.clone()).ok())
            .flatten()
    }

    pub fn as_approval_notice(&self) -> Option<ApprovalNoticePayload> {
        (self.kind == Self::KIND_APPROVAL_NOTICE)
            .then(|| serde_json::from_value(self.data.clone()).ok())
            .flatten()
    }

    pub fn is_known_kind(&self) -> bool {
        matches!(
            self.kind.as_str(),
            Self::KIND_ROOM_META
                | Self::KIND_MEMBER_UPDATE
                | Self::KIND_CHAT_MESSAGE
                | Self::KIND_ARTIFACT_REF
                | Self::KIND_ITEM_OP
                | Self::KIND_HANDOFF_DISPATCH
                | Self::KIND_HANDOFF_ACK
                | Self::KIND_APPROVAL_NOTICE
                | Self::KIND_AUTOPILOT_CONTROL
        )
    }

    /// True only when both `schema_version` and `kind` are understood by this host (P2-03).
    /// Events with unknown future `schema_version` are persisted raw in the ledger as degraded
    /// without executing membership/metadata projections or `@mention` side effects.
    pub fn is_supported_for_projection(&self) -> bool {
        self.schema_version == COLLAB_PROTOCOL_VERSION && self.is_known_kind()
    }
}
