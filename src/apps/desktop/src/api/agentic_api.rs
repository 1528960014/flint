//! Agentic API

use log::{debug, warn};
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;
use tauri::{AppHandle, State};

use crate::api::app_state::AppState;
use crate::api::session_storage_path::desktop_session_storage_root;
use crate::kernel_host::{
    DesktopKernelManager, EngineRoute, EnvEngineOverride, OpenKernelSessionRequest,
    RouteDecisionInput, SessionEngineRouter, TurnStartMetadata,
};
use crate::runtime::{
    DesktopRuntimeContext, DesktopSessionApplicationError, DesktopSessionHeader,
    DesktopSessionScopeRequest,
};
use crate::startup_trace::DesktopStartupTrace;
use openbitfun_agent_runtime::deep_review::sanitize_focused_review_public_metadata;
use openbitfun_agent_runtime::sdk::{
    AgentDialogSteerRequest, AgentDialogTurnExecution, AgentDialogTurnRecoveryOutcome,
    AgentDialogTurnRecoveryRequest, AgentDialogTurnRequest, AgentInputAttachment,
    AgentSessionCreateResult, AgentSessionModeUpdateRequest, AgentSessionModelSelection,
    AgentSessionModelSelectionUpdateRequest, AgentSessionModelUpdateRequest, AgentSubmissionSource,
    AgentTurnCancellationRequest, AgentTurnInterruptionRequest, DialogSteerOutcome,
    PermissionAuditRecord, PermissionGrant, PermissionGrantKey, PermissionReply, PermissionRequest,
    RuntimeError, SessionEventBackfill, SessionEventProjectionSnapshot, SessionInteractionSnapshot,
};
use crate::kernel_host::agent_catalog::AgentSource;
use openbitfun_agent_runtime::deep_review::{
    apply_deep_review_queue_control, default_review_team_definition, DeepReviewQueueControlAction,
    ReviewTeamDefinition,
};
use openbitfun_core::service::host_bridges::ImageContextData;
use openbitfun_core::service::host_bridges::image_context::get_image_context;
use tool_runtime::background_command_output::{
    background_command_output_capture, BackgroundCommandOutputStatus,
    ListBackgroundCommandOutputRequest, ListBackgroundCommandOutputResponse,
    ReadBackgroundCommandOutputRequest as CoreReadBackgroundCommandOutputRequest,
    ReadBackgroundCommandOutputResponse,
};
use openbitfun_core::service::config::project_permission_store::{
    deserialize_project_permission_config, permission_project_id_for_workspace_identity,
    project_permission_file_path, project_permission_file_path_for_remote, ProjectPermissionConfig,
};
use openbitfun_core::service::session::{
    DialogTurnData, SessionContextUsage, SessionMemoryMode, SessionMetadata, SessionRelationship,
    SessionRelationshipKind, SessionTurnCatalog, SessionTurnWindowResponse,
};
use openbitfun_core::service::workspace::WorkspaceKind;
use openbitfun_core::service::workspace::{WorkspaceActivityMode, WorkspaceCreateOptions};
use openbitfun_core::service::worktree::{
    WorktreeCreateRequest, WorktreeListRequest, WorktreeService,
};
use openbitfun_core_types::{
    SessionExecutionTarget, SessionExecutionTargetKind, SessionExecutionTargetRequest, SessionKind,
    WorktreeError, WorktreeErrorCode,
};
use openbitfun_product_domains::tool_permissions::PermissionRule;
use openbitfun_runtime_ports::{
    DialogSubmissionPolicy, DialogTriggerSource, PermissionMode, PortErrorKind,
    SessionTurnWindowRequest, SessionViewRestoreTiming, ThreadGoal, ThreadGoalStatus,
};

enum AssistantBootstrapSkipReason {
    BootstrapNotRequired,
    SessionHasExistingTurns,
    SessionNotIdle,
}

enum AssistantBootstrapBlockReason {
    ModelUnavailable,
}

enum AssistantBootstrapEnsureOutcome {
    Started {
        session_id: String,
        turn_id: String,
    },
    Skipped {
        session_id: String,
        reason: AssistantBootstrapSkipReason,
    },
    Blocked {
        session_id: String,
        reason: AssistantBootstrapBlockReason,
        detail: String,
    },
}

const SESSION_VIEW_TOOL_RESULT_TOTAL_CHAR_BUDGET: usize = 512 * 1024;
const SESSION_VIEW_TOOL_RESULT_STRING_CHAR_LIMIT: usize = 16 * 1024;
const SESSION_TURN_WINDOW_DEFAULT_BEFORE: usize = 4;
const SESSION_TURN_WINDOW_DEFAULT_AFTER: usize = 12;
const SESSION_VIEW_TRUNCATED_MARKER: &str = "\n... Output truncated for session preview";
const SESSION_VIEW_OMITTED_MARKER: &str = "Output omitted from session preview";

fn encode_worktree_error(error: WorktreeError) -> String {
    serde_json::to_string(&error).unwrap_or_else(|_| error.to_string())
}

fn worktree_error(
    code: WorktreeErrorCode,
    message: impl Into<String>,
    recovery_path: Option<String>,
) -> String {
    encode_worktree_error(WorktreeError {
        code,
        message: message.into(),
        recovery_path,
    })
}

/// Builds the session scope carried by Desktop session commands. The ID is the
/// workspace identity; the path and SSH fields are only consulted for pre-ID
/// clients and are otherwise IO projections.
fn desktop_session_scope(
    workspace_id: Option<String>,
    workspace_path: String,
    remote_connection_id: Option<String>,
    remote_ssh_host: Option<String>,
) -> DesktopSessionScopeRequest {
    DesktopSessionScopeRequest {
        workspace_id: workspace_id
            .map(|id| id.trim().to_string())
            .filter(|id| !id.is_empty()),
        workspace_path,
        remote_connection_id,
        remote_ssh_host,
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionRequest {
    pub session_id: Option<String>,
    pub session_name: String,
    pub agent_type: String,
    pub workspace_path: String,
    /// Main project scope for persistence. Legacy clients omit this and use
    /// `workspacePath`.
    #[serde(default)]
    pub project_workspace_path: Option<String>,
    /// Optional opt-in execution isolation.
    #[serde(default)]
    pub execution_target: Option<SessionExecutionTargetRequest>,
    /// Idempotency key used when `executionTarget` creates a managed worktree.
    #[serde(default)]
    pub request_id: Option<String>,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub session_kind: Option<SessionKind>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
    #[serde(default)]
    pub relationship: Option<SessionRelationship>,
    #[serde(default)]
    pub deep_review_run_manifest: Option<serde_json::Value>,
    #[serde(default)]
    pub review_target_evidence: Option<serde_json::Value>,
    pub config: Option<SessionConfigDTO>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionConfigDTO {
    pub max_context_tokens: Option<usize>,
    pub auto_compact: Option<bool>,
    pub enable_tools: Option<bool>,
    pub safe_mode: Option<bool>,
    pub max_turns: Option<usize>,
    pub enable_context_compression: Option<bool>,
    pub model_name: Option<String>,
    #[serde(default)]
    pub reasoning_preset: Option<String>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
}

pub type CreateSessionResponse = AgentSessionCreateResult;

fn existing_session_create_response(
    request: &CreateSessionRequest,
    metadata: &SessionMetadata,
) -> Result<CreateSessionResponse, String> {
    let relationship_matches = match (
        metadata.relationship.as_ref(),
        request.relationship.as_ref(),
    ) {
        (None, None) | (None, Some(_)) => true,
        (Some(existing), Some(requested)) => {
            existing.kind == requested.kind
                && existing.parent_session_id == requested.parent_session_id
                && existing.parent_request_id == requested.parent_request_id
        }
        _ => false,
    };
    let deep_manifest_matches = match (
        metadata.deep_review_run_manifest.as_ref(),
        request.deep_review_run_manifest.as_ref(),
    ) {
        (Some(existing), Some(requested)) => existing == requested,
        (None, Some(_)) | (None, None) => true,
        (Some(_), None) => false,
    };
    let target_evidence_matches = match (
        metadata.review_target_evidence.as_ref(),
        request.review_target_evidence.as_ref(),
    ) {
        (Some(existing), Some(requested)) => existing == requested,
        (None, Some(_)) | (None, None) => true,
        (Some(_), None) => false,
    };
    if metadata.agent_type != request.agent_type
        || !relationship_matches
        || !deep_manifest_matches
        || !target_evidence_matches
    {
        return Err(format!(
            "Session ID {} already exists with different identity",
            metadata.session_id
        ));
    }

    let mut response = AgentSessionCreateResult::new(
        metadata.session_id.clone(),
        metadata.session_name.clone(),
        metadata.agent_type.clone(),
    );
    response.workspace_path = metadata.workspace_path.clone();
    response.model_id =
        (!metadata.model_name.trim().is_empty()).then(|| metadata.model_name.clone());
    response.workspace_id = request.workspace_id.clone();
    response.project_workspace_path = metadata.project_workspace_path.clone();
    response.execution_target = metadata.execution_target.clone();
    Ok(response)
}

fn is_idempotent_review_create(request: &CreateSessionRequest) -> bool {
    let Some(relationship) = request.relationship.as_ref() else {
        return false;
    };
    matches!(
        relationship.kind,
        Some(SessionRelationshipKind::Review | SessionRelationshipKind::DeepReview)
    ) && relationship
        .parent_request_id
        .as_deref()
        .is_some_and(|request_id| !request_id.trim().is_empty())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSessionModelRequest {
    pub session_id: String,
    pub model_name: String,
    #[serde(default, deserialize_with = "deserialize_present_nullable")]
    pub reasoning_preset: Option<Option<String>>,
    /// Owning workspace ID; `workspacePath` and SSH fields are an upgrade-only projection.
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
    #[serde(default)]
    pub include_internal: bool,
    #[serde(default)]
    pub routing_mode: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSessionPermissionModeRequest {
    pub session_id: String,
    /// `None` clears the session override so the session follows the
    /// user-level default again, including later changes to that default.
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub turn_id: Option<String>,
    /// Owning workspace ID; `workspacePath` and SSH fields are an upgrade-only projection.
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
    #[serde(default)]
    pub include_internal: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateActiveTurnPermissionModeRequest {
    pub session_id: String,
    pub turn_id: String,
    /// `None` clears the one-off override and returns the active turn to its
    /// session mode at the next model-round boundary.
    #[serde(default)]
    pub mode: Option<String>,
    /// Owning workspace ID; `workspacePath` and SSH fields are an upgrade-only projection.
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
    #[serde(default)]
    pub include_internal: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPermissionModeResponse {
    /// The session's own selection, or `null` when it follows the default.
    pub mode: Option<PermissionMode>,
    /// Ephemeral override for the requested active turn, when one exists.
    pub turn_mode: Option<PermissionMode>,
    pub active_turn_id: Option<String>,
}

fn deserialize_present_nullable<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSessionModeRequest {
    pub session_id: String,
    pub mode_id: String,
    /// Owning workspace ID; `workspacePath` and SSH fields are an upgrade-only projection.
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
    #[serde(default)]
    pub include_internal: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSessionTitleRequest {
    pub session_id: String,
    pub title: String,
    /// Owning workspace ID; `workspacePath` and SSH fields are an upgrade-only projection.
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartDialogTurnRequest {
    pub session_id: String,
    pub user_input: String,
    pub original_user_input: Option<String>,
    pub agent_type: String,
    /// Owning workspace ID; `workspacePath` and SSH fields are an upgrade-only projection.
    #[serde(default)]
    pub workspace_id: Option<String>,
    /// Concrete execution root retained for backward compatibility and
    /// non-native transports.
    pub workspace_path: Option<String>,
    /// Stable project root used to locate the session transcript when
    /// execution happens in a managed worktree.
    #[serde(default)]
    pub project_workspace_path: Option<String>,
    pub remote_connection_id: Option<String>,
    pub remote_ssh_host: Option<String>,
    pub turn_id: Option<String>,
    #[serde(default)]
    pub execution: AgentDialogTurnExecution,
    #[serde(default)]
    pub image_contexts: Option<Vec<ImageContextData>>,
    #[serde(default)]
    pub user_message_metadata: Option<serde_json::Value>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartDialogTurnResponse {
    pub success: bool,
    pub message: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactSessionRequest {
    pub session_id: String,
    /// Stable caller id makes a retry after a lost response safe to correlate.
    #[serde(default)]
    pub turn_id: Option<String>,
    /// Owning workspace ID; `workspacePath` and SSH fields are an upgrade-only projection.
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactSessionResponse {
    pub already_applied: bool,
    pub success: bool,
    pub message: String,
    pub turn_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivateSessionGoalRequest {
    pub session_id: String,
    #[serde(default)]
    pub user_hint: Option<String>,
    /// Owning workspace ID; `workspacePath` and SSH fields are an upgrade-only projection.
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivateSessionGoalResponse {
    pub success: bool,
    pub goal: ThreadGoal,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetSessionThreadGoalRequest {
    pub session_id: String,
    /// Owning workspace ID; `workspacePath` and SSH fields are an upgrade-only projection.
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GetSessionThreadGoalResponse {
    pub goal: Option<ThreadGoal>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetMemoryResponse {
    pub success: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryPathsResponse {
    pub memories_root_dir: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetSessionMemoryModeRequest {
    pub session_id: String,
    pub mode: String,
    /// Owning workspace ID; `workspacePath` and SSH fields are an upgrade-only projection.
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetSessionMemoryModeResponse {
    pub success: bool,
    pub mode: SessionMemoryMode,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClearSessionThreadGoalRequest {
    pub session_id: String,
    /// Owning workspace ID; `workspacePath` and SSH fields are an upgrade-only projection.
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetSessionThreadGoalStatusRequest {
    pub session_id: String,
    pub status: String,
    /// Owning workspace ID; `workspacePath` and SSH fields are an upgrade-only projection.
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSessionThreadGoalObjectiveRequest {
    pub session_id: String,
    pub objective: String,
    /// Owning workspace ID; `workspacePath` and SSH fields are an upgrade-only projection.
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnsureCoordinatorSessionRequest {
    pub session_id: String,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub workspace_path: String,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
    #[serde(default)]
    pub include_internal: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnsureAssistantBootstrapRequest {
    pub session_id: String,
    /// Owning workspace ID; `workspacePath` and SSH fields are an upgrade-only projection.
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub workspace_path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunInitAgentsMdRequest {
    pub session_id: String,
    /// Owning workspace ID; `workspacePath` and SSH fields are an upgrade-only projection.
    #[serde(default)]
    pub workspace_id: Option<String>,
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnsureAssistantBootstrapResponse {
    pub status: String,
    pub reason: String,
    pub session_id: String,
    pub turn_id: Option<String>,
    pub detail: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetSessionRequest {
    pub session_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionResponse {
    pub session_id: String,
    pub session_name: String,
    /// Current/default mode selection for the next dialog turn.
    pub agent_type: String,
    /// Current/default model selection for the next dialog turn.
    pub model_name: Option<String>,
    pub reasoning_preset: Option<String>,
    /// Mode of the last surviving user dialog turn in session history.
    pub last_user_dialog_agent_type: Option<String>,
    /// Mode of the most recent user submission accepted by the scheduler.
    pub last_submitted_agent_type: Option<String>,
    pub state: String,
    pub turn_count: usize,
    pub created_at: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreSessionWithTurnsResponse {
    pub session: SessionResponse,
    pub turns: Vec<DialogTurnData>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreSessionViewResponse {
    /// Additive capability/authority marker. Older hosts omit it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution_projection: Option<&'static str>,
    pub session: SessionResponse,
    pub turns: Vec<DialogTurnData>,
    pub interaction_snapshot: SessionInteractionSnapshot,
    /// Runtime-owned projection of the current Turn. New clients use this to
    /// reattach without relying on UI-written intermediate checkpoints; older
    /// hosts omit it and remain compatible with the persisted-turn fallback.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_event_snapshot: Option<FrontendSessionEventProjectionSnapshot>,
    pub current_context_usage: Option<SessionContextUsage>,
    pub turn_catalog: SessionTurnCatalog,
    pub context_restore_state: String,
    pub is_partial: bool,
    pub loaded_turn_count: usize,
    pub total_turn_count: usize,
    pub timings: SessionViewRestoreTiming,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrontendSessionEventProjectionSnapshot {
    pub session_id: String,
    pub stream_id: String,
    pub cursor: u64,
    pub active_turn_id: Option<String>,
    pub events: Vec<FrontendProjectedAgenticEvent>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrontendProjectedAgenticEvent {
    pub event_name: String,
    pub payload: serde_json::Value,
}

fn frontend_event_projection_snapshot(
    snapshot: SessionEventProjectionSnapshot,
) -> FrontendSessionEventProjectionSnapshot {
    FrontendSessionEventProjectionSnapshot {
        session_id: snapshot.session_id,
        stream_id: snapshot.stream_id,
        cursor: snapshot.cursor,
        active_turn_id: snapshot.active_turn_id,
        events: snapshot
            .events
            .into_iter()
            .filter_map(openbitfun_events::project_agentic_frontend_event)
            .map(|event| FrontendProjectedAgenticEvent {
                event_name: event.event_name,
                payload: event.payload,
            })
            .collect(),
    }
}

fn enrich_acp_replay_event(name: &str, payload: &mut serde_json::Value) {
    // ACP does not provide an absolute persisted Turn ordinal. Preserve the
    // established live-wire absence rather than inventing ordinal zero.
    if name == "agentic://dialog-turn-started" {
        payload["turnIndex"] = serde_json::Value::Null;
    } else if name == "agentic://model-round-started" {
        payload["renderHints"] = serde_json::json!({"disableExploreGrouping":true});
    }
}

/// Incremental catch-up answer, in the same event shape the snapshot uses so a
/// client applies both through one path.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum FrontendSessionEventBackfill {
    Delta {
        stream_id: String,
        cursor: u64,
        events: Vec<FrontendProjectedAgenticEvent>,
        /// Replaying events rebuilds a blocking interaction's card; only the
        /// mailbox makes it answerable. A catch-up that skipped this left the
        /// card on screen with no surface able to resolve it.
        interaction_snapshot: SessionInteractionSnapshot,
    },
    SnapshotRequired,
}

fn session_event_backfill_to_response(
    backfill: Option<SessionEventBackfill>,
    interaction_snapshot: SessionInteractionSnapshot,
) -> serde_json::Value {
    let projected = match backfill {
        Some(SessionEventBackfill::Delta {
            stream_id,
            cursor,
            events,
        }) => FrontendSessionEventBackfill::Delta {
            stream_id,
            cursor,
            interaction_snapshot,
            events: events
                .into_iter()
                .filter_map(openbitfun_events::project_agentic_frontend_event)
                .map(|event| FrontendProjectedAgenticEvent {
                    event_name: event.event_name,
                    payload: event.payload,
                })
                .collect(),
        },
        Some(SessionEventBackfill::SnapshotRequired) | None => {
            FrontendSessionEventBackfill::SnapshotRequired
        }
    };
    serde_json::to_value(projected).unwrap_or_else(|_| {
        serde_json::json!({
            "kind": "snapshotRequired",
        })
    })
}

#[derive(Debug, Default)]
struct RestoreTurnPayloadStats {
    tool_result_count: usize,
    raw_result_string_chars: usize,
    result_for_assistant_chars: usize,
    largest_raw_result_chars: usize,
    largest_raw_result_path: String,
    top_raw_results: Vec<RestoreToolOutputStats>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct RestoreToolOutputStats {
    tool_name: String,
    path: String,
    raw_result_string_chars: usize,
    result_for_assistant_chars: usize,
}

#[derive(Debug, Default)]
struct JsonStringStats {
    total_chars: usize,
    largest_chars: usize,
    largest_path: String,
}

fn collect_json_string_stats(value: &serde_json::Value, path: &str, stats: &mut JsonStringStats) {
    match value {
        serde_json::Value::String(text) => {
            let char_count = text.chars().count();
            stats.total_chars += char_count;
            if char_count > stats.largest_chars {
                stats.largest_chars = char_count;
                stats.largest_path = path.to_string();
            }
        }
        serde_json::Value::Array(items) => {
            for (index, item) in items.iter().enumerate() {
                collect_json_string_stats(item, &format!("{}[{}]", path, index), stats);
            }
        }
        serde_json::Value::Object(map) => {
            for (key, item) in map {
                let next_path = if path.is_empty() {
                    key.to_string()
                } else {
                    format!("{}.{}", path, key)
                };
                collect_json_string_stats(item, &next_path, stats);
            }
        }
        _ => {}
    }
}

fn push_top_raw_result(stats: &mut RestoreTurnPayloadStats, result: RestoreToolOutputStats) {
    if result.raw_result_string_chars == 0 {
        return;
    }
    stats.top_raw_results.push(result);
    stats.top_raw_results.sort_by(|left, right| {
        right
            .raw_result_string_chars
            .cmp(&left.raw_result_string_chars)
            .then_with(|| left.tool_name.cmp(&right.tool_name))
    });
    stats.top_raw_results.truncate(3);
}

fn format_top_raw_results(results: &[RestoreToolOutputStats]) -> String {
    results
        .iter()
        .map(|item| {
            format!(
                "{}:{}:{}:{}",
                item.tool_name,
                item.raw_result_string_chars,
                item.result_for_assistant_chars,
                item.path
            )
        })
        .collect::<Vec<_>>()
        .join("|")
}

fn restore_turn_payload_stats(turns: &[DialogTurnData]) -> RestoreTurnPayloadStats {
    let mut stats = RestoreTurnPayloadStats::default();
    for turn in turns {
        for (round_index, round) in turn.model_rounds.iter().enumerate() {
            for (tool_index, tool) in round.tool_items.iter().enumerate() {
                let Some(result) = tool.tool_result.as_ref() else {
                    continue;
                };
                stats.tool_result_count += 1;
                let assistant_chars = result
                    .result_for_assistant
                    .as_deref()
                    .map(|text| text.chars().count())
                    .unwrap_or(0);
                stats.result_for_assistant_chars += assistant_chars;
                let mut json_stats = JsonStringStats::default();
                collect_json_string_stats(
                    &result.result,
                    &format!(
                        "turn[{}].round[{}].tool[{}].{}",
                        turn.turn_index, round_index, tool_index, tool.tool_name
                    ),
                    &mut json_stats,
                );
                stats.raw_result_string_chars += json_stats.total_chars;
                if json_stats.largest_chars > stats.largest_raw_result_chars {
                    stats.largest_raw_result_chars = json_stats.largest_chars;
                    stats.largest_raw_result_path = json_stats.largest_path.clone();
                }
                push_top_raw_result(
                    &mut stats,
                    RestoreToolOutputStats {
                        tool_name: tool.tool_name.clone(),
                        path: json_stats.largest_path,
                        raw_result_string_chars: json_stats.total_chars,
                        result_for_assistant_chars: assistant_chars,
                    },
                );
            }
        }
    }
    stats
}

fn truncate_string_for_session_view(text: &str, remaining_budget: &mut usize) -> Option<String> {
    let char_count = text.chars().count();
    let available = SESSION_VIEW_TOOL_RESULT_STRING_CHAR_LIMIT.min(*remaining_budget);

    if char_count <= available {
        *remaining_budget = remaining_budget.saturating_sub(char_count);
        return None;
    }

    let omitted_chars = SESSION_VIEW_OMITTED_MARKER.chars().count();
    if available <= omitted_chars {
        *remaining_budget = remaining_budget.saturating_sub(omitted_chars.min(*remaining_budget));
        return Some(SESSION_VIEW_OMITTED_MARKER.to_string());
    }

    let suffix_chars = SESSION_VIEW_TRUNCATED_MARKER.chars().count();
    if available <= suffix_chars {
        *remaining_budget = remaining_budget.saturating_sub(omitted_chars.min(*remaining_budget));
        return Some(SESSION_VIEW_OMITTED_MARKER.to_string());
    }

    let keep_chars = available - suffix_chars;
    let mut preview = text.chars().take(keep_chars).collect::<String>();
    preview.push_str(SESSION_VIEW_TRUNCATED_MARKER);
    let preview_chars = preview.chars().count();
    *remaining_budget = remaining_budget.saturating_sub(preview_chars);
    Some(preview)
}

fn compact_json_for_session_view(value: &mut serde_json::Value, remaining_budget: &mut usize) {
    match value {
        serde_json::Value::String(text) => {
            if let Some(preview) = truncate_string_for_session_view(text, remaining_budget) {
                *text = preview;
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                compact_json_for_session_view(item, remaining_budget);
            }
        }
        serde_json::Value::Object(map) => {
            for item in map.values_mut() {
                compact_json_for_session_view(item, remaining_budget);
            }
        }
        _ => {}
    }
}

fn compact_tool_results_for_session_view(turns: &mut [DialogTurnData]) {
    let mut remaining_budget = SESSION_VIEW_TOOL_RESULT_TOTAL_CHAR_BUDGET;
    for turn in turns {
        for round in &mut turn.model_rounds {
            for tool in &mut round.tool_items {
                if let Some(result) = tool.tool_result.as_mut() {
                    result.result_for_assistant = None;
                    compact_json_for_session_view(&mut result.result, &mut remaining_budget);
                }
            }
        }
    }
}

#[cfg(test)]
fn omit_assistant_only_tool_results_for_session_view(turns: &mut [DialogTurnData]) {
    compact_tool_results_for_session_view(turns);
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelDialogTurnRequest {
    pub session_id: String,
    pub dialog_turn_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoverInterruptedDialogTurnRequest {
    pub session_id: String,
    pub dialog_turn_id: String,
    pub execution_generation: u32,
    /// Owning workspace ID; `workspacePath` and SSH fields are an upgrade-only projection.
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SteerDialogTurnRequest {
    pub session_id: String,
    pub dialog_turn_id: String,
    /// Rendered content delivered to the model. When omitted by the caller this
    /// equals the displayed user text.
    pub content: String,
    /// Original user text for UI rendering (defaults to `content`).
    #[serde(default)]
    pub display_content: Option<String>,
    /// Images attached to the steering message. Same shape the composer sends
    /// when it starts a turn — a message keeps its attachments whether it is
    /// submitted at a turn boundary or injected into a running turn.
    #[serde(default)]
    pub image_contexts: Option<Vec<ImageContextData>>,
    /// Structured metadata carried with the steering message.
    #[serde(default)]
    pub user_message_metadata: Option<serde_json::Value>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SteerDialogTurnResponse {
    pub success: bool,
    pub steering_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlDeepReviewQueueRequest {
    pub session_id: String,
    pub dialog_turn_id: String,
    pub tool_id: String,
    pub action: ControlDeepReviewQueueActionDTO,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ControlDeepReviewQueueActionDTO {
    Pause,
    Continue,
    Cancel,
    SkipOptional,
}

impl From<ControlDeepReviewQueueActionDTO> for DeepReviewQueueControlAction {
    fn from(value: ControlDeepReviewQueueActionDTO) -> Self {
        match value {
            ControlDeepReviewQueueActionDTO::Pause => DeepReviewQueueControlAction::Pause,
            ControlDeepReviewQueueActionDTO::Continue => DeepReviewQueueControlAction::Continue,
            ControlDeepReviewQueueActionDTO::Cancel => DeepReviewQueueControlAction::Cancel,
            ControlDeepReviewQueueActionDTO::SkipOptional => {
                DeepReviewQueueControlAction::SkipOptional
            }
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelSessionRequest {
    pub session_id: String,
    /// Tree cancellation opts out so a parent session does not stop its children.
    #[serde(default = "default_cancel_descendants")]
    pub cancel_descendants: bool,
}

fn default_cancel_descendants() -> bool {
    true
}

fn sanitize_create_session_review_metadata(request: &mut CreateSessionRequest) {
    if let Some(manifest) = request.deep_review_run_manifest.as_mut() {
        sanitize_focused_review_public_metadata(manifest);
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelSessionResponse {
    pub cancelled: bool,
    pub dialog_turn_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelToolRequest {
    pub tool_use_id: String,
    pub reason: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteSessionRequest {
    pub session_id: String,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub workspace_path: String,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreSessionRequest {
    pub session_id: String,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub workspace_path: String,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
    #[serde(default)]
    pub include_internal: bool,
    #[serde(default)]
    pub trace_id: Option<String>,
    #[serde(default)]
    pub tail_turn_count: Option<usize>,
}

impl RestoreSessionRequest {
    fn scope(&self) -> DesktopSessionScopeRequest {
        DesktopSessionScopeRequest {
            workspace_id: self.workspace_id.clone(),
            workspace_path: self.workspace_path.clone(),
            remote_connection_id: self.remote_connection_id.clone(),
            remote_ssh_host: self.remote_ssh_host.clone(),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadSessionTurnWindowRequest {
    pub session_id: String,
    /// Owning workspace ID; `workspacePath` and SSH fields are an upgrade-only projection.
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub workspace_path: String,
    #[serde(default)]
    pub include_internal: bool,
    pub target_storage_turn_index: usize,
    #[serde(default)]
    pub expected_turn_id: Option<String>,
    #[serde(default)]
    pub expected_catalog_revision: Option<String>,
    #[serde(default)]
    pub before: Option<usize>,
    #[serde(default)]
    pub after: Option<usize>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListSessionsRequest {
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub workspace_path: String,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionResponseRequest {
    pub request_id: String,
    pub reply: PermissionReplyKind,
    pub feedback: Option<String>,
    #[serde(default)]
    pub updated_input: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionProjectRequest {
    pub workspace_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemovePermissionGrantRequest {
    pub workspace_id: String,
    pub action: String,
    pub resource: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionAuditRequest {
    pub workspace_id: String,
    #[serde(default)]
    pub page: usize,
    #[serde(default = "default_permission_audit_page_size")]
    pub page_size: usize,
}

const fn default_permission_audit_page_size() -> usize {
    50
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionAuditPage {
    pub project_id: String,
    pub records: Vec<PermissionAuditRecord>,
    pub page: usize,
    pub page_size: usize,
    pub total: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectPermissionRulesResponse {
    pub rules: Vec<PermissionRule>,
    pub revision: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveProjectPermissionRulesRequest {
    pub workspace_id: String,
    pub rules: Vec<PermissionRule>,
    pub revision: String,
}

#[derive(Debug, Clone)]
struct ProjectPermissionConfigTarget {
    path: String,
    remote_connection_id: Option<String>,
}

async fn permission_project_id_for_workspace(
    state: &AppState,
    workspace_id: &str,
) -> Result<String, String> {
    let workspace = state
        .workspace_service
        .get_workspace(workspace_id)
        .await
        .ok_or_else(|| format!("Workspace not found: {workspace_id}"))?;
    let remote = workspace.workspace_kind == WorkspaceKind::Remote;
    // The record already names the workspace; its persistence identity is a
    // projection of that record, never a path lookup.
    let binding = openbitfun_core::service::workspace_binding::WorkspaceBinding::resolve(&workspace.id)
        .await
        .map_err(|error| format!("Workspace identity is unavailable: {workspace_id}: {error}"))?;
    permission_project_id_for_workspace_identity(&binding.session_identity, remote)
        .map_err(|error| error.to_string())
}

async fn project_permission_config_target_for_workspace(
    state: &AppState,
    workspace_id: &str,
) -> Result<ProjectPermissionConfigTarget, String> {
    let workspace = state
        .workspace_service
        .get_workspace(workspace_id)
        .await
        .ok_or_else(|| format!("Workspace not found: {workspace_id}"))?;

    if workspace.workspace_kind == WorkspaceKind::Remote {
        let remote_connection_id = workspace
            .metadata
            .get("connectionId")
            .and_then(|value| value.as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                format!(
                    "Remote workspace is missing a connection ID: {}",
                    workspace.id
                )
            })?
            .to_string();
        return Ok(ProjectPermissionConfigTarget {
            path: project_permission_file_path_for_remote(&workspace.root_path.to_string_lossy()),
            remote_connection_id: Some(remote_connection_id),
        });
    }

    Ok(ProjectPermissionConfigTarget {
        path: project_permission_file_path(&workspace.root_path)
            .to_string_lossy()
            .to_string(),
        remote_connection_id: None,
    })
}

async fn read_project_permission_config_content(
    state: &AppState,
    target: &ProjectPermissionConfigTarget,
) -> Result<Option<String>, String> {
    let Some(connection_id) = target.remote_connection_id.as_deref() else {
        return match tokio::fs::read_to_string(&target.path).await {
            Ok(content) => Ok(Some(content)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(format!(
                "Failed to read project permission rules '{}': {error}",
                target.path
            )),
        };
    };

    let remote_fs = state
        .get_remote_file_service_async()
        .await
        .map_err(|error| format!("Remote file service is not available: {error}"))?;
    let exists = remote_fs
        .exists(connection_id, &target.path)
        .await
        .map_err(|error| format!("Failed to check remote project permission rules: {error}"))?;
    if !exists {
        return Ok(None);
    }
    let bytes = remote_fs
        .read_file(connection_id, &target.path)
        .await
        .map_err(|error| format!("Failed to read remote project permission rules: {error}"))?;
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|error| format!("Project permission rules are not valid UTF-8: {error}"))
}

async fn write_project_permission_config_content(
    state: &AppState,
    target: &ProjectPermissionConfigTarget,
    content: &str,
) -> Result<(), String> {
    let Some(connection_id) = target.remote_connection_id.as_deref() else {
        let parent = Path::new(&target.path).parent().ok_or_else(|| {
            format!(
                "Project permission rules path has no parent directory: {}",
                target.path
            )
        })?;
        tokio::fs::create_dir_all(parent).await.map_err(|error| {
            format!(
                "Failed to create project permission rules directory '{}': {error}",
                parent.display()
            )
        })?;
        return tokio::fs::write(&target.path, content)
            .await
            .map_err(|error| {
                format!(
                    "Failed to write project permission rules '{}': {error}",
                    target.path
                )
            });
    };

    let remote_fs = state
        .get_remote_file_service_async()
        .await
        .map_err(|error| format!("Remote file service is not available: {error}"))?;
    let parent = target
        .path
        .rsplit_once('/')
        .map(|(parent, _)| parent)
        .ok_or_else(|| {
            format!(
                "Remote project permission rules path has no parent directory: {}",
                target.path
            )
        })?;
    remote_fs
        .create_dir_all(connection_id, parent)
        .await
        .map_err(|error| {
            format!("Failed to create remote project permission rules directory: {error}")
        })?;
    remote_fs
        .write_file(connection_id, &target.path, content.as_bytes())
        .await
        .map_err(|error| format!("Failed to write remote project permission rules: {error}"))
}

fn project_permission_rules_revision(content: Option<&str>) -> String {
    let mut hasher = Sha1::new();
    match content {
        Some(content) => {
            hasher.update(b"present\0");
            hasher.update(content.as_bytes());
        }
        None => hasher.update(b"missing\0"),
    }
    format!("{:x}", hasher.finalize())
}

fn validate_project_permission_rules(rules: &[PermissionRule]) -> Result<(), String> {
    if rules
        .iter()
        .any(|rule| rule.action.trim().is_empty() || rule.resource.trim().is_empty())
    {
        return Err("Project permission rule action and resource must be non-empty".to_string());
    }
    Ok(())
}

#[tauri::command]
pub async fn get_project_permission_rules(
    state: State<'_, AppState>,
    request: PermissionProjectRequest,
) -> Result<ProjectPermissionRulesResponse, String> {
    let target =
        project_permission_config_target_for_workspace(&state, &request.workspace_id).await?;
    let content = read_project_permission_config_content(&state, &target).await?;
    let rules = content
        .as_deref()
        .map(deserialize_project_permission_config)
        .transpose()
        .map_err(|error| error.to_string())?
        .unwrap_or_default()
        .rules;
    Ok(ProjectPermissionRulesResponse {
        rules,
        revision: project_permission_rules_revision(content.as_deref()),
    })
}

#[tauri::command]
pub async fn save_project_permission_rules(
    state: State<'_, AppState>,
    request: SaveProjectPermissionRulesRequest,
) -> Result<ProjectPermissionRulesResponse, String> {
    validate_project_permission_rules(&request.rules)?;

    let target =
        project_permission_config_target_for_workspace(&state, &request.workspace_id).await?;
    let current_content = read_project_permission_config_content(&state, &target).await?;
    let current_revision = project_permission_rules_revision(current_content.as_deref());
    if request.revision != current_revision {
        return Err(
            "Project permission rules changed outside OpenBitFun. Reload before saving."
                .to_string(),
        );
    }

    let content = format!(
        "{}\n",
        serde_json::to_string_pretty(&ProjectPermissionConfig {
            rules: request.rules.clone(),
        })
        .map_err(|error| format!("Failed to serialize project permission rules: {error}"))?
    );
    write_project_permission_config_content(&state, &target, &content).await?;
    Ok(ProjectPermissionRulesResponse {
        rules: request.rules,
        revision: project_permission_rules_revision(Some(&content)),
    })
}

#[tauri::command]
pub async fn list_project_permission_grants(
    state: State<'_, AppState>,
    runtime: State<'_, DesktopRuntimeContext>,
    request: PermissionProjectRequest,
) -> Result<Vec<PermissionGrant>, String> {
    let project_id = permission_project_id_for_workspace(&state, &request.workspace_id).await?;
    runtime
        .agent_runtime()
        .list_project_permission_grants(&project_id)
        .await
        .map_err(|error| error.into_message())
}

#[tauri::command]
pub async fn remove_project_permission_grant(
    state: State<'_, AppState>,
    runtime: State<'_, DesktopRuntimeContext>,
    request: RemovePermissionGrantRequest,
) -> Result<bool, String> {
    let project_id = permission_project_id_for_workspace(&state, &request.workspace_id).await?;
    runtime
        .agent_runtime()
        .remove_project_permission_grant(PermissionGrantKey {
            project_id,
            action: request.action,
            resource: request.resource,
        })
        .await
        .map_err(|error| error.into_message())
}

#[tauri::command]
pub async fn clear_project_permission_grants(
    state: State<'_, AppState>,
    runtime: State<'_, DesktopRuntimeContext>,
    request: PermissionProjectRequest,
) -> Result<usize, String> {
    let project_id = permission_project_id_for_workspace(&state, &request.workspace_id).await?;
    runtime
        .agent_runtime()
        .clear_project_permission_grants(&project_id)
        .await
        .map_err(|error| error.into_message())
}

#[tauri::command]
pub async fn list_project_permission_audit(
    state: State<'_, AppState>,
    runtime: State<'_, DesktopRuntimeContext>,
    request: PermissionAuditRequest,
) -> Result<PermissionAuditPage, String> {
    let project_id = permission_project_id_for_workspace(&state, &request.workspace_id).await?;
    let mut records = runtime
        .agent_runtime()
        .list_project_permission_audit(&project_id)
        .await
        .map_err(|error| error.into_message())?;
    records.sort_by(|left, right| {
        right
            .timestamp_ms
            .cmp(&left.timestamp_ms)
            .then_with(|| right.audit_id.cmp(&left.audit_id))
    });
    let total = records.len();
    let page_size = request.page_size.clamp(1, 100);
    let offset = request.page.saturating_mul(page_size).min(total);
    let records = records.into_iter().skip(offset).take(page_size).collect();
    Ok(PermissionAuditPage {
        project_id,
        records,
        page: request.page,
        page_size,
        total,
    })
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionReplyKind {
    Once,
    Always,
    Reject,
}

fn permission_reply(request: PermissionResponseRequest) -> Result<PermissionReply, String> {
    if let Some(updated_input) = request.updated_input {
        if !matches!(request.reply, PermissionReplyKind::Once) || !updated_input.is_object() {
            return Err("Edited input requires a one-time approval and an object".to_string());
        }
        return Ok(PermissionReply::OnceWithInput { updated_input });
    }
    Ok(match request.reply {
        PermissionReplyKind::Once => PermissionReply::Once,
        PermissionReplyKind::Always => PermissionReply::Always,
        PermissionReplyKind::Reject => PermissionReply::Reject {
            feedback: request.feedback,
        },
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInteractionMailboxRequest {
    pub session_id: String,
}

#[tauri::command]
pub fn get_session_interaction_mailbox(
    runtime: State<'_, DesktopRuntimeContext>,
    request: SessionInteractionMailboxRequest,
) -> Result<SessionInteractionSnapshot, String> {
    Ok(runtime
        .session_application()
        .session_interaction_snapshot(&request.session_id))
}

#[tauri::command]
pub fn list_pending_permission_requests(
    runtime: State<'_, DesktopRuntimeContext>,
) -> Result<Vec<PermissionRequest>, String> {
    runtime
        .agent_runtime()
        .pending_permission_requests()
        .map_err(|error| error.into_message())
}

#[tauri::command]
pub fn subscribe_permission_requests(
    app: AppHandle,
    runtime: State<'_, DesktopRuntimeContext>,
) -> Result<(), String> {
    runtime
        .start_permission_event_forwarding(app)
        .map_err(|error| error.into_message())
}

#[tauri::command]
pub async fn respond_permission(
    runtime: State<'_, DesktopRuntimeContext>,
    kernel_manager: State<'_, Arc<DesktopKernelManager>>,
    request: PermissionResponseRequest,
) -> Result<(), String> {
    let request_id = request.request_id.clone();
    let allow = !matches!(request.reply, PermissionReplyKind::Reject);
    if kernel_manager.resolve_permission(&request_id, allow, request.feedback.clone()) {
        return Ok(());
    }
    let reply = permission_reply(request)?;
    runtime
        .agent_runtime()
        .respond_permission(&request_id, reply)
        .await
        .map_err(|error| error.into_message())
}

#[tauri::command]
pub async fn respond_permission_batch(
    runtime: State<'_, DesktopRuntimeContext>,
    kernel_manager: State<'_, Arc<DesktopKernelManager>>,
    request: PermissionResponseRequest,
) -> Result<Vec<String>, String> {
    let request_id = request.request_id.clone();
    let allow = !matches!(request.reply, PermissionReplyKind::Reject);
    if kernel_manager.resolve_permission(&request_id, allow, request.feedback.clone()) {
        return Ok(vec![request_id]);
    }
    let reply = permission_reply(request)?;
    runtime
        .agent_runtime()
        .respond_permission_batch(&request_id, reply)
        .await
        .map_err(|error| error.into_message())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateSessionTitleRequest {
    pub session_id: String,
    pub user_message: String,
    #[serde(default)]
    pub assistant_reply: Option<String>,
    #[serde(default)]
    pub max_length: Option<usize>,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
    #[serde(default)]
    pub force_ai: Option<bool>,
}

#[tauri::command]
pub async fn create_session(
    app_state: State<'_, AppState>,
    runtime: State<'_, DesktopRuntimeContext>,
    request: CreateSessionRequest,
) -> Result<CreateSessionResponse, String> {
    create_desktop_session(app_state.inner(), runtime.inner(), request).await
}

/// Resolved ACP harness launch parameters for an Assistant workspace configured
/// with an external ACP harness (`harness_type` != `None` / `"builtin"`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AssistantAcpHarnessRoute {
    pub(crate) client_id: String,
    pub(crate) overrides: openbitfun_acp::client::AcpSessionLaunchOverrides,
}

pub(crate) fn resolve_assistant_acp_harness_route(
    workspace: &openbitfun_core::service::workspace::WorkspaceInfo,
    requested_model_id: Option<&str>,
    session_kind: SessionKind,
) -> Option<AssistantAcpHarnessRoute> {
    if matches!(session_kind, SessionKind::Subagent) {
        return None;
    }
    let client_id = workspace.external_acp_harness_id()?.to_string();
    let model_id = requested_model_id
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| workspace.harness_model_id.clone());
    let overrides = openbitfun_acp::client::AcpSessionLaunchOverrides {
        profile_dir: workspace.harness_profile_dir.clone(),
        model_id,
        reasoning_preset: None,
        fast_mode: None,
    }
    .normalized();
    Some(AssistantAcpHarnessRoute {
        client_id,
        overrides,
    })
}

pub(crate) async fn create_desktop_session(
    app_state: &AppState,
    runtime: &DesktopRuntimeContext,
    mut request: CreateSessionRequest,
) -> Result<CreateSessionResponse, String> {
    fn norm_conn(s: Option<String>) -> Option<String> {
        s.map(|x| x.trim().to_string()).filter(|x| !x.is_empty())
    }
    sanitize_create_session_review_metadata(&mut request);
    let remote_conn = norm_conn(request.remote_connection_id.clone()).or_else(|| {
        request
            .config
            .as_ref()
            .and_then(|c| norm_conn(c.remote_connection_id.clone()))
    });
    let mut remote_ssh_host = norm_conn(request.remote_ssh_host.clone()).or_else(|| {
        request
            .config
            .as_ref()
            .and_then(|c| norm_conn(c.remote_ssh_host.clone()))
    });

    // The source workspace record is the identity authority for this command.
    // ID-aware clients send `workspaceId`; pre-ID clients are upgraded once
    // through the legacy adapter. Remote-ness comes from `workspace_kind`, never
    // from whether the request happened to carry an SSH connection.
    let source_workspace = if let Some(id) = norm_conn(request.workspace_id.clone()) {
        app_state
            .workspace_service
            .require_workspace(&id)
            .await
            .map_err(|error| error.to_string())?
    } else {
        app_state
            .workspace_service
            .resolve_legacy_workspace_reference(
                None,
                &request.workspace_path,
                remote_conn.as_deref(),
                remote_ssh_host.as_deref(),
            )
            .await
            .map_err(|error| error.to_string())?
            .ok_or_else(|| {
                format!(
                    "Workspace ID is unavailable for session creation: {}",
                    request.workspace_path
                )
            })?
    };
    request.workspace_id = Some(source_workspace.id.clone());

    // Route sessions created under an Assistant workspace backed by an external
    // ACP harness (e.g. "antigravity", "claude-code", "codex", "opencode", "cursor")
    // directly to the ACP client service with its persisted profile dir & model.
    let requested_session_kind = request.session_kind.unwrap_or_default();
    let requested_model_id = request
        .config
        .as_ref()
        .and_then(|c| c.model_name.as_deref());
    let requested_reasoning_preset = request
        .config
        .as_ref()
        .and_then(|c| c.reasoning_preset.as_deref())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned);
    if let Some(mut route) = resolve_assistant_acp_harness_route(
        &source_workspace,
        requested_model_id,
        requested_session_kind,
    ) {
        if requested_reasoning_preset.is_some() {
            route.overrides.reasoning_preset = requested_reasoning_preset;
            route.overrides = route.overrides.normalized();
        }
        let acp_service = app_state
            .acp_client_service
            .as_ref()
            .ok_or_else(|| "ACP client service not initialized".to_string())?;
        let session_storage_path =
            openbitfun_runtime_ports::SessionStorePort::resolve_workspace_storage(
                &openbitfun_core::service::session::CoreSessionStorePort::default(),
                &source_workspace.id,
            )
            .await
            .map(|resolution| resolution.effective_storage_path)
            .map_err(|error| error.to_string())?;
        let workspace_path = source_workspace.root_path.to_string_lossy().into_owned();
        let launch_overrides = (!route.overrides.is_empty()).then_some(route.overrides.clone());
        let response = acp_service
            .create_flow_session_record_with_overrides(
                &session_storage_path,
                &source_workspace.id,
                &workspace_path,
                &route.client_id,
                request.session_id.as_deref(),
                Some(request.session_name.clone()),
                launch_overrides.clone(),
            )
            .await
            .map_err(|error| error.to_string())?;
        if let Err(error) = acp_service
            .start_client_for_session_with_overrides(
                &route.client_id,
                &response.session_id,
                Some(&workspace_path),
                source_workspace.remote_ssh_connection_id(),
                launch_overrides,
            )
            .await
        {
            if let Err(cleanup_error) = acp_service
                .delete_flow_session_record(&session_storage_path, &response.session_id)
                .await
            {
                warn!(
                    "Failed to delete ACP session record after assistant harness start failure: session_id={}, error={}",
                    response.session_id, cleanup_error
                );
            }
            return Err(error.to_string());
        }
        return Ok(AgentSessionCreateResult {
            session_id: response.session_id,
            session_name: response.session_name,
            agent_type: response.agent_type,
            model_id: route.overrides.model_id,
            workspace_path: Some(workspace_path.clone()),
            workspace_id: Some(source_workspace.id),
            project_workspace_path: Some(workspace_path),
            execution_target: None,
        });
    }

    let source_is_remote = source_workspace.workspace_kind == WorkspaceKind::Remote;
    let remote_conn = if source_is_remote {
        source_workspace
            .remote_ssh_connection_id()
            .map(str::to_owned)
            .or(remote_conn)
    } else {
        None
    };
    if source_is_remote {
        remote_ssh_host = source_workspace
            .metadata
            .get("sshHost")
            .and_then(|value| value.as_str())
            .map(str::to_owned)
            .or(remote_ssh_host);
        runtime
            .session_application()
            .ensure_workspace_runtime_ownership(desktop_session_scope(
                request.workspace_id.clone(),
                request.workspace_path.clone(),
                remote_conn.clone(),
                remote_ssh_host.clone(),
            ))
            .await
            .map_err(|error| error.to_string())?;
    } else {
        remote_ssh_host = None;
    }

    let source_workspace_path = request.workspace_path.clone();
    let is_idempotent_managed_create = matches!(
        request.execution_target.as_ref(),
        Some(SessionExecutionTargetRequest::NewManagedWorktree { .. })
    );
    if is_idempotent_managed_create {
        let request_id = request
            .request_id
            .clone()
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        if request.session_id.is_none() {
            request.session_id = Some(
                WorktreeService::session_id_for_request(&request_id)
                    .map_err(|error| error.to_string())?,
            );
        }
        request.request_id = Some(request_id);
    }
    let mut project_workspace_path = request
        .project_workspace_path
        .clone()
        .unwrap_or_else(|| source_workspace_path.clone());
    let requested_execution_target = request.execution_target.clone().unwrap_or_default();
    let mut created_worktree_id = None;
    let resolved_execution_target = match requested_execution_target {
        SessionExecutionTargetRequest::Local => {
            SessionExecutionTarget::local(source_workspace_path.clone())
        }
        SessionExecutionTargetRequest::NewManagedWorktree {
            base_ref,
            copy_local_changes,
        } => {
            if source_is_remote {
                return Err(worktree_error(
                    WorktreeErrorCode::RemoteUnsupported,
                    "Managed worktrees are not supported for remote SSH workspaces yet",
                    None,
                ));
            }
            let result = WorktreeService::create(WorktreeCreateRequest {
                request_id: request
                    .request_id
                    .clone()
                    .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
                project_workspace_id: None,
                project_workspace_path: project_workspace_path.clone(),
                source_workspace_path: Some(source_workspace_path.clone()),
                base_ref,
                copy_local_changes,
                // A user-created worktree is claimed by the sessions bound to
                // it, which already block automatic removal.
                claimed_by: None,
                task_slug: None,
            })
            .await
            .map_err(|error| serde_json::to_string(&error).unwrap_or_else(|_| error.to_string()))?;
            project_workspace_path = result.worktree.project_workspace_path.clone();
            request.workspace_path = result.execution_target.root_path.clone();
            if result.created {
                created_worktree_id = result.execution_target.worktree_id.clone();
            }
            result.execution_target
        }
        SessionExecutionTargetRequest::ExistingWorktree { worktree_id } => {
            if source_is_remote {
                return Err(worktree_error(
                    WorktreeErrorCode::RemoteUnsupported,
                    "Managed worktrees are not supported for remote SSH workspaces yet",
                    None,
                ));
            }
            let worktree = WorktreeService::list(WorktreeListRequest {
                project_workspace_id: None,
                project_workspace_path: project_workspace_path.clone(),
            })
            .await
            .map_err(|error| serde_json::to_string(&error).unwrap_or_else(|_| error.to_string()))?
            .into_iter()
            .find(|worktree| worktree.worktree_id == worktree_id)
            .ok_or_else(|| {
                worktree_error(
                    WorktreeErrorCode::WorktreeNotFound,
                    "The selected worktree no longer exists",
                    None,
                )
            })?;
            if worktree.missing {
                return Err(worktree_error(
                    WorktreeErrorCode::WorktreeNotFound,
                    "The selected worktree directory is missing; recreate it first",
                    Some(worktree.path),
                ));
            }
            project_workspace_path = worktree.project_workspace_path.clone();
            request.workspace_path = worktree.path.clone();
            SessionExecutionTarget {
                kind: SessionExecutionTargetKind::ExistingWorktree,
                worktree_id: Some(worktree.worktree_id),
                root_path: worktree.path,
                base_ref: worktree.branch.clone(),
                base_commit: Some(worktree.head),
                branch: worktree.branch,
                lifecycle: Some(worktree.lifecycle),
            }
        }
    };
    request.project_workspace_path = Some(project_workspace_path.clone());
    // The project (storage) workspace is the source record's owning project:
    // itself for a main checkout, or `main_workspace_id` for a linked worktree.
    let project_workspace_id = source_workspace
        .project_workspace_id()
        .ok()
        .map(str::to_owned);

    let tracked_worktree_workspace_id = if resolved_execution_target.kind
        != SessionExecutionTargetKind::Local
    {
        match app_state
            .workspace_service
            .track_workspace_activity(
                PathBuf::from(&request.workspace_path),
                WorkspaceCreateOptions::default(),
                WorkspaceActivityMode::RefreshMetadata,
            )
            .await
        {
            Ok(workspace) => {
                request.workspace_id = Some(workspace.id.clone());
                Some(workspace.id)
            }
            Err(track_error) => {
                if let Some(worktree_id) = created_worktree_id.as_deref() {
                    if let Err(rollback_error) =
                        WorktreeService::rollback_created(&project_workspace_path, worktree_id)
                            .await
                    {
                        return Err(worktree_error(
                                WorktreeErrorCode::RollbackIncomplete,
                                format!(
                                    "Failed to register worktree workspace: {track_error}; rollback failed: {rollback_error}"
                                ),
                                Some(resolved_execution_target.root_path.clone()),
                            ));
                    }
                }
                return Err(worktree_error(
                    WorktreeErrorCode::IoFailed,
                    format!("Failed to register worktree workspace: {track_error}"),
                    None,
                ));
            }
        }
    } else {
        None
    };

    if let Err(error) = runtime
        .session_application()
        .ensure_configured_plugin_instance(desktop_session_scope(
            request.workspace_id.clone(),
            request.workspace_path.clone(),
            remote_conn.clone(),
            remote_ssh_host.clone(),
        ))
        .await
    {
        log::warn!("Desktop session creation plugin check failed: {}", error);
    }

    let effective_storage_root = desktop_session_storage_root(
        project_workspace_id.as_deref(),
        Some(&project_workspace_path),
        remote_conn.as_deref(),
        remote_ssh_host.as_deref(),
    )
    .await?;
    let meta_store = session_metadata_store_for_storage_root(&effective_storage_root);

    if is_idempotent_managed_create {
        let session_id = request
            .session_id
            .as_deref()
            .ok_or_else(|| "Idempotent worktree session requires a session ID".to_string())?;
        let existing = meta_store
            .load_metadata(session_id)
            .await
            .map_err(|error| format!("Failed to check existing worktree session: {error}"))?;
        if let Some(metadata) = existing {
            let target_matches = metadata.workspace_path.as_deref()
                == Some(request.workspace_path.as_str())
                && metadata
                    .execution_target
                    .as_ref()
                    .and_then(|target| target.worktree_id.as_deref())
                    == resolved_execution_target.worktree_id.as_deref();
            if !target_matches {
                return Err(format!(
                    "Session ID {session_id} already exists with a different worktree target"
                ));
            }
            return existing_session_create_response(&request, &metadata);
        }
    }

    if is_idempotent_review_create(&request) {
        let session_id = request
            .session_id
            .as_deref()
            .ok_or_else(|| "Idempotent Review session requires a session ID".to_string())?;
        let existing = meta_store
            .load_metadata(session_id)
            .await
            .map_err(|error| format!("Failed to check existing session: {error}"))?;
        if let Some(mut metadata) = existing {
            let response = existing_session_create_response(&request, &metadata)?;
            let mut repaired = false;
            if metadata.relationship.is_none() && request.relationship.is_some() {
                metadata.relationship = request.relationship.clone();
                repaired = true;
            }
            if metadata.deep_review_run_manifest.is_none()
                && request.deep_review_run_manifest.is_some()
            {
                metadata.deep_review_run_manifest = request.deep_review_run_manifest.clone();
                repaired = true;
            }
            if metadata.review_target_evidence.is_none() && request.review_target_evidence.is_some()
            {
                metadata.review_target_evidence = request.review_target_evidence.clone();
                repaired = true;
            }
            if repaired {
                // Repairing persisted metadata is a session mutation; it must
                // hold runtime ownership of the project workspace, resolved by
                // record ID first like every other desktop mutation.
                runtime
                    .session_application()
                    .ensure_workspace_runtime_ownership(desktop_session_scope(
                        project_workspace_id.clone(),
                        project_workspace_path.clone(),
                        remote_conn.clone(),
                        remote_ssh_host.clone(),
                    ))
                    .await
                    .map_err(|error| error.to_string())?;
                meta_store
                    .save_metadata(&metadata)
                    .await
                    .map_err(|error| {
                        format!("Failed to repair Review session metadata: {error}")
                    })?;
            }
            return Ok(response);
        }
    }

    let session_kind = request.session_kind.unwrap_or_default();
    let execution_workspace_path = request.workspace_path.clone();
    let worktree_recovery_path = execution_workspace_path.clone();
    let session_id = request
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let cfg = request.config.as_ref();
    let model_id = cfg.and_then(|c| c.model_name.clone());
    let reasoning_preset = cfg.and_then(|c| c.reasoning_preset.clone());

    let mut metadata = SessionMetadata::new(
        session_id.clone(),
        request.session_name.clone(),
        request.agent_type.clone(),
        model_id.clone().unwrap_or_default(),
    );
    metadata.session_kind = session_kind;
    metadata.workspace_path = Some(execution_workspace_path.clone());
    metadata.project_workspace_path = Some(project_workspace_path.clone());
    metadata.execution_target = Some(resolved_execution_target.clone());
    metadata.workspace_id = request.workspace_id.clone();
    metadata.project_workspace_id = project_workspace_id.clone();
    metadata.workspace_hostname = Some(
        remote_ssh_host
            .clone()
            .unwrap_or_else(|| "localhost".to_string()),
    );
    metadata.relationship = request.relationship.clone();
    metadata.deep_review_run_manifest = request.deep_review_run_manifest.clone();
    metadata.review_target_evidence = request.review_target_evidence.clone();

    let state_json = serde_json::json!({
        "schema_version": openbitfun_core::service::session::SESSION_STORAGE_SCHEMA_VERSION,
        "config": {
            "max_context_tokens": cfg.and_then(|c| c.max_context_tokens).unwrap_or(128128),
            "auto_compact": cfg.and_then(|c| c.auto_compact).unwrap_or(true),
            "enable_tools": cfg.and_then(|c| c.enable_tools).unwrap_or(true),
            "safe_mode": cfg.and_then(|c| c.safe_mode).unwrap_or(true),
            "max_turns": cfg.and_then(|c| c.max_turns).unwrap_or(200),
            "enable_context_compression": cfg.and_then(|c| c.enable_context_compression).unwrap_or(true),
            "workspace_path": execution_workspace_path,
            "project_workspace_path": project_workspace_path,
            "execution_target": resolved_execution_target,
            "workspace_id": request.workspace_id,
            "project_workspace_id": project_workspace_id,
            "remote_connection_id": remote_conn,
            "remote_ssh_host": remote_ssh_host,
            "model_id": model_id,
            "reasoning_preset": reasoning_preset,
        },
        "snapshot_session_id": null,
        "compression_state": {
            "last_compression_at": null,
            "compression_count": 0
        },
        "runtime_state": "Idle"
    });

    let persist_result: Result<(), String> = async {
        meta_store
            .save_metadata(&metadata)
            .await
            .map_err(|e| e.to_string())?;
        let sessions_dir =
            openbitfun_core::service::workspace_runtime::get_workspace_runtime_service_arc()
                .context_for_local_workspace(&effective_storage_root)
                .sessions_dir;
        let layout = openbitfun_core::service::session::SessionStorageLayout::new(sessions_dir);
        layout
            .ensure_session_dir(&session_id)
            .await
            .map_err(|e| format!("Failed to create session dir: {e}"))?;
        let state_path = layout.state_path(&session_id);
        openbitfun_services_core::json_store::JsonFileStore
            .write_atomic_strict(&state_path, &state_json)
            .await
            .map_err(|e| format!("Failed to persist session state: {e}"))?;
        Ok(())
    }
    .await;

    if let Err(create_error) = persist_result {
        let mut rollback_issues = Vec::new();
        if let Some(workspace_id) = tracked_worktree_workspace_id.as_deref() {
            if let Err(remove_error) = app_state
                .workspace_service
                .remove_workspace(workspace_id)
                .await
            {
                warn!(
                    "Failed to remove rolled back worktree workspace registration: {}",
                    remove_error
                );
                rollback_issues.push(format!(
                    "workspace registration could not be removed: {remove_error}"
                ));
            }
        }
        if let Some(worktree_id) = created_worktree_id.as_deref() {
            if let Err(rollback_error) =
                WorktreeService::rollback_created(&project_workspace_path, worktree_id).await
            {
                rollback_issues.push(format!("worktree could not be removed: {rollback_error}"));
            }
        }
        if !rollback_issues.is_empty() {
            return Err(worktree_error(
                WorktreeErrorCode::RollbackIncomplete,
                format!(
                    "Failed to create session: {create_error}; {}",
                    rollback_issues.join("; ")
                ),
                Some(worktree_recovery_path),
            ));
        }
        return Err(format!("Failed to create session: {create_error}"));
    }

    let mut response = AgentSessionCreateResult::new(
        metadata.session_id.clone(),
        metadata.session_name.clone(),
        metadata.agent_type.clone(),
    );
    response.workspace_path = metadata.workspace_path.clone();
    response.model_id =
        (!metadata.model_name.trim().is_empty()).then(|| metadata.model_name.clone());
    response.workspace_id = request.workspace_id.clone();
    response.project_workspace_path = metadata.project_workspace_path.clone();
    response.execution_target = metadata.execution_target.clone();
    Ok(response)
}

#[tauri::command]
pub async fn update_session_mode(
    runtime: State<'_, DesktopRuntimeContext>,
    kernel_manager: State<'_, Arc<DesktopKernelManager>>,
    request: UpdateSessionModeRequest,
) -> Result<(), String> {
    let session_id = request.session_id.trim().to_string();
    if session_id.is_empty() {
        return Err("session_id is required".to_string());
    }
    if kernel_manager.has_session(&session_id) {
        if let Some(preset_id) = SessionEngineRouter::map_agent_type_to_preset(&request.mode_id) {
            if let Err(err) = kernel_manager.switch_preset(&session_id, &preset_id).await {
                log::warn!(
                    "Failed to hot-swap flint-kernel preset for session {}: {}",
                    session_id,
                    err
                );
            }
        }
    }
    ensure_session_loaded_for_selector_update(
        runtime.inner(),
        &session_id,
        request.workspace_id,
        request.workspace_path,
        request.remote_connection_id,
        request.remote_ssh_host,
        request.include_internal,
    )
    .await?;
    runtime
        .agent_runtime()
        .update_session_mode(AgentSessionModeUpdateRequest {
            session_id,
            mode_id: request.mode_id,
            agent_route_key: None,
        })
        .await
        .map_err(|error| format!("Failed to update session mode: {}", error.into_message()))
}

#[tauri::command]
pub async fn update_session_model(
    runtime: State<'_, DesktopRuntimeContext>,
    kernel_manager: State<'_, Arc<DesktopKernelManager>>,
    request: UpdateSessionModelRequest,
) -> Result<(), String> {
    let session_id = request.session_id.trim().to_string();
    if session_id.is_empty() {
        return Err("session_id is required".to_string());
    }
    if kernel_manager.has_session(&session_id) {
        if let Err(err) = kernel_manager
            .switch_model(&session_id, &request.model_name)
            .await
        {
            log::warn!(
                "Failed to hot-swap flint-kernel model for session {}: {}",
                session_id,
                err
            );
        }
    }
    if runtime
        .session_application()
        .update_unloaded_session_model(
            DesktopSessionScopeRequest {
                workspace_id: request.workspace_id,
                workspace_path: request.workspace_path.unwrap_or_default(),
                remote_connection_id: request.remote_connection_id,
                remote_ssh_host: request.remote_ssh_host,
            },
            &session_id,
            &request.model_name,
            request
                .reasoning_preset
                .as_ref()
                .and_then(|value| value.as_deref()),
            request.include_internal,
            request.routing_mode.as_deref(),
        )
        .await
        .map_err(|error| error.to_string())?
    {
        return Ok(());
    }
    let reasoning_update = if request.routing_mode.is_some() {
        Some(request.reasoning_preset.flatten())
    } else {
        request.reasoning_preset
    };
    let update_result = match reasoning_update {
        Some(reasoning_preset) => {
            let reasoning_preset = reasoning_preset
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(ToOwned::to_owned);
            runtime
                .agent_runtime()
                .update_session_model_selection(AgentSessionModelSelectionUpdateRequest {
                    session_id,
                    selection: AgentSessionModelSelection {
                        model_id: request.model_name,
                        reasoning_preset,
                        routing_mode: request.routing_mode,
                    },
                })
                .await
        }
        None => {
            runtime
                .agent_runtime()
                .update_session_model(AgentSessionModelUpdateRequest {
                    session_id,
                    model_id: request.model_name,
                })
                .await
        }
    };
    update_result
        .map_err(|error| format!("Failed to update session model: {}", error.into_message()))
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ModelRoutingStatusRequest {
    pub session_id: Option<String>,
    pub workspace_id: Option<String>,
    pub workspace_path: Option<String>,
    pub remote_connection_id: Option<String>,
    pub remote_ssh_host: Option<String>,
    #[serde(default)]
    pub include_internal: bool,
    #[serde(default)]
    pub probe: bool,
}

#[tauri::command]
pub async fn get_model_routing_status(
    runtime: State<'_, DesktopRuntimeContext>,
    request: ModelRoutingStatusRequest,
) -> Result<openbitfun_core::service::host_bridges::model_routing::ModelRoutingStatus, String> {
    if let Some(id) = request.session_id.as_deref() {
        let _ = read_session_header_for_selector(
            runtime.inner(),
            id,
            request.workspace_id,
            request.workspace_path,
            request.remote_connection_id,
            request.remote_ssh_host,
            request.include_internal,
        )
        .await?;
    }
    Ok(
        openbitfun_core::service::host_bridges::model_routing::unavailable_model_routing_status(),
    )
}

fn map_session_permission_mode_to_acp(
    mode: Option<PermissionMode>,
) -> Option<openbitfun_acp::client::AcpClientPermissionMode> {
    mode.map(|value| match value {
        PermissionMode::Ask => openbitfun_acp::client::AcpClientPermissionMode::Ask,
        PermissionMode::AutoApprove | PermissionMode::FullAccess => {
            openbitfun_acp::client::AcpClientPermissionMode::AllowOnce
        }
    })
}

async fn resolve_session_state_json_path(
    session_id: &str,
    workspace_id: Option<&str>,
    workspace_path: Option<&str>,
    remote_connection_id: Option<&str>,
    remote_ssh_host: Option<&str>,
) -> Option<PathBuf> {
    let has_ws_id = workspace_id.map(str::trim).is_some_and(|s| !s.is_empty());
    let has_ws_path = workspace_path.map(str::trim).is_some_and(|s| !s.is_empty());
    if !has_ws_id && !has_ws_path {
        return None;
    }
    let storage_root = desktop_session_storage_root(
        workspace_id,
        workspace_path,
        remote_connection_id,
        remote_ssh_host,
    )
    .await
    .ok()?;
    let sessions_dir = openbitfun_core::service::workspace_runtime::get_workspace_runtime_service_arc()
        .context_for_local_workspace(&storage_root)
        .sessions_dir;
    Some(openbitfun_core::service::session::SessionStorageLayout::new(sessions_dir).state_path(session_id))
}

async fn read_persisted_session_permission_mode(
    session_id: &str,
    workspace_id: Option<&str>,
    workspace_path: Option<&str>,
    remote_connection_id: Option<&str>,
    remote_ssh_host: Option<&str>,
) -> Option<PermissionMode> {
    let state_path = resolve_session_state_json_path(
        session_id,
        workspace_id,
        workspace_path,
        remote_connection_id,
        remote_ssh_host,
    )
    .await?;
    let raw = tokio::fs::read_to_string(&state_path).await.ok()?;
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let raw_mode = value.pointer("/config/permission_mode")?;
    serde_json::from_value::<PermissionMode>(raw_mode.clone())
        .ok()
        .or_else(|| raw_mode.as_str().and_then(PermissionMode::parse))
}

async fn persist_session_permission_mode(
    session_id: &str,
    workspace_id: Option<&str>,
    workspace_path: Option<&str>,
    remote_connection_id: Option<&str>,
    remote_ssh_host: Option<&str>,
    mode: Option<PermissionMode>,
) -> Result<(), String> {
    let Some(state_path) = resolve_session_state_json_path(
        session_id,
        workspace_id,
        workspace_path,
        remote_connection_id,
        remote_ssh_host,
    )
    .await
    else {
        return Ok(());
    };

    let mut root = match tokio::fs::read_to_string(&state_path).await {
        Ok(raw) => serde_json::from_str::<serde_json::Value>(&raw)
            .unwrap_or_else(|_| serde_json::json!({ "schema_version": 1, "config": {} })),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            if mode.is_none() {
                return Ok(());
            }
            serde_json::json!({ "schema_version": 1, "config": {} })
        }
        Err(err) => {
            return Err(format!(
                "Failed to read session state for permission mode update: {err}"
            ))
        }
    };

    if !root.is_object() {
        root = serde_json::json!({ "schema_version": 1, "config": {} });
    }
    let root_obj = root.as_object_mut().expect("root is object");
    let config_entry = root_obj
        .entry("config".to_string())
        .or_insert_with(|| serde_json::json!({}));
    if !config_entry.is_object() {
        *config_entry = serde_json::json!({});
    }
    let config_obj = config_entry.as_object_mut().expect("config is object");
    match mode {
        Some(value) => {
            let serialized = serde_json::to_value(value)
                .map_err(|err| format!("Failed to serialize permission mode: {err}"))?;
            config_obj.insert("permission_mode".to_string(), serialized);
        }
        None => {
            config_obj.remove("permission_mode");
        }
    }

    if let Some(parent) = state_path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|err| format!("Failed to create session state dir: {err}"))?;
    }
    let encoded = serde_json::to_vec_pretty(&root)
        .map_err(|err| format!("Failed to encode session state: {err}"))?;
    let tmp_path = state_path.with_extension(format!("json.tmp.{}", uuid::Uuid::new_v4()));
    tokio::fs::write(&tmp_path, encoded)
        .await
        .map_err(|err| format!("Failed to write temp session state: {err}"))?;
    if let Err(err) = tokio::fs::rename(&tmp_path, &state_path).await {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return Err(format!("Failed to commit session state: {err}"));
    }
    Ok(())
}

/// Sets the tool permission mode this session runs with.
///
/// The mode is a per-session selector, so switching it in one conversation
/// leaves every other open session on its own selection. Passing no mode clears
/// the override and returns the session to the user-level default.
#[tauri::command]
pub async fn update_session_permission_mode(
    app_state: State<'_, AppState>,
    kernel_manager: State<'_, Arc<DesktopKernelManager>>,
    request: UpdateSessionPermissionModeRequest,
) -> Result<SessionPermissionModeResponse, String> {
    let session_id = request.session_id.trim().to_string();
    if session_id.is_empty() {
        return Err("session_id is required".to_string());
    }
    let mode = match request.mode.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(value) => Some(
            PermissionMode::parse(value)
                .ok_or_else(|| format!("unsupported permission mode: {value}"))?,
        ),
    };

    if let Some(acp_service) = app_state.acp_client_service.as_ref() {
        acp_service.set_session_permission_mode(&session_id, map_session_permission_mode_to_acp(mode));
    }
    kernel_manager.set_session_permission_mode(&session_id, mode);

    persist_session_permission_mode(
        &session_id,
        request.workspace_id.as_deref(),
        request.workspace_path.as_deref(),
        request.remote_connection_id.as_deref(),
        request.remote_ssh_host.as_deref(),
        mode,
    )
    .await?;

    let requested_turn_id = request
        .turn_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());

    if let Some(turn_id) = requested_turn_id {
        kernel_manager.clear_active_turn_permission_mode(&session_id, Some(turn_id));
    }

    let active_turn_id = requested_turn_id
        .filter(|_| kernel_manager.is_session_busy(&session_id))
        .map(str::to_string);
    Ok(SessionPermissionModeResponse {
        mode: kernel_manager.session_permission_mode(&session_id),
        turn_mode: active_turn_id
            .as_deref()
            .and_then(|turn_id| kernel_manager.active_turn_permission_mode(&session_id, turn_id)),
        active_turn_id,
    })
}

/// Replaces or clears the temporary mode for one exact active turn.
///
/// This is intentionally a distinct command from the session setter: a new
/// frontend talking to an older backend must fail loudly instead of having an
/// unknown scope field ignored and accidentally persisting a one-off choice.
#[tauri::command]
pub async fn update_active_turn_permission_mode(
    kernel_manager: State<'_, Arc<DesktopKernelManager>>,
    request: UpdateActiveTurnPermissionModeRequest,
) -> Result<SessionPermissionModeResponse, String> {
    let session_id = request.session_id.trim().to_string();
    let turn_id = request.turn_id.trim().to_string();
    if session_id.is_empty() {
        return Err("session_id is required".to_string());
    }
    if turn_id.is_empty() {
        return Err("turn_id is required".to_string());
    }
    let mode = match request.mode.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(value) => Some(
            PermissionMode::parse(value)
                .ok_or_else(|| format!("unsupported permission mode: {value}"))?,
        ),
    };

    if !kernel_manager.is_session_busy(&session_id) {
        return Err(format!(
            "Turn is no longer active for this session: session_id={session_id}, turn_id={turn_id}"
        ));
    }

    kernel_manager.set_active_turn_permission_mode(&session_id, &turn_id, mode);
    Ok(SessionPermissionModeResponse {
        mode: kernel_manager.session_permission_mode(&session_id),
        turn_mode: kernel_manager.active_turn_permission_mode(&session_id, &turn_id),
        active_turn_id: Some(turn_id),
    })
}

/// Reads the session's own permission mode selection.
///
/// `null` means the session never chose one and follows the user-level default.
#[tauri::command]
pub async fn get_session_permission_mode(
    app_state: State<'_, AppState>,
    kernel_manager: State<'_, Arc<DesktopKernelManager>>,
    request: UpdateSessionPermissionModeRequest,
) -> Result<SessionPermissionModeResponse, String> {
    let session_id = request.session_id.trim().to_string();
    if session_id.is_empty() {
        return Err("session_id is required".to_string());
    }

    let effective_mode = match kernel_manager.session_permission_mode(&session_id) {
        Some(mode) => Some(mode),
        None => {
            let persisted = read_persisted_session_permission_mode(
                &session_id,
                request.workspace_id.as_deref(),
                request.workspace_path.as_deref(),
                request.remote_connection_id.as_deref(),
                request.remote_ssh_host.as_deref(),
            )
            .await;
            if let Some(mode) = persisted {
                kernel_manager.set_session_permission_mode(&session_id, Some(mode));
            }
            persisted
        }
    };

    if let Some(acp_service) = app_state.acp_client_service.as_ref() {
        if let Some(acp_mode) = map_session_permission_mode_to_acp(effective_mode) {
            acp_service.set_session_permission_mode(&session_id, Some(acp_mode));
        }
    }

    let requested_turn_id = request
        .turn_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let active_turn_id = requested_turn_id
        .filter(|_| kernel_manager.is_session_busy(&session_id))
        .map(str::to_string);
    Ok(SessionPermissionModeResponse {
        mode: effective_mode,
        turn_mode: active_turn_id
            .as_deref()
            .and_then(|turn_id| kernel_manager.active_turn_permission_mode(&session_id, turn_id)),
        active_turn_id,
    })
}

pub(crate) async fn read_session_header_for_selector(
    runtime: &DesktopRuntimeContext,
    session_id: &str,
    workspace_id: Option<String>,
    workspace_path: Option<String>,
    remote_connection_id: Option<String>,
    remote_ssh_host: Option<String>,
    include_internal: bool,
) -> Result<DesktopSessionHeader, String> {
    let workspace_id = workspace_id
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty());
    let workspace_path = workspace_path
        .map(|path| path.trim().to_string())
        .unwrap_or_default();
    runtime
        .session_application()
        .read_session_header(
            desktop_session_scope(
                workspace_id,
                workspace_path,
                remote_connection_id,
                remote_ssh_host,
            ),
            session_id,
            include_internal,
        )
        .await
        .map_err(|error| error.to_string())
}

pub(crate) async fn ensure_session_loaded_for_selector_update(
    runtime: &DesktopRuntimeContext,
    session_id: &str,
    workspace_id: Option<String>,
    workspace_path: Option<String>,
    remote_connection_id: Option<String>,
    remote_ssh_host: Option<String>,
    include_internal: bool,
) -> Result<(), String> {
    let workspace_id = workspace_id
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty());
    let workspace_path = workspace_path
        .map(|path| path.trim().to_string())
        .filter(|path| !path.is_empty());
    if workspace_id.is_none() && workspace_path.is_none() {
        return Ok(());
    }
    runtime
        .session_application()
        .ensure_session_loaded(
            desktop_session_scope(
                workspace_id,
                workspace_path.unwrap_or_default(),
                remote_connection_id,
                remote_ssh_host,
            ),
            session_id,
            include_internal,
        )
        .await
        .map_err(selector_update_restore_error)?;
    Ok(())
}

/// Keeps a Session restore failure readable without burying its stable code.
///
/// Callers recognize `session_in_use` and `outcome_unknown` by the message
/// prefix, so wrapping those two in prose would make a recognizable state look
/// like a generic failure. Every other reason keeps the selector-update context.
fn selector_update_restore_error(error: DesktopSessionApplicationError) -> String {
    let carries_stable_code = matches!(
        error,
        DesktopSessionApplicationError::SessionInUse(_)
            | DesktopSessionApplicationError::OutcomeUnknown(_)
    );
    let message = error.to_string();
    if carries_stable_code {
        return message;
    }
    format!("Failed to restore session before selector update: {message}")
}

#[tauri::command]
pub async fn reload_session_context(
    runtime: State<'_, DesktopRuntimeContext>,
    request: openbitfun_runtime_ports::AgentContextReloadRequest,
) -> Result<(), String> {
    runtime
        .session_application()
        .reload_session_context(request)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn update_session_title(
    runtime: State<'_, DesktopRuntimeContext>,
    request: UpdateSessionTitleRequest,
) -> Result<String, String> {
    let session_id = request.session_id.trim();
    if session_id.is_empty() {
        return Err("session_id is required".to_string());
    }

    let workspace_id = request
        .workspace_id
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty());
    let workspace_path = request
        .workspace_path
        .map(|path| path.trim().to_string())
        .filter(|path| !path.is_empty());
    let scope = (workspace_id.is_some() || workspace_path.is_some()).then(|| {
        desktop_session_scope(
            workspace_id,
            workspace_path.unwrap_or_default(),
            request.remote_connection_id,
            request.remote_ssh_host,
        )
    });
    runtime
        .session_application()
        .rename_session(scope, session_id.to_string(), request.title)
        .await
        .map_err(desktop_update_session_title_error)
}

fn desktop_update_session_title_error(error: DesktopSessionApplicationError) -> String {
    match error {
        DesktopSessionApplicationError::Validation(message) => message,
        DesktopSessionApplicationError::RestoreBeforeRename(message) => {
            format!("Failed to restore session before renaming: {message}")
        }
        DesktopSessionApplicationError::OutcomeUnknown(message) => {
            format!("outcome_unknown: {message}")
        }
        error => format!("Failed to update session title: {error}"),
    }
}

/// Load the session into the coordinator process when it exists on disk but is not in memory.
/// Uses the same remote→local session path mapping as `restore_session`.
#[tauri::command]
pub async fn ensure_coordinator_session(
    runtime: State<'_, DesktopRuntimeContext>,
    request: EnsureCoordinatorSessionRequest,
) -> Result<(), String> {
    let session_id = request.session_id.trim();
    if session_id.is_empty() {
        return Err("session_id is required".to_string());
    }
    runtime
        .session_application()
        .ensure_session_loaded(
            DesktopSessionScopeRequest {
                workspace_id: request.workspace_id.clone(),
                workspace_path: request.workspace_path.clone(),
                remote_connection_id: request.remote_connection_id.clone(),
                remote_ssh_host: request.remote_ssh_host.clone(),
            },
            session_id,
            request.include_internal,
        )
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn manage_dialog_queue(
    runtime: State<'_, DesktopRuntimeContext>,
    request: openbitfun_runtime_ports::DialogQueueRequest,
) -> Result<openbitfun_runtime_ports::DialogQueueSnapshot, String> {
    runtime
        .agent_runtime()
        .manage_dialog_queue(request)
        .await
        .map_err(|e| e.into_message())
}

#[tauri::command]
pub async fn start_dialog_turn(
    app: AppHandle,
    runtime: State<'_, DesktopRuntimeContext>,
    app_state: State<'_, AppState>,
    kernel_manager: State<'_, Arc<DesktopKernelManager>>,
    request: StartDialogTurnRequest,
) -> Result<StartDialogTurnResponse, String> {
    let effective_workspace_path = request
        .project_workspace_path
        .as_deref()
        .or(request.workspace_path.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let requested_preset_override = request
        .user_message_metadata
        .as_ref()
        .and_then(|v| v.get("kernelPreset").or_else(|| v.get("kernel_preset")))
        .and_then(|v| v.as_str());
    let active_legacy_turn = runtime
        .session_application()
        .is_legacy_session_processing(&request.session_id);
    let config_use_flint_kernel = kernel_manager.is_config_enabled().await;
    let route = SessionEngineRouter::resolve(&RouteDecisionInput {
        agent_type: &request.agent_type,
        workspace_path: effective_workspace_path,
        config_use_flint_kernel,
        env_override: EnvEngineOverride::from_process_env(),
        already_open_in_kernel: kernel_manager.has_session(&request.session_id),
        active_legacy_turn,
        requested_preset_override,
    });

    if let EngineRoute::FlintKernel { preset_id } = route {
        if let Some(ws_path) = effective_workspace_path {
            let legacy_session_dir = desktop_session_storage_root(
                request.workspace_id.as_deref(),
                Some(ws_path),
                request.remote_connection_id.as_deref(),
                request.remote_ssh_host.as_deref(),
            )
            .await
            .ok()
            .map(|root| root.join(&request.session_id).to_string_lossy().into_owned());

            let ssh_manager = app_state.ssh_manager.read().await.clone();
            let remote_file_service = app_state.remote_file_service.read().await.clone();
            let open_req = OpenKernelSessionRequest {
                session_id: request.session_id.clone(),
                workspace_path: ws_path.to_string(),
                workspace_id: request.workspace_id.clone(),
                remote_connection_id: request.remote_connection_id.clone(),
                preset_id: Some(preset_id),
                model_id: None,
                permission_policy: None,
                assistant_id: None,
                is_assistant_workspace: None,
                inject_chief_context: None,
                legacy_session_dir,
            };

            match kernel_manager
                .open_session(open_req, app, ssh_manager, remote_file_service)
                .await
            {
                Ok(_) => {
                    kernel_manager.prepare_turn_context(
                        &request.session_id,
                        TurnStartMetadata {
                            user_input: request.user_input.clone(),
                            original_user_input: request.original_user_input.clone(),
                            user_message_metadata: request.user_message_metadata.clone(),
                            workspace_path: Some(ws_path.to_string()),
                            workspace_id: request.workspace_id.clone(),
                            remote_connection_id: request.remote_connection_id.clone(),
                        },
                    );
                    let images: Vec<serde_json::Value> = request
                        .image_contexts
                        .as_ref()
                        .map(|list| {
                            list.iter()
                                .filter_map(|img| {
                                    img.data_url.as_deref().map(|url| {
                                        serde_json::json!({
                                            "type": "input_image",
                                            "image_url": url,
                                        })
                                    })
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    kernel_manager.submit_turn(
                        &request.session_id,
                        request.user_input,
                        images,
                    )?;
                    return Ok(StartDialogTurnResponse {
                        success: true,
                        message: "Dialog turn started (flint-kernel)".to_string(),
                    });
                }
                Err(err) => {
                    warn!(
                        "flint-kernel open_session fell back to legacy engine: session_id={}, error={}",
                        request.session_id, err
                    );
                }
            }
        }
    }

    let runtime_request = desktop_dialog_turn_request(request)?;

    runtime
        .agent_runtime()
        .submit_dialog_turn(runtime_request)
        .await
        .map_err(|error| format!("Failed to start dialog turn: {}", error.into_message()))?;

    Ok(StartDialogTurnResponse {
        success: true,
        message: "Dialog turn started".to_string(),
    })
}

fn desktop_dialog_turn_request(
    request: StartDialogTurnRequest,
) -> Result<AgentDialogTurnRequest, String> {
    let StartDialogTurnRequest {
        session_id,
        user_input,
        original_user_input,
        agent_type,
        workspace_id,
        workspace_path,
        project_workspace_path,
        remote_connection_id,
        remote_ssh_host,
        turn_id,
        execution,
        image_contexts,
        user_message_metadata,
    } = request;

    let policy = DialogSubmissionPolicy::for_source(DialogTriggerSource::DesktopUi);
    let attachments = match image_contexts.filter(|images| !images.is_empty()) {
        Some(images) => resolve_missing_image_payloads(images)?
            .into_iter()
            .map(desktop_image_attachment)
            .collect(),
        None => Vec::new(),
    };
    let metadata = desktop_user_message_metadata(user_message_metadata);

    Ok(AgentDialogTurnRequest {
        session_id,
        message: user_input,
        output_schema: None,
        original_message: original_user_input,
        turn_id,
        execution,
        agent_type,
        workspace_path: project_workspace_path.or(workspace_path),
        workspace_id: workspace_id
            .map(|id| id.trim().to_string())
            .filter(|id| !id.is_empty()),
        remote_connection_id,
        remote_ssh_host,
        policy,
        reply_route: None,
        prepended_reminders: Vec::new(),
        attachments,
        metadata,
    })
}

pub(super) fn desktop_user_message_metadata(
    metadata: Option<serde_json::Value>,
) -> serde_json::Map<String, serde_json::Value> {
    match metadata {
        Some(serde_json::Value::Object(metadata)) => metadata,
        Some(metadata) => serde_json::Map::from_iter([("raw_metadata".to_string(), metadata)]),
        None => serde_json::Map::new(),
    }
}

pub(super) fn desktop_image_attachment(image: ImageContextData) -> AgentInputAttachment {
    let mut metadata = serde_json::Map::new();
    if let Some(image_path) = image.image_path {
        metadata.insert(
            "imagePath".to_string(),
            serde_json::Value::String(image_path),
        );
    }
    if let Some(data_url) = image.data_url {
        metadata.insert("dataUrl".to_string(), serde_json::Value::String(data_url));
    }
    metadata.insert(
        "mimeType".to_string(),
        serde_json::Value::String(image.mime_type),
    );
    if let Some(image_metadata) = image.metadata {
        metadata.insert("metadata".to_string(), image_metadata);
    }

    AgentInputAttachment {
        kind: "remote_image".to_string(),
        id: image.id,
        metadata,
    }
}

#[tauri::command]
pub async fn compact_session(
    app: AppHandle,
    app_state: State<'_, AppState>,
    kernel_manager: State<'_, Arc<DesktopKernelManager>>,
    request: CompactSessionRequest,
) -> Result<CompactSessionResponse, String> {
    let session_id = request.session_id.trim();
    if session_id.is_empty() {
        return Err("session_id is required".to_string());
    }

    if !kernel_manager.has_session(session_id) {
        let workspace_path = if let Some(id) = request
            .workspace_id
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty())
        {
            app_state
                .workspace_service
                .require_workspace(id)
                .await
                .ok()
                .map(|ws| ws.root_path.to_string_lossy().into_owned())
                .or_else(|| {
                    request
                        .workspace_path
                        .as_deref()
                        .map(str::trim)
                        .filter(|v| !v.is_empty())
                        .map(str::to_string)
                })
        } else {
            request
                .workspace_path
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string)
        }
        .ok_or_else(|| "workspace_path or workspace_id is required to compact a closed session".to_string())?;

        let legacy_session_dir = desktop_session_storage_root(
            request.workspace_id.as_deref(),
            Some(&workspace_path),
            request.remote_connection_id.as_deref(),
            request.remote_ssh_host.as_deref(),
        )
        .await
        .ok()
        .map(|root| root.join(session_id).to_string_lossy().into_owned());

        let ssh_manager = app_state.ssh_manager.read().await.clone();
        let remote_file_service = app_state.remote_file_service.read().await.clone();
        kernel_manager
            .open_session(
                OpenKernelSessionRequest {
                    session_id: session_id.to_string(),
                    workspace_path,
                    workspace_id: request.workspace_id.clone(),
                    remote_connection_id: request.remote_connection_id.clone(),
                    preset_id: None,
                    model_id: None,
                    permission_policy: None,
                    assistant_id: None,
                    is_assistant_workspace: None,
                    inject_chief_context: None,
                    legacy_session_dir,
                },
                app,
                ssh_manager,
                remote_file_service,
            )
            .await
            .map_err(|e| format!("Failed to open session for compaction: {e}"))?;
    }

    let (turn_id, already_applied) = kernel_manager.compact_session(session_id, request.turn_id)?;
    Ok(CompactSessionResponse {
        already_applied,
        success: true,
        message: "Session compaction accepted (flint-kernel)".to_string(),
        turn_id,
    })
}

fn now_epoch_seconds_i64() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn emit_thread_goal_updated_event(app: &AppHandle, session_id: &str, goal: Option<ThreadGoal>) {
    let payload_goal = openbitfun_agent_runtime::thread_goal::thread_goal_event_payload(goal);
    let _ = crate::host_events::emit_host_event_or_tauri(
        app,
        "agentic://thread-goal-updated",
        &serde_json::json!({
            "sessionId": session_id,
            "goal": payload_goal,
        }),
    );
}

fn session_metadata_store_for_storage_root(
    storage_root: &Path,
) -> openbitfun_core::service::session::SessionMetadataStore {
    let sessions_dir = openbitfun_core::service::workspace_runtime::get_workspace_runtime_service_arc()
        .context_for_local_workspace(storage_root)
        .sessions_dir;
    openbitfun_core::service::session::SessionMetadataStore::new(sessions_dir)
}

async fn load_session_thread_goal_from_disk(
    storage_root: &Path,
    session_id: &str,
) -> Result<Option<ThreadGoal>, String> {
    let store = session_metadata_store_for_storage_root(storage_root);
    let metadata = store
        .load_metadata(session_id)
        .await
        .map_err(|error| error.to_string())?;
    Ok(metadata.and_then(|meta| {
        openbitfun_agent_runtime::thread_goal::thread_goal_from_custom_metadata(
            meta.custom_metadata.as_ref(),
            uuid::Uuid::new_v4().to_string(),
            now_epoch_seconds_i64(),
        )
    }))
}

async fn persist_session_thread_goal_to_disk(
    storage_root: &Path,
    session_id: &str,
    goal: Option<&ThreadGoal>,
) -> Result<(), String> {
    let store = session_metadata_store_for_storage_root(storage_root);
    let mut metadata = store
        .load_metadata(session_id)
        .await
        .map_err(|error| error.to_string())?
        .ok_or_else(|| format!("Session metadata not found: {session_id}"))?;

    let patch = match goal {
        Some(goal) => openbitfun_agent_runtime::thread_goal::thread_goal_patch(goal),
        None => openbitfun_agent_runtime::thread_goal::clear_thread_goal_patch(),
    };
    let mut map = match metadata.custom_metadata.take() {
        Some(serde_json::Value::Object(existing)) => existing,
        _ => serde_json::Map::new(),
    };
    if let serde_json::Value::Object(patch_map) = patch {
        for (k, v) in patch_map {
            if v.is_null() {
                map.remove(&k);
            } else {
                map.insert(k, v);
            }
        }
    }
    if goal.is_none() {
        map.remove(openbitfun_runtime_ports::GOAL_MODE_METADATA_KEY);
    }
    metadata.custom_metadata = if map.is_empty() {
        None
    } else {
        Some(serde_json::Value::Object(map))
    };
    store
        .save_metadata(&metadata)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn activate_session_goal(
    app: AppHandle,
    kernel_manager: State<'_, Arc<DesktopKernelManager>>,
    request: ActivateSessionGoalRequest,
) -> Result<ActivateSessionGoalResponse, String> {
    let session_id = request.session_id.trim();
    if session_id.is_empty() {
        return Err("session_id is required".to_string());
    }
    let objective = request
        .user_hint
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .ok_or_else(|| "Goal objective is required. Use /goal <objective>.".to_string())?;

    let storage_root = desktop_session_storage_root(
        request.workspace_id.as_deref(),
        request.workspace_path.as_deref(),
        request.remote_connection_id.as_deref(),
        request.remote_ssh_host.as_deref(),
    )
    .await?;

    let existing = load_session_thread_goal_from_disk(&storage_root, session_id).await?;
    let replace_existing = existing.is_some();
    let result = openbitfun_agent_runtime::thread_goal::build_set_thread_goal_result(
        openbitfun_agent_runtime::thread_goal::SetThreadGoalRequest {
            session_id: session_id.to_string(),
            existing,
            objective: Some(objective),
            status: Some(ThreadGoalStatus::Active),
            token_budget: None,
            replace_existing,
            now_epoch_seconds: now_epoch_seconds_i64(),
            new_goal_id: uuid::Uuid::new_v4().to_string(),
        },
    )
    .map_err(|error| error.to_string())?;

    persist_session_thread_goal_to_disk(&storage_root, session_id, Some(&result.goal)).await?;
    emit_thread_goal_updated_event(&app, session_id, Some(result.goal.clone()));

    if kernel_manager.has_session(session_id) {
        let prompt =
            openbitfun_agent_runtime::thread_goal::objective_updated_prompt(&result.goal);
        if kernel_manager.is_session_busy(session_id) {
            let _ = kernel_manager.steer_turn(session_id, prompt, Vec::new());
        } else {
            let _ = kernel_manager.submit_turn(session_id, prompt, Vec::new());
        }
    }

    Ok(ActivateSessionGoalResponse {
        success: true,
        goal: result.goal,
    })
}

#[tauri::command]
pub async fn get_session_thread_goal(
    startup_trace: State<'_, DesktopStartupTrace>,
    request: GetSessionThreadGoalRequest,
) -> Result<GetSessionThreadGoalResponse, String> {
    let trace_started = Instant::now();
    let result = async {
        let session_id = request.session_id.trim();
        if session_id.is_empty() {
            return Err("session_id is required".to_string());
        }
        let storage_root = desktop_session_storage_root(
            request.workspace_id.as_deref(),
            request.workspace_path.as_deref(),
            request.remote_connection_id.as_deref(),
            request.remote_ssh_host.as_deref(),
        )
        .await?;
        let goal = load_session_thread_goal_from_disk(&storage_root, session_id).await?;
        Ok(GetSessionThreadGoalResponse { goal })
    }
    .await;
    startup_trace.record_tauri_command_elapsed("get_session_thread_goal", None, trace_started);
    result
}

#[tauri::command]
pub async fn reset_memory(state: State<'_, AppState>) -> Result<ResetMemoryResponse, String> {
    let path_manager = state.workspace_service.path_manager().clone();
    let memories_root = path_manager.memories_root_dir();
    if memories_root.exists() {
        tokio::fs::remove_dir_all(&memories_root)
            .await
            .map_err(|error| format!("Failed to clear memory workspace: {}", error))?;
    }
    tokio::fs::create_dir_all(&memories_root)
        .await
        .map_err(|error| format!("Failed to recreate memory workspace: {}", error))?;
    let legacy_db = path_manager.user_data_dir().join("memory.db");
    if legacy_db.exists() {
        let _ = tokio::fs::remove_file(&legacy_db).await;
    }

    Ok(ResetMemoryResponse { success: true })
}

#[tauri::command]
pub async fn get_memory_paths(state: State<'_, AppState>) -> Result<MemoryPathsResponse, String> {
    let path_manager = state.workspace_service.path_manager().clone();
    let memories_root_dir = path_manager.memories_root_dir();
    tokio::fs::create_dir_all(&memories_root_dir)
        .await
        .map_err(|error| format!("Failed to create memory directory: {}", error))?;
    Ok(MemoryPathsResponse {
        memories_root_dir: memories_root_dir.to_string_lossy().to_string(),
    })
}

#[tauri::command]
pub async fn set_session_memory_mode(
    runtime: State<'_, DesktopRuntimeContext>,
    request: SetSessionMemoryModeRequest,
) -> Result<SetSessionMemoryModeResponse, String> {
    let session_id = request.session_id.trim();
    if session_id.is_empty() {
        return Err("session_id is required".to_string());
    }
    let mode = match request.mode.trim().to_ascii_lowercase().as_str() {
        "enabled" => SessionMemoryMode::Enabled,
        "disabled" => SessionMemoryMode::Disabled,
        "polluted" => {
            return Err("polluted memory mode is internal and cannot be set directly".to_string())
        }
        other => return Err(format!("unsupported memory mode: {other}")),
    };
    let storage_path = desktop_session_storage_root(
        request.workspace_id.as_deref(),
        request.workspace_path.as_deref(),
        request.remote_connection_id.as_deref(),
        request.remote_ssh_host.as_deref(),
    )
    .await?;

    runtime
        .session_application()
        .ensure_workspace_runtime_ownership(desktop_session_scope(
            request.workspace_id.clone(),
            request
                .workspace_path
                .clone()
                .unwrap_or_else(|| storage_path.to_string_lossy().to_string()),
            request.remote_connection_id.clone(),
            request.remote_ssh_host.clone(),
        ))
        .await
        .map_err(|error| error.to_string())?;

    let sessions_dir = openbitfun_core::service::workspace_runtime::get_workspace_runtime_service_arc()
        .context_for_local_workspace(&storage_path)
        .sessions_dir;
    let store = openbitfun_core::service::session::SessionMetadataStore::new(sessions_dir);
    let mut metadata = store
        .load_metadata(session_id)
        .await
        .map_err(|error| error.to_string())?
        .ok_or_else(|| format!("Session metadata not found: {session_id}"))?;
    metadata.memory_mode = mode;
    store
        .save_metadata(&metadata)
        .await
        .map_err(|error| error.to_string())?;

    Ok(SetSessionMemoryModeResponse {
        success: true,
        mode,
    })
}

#[tauri::command]
pub async fn clear_session_thread_goal(
    app: AppHandle,
    kernel_manager: State<'_, Arc<DesktopKernelManager>>,
    request: ClearSessionThreadGoalRequest,
) -> Result<(), String> {
    let session_id = request.session_id.trim();
    if session_id.is_empty() {
        return Err("session_id is required".to_string());
    }
    let storage_root = desktop_session_storage_root(
        request.workspace_id.as_deref(),
        request.workspace_path.as_deref(),
        request.remote_connection_id.as_deref(),
        request.remote_ssh_host.as_deref(),
    )
    .await?;
    persist_session_thread_goal_to_disk(&storage_root, session_id, None).await?;
    emit_thread_goal_updated_event(&app, session_id, None);
    if kernel_manager.is_session_busy(session_id) {
        let _ = kernel_manager.cancel_turn(session_id);
    }
    Ok(())
}

#[tauri::command]
pub async fn set_session_thread_goal_status(
    app: AppHandle,
    kernel_manager: State<'_, Arc<DesktopKernelManager>>,
    request: SetSessionThreadGoalStatusRequest,
) -> Result<ThreadGoal, String> {
    let session_id = request.session_id.trim();
    if session_id.is_empty() {
        return Err("session_id is required".to_string());
    }
    let status = match request.status.trim().to_ascii_lowercase().as_str() {
        "active" => ThreadGoalStatus::Active,
        "paused" => ThreadGoalStatus::Paused,
        "blocked" => ThreadGoalStatus::Blocked,
        "usageLimited" | "usage_limited" => ThreadGoalStatus::UsageLimited,
        "budgetLimited" | "budget_limited" => ThreadGoalStatus::BudgetLimited,
        "complete" => ThreadGoalStatus::Complete,
        other => return Err(format!("unsupported thread goal status: {other}")),
    };
    let storage_root = desktop_session_storage_root(
        request.workspace_id.as_deref(),
        request.workspace_path.as_deref(),
        request.remote_connection_id.as_deref(),
        request.remote_ssh_host.as_deref(),
    )
    .await?;
    let existing = load_session_thread_goal_from_disk(&storage_root, session_id).await?;
    let resuming = status == ThreadGoalStatus::Active
        && existing
            .as_ref()
            .is_some_and(|goal| openbitfun_agent_runtime::thread_goal::thread_goal_status_is_resumable(goal.status));
    let result = openbitfun_agent_runtime::thread_goal::build_set_thread_goal_result(
        openbitfun_agent_runtime::thread_goal::SetThreadGoalRequest {
            session_id: session_id.to_string(),
            existing,
            objective: None,
            status: Some(status),
            token_budget: None,
            replace_existing: false,
            now_epoch_seconds: now_epoch_seconds_i64(),
            new_goal_id: uuid::Uuid::new_v4().to_string(),
        },
    )
    .map_err(|error| error.to_string())?;

    persist_session_thread_goal_to_disk(&storage_root, session_id, Some(&result.goal)).await?;
    emit_thread_goal_updated_event(&app, session_id, Some(result.goal.clone()));

    if status == ThreadGoalStatus::Paused && kernel_manager.is_session_busy(session_id) {
        let _ = kernel_manager.cancel_turn(session_id);
    } else if resuming && result.goal.is_active() && kernel_manager.has_session(session_id) && !kernel_manager.is_session_busy(session_id) {
        let prompt = openbitfun_agent_runtime::thread_goal::continuation_prompt(&result.goal);
        let _ = kernel_manager.submit_turn(session_id, prompt, Vec::new());
    }

    Ok(result.goal)
}

#[tauri::command]
pub async fn update_session_thread_goal_objective(
    app: AppHandle,
    kernel_manager: State<'_, Arc<DesktopKernelManager>>,
    request: UpdateSessionThreadGoalObjectiveRequest,
) -> Result<ThreadGoal, String> {
    let session_id = request.session_id.trim();
    if session_id.is_empty() {
        return Err("session_id is required".to_string());
    }
    let objective = request.objective.trim();
    if objective.is_empty() {
        return Err("objective is required".to_string());
    }
    let storage_root = desktop_session_storage_root(
        request.workspace_id.as_deref(),
        request.workspace_path.as_deref(),
        request.remote_connection_id.as_deref(),
        request.remote_ssh_host.as_deref(),
    )
    .await?;
    let existing = load_session_thread_goal_from_disk(&storage_root, session_id)
        .await?
        .ok_or_else(|| format!("cannot edit goal for session {session_id}: no goal exists"))?;
    let result = openbitfun_agent_runtime::thread_goal::build_set_thread_goal_result(
        openbitfun_agent_runtime::thread_goal::SetThreadGoalRequest {
            session_id: session_id.to_string(),
            existing: Some(existing),
            objective: Some(objective.to_string()),
            status: Some(ThreadGoalStatus::Active),
            token_budget: None,
            replace_existing: false,
            now_epoch_seconds: now_epoch_seconds_i64(),
            new_goal_id: uuid::Uuid::new_v4().to_string(),
        },
    )
    .map_err(|error| error.to_string())?;

    persist_session_thread_goal_to_disk(&storage_root, session_id, Some(&result.goal)).await?;
    emit_thread_goal_updated_event(&app, session_id, Some(result.goal.clone()));

    if kernel_manager.has_session(session_id) {
        let prompt =
            openbitfun_agent_runtime::thread_goal::objective_updated_prompt(&result.goal);
        if kernel_manager.is_session_busy(session_id) {
            let _ = kernel_manager.steer_turn(session_id, prompt, Vec::new());
        } else {
            let _ = kernel_manager.submit_turn(session_id, prompt, Vec::new());
        }
    }

    Ok(result.goal)
}

#[tauri::command]
pub async fn ensure_assistant_bootstrap(
    app: AppHandle,
    runtime: State<'_, DesktopRuntimeContext>,
    app_state: State<'_, AppState>,
    kernel_manager: State<'_, Arc<DesktopKernelManager>>,
    request: EnsureAssistantBootstrapRequest,
) -> Result<EnsureAssistantBootstrapResponse, String> {
    // The assistant workspace is selected by ID; its root is only the IO
    // operand handed to the bootstrap. Pre-ID clients are upgraded once.
    let workspace = if let Some(id) = request
        .workspace_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
    {
        app_state
            .workspace_service
            .require_workspace(id)
            .await
            .map_err(|error| error.to_string())?
    } else {
        app_state
            .workspace_service
            .resolve_legacy_workspace_reference(None, &request.workspace_path, None, None)
            .await
            .map_err(|error| error.to_string())?
            .ok_or_else(|| "Assistant workspace ID is unavailable".to_string())?
    };
    if workspace.workspace_kind != WorkspaceKind::Assistant {
        return Err(format!(
            "Workspace {} is not an assistant workspace",
            workspace.id
        ));
    }

    let workspace_root = workspace.root_path.clone();
    let workspace_path_str = workspace_root.to_string_lossy().into_owned();
    openbitfun_core::service::ensure_workspace_persona_files_for_prompt(&workspace_root)
        .await
        .map_err(|e| format!("Failed to ensure assistant bootstrap persona files: {e}"))?;
    if !openbitfun_core::service::is_workspace_bootstrap_pending(&workspace_root) {
        return Ok(assistant_bootstrap_outcome_to_response(
            AssistantBootstrapEnsureOutcome::Skipped {
                session_id: request.session_id,
                reason: AssistantBootstrapSkipReason::BootstrapNotRequired,
            },
        ));
    }

    if kernel_manager.is_session_busy(&request.session_id) {
        return Ok(assistant_bootstrap_outcome_to_response(
            AssistantBootstrapEnsureOutcome::Skipped {
                session_id: request.session_id,
                reason: AssistantBootstrapSkipReason::SessionNotIdle,
            },
        ));
    }

    let existing_turns = runtime
        .session_application()
        .list_persisted_sessions(desktop_session_scope(
            Some(workspace.id.clone()),
            workspace_path_str.clone(),
            None,
            None,
        ))
        .await
        .ok()
        .and_then(|list| {
            list.into_iter()
                .find(|meta| meta.session_id == request.session_id)
                .map(|meta| meta.turn_count)
        })
        .unwrap_or(0);
    if existing_turns > 0 {
        return Ok(assistant_bootstrap_outcome_to_response(
            AssistantBootstrapEnsureOutcome::Skipped {
                session_id: request.session_id,
                reason: AssistantBootstrapSkipReason::SessionHasExistingTurns,
            },
        ));
    }

    let legacy_session_dir = desktop_session_storage_root(
        Some(&workspace.id),
        Some(&workspace_path_str),
        None,
        None,
    )
    .await
    .ok()
    .map(|root| root.join(&request.session_id).to_string_lossy().into_owned());

    let ssh_manager = app_state.ssh_manager.read().await.clone();
    let remote_file_service = app_state.remote_file_service.read().await.clone();
    let open_req = OpenKernelSessionRequest {
        session_id: request.session_id.clone(),
        workspace_path: workspace_path_str.clone(),
        workspace_id: Some(workspace.id.clone()),
        remote_connection_id: None,
        preset_id: Some("standard".to_string()),
        model_id: None,
        permission_policy: None,
        assistant_id: Some(workspace.id.clone()),
        is_assistant_workspace: Some(true),
        inject_chief_context: None,
        legacy_session_dir,
    };

    if let Err(detail) = kernel_manager
        .open_session(open_req, app, ssh_manager, remote_file_service)
        .await
    {
        return Ok(assistant_bootstrap_outcome_to_response(
            AssistantBootstrapEnsureOutcome::Blocked {
                session_id: request.session_id,
                reason: AssistantBootstrapBlockReason::ModelUnavailable,
                detail,
            },
        ));
    }

    let is_chinese = openbitfun_core::service::config::get_app_language_code()
        .await
        .starts_with("zh");
    let kickoff_query = if is_chinese {
        "请开始初始化"
    } else {
        "Please start bootstrap"
    };
    let expected_reply_language = if is_chinese { "Chinese" } else { "English" };
    let kickoff_reminder = format!(
        "This is an automatic bootstrap kickoff generated by the system because this assistant workspace still contains BOOTSTRAP.md. \
Treat the user message `{kickoff_query}` only as a start signal, begin bootstrap immediately, and finish it in this session. \
Use {expected_reply_language} for all user-facing replies during bootstrap unless the user later asks to switch languages. \
Update the persona files and delete BOOTSTRAP.md as soon as bootstrap is complete."
    );
    let turn_id = format!("assistant-bootstrap-{}", uuid::Uuid::new_v4());
    let metadata = serde_json::json!({
        "assistant_bootstrap": {
            "trigger": "lazy_auto",
            "system_generated": true,
            "workspace_path": workspace_path_str,
        }
    });
    kernel_manager.prepare_turn_context(
        &request.session_id,
        TurnStartMetadata {
            user_input: kickoff_query.to_string(),
            original_user_input: Some(kickoff_query.to_string()),
            user_message_metadata: Some(metadata),
            workspace_path: Some(workspace_path_str),
            workspace_id: Some(workspace.id.clone()),
            remote_connection_id: None,
        },
    );
    let combined_input = format!("{kickoff_reminder}\n\n{kickoff_query}");
    kernel_manager.submit_turn(&request.session_id, combined_input, Vec::new())?;

    Ok(assistant_bootstrap_outcome_to_response(
        AssistantBootstrapEnsureOutcome::Started {
            session_id: request.session_id,
            turn_id,
        },
    ))
}

#[tauri::command]
pub async fn run_init_agents_md(
    app: AppHandle,
    runtime: State<'_, DesktopRuntimeContext>,
    app_state: State<'_, AppState>,
    kernel_manager: State<'_, Arc<DesktopKernelManager>>,
    request: RunInitAgentsMdRequest,
) -> Result<StartDialogTurnResponse, String> {
    let session_id = request.session_id.trim();
    if session_id.is_empty() {
        return Err("session_id is required".to_string());
    }

    let is_chinese = openbitfun_core::service::config::get_app_language_code()
        .await
        .starts_with("zh");
    let (user_query, init_prompt) = flint_harness::build_init_agents_md_prompt(is_chinese);
    let init_prompt = init_prompt.to_string();

    let effective_workspace_path = if let Some(id) = request
        .workspace_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        app_state
            .workspace_service
            .require_workspace(id)
            .await
            .ok()
            .map(|ws| ws.root_path.to_string_lossy().into_owned())
            .or_else(|| {
                request
                    .workspace_path
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_string)
            })
    } else {
        request
            .workspace_path
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    };

    let active_legacy_turn = runtime
        .session_application()
        .is_legacy_session_processing(session_id);
    let config_use_flint_kernel = kernel_manager.is_config_enabled().await;
    let route = SessionEngineRouter::resolve(&RouteDecisionInput {
        agent_type: "standard",
        workspace_path: effective_workspace_path.as_deref(),
        config_use_flint_kernel,
        env_override: EnvEngineOverride::from_process_env(),
        already_open_in_kernel: kernel_manager.has_session(session_id),
        active_legacy_turn,
        requested_preset_override: None,
    });

    if let EngineRoute::FlintKernel { preset_id } = route {
        if let Some(ws_path) = effective_workspace_path.as_deref() {
            let legacy_session_dir = desktop_session_storage_root(
                request.workspace_id.as_deref(),
                Some(ws_path),
                request.remote_connection_id.as_deref(),
                request.remote_ssh_host.as_deref(),
            )
            .await
            .ok()
            .map(|root| root.join(session_id).to_string_lossy().into_owned());

            let ssh_manager = app_state.ssh_manager.read().await.clone();
            let remote_file_service = app_state.remote_file_service.read().await.clone();
            let open_req = OpenKernelSessionRequest {
                session_id: session_id.to_string(),
                workspace_path: ws_path.to_string(),
                workspace_id: request.workspace_id.clone(),
                remote_connection_id: request.remote_connection_id.clone(),
                preset_id: Some(preset_id),
                model_id: None,
                permission_policy: None,
                assistant_id: None,
                is_assistant_workspace: None,
                inject_chief_context: None,
                legacy_session_dir,
            };

            if kernel_manager
                .open_session(open_req, app, ssh_manager, remote_file_service)
                .await
                .is_ok()
            {
                let combined_input = format!("{init_prompt}\n\n{user_query}");
                kernel_manager.prepare_turn_context(
                    session_id,
                    TurnStartMetadata {
                        user_input: user_query.clone(),
                        original_user_input: Some(user_query),
                        user_message_metadata: None,
                        workspace_path: Some(ws_path.to_string()),
                        workspace_id: request.workspace_id.clone(),
                        remote_connection_id: request.remote_connection_id.clone(),
                    },
                );
                kernel_manager.submit_turn(session_id, combined_input, Vec::new())?;
                return Ok(StartDialogTurnResponse {
                    success: true,
                    message: "Init dialog turn started (flint-kernel)".to_string(),
                });
            }
        }
    }

    let agent_type = match desktop_session_storage_root(
        request.workspace_id.as_deref(),
        request.workspace_path.as_deref(),
        request.remote_connection_id.as_deref(),
        request.remote_ssh_host.as_deref(),
    )
    .await
    {
        Ok(storage_root) => {
            let sessions_dir =
                openbitfun_core::service::workspace_runtime::get_workspace_runtime_service_arc()
                    .context_for_local_workspace(&storage_root)
                    .sessions_dir;
            openbitfun_core::service::session::SessionMetadataStore::new(sessions_dir)
                .load_metadata(session_id)
                .await
                .ok()
                .flatten()
                .map(|meta| meta.agent_type)
                .unwrap_or_else(|| "agentic".to_string())
        }
        Err(_) => "agentic".to_string(),
    };
    let workspace_path = if request.workspace_id.is_some() {
        None
    } else {
        request
            .workspace_path
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    };

    runtime
        .agent_runtime()
        .submit_dialog_turn(AgentDialogTurnRequest {
            session_id: session_id.to_string(),
            message: user_query.clone(),
            output_schema: None,
            original_message: Some(user_query),
            turn_id: None,
            execution: AgentDialogTurnExecution::default(),
            agent_type,
            workspace_path,
            workspace_id: request
                .workspace_id
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string),
            remote_connection_id: request.remote_connection_id.clone(),
            remote_ssh_host: request.remote_ssh_host.clone(),
            policy: DialogSubmissionPolicy::for_source(DialogTriggerSource::DesktopUi),
            reply_route: None,
            prepended_reminders: vec![openbitfun_runtime_ports::AgentDialogPrependedReminder {
                kind: "init_agents_md".to_string(),
                text: init_prompt,
            }],
            attachments: Vec::new(),
            metadata: serde_json::Map::new(),
        })
        .await
        .map_err(|e| format!("Failed to run /init: {}", e.into_message()))?;

    Ok(StartDialogTurnResponse {
        success: true,
        message: "Init dialog turn started".to_string(),
    })
}

fn is_blank_text(value: Option<&String>) -> bool {
    value.map(|s| s.trim().is_empty()).unwrap_or(true)
}

pub(super) fn resolve_missing_image_payloads(
    image_contexts: Vec<ImageContextData>,
) -> Result<Vec<ImageContextData>, String> {
    let mut resolved = Vec::with_capacity(image_contexts.len());

    for mut image in image_contexts {
        let missing_payload =
            is_blank_text(image.image_path.as_ref()) && is_blank_text(image.data_url.as_ref());
        if !missing_payload {
            resolved.push(image);
            continue;
        }

        let stored = get_image_context(&image.id).ok_or_else(|| {
            format!(
                "Image context not found for image_id={}. It may have expired. Please re-attach the image and retry.",
                image.id
            )
        })?;

        if is_blank_text(image.image_path.as_ref()) {
            image.image_path = stored
                .image_path
                .clone()
                .filter(|s: &String| !s.trim().is_empty());
        }
        if is_blank_text(image.data_url.as_ref()) {
            image.data_url = stored
                .data_url
                .clone()
                .filter(|s: &String| !s.trim().is_empty());
        }
        if image.mime_type.trim().is_empty() {
            image.mime_type = stored.mime_type.clone();
        }

        let mut metadata = image
            .metadata
            .take()
            .unwrap_or_else(|| serde_json::json!({}));
        if !metadata.is_object() {
            metadata = serde_json::json!({ "raw_metadata": metadata });
        }
        if let Some(obj) = metadata.as_object_mut() {
            if !obj.contains_key("name") {
                obj.insert("name".to_string(), serde_json::json!(stored.image_name));
            }
            if !obj.contains_key("width") {
                obj.insert("width".to_string(), serde_json::json!(stored.width));
            }
            if !obj.contains_key("height") {
                obj.insert("height".to_string(), serde_json::json!(stored.height));
            }
            if !obj.contains_key("file_size") {
                obj.insert("file_size".to_string(), serde_json::json!(stored.file_size));
            }
            if !obj.contains_key("source") {
                obj.insert("source".to_string(), serde_json::json!(stored.source));
            }
            obj.insert(
                "resolved_from_upload_cache".to_string(),
                serde_json::json!(true),
            );
        }
        image.metadata = Some(metadata);

        let still_missing =
            is_blank_text(image.image_path.as_ref()) && is_blank_text(image.data_url.as_ref());
        if still_missing {
            return Err(format!(
                "Image context {} is missing image_path/data_url after cache resolution",
                image.id
            ));
        }

        resolved.push(image);
    }

    Ok(resolved)
}

#[tauri::command]
pub async fn cancel_dialog_turn(
    runtime: State<'_, DesktopRuntimeContext>,
    app_state: State<'_, AppState>,
    kernel_manager: State<'_, Arc<DesktopKernelManager>>,
    request: CancelDialogTurnRequest,
) -> Result<(), String> {
    if kernel_manager.has_session(&request.session_id) {
        return kernel_manager.cancel_turn(&request.session_id);
    }

    if let Some(acp_client_service) = app_state.acp_client_service.as_ref() {
        match acp_client_service
            .cancel_openbitfun_session(&request.session_id)
            .await
        {
            Ok(true) => return Ok(()),
            Ok(false) => {}
            Err(error) => {
                log::error!(
                    "Failed to cancel ACP dialog turn: session_id={}, dialog_turn_id={}, error={}",
                    request.session_id,
                    request.dialog_turn_id,
                    error
                );
                return Err(format!("Failed to cancel ACP dialog turn: {}", error));
            }
        }
    }

    runtime
        .agent_runtime()
        .cancel_turn(AgentTurnCancellationRequest {
            session_id: request.session_id.clone(),
            turn_id: Some(request.dialog_turn_id.clone()),
            source: Some(AgentSubmissionSource::DesktopUi),
            requester_session_id: None,
            reason: None,
            wait_timeout_ms: None,
            cancel_descendants: true,
        })
        .await
        .map_err(|e| {
            log::error!(
                "Failed to cancel dialog turn: session_id={}, dialog_turn_id={}, error={}",
                request.session_id,
                request.dialog_turn_id,
                e
            );
            format!("Failed to cancel dialog turn: {}", e.into_message())
        })
        .map(|_| ())
}

/// Request a recoverable interruption for a native local dialog turn. The
/// command returns only after the old execution has settled and the
/// `dialog-turn-interrupted` event is safe to act on.
#[tauri::command]
pub async fn interrupt_dialog_turn(
    runtime: State<'_, DesktopRuntimeContext>,
    request: CancelDialogTurnRequest,
) -> Result<(), String> {
    let interruption = runtime
        .agent_runtime()
        .interrupt_turn(AgentTurnInterruptionRequest {
            session_id: request.session_id.clone(),
            turn_id: request.dialog_turn_id.clone(),
            source: Some(AgentSubmissionSource::DesktopUi),
            wait_timeout_ms: Some(30_000),
        })
        .await;
    match interruption {
        Ok(_) => Ok(()),
        // Stop remains universally available. Unsupported recovery surfaces
        // (external routes, Goal, remote, non-standard sessions) degrade to
        // the existing hard cancellation and emit DialogTurnCancelled.
        Err(RuntimeError::Port(error))
            if matches!(error.kind, PortErrorKind::InvalidRequest | PortErrorKind::Timeout) => runtime
            .agent_runtime()
            .cancel_turn(AgentTurnCancellationRequest {
                session_id: request.session_id.clone(),
                turn_id: Some(request.dialog_turn_id.clone()),
                source: Some(AgentSubmissionSource::DesktopUi),
                requester_session_id: None,
                reason: Some(if error.kind == PortErrorKind::Timeout {
                    "recoverable interruption timed out".to_string()
                } else {
                    "recoverable interruption unavailable".to_string()
                }),
                wait_timeout_ms: None,
                cancel_descendants: true,
            })
            .await
            .map(|_| ())
            .map_err(|fallback_error| {
                log::error!(
                    "Failed to cancel dialog turn after interruption was unavailable: session_id={}, dialog_turn_id={}, error={}",
                    request.session_id,
                    request.dialog_turn_id,
                    fallback_error
                );
                format!("Failed to cancel dialog turn: {}", fallback_error.into_message())
            }),
        Err(error) => {
            log::error!(
                "Failed to interrupt dialog turn: session_id={}, dialog_turn_id={}, error={}",
                request.session_id,
                request.dialog_turn_id,
                error
            );
            Err(format!("Failed to interrupt dialog turn: {}", error.into_message()))
        }
    }
}

#[tauri::command]
pub async fn recover_interrupted_dialog_turn(
    runtime: State<'_, DesktopRuntimeContext>,
    request: RecoverInterruptedDialogTurnRequest,
) -> Result<AgentDialogTurnRecoveryOutcome, String> {
    runtime
        .agent_runtime()
        .recover_interrupted_turn(AgentDialogTurnRecoveryRequest {
            session_id: request.session_id.clone(),
            turn_id: request.dialog_turn_id.clone(),
            execution_generation: request.execution_generation,
            workspace_path: request.workspace_path,
            workspace_id: request.workspace_id,
            remote_connection_id: request.remote_connection_id,
            remote_ssh_host: request.remote_ssh_host,
        })
        .await
        .map_err(|error| {
            log::error!(
                "Failed to recover interrupted dialog turn: session_id={}, dialog_turn_id={}, error={}",
                request.session_id,
                request.dialog_turn_id,
                error
            );
            format!(
                "Failed to recover interrupted dialog turn: {}",
                error.into_message()
            )
        })
}

#[tauri::command]
pub async fn steer_dialog_turn(
    runtime: State<'_, DesktopRuntimeContext>,
    kernel_manager: State<'_, Arc<DesktopKernelManager>>,
    request: SteerDialogTurnRequest,
) -> Result<SteerDialogTurnResponse, String> {
    let SteerDialogTurnRequest {
        session_id,
        dialog_turn_id,
        content,
        display_content,
        image_contexts,
        user_message_metadata,
    } = request;

    let attachments: Vec<AgentInputAttachment> = image_contexts
        .unwrap_or_default()
        .into_iter()
        .map(desktop_image_attachment)
        .collect();

    // An image-only steering message is a real message; only a message with
    // neither text nor attachments is empty.
    if content.trim().is_empty() && attachments.is_empty() {
        return Err("Steering content cannot be empty".to_string());
    }

    if kernel_manager.has_session(&session_id) {
        let steering_id = kernel_manager.steer_turn(&session_id, content, Vec::new())?;
        return Ok(SteerDialogTurnResponse {
            success: true,
            steering_id,
        });
    }

    let metadata = desktop_user_message_metadata(user_message_metadata);

    let outcome = runtime
        .agent_runtime()
        .steer_dialog_turn(AgentDialogSteerRequest {
            session_id,
            turn_id: dialog_turn_id,
            content,
            display_content,
            attachments,
            metadata,
        })
        .await
        .map_err(|error| format!("Failed to steer dialog turn: {}", error.into_message()))?;

    let steering_id = match outcome {
        DialogSteerOutcome::Buffered { steering_id, .. } => steering_id,
    };

    Ok(SteerDialogTurnResponse {
        success: true,
        steering_id,
    })
}

#[tauri::command]
pub async fn control_deep_review_queue(
    request: ControlDeepReviewQueueRequest,
) -> Result<(), String> {
    if request.session_id.trim().is_empty() {
        return Err("Missing session_id".to_string());
    }
    if request.dialog_turn_id.trim().is_empty() {
        return Err("Missing dialog_turn_id".to_string());
    }
    if request.tool_id.trim().is_empty() {
        return Err("Missing tool_id".to_string());
    }

    apply_deep_review_queue_control(
        &request.dialog_turn_id,
        &request.tool_id,
        request.action.into(),
    );
    Ok(())
}

#[tauri::command]
pub async fn cancel_session(
    runtime: State<'_, DesktopRuntimeContext>,
    request: CancelSessionRequest,
) -> Result<CancelSessionResponse, String> {
    let result = runtime
        .agent_runtime()
        .cancel_turn(AgentTurnCancellationRequest {
            session_id: request.session_id.clone(),
            turn_id: None,
            source: Some(AgentSubmissionSource::DesktopUi),
            requester_session_id: None,
            reason: Some("user_cancelled".to_string()),
            wait_timeout_ms: Some(5_000),
            cancel_descendants: request.cancel_descendants,
        })
        .await
        .map_err(|e| {
            log::error!(
                "Failed to cancel session: session_id={}, error={}",
                request.session_id,
                e
            );
            format!("Failed to cancel session: {}", e.into_message())
        })?;

    Ok(CancelSessionResponse {
        cancelled: result.requested,
        dialog_turn_id: result.turn_id,
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetSubagentTimeoutRequest {
    pub session_id: String,
    pub action: SetSubagentTimeoutActionDTO,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", content = "payload")]
pub enum SetSubagentTimeoutActionDTO {
    Disable,
    Restore,
    Extend { seconds: u64 },
}

#[tauri::command]
pub async fn set_subagent_timeout(
    runtime: State<'_, DesktopRuntimeContext>,
    kernel_manager: State<'_, Arc<DesktopKernelManager>>,
    request: SetSubagentTimeoutRequest,
) -> Result<(), String> {
    if kernel_manager.has_session(&request.session_id) {
        return Ok(());
    }
    let (action_kind, extend_seconds) = match request.action {
        SetSubagentTimeoutActionDTO::Disable => ("disable", None),
        SetSubagentTimeoutActionDTO::Restore => ("restore", None),
        SetSubagentTimeoutActionDTO::Extend { seconds } => ("extend", Some(seconds)),
    };
    runtime
        .session_application()
        .set_legacy_subagent_timeout(&request.session_id, action_kind, extend_seconds)
        .await
        .map_err(|e| {
            log::error!(
                "Failed to set subagent timeout: session_id={}, error={}",
                request.session_id,
                e
            );
            format!("Failed to set subagent timeout: {}", e)
        })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlBackgroundCommandRequest {
    pub exec_session_id: i32,
    pub action: BackgroundCommandControlActionDTO,
    pub remote: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BackgroundCommandControlActionDTO {
    Interrupt,
    Kill,
}

#[tauri::command]
pub async fn control_background_command(
    request: ControlBackgroundCommandRequest,
) -> Result<(), String> {
    let session_id = request.exec_session_id;
    let remote = request.remote;
    let finished: Result<Option<(BackgroundCommandOutputStatus, Option<i32>)>, String> = if remote
    {
        let remote_exec_port = openbitfun_core::service::remote_ssh::remote_exec_runtime_port();
        let action = match request.action {
            BackgroundCommandControlActionDTO::Interrupt => {
                openbitfun_runtime_ports::RemoteExecControlAction::Interrupt
            }
            BackgroundCommandControlActionDTO::Kill => {
                openbitfun_runtime_ports::RemoteExecControlAction::Kill
            }
        };
        remote_exec_port
            .control_session(openbitfun_runtime_ports::RemoteExecControlRequest {
                session_id,
                action,
                origin: openbitfun_runtime_ports::RemoteExecControlOrigin::OutOfBand,
                yield_time_ms: Some(250),
                max_output_chars: None,
            })
            .await
            .map(|response| {
                response.session_id.is_none().then(|| {
                    let status = match response.completion.map(|c| c.status) {
                        Some(
                            openbitfun_runtime_ports::RemoteExecSessionCompletionStatus::Interrupted,
                        ) => BackgroundCommandOutputStatus::Interrupted,
                        Some(openbitfun_runtime_ports::RemoteExecSessionCompletionStatus::Killed) => {
                            BackgroundCommandOutputStatus::Killed
                        }
                        Some(openbitfun_runtime_ports::RemoteExecSessionCompletionStatus::Pruned) => {
                            BackgroundCommandOutputStatus::Pruned
                        }
                        _ => BackgroundCommandOutputStatus::Exited,
                    };
                    (status, response.exit_code)
                })
            })
            .map_err(|e| e.message)
    } else {
        let terminal_port: Arc<dyn openbitfun_runtime_ports::TerminalPort> =
            Arc::new(openbitfun_core::service::terminal::TerminalRuntimePort::default());
        let action = match request.action {
            BackgroundCommandControlActionDTO::Interrupt => {
                openbitfun_runtime_ports::TerminalExecControlAction::Interrupt
            }
            BackgroundCommandControlActionDTO::Kill => {
                openbitfun_runtime_ports::TerminalExecControlAction::Kill
            }
        };
        terminal_port
            .control_session(openbitfun_runtime_ports::TerminalExecControlRequest {
                session_id,
                action,
                origin: openbitfun_runtime_ports::TerminalExecControlOrigin::OutOfBand,
                yield_time_ms: Some(250),
                max_output_chars: None,
            })
            .await
            .map(|response| {
                response.session_id.is_none().then(|| {
                    let status = match response.completion.map(|c| c.status) {
                        Some(
                            openbitfun_runtime_ports::TerminalExecSessionCompletionStatus::Interrupted,
                        ) => BackgroundCommandOutputStatus::Interrupted,
                        Some(
                            openbitfun_runtime_ports::TerminalExecSessionCompletionStatus::Killed,
                        ) => BackgroundCommandOutputStatus::Killed,
                        Some(
                            openbitfun_runtime_ports::TerminalExecSessionCompletionStatus::Pruned,
                        ) => BackgroundCommandOutputStatus::Pruned,
                        _ => BackgroundCommandOutputStatus::Exited,
                    };
                    (status, response.exit_code)
                })
            })
            .map_err(|e| e.message)
    };

    match finished {
        Ok(Some((status, exit_code))) => {
            let capture = background_command_output_capture();
            tauri::async_runtime::spawn(async move {
                capture
                    .finish_by_session(remote, session_id, status, exit_code)
                    .await;
            });
            Ok(())
        }
        Ok(None) => Ok(()),
        Err(e) => {
            log::error!(
                "Failed to control background command: exec_session_id={}, remote={}, error={}",
                session_id,
                remote,
                e
            );
            Err(format!("Failed to control background command: {}", e))
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendBackgroundCommandInputRequest {
    pub exec_session_id: i32,
    pub remote: bool,
    pub chars: String,
    pub append_enter: bool,
}

#[tauri::command]
pub async fn send_background_command_input(
    request: SendBackgroundCommandInputRequest,
) -> Result<(), String> {
    if request.chars.is_empty() && !request.append_enter {
        return Err("chars or append_enter is required".to_string());
    }

    let session_id = request.exec_session_id;
    let remote = request.remote;
    let chars = request.chars;
    let append_enter = request.append_enter;
    let res = if remote {
        openbitfun_core::service::remote_ssh::remote_exec_runtime_port()
            .send_stdin(openbitfun_runtime_ports::RemoteSendStdinRequest {
                session_id,
                chars,
                append_enter,
            })
            .await
            .map_err(|e| e.message)
    } else {
        let terminal_port: Arc<dyn openbitfun_runtime_ports::TerminalPort> =
            Arc::new(openbitfun_core::service::terminal::TerminalRuntimePort::default());
        terminal_port
            .send_stdin(openbitfun_runtime_ports::TerminalSendStdinRequest {
                session_id,
                chars,
                append_enter,
            })
            .await
            .map_err(|e| e.message)
    };

    res.map_err(|e| {
        log::error!(
            "Failed to send input to background command: exec_session_id={}, remote={}, error={}",
            session_id,
            remote,
            e
        );
        format!("Failed to send input to background command: {}", e)
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadBackgroundCommandOutputRequest {
    pub exec_session_id: i32,
    pub remote: bool,
    pub cursor: Option<u64>,
}

#[tauri::command]
pub async fn read_background_command_output(
    request: ReadBackgroundCommandOutputRequest,
) -> Result<ReadBackgroundCommandOutputResponse, String> {
    background_command_output_capture()
        .read(CoreReadBackgroundCommandOutputRequest {
            exec_session_id: request.exec_session_id,
            remote: request.remote,
            cursor: request.cursor,
        })
        .await
        .ok_or_else(|| {
            format!(
                "Background command output not found: exec_session_id={}, remote={}",
                request.exec_session_id, request.remote
            )
        })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListBackgroundCommandActivitiesRequest {
    pub agent_session_id: Option<String>,
}

#[tauri::command]
pub async fn list_background_command_activities(
    request: ListBackgroundCommandActivitiesRequest,
) -> Result<ListBackgroundCommandOutputResponse, String> {
    let agent_session_id = request.agent_session_id.and_then(|value| {
        let trimmed = value.trim().to_string();
        (!trimmed.is_empty()).then_some(trimmed)
    });

    Ok(background_command_output_capture()
        .list(ListBackgroundCommandOutputRequest { agent_session_id })
        .await)
}

#[tauri::command]
pub async fn cancel_tool(
    runtime: State<'_, DesktopRuntimeContext>,
    kernel_manager: State<'_, Arc<DesktopKernelManager>>,
    request: CancelToolRequest,
) -> Result<(), String> {
    let reason = request
        .reason
        .unwrap_or_else(|| "User cancelled".to_string());

    if kernel_manager.resolve_permission(&request.tool_use_id, false, Some(reason.clone())) {
        return Ok(());
    }

    runtime
        .session_application()
        .cancel_legacy_tool(&request.tool_use_id, reason)
        .await
        .map_err(|e| {
            log::error!(
                "Failed to cancel tool execution: tool_use_id={}, error={}",
                request.tool_use_id,
                e
            );
            format!("Failed to cancel tool execution: {}", e)
        })
}

#[tauri::command]
pub async fn delete_session(
    runtime: State<'_, DesktopRuntimeContext>,
    kernel_manager: State<'_, Arc<DesktopKernelManager>>,
    request: DeleteSessionRequest,
) -> Result<(), String> {
    kernel_manager
        .close_and_delete_session(&request.session_id)
        .await;
    runtime
        .session_application()
        .delete_session(
            DesktopSessionScopeRequest {
                workspace_id: request.workspace_id,
                workspace_path: request.workspace_path,
                remote_connection_id: request.remote_connection_id,
                remote_ssh_host: request.remote_ssh_host,
            },
            request.session_id,
        )
        .await
        .map_err(|error| format!("Failed to delete session: {error}"))
}

#[tauri::command]
pub async fn restore_session(
    runtime: State<'_, DesktopRuntimeContext>,
    request: RestoreSessionRequest,
) -> Result<SessionResponse, String> {
    let session = runtime
        .session_application()
        .restore_session(
            request.scope(),
            &request.session_id,
            request.include_internal,
        )
        .await
        .map_err(|error| format!("Failed to restore session: {error}"))?;

    Ok(session_to_response(session))
}

#[tauri::command]
pub async fn restore_session_view(
    runtime: State<'_, DesktopRuntimeContext>,
    startup_trace: State<'_, DesktopStartupTrace>,
    request: RestoreSessionRequest,
) -> Result<RestoreSessionViewResponse, String> {
    let started_at = Instant::now();
    let result = async {
        let trace_id = request.trace_id.as_deref().unwrap_or("none");
        debug!(
            "restore_session_view request received: trace_id={}, session_id={}",
            trace_id, request.session_id
        );
        let tail_turn_count = request
            .tail_turn_count
            .filter(|count| *count > 0)
            .map(|count| count.min(16));
        let restored = runtime
            .session_application()
            .restore_session_view(
                request.scope(),
                &request.session_id,
                request.include_internal,
                tail_turn_count,
                |resolve_storage_path_duration_ms| {
                    debug!(
                        "restore_session_view storage path resolved: trace_id={}, session_id={}, duration_ms={}",
                        trace_id,
                        request.session_id,
                        resolve_storage_path_duration_ms
                    );
                },
            )
            .await
            .map_err(|error| format!("Failed to restore session view: {error}"))?;
        let session = restored.session;
        let mut turns = restored.turns;
        let interaction_snapshot = restored.interaction_snapshot;
        let execution_projection = restored.execution_projection;
        let mut runtime_event_snapshot = restored
            .runtime_event_snapshot
            .map(frontend_event_projection_snapshot);
        if execution_projection == Some("acp") {
            if let Some(snapshot) = runtime_event_snapshot.as_mut() {
                for event in &mut snapshot.events {
                    enrich_acp_replay_event(&event.event_name, &mut event.payload);
                }
            }
        }
        let current_context_usage = restored.current_context_usage;
        let total_turn_count = restored.total_turn_count;
        let turn_catalog = restored.turn_catalog;
        let timings = restored.timings;
        let loaded_turn_count = turns.len();
        let is_partial = loaded_turn_count < total_turn_count;
        let turn_catalog_preview_chars = turn_catalog
            .entries
            .iter()
            .filter_map(|entry| entry.preview.as_deref())
            .map(|preview| preview.chars().count())
            .sum::<usize>();

        if log::log_enabled!(log::Level::Debug) {
            let payload_stats = restore_turn_payload_stats(&turns);
            if payload_stats.raw_result_string_chars >= 1024 * 1024
                || payload_stats.result_for_assistant_chars >= 1024 * 1024
            {
                debug!(
                    "restore_session_view payload diagnostics: trace_id={}, session_id={}, turn_count={}, total_turn_count={}, is_partial={}, tool_result_count={}, raw_result_string_chars={}, result_for_assistant_chars={}, largest_raw_result_chars={}, largest_raw_result_path={}, top_raw_results={}",
                    trace_id,
                    request.session_id,
                    turns.len(),
                    total_turn_count,
                    is_partial,
                    payload_stats.tool_result_count,
                    payload_stats.raw_result_string_chars,
                    payload_stats.result_for_assistant_chars,
                    payload_stats.largest_raw_result_chars,
                    payload_stats.largest_raw_result_path,
                    format_top_raw_results(&payload_stats.top_raw_results)
                );
            }
        }

        compact_tool_results_for_session_view(&mut turns);

        debug!(
            "restore_session_view completed: trace_id={}, session_id={}, turn_count={}, total_turn_count={}, is_partial={}, turn_catalog_complete={}, turn_catalog_entry_count={}, turn_catalog_preview_chars={}, context_restore_state=pending, duration_ms={}",
            trace_id,
            request.session_id,
            turns.len(),
            total_turn_count,
            is_partial,
            turn_catalog.complete,
            turn_catalog.entries.len(),
            turn_catalog_preview_chars,
            started_at.elapsed().as_millis()
        );

        Ok(RestoreSessionViewResponse {
            execution_projection,
            session: session_to_response_with_turn_count(session, total_turn_count),
            turns,
            interaction_snapshot,
            runtime_event_snapshot,
            current_context_usage,
            turn_catalog,
            context_restore_state: "pending".to_string(),
            is_partial,
            loaded_turn_count,
            total_turn_count,
            timings,
        })
    }
    .await;
    startup_trace.record_tauri_command_elapsed("restore_session_view", None, started_at);
    result
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadSessionEventBackfillRequest {
    pub session_id: String,
    pub stream_id: String,
    #[serde(default)]
    pub cursor: u64,
}

/// Serve everything a client missed after the cursor it already applied.
///
/// The journal answers either with a contiguous delta or with
/// `snapshotRequired`; a Host with no journal cannot prove contiguity and
/// answers the same way an aged-out cursor does.
#[tauri::command]
pub async fn load_session_event_backfill(
    runtime: State<'_, DesktopRuntimeContext>,
    request: LoadSessionEventBackfillRequest,
) -> Result<serde_json::Value, String> {
    let mut response = session_event_backfill_to_response(
        runtime.session_application().session_events_since(
            &request.session_id,
            &request.stream_id,
            request.cursor,
        ),
        runtime
            .session_application()
            .session_interaction_snapshot(&request.session_id),
    );
    if runtime
        .session_application()
        .has_acp_execution(&request.session_id)
    {
        if let Some(events) = response["events"].as_array_mut() {
            for event in events {
                let name = event["eventName"].as_str().unwrap_or_default().to_owned();
                enrich_acp_replay_event(&name, &mut event["payload"]);
            }
        }
    }
    Ok(response)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadSessionTrajectoryRequest {
    #[serde(default)]
    pub catalog_only: bool,
    #[serde(flatten)]
    pub window: LoadSessionTurnWindowRequest,
    #[serde(default)]
    pub query: String,
    #[serde(default)]
    pub node_offset: usize,
}

#[tauri::command]
pub async fn load_session_trajectory(
    runtime: State<'_, DesktopRuntimeContext>,
    request: LoadSessionTrajectoryRequest,
) -> Result<openbitfun_services_core::session::trajectory::SessionTrajectoryPage, String> {
    let window = request.window;
    let response = runtime
        .session_application()
        .load_session_turn_window(
            desktop_session_scope(
                window.workspace_id,
                window.workspace_path.clone(),
                window.remote_connection_id,
                window.remote_ssh_host,
            ),
            SessionTurnWindowRequest {
                workspace_path: PathBuf::from(window.workspace_path),
                session_id: window.session_id,
                include_internal: window.include_internal,
                target_storage_turn_index: if request.catalog_only {
                    usize::MAX
                } else {
                    window.target_storage_turn_index
                },
                expected_turn_id: window.expected_turn_id,
                expected_catalog_revision: window.expected_catalog_revision,
                before: 0,
                after: window.after.unwrap_or(8).clamp(1, 8),
            },
        )
        .await
        .map_err(|error| error.to_string())?;
    if request.catalog_only {
        if let SessionTurnWindowResponse::NotFound { catalog }
        | SessionTurnWindowResponse::Stale { catalog } = response
        {
            return Ok(
                openbitfun_services_core::session::trajectory::SessionTrajectoryPage::Catalog {
                    catalog,
                },
            );
        }
        return Err("Unexpected trajectory catalog response".into());
    }
    Ok(
        openbitfun_services_core::session::trajectory::project_session_trajectory(
            response,
            &request.query,
            request.node_offset,
        ),
    )
}

#[tauri::command]
pub async fn load_session_turn_window(
    runtime: State<'_, DesktopRuntimeContext>,
    startup_trace: State<'_, DesktopStartupTrace>,
    request: LoadSessionTurnWindowRequest,
) -> Result<SessionTurnWindowResponse, String> {
    let started_at = Instant::now();
    let result = async {
        debug!(
            "load_session_turn_window request received: session_id={} target_storage_turn_index={} before={} after={}",
            request.session_id,
            request.target_storage_turn_index,
            request.before.unwrap_or(SESSION_TURN_WINDOW_DEFAULT_BEFORE),
            request.after.unwrap_or(SESSION_TURN_WINDOW_DEFAULT_AFTER)
        );
        let mut response = runtime
            .session_application()
            .load_session_turn_window(
                desktop_session_scope(
                    request.workspace_id.clone(),
                    request.workspace_path.clone(),
                    request.remote_connection_id.clone(),
                    request.remote_ssh_host.clone(),
                ),
                SessionTurnWindowRequest {
                    workspace_path: PathBuf::from(&request.workspace_path),
                    session_id: request.session_id.clone(),
                    include_internal: request.include_internal,
                    target_storage_turn_index: request.target_storage_turn_index,
                    expected_turn_id: request.expected_turn_id.clone(),
                    expected_catalog_revision: request.expected_catalog_revision.clone(),
                    before: request.before.unwrap_or(SESSION_TURN_WINDOW_DEFAULT_BEFORE),
                    after: request.after.unwrap_or(SESSION_TURN_WINDOW_DEFAULT_AFTER),
                },
            )
            .await
            .map_err(|error| error.to_string())?;

        if let Some(turns) = response.ready_turns_mut() {
            compact_tool_results_for_session_view(turns);
        }
        match &response {
            SessionTurnWindowResponse::Ready {
                total_turn_count,
                start_ordinal,
                end_ordinal_exclusive,
                turns,
                ..
            } => debug!(
                "load_session_turn_window completed: session_id={} status=ready target_storage_turn_index={} turn_count={} total_turn_count={} start_ordinal={} end_ordinal_exclusive={} duration_ms={}",
                request.session_id,
                request.target_storage_turn_index,
                turns.len(),
                total_turn_count,
                start_ordinal,
                end_ordinal_exclusive,
                started_at.elapsed().as_millis()
            ),
            SessionTurnWindowResponse::Stale { catalog } => debug!(
                "load_session_turn_window completed: session_id={} status=stale target_storage_turn_index={} total_turn_count={} duration_ms={}",
                request.session_id,
                request.target_storage_turn_index,
                catalog.total_turn_count,
                started_at.elapsed().as_millis()
            ),
            SessionTurnWindowResponse::NotFound { catalog } => debug!(
                "load_session_turn_window completed: session_id={} status=not-found target_storage_turn_index={} total_turn_count={} duration_ms={}",
                request.session_id,
                request.target_storage_turn_index,
                catalog.total_turn_count,
                started_at.elapsed().as_millis()
            ),
        }
        Ok(response)
    }
    .await;
    startup_trace.record_tauri_command_elapsed("load_session_turn_window", None, started_at);
    result
}

#[tauri::command]
pub async fn restore_session_with_turns(
    runtime: State<'_, DesktopRuntimeContext>,
    request: RestoreSessionRequest,
) -> Result<RestoreSessionWithTurnsResponse, String> {
    let started_at = std::time::Instant::now();
    let trace_id = request.trace_id.as_deref().unwrap_or("none");
    debug!(
        "restore_session_with_turns request received: trace_id={}, session_id={}",
        trace_id, request.session_id
    );
    let restored = runtime
        .session_application()
        .restore_session_with_turns(
            request.scope(),
            &request.session_id,
            request.include_internal,
            |resolve_storage_path_duration_ms| {
                debug!(
                    "restore_session_with_turns storage path resolved: trace_id={}, session_id={}, duration_ms={}",
                    trace_id,
                    request.session_id,
                    resolve_storage_path_duration_ms
                );
            },
        )
        .await
        .map_err(|error| format!("Failed to restore session: {error}"))?;
    let session = restored.session;
    let turns = restored.turns;

    if log::log_enabled!(log::Level::Debug) {
        let payload_stats = restore_turn_payload_stats(&turns);
        if payload_stats.raw_result_string_chars >= 1024 * 1024
            || payload_stats.result_for_assistant_chars >= 1024 * 1024
        {
            debug!(
                "restore_session_with_turns payload diagnostics: trace_id={}, session_id={}, turn_count={}, tool_result_count={}, raw_result_string_chars={}, result_for_assistant_chars={}, largest_raw_result_chars={}, largest_raw_result_path={}, top_raw_results={}",
                trace_id,
                request.session_id,
                turns.len(),
                payload_stats.tool_result_count,
                payload_stats.raw_result_string_chars,
                payload_stats.result_for_assistant_chars,
                payload_stats.largest_raw_result_chars,
                payload_stats.largest_raw_result_path,
                format_top_raw_results(&payload_stats.top_raw_results)
            );
        }
    }

    debug!(
        "restore_session_with_turns completed: trace_id={}, session_id={}, turn_count={}, duration_ms={}",
        trace_id,
        request.session_id,
        turns.len(),
        started_at.elapsed().as_millis()
    );

    Ok(RestoreSessionWithTurnsResponse {
        session: session_to_response(session),
        turns,
    })
}

#[tauri::command]
pub async fn list_sessions(
    runtime: State<'_, DesktopRuntimeContext>,
    kernel_manager: State<'_, Arc<DesktopKernelManager>>,
    request: ListSessionsRequest,
) -> Result<Vec<SessionResponse>, String> {
    let sessions = runtime
        .session_application()
        .list_persisted_sessions(desktop_session_scope(
            request.workspace_id,
            request.workspace_path,
            request.remote_connection_id,
            request.remote_ssh_host,
        ))
        .await
        .map_err(|e| format!("Failed to list sessions: {}", e))?;

    let responses = sessions
        .into_iter()
        .filter(|meta| {
            !matches!(
                meta.session_kind,
                openbitfun_core::service::session::SessionKind::Subagent
                    | openbitfun_core::service::session::SessionKind::EphemeralChild
            )
        })
        .map(|meta| {
            let state = if kernel_manager.is_session_busy(&meta.session_id) {
                "Processing".to_string()
            } else {
                "Idle".to_string()
            };
            SessionResponse {
                session_id: meta.session_id,
                session_name: meta.session_name,
                agent_type: meta.agent_type,
                model_name: None,
                reasoning_preset: None,
                last_user_dialog_agent_type: meta.last_user_dialog_agent_type,
                last_submitted_agent_type: meta.last_submitted_agent_type,
                state,
                turn_count: meta.turn_count,
                created_at: meta.created_at / 1000,
            }
        })
        .collect();

    Ok(responses)
}

#[tauri::command]
pub async fn generate_session_title(
    app: AppHandle,
    runtime: State<'_, DesktopRuntimeContext>,
    request: GenerateSessionTitleRequest,
) -> Result<String, String> {
    use openbitfun_core::service::session::title_generator::{
        is_ai_session_title_generation_enabled, resolve_session_title_text,
    };

    let session_id = request.session_id.trim();
    if session_id.is_empty() {
        return Err("session_id is required".to_string());
    }

    let force_ai = request.force_ai.unwrap_or(false);
    let allow_ai = force_ai || is_ai_session_title_generation_enabled().await;
    let workspace_id = request
        .workspace_id
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty());
    let workspace_path = request
        .workspace_path
        .map(|path| path.trim().to_string())
        .filter(|path| !path.is_empty());

    let preferred_model_id = if workspace_id.is_some() || workspace_path.is_some() {
        read_session_header_for_selector(
            runtime.inner(),
            session_id,
            workspace_id.clone(),
            workspace_path.clone(),
            request.remote_connection_id.clone(),
            request.remote_ssh_host.clone(),
            false,
        )
        .await
        .ok()
        .and_then(|session| session.model_id)
    } else {
        None
    };

    let resolved = resolve_session_title_text(
        &request.user_message,
        request.assistant_reply.as_deref(),
        request.max_length,
        allow_ai,
        workspace_id.as_deref(),
        preferred_model_id.as_deref(),
    )
    .await;

    let scope = (workspace_id.is_some() || workspace_path.is_some()).then(|| {
        desktop_session_scope(
            workspace_id,
            workspace_path.unwrap_or_default(),
            request.remote_connection_id,
            request.remote_ssh_host,
        )
    });
    if let Err(error) = runtime
        .session_application()
        .persist_generated_session_title(scope, session_id.to_string(), resolved.title.clone())
        .await
    {
        log::warn!(
            "Failed to persist generated title for session {}: {}",
            session_id,
            error
        );
    }

    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let _ = crate::host_events::emit_host_event_or_tauri(
        &app,
        "session_title_generated",
        &serde_json::json!({
            "sessionId": session_id,
            "title": resolved.title,
            "method": resolved.method.as_str(),
            "timestamp": now_ms,
        }),
    );

    Ok(resolved.title)
}

#[tauri::command]
pub async fn get_available_modes(
    state: State<'_, AppState>,
    runtime: State<'_, DesktopRuntimeContext>,
    startup_trace: State<'_, DesktopStartupTrace>,
    request: Option<GetAvailableModesRequest>,
) -> Result<Vec<ModeInfoDTO>, String> {
    let trace_started = Instant::now();
    let request = request.unwrap_or_default();
    let workspace = if request.workspace_id.is_some() || request.workspace_path.is_some() {
        state
            .workspace_service
            .resolve_legacy_workspace_reference(
                request.workspace_id.as_deref(),
                request.workspace_path.as_deref().unwrap_or_default(),
                request.remote_connection_id.as_deref(),
                request.remote_ssh_host.as_deref(),
            )
            .await
            .map_err(|error| error.to_string())?
            .ok_or("Unknown workspace reference")
            .map(Some)?
    } else {
        None
    };
    let external_sources_supported = workspace.as_ref().is_some_and(|record| {
        record.workspace_kind != openbitfun_core::service::workspace::WorkspaceKind::Remote
    });
    let local_scope = workspace.as_ref().and_then(local_mode_catalog_scope);
    if let Some(scope) = local_scope {
        if let Err(error) = runtime
            .session_application()
            .ensure_configured_plugin_instance(scope)
            .await
        {
            log::warn!("Desktop mode catalog plugin check failed: {}", error);
        }
    }
    let mode_infos = state
        .agent_catalog
        .get_modes_info_for_workspace(
            workspace.as_ref().map(|record| record.id.as_str()),
            external_sources_supported,
        )
        .await;

    let counts = if request.include_subagent_counts == Some(true) {
        Some(
            state
                .agent_catalog
                .mode_manageable_subagent_counts(
                    &mode_infos,
                    workspace.as_ref().map(|record| record.id.as_str()),
                    external_sources_supported,
                )
                .await,
        )
    } else {
        None
    };
    let dtos: Vec<ModeInfoDTO> = mode_infos
        .into_iter()
        .map(|info| {
            let config_profile_id = info
                .config_profile_id
                .clone()
                .unwrap_or_else(|| info.id.clone());
            ModeInfoDTO {
                manageable_subagent_count: counts
                    .as_ref()
                    .and_then(|counts| counts.get(&config_profile_id))
                    .copied(),
                id: info.id,
                name: info.name,
                description: info.description,
                is_readonly: info.is_readonly,
                tool_count: info.tool_count,
                default_tools: info.default_tools,
                prompt_cache_scope_key: info.prompt_cache_scope_key,
                config_profile_id,
                config_profile_label: info.config_profile_label,
                config_profile_member_mode_ids: info.config_profile_member_mode_ids,
                source: info.source,
                path: info.path,
                model: info.model,
            }
        })
        .collect();

    startup_trace.record_tauri_command_elapsed("get_available_modes", None, trace_started);
    Ok(dtos)
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetAvailableModesRequest {
    pub include_subagent_counts: Option<bool>,
    pub workspace_id: Option<String>,
    pub workspace_path: Option<String>,
    pub remote_connection_id: Option<String>,
    pub remote_ssh_host: Option<String>,
}

fn local_mode_catalog_scope(
    record: &openbitfun_core::service::workspace::WorkspaceInfo,
) -> Option<DesktopSessionScopeRequest> {
    if record.workspace_kind == openbitfun_core::service::workspace::WorkspaceKind::Remote {
        return None;
    }
    Some(DesktopSessionScopeRequest {
        workspace_id: Some(record.id.clone()),
        workspace_path: record.root_path.to_string_lossy().into_owned(),
        remote_connection_id: None,
        remote_ssh_host: None,
    })
}

#[tauri::command]
pub async fn get_default_review_team_definition() -> Result<ReviewTeamDefinition, String> {
    Ok(default_review_team_definition())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModeInfoDTO {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manageable_subagent_count: Option<usize>,
    pub id: String,
    pub name: String,
    pub description: String,
    pub is_readonly: bool,
    pub tool_count: usize,
    pub default_tools: Vec<String>,
    pub prompt_cache_scope_key: String,
    pub config_profile_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config_profile_label: Option<String>,
    #[serde(default)]
    pub config_profile_member_mode_ids: Vec<String>,
    pub source: AgentSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

fn assistant_bootstrap_outcome_to_response(
    outcome: AssistantBootstrapEnsureOutcome,
) -> EnsureAssistantBootstrapResponse {
    match outcome {
        AssistantBootstrapEnsureOutcome::Started {
            session_id,
            turn_id,
        } => EnsureAssistantBootstrapResponse {
            status: "started".to_string(),
            reason: "bootstrap_started".to_string(),
            session_id,
            turn_id: Some(turn_id),
            detail: None,
        },
        AssistantBootstrapEnsureOutcome::Skipped { session_id, reason } => {
            EnsureAssistantBootstrapResponse {
                status: "skipped".to_string(),
                reason: assistant_bootstrap_skip_reason_to_str(reason).to_string(),
                session_id,
                turn_id: None,
                detail: None,
            }
        }
        AssistantBootstrapEnsureOutcome::Blocked {
            session_id,
            reason,
            detail,
        } => EnsureAssistantBootstrapResponse {
            status: "blocked".to_string(),
            reason: assistant_bootstrap_block_reason_to_str(reason).to_string(),
            session_id,
            turn_id: None,
            detail: Some(detail),
        },
    }
}

fn assistant_bootstrap_skip_reason_to_str(reason: AssistantBootstrapSkipReason) -> &'static str {
    match reason {
        AssistantBootstrapSkipReason::BootstrapNotRequired => "bootstrap_not_required",
        AssistantBootstrapSkipReason::SessionHasExistingTurns => "session_has_existing_turns",
        AssistantBootstrapSkipReason::SessionNotIdle => "session_not_idle",
    }
}

fn assistant_bootstrap_block_reason_to_str(reason: AssistantBootstrapBlockReason) -> &'static str {
    match reason {
        AssistantBootstrapBlockReason::ModelUnavailable => "model_unavailable",
    }
}

fn session_to_response(session: DesktopSessionHeader) -> SessionResponse {
    let turn_count = session.turn_count;
    session_to_response_with_turn_count(session, turn_count)
}

fn session_to_response_with_turn_count(
    session: DesktopSessionHeader,
    turn_count: usize,
) -> SessionResponse {
    SessionResponse {
        session_id: session.session_id,
        session_name: session.session_name,
        agent_type: session.agent_type,
        model_name: session.model_id,
        reasoning_preset: session.reasoning_preset,
        last_user_dialog_agent_type: session.last_user_dialog_agent_type,
        last_submitted_agent_type: session.last_submitted_agent_type,
        state: session.state_debug,
        turn_count,
        created_at: session.created_at_secs,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use openbitfun_core::service::session::{
        ModelRoundData, ToolCallData, ToolItemData, ToolResultData, TurnStatus, UserMessageData,
    };
    use openbitfun_events::AgenticEvent;
    use openbitfun_product_domains::tool_permissions::{PermissionEffect, PermissionRule};
    use serde_json::json;

    #[test]
    fn legacy_mode_catalog_requests_do_not_require_summary_fields() {
        let old: GetAvailableModesRequest =
            serde_json::from_value(json!({"workspaceId":"workspace-1"})).unwrap();
        assert_eq!(old.include_subagent_counts, None);
        assert_eq!(old.workspace_id.as_deref(), Some("workspace-1"));
        let new: GetAvailableModesRequest = serde_json::from_value(
            json!({"workspaceId":"workspace-1","includeSubagentCounts":true}),
        )
        .unwrap();
        assert_eq!(new.include_subagent_counts, Some(true));
    }

    #[tokio::test]
    async fn mode_catalog_uses_record_kind_even_when_local_and_remote_paths_are_identical() {
        use openbitfun_core::service::workspace::{
            WorkspaceInfo, WorkspaceInfoRuntimeExt, WorkspaceKind, WorkspaceOpenOptions,
        };
        let folder = tempfile::tempdir().unwrap();
        let local = WorkspaceInfo::new_without_worktree(
            folder.path().to_owned(),
            WorkspaceOpenOptions::default(),
        )
        .await
        .unwrap();
        let scope = local_mode_catalog_scope(&local).unwrap();
        assert_eq!(scope.workspace_id.as_deref(), Some(local.id.as_str()));
        let mut remote = local.clone();
        remote.workspace_kind = WorkspaceKind::Remote;
        remote.id = "remote-record".into();
        assert!(local_mode_catalog_scope(&remote).is_none());
    }

    #[test]
    fn desktop_mode_catalog_activates_plugins_before_reading_the_registry() {
        let source = include_str!("agentic_api.rs").replace("\r\n", "\n");
        let command = source
            .split_once("pub async fn get_available_modes(")
            .expect("mode catalog command")
            .1
            .split_once("pub struct GetAvailableModesRequest")
            .expect("mode catalog command boundary")
            .0;

        let activation = command
            .find(".ensure_configured_plugin_instance(")
            .expect("configured plugin activation");
        let catalog_read = command
            .find(".get_modes_info_for_workspace(")
            .expect("registry mode catalog read");
        assert!(activation < catalog_read);
    }

    #[test]
    fn desktop_restore_projects_runtime_events_with_the_cursor_fence() {
        let snapshot = frontend_event_projection_snapshot(SessionEventProjectionSnapshot {
            session_id: "session-1".to_string(),
            stream_id: "runtime-a".to_string(),
            cursor: 9,
            active_turn_id: Some("turn-1".to_string()),
            events: vec![AgenticEvent::TextChunk {
                session_id: "session-1".to_string(),
                turn_id: "turn-1".to_string(),
                round_id: "round-1".to_string(),
                attempt_id: None,
                attempt_index: None,
                text: "hello".to_string(),
            }],
        });

        assert_eq!(snapshot.session_id, "session-1");
        assert_eq!(snapshot.stream_id, "runtime-a");
        assert_eq!(snapshot.cursor, 9);
        assert_eq!(snapshot.active_turn_id.as_deref(), Some("turn-1"));
        assert_eq!(snapshot.events[0].event_name, "agentic://text-chunk");
        assert_eq!(snapshot.events[0].payload["text"], "hello");
    }

    #[test]
    fn update_session_model_distinguishes_omitted_null_and_explicit_reasoning_presets() {
        let omitted: UpdateSessionModelRequest = serde_json::from_value(json!({
            "sessionId": "session-1",
            "modelName": "model-a"
        }))
        .expect("omitted reasoning preset");
        assert_eq!(omitted.reasoning_preset, None);

        let automatic: UpdateSessionModelRequest = serde_json::from_value(json!({
            "sessionId": "session-1",
            "modelName": "model-a",
            "reasoningPreset": null
        }))
        .expect("null reasoning preset");
        assert_eq!(automatic.reasoning_preset, Some(None));

        let explicit: UpdateSessionModelRequest = serde_json::from_value(json!({
            "sessionId": "session-1",
            "modelName": "model-a",
            "reasoningPreset": "high"
        }))
        .expect("explicit reasoning preset");
        assert_eq!(explicit.reasoning_preset, Some(Some("high".to_string())));
    }

    #[test]
    fn session_permission_read_keeps_legacy_scope_and_nullable_wire_fields() {
        let legacy: UpdateSessionPermissionModeRequest = serde_json::from_value(json!({
            "sessionId": "session-1"
        }))
        .unwrap();
        assert_eq!(legacy.mode, None);
        assert_eq!(legacy.turn_id, None);
        assert_eq!(legacy.workspace_id, None);
        assert_eq!(legacy.workspace_path, None);
        assert!(!legacy.include_internal);
        let scoped: UpdateSessionPermissionModeRequest = serde_json::from_value(json!({
            "sessionId": "session-1", "workspaceId": "workspace-1",
            "turnId": "turn-1", "includeInternal": true, "futureField": true
        }))
        .unwrap();
        assert_eq!(scoped.turn_id.as_deref(), Some("turn-1"));
        assert_eq!(scoped.workspace_id.as_deref(), Some("workspace-1"));
        assert!(scoped.include_internal);
        assert_eq!(
            serde_json::to_value(SessionPermissionModeResponse {
                mode: None,
                turn_mode: None,
                active_turn_id: None,
            })
            .unwrap(),
            json!({ "mode": null, "turnMode": null, "activeTurnId": null })
        );
        assert_eq!(
            serde_json::to_value(SessionPermissionModeResponse {
                mode: Some(PermissionMode::FullAccess),
                turn_mode: Some(PermissionMode::Ask),
                active_turn_id: Some("turn-1".into()),
            })
            .unwrap(),
            json!({ "mode": "full_access", "turnMode": "ask", "activeTurnId": "turn-1" })
        );
    }

    #[test]
    fn model_routing_status_preserves_legacy_requests_and_internal_session_opt_in() {
        let legacy: ModelRoutingStatusRequest = serde_json::from_value(json!({
            "sessionId": "session-1"
        }))
        .unwrap();
        assert!(!legacy.include_internal);
        assert!(!legacy.probe);
        let child: ModelRoutingStatusRequest = serde_json::from_value(json!({
            "sessionId": "child-1",
            "includeInternal": true,
            "probe": false,
            "futureOption": true
        }))
        .unwrap();
        assert!(child.include_internal);
        assert_eq!(child.session_id.as_deref(), Some("child-1"));
    }

    #[test]
    fn desktop_steering_uses_the_same_agent_runtime_port_as_other_surfaces() {
        let source = include_str!("agentic_api.rs").replace("\r\n", "\n");
        let steering = source
            .split_once("pub async fn steer_dialog_turn(")
            .expect("steering command")
            .1
            .split_once("pub async fn control_deep_review_queue(")
            .expect("steering command boundary")
            .0;

        assert!(steering.contains("State<'_, DesktopRuntimeContext>"));
        assert!(steering.contains(".agent_runtime()"));
        assert!(steering.contains(".steer_dialog_turn(AgentDialogSteerRequest"));
        assert!(!steering.contains("State<'_, Arc<DialogScheduler>>"));
        assert!(!steering.contains(".submit_steering("));
    }

    #[test]
    fn unknown_title_outcomes_reach_the_frontend_with_a_stable_code() {
        assert_eq!(
            desktop_update_session_title_error(DesktopSessionApplicationError::OutcomeUnknown(
                "inspect authoritative state".to_string(),
            ),),
            "outcome_unknown: inspect authoritative state"
        );
    }

    #[test]
    fn project_permission_rule_revisions_distinguish_missing_and_present_files() {
        assert_eq!(
            project_permission_rules_revision(Some("{\"rules\":[]}")),
            project_permission_rules_revision(Some("{\"rules\":[]}"))
        );
        assert_ne!(
            project_permission_rules_revision(None),
            project_permission_rules_revision(Some(""))
        );
    }

    #[test]
    fn project_permission_rule_validation_requires_action_and_resource() {
        assert!(validate_project_permission_rules(&[PermissionRule::new(
            "edit",
            "src/*",
            PermissionEffect::Ask,
        )])
        .is_ok());
        assert!(validate_project_permission_rules(&[PermissionRule::new(
            " ",
            "src/*",
            PermissionEffect::Ask,
        )])
        .is_err());
    }

    #[test]
    fn desktop_dialog_turn_request_preserves_runtime_contract() {
        let request: StartDialogTurnRequest = serde_json::from_value(json!({
            "sessionId": "session-1",
            "userInput": "resolved input",
            "originalUserInput": "original input",
            "agentType": "Standard",
            "workspacePath": "/worktrees/session-1",
            "projectWorkspacePath": "/workspace/project",
            "remoteConnectionId": "connection-1",
            "remoteSshHost": "host-1",
            "turnId": "turn-1",
            "imageContexts": [{
                "id": "image-1",
                "image_path": "/workspace/clip.png",
                "data_url": "data:image/png;base64,abc",
                "mime_type": "image/png",
                "metadata": {
                    "name": "clip.png",
                    "source": "upload"
                }
            }],
            "userMessageMetadata": {
                "surface": "flow_chat",
                "requestId": "request-1"
            }
        }))
        .expect("current Tauri request shape");

        let runtime_request =
            desktop_dialog_turn_request(request).expect("Desktop runtime request");

        assert_eq!(runtime_request.session_id, "session-1");
        assert_eq!(runtime_request.message, "resolved input");
        assert_eq!(
            runtime_request.original_message.as_deref(),
            Some("original input")
        );
        assert_eq!(runtime_request.turn_id.as_deref(), Some("turn-1"));
        assert_eq!(runtime_request.agent_type, "Standard");
        assert_eq!(
            runtime_request.workspace_path.as_deref(),
            Some("/workspace/project")
        );
        assert_eq!(
            runtime_request.remote_connection_id.as_deref(),
            Some("connection-1")
        );
        assert_eq!(runtime_request.remote_ssh_host.as_deref(), Some("host-1"));
        assert_eq!(
            runtime_request.policy.trigger_source,
            AgentSubmissionSource::DesktopUi
        );
        assert_eq!(
            runtime_request.policy,
            DialogSubmissionPolicy::for_source(DialogTriggerSource::DesktopUi)
        );
        assert!(runtime_request.reply_route.is_none());
        assert!(runtime_request.prepended_reminders.is_empty());
        assert_eq!(runtime_request.attachments.len(), 1);
        let attachment = &runtime_request.attachments[0];
        assert_eq!(attachment.kind, "remote_image");
        assert_eq!(attachment.id, "image-1");
        assert_eq!(
            attachment.metadata.get("imagePath"),
            Some(&json!("/workspace/clip.png"))
        );
        assert_eq!(
            attachment.metadata.get("dataUrl"),
            Some(&json!("data:image/png;base64,abc"))
        );
        assert_eq!(
            attachment.metadata.get("mimeType"),
            Some(&json!("image/png"))
        );
        assert_eq!(
            attachment
                .metadata
                .get("metadata")
                .and_then(|value| value.get("source")),
            Some(&json!("upload"))
        );
        assert_eq!(
            runtime_request.metadata.get("surface"),
            Some(&json!("flow_chat"))
        );
        assert_eq!(
            runtime_request.metadata.get("requestId"),
            Some(&json!("request-1"))
        );
    }

    #[test]
    fn permission_response_dto_uses_stable_camel_case_wire_shape() {
        let request: PermissionResponseRequest = serde_json::from_value(json!({
            "requestId": "permission-1",
            "reply": "reject",
            "feedback": "Use a read-only path"
        }))
        .expect("permission response request");

        assert_eq!(request.request_id, "permission-1");
        assert!(matches!(request.reply, PermissionReplyKind::Reject));
        assert_eq!(request.feedback.as_deref(), Some("Use a read-only path"));
        assert_eq!(
            permission_reply(request).expect("permission reply"),
            PermissionReply::Reject {
                feedback: Some("Use a read-only path".to_string()),
            }
        );
    }

    #[test]
    fn desktop_interaction_dtos_keep_existing_camel_case_shape() {
        let cancel: CancelDialogTurnRequest = serde_json::from_value(json!({
            "sessionId": "session-1",
            "dialogTurnId": "turn-1"
        }))
        .expect("cancel request");
        assert_eq!(cancel.session_id, "session-1");
        assert_eq!(cancel.dialog_turn_id, "turn-1");
        assert_eq!(
            serde_json::to_value(StartDialogTurnResponse {
                success: true,
                message: "Dialog turn started".to_string(),
            })
            .expect("response"),
            json!({
                "success": true,
                "message": "Dialog turn started"
            })
        );
    }

    #[test]
    fn desktop_dialog_turn_accepts_and_normalizes_legacy_non_object_metadata() {
        let request = serde_json::from_value::<StartDialogTurnRequest>(json!({
            "sessionId": "session-1",
            "userInput": "hello",
            "agentType": "Standard",
            "userMessageMetadata": "not-an-object"
        }))
        .expect("legacy metadata request");
        let runtime_request =
            desktop_dialog_turn_request(request).expect("Desktop runtime request");

        assert_eq!(
            runtime_request.metadata.get("raw_metadata"),
            Some(&json!("not-an-object"))
        );
    }

    fn idempotent_create_request() -> CreateSessionRequest {
        CreateSessionRequest {
            session_id: Some("review_child_request-1".to_string()),
            session_name: "Review fixes".to_string(),
            agent_type: "CodeReview".to_string(),
            workspace_path: "/workspace".to_string(),
            project_workspace_path: None,
            execution_target: None,
            request_id: None,
            workspace_id: None,
            session_kind: None,
            remote_connection_id: None,
            remote_ssh_host: None,
            relationship: Some(SessionRelationship {
                kind: Some(SessionRelationshipKind::Review),
                parent_session_id: Some("parent-1".to_string()),
                parent_request_id: Some("request-1".to_string()),
                parent_dialog_turn_id: Some("turn-1".to_string()),
                parent_turn_index: Some(1),
                ..Default::default()
            }),
            deep_review_run_manifest: None,
            review_target_evidence: None,
            config: None,
        }
    }

    #[test]
    fn create_session_recovery_sanitizes_focused_review_public_metadata() {
        let mut request = idempotent_create_request();
        request.deep_review_run_manifest = Some(json!({
            "reviewMode": "deep",
            "focusedAssignment": {
                "displayLabel": "Review Worker packet 7",
                "question": "Could this contract break callers?"
            }
        }));

        sanitize_create_session_review_metadata(&mut request);

        let assignment = &request.deep_review_run_manifest.as_ref().unwrap()["focusedAssignment"];
        assert!(assignment.get("displayLabel").is_none());
        assert_eq!(assignment["question"], "Could this contract break callers?");
    }

    #[test]
    fn assistant_acp_harness_route_resolves_for_external_harnesses_and_skips_builtin() {
        let now = chrono::Utc::now();
        let make_assistant =
            |harness_type: Option<&str>| openbitfun_core::service::workspace::WorkspaceInfo {
                id: "ws-ashi".to_string(),
                name: "阿石".to_string(),
                root_path: PathBuf::from("/tmp/ashi"),
                workspace_type: openbitfun_core::service::workspace::WorkspaceType::Other,
                workspace_kind: WorkspaceKind::Assistant,
                assistant_id: Some("ashi".to_string()),
                harness_type: harness_type.map(str::to_string),
                harness_model_id: Some("gemini-3.1-pro".to_string()),
                harness_profile_dir: Some("/profiles/ashi".to_string()),
                status: openbitfun_core::service::workspace::WorkspaceStatus::Active,
                languages: vec![],
                opened_at: now,
                last_accessed: now,
                description: None,
                tags: vec![],
                statistics: None,
                identity: None,
                worktree: None,
                related_paths: vec![],
                metadata: Default::default(),
            };

        assert!(resolve_assistant_acp_harness_route(
            &make_assistant(None),
            None,
            SessionKind::Standard,
        )
        .is_none());
        assert!(resolve_assistant_acp_harness_route(
            &make_assistant(Some("builtin")),
            None,
            SessionKind::Standard,
        )
        .is_none());

        let route = resolve_assistant_acp_harness_route(
            &make_assistant(Some("antigravity")),
            None,
            SessionKind::Standard,
        )
        .expect("antigravity assistant should route to ACP");
        assert_eq!(route.client_id, "antigravity");
        assert_eq!(
            route.overrides.profile_dir.as_deref(),
            Some("/profiles/ashi")
        );
        assert_eq!(route.overrides.model_id.as_deref(), Some("gemini-3.1-pro"));

        // Explicit per-session model overrides assistant default model.
        let override_route = resolve_assistant_acp_harness_route(
            &make_assistant(Some("antigravity")),
            Some("claude-opus-4-6"),
            SessionKind::Standard,
        )
        .expect("override route");
        assert_eq!(
            override_route.overrides.model_id.as_deref(),
            Some("claude-opus-4-6")
        );

        // Subagents stay on the built-in path.
        assert!(resolve_assistant_acp_harness_route(
            &make_assistant(Some("antigravity")),
            None,
            SessionKind::Subagent,
        )
        .is_none());
    }

    #[test]
    fn existing_create_session_retry_returns_the_matching_session() {
        let mut request = idempotent_create_request();
        request.workspace_id = Some("workspace-1".to_string());
        let mut metadata = SessionMetadata::new(
            "review_child_request-1".to_string(),
            "Review fixes".to_string(),
            "CodeReview".to_string(),
            "primary".to_string(),
        );
        metadata.relationship = request.relationship.clone();
        let relationship = metadata.relationship.as_mut().expect("relationship");
        relationship.parent_dialog_turn_id = Some("turn-2".to_string());
        relationship.parent_turn_index = Some(2);

        let response: AgentSessionCreateResult =
            existing_session_create_response(&request, &metadata)
                .expect("matching retry should reuse the session");

        assert_eq!(response.session_id, "review_child_request-1");
        assert_eq!(response.agent_type, "CodeReview");
        assert_eq!(response.workspace_id.as_deref(), Some("workspace-1"));
    }

    #[test]
    fn existing_create_session_retry_rejects_identity_mismatch() {
        let request = idempotent_create_request();
        let mut metadata = SessionMetadata::new(
            "review_child_request-1".to_string(),
            "Other session".to_string(),
            "DeepReview".to_string(),
            "primary".to_string(),
        );
        metadata.relationship = request.relationship.clone();

        let error = existing_session_create_response(&request, &metadata)
            .expect_err("a conflicting session id must not be reused");

        assert!(error.contains("different identity"));
    }

    #[test]
    fn existing_create_session_retry_rejects_a_different_parent_request() {
        let request = idempotent_create_request();
        let mut metadata = SessionMetadata::new(
            "review_child_request-1".to_string(),
            "Review fixes".to_string(),
            "CodeReview".to_string(),
            "primary".to_string(),
        );
        let mut relationship = request.relationship.clone().expect("relationship");
        relationship.parent_request_id = Some("request-2".to_string());
        metadata.relationship = Some(relationship);

        assert!(existing_session_create_response(&request, &metadata).is_err());
    }

    #[test]
    fn existing_create_session_retry_rejects_different_target_evidence() {
        let mut request = idempotent_create_request();
        request.review_target_evidence = Some(json!({ "fingerprint": "requested" }));
        let mut metadata = SessionMetadata::new(
            "review_child_request-1".to_string(),
            "Review fixes".to_string(),
            "CodeReview".to_string(),
            "primary".to_string(),
        );
        metadata.relationship = request.relationship.clone();
        metadata.review_target_evidence = Some(json!({ "fingerprint": "existing" }));

        assert!(existing_session_create_response(&request, &metadata).is_err());
    }

    #[test]
    fn existing_create_session_retry_allows_missing_target_evidence_repair() {
        let mut request = idempotent_create_request();
        request.review_target_evidence = Some(json!({ "fingerprint": "requested" }));
        let mut metadata = SessionMetadata::new(
            "review_child_request-1".to_string(),
            "Review fixes".to_string(),
            "CodeReview".to_string(),
            "primary".to_string(),
        );
        metadata.relationship = request.relationship.clone();

        assert!(existing_session_create_response(&request, &metadata).is_ok());
    }

    #[test]
    fn ordinary_explicit_session_ids_do_not_use_review_idempotency() {
        let mut request = idempotent_create_request();
        request.relationship = None;

        assert!(!is_idempotent_review_create(&request));
    }

    fn tool_item(
        tool_name: &str,
        result: serde_json::Value,
        assistant: Option<&str>,
    ) -> ToolItemData {
        ToolItemData {
            id: format!("tool-{}", tool_name),
            tool_name: tool_name.to_string(),
            tool_call: ToolCallData {
                id: format!("call-{}", tool_name),
                input: json!({}),
            },
            tool_result: Some(ToolResultData {
                result,
                success: true,
                result_for_assistant: assistant.map(str::to_string),
                image_attachments: None,
                error: None,
                duration_ms: Some(1),
            }),
            ai_intent: None,
            start_time: 1,
            end_time: Some(2),
            duration_ms: Some(1),
            queue_wait_ms: None,
            preflight_ms: None,
            confirmation_wait_ms: None,
            execution_ms: None,
            order_index: None,
            is_subagent_item: None,
            parent_task_tool_id: None,
            subagent_session_id: None,
            subagent_dialog_turn_id: None,
            attempt_id: None,
            attempt_index: None,
            subagent_model_id: None,
            subagent_model_display_name: None,
            status: None,
            interruption_reason: None,
        }
    }

    #[test]
    fn restore_turn_payload_stats_tracks_largest_outputs_without_contents() {
        let turn = DialogTurnData {
            published_figures: Default::default(),
            turn_id: "turn-1".to_string(),
            turn_index: 0,
            session_id: "session-1".to_string(),
            timestamp: 1,
            kind: Default::default(),
            agent_type: None,
            user_message: UserMessageData {
                id: "user-1".to_string(),
                content: "hello".to_string(),
                timestamp: 1,
                metadata: None,
            },
            model_rounds: vec![ModelRoundData {
                id: "round-1".to_string(),
                turn_id: "turn-1".to_string(),
                round_index: 0,
                round_group_id: None,
                timestamp: 1,
                text_items: vec![],
                tool_items: vec![
                    tool_item("Read", json!({ "content": "abc" }), Some("assistant")),
                    tool_item(
                        "ExecCommand",
                        json!({ "output": "x".repeat(20) }),
                        Some("short"),
                    ),
                ],
                thinking_items: vec![],
                start_time: 1,
                end_time: Some(2),
                duration_ms: Some(1),
                provider_id: None,
                model_config_id: None,
                effective_model_name: None,
                routing: None,
                first_chunk_ms: None,
                first_visible_output_ms: None,
                stream_duration_ms: None,
                ttft_ms: None,
                attempt_count: None,
                attempt_diagnostics: vec![],
                failure_category: None,
                token_details: None,
                status: "completed".to_string(),
            }],
            start_time: 1,
            end_time: Some(2),
            duration_ms: Some(1),
            token_usage: None,
            finish_reason: None,
            has_final_response: None,
            recovery: None,
            recovery_epoch: None,
            error: None,
            error_detail: None,
            status: TurnStatus::Completed,
        };

        let stats = restore_turn_payload_stats(&[turn]);

        assert_eq!(stats.tool_result_count, 2);
        assert_eq!(stats.raw_result_string_chars, 23);
        assert_eq!(stats.result_for_assistant_chars, 14);
        assert_eq!(stats.largest_raw_result_chars, 20);
        assert_eq!(stats.top_raw_results.len(), 2);
        assert_eq!(stats.top_raw_results[0].tool_name, "ExecCommand");
        assert_eq!(stats.top_raw_results[0].raw_result_string_chars, 20);
        assert_eq!(stats.top_raw_results[0].result_for_assistant_chars, 5);
        assert_eq!(stats.top_raw_results[1].tool_name, "Read");
        assert_eq!(stats.top_raw_results[1].raw_result_string_chars, 3);
        assert!(!stats.top_raw_results[0].path.contains(&"x".repeat(20)));
    }

    #[test]
    fn session_view_response_can_report_total_turn_count_for_tail_view() {
        let session = DesktopSessionHeader {
            session_id: "session-1".to_string(),
            session_name: "Tail view".to_string(),
            agent_type: "Standard".to_string(),
            model_id: None,
            model_pool_id: None,
            reasoning_preset: None,
            model_pool_binding: None,
            last_user_dialog_agent_type: None,
            last_submitted_agent_type: None,
            state_debug: "Idle".to_string(),
            turn_count: 2,
            created_at_secs: 0,
        };

        let response = session_to_response_with_turn_count(session, 50);

        assert_eq!(response.turn_count, 50);
    }

    #[test]
    fn omit_assistant_only_tool_results_preserves_visible_results() {
        let mut turns = vec![DialogTurnData {
            published_figures: Default::default(),
            turn_id: "turn-1".to_string(),
            turn_index: 0,
            session_id: "session-1".to_string(),
            timestamp: 1,
            kind: Default::default(),
            agent_type: None,
            user_message: UserMessageData {
                id: "user-1".to_string(),
                content: "hello".to_string(),
                timestamp: 1,
                metadata: None,
            },
            model_rounds: vec![ModelRoundData {
                id: "round-1".to_string(),
                turn_id: "turn-1".to_string(),
                round_index: 0,
                round_group_id: None,
                timestamp: 1,
                text_items: vec![],
                tool_items: vec![tool_item(
                    "ExecCommand",
                    json!({ "output": "visible output" }),
                    Some("assistant-only payload"),
                )],
                thinking_items: vec![],
                start_time: 1,
                end_time: Some(2),
                duration_ms: Some(1),
                provider_id: None,
                model_config_id: None,
                effective_model_name: None,
                routing: None,
                first_chunk_ms: None,
                first_visible_output_ms: None,
                stream_duration_ms: None,
                ttft_ms: None,
                attempt_count: None,
                attempt_diagnostics: vec![],
                failure_category: None,
                token_details: None,
                status: "completed".to_string(),
            }],
            start_time: 1,
            end_time: Some(2),
            duration_ms: Some(1),
            token_usage: None,
            finish_reason: None,
            has_final_response: None,
            recovery: None,
            recovery_epoch: None,
            error: None,
            error_detail: None,
            status: TurnStatus::Completed,
        }];

        omit_assistant_only_tool_results_for_session_view(&mut turns);

        let tool_result = turns[0].model_rounds[0].tool_items[0]
            .tool_result
            .as_ref()
            .expect("tool result should remain present");
        assert_eq!(tool_result.result["output"], "visible output");
        assert_eq!(tool_result.result_for_assistant, None);
    }

    #[test]
    fn session_view_tool_result_compaction_truncates_large_visible_results() {
        let large_output = "x".repeat(80 * 1024);
        let mut turns = vec![DialogTurnData {
            published_figures: Default::default(),
            turn_id: "turn-1".to_string(),
            turn_index: 0,
            session_id: "session-1".to_string(),
            timestamp: 1,
            kind: Default::default(),
            agent_type: None,
            user_message: UserMessageData {
                id: "user-1".to_string(),
                content: "hello".to_string(),
                timestamp: 1,
                metadata: None,
            },
            model_rounds: vec![ModelRoundData {
                id: "round-1".to_string(),
                turn_id: "turn-1".to_string(),
                round_index: 0,
                round_group_id: None,
                timestamp: 1,
                text_items: vec![],
                tool_items: vec![tool_item(
                    "ExecCommand",
                    json!({ "output": large_output, "exit_code": 0 }),
                    Some("assistant-only payload"),
                )],
                thinking_items: vec![],
                start_time: 1,
                end_time: Some(2),
                duration_ms: Some(1),
                provider_id: None,
                model_config_id: None,
                effective_model_name: None,
                routing: None,
                first_chunk_ms: None,
                first_visible_output_ms: None,
                stream_duration_ms: None,
                ttft_ms: None,
                attempt_count: None,
                attempt_diagnostics: vec![],
                failure_category: None,
                token_details: None,
                status: "completed".to_string(),
            }],
            start_time: 1,
            end_time: Some(2),
            duration_ms: Some(1),
            token_usage: None,
            finish_reason: None,
            has_final_response: None,
            recovery: None,
            recovery_epoch: None,
            error: None,
            error_detail: None,
            status: TurnStatus::Completed,
        }];

        omit_assistant_only_tool_results_for_session_view(&mut turns);

        let tool_result = turns[0].model_rounds[0].tool_items[0]
            .tool_result
            .as_ref()
            .expect("tool result should remain present");
        let output = tool_result.result["output"]
            .as_str()
            .expect("output should remain a visible string preview");
        assert!(output.len() < 80 * 1024);
        assert!(!output.contains("[truncated for session view]"));
        assert!(output.contains("Output truncated for session preview"));
        assert_eq!(tool_result.result["exit_code"], 0);
        assert_eq!(tool_result.result_for_assistant, None);
    }

    #[test]
    fn deserializes_set_subagent_timeout_disable_without_payload_field() {
        let request: SetSubagentTimeoutRequest =
            serde_json::from_str(r#"{"sessionId":"subagent-session","action":{"type":"Disable"}}"#)
                .expect("disable action without payload should deserialize");
        assert_eq!(request.session_id, "subagent-session");
        assert!(matches!(
            request.action,
            SetSubagentTimeoutActionDTO::Disable
        ));
    }

    #[test]
    fn deserializes_set_subagent_timeout_disable_with_null_payload() {
        let request: SetSubagentTimeoutRequest = serde_json::from_str(
            r#"{"sessionId":"subagent-session","action":{"type":"Disable","payload":null}}"#,
        )
        .expect("disable action with null payload should deserialize");
        assert_eq!(request.session_id, "subagent-session");
        assert!(matches!(
            request.action,
            SetSubagentTimeoutActionDTO::Disable
        ));
    }

    #[test]
    fn selector_update_restore_error_keeps_the_stable_session_in_use_code() {
        let message = selector_update_restore_error(DesktopSessionApplicationError::SessionInUse(
            "Session is already open for writing: session-1".to_string(),
        ));
        assert_eq!(
            message,
            "session_in_use: Session is already open for writing: session-1"
        );
    }

    #[test]
    fn selector_update_restore_error_keeps_the_stable_outcome_unknown_code() {
        let message = selector_update_restore_error(
            DesktopSessionApplicationError::OutcomeUnknown("commit may have landed".to_string()),
        );
        assert_eq!(message, "outcome_unknown: commit may have landed");
    }

    #[test]
    fn selector_update_restore_error_keeps_the_selector_update_context_for_other_reasons() {
        let message = selector_update_restore_error(DesktopSessionApplicationError::Validation(
            "workspace_id is required when the session is not loaded".to_string(),
        ));
        assert_eq!(
            message,
            "Failed to restore session before selector update: \
             workspace_id is required when the session is not loaded"
        );
    }
}

const CONTROL_CONVERSATION_DEFAULT_SESSION_ID: &str = "openbitfun-control";
static CONTROL_CONVERSATION_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn default_control_session_id() -> String {
    CONTROL_CONVERSATION_DEFAULT_SESSION_ID.to_string()
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DesktopControlConversationState {
    #[serde(default = "default_control_session_id")]
    session_id: String,
    #[serde(flatten)]
    extra: serde_json::Map<String, serde_json::Value>,
}

impl Default for DesktopControlConversationState {
    fn default() -> Self {
        Self {
            session_id: default_control_session_id(),
            extra: Default::default(),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateControlConversationRequest {
    pub expected_session_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlConversation {
    pub session_id: String,
    pub workspace_id: String,
    pub workspace_path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceExchangeRequest {
    pub session_id: String,
    pub exchange_id: String,
    pub user_text: String,
    #[serde(default)]
    pub assistant_text: String,
}

async fn select_desktop_control_conversation(
    app_state: &AppState,
    expected_session_id: Option<&str>,
) -> Result<ControlConversation, String> {
    let _guard = CONTROL_CONVERSATION_LOCK.lock().await;
    let workspace = app_state
        .workspace_service
        .path_manager()
        .user_data_dir()
        .join("control-conversation");
    tokio::fs::create_dir_all(&workspace)
        .await
        .map_err(|e| format!("Failed to prepare control conversation directory: {e}"))?;

    let workspace_record = app_state
        .workspace_service
        .track_workspace_activity(
            workspace.clone(),
            WorkspaceCreateOptions {
                add_to_recent: false,
                auto_set_current: false,
                ..Default::default()
            },
            WorkspaceActivityMode::TouchOnly,
        )
        .await
        .map_err(|e| e.to_string())?;

    let state_path = workspace.join("active.json");
    let json_store = openbitfun_services_core::json_store::JsonFileStore;
    let _file_guard = json_store
        .acquire_cross_process_lock(&state_path)
        .await
        .map_err(|e| e.to_string())?;
    let mut state: DesktopControlConversationState = json_store
        .read_optional(&state_path)
        .await
        .map_err(|e| e.to_string())?
        .unwrap_or_default();

    let create_new = expected_session_id.is_some_and(|id| id == state.session_id);
    let session_id = if create_new {
        format!("openbitfun-control-{}", uuid::Uuid::new_v4())
    } else {
        state.session_id.clone()
    };
    let workspace_path = workspace.to_string_lossy().into_owned();
    let meta_store = session_metadata_store_for_storage_root(&workspace);

    if meta_store
        .load_metadata(&session_id)
        .await
        .map_err(|e| e.to_string())?
        .is_none()
    {
        if create_new || session_id == CONTROL_CONVERSATION_DEFAULT_SESSION_ID {
            let mut metadata = SessionMetadata::new(
                session_id.clone(),
                "OpenBitFun".to_string(),
                "OpenBitFun".to_string(),
                String::new(),
            );
            metadata.workspace_id = Some(workspace_record.id.clone());
            metadata.workspace_path = Some(workspace_path.clone());
            meta_store
                .save_metadata(&metadata)
                .await
                .map_err(|e| e.to_string())?;
        } else {
            return Err("The saved control conversation is unavailable".to_string());
        }
    }

    if create_new {
        state.session_id = session_id.clone();
        json_store
            .write_atomic_strict(&state_path, &state)
            .await
            .map_err(|e| e.to_string())?;
    }

    Ok(ControlConversation {
        session_id,
        workspace_id: workspace_record.id,
        workspace_path,
    })
}

#[tauri::command]
pub async fn ensure_control_conversation(
    app_state: State<'_, AppState>,
) -> Result<ControlConversation, String> {
    select_desktop_control_conversation(app_state.inner(), None).await
}

#[tauri::command]
pub async fn create_control_conversation(
    app_state: State<'_, AppState>,
    request: CreateControlConversationRequest,
) -> Result<ControlConversation, String> {
    if request.expected_session_id.trim().is_empty() {
        return Err("The current control conversation is required".to_string());
    }
    select_desktop_control_conversation(app_state.inner(), Some(&request.expected_session_id)).await
}

#[tauri::command]
pub async fn record_voice_exchange(
    app_state: State<'_, AppState>,
    runtime: State<'_, DesktopRuntimeContext>,
    kernel_manager: State<'_, Arc<DesktopKernelManager>>,
    request: VoiceExchangeRequest,
) -> Result<(), String> {
    let session_id = request.session_id.trim();
    let exchange_id = request.exchange_id.trim();
    if session_id.is_empty() || exchange_id.is_empty() {
        return Err("session_id and exchange_id are required".to_string());
    }
    if kernel_manager.is_session_busy(session_id)
        || runtime
            .session_application()
            .is_legacy_session_processing(session_id)
    {
        return Err("Voice exchange is waiting for the active Agent turn".to_string());
    }

    let workspace = app_state
        .workspace_service
        .path_manager()
        .user_data_dir()
        .join("control-conversation");
    let sessions_dir =
        openbitfun_core::service::workspace_runtime::get_workspace_runtime_service_arc()
            .context_for_local_workspace(&workspace)
            .sessions_dir;
    let layout = openbitfun_core::service::session::SessionStorageLayout::new(sessions_dir.clone());
    let meta_store = openbitfun_core::service::session::SessionMetadataStore::new(sessions_dir);
    let mut metadata = meta_store
        .load_metadata(session_id)
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("Session not found: {session_id}"))?;

    let existing_turn_paths = layout
        .list_indexed_turn_paths(session_id)
        .await
        .unwrap_or_default();
    let json_store = openbitfun_services_core::json_store::JsonFileStore;
    for (_, path) in &existing_turn_paths {
        if let Ok(Some(stored)) = json_store
            .read_optional::<openbitfun_core::service::session::StoredDialogTurnFile>(path)
            .await
        {
            if stored.turn.turn_id == exchange_id {
                return Ok(());
            }
        }
    }

    let index = existing_turn_paths.len();
    let timestamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let mut turn = DialogTurnData::new_with_kind(
        openbitfun_core::service::session::DialogTurnKind::UserDialog,
        exchange_id.to_string(),
        index,
        session_id.to_string(),
        Some(metadata.agent_type.clone()),
        openbitfun_core::service::session::UserMessageData {
            id: format!("{exchange_id}-user"),
            content: request.user_text,
            timestamp,
            metadata: Some(serde_json::json!({
                "source": "realtime_voice",
                "nativeExchange": true,
            })),
        },
    );
    turn.timestamp = timestamp;
    turn.start_time = timestamp;
    turn.end_time = Some(timestamp);
    turn.duration_ms = Some(0);
    turn.status = openbitfun_core::service::session::TurnStatus::Completed;
    if !request.assistant_text.trim().is_empty() {
        turn.model_rounds.push(openbitfun_core::service::session::ModelRoundData {
            id: format!("{exchange_id}-round-0"),
            turn_id: exchange_id.to_string(),
            round_index: 0,
            round_group_id: None,
            timestamp,
            text_items: vec![openbitfun_core::service::session::TextItemData {
                id: format!("{exchange_id}-text-0"),
                content: request.assistant_text,
                is_streaming: false,
                timestamp,
                is_markdown: true,
                order_index: Some(0),
                is_subagent_item: None,
                parent_task_tool_id: None,
                subagent_session_id: None,
                status: Some("completed".to_string()),
                attempt_id: None,
                attempt_index: None,
            }],
            tool_items: Vec::new(),
            thinking_items: Vec::new(),
            start_time: timestamp,
            end_time: Some(timestamp),
            duration_ms: Some(0),
            provider_id: None,
            model_config_id: None,
            effective_model_name: None,
            routing: None,
            first_chunk_ms: None,
            first_visible_output_ms: None,
            stream_duration_ms: None,
            ttft_ms: None,
            attempt_count: None,
            attempt_diagnostics: Vec::new(),
            failure_category: None,
            token_details: None,
            status: "completed".to_string(),
        });
    }

    layout
        .ensure_turns_dir(session_id)
        .await
        .map_err(|e| format!("Failed to create turns dir: {e}"))?;
    let turn_path = layout.turn_path(session_id, index);
    let stored = openbitfun_core::service::session::StoredDialogTurnFile::new(turn);
    json_store
        .write_atomic_strict(&turn_path, &stored)
        .await
        .map_err(|e| format!("Failed to persist voice exchange turn: {e}"))?;

    metadata.increment_turn();
    metadata.add_messages(2);
    metadata.last_finished_at = Some(timestamp);
    meta_store
        .save_metadata(&metadata)
        .await
        .map_err(|e| format!("Failed to update control conversation metadata: {e}"))?;
    Ok(())
}
