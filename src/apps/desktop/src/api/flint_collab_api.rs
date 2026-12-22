//! Desktop Tauri commands for Flint Collab Room (`collab_*`).
//!
//! Thin platform adapter over the unified live [`flint_collab_room::runtime::CollabRuntime`]
//! (P0-07): real `/v2/room` WebSocket connection, real online peer presence, real JoinRequest
//! handshake, real encrypted outbound envelope broadcast, real Rekey KeyEnvelope delivery +
//! Relay auth-tag rotation, and real `DesktopKernelManager::run_collab_readonly_turn` execution.
//!
//! Fail-closed: if Collab storage failed to initialize (e.g., corrupted identity file), every
//! command returns a clear error instead of falling back to a temporary directory or faking success.

use std::path::PathBuf;
use std::sync::{Arc, Weak};

use async_trait::async_trait;
use flint_collab_protocol::{
    AgentStatus, GitCollabMetadata, MentionTarget, MountedAgentInfo, RoomAccessTier, SenderRole,
};
use flint_collab_room::runtime::{
    CollabAgentInvocation, CollabAgentInvoker, CollabEventSink, CollabRoomDetailResponse,
    CollabRuntime, RoomConnectionSnapshot,
};
use flint_collab_room::{
    CreateInviteOutput, CreateRoomInput, DeleteDotEndpointOutput, DotBridgeControlInput,
    DotBridgeStatus, DotEndpointView, DotPromptTemplate, DotPromptTemplateQuery,
    DotThreadHopsRecord, PostMessageInput, RoomSummaryView, TimelineItem, UpsertDotEndpointInput,
};
use flint_harness::RoomExecutionContext;
use flint_kernel::KernelTurnOutcome;
use serde::Deserialize;
use serde_json::Value;
use tauri::{AppHandle, State};

use crate::kernel_host::DesktopKernelManager;

/// Managed Tauri state owning the single live Desktop [`CollabRuntime`].
pub struct DesktopCollabState {
    runtime: Result<Arc<CollabRuntime>, String>,
}

impl DesktopCollabState {
    pub fn open(user_data_dir: PathBuf, kernel: &Arc<DesktopKernelManager>) -> Self {
        match CollabRuntime::open(user_data_dir, "desktop") {
            Ok(rt) => {
                let rt = Arc::new(rt);
                rt.set_invoker(Arc::new(DesktopKernelCollabInvoker {
                    kernel: Arc::downgrade(kernel),
                }));
                Self { runtime: Ok(rt) }
            }
            Err(err) => {
                log::error!("Desktop CollabRuntime initialization failed (fail-closed): {err}");
                Self { runtime: Err(err) }
            }
        }
    }

    pub fn runtime(&self) -> Result<&Arc<CollabRuntime>, String> {
        self.runtime
            .as_ref()
            .map_err(|err| format!("Collab Room unavailable: {err}"))
    }

    /// Attach Tauri `AppHandle` event sink, and auto-connect active & pending rooms.
    pub fn attach_app_handle(&self, app_handle: AppHandle) {
        if let Ok(rt) = &self.runtime {
            rt.set_event_sink(Arc::new(TauriCollabEventSink { app_handle }));

            rt.start_auto_connect();
        }
    }
}

struct TauriCollabEventSink {
    app_handle: AppHandle,
}

impl CollabEventSink for TauriCollabEventSink {
    fn emit(&self, event: &str, payload: Value) {
        let _ = crate::host_events::emit_host_event_or_tauri(&self.app_handle, event, &payload);
    }
}

/// Real Desktop Kernel invoker wired directly to `DesktopKernelManager::run_collab_readonly_turn`.
struct DesktopKernelCollabInvoker {
    kernel: Weak<DesktopKernelManager>,
}

#[async_trait]
impl CollabAgentInvoker for DesktopKernelCollabInvoker {
    async fn invoke(&self, invocation: CollabAgentInvocation) -> Result<Option<String>, String> {
        if !invocation.effective_tier.allows_agent_trigger() {
            return Ok(None);
        }
        let Some(kernel) = self.kernel.upgrade() else {
            return Err("desktop kernel manager is unavailable".to_string());
        };
        let room_ctx = RoomExecutionContext {
            room_id: invocation.room_id.clone(),
            room_agent_id: invocation.room_agent_id.clone(),
            room_memory_dir: invocation.room_memory_dir.clone(),
            workspace_root: invocation.workspace_root,
            allow_project_memory_read: invocation.allow_project_memory_read,
        };
        room_ctx.validate()?;

        let turn_id = format!("collab_turn_{}", uuid::Uuid::new_v4().simple());
        let outcome = kernel
            .run_collab_readonly_turn(
                invocation.local_session_id,
                Some(turn_id),
                invocation.wrapped_peer_message,
                None,
                room_ctx,
            )
            .await?;

        match outcome {
            KernelTurnOutcome::Completed(reply) => {
                let trimmed = reply.trim();
                if trimmed.is_empty() {
                    Ok(None)
                } else {
                    Ok(Some(trimmed.to_string()))
                }
            }
            KernelTurnOutcome::Cancelled => Err("collab kernel turn cancelled".to_string()),
            KernelTurnOutcome::Aborted(r) => Err(format!("collab kernel turn aborted: {r}")),
            KernelTurnOutcome::StoppedMaxTurns(r) => {
                Err(format!("collab kernel turn max turns: {r}"))
            }
            KernelTurnOutcome::StoppedMaxCost(r) => {
                Err(format!("collab kernel turn max cost: {r}"))
            }
            KernelTurnOutcome::ContextFull(r) => Err(format!("collab kernel context full: {r}")),
            KernelTurnOutcome::Error(e) => Err(format!("collab kernel turn failed: {e}")),
        }
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CollabEmptyRequest {}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CollabGetRoomRequest {
    pub room_id: String,
    pub thread_id: Option<String>,
    pub limit: Option<usize>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CollabCreateRoomRequest {
    pub name: String,
    pub description: Option<String>,
    pub project_slug: Option<String>,
    pub relay_urls: Option<Vec<String>>,
    pub git_collab: Option<GitCollabMetadata>,
    pub owner_display_name: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CollabCreateInviteRequest {
    pub room_id: String,
    pub ttl_secs: Option<u64>,
    pub share_history: Option<bool>,
    pub relay_urls: Option<Vec<String>>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CollabJoinRoomRequest {
    pub invite_uri: String,
    pub display_name: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CollabRoomIdRequest {
    pub room_id: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CollabSendMessageRequest {
    pub room_id: String,
    pub thread_id: Option<String>,
    pub body_markdown: String,
    pub mentions: Vec<MentionTarget>,
    pub reply_to_event_id: Option<String>,
    pub sender_display_name: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CollabMountAgentRequest {
    pub room_id: String,
    pub assistant_id: String,
    pub workspace_id: Option<String>,
    pub display_name: String,
    pub engine_type: Option<String>,
    pub role_tags: Vec<String>,
    pub access_tier: Option<RoomAccessTier>,
    pub offline_access_tier: Option<RoomAccessTier>,
    pub allow_project_memory_read: Option<bool>,
    pub role_preset: Option<String>,
    pub endpoint_slug: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CollabDeleteDotEndpointRequest {
    pub endpoint_slug: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CollabResetThreadHopsRequest {
    pub room_id: String,
    pub thread_key: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CollabUpdateAgentTierRequest {
    pub room_id: String,
    pub room_agent_id: String,
    pub access_tier: RoomAccessTier,
    pub offline_access_tier: Option<RoomAccessTier>,
    pub allow_project_memory_read: Option<bool>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CollabConnectRoomRequest {
    pub room_id: String,
    pub relay_url: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CollabRemoveMemberRequest {
    pub room_id: String,
    pub target_device_id: String,
}

#[tauri::command]
pub async fn collab_list_rooms(
    _request: Option<CollabEmptyRequest>,
    collab: State<'_, Arc<DesktopCollabState>>,
) -> Result<Vec<RoomSummaryView>, String> {
    collab.runtime()?.list_rooms()
}

#[tauri::command]
pub async fn collab_get_room(
    request: CollabGetRoomRequest,
    collab: State<'_, Arc<DesktopCollabState>>,
) -> Result<CollabRoomDetailResponse, String> {
    collab.runtime()?.get_room(
        &request.room_id,
        request.thread_id.as_deref(),
        request.limit.unwrap_or(200),
    )
}

#[tauri::command]
pub async fn collab_create_room(
    request: CollabCreateRoomRequest,
    collab: State<'_, Arc<DesktopCollabState>>,
) -> Result<RoomSummaryView, String> {
    let rt = Arc::clone(collab.runtime()?);
    rt.touch_owner_activity();
    rt.create_room(CreateRoomInput {
        name: request.name,
        description: request.description.unwrap_or_default(),
        project_slug: request.project_slug,
        relay_urls: request.relay_urls.unwrap_or_default(),
        git_collab: request.git_collab,
        owner_display_name: request.owner_display_name.unwrap_or_default(),
    })
    .await
}

#[tauri::command]
pub async fn collab_create_invite(
    request: CollabCreateInviteRequest,
    collab: State<'_, Arc<DesktopCollabState>>,
) -> Result<CreateInviteOutput, String> {
    let rt = collab.runtime()?;
    rt.touch_owner_activity();
    rt.create_invite(
        &request.room_id,
        request.ttl_secs.unwrap_or(24 * 3600),
        request.share_history.unwrap_or(true),
        request.relay_urls,
    )
}

#[tauri::command]
pub async fn collab_join_room(
    request: CollabJoinRoomRequest,
    collab: State<'_, Arc<DesktopCollabState>>,
) -> Result<RoomSummaryView, String> {
    let rt = Arc::clone(collab.runtime()?);
    rt.touch_owner_activity();
    rt.join_room(&request.invite_uri, &request.display_name)
        .await
}

#[tauri::command]
pub async fn collab_leave_room(
    request: CollabRoomIdRequest,
    collab: State<'_, Arc<DesktopCollabState>>,
) -> Result<RoomSummaryView, String> {
    collab.runtime()?.leave_room(&request.room_id).await
}

#[tauri::command]
pub async fn collab_send_message(
    request: CollabSendMessageRequest,
    collab: State<'_, Arc<DesktopCollabState>>,
) -> Result<TimelineItem, String> {
    let rt = Arc::clone(collab.runtime()?);
    rt.touch_owner_activity();
    rt.send_message(
        &request.room_id,
        PostMessageInput {
            thread_id: request.thread_id,
            body_markdown: request.body_markdown,
            mentions: request.mentions,
            reply_to_event_id: request.reply_to_event_id,
            sender_role: SenderRole::Human,
            sender_agent_id: None,
            sender_display_name: request.sender_display_name,
        },
    )
    .await
}

#[tauri::command]
pub async fn collab_mount_agent(
    request: CollabMountAgentRequest,
    state: State<'_, crate::api::app_state::AppState>,
    collab: State<'_, Arc<DesktopCollabState>>,
) -> Result<RoomSummaryView, String> {
    let rt = collab.runtime()?;
    rt.touch_owner_activity();
    let my_id = rt.device_id();
    let short: String = my_id.chars().take(8).collect();
    let tier = request.access_tier.unwrap_or(RoomAccessTier::ReadOnly);
    // Conservative default: offline tier defaults to L0 Observe unless explicitly set (P1-13).
    let offline_tier = request
        .offline_access_tier
        .unwrap_or(RoomAccessTier::Observe);
    let agent = MountedAgentInfo {
        room_agent_id: format!("{short}:{}", request.assistant_id),
        principal_id: my_id,
        assistant_id: request.assistant_id,
        display_name: request.display_name,
        engine_type: request
            .engine_type
            .unwrap_or_else(|| "standard".to_string()),
        role_tags: request.role_tags,
        access_tier: tier,
        offline_access_tier: offline_tier,
        status: AgentStatus::Idle,
        priority: 100,
        allow_project_memory_read: request.allow_project_memory_read.unwrap_or(false),
        role_preset: request.role_preset,
        endpoint_slug: request.endpoint_slug,
        acp_client_id: None,
        capabilities: Vec::new(),
        self_owned_trusted: false,
    };
    let root=if let Some(id)=request.workspace_id {
        let ws=state.workspace_service.require_workspace(&id).await.map_err(|_| "unknown workspace")?;
        if ws.id!=id || ws.workspace_kind!=openbitfun_core::service::workspace::WorkspaceKind::Normal || ws.assistant_id.is_some() || ws.remote_ssh_connection_id().is_some(){return Err("expected an authorized local workspace".into());}
        Some(ws.root_path.clone())
    } else {None};
    rt.mount_agent_in_workspace(&request.room_id, agent,root).await
}

#[tauri::command]
pub async fn collab_update_agent_tier(
    request: CollabUpdateAgentTierRequest,
    collab: State<'_, Arc<DesktopCollabState>>,
) -> Result<RoomSummaryView, String> {
    let rt = collab.runtime()?;
    rt.touch_owner_activity();
    rt.update_agent_tier(
        &request.room_id,
        &request.room_agent_id,
        request.access_tier,
        request.offline_access_tier,
        request.allow_project_memory_read,
    )
    .await
}

#[tauri::command]
pub async fn collab_connect_room(
    request: CollabConnectRoomRequest,
    collab: State<'_, Arc<DesktopCollabState>>,
) -> Result<RoomConnectionSnapshot, String> {
    let rt = Arc::clone(collab.runtime()?);
    rt.connect_room(&request.room_id, request.relay_url).await
}

#[tauri::command]
pub async fn collab_remove_member(
    request: CollabRemoveMemberRequest,
    collab: State<'_, Arc<DesktopCollabState>>,
) -> Result<RoomSummaryView, String> {
    let rt = collab.runtime()?;
    rt.touch_owner_activity();
    rt.remove_member(&request.room_id, &request.target_device_id)
        .await
}

#[tauri::command]
pub async fn collab_dot_bridge_status(
    _request: Option<CollabEmptyRequest>,
    collab: State<'_, Arc<DesktopCollabState>>,
) -> Result<DotBridgeStatus, String> {
    let rt = Arc::clone(collab.runtime()?);
    rt.dot_bridge().status().await
}

#[tauri::command]
pub async fn collab_dot_bridge_control(
    request: DotBridgeControlInput,
    collab: State<'_, Arc<DesktopCollabState>>,
) -> Result<DotBridgeStatus, String> {
    let rt = Arc::clone(collab.runtime()?);
    rt.touch_owner_activity();
    rt.dot_bridge().control(request).await
}

#[tauri::command]
pub async fn collab_list_dot_endpoints(
    _request: Option<CollabEmptyRequest>,
    collab: State<'_, Arc<DesktopCollabState>>,
) -> Result<Vec<DotEndpointView>, String> {
    let rt = Arc::clone(collab.runtime()?);
    rt.dot_bridge().list_endpoints().await
}

#[tauri::command]
pub async fn collab_upsert_dot_endpoint(
    request: UpsertDotEndpointInput,
    collab: State<'_, Arc<DesktopCollabState>>,
) -> Result<DotEndpointView, String> {
    let rt = Arc::clone(collab.runtime()?);
    rt.touch_owner_activity();
    rt.dot_bridge().upsert_endpoint(request).await
}

#[tauri::command]
pub async fn collab_delete_dot_endpoint(
    request: CollabDeleteDotEndpointRequest,
    collab: State<'_, Arc<DesktopCollabState>>,
) -> Result<DeleteDotEndpointOutput, String> {
    let rt = Arc::clone(collab.runtime()?);
    rt.touch_owner_activity();
    rt.dot_bridge().delete_endpoint(&request.endpoint_slug)
}

#[tauri::command]
pub async fn collab_reset_thread_hops(
    request: CollabResetThreadHopsRequest,
    collab: State<'_, Arc<DesktopCollabState>>,
) -> Result<DotThreadHopsRecord, String> {
    let rt = Arc::clone(collab.runtime()?);
    rt.touch_owner_activity();
    rt.dot_bridge()
        .reset_thread_hops(&request.room_id, request.thread_key.as_deref())
}

#[tauri::command]
pub async fn collab_get_dot_prompt_templates(
    request: Option<DotPromptTemplateQuery>,
    collab: State<'_, Arc<DesktopCollabState>>,
) -> Result<Vec<DotPromptTemplate>, String> {
    let rt = Arc::clone(collab.runtime()?);
    let q = request.unwrap_or_default();
    Ok(rt.dot_bridge().prompt_templates(&q))
}

#[cfg(test)]
mod tests;
