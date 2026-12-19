//! Flint Collab Room Daemon adapter (`collab_bridge`) for `flint-daemon-rpc`.
//!
//! Thin host adapter over the unified [`flint_collab_room::runtime::CollabRuntime`] that:
//! - Wires real production `@mention` execution directly to [`DaemonKernelManager::run_collab_readonly_turn`]
//!   with a host-constructed [`flint_harness::RoomExecutionContext`] (no RPC spoofing, no
//!   `DaemonRouter` reference cycle, no placeholder replies, no leaked session IDs or internal errors).
//! - Forwards live `collab://*` events to `DaemonEventBus`.
//! - Registers all 11 `collab_*` desktop RPC commands (failing loudly if Collab storage failed to open).

use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock, Weak};

use async_trait::async_trait;
use flint_collab_protocol::{
    AgentStatus, GitCollabMetadata, IdentityKeyPair, MentionTarget, MountedAgentInfo,
    RoomAccessTier, SenderRole,
};
use flint_collab_room::runtime::{
    CollabAgentInvocation, CollabAgentInvoker, CollabEventSink, CollabRoomDetailResponse,
    CollabRuntime, RoomConnectionSnapshot, COLLAB_CONNECTION_EVENT, COLLAB_MESSAGE_EVENT,
    COLLAB_PRESENCE_EVENT, COLLAB_ROOM_UPDATED_EVENT,
};
use flint_collab_room::{
    CollabRoomManager, CreateInviteOutput, CreateRoomInput, DeleteDotEndpointOutput,
    DotBridgeControlInput, DotBridgeStatus, DotEndpointView, DotPromptTemplate,
    DotPromptTemplateQuery, DotThreadHopsRecord, PostMessageInput, RoomSummaryView, TimelineItem,
    UpsertDotEndpointInput, COLLAB_DOT_BRIDGE_UPDATED_EVENT, COLLAB_DOT_PROGRESS_EVENT,
};
use flint_harness::RoomExecutionContext;
use flint_kernel::KernelTurnOutcome;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::config::unwrap_request;
use crate::kernel::DaemonKernelManager;
use crate::workspace::WorkspaceStore;
use crate::{DaemonEventBus, DaemonRouter};

pub use flint_collab_room::runtime::{
    CollabAgentInvocation as DaemonCollabAgentInvocation,
    CollabAgentInvoker as DaemonCollabAgentInvoker,
    CollabRoomDetailResponse as DaemonCollabRoomDetailResponse,
    RoomConnectionSnapshot as DaemonRoomConnectionSnapshot,
};

struct DaemonCollabEventSink {
    events: DaemonEventBus,
}

impl CollabEventSink for DaemonCollabEventSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events.emit(event, payload);
    }
}

/// Real production invoker wired directly to `DaemonKernelManager::run_collab_readonly_turn`
/// using a `Weak` handle (zero reference cycle, P0-01, P0-02, P0-06, P2-05).
pub struct DaemonKernelCollabInvoker {
    kernel: Weak<DaemonKernelManager>,
    events: Arc<RwLock<Option<DaemonEventBus>>>,
}

impl DaemonKernelCollabInvoker {
    pub fn new(
        kernel: Weak<DaemonKernelManager>,
        events: Arc<RwLock<Option<DaemonEventBus>>>,
    ) -> Self {
        Self {
            kernel,
            events,
        }
    }


}

#[async_trait]
impl CollabAgentInvoker for DaemonKernelCollabInvoker {
    async fn invoke(&self, invocation: CollabAgentInvocation) -> Result<Option<String>, String> {
        // Hard fail-closed gate: Phase 1 only executes L1 ReadOnly (or stricter) turns.
        if !invocation.effective_tier.allows_agent_trigger() {
            return Ok(None);
        }
        let Some(kernel) = self.kernel.upgrade() else {
            return Err("daemon kernel manager is no longer available".to_string());
        };
        let room_ctx = RoomExecutionContext {
            room_id: invocation.room_id.clone(),
            room_agent_id: invocation.room_agent_id.clone(),
            room_memory_dir: invocation.room_memory_dir.clone(),
            workspace_root: invocation.workspace_root,
            allow_project_memory_read: invocation.allow_project_memory_read,
        };
        room_ctx.validate()?;

        let events = self
            .events
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .unwrap_or_else(|| DaemonEventBus::new(32));

        let turn_id = format!("collab_turn_{}", uuid::Uuid::new_v4().simple());
        let resolved_model = kernel
            .resolve_collab_assistant_model(&invocation.assistant_id)
            .await;
        let prompt = match invocation.role_preset.as_deref() {
            Some("builder") => format!(
                "[Mounted role focus: Builder / Implementation specialist]\n{}",
                invocation.wrapped_peer_message
            ),
            Some("reviewer") => format!(
                "[Mounted role focus: Independent Code Reviewer — focus on bugs, risks, and edge cases]\n{}",
                invocation.wrapped_peer_message
            ),
            _ => invocation.wrapped_peer_message,
        };
        let outcome = kernel
            .run_collab_readonly_turn(
                invocation.local_session_id.clone(),
                Some(turn_id),
                prompt,
                resolved_model,
                room_ctx,
                events,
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
            KernelTurnOutcome::Aborted(reason) => Err(format!("collab kernel turn aborted: {reason}")),
            KernelTurnOutcome::StoppedMaxTurns(reason) => {
                Err(format!("collab kernel turn hit max turns: {reason}"))
            }
            KernelTurnOutcome::StoppedMaxCost(reason) => {
                Err(format!("collab kernel turn hit max cost: {reason}"))
            }
            KernelTurnOutcome::ContextFull(reason) => {
                Err(format!("collab kernel context full: {reason}"))
            }
            KernelTurnOutcome::Error(err) => Err(format!("collab kernel turn failed: {err}")),
        }
    }
}

/// Thin Daemon wrapper around the unified [`CollabRuntime`].
pub struct CollabBridge {
    runtime: Arc<CollabRuntime>,
    workspaces: RwLock<Option<Arc<WorkspaceStore>>>,
    events: Arc<RwLock<Option<DaemonEventBus>>>,
}

impl CollabBridge {
    pub fn new(user_data_dir: impl AsRef<Path>) -> Result<Self, String> {
        let runtime = Arc::new(CollabRuntime::open(user_data_dir, "daemon")?);
        Ok(Self {
            runtime,
            workspaces: RwLock::new(None),
            events: Arc::new(RwLock::new(None)),
        })
    }

    pub fn with_identity(
        user_data_dir: impl AsRef<Path>,
        identity: IdentityKeyPair,
    ) -> Result<Self, String> {
        let runtime = Arc::new(CollabRuntime::open_with_identity(
            user_data_dir,
            identity,
            "daemon",
        )?);
        Ok(Self {
            runtime,
            workspaces: RwLock::new(None),
            events: Arc::new(RwLock::new(None)),
        })
    }

    pub fn runtime(&self) -> &Arc<CollabRuntime> {
        &self.runtime
    }

    pub fn manager(&self) -> &Arc<CollabRoomManager> {
        self.runtime.manager()
    }

    pub fn device_id(&self) -> String {
        self.runtime.device_id()
    }

    pub fn set_invoker(&self, invoker: Arc<dyn CollabAgentInvoker>) {
        self.runtime.set_invoker(invoker);
    }

    pub fn set_owner_online(&self, online: bool) {
        self.runtime.set_owner_online(online);
    }

    pub fn set_owner_online_for(&self, ttl: std::time::Duration) {
        self.runtime.set_owner_online_for(ttl);
    }

    pub fn touch_owner_activity(&self) {
        self.runtime.touch_owner_activity();
    }

    pub fn is_owner_online(&self) -> bool {
        self.runtime.is_owner_online()
    }

    /// Attach the real `DaemonKernelManager` (weak ref), `WorkspaceStore`, and `DaemonEventBus`
    /// at daemon startup, keep offline until owner activity, and auto-connect active & pending rooms.
    pub fn start_with_kernel(
        self: &Arc<Self>,
        kernel: &Arc<DaemonKernelManager>,
        workspaces: Option<Arc<WorkspaceStore>>,
        _legacy_fallback: Option<PathBuf>,
        events: DaemonEventBus,
    ) {
        *self.events.write().unwrap_or_else(|e| e.into_inner()) = Some(events.clone());
        self.runtime
            .set_event_sink(Arc::new(DaemonCollabEventSink { events }));
        self.runtime.set_invoker(Arc::new(DaemonKernelCollabInvoker::new(
            Arc::downgrade(kernel),
            Arc::clone(&self.events),
        )));
        *self.workspaces.write().unwrap_or_else(|e|e.into_inner()) = workspaces;
        self.runtime.start_auto_connect();
    }

    pub async fn shutdown(&self) {
        self.runtime.set_owner_online(false);
        self.runtime.shutdown().await;
    }

    pub fn connection_snapshot(&self, room_id: &str) -> RoomConnectionSnapshot {
        self.runtime.connection_snapshot(room_id)
    }

    pub fn list_rooms(&self) -> Result<Vec<RoomSummaryView>, String> {
        self.runtime.list_rooms()
    }

    pub fn get_room(
        &self,
        room_id: &str,
        thread_id: Option<&str>,
        limit: usize,
    ) -> Result<CollabRoomDetailResponse, String> {
        self.runtime.get_room(room_id, thread_id, limit)
    }

    pub async fn create_room(
        self: &Arc<Self>,
        input: CreateRoomInput,
    ) -> Result<RoomSummaryView, String> {
        self.runtime.create_room(input).await
    }

    pub fn create_invite(
        &self,
        room_id: &str,
        ttl_secs: u64,
        share_history: bool,
        relay_urls: Option<Vec<String>>,
    ) -> Result<CreateInviteOutput, String> {
        self.runtime
            .create_invite(room_id, ttl_secs, share_history, relay_urls)
    }

    pub async fn join_room(
        self: &Arc<Self>,
        invite_uri: &str,
        display_name: &str,
    ) -> Result<RoomSummaryView, String> {
        self.runtime.join_room(invite_uri, display_name).await
    }

    pub async fn leave_room(&self, room_id: &str) -> Result<RoomSummaryView, String> {
        self.runtime.leave_room(room_id).await
    }

    pub async fn unmount_agent(
        &self,
        room_id: &str,
        room_agent_id: &str,
    ) -> Result<RoomSummaryView, String> {
        self.runtime.unmount_agent(room_id, room_agent_id).await
    }

    pub async fn rename_room(
        &self,
        room_id: &str,
        name: String,
        description: Option<String>,
    ) -> Result<RoomSummaryView, String> {
        self.runtime.rename_room(room_id, name, description).await
    }

    pub async fn delete_room(&self, room_id: &str) -> Result<(), String> {
        self.runtime.delete_room(room_id).await
    }

    pub async fn cancel_mention(
        &self,
        room_id: &str,
        room_agent_id: Option<&str>,
    ) -> usize {
        self.runtime
            .cancel_room_mentions_for_agent(room_id, room_agent_id)
            .await
    }

    pub async fn send_message(
        &self,
        room_id: &str,
        input: PostMessageInput,
    ) -> Result<TimelineItem, String> {
        self.runtime.send_message(room_id, input).await
    }

    pub async fn mount_agent(
        &self,
        room_id: &str,
        agent: MountedAgentInfo,
    ) -> Result<RoomSummaryView, String> {
        self.runtime.mount_agent(room_id, agent).await
    }

    pub async fn mount_agent_in_workspace(
        &self,
        room_id: &str,
        agent: MountedAgentInfo,
        root: Option<PathBuf>,
    ) -> Result<RoomSummaryView, String> {
        self.runtime
            .mount_agent_in_workspace(room_id, agent, root)
            .await
    }

    pub async fn update_agent_tier(
        &self,
        room_id: &str,
        room_agent_id: &str,
        access_tier: RoomAccessTier,
        offline_access_tier: Option<RoomAccessTier>,
        allow_project_memory_read: Option<bool>,
    ) -> Result<RoomSummaryView, String> {
        self.runtime
            .update_agent_tier(
                room_id,
                room_agent_id,
                access_tier,
                offline_access_tier,
                allow_project_memory_read,
            )
            .await
    }

    pub async fn remove_member(
        &self,
        room_id: &str,
        target_device_id: &str,
    ) -> Result<RoomSummaryView, String> {
        self.runtime.remove_member(room_id, target_device_id).await
    }

    pub async fn connect_room(
        self: &Arc<Self>,
        room_id: &str,
        relay_url_override: Option<String>,
    ) -> Result<RoomConnectionSnapshot, String> {
        self.runtime.connect_room(room_id, relay_url_override).await
    }

    pub async fn disconnect_room(&self, room_id: &str) {
        self.runtime.disconnect_room(room_id).await;
    }

    pub async fn dot_bridge_status(&self) -> Result<DotBridgeStatus, String> {
        self.runtime.dot_bridge().status().await
    }

    pub async fn dot_bridge_control(
        &self,
        input: DotBridgeControlInput,
    ) -> Result<DotBridgeStatus, String> {
        self.runtime.dot_bridge().control(input).await
    }

    pub async fn list_dot_endpoints(&self) -> Result<Vec<DotEndpointView>, String> {
        self.runtime.dot_bridge().list_endpoints().await
    }

    pub async fn upsert_dot_endpoint(
        &self,
        input: UpsertDotEndpointInput,
    ) -> Result<DotEndpointView, String> {
        self.runtime.dot_bridge().upsert_endpoint(input).await
    }

    pub fn delete_dot_endpoint(&self, endpoint_slug: &str) -> Result<DeleteDotEndpointOutput, String> {
        self.runtime.dot_bridge().delete_endpoint(endpoint_slug)
    }

    pub fn reset_thread_hops(
        &self,
        room_id: &str,
        thread_key: Option<&str>,
    ) -> Result<DotThreadHopsRecord, String> {
        self.runtime
            .dot_bridge()
            .reset_thread_hops(room_id, thread_key)
    }

    pub fn get_dot_prompt_templates(
        &self,
        query: &DotPromptTemplateQuery,
    ) -> Vec<DotPromptTemplate> {
        self.runtime.dot_bridge().prompt_templates(query)
    }
}

// Re-export event constants for callers.
pub const EVENT_ROOM_UPDATED: &str = COLLAB_ROOM_UPDATED_EVENT;
pub const EVENT_MESSAGE: &str = COLLAB_MESSAGE_EVENT;
pub const EVENT_PRESENCE: &str = COLLAB_PRESENCE_EVENT;
pub const EVENT_CONNECTION: &str = COLLAB_CONNECTION_EVENT;
pub const EVENT_DOT_PROGRESS: &str = COLLAB_DOT_PROGRESS_EVENT;
pub const EVENT_DOT_BRIDGE_UPDATED: &str = COLLAB_DOT_BRIDGE_UPDATED_EVENT;

// ============================================================================
// DaemonRouter RPC Command Registration (11 collab_* commands)
// ============================================================================

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct GetRoomRequest {
    room_id: String,
    thread_id: Option<String>,
    limit: Option<usize>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct CreateInviteRequest {
    room_id: String,
    ttl_secs: Option<u64>,
    share_history: Option<bool>,
    relay_urls: Option<Vec<String>>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct JoinRoomRequest {
    invite_uri: String,
    display_name: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RoomIdRequest {
    room_id: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct SendMessageRequest {
    room_id: String,
    thread_id: Option<String>,
    body_markdown: String,
    mentions: Vec<MentionTarget>,
    reply_to_event_id: Option<String>,
    sender_display_name: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct MountAgentRequest {
    room_id: String,
    assistant_id: String,
    workspace_id: Option<String>,
    display_name: String,
    engine_type: Option<String>,
    role_tags: Vec<String>,
    access_tier: Option<RoomAccessTier>,
    offline_access_tier: Option<RoomAccessTier>,
    allow_project_memory_read: Option<bool>,
    role_preset: Option<String>,
    endpoint_slug: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct DeleteDotEndpointRequest {
    endpoint_slug: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct ResetThreadHopsRequest {
    room_id: String,
    thread_key: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct UpdateAgentTierRequest {
    room_id: String,
    room_agent_id: String,
    access_tier: RoomAccessTier,
    offline_access_tier: Option<RoomAccessTier>,
    allow_project_memory_read: Option<bool>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct ConnectRoomRequest {
    room_id: String,
    relay_url: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RemoveMemberRequest {
    room_id: String,
    target_device_id: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct UnmountAgentRequest {
    room_id: String,
    room_agent_id: String,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RenameRoomRequest {
    room_id: String,
    name: String,
    description: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct CancelMentionRequest {
    room_id: String,
    room_agent_id: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct CreateRoomRpcRequest {
    name: String,
    description: Option<String>,
    project_slug: Option<String>,
    relay_urls: Option<Vec<String>>,
    git_collab: Option<GitCollabMetadata>,
    owner_display_name: Option<String>,
}

fn parse_req<T: for<'de> Deserialize<'de>>(params: &Value) -> Result<T, String> {
    let inner = unwrap_request(params);
    serde_json::from_value(inner.clone()).map_err(|err| format!("Invalid request: {err}"))
}

fn to_val(v: impl Serialize) -> Result<Value, String> {
    serde_json::to_value(v).map_err(|err| format!("Serialization failed: {err}"))
}

const ALL_COLLAB_COMMANDS: &[&str] = &[
    "collab_list_rooms",
    "collab_get_room",
    "collab_create_room",
    "collab_create_invite",
    "collab_join_room",
    "collab_leave_room",
    "collab_delete_room",
    "collab_rename_room",
    "collab_send_message",
    "collab_mount_agent",
    "collab_unmount_agent",
    "collab_update_agent_tier",
    "collab_cancel_mention",
    "collab_connect_room",
    "collab_remove_member",
    "collab_dot_bridge_status",
    "collab_dot_bridge_control",
    "collab_list_dot_endpoints",
    "collab_upsert_dot_endpoint",
    "collab_delete_dot_endpoint",
    "collab_reset_thread_hops",
    "collab_get_dot_prompt_templates",
];

/// Register fail-closed error handlers if `CollabBridge::new` failed at startup (P2-06).
pub fn register_unavailable_collab_commands(router: &mut DaemonRouter, reason: String) {
    for &cmd in ALL_COLLAB_COMMANDS {
        let err_msg = format!("Collab Room unavailable: {reason}");
        router.register(cmd, move |_params, _events| {
            let msg = err_msg.clone();
            async move { Err(msg) }
        });
    }
}

/// Register the 11 `collab_*` commands on a [`DaemonRouter`].
pub fn register_collab_commands(router: &mut DaemonRouter, bridge: Arc<CollabBridge>) {
    {
        let b = Arc::clone(&bridge);
        router.register("collab_list_rooms", move |_params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                to_val(b.list_rooms()?)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_get_room", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: GetRoomRequest = parse_req(&params)?;
                to_val(b.get_room(
                    &req.room_id,
                    req.thread_id.as_deref(),
                    req.limit.unwrap_or(200),
                )?)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_create_room", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: CreateRoomRpcRequest = parse_req(&params)?;
                let res = b
                    .create_room(CreateRoomInput {
                        name: req.name,
                        description: req.description.unwrap_or_default(),
                        project_slug: req.project_slug,
                        relay_urls: req.relay_urls.unwrap_or_default(),
                        git_collab: req.git_collab,
                        owner_display_name: req.owner_display_name.unwrap_or_default(),
                    })
                    .await?;
                to_val(res)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_create_invite", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: CreateInviteRequest = parse_req(&params)?;
                to_val(b.create_invite(
                    &req.room_id,
                    req.ttl_secs.unwrap_or(24 * 3600),
                    req.share_history.unwrap_or(true),
                    req.relay_urls,
                )?)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_join_room", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: JoinRoomRequest = parse_req(&params)?;
                to_val(b.join_room(&req.invite_uri, &req.display_name).await?)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_leave_room", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                let req: RoomIdRequest = parse_req(&params)?;
                to_val(b.leave_room(&req.room_id).await?)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_delete_room", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                let req: RoomIdRequest = parse_req(&params)?;
                b.delete_room(&req.room_id).await?;
                Ok(serde_json::json!({ "deleted": true, "roomId": req.room_id }))
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_rename_room", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: RenameRoomRequest = parse_req(&params)?;
                to_val(b.rename_room(&req.room_id, req.name, req.description).await?)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_unmount_agent", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: UnmountAgentRequest = parse_req(&params)?;
                to_val(b.unmount_agent(&req.room_id, &req.room_agent_id).await?)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_cancel_mention", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                let req: CancelMentionRequest = parse_req(&params)?;
                let cancelled = b
                    .cancel_mention(&req.room_id, req.room_agent_id.as_deref())
                    .await;
                Ok(serde_json::json!({ "cancelled": cancelled }))
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_send_message", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: SendMessageRequest = parse_req(&params)?;
                let item = b
                    .send_message(
                        &req.room_id,
                        PostMessageInput {
                            thread_id: req.thread_id,
                            body_markdown: req.body_markdown,
                            mentions: req.mentions,
                            reply_to_event_id: req.reply_to_event_id,
                            sender_role: SenderRole::Human,
                            sender_agent_id: None,
                            sender_display_name: req.sender_display_name,
                        },
                    )
                    .await?;
                to_val(item)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_mount_agent", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: MountAgentRequest = parse_req(&params)?;
                let my_id = b.device_id();
                let short: String = my_id.chars().take(8).collect();
                let tier = req.access_tier.unwrap_or(RoomAccessTier::ReadOnly);
                // Conservative default: offline tier defaults to L0 Observe unless explicitly set (P1-13).
                let offline_tier = req.offline_access_tier.unwrap_or(RoomAccessTier::Observe);
                let agent = MountedAgentInfo {
                    room_agent_id: format!("{short}:{}", req.assistant_id),
                    principal_id: my_id,
                    assistant_id: req.assistant_id,
                    display_name: req.display_name,
                    engine_type: req.engine_type.unwrap_or_else(|| "standard".to_string()),
                    role_tags: req.role_tags,
                    access_tier: tier,
                    offline_access_tier: offline_tier,
                    status: AgentStatus::Idle,
                    priority: 100,
                    allow_project_memory_read: req.allow_project_memory_read.unwrap_or(false),
                    role_preset: req.role_preset,
                    endpoint_slug: req.endpoint_slug,
                };
                let root=if let Some(id)=req.workspace_id {
                    let store=b.workspaces.read().unwrap_or_else(|e|e.into_inner()).clone().ok_or("workspace store unavailable")?;
                    let ws=store.find_workspace_any(&id).await.filter(|w|w.id==id && w.is_available && w.workspace_kind=="normal" && w.assistant_id.is_none() && !w.has_remote_identity()).ok_or("expected an authorized local workspace")?;
                    Some(PathBuf::from(ws.root_path))
                } else {None};
                to_val(b.runtime.mount_agent_in_workspace(&req.room_id,agent,root).await?)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_update_agent_tier", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: UpdateAgentTierRequest = parse_req(&params)?;
                to_val(
                    b.update_agent_tier(
                        &req.room_id,
                        &req.room_agent_id,
                        req.access_tier,
                        req.offline_access_tier,
                        req.allow_project_memory_read,
                    )
                    .await?,
                )
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_connect_room", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                let req: ConnectRoomRequest = parse_req(&params)?;
                to_val(b.connect_room(&req.room_id, req.relay_url).await?)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_remove_member", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: RemoveMemberRequest = parse_req(&params)?;
                to_val(b.remove_member(&req.room_id, &req.target_device_id).await?)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_dot_bridge_status", move |_params, _events| {
            let b = Arc::clone(&b);
            async move { to_val(b.dot_bridge_status().await?) }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_dot_bridge_control", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: DotBridgeControlInput = parse_req(&params)?;
                to_val(b.dot_bridge_control(req).await?)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_list_dot_endpoints", move |_params, _events| {
            let b = Arc::clone(&b);
            async move { to_val(b.list_dot_endpoints().await?) }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_upsert_dot_endpoint", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: UpsertDotEndpointInput = parse_req(&params)?;
                to_val(b.upsert_dot_endpoint(req).await?)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_delete_dot_endpoint", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: DeleteDotEndpointRequest = parse_req(&params)?;
                to_val(b.delete_dot_endpoint(&req.endpoint_slug)?)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_reset_thread_hops", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                b.touch_owner_activity();
                let req: ResetThreadHopsRequest = parse_req(&params)?;
                to_val(b.reset_thread_hops(&req.room_id, req.thread_key.as_deref())?)
            }
        });
    }
    {
        let b = Arc::clone(&bridge);
        router.register("collab_get_dot_prompt_templates", move |params, _events| {
            let b = Arc::clone(&b);
            async move {
                let req: DotPromptTemplateQuery = parse_req(&params).unwrap_or_default();
                to_val(b.get_dot_prompt_templates(&req))
            }
        });
    }
}
