//! Unified platform-agnostic Flint Collab Room runtime (`CollabRuntime`) shared by
//! both `flint-daemon-rpc` and `openbitfun-desktop` (Tauri) (P0-07).
//!
//! Guarantees:
//! - Real `/v2/room` WebSocket transport with Ed25519 challenge-response auth, `room_auth_tag`
//!   isolation, `relay_generation` restart detection, and `RotateRoomAuthTag` eviction on Rekey.
//! - Deferred envelope storage & automatic replay when missing epoch keys arrive (P1-07).
//! - Durable `pending_joins` and `pending_key_deliveries` retry + `KeyEnvelopeAck` + `KeySyncRequest` (P1-08).
//! - Unified durable `mention_jobs` dispatcher across real-time, spool, and paginated `SyncVector`
//!   catch-up, serialized per `(room_id, room_agent_id, thread_key)` with bounded concurrency (P1-09, P2-05).
//! - Paginated `SyncVectorRequest` / `SyncVectorBatch` capped well below 2 MiB (P1-10).
//! - Minimal blind-relay `PresencePayload` leaking zero assistant details (P1-12).
//! - Real owner-online lifecycle defaulting conservatively to `false` (L0 offline) until host
//!   signals active presence (P1-13).
//! - Clean `CancellationToken` + `abort()` shutdown and sanitized relay URL logging (P2-05, P2-06).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Instant;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use async_trait::async_trait;
use flint_collab_protocol::{
    key_envelope_digest, room_route_owner, sign_key_envelope_ack, sign_room_auth_rotation,
    sign_room_relay_auth, DirectSignalKind, IdentityKeyPair, MemberUpdateAction, MountedAgentInfo,
    PeerPresence, PresencePayload, RoomAccessTier, RoomId, RoomRelayErrorCode, RoomRelayFrame,
    SenderRole, SignedRoomEnvelope, CAPABILITY_CHAT_V1, CAPABILITY_GIT_REMOTE_V1,
    CAPABILITY_KEY_ACK_V1, CAPABILITY_PAGINATED_SYNC_V1, CAPABILITY_ROOM_MEMORY_V1,
    MAX_ROOM_FRAME_BYTES,
};
use futures_util::{SinkExt, StreamExt};
use log::{debug, info, warn};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{mpsc, Mutex, Semaphore};
use tokio::task::JoinHandle;
use tokio_tungstenite::{connect_async, tungstenite::Message as WsMsg};
use tokio_util::sync::CancellationToken;

use crate::dot_bridge::{DispatchingCollabInvoker, DotBridgeService};
use crate::engine::{
    CollabRoomManager, CreateInviteOutput, CreateRoomInput, PostMessageInput, RoomDetailView,
    RoomLifecycleStatus, RoomSummaryView,
};
use crate::error::CollabRoomError;
use crate::journal::TimelineItem;
use crate::policy::{
    wrap_untrusted_peer_message_ex, PolicyGuard,
};

/// Live host-to-UI events emitted onto the host event sink.
pub const COLLAB_ROOM_UPDATED_EVENT: &str = "collab://room-updated";
pub const COLLAB_MESSAGE_EVENT: &str = "collab://message";
pub const COLLAB_PRESENCE_EVENT: &str = "collab://presence";
pub const COLLAB_CONNECTION_EVENT: &str = "collab://connection";
pub const COLLAB_AGENT_STATUS_EVENT: &str = "collab://agent-status";

/// Default owner-online interactive lease duration (5 minutes, refreshed on activity & during active inference).
const DEFAULT_OWNER_ONLINE_TTL: Duration = Duration::from_secs(300);
/// Maximum prior chat messages injected as recent context for a local mounted agent turn.
const RECENT_ROOM_CONTEXT_LIMIT: usize = 16;
const RECENT_ROOM_CONTEXT_MAX_CHARS: usize = 6_000;

/// Maximum serialized byte budget per paginated `SyncVectorBatch` (512 KiB, well under 2 MiB WS limit).
pub const DEFAULT_SYNC_BATCH_MAX_BYTES: usize = 512 * 1024;
/// Maximum concurrent `@mention` executions across all rooms on one host (P2-05).
const MAX_CONCURRENT_MENTIONS: usize = 4;

/// Per-room live connection & presence status snapshot.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomConnectionSnapshot {
    pub room_id: String,
    pub connected: bool,
    pub relay_url: Option<String>,
    pub online_peers: Vec<PeerPresence>,
    pub last_error: Option<String>,
}

/// Enriched room detail returned by `collab_get_room` (engine projection + live relay state).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollabRoomDetailResponse {
    #[serde(flatten)]
    pub detail: RoomDetailView,
    pub connection: RoomConnectionSnapshot,
}

/// Host-constructed invocation context passed to [`CollabAgentInvoker`] when a locally mounted
/// agent is explicitly `@mention`ed or targeted by a Phase 2 `handoff.dispatch`.
#[derive(Debug, Clone)]
pub struct CollabAgentInvocation {
    pub room_id: String,
    pub event_id: String,
    pub thread_key: String,
    pub local_session_id: String,
    pub reused_session: bool,
    pub room_agent_id: String,
    pub assistant_id: String,
    pub engine_type: String,
    pub role_preset: Option<String>,
    pub endpoint_slug: Option<String>,
    /// Phase 2: opaque ACP client id for `acp` engine agents.
    pub acp_client_id: Option<String>,
    /// Phase 2: mounted agent's advertised capabilities (e.g. `"gpu05-gate"`, `"electron-build"`).
    pub online_agent_capabilities: Vec<String>,
    /// Phase 2: same-owner self-use trust mode (skips external untrusted peer wrapping).
    pub self_owned_trusted: bool,
    /// Phase 2: room playbook (repo guide paths + shared rules markdown) for prompt assembly.
    pub playbook: Option<flint_collab_protocol::RoomPlaybook>,
    /// Phase 2: set only when this turn was triggered by a `handoff.dispatch` job.
    pub handoff: Option<flint_collab_protocol::HandoffDispatchPayload>,
    pub sender_device_id: String,
    pub sender_display_name: String,
    pub sender_role: SenderRole,
    pub effective_tier: RoomAccessTier,
    pub allowed_tools: Vec<String>,
    pub allow_project_memory_read: bool,
    pub room_memory_dir: PathBuf,
    pub workspace_root: PathBuf,
    pub wrapped_peer_message: String,
    pub raw_peer_message: String,
}

/// Pluggable local assistant runner for `@mention` dispatch.
/// Must return `Ok(Some(final_answer))` ONLY when a real model reply was produced,
/// `Ok(None)` if no reply should be posted, or `Err(internal_reason)` (logged internally,
/// NEVER broadcast to peers).
#[async_trait]
pub trait CollabAgentInvoker: Send + Sync {
    async fn invoke(&self, invocation: CollabAgentInvocation) -> Result<Option<String>, String>;
}

/// Pluggable host event sink (implemented by `DaemonEventBus` or Tauri `AppHandle`).
pub trait CollabEventSink: Send + Sync {
    fn emit(&self, event: &str, payload: Value);
}

struct NoopEventSink;
impl CollabEventSink for NoopEventSink {
    fn emit(&self, _event: &str, _payload: Value) {}
}

/// Fail-closed default invoker when no Kernel invoker is attached (never fabricates fake answers!).
struct UnavailableKernelInvoker;

#[async_trait]
impl CollabAgentInvoker for UnavailableKernelInvoker {
    async fn invoke(&self, _invocation: CollabAgentInvocation) -> Result<Option<String>, String> {
        Err("no CollabAgentInvoker is attached to CollabRuntime; refusing execution".to_string())
    }
}

struct ActiveRoomConn {
    _relay_url: String,
    conn_gen: u64,
    tx: mpsc::Sender<RoomRelayFrame>,
    cancel: CancellationToken,
    task: JoinHandle<()>,
}

/// Unified multi-room Collab Runtime owning `CollabRoomManager`, live `/v2/room` WebSocket
/// connections, outbox/retry state machines, and bounded `@mention` dispatch.
pub struct CollabRuntime {
    manager: Arc<CollabRoomManager>,
    host_kind: String,
    dot_bridge: Arc<DotBridgeService>,
    event_sink: RwLock<Arc<dyn CollabEventSink>>,
    invoker: RwLock<Arc<dyn CollabAgentInvoker>>,
    connections: Mutex<HashMap<String, ActiveRoomConn>>,
    conn_gen_seq: std::sync::atomic::AtomicU64,
    presence_state: RwLock<HashMap<String, RoomConnectionSnapshot>>,
    owner_online_until: RwLock<Option<Instant>>,
    mention_semaphore: Arc<Semaphore>,
    mention_lanes: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    mention_cancels: Mutex<HashMap<String, Vec<(u64, String, CancellationToken)>>>,
    mention_cancel_seq: std::sync::atomic::AtomicU64,
}

impl CollabRuntime {
    /// Open a `CollabRuntime` rooted at `<user_data_dir>/collab`.
    pub fn open(user_data_dir: impl AsRef<Path>, host_kind: impl Into<String>) -> Result<Self, String> {
        let collab_root = user_data_dir.as_ref().join("collab");
        let manager = CollabRoomManager::open(collab_root).map_err(|e| e.to_string())?;
        Ok(Self::from_manager(Arc::new(manager), host_kind))
    }

    /// Open a `CollabRuntime` with an explicit deterministic identity (for tests).
    pub fn open_with_identity(
        user_data_dir: impl AsRef<Path>,
        identity: IdentityKeyPair,
        host_kind: impl Into<String>,
    ) -> Result<Self, String> {
        let collab_root = user_data_dir.as_ref().join("collab");
        let manager =
            CollabRoomManager::open_with_identity(collab_root, identity).map_err(|e| e.to_string())?;
        Ok(Self::from_manager(Arc::new(manager), host_kind))
    }

    pub fn from_manager(manager: Arc<CollabRoomManager>, host_kind: impl Into<String>) -> Self {
        let dot_bridge = Arc::new(DotBridgeService::new(Arc::clone(&manager)));
        let default_invoker: Arc<dyn CollabAgentInvoker> = Arc::new(DispatchingCollabInvoker::new(
            Arc::new(UnavailableKernelInvoker),
            Arc::clone(&dot_bridge),
        ));
        Self {
            manager,
            host_kind: host_kind.into(),
            dot_bridge,
            event_sink: RwLock::new(Arc::new(NoopEventSink)),
            invoker: RwLock::new(default_invoker),
            connections: Mutex::new(HashMap::new()),
            conn_gen_seq: std::sync::atomic::AtomicU64::new(1),
            presence_state: RwLock::new(HashMap::new()),
            // Conservative default: Offline (None) until host explicitly establishes a live owner lease (P0-R09).
            owner_online_until: RwLock::new(None),
            mention_semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT_MENTIONS)),
            mention_lanes: Mutex::new(HashMap::new()),
            mention_cancels: Mutex::new(HashMap::new()),
            mention_cancel_seq: std::sync::atomic::AtomicU64::new(1),
        }
    }

    pub fn manager(&self) -> &Arc<CollabRoomManager> {
        &self.manager
    }

    /// Access the built-in Dot Webhook Bridge service and ensure runtime back-reference is attached.
    pub fn dot_bridge(self: &Arc<Self>) -> Arc<DotBridgeService> {
        self.dot_bridge.attach_runtime(self);
        Arc::clone(&self.dot_bridge)
    }

    pub fn device_id(&self) -> String {
        self.manager.device_id()
    }

    pub fn set_event_sink(&self, sink: Arc<dyn CollabEventSink>) {
        *self.event_sink.write().unwrap_or_else(|e| e.into_inner()) = sink;
    }

    /// Attach the host's local Kernel invoker wrapped inside [`DispatchingCollabInvoker`] so
    /// local assistants run on the Kernel while `dot_webhook` assistants route to the Dot bridge.
    pub fn set_invoker(&self, invoker: Arc<dyn CollabAgentInvoker>) {
        let dispatching: Arc<dyn CollabAgentInvoker> = Arc::new(DispatchingCollabInvoker::new(
            invoker,
            Arc::clone(&self.dot_bridge),
        ));
        *self.invoker.write().unwrap_or_else(|e| e.into_inner()) = dispatching;
    }

    pub fn set_owner_online(&self, online: bool) {
        *self.owner_online_until.write().unwrap_or_else(|e| e.into_inner()) =
            online.then(|| Instant::now() + DEFAULT_OWNER_ONLINE_TTL);
    }

    /// Grant a bounded owner-online lease expiring automatically after `ttl` (P0-R09).
    pub fn set_owner_online_for(&self, ttl: Duration) {
        *self.owner_online_until.write().unwrap_or_else(|e| e.into_inner()) =
            if ttl.is_zero() {
                None
            } else {
                Some(Instant::now() + ttl)
            };
    }

    /// Refresh the bounded owner-online lease upon explicit interactive owner actions (P0-R09).
    pub fn touch_owner_activity(&self) {
        self.set_owner_online_for(DEFAULT_OWNER_ONLINE_TTL);
    }

    pub fn is_owner_online(&self) -> bool {
        self.owner_online_until
            .read()
            .is_ok_and(|deadline| deadline.is_some_and(|until| Instant::now() < until))
    }

    async fn cancel_room_mentions(&self, room_id: &str) {
        let tokens = {
            let mut map = self.mention_cancels.lock().await;
            map.remove(room_id).unwrap_or_default()
        };
        for (_, _, tok) in tokens {
            tok.cancel();
        }
    }

    /// Cancel active in-flight mention turns for a room (optionally filtered to one `room_agent_id`).
    pub async fn cancel_room_mentions_for_agent(
        &self,
        room_id: &str,
        room_agent_id: Option<&str>,
    ) -> usize {
        let tokens: Vec<CancellationToken> = {
            let mut map = self.mention_cancels.lock().await;
            let Some(list) = map.get_mut(room_id) else {
                return 0;
            };
            let mut matched = Vec::new();
            list.retain(|(_, aid, tok)| {
                if room_agent_id.is_none_or(|target| target == aid) {
                    matched.push(tok.clone());
                    false
                } else {
                    true
                }
            });
            if list.is_empty() {
                map.remove(room_id);
            }
            matched
        };
        let count = tokens.len();
        for tok in tokens {
            tok.cancel();
        }
        count
    }

    async fn remove_mention_cancel(&self, room_id: &str, cancel_id: u64) {
        let mut map = self.mention_cancels.lock().await;
        if let Some(list) = map.get_mut(room_id) {
            list.retain(|(id, _, _)| *id != cancel_id);
            if list.is_empty() {
                map.remove(room_id);
            }
        }
    }

    /// Auto-connect all persisted `Active` AND `PendingJoin` rooms on startup (P1-08),
    /// replay any durable deferred envelopes (P1-R02), and resume unfinished `mention_jobs` (P1-R01).
    pub fn start_auto_connect(self: &Arc<Self>) {
        self.dot_bridge.attach_runtime(self);
        self.dot_bridge.maybe_auto_start();
        if let Ok(rooms) = self.manager.list_rooms() {
            let rt = Arc::clone(self);
            tokio::spawn(async move {
                for room in rooms {
                    if matches!(
                        room.status,
                        RoomLifecycleStatus::Active | RoomLifecycleStatus::PendingJoin
                    ) {
                        if let Some(relay_url) = room.relay_urls.first().cloned() {
                            let _ = rt.connect_room(&room.room_id, Some(relay_url)).await;
                        }
                        if room.status == RoomLifecycleStatus::Active {
                            let _ = rt
                                .manager
                                .replay_deferred_envelopes(&room.room_id, rt.is_owner_online());
                            rt.dispatch_pending_mention_jobs(&room.room_id).await;
                            rt.dispatch_pending_handoff_jobs(&room.room_id).await;
                        }
                    }
                }
            });
        }
    }

    pub async fn shutdown(&self) {
        let _ = self.dot_bridge.stop().await;
        let all_tokens: Vec<CancellationToken> = {
            let mut map = self.mention_cancels.lock().await;
            map.drain()
                .flat_map(|(_, v)| v.into_iter().map(|(_, _, tok)| tok))
                .collect()
        };
        for tok in all_tokens {
            tok.cancel();
        }
        let conns: Vec<ActiveRoomConn> = {
            let mut map = self.connections.lock().await;
            map.drain().map(|(_, conn)| conn).collect()
        };
        for conn in conns {
            conn.cancel.cancel();
            let mut task = conn.task;
            if tokio::time::timeout(Duration::from_secs(2), &mut task)
                .await
                .is_err()
            {
                task.abort();
            }
        }
    }

    fn emit_event(&self, event: &str, payload: Value) {
        let sink = self
            .event_sink
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        sink.emit(event, payload);
    }

    pub(crate) fn emit_host_event(&self, event: &str, payload: Value) {
        self.emit_event(event, payload);
    }

    pub(crate) async fn publish_agent_message_and_dispatch(
        self: &Arc<Self>,
        room_id: &str,
        item: &TimelineItem,
        envelope: &SignedRoomEnvelope,
        has_mentions: bool,
    ) {
        if self.publish_room_envelope(room_id, envelope).await {
            let _ = self
                .manager
                .delete_pending_broadcast(room_id, &envelope.event_id);
        }
        self.emit_event(
            COLLAB_MESSAGE_EVENT,
            serde_json::to_value(item).unwrap_or(Value::Null),
        );
        if has_mentions {
            self.dispatch_pending_mention_jobs(room_id).await;
        }
    }

    pub fn connection_snapshot(&self, room_id: &str) -> RoomConnectionSnapshot {
        self.presence_state
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(room_id)
            .cloned()
            .unwrap_or_else(|| RoomConnectionSnapshot {
                room_id: room_id.to_string(),
                connected: false,
                relay_url: None,
                online_peers: Vec::new(),
                last_error: None,
            })
    }

    fn update_connection_snapshot(
        &self,
        room_id: &str,
        mutate: impl FnOnce(&mut RoomConnectionSnapshot),
    ) {
        let snapshot = {
            let mut map = self.presence_state.write().unwrap_or_else(|e| e.into_inner());
            let entry = map
                .entry(room_id.to_string())
                .or_insert_with(|| RoomConnectionSnapshot {
                    room_id: room_id.to_string(),
                    ..Default::default()
                });
            mutate(entry);
            entry.clone()
        };
        self.emit_event(
            COLLAB_CONNECTION_EVENT,
            serde_json::to_value(&snapshot).unwrap_or(Value::Null),
        );
    }

    // -----------------------------------------------------------------------
    // High-level Room Operations (11 collab_* commands)
    // -----------------------------------------------------------------------

    pub fn list_rooms(&self) -> Result<Vec<RoomSummaryView>, String> {
        self.manager.list_rooms().map_err(|e| e.to_string())
    }

    pub fn get_room(
        &self,
        room_id: &str,
        thread_id: Option<&str>,
        limit: usize,
    ) -> Result<CollabRoomDetailResponse, String> {
        let detail = self
            .manager
            .get_room_detail(room_id, thread_id, limit)
            .map_err(|e| e.to_string())?;
        let connection = self.connection_snapshot(room_id);
        Ok(CollabRoomDetailResponse { detail, connection })
    }

    pub async fn create_room(
        self: &Arc<Self>,
        input: CreateRoomInput,
    ) -> Result<RoomSummaryView, String> {
        let summary = self.manager.create_room(input).map_err(|e| e.to_string())?;
        if let Some(relay_url) = summary.relay_urls.first().cloned() {
            let _ = self.connect_room(&summary.room_id, Some(relay_url)).await;
        }
        self.emit_event(
            COLLAB_ROOM_UPDATED_EVENT,
            json!({ "roomId": summary.room_id }),
        );
        Ok(summary)
    }

    pub fn create_invite(
        &self,
        room_id: &str,
        ttl_secs: u64,
        share_history: bool,
        relay_urls: Option<Vec<String>>,
    ) -> Result<CreateInviteOutput, String> {
        self.manager
            .create_invite(room_id, ttl_secs, share_history, relay_urls)
            .map_err(|e| e.to_string())
    }

    pub async fn join_room(
        self: &Arc<Self>,
        invite_uri: &str,
        display_name: &str,
    ) -> Result<RoomSummaryView, String> {
        let prepared = self
            .manager
            .prepare_join_from_invite(invite_uri, display_name)
            .map_err(|e| e.to_string())?;
        let room_id = prepared.summary.room_id.clone();

        if let Some(relay_url) = prepared.relay_urls.first().cloned() {
            self.connect_room(&room_id, Some(relay_url)).await?;
        }
        self.emit_event(COLLAB_ROOM_UPDATED_EVENT, json!({ "roomId": room_id }));
        Ok(prepared.summary)
    }

    pub async fn leave_room(&self, room_id: &str) -> Result<RoomSummaryView, String> {
        RoomId::parse(room_id).map_err(|e| e.to_string())?;
        self.cancel_room_mentions(room_id).await;
        let (summary, maybe_env) = self
            .manager
            .leave_room_with_broadcast(room_id)
            .map_err(|e| e.to_string())?;
        if let Some(env) = maybe_env {
            let _ = self.publish_room_envelope(room_id, &env).await;
        }
        self.disconnect_room(room_id).await;
        self.emit_event(COLLAB_ROOM_UPDATED_EVENT, json!({ "roomId": room_id }));
        Ok(summary)
    }

    pub async fn unmount_agent(
        &self,
        room_id: &str,
        room_agent_id: &str,
    ) -> Result<RoomSummaryView, String> {
        self.cancel_room_mentions_for_agent(room_id, Some(room_agent_id))
            .await;
        let (summary, envelope) = self
            .manager
            .unmount_agent(room_id, room_agent_id)
            .map_err(|e| e.to_string())?;
        if self.publish_room_envelope(room_id, &envelope).await {
            let _ = self
                .manager
                .delete_pending_broadcast(room_id, &envelope.event_id);
        }
        self.broadcast_local_presence(room_id).await;
        self.emit_event(COLLAB_ROOM_UPDATED_EVENT, json!({ "roomId": room_id }));
        Ok(summary)
    }

    pub async fn rename_room(
        &self,
        room_id: &str,
        name: String,
        description: Option<String>,
    ) -> Result<RoomSummaryView, String> {
        let (summary, envelope) = self
            .manager
            .rename_room(room_id, name, description)
            .map_err(|e| e.to_string())?;
        if self.publish_room_envelope(room_id, &envelope).await {
            let _ = self
                .manager
                .delete_pending_broadcast(room_id, &envelope.event_id);
        }
        self.emit_event(COLLAB_ROOM_UPDATED_EVENT, json!({ "roomId": room_id }));
        Ok(summary)
    }

    pub async fn delete_room(&self, room_id: &str) -> Result<(), String> {
        RoomId::parse(room_id).map_err(|e| e.to_string())?;
        self.cancel_room_mentions(room_id).await;
        self.disconnect_room(room_id).await;
        self.manager.delete_room(room_id).map_err(|e| e.to_string())?;
        {
            let mut ps = self.presence_state.write().unwrap_or_else(|e| e.into_inner());
            ps.remove(room_id);
        }
        self.emit_event(COLLAB_ROOM_UPDATED_EVENT, json!({ "roomId": room_id, "deleted": true }));
        Ok(())
    }

    pub async fn send_message(
        self: &Arc<Self>,
        room_id: &str,
        input: PostMessageInput,
    ) -> Result<TimelineItem, String> {
        let (item, envelope, triggered) = self
            .manager
            .post_chat_message_with_mentions(room_id, input, self.is_owner_online())
            .map_err(|e| e.to_string())?;
        if self.publish_room_envelope(room_id, &envelope).await {
            let _ = self.manager.delete_pending_broadcast(room_id, &envelope.event_id);
        }
        self.emit_event(
            COLLAB_MESSAGE_EVENT,
            serde_json::to_value(&item).unwrap_or(Value::Null),
        );
        if !triggered.is_empty() {
            self.dispatch_pending_mention_jobs(room_id).await;
        }
        Ok(item)
    }

    pub async fn mount_agent(
        &self,
        room_id: &str,
        agent: MountedAgentInfo,
    ) -> Result<RoomSummaryView, String> {
        self.mount_agent_in_workspace(room_id,agent,None).await
    }

    pub async fn mount_agent_in_workspace(&self,room_id:&str,agent:MountedAgentInfo,root:Option<PathBuf>) -> Result<RoomSummaryView,String> {
        let (summary, envelope) = self
            .manager
            .mount_agent_in_workspace(room_id,agent,root)
            .map_err(|e| e.to_string())?;
        self.publish_room_envelope(room_id, &envelope).await;
        self.broadcast_local_presence(room_id).await;
        self.emit_event(COLLAB_ROOM_UPDATED_EVENT, json!({ "roomId": room_id }));
        Ok(summary)
    }

    pub async fn update_agent_tier(
        &self,
        room_id: &str,
        room_agent_id: &str,
        access_tier: RoomAccessTier,
        offline_access_tier: Option<RoomAccessTier>,
        allow_project_memory_read: Option<bool>,
    ) -> Result<RoomSummaryView, String> {
        let (summary, envelope) = self
            .manager
            .update_agent_tier(
                room_id,
                room_agent_id,
                access_tier,
                offline_access_tier,
                allow_project_memory_read,
            )
            .map_err(|e| e.to_string())?;
        self.publish_room_envelope(room_id, &envelope).await;
        self.broadcast_local_presence(room_id).await;
        self.emit_event(COLLAB_ROOM_UPDATED_EVENT, json!({ "roomId": room_id }));
        Ok(summary)
    }

    // -----------------------------------------------------------------------
    // Phase 2: item board / artifacts / handoffs / Autopilot (Lane 2/3 surface)
    // -----------------------------------------------------------------------

    /// Phase 2: update the room playbook and broadcast `room.meta`.
    pub async fn update_playbook(
        &self,
        room_id: &str,
        playbook: Option<flint_collab_protocol::RoomPlaybook>,
    ) -> Result<RoomSummaryView, String> {
        let (summary, envelope) = self
            .manager
            .update_playbook(room_id, playbook)
            .map_err(|e| e.to_string())?;
        if self.publish_room_envelope(room_id, &envelope).await {
            let _ = self.manager.delete_pending_broadcast(room_id, &envelope.event_id);
        }
        self.emit_event(COLLAB_ROOM_UPDATED_EVENT, json!({ "roomId": room_id }));
        Ok(summary)
    }

    /// Phase 2: post an `item.op` board event and project it atomically.
    pub async fn post_item_op(
        self: &Arc<Self>,
        room_id: &str,
        op: flint_collab_protocol::ItemOpPayload,
    ) -> Result<TimelineItem, String> {
        let (item, envelope) = self
            .manager
            .post_item_op(room_id, op)
            .map_err(|e| e.to_string())?;
        if self.publish_room_envelope(room_id, &envelope).await {
            let _ = self.manager.delete_pending_broadcast(room_id, &envelope.event_id);
        }
        self.emit_event(
            COLLAB_MESSAGE_EVENT,
            serde_json::to_value(&item).unwrap_or(Value::Null),
        );
        self.emit_event(COLLAB_ROOM_UPDATED_EVENT, json!({ "roomId": room_id }));
        Ok(item)
    }

    /// Phase 2: post an `artifact.ref` event and project it atomically.
    pub async fn post_artifact_ref(
        self: &Arc<Self>,
        room_id: &str,
        art: flint_collab_protocol::ArtifactRefPayload,
    ) -> Result<TimelineItem, String> {
        let (item, envelope) = self
            .manager
            .post_artifact_ref(room_id, art)
            .map_err(|e| e.to_string())?;
        if self.publish_room_envelope(room_id, &envelope).await {
            let _ = self.manager.delete_pending_broadcast(room_id, &envelope.event_id);
        }
        self.emit_event(
            COLLAB_MESSAGE_EVENT,
            serde_json::to_value(&item).unwrap_or(Value::Null),
        );
        self.emit_event(COLLAB_ROOM_UPDATED_EVENT, json!({ "roomId": room_id }));
        Ok(item)
    }

    /// Phase 2: dispatch a handoff to `target_agent_id`; when the target is a locally mounted
    /// agent whose tier allows triggers, drives the durable handoff execution dispatcher.
    pub async fn dispatch_handoff(
        self: &Arc<Self>,
        room_id: &str,
        handoff: flint_collab_protocol::HandoffDispatchPayload,
    ) -> Result<TimelineItem, String> {
        let (item, envelope) = self
            .manager
            .dispatch_handoff(room_id, handoff)
            .map_err(|e| e.to_string())?;
        if self.publish_room_envelope(room_id, &envelope).await {
            let _ = self.manager.delete_pending_broadcast(room_id, &envelope.event_id);
        }
        self.emit_event(
            COLLAB_MESSAGE_EVENT,
            serde_json::to_value(&item).unwrap_or(Value::Null),
        );
        self.emit_event(COLLAB_ROOM_UPDATED_EVENT, json!({ "roomId": room_id }));
        self.dispatch_pending_handoff_jobs(room_id).await;
        Ok(item)
    }

    /// Phase 2: acknowledge a handoff (claimed/completed/rejected/yielded).
    pub async fn ack_handoff(
        self: &Arc<Self>,
        room_id: &str,
        ack: flint_collab_protocol::HandoffAckPayload,
    ) -> Result<TimelineItem, String> {
        let (item, envelope) = self
            .manager
            .ack_handoff(room_id, ack)
            .map_err(|e| e.to_string())?;
        if self.publish_room_envelope(room_id, &envelope).await {
            let _ = self.manager.delete_pending_broadcast(room_id, &envelope.event_id);
        }
        self.emit_event(
            COLLAB_MESSAGE_EVENT,
            serde_json::to_value(&item).unwrap_or(Value::Null),
        );
        self.emit_event(COLLAB_ROOM_UPDATED_EVENT, json!({ "roomId": room_id }));
        Ok(item)
    }

    /// Phase 2: control the room Autopilot (Start/Pause/Resume/Stop).
    pub async fn control_autopilot(
        self: &Arc<Self>,
        room_id: &str,
        control: flint_collab_protocol::AutopilotControlPayload,
    ) -> Result<TimelineItem, String> {
        let (item, envelope) = self
            .manager
            .control_autopilot(room_id, control)
            .map_err(|e| e.to_string())?;
        if self.publish_room_envelope(room_id, &envelope).await {
            let _ = self.manager.delete_pending_broadcast(room_id, &envelope.event_id);
        }
        self.emit_event(
            COLLAB_MESSAGE_EVENT,
            serde_json::to_value(&item).unwrap_or(Value::Null),
        );
        self.emit_event(COLLAB_ROOM_UPDATED_EVENT, json!({ "roomId": room_id }));
        Ok(item)
    }

    /// Phase 2 extended mount (L2 SandboxWrite tiers + ACP/extended fields).
    pub async fn mount_agent_extended(
        &self,
        room_id: &str,
        agent: MountedAgentInfo,
    ) -> Result<RoomSummaryView, String> {
        let (summary, envelope) = self
            .manager
            .mount_agent_extended(room_id, agent)
            .map_err(|e| e.to_string())?;
        self.publish_room_envelope(room_id, &envelope).await;
        self.broadcast_local_presence(room_id).await;
        self.emit_event(COLLAB_ROOM_UPDATED_EVENT, json!({ "roomId": room_id }));
        Ok(summary)
    }

    /// Phase 2: update extended config of a locally mounted agent.
    pub async fn update_agent_config(
        &self,
        room_id: &str,
        room_agent_id: &str,
        input: crate::engine::UpdateAgentConfigInput,
    ) -> Result<RoomSummaryView, String> {
        let (summary, envelope) = self
            .manager
            .update_agent_config(room_id, room_agent_id, input)
            .map_err(|e| e.to_string())?;
        self.publish_room_envelope(room_id, &envelope).await;
        self.broadcast_local_presence(room_id).await;
        self.emit_event(COLLAB_ROOM_UPDATED_EVENT, json!({ "roomId": room_id }));
        Ok(summary)
    }

    pub async fn remove_member(
        &self,
        room_id: &str,
        target_device_id: &str,
    ) -> Result<RoomSummaryView, String> {
        let rekey = self
            .manager
            .remove_member_and_rekey(room_id, target_device_id)
            .map_err(|e| e.to_string())?;
        // Cancel any in-flight mention turns for this room so revoked-sender jobs abort promptly (P0-R07).
        self.cancel_room_mentions(room_id).await;

        // 1. Deliver ECDH KeyEnvelopes (carrying new epoch key + rotated routing_key + snapshot)
        //    to online peers. Offline peers recover from durable `pending_key_deliveries`.
        for ke in &rekey.key_envelopes {
            let recipient = ke.recipient_device_id.clone();
            let payload =
                serde_json::to_value(DirectSignalKind::KeyEnvelope { envelope: ke.clone() })
                    .unwrap_or(Value::Null);
            let _ = self
                .send_direct_signal(room_id, Some(recipient), payload)
                .await;
        }

        // 2. Send owner-signed `RotateRoomAuthTag` (durable in `local_rotations` until Relay ACKs
        //    with `RoomAuthRotated`; no brittle fixed sleep!) (P0-R08, P1-R10).
        let revoked_ids = vec![target_device_id.to_string()];
        let admin_sig = sign_room_auth_rotation(
            self.manager.identity(),
            room_id,
            rekey.rotation_seq,
            &rekey.old_auth_tag,
            &rekey.new_auth_tag,
            &revoked_ids,
        );
        let _ = self
            .send_raw_frame(
                room_id,
                RoomRelayFrame::RotateRoomAuthTag {
                    room_id: room_id.to_string(),
                    current_auth_tag: rekey.old_auth_tag,
                    new_auth_tag: rekey.new_auth_tag,
                    rotation_seq: rekey.rotation_seq,
                    admin_sig: Some(admin_sig),
                    revoked_device_ids: revoked_ids,
                },
            )
            .await;

        // 3. Publish the new-epoch `member.update(Removed)` event.
        let _ = self
            .publish_room_envelope(room_id, &rekey.event_envelope)
            .await;

        let detail = self
            .manager
            .get_room_detail(room_id, None, 1)
            .map_err(|e| e.to_string())?;
        self.emit_event(COLLAB_ROOM_UPDATED_EVENT, json!({ "roomId": room_id }));
        Ok(detail.summary)
    }

    /// Connect (or reconnect) a room to its `/v2/room` Relay endpoint.
    pub async fn connect_room(
        self: &Arc<Self>,
        room_id: &str,
        relay_url_override: Option<String>,
    ) -> Result<RoomConnectionSnapshot, String> {
        RoomId::parse(room_id).map_err(|e| e.to_string())?;
        let detail = self
            .manager
            .get_room_detail(room_id, None, 1)
            .map_err(|e| e.to_string())?;
        // Refuse to connect a room the host has explicitly left (P0-R07).
        if detail.summary.status == RoomLifecycleStatus::Left {
            return Err("cannot connect to a room the host has left".to_string());
        }
        let explicit_override = relay_url_override.filter(|u| !u.trim().is_empty());
        let relay_url = explicit_override
            .clone()
            .or_else(|| detail.summary.relay_urls.first().cloned())
            .ok_or_else(|| "No relay URL configured for this room".to_string())?;
        if let Some(ref url) = explicit_override {
            let _ = self.manager.persist_relay_url(room_id, url);
        }

        // Atomically replace any existing connection under `connections` lock with monotonic generation (R16).
        let (conn_gen, old_conn) = {
            let mut conns = self.connections.lock().await;
            let prev = conns.remove(room_id);
            let conn_gen = self
                .conn_gen_seq
                .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
            let (tx, rx) = mpsc::channel::<RoomRelayFrame>(256);
            let cancel = CancellationToken::new();
            let rt = Arc::clone(self);
            let room_id_owned = room_id.to_string();
            let relay_url_owned = relay_url.clone();
            let child_cancel = cancel.clone();

            let task = tokio::spawn(async move {
                run_room_relay_loop(rt, room_id_owned, relay_url_owned, conn_gen, rx, child_cancel)
                    .await;
            });
            conns.insert(
                room_id.to_string(),
                ActiveRoomConn {
                    _relay_url: relay_url.clone(),
                    conn_gen,
                    tx,
                    cancel,
                    task,
                },
            );
            (conn_gen, prev)
        };
        if let Some(prev) = old_conn {
            prev.cancel.cancel();
            let mut task = prev.task;
            if tokio::time::timeout(Duration::from_secs(2), &mut task)
                .await
                .is_err()
            {
                task.abort();
            }
        }
        let _ = conn_gen;

        self.update_connection_snapshot(room_id, |snap| {
            snap.relay_url = Some(relay_url);
            snap.last_error = None;
        });
        Ok(self.connection_snapshot(room_id))
    }

    /// Explicitly disconnect a room from its Relay WebSocket with bounded abort on timeout (P2-05).
    pub async fn disconnect_room(&self, room_id: &str) {
        let existing = {
            let mut conns = self.connections.lock().await;
            conns.remove(room_id)
        };
        if let Some(conn) = existing {
            conn.cancel.cancel();
            let mut task = conn.task;
            if tokio::time::timeout(Duration::from_secs(2), &mut task)
                .await
                .is_err()
            {
                task.abort();
            }
        }
        self.update_connection_snapshot(room_id, |snap| {
            snap.connected = false;
            snap.online_peers.clear();
        });
    }

    async fn is_current_conn(&self, room_id: &str, conn_gen: u64) -> bool {
        let conns = self.connections.lock().await;
        conns
            .get(room_id)
            .is_some_and(|c| c.conn_gen == conn_gen)
    }

    async fn send_raw_frame(&self, room_id: &str, frame: RoomRelayFrame) -> bool {
        let tx = {
            let conns = self.connections.lock().await;
            conns.get(room_id).map(|c| c.tx.clone())
        };
        if let Some(tx) = tx {
            tx.send(frame).await.is_ok()
        } else {
            false
        }
    }

    async fn publish_room_envelope(&self, room_id: &str, envelope: &SignedRoomEnvelope) -> bool {
        if let Ok(env_val) = serde_json::to_value(envelope) {
            self.send_raw_frame(
                room_id,
                RoomRelayFrame::RoomEvent {
                    room_id: room_id.to_string(),
                    spool_seq: None,
                    envelope: env_val,
                },
            )
            .await
        } else {
            false
        }
    }

    async fn send_direct_signal(
        &self,
        room_id: &str,
        target_device_id: Option<String>,
        payload: Value,
    ) -> bool {
        self.send_raw_frame(
            room_id,
            RoomRelayFrame::DirectSignal {
                room_id: room_id.to_string(),
                target_device_id,
                from_device_id: None,
                payload,
            },
        )
        .await
    }

    /// Minimal Presence payload sent to the blind Relay (P1-12):
    /// NEVER transmits assistant IDs, tiers, or display names to the Relay!
    fn build_local_presence(&self, room_id: &str) -> PresencePayload {
        let mounted_agent_count = self
            .manager
            .list_local_agent_grants(room_id)
            .map(|v| v.len())
            .unwrap_or(0);
        PresencePayload {
            host_kind: self.host_kind.clone(),
            capabilities: vec![
                CAPABILITY_CHAT_V1.to_string(),
                CAPABILITY_ROOM_MEMORY_V1.to_string(),
                CAPABILITY_GIT_REMOTE_V1.to_string(),
                CAPABILITY_PAGINATED_SYNC_V1.to_string(),
                CAPABILITY_KEY_ACK_V1.to_string(),
            ],
            display_name: String::new(),
            mounted_agents: Vec::new(),
            mounted_agent_count,
        }
    }

    async fn broadcast_local_presence(&self, room_id: &str) {
        self.send_raw_frame(
            room_id,
            RoomRelayFrame::Presence {
                room_id: room_id.to_string(),
                device_id: self.manager.device_id(),
                online: true,
                payload: Some(self.build_local_presence(room_id)),
            },
        )
        .await;
    }

    /// Unified durable `@mention` dispatcher invoked across real-time, local human messages,
    /// spool, paginated SyncVector, deferred replay, and startup recovery (P0-R07, P1-R01, P1-R06).
    /// Claims jobs atomically via SQLite `BEGIN IMMEDIATE` + `RETURNING` with crash-recovery leases.
    async fn dispatch_pending_mention_jobs(self: &Arc<Self>, room_id: &str) {
        self.dot_bridge.attach_runtime(self);
        while let Ok(Some(lease)) = self.manager.claim_mention(room_id) {
            let rt = Arc::clone(self);
            tokio::spawn(async move {
                rt.execute_mention_job(lease).await;
            });
        }
    }

    async fn mention_lane_lock(&self, lane_key: &str) -> Arc<Mutex<()>> {
        let mut lanes = self.mention_lanes.lock().await;
        Arc::clone(
            lanes
                .entry(lane_key.to_string())
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        )
    }

    async fn execute_mention_job(self: Arc<Self>, lease: crate::jobs::Lease) {
        let trigger = lease.trigger.clone();
        let _permit = match self.mention_semaphore.clone().acquire_owned().await {
            Ok(p) => p,
            Err(_) => {
                let _ = self.manager.end_lease(&lease, "failed");
                return;
            }
        };
        let thread_key = trigger
            .thread_id
            .clone()
            .unwrap_or_else(|| "main".to_string());
        let lane_key = format!("{}:{}:{}", trigger.room_id, trigger.agent.room_agent_id, thread_key);
        let lane = self.mention_lane_lock(&lane_key).await;
        let _lane_guard = lane.lock().await;

        // Register turn cancellation token so `leave_room` / `remove_member` / `shutdown` aborts promptly (P0-R07),
        // and always remove it once this turn finishes to prevent unbounded token accumulation (P2).
        let cancel_id = self
            .mention_cancel_seq
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let turn_cancel = CancellationToken::new();
        {
            let mut cancels = self.mention_cancels.lock().await;
            cancels
                .entry(trigger.room_id.clone())
                .or_default()
                .push((cancel_id, trigger.agent.room_agent_id.clone(), turn_cancel.clone()));
        }

        self.execute_mention_job_inner(lease, thread_key, turn_cancel).await;
        self.remove_mention_cancel(&trigger.room_id, cancel_id)
            .await;
    }

    async fn execute_mention_job_inner(
        self: &Arc<Self>,
        lease: crate::jobs::Lease,
        thread_key: String,
        turn_cancel: CancellationToken,
    ) {
        let trigger = lease.trigger.clone();

        // Full post-queue re-authorization: room Active, current epoch matches, grant_version matches,
        // sender still active, local member active, local grant allows ReadOnly under current owner_online,
        // lease unexpired, and bound project root unchanged (P0-R07).
        let workspace_root = match self
            .manager
            .check_lease(&lease, self.is_owner_online(), true)
        {
            Ok(path) => path,
            Err(_) => {
                let _ = self.manager.end_lease(&lease, "revoked");
                return;
            }
        };

        let Some(grant) = self
            .manager
            .list_local_agent_grants(&trigger.room_id)
            .ok()
            .and_then(|v| {
                v.into_iter()
                    .find(|a| a.room_agent_id == trigger.agent.room_agent_id)
            })
        else {
            let _ = self.manager.end_lease(&lease, "revoked");
            return;
        };
        let effective_tier = PolicyGuard::effective_tier(
            grant.access_tier,
            grant.offline_access_tier,
            self.is_owner_online(),
        );
        if !effective_tier.allows_agent_trigger() {
            let _ = self.manager.end_lease(&lease, "denied");
            return;
        }

        // Atomic get-or-create local session mapping (P2-05).
        let candidate_sid = format!(
            "collab_{}_{}",
            trigger.room_id.chars().take(10).collect::<String>(),
            uuid::Uuid::new_v4().simple()
        );
        let (local_session_id, reused_session) = match self.manager.get_or_create_agent_session(
            &trigger.room_id,
            &grant.room_agent_id,
            &thread_key,
            &candidate_sid,
        ) {
            Ok(pair) => pair,
            Err(err) => {
                warn!("collab_runtime: failed to allocate session mapping: {err}");
                let _ = self.manager.end_lease(&lease, "failed");
                return;
            }
        };

        // Fail-closed room memory dir resolution (P0-01, P0-08).
        let room_memory_dir = match self.manager.room_memory_dir_checked(&trigger.room_id) {
            Ok(dir) => {
                if let Err(err) = std::fs::create_dir_all(&dir) {
                    warn!("collab_runtime: failed to initialize room memory dir: {err}");
                    let _ = self.manager.end_lease(&lease, "failed");
                    return;
                }
                dir
            }
            Err(err) => {
                warn!("collab_runtime: invalid room memory dir: {err}");
                let _ = self.manager.end_lease(&lease, "failed");
                return;
            }
        };

        let recent_context = self.build_recent_room_context(
            &trigger.room_id,
            &thread_key,
            &trigger.event_id,
        );
        let peer_body_with_context = if recent_context.is_empty() {
            trigger.body_markdown.clone()
        } else {
            format!(
                "[Recent room conversation in thread #{thread_key}]\n{recent_context}\n\n[Triggering message from {}]\n{}",
                trigger.sender_display_name, trigger.body_markdown
            )
        };
        let wrapped_peer_message = wrap_untrusted_peer_message_ex(
            &trigger.room_id,
            &trigger.sender_device_id,
            &trigger.sender_display_name,
            trigger.sender_role,
            &peer_body_with_context,
            PolicyGuard::classify_peer(grant.self_owned_trusted),
        );

        let allowed_tools = PolicyGuard::read_only_tool_allowlist();
        let invoker = self.invoker.read().unwrap_or_else(|e| e.into_inner()).clone();
        let invocation = CollabAgentInvocation {
            room_id: trigger.room_id.clone(),
            event_id: trigger.event_id.clone(),
            thread_key: thread_key.clone(),
            local_session_id: local_session_id.clone(),
            reused_session,
            room_agent_id: grant.room_agent_id.clone(),
            assistant_id: grant.assistant_id.clone(),
            engine_type: grant.engine_type.clone(),
            role_preset: grant.role_preset.clone(),
            endpoint_slug: grant.endpoint_slug.clone(),
            acp_client_id: grant.acp_client_id.clone(),
            online_agent_capabilities: grant.capabilities.clone(),
            self_owned_trusted: grant.self_owned_trusted,
            playbook: self.manager.load_room_playbook(&trigger.room_id).ok().flatten(),
            handoff: None,
            sender_device_id: trigger.sender_device_id.clone(),
            sender_display_name: trigger.sender_display_name.clone(),
            sender_role: trigger.sender_role,
            effective_tier,
            allowed_tools,
            allow_project_memory_read: grant.allow_project_memory_read,
            room_memory_dir: room_memory_dir.clone(),
            workspace_root: workspace_root.clone(),
            wrapped_peer_message,
            raw_peer_message: trigger.body_markdown.clone(),
        };

        self.emit_event(
            COLLAB_AGENT_STATUS_EVENT,
            json!({
                "roomId": trigger.room_id,
                "roomAgentId": grant.room_agent_id,
                "displayName": grant.display_name,
                "threadKey": thread_key,
                "eventId": trigger.event_id,
                "status": "thinking",
            }),
        );

        // Heartbeat the SQLite mention lease every 30s (and keep owner_online warm if already online)
        // so long-running LLM turns (>60-90s) never lose their lease or silently drop replies.
        let hb_rt = Arc::clone(self);
        let hb_claim = lease.claim.clone();
        let hb_trigger = lease.trigger.clone();
        let hb_task = tokio::spawn(async move {
            let hb_lease = crate::jobs::Lease {
                trigger: hb_trigger,
                claim: hb_claim,
            };
            let mut interval = tokio::time::interval(Duration::from_secs(30));
            interval.tick().await;
            loop {
                interval.tick().await;
                let still_online = hb_rt.is_owner_online();
                if still_online {
                    hb_rt.touch_owner_activity();
                }
                if hb_rt.manager.check_lease(&hb_lease, still_online, true).is_err() {
                    break;
                }
            }
        });

        let invoke_outcome = tokio::select! {
            _ = turn_cancel.cancelled() => {
                hb_task.abort();
                let _ = self.manager.end_lease(&lease, "revoked");
                self.emit_event(
                    COLLAB_AGENT_STATUS_EVENT,
                    json!({
                        "roomId": trigger.room_id,
                        "roomAgentId": grant.room_agent_id,
                        "displayName": grant.display_name,
                        "threadKey": thread_key,
                        "eventId": trigger.event_id,
                        "status": "cancelled",
                    }),
                );
                return;
            }
            res = invoker.invoke(invocation) => {
                hb_task.abort();
                res
            }
        };

        match invoke_outcome {
            Ok(Some(reply_text)) if !reply_text.trim().is_empty() => {
                let clean_reply = scrub_agent_reply(
                    &reply_text,
                    &local_session_id,
                    &room_memory_dir,
                    &workspace_root,
                    self.manager.collab_root(),
                );
                // Atomically re-verify authorization, append reply to SQLite, enqueue durable
                // broadcast, and transition mention_job -> `completed` in ONE tx (P0-R07, P1-R05).
                match self.manager.commit_mention_reply(
                    &lease,
                    clean_reply,
                    grant.display_name.clone(),
                    self.is_owner_online(),
                ) {
                    Ok((item, env)) => {
                        if self.publish_room_envelope(&trigger.room_id, &env).await {
                            let _ = self
                                .manager
                                .delete_pending_broadcast(&trigger.room_id, &env.event_id);
                        }
                        self.emit_event(
                            COLLAB_MESSAGE_EVENT,
                            serde_json::to_value(&item).unwrap_or(Value::Null),
                        );
                        self.emit_event(
                            COLLAB_AGENT_STATUS_EVENT,
                            json!({
                                "roomId": trigger.room_id,
                                "roomAgentId": grant.room_agent_id,
                                "displayName": grant.display_name,
                                "threadKey": thread_key,
                                "eventId": trigger.event_id,
                                "status": "idle",
                            }),
                        );
                    }
                    Err(CollabRoomError::PermissionDenied(reason)) => {
                        let _ = self.manager.end_lease(&lease, "revoked");
                        self.emit_event(
                            COLLAB_AGENT_STATUS_EVENT,
                            json!({
                                "roomId": trigger.room_id,
                                "roomAgentId": grant.room_agent_id,
                                "displayName": grant.display_name,
                                "threadKey": thread_key,
                                "eventId": trigger.event_id,
                                "status": "error",
                                "error": reason,
                            }),
                        );
                    }
                    Err(err) => {
                        warn!(
                            "collab_runtime: failed to commit mounted agent '{}' reply: {}",
                            grant.room_agent_id, err
                        );
                        let _ = self.manager.end_lease(&lease, "failed");
                        self.emit_event(
                            COLLAB_AGENT_STATUS_EVENT,
                            json!({
                                "roomId": trigger.room_id,
                                "roomAgentId": grant.room_agent_id,
                                "displayName": grant.display_name,
                                "threadKey": thread_key,
                                "eventId": trigger.event_id,
                                "status": "error",
                                "error": format!("Failed to commit reply: {err}"),
                            }),
                        );
                    }
                }
            }
            Ok(_) => {
                let _ = self.manager.end_lease(&lease, "completed");
                self.emit_event(
                    COLLAB_AGENT_STATUS_EVENT,
                    json!({
                        "roomId": trigger.room_id,
                        "roomAgentId": grant.room_agent_id,
                        "displayName": grant.display_name,
                        "threadKey": thread_key,
                        "eventId": trigger.event_id,
                        "status": "idle",
                    }),
                );
            }
            Err(err) => {
                // Log internally AND surface a scrubbed error locally to the mounting host UI (never broadcast to peers).
                warn!(
                    "collab_runtime: mounted agent '{}' invocation failed: {}",
                    grant.room_agent_id, err
                );
                let _ = self.manager.end_lease(&lease, "failed");
                let safe_err = scrub_agent_reply(
                    &err,
                    &local_session_id,
                    &room_memory_dir,
                    &workspace_root,
                    self.manager.collab_root(),
                );
                self.emit_event(
                    COLLAB_AGENT_STATUS_EVENT,
                    json!({
                        "roomId": trigger.room_id,
                        "roomAgentId": grant.room_agent_id,
                        "displayName": grant.display_name,
                        "threadKey": thread_key,
                        "eventId": trigger.event_id,
                        "status": "error",
                        "error": safe_err,
                    }),
                );
            }
        }
    }

    /// Unified durable Phase 2 handoff dispatcher — same `BEGIN IMMEDIATE` + lease fencing as
    /// `@mention` jobs, serialized per `(room_id, room_agent_id, thread_key)`.
    async fn dispatch_pending_handoff_jobs(self: &Arc<Self>, room_id: &str) {
        while let Ok(Some(lease)) = self.manager.claim_handoff(room_id) {
            let rt = Arc::clone(self);
            tokio::spawn(async move {
                rt.execute_handoff_job(lease).await;
            });
        }
    }

    async fn execute_handoff_job(self: Arc<Self>, lease: crate::jobs::HandoffLease) {
        let trigger = lease.trigger.clone();
        let _permit = match self.mention_semaphore.clone().acquire_owned().await {
            Ok(p) => p,
            Err(_) => {
                let _ = self.manager.end_handoff_lease(&lease, "failed");
                return;
            }
        };
        let thread_key = trigger
            .thread_id
            .clone()
            .unwrap_or_else(|| "main".to_string());
        let lane_key = format!("{}:{}:{}", trigger.room_id, trigger.agent.room_agent_id, thread_key);
        let lane = self.mention_lane_lock(&lane_key).await;
        let _lane_guard = lane.lock().await;

        // Full post-queue re-authorization (same fencing as mention leases, Phase 2).
        let workspace_root = match self
            .manager
            .check_handoff_lease(&lease, self.is_owner_online(), true)
        {
            Ok(path) => path,
            Err(_) => {
                let _ = self.manager.end_handoff_lease(&lease, "revoked");
                return;
            }
        };
        if !trigger.effective_tier.allows_agent_trigger() {
            let _ = self.manager.end_handoff_lease(&lease, "denied");
            return;
        }

        let candidate_sid = format!(
            "collab_{}_{}",
            trigger.room_id.chars().take(10).collect::<String>(),
            uuid::Uuid::new_v4().simple()
        );
        let (local_session_id, reused_session) = match self.manager.get_or_create_agent_session(
            &trigger.room_id,
            &trigger.agent.room_agent_id,
            &thread_key,
            &candidate_sid,
        ) {
            Ok(pair) => pair,
            Err(err) => {
                warn!("collab_runtime: failed to allocate handoff session mapping: {err}");
                let _ = self.manager.end_handoff_lease(&lease, "failed");
                return;
            }
        };
        let room_memory_dir = match self.manager.room_memory_dir_checked(&trigger.room_id) {
            Ok(dir) => {
                if let Err(err) = std::fs::create_dir_all(&dir) {
                    warn!("collab_runtime: failed to initialize room memory dir: {err}");
                    let _ = self.manager.end_handoff_lease(&lease, "failed");
                    return;
                }
                dir
            }
            Err(err) => {
                warn!("collab_runtime: invalid room memory dir: {err}");
                let _ = self.manager.end_handoff_lease(&lease, "failed");
                return;
            }
        };

        let playbook = self
            .manager
            .load_room_playbook(&trigger.room_id)
            .ok()
            .flatten();
        let handoff = trigger.handoff.clone();
        let objective_message = format!(
            "[Autopilot handoff #{hop} from {from}]\nObjective: {objective}\nExpected action: {action}\nDone criteria:\n{criteria}",
            hop = handoff.hop_index,
            from = trigger.sender_display_name,
            objective = handoff.objective,
            action = if handoff.expected_action.trim().is_empty() {
                "(unspecified)".to_string()
            } else {
                handoff.expected_action.clone()
            },
            criteria = handoff
                .done_criteria
                .iter()
                .map(|c| format!("- {c}"))
                .collect::<Vec<_>>()
                .join("\n"),
        );
        let wrapped_peer_message = wrap_untrusted_peer_message_ex(
            &trigger.room_id,
            &trigger.sender_device_id,
            &trigger.sender_display_name,
            SenderRole::Agent,
            &objective_message,
            PolicyGuard::classify_peer(trigger.agent.self_owned_trusted),
        );

        let invocation = CollabAgentInvocation {
            room_id: trigger.room_id.clone(),
            event_id: trigger.event_id.clone(),
            thread_key: thread_key.clone(),
            local_session_id: local_session_id.clone(),
            reused_session,
            room_agent_id: trigger.agent.room_agent_id.clone(),
            assistant_id: trigger.agent.assistant_id.clone(),
            engine_type: trigger.agent.engine_type.clone(),
            role_preset: trigger.agent.role_preset.clone(),
            endpoint_slug: trigger.agent.endpoint_slug.clone(),
            acp_client_id: trigger.agent.acp_client_id.clone(),
            online_agent_capabilities: trigger.agent.capabilities.clone(),
            self_owned_trusted: trigger.agent.self_owned_trusted,
            playbook,
            handoff: Some(handoff),
            sender_device_id: trigger.sender_device_id.clone(),
            sender_display_name: trigger.sender_display_name.clone(),
            sender_role: SenderRole::Agent,
            effective_tier: trigger.effective_tier,
            allowed_tools: PolicyGuard::read_only_tool_allowlist(),
            allow_project_memory_read: trigger.agent.allow_project_memory_read,
            room_memory_dir: room_memory_dir.clone(),
            workspace_root: workspace_root.clone(),
            wrapped_peer_message,
            raw_peer_message: objective_message,
        };

        self.emit_event(
            COLLAB_AGENT_STATUS_EVENT,
            json!({
                "roomId": trigger.room_id,
                "roomAgentId": trigger.agent.room_agent_id,
                "displayName": trigger.agent.display_name,
                "threadKey": thread_key,
                "eventId": trigger.event_id,
                "handoffId": trigger.handoff.handoff_id,
                "status": "thinking",
            }),
        );

        // Heartbeat the handoff lease every 30s so long-running turns never lose their lease.
        let hb_rt = Arc::clone(&self);
        let hb_lease = crate::jobs::HandoffLease {
            trigger: lease.trigger.clone(),
            claim: lease.claim.clone(),
        };
        let hb_task = tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(30));
            interval.tick().await;
            loop {
                interval.tick().await;
                let still_online = hb_rt.is_owner_online();
                if still_online {
                    hb_rt.touch_owner_activity();
                }
                if hb_rt
                    .manager
                    .check_handoff_lease(&hb_lease, still_online, true)
                    .is_err()
                {
                    break;
                }
            }
        });

        let invoker = self.invoker.read().unwrap_or_else(|e| e.into_inner()).clone();
        let invoke_outcome = invoker.invoke(invocation).await;
        hb_task.abort();

        match invoke_outcome {
            Ok(Some(reply_text)) if !reply_text.trim().is_empty() => {
                let clean_reply = scrub_agent_reply(
                    &reply_text,
                    &local_session_id,
                    &room_memory_dir,
                    &workspace_root,
                    self.manager.collab_root(),
                );
                match self.manager.commit_handoff_reply(
                    &lease,
                    clean_reply,
                    trigger.agent.display_name.clone(),
                    self.is_owner_online(),
                ) {
                    Ok((item, env)) => {
                        if self.publish_room_envelope(&trigger.room_id, &env).await {
                            let _ = self
                                .manager
                                .delete_pending_broadcast(&trigger.room_id, &env.event_id);
                        }
                        self.emit_event(
                            COLLAB_MESSAGE_EVENT,
                            serde_json::to_value(&item).unwrap_or(Value::Null),
                        );
                    }
                    Err(err) => {
                        warn!(
                            "collab_runtime: failed to commit handoff reply for '{}': {}",
                            trigger.agent.room_agent_id, err
                        );
                        let _ = self.manager.end_handoff_lease(&lease, "failed");
                    }
                }
            }
            Ok(_) => {
                let _ = self.manager.end_handoff_lease(&lease, "completed");
            }
            Err(err) => {
                warn!(
                    "collab_runtime: handoff invocation failed for '{}': {}",
                    trigger.agent.room_agent_id, err
                );
                let _ = self.manager.end_handoff_lease(&lease, "failed");
            }
        }
        self.emit_event(
            COLLAB_AGENT_STATUS_EVENT,
            json!({
                "roomId": trigger.room_id,
                "roomAgentId": trigger.agent.room_agent_id,
                "displayName": trigger.agent.display_name,
                "threadKey": thread_key,
                "eventId": trigger.event_id,
                "handoffId": trigger.handoff.handoff_id,
                "status": "idle",
            }),
        );
    }

    fn build_recent_room_context(
        &self,
        room_id: &str,
        thread_key: &str,
        exclude_event_id: &str,
    ) -> String {
        let Ok(detail) = self
            .manager
            .get_room_detail(room_id, Some(thread_key), RECENT_ROOM_CONTEXT_LIMIT + 8)
        else {
            return String::new();
        };
        let member_names: HashMap<String, String> = detail
            .members
            .iter()
            .map(|m| (m.device_id.clone(), m.display_name.clone()))
            .collect();
        let mut lines = Vec::new();
        for item in &detail.timeline {
            if item.event_id == exclude_event_id {
                continue;
            }
            let Some(chat) = item.payload.as_chat_message() else {
                continue;
            };
            let body = chat.body_markdown.trim();
            if body.is_empty() {
                continue;
            }
            let speaker = chat
                .sender_display_name
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .or_else(|| member_names.get(&item.sender_device_id).map(String::as_str))
                .unwrap_or("Member");
            let snippet: String = body.chars().take(500).collect();
            lines.push(format!("- {speaker}: {snippet}"));
        }
        if lines.len() > RECENT_ROOM_CONTEXT_LIMIT {
            let drain = lines.len() - RECENT_ROOM_CONTEXT_LIMIT;
            lines.drain(0..drain);
        }
        let mut out = String::new();
        for line in lines {
            if out.len() + line.len() + 1 > RECENT_ROOM_CONTEXT_MAX_CHARS {
                break;
            }
            if !out.is_empty() {
                out.push('\n');
            }
            out.push_str(&line);
        }
        out
    }
}

/// Structured scrubbing preventing accidental echo of internal session IDs or host paths (P0-06, P1-R05).
fn scrub_agent_reply(
    raw: &str,
    local_session_id: &str,
    room_memory_dir: &Path,
    workspace_root: &Path,
    collab_root: &Path,
) -> String {
    let mut out = raw.replace(local_session_id, "[redacted]");
    for path in [room_memory_dir, workspace_root, collab_root] {
        if let Some(s) = path.to_str().filter(|s| s.len() >= 4) {
            out = out.replace(s, "[redacted-path]");
            let fwd = s.replace('\\', "/");
            if fwd != s {
                out = out.replace(&fwd, "[redacted-path]");
            }
        }
    }
    // Redact any synthetic `collab_<token>` session IDs that might appear in tool/model echoes.
    let mut scrubbed = String::with_capacity(out.len());
    let mut rest = out.as_str();
    while let Some(idx) = rest.find("collab_") {
        scrubbed.push_str(&rest[..idx]);
        let tail = &rest[idx..];
        let token_len = tail
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
            .count();
        if token_len >= 16 {
            scrubbed.push_str("[redacted]");
        } else {
            scrubbed.push_str(&tail[..token_len]);
        }
        rest = &tail[token_len..];
    }
    scrubbed.push_str(rest);
    scrubbed
}

// ============================================================================
// Outbound /v2/room WebSocket Connection Loop
// ============================================================================

async fn run_room_relay_loop(
    rt: Arc<CollabRuntime>,
    room_id: String,
    relay_url: String,
    conn_gen: u64,
    mut outbound_rx: mpsc::Receiver<RoomRelayFrame>,
    cancel: CancellationToken,
) {
    let mut backoff = Duration::from_millis(250);
    let safe_url_log = sanitize_relay_url_for_log(&relay_url);

    loop {
        if cancel.is_cancelled() {
            break;
        }
        let ws_url = build_v2_room_ws_url(&relay_url, &rt.device_id());
        let connect_res = tokio::select! {
            _ = cancel.cancelled() => break,
            res = connect_async(&ws_url) => res,
        };
        let (mut ws, _) = match connect_res {
            Ok(pair) => {
                backoff = Duration::from_millis(250);
                pair
            }
            Err(err) => {
                debug!("collab_runtime: relay connect failed for {room_id} ({safe_url_log}): {err}");
                rt.update_connection_snapshot(&room_id, |snap| {
                    snap.connected = false;
                    snap.last_error = Some("Relay connection failed; retrying".to_string());
                });
                tokio::select! {
                    _ = cancel.cancelled() => break,
                    _ = tokio::time::sleep(backoff) => {}
                }
                backoff = (backoff * 2).min(Duration::from_secs(10));
                continue;
            }
        };

        // 1. Authenticate via Ed25519 challenge-response & observe `relay_generation`.
        let auth_res: Result<String, String> = async {
            let challenge = match tokio::time::timeout(Duration::from_secs(10), ws.next()).await {
                Ok(Some(Ok(WsMsg::Text(txt)))) => {
                    match serde_json::from_str::<RoomRelayFrame>(txt.as_str()) {
                        Ok(RoomRelayFrame::Challenge { challenge }) => challenge,
                        _ => return Err("Expected /v2/room challenge frame".to_string()),
                    }
                }
                _ => return Err("Did not receive /v2/room challenge".to_string()),
            };
            let sig = sign_room_relay_auth(rt.manager.identity(), &challenge);
            let auth_txt = serde_json::to_string(&RoomRelayFrame::Auth {
                device_id: rt.device_id(),
                sig,
            })
            .map_err(|e| e.to_string())?;
            ws.send(WsMsg::Text(auth_txt.into()))
                .await
                .map_err(|e| e.to_string())?;

            match tokio::time::timeout(Duration::from_secs(10), ws.next()).await {
                Ok(Some(Ok(WsMsg::Text(txt)))) => {
                    match serde_json::from_str::<RoomRelayFrame>(txt.as_str()) {
                        Ok(RoomRelayFrame::Ready {
                            relay_generation, ..
                        }) => Ok(relay_generation),
                        Ok(RoomRelayFrame::Error { message, .. }) => Err(message),
                        _ => Err("Expected /v2/room ready frame".to_string()),
                    }
                }
                _ => Err("Did not receive /v2/room ready frame".to_string()),
            }
        }
        .await;

        let relay_generation = match auth_res {
            Ok(gen_id) => gen_id,
            Err(err) => {
                warn!("collab_runtime: relay auth failed for {room_id} ({safe_url_log}): {err}");
                rt.update_connection_snapshot(&room_id, |snap| {
                    snap.connected = false;
                    snap.last_error = Some(err);
                });
                tokio::select! {
                    _ = cancel.cancelled() => break,
                    _ = tokio::time::sleep(backoff) => {}
                }
                backoff = (backoff * 2).min(Duration::from_secs(10));
                continue;
            }
        };

        // Detect relay restart (P1-07): if generation changed, resets last_spool_seq to 0!
        if !relay_generation.is_empty() {
            let _ = rt.manager.observe_relay_generation(&room_id, &relay_generation);
        }

        // 2. If we have unconfirmed owner-signed Relay rotations (e.g. offline/dropped Rekey),
        //    send them BEFORE `Subscribe` so Relay advances from `old_tag -> new_tag` first (BL-P0-2).
        let mut send_failed = false;
        if let Ok(pending_rots) = rt.manager.list_unconfirmed_rotations(&room_id) {
            for rot in pending_rots {
                let admin_sig = sign_room_auth_rotation(
                    rt.manager.identity(),
                    &room_id,
                    rot.rotation_seq,
                    &rot.old_tag,
                    &rot.new_tag,
                    &rot.revoked_device_ids,
                );
                let rot_frame = RoomRelayFrame::RotateRoomAuthTag {
                    room_id: room_id.clone(),
                    current_auth_tag: rot.old_tag,
                    new_auth_tag: rot.new_tag,
                    rotation_seq: rot.rotation_seq,
                    admin_sig: Some(admin_sig),
                    revoked_device_ids: rot.revoked_device_ids,
                };
                if let Ok(rot_txt) = serde_json::to_string(&rot_frame) {
                    if ws.send(WsMsg::Text(rot_txt.into())).await.is_err() {
                        send_failed = true;
                        break;
                    }
                }
            }
        }
        if send_failed {
            continue;
        }

        // 3. Subscribe to room with current `room_auth_tag` and committed `since_spool_seq`.
        let auth_tag = match rt.manager.room_auth_tag(&room_id) {
            Ok(tag) => tag,
            Err(err) => {
                warn!("collab_runtime: cannot compute room_auth_tag for {room_id}: {err}");
                break;
            }
        };
        let last_spool_seq = rt.manager.last_spool_seq(&room_id).unwrap_or(0);
        let sub_frame = RoomRelayFrame::Subscribe {
            room_id: room_id.clone(),
            room_auth_tag: auth_tag,
            since_spool_seq: Some(last_spool_seq),
            presence: Some(rt.build_local_presence(&room_id)),
        };
        if let Ok(sub_txt) = serde_json::to_string(&sub_frame) {
            if ws.send(WsMsg::Text(sub_txt.into())).await.is_err() {
                continue;
            }
        }

        info!("collab_runtime: subscribed to room {room_id} via {safe_url_log}");

        // 4. Main bidirectional pump.
        let mut reconnect_action = InboundFrameAction::Continue;
        let mut reclaim_attempted = false;
        loop {
            tokio::select! {
                _ = cancel.cancelled() => {
                    let _ = ws.close(None).await;
                    return;
                }
                maybe_out = outbound_rx.recv() => {
                    match maybe_out {
                        Some(frame) => {
                            if let Ok(txt) = serde_json::to_string(&frame) {
                                if ws.send(WsMsg::Text(txt.into())).await.is_err() {
                                    break;
                                }
                            }
                        }
                        None => return,
                    }
                }
                maybe_in = ws.next() => {
                    match maybe_in {
                        Some(Ok(WsMsg::Text(txt))) => {
                            if let Ok(frame) = serde_json::from_str::<RoomRelayFrame>(txt.as_str()) {
                                match handle_inbound_relay_frame(
                                    &rt,
                                    &room_id,
                                    &relay_generation,
                                    frame,
                                    &mut ws,
                                    &mut reclaim_attempted,
                                )
                                .await
                                {
                                    InboundFrameAction::Continue => {}
                                    action @ (InboundFrameAction::ReconnectFast
                                    | InboundFrameAction::ReconnectBackoff) => {
                                        reconnect_action = action;
                                        let _ = ws.close(None).await;
                                        break;
                                    }
                                }
                            }
                        }
                        Some(Ok(WsMsg::Ping(p))) => {
                            if ws.send(WsMsg::Pong(p)).await.is_err() {
                                break;
                            }
                        }
                        Some(Ok(WsMsg::Pong(_))) => {}
                        Some(Ok(WsMsg::Close(_))) | Some(Err(_)) | None => break,
                        Some(Ok(WsMsg::Binary(_))) | Some(Ok(WsMsg::Frame(_))) => {}
                    }
                }
            }
        }

        if rt.is_current_conn(&room_id, conn_gen).await {
            rt.update_connection_snapshot(&room_id, |snap| {
                snap.connected = false;
            });
        }
        if matches!(reconnect_action, InboundFrameAction::ReconnectFast) {
            // Re-subscribe immediately using the newly rotated `room_auth_tag`!
            backoff = Duration::from_millis(50);
            continue;
        }
        tokio::select! {
            _ = cancel.cancelled() => break,
            _ = tokio::time::sleep(backoff) => {}
        }
        backoff = (backoff * 2).min(Duration::from_secs(10));
    }
}

async fn send_ws_frame(
    ws: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    frame: &RoomRelayFrame,
) {
    if let Ok(txt) = serde_json::to_string(frame) {
        let _ = ws.send(WsMsg::Text(txt.into())).await;
    }
}

async fn flush_pending_keys_for_peer(
    rt: &Arc<CollabRuntime>,
    room_id: &str,
    peer_device_id: &str,
    ws: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
) {
    if let Ok(deliveries) = rt
        .manager
        .list_pending_key_deliveries(room_id, Some(peer_device_id))
    {
        for delivery in deliveries {
            if let Ok(payload) = serde_json::to_value(DirectSignalKind::KeyEnvelope {
                envelope: delivery.envelope,
            }) {
                send_ws_frame(
                    ws,
                    &RoomRelayFrame::DirectSignal {
                        room_id: room_id.to_string(),
                        target_device_id: Some(peer_device_id.to_string()),
                        from_device_id: None,
                        payload,
                    },
                )
                .await;
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InboundFrameAction {
    Continue,
    ReconnectFast,
    ReconnectBackoff,
}

async fn handle_inbound_relay_frame(
    rt: &Arc<CollabRuntime>,
    room_id: &str,
    relay_generation: &str,
    frame: RoomRelayFrame,
    ws: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    reclaim_attempted: &mut bool,
) -> InboundFrameAction {
    match frame {
        RoomRelayFrame::Subscribed {
            online_peers,
            relay_generation: sub_gen,
            ..
        } => {
            if !sub_gen.is_empty() {
                let _ = rt.manager.observe_relay_generation(room_id, &sub_gen);
            }
            rt.update_connection_snapshot(room_id, |snap| {
                snap.connected = true;
                snap.online_peers = online_peers.clone();
                snap.last_error = None;
            });
            rt.emit_event(
                COLLAB_PRESENCE_EVENT,
                json!({ "roomId": room_id, "onlinePeers": online_peers }),
            );

            // Flush any durable pending KeyEnvelopes for peers currently online (P1-08).
            let my_id = rt.device_id();
            for peer in &online_peers {
                if peer.online && peer.device_id != my_id {
                    flush_pending_keys_for_peer(rt, room_id, &peer.device_id, ws).await;
                }
            }

            // Replay any unconfirmed Relay auth-tag rotations until `RoomAuthRotated` ACK (P0-R08, P1-R10).
            if let Ok(pending_rots) = rt.manager.list_unconfirmed_rotations(room_id) {
                for rot in pending_rots {
                    let admin_sig = sign_room_auth_rotation(
                        rt.manager.identity(),
                        room_id,
                        rot.rotation_seq,
                        &rot.old_tag,
                        &rot.new_tag,
                        &rot.revoked_device_ids,
                    );
                    send_ws_frame(
                        ws,
                        &RoomRelayFrame::RotateRoomAuthTag {
                            room_id: room_id.to_string(),
                            current_auth_tag: rot.old_tag,
                            new_auth_tag: rot.new_tag,
                            rotation_seq: rot.rotation_seq,
                            admin_sig: Some(admin_sig),
                            revoked_device_ids: rot.revoked_device_ids,
                        },
                    )
                    .await;
                    if let Ok(env_val) = serde_json::to_value(&rot.event_envelope) {
                        send_ws_frame(
                            ws,
                            &RoomRelayFrame::RoomEvent {
                                room_id: room_id.to_string(),
                                spool_seq: None,
                                envelope: env_val,
                            },
                        )
                        .await;
                    }
                }
            }

            // Flush any locally persisted messages that were created while offline (P1-R05).
            if let Ok(pending_msgs) = rt.manager.list_pending_broadcasts(room_id) {
                for (event_id, env) in pending_msgs {
                    if let Ok(env_val) = serde_json::to_value(&env) {
                        send_ws_frame(
                            ws,
                            &RoomRelayFrame::RoomEvent {
                                room_id: room_id.to_string(),
                                spool_seq: None,
                                envelope: env_val,
                            },
                        )
                        .await;
                        let _ = rt.manager.delete_pending_broadcast(room_id, &event_id);
                    }
                }
            }

            // Durable pending join check (survives restarts, P1-08).
            if let Ok(Some(pending)) = rt.manager.load_pending_join(room_id) {
                if let Ok(payload) = serde_json::to_value(DirectSignalKind::JoinRequest {
                    request: pending.join_request,
                }) {
                    send_ws_frame(
                        ws,
                        &RoomRelayFrame::DirectSignal {
                            room_id: room_id.to_string(),
                            target_device_id: Some(pending.inviter_device_id),
                            from_device_id: None,
                            payload,
                        },
                    )
                    .await;
                }
            } else {
                // Request any missed Rekey epochs (including missing middle epochs, P1-R03)
                // AND paginated SyncVector catch-up (P1-06, P1-10).
                if let Ok(cur_ep) = rt.manager.current_epoch(room_id) {
                    let have_epochs = rt.manager.list_owned_epochs(room_id).unwrap_or_default();
                    if let Ok(ks_payload) = serde_json::to_value(DirectSignalKind::KeySyncRequest {
                        current_epoch: cur_ep,
                        have_epochs,
                    }) {
                        send_ws_frame(
                            ws,
                            &RoomRelayFrame::DirectSignal {
                                room_id: room_id.to_string(),
                                target_device_id: None,
                                from_device_id: None,
                                payload: ks_payload,
                            },
                        )
                        .await;
                    }
                }
                if let Ok(vec) = rt.manager.build_sync_vector(room_id) {
                    if let Ok(payload) = serde_json::to_value(DirectSignalKind::SyncVectorRequest {
                        vector: vec,
                        max_bytes: Some(DEFAULT_SYNC_BATCH_MAX_BYTES),
                        cursor: None,
                    }) {
                        send_ws_frame(
                            ws,
                            &RoomRelayFrame::DirectSignal {
                                room_id: room_id.to_string(),
                                target_device_id: None,
                                from_device_id: None,
                                payload,
                            },
                        )
                        .await;
                    }
                }
            }
        }
        RoomRelayFrame::RoomAuthRotated {
            room_id: rot_room,
            new_auth_tag,
            rotation_seq,
        } => {
            if rot_room == room_id {
                let _ = rt
                    .manager
                    .confirm_rotation(room_id, &new_auth_tag, rotation_seq);
            }
        }
        RoomRelayFrame::Presence {
            device_id,
            online,
            payload,
            ..
        } => {
            rt.update_connection_snapshot(room_id, |snap| {
                snap.online_peers.retain(|p| p.device_id != device_id);
                if online {
                    snap.online_peers.push(PeerPresence {
                        device_id: device_id.clone(),
                        online: true,
                        payload: payload.clone(),
                    });
                }
            });
            let peers = rt.connection_snapshot(room_id).online_peers;
            rt.emit_event(
                COLLAB_PRESENCE_EVENT,
                json!({ "roomId": room_id, "onlinePeers": peers }),
            );

            if online {
                // Retry any un-ACKed KeyEnvelopes for this newly online peer (P1-08).
                flush_pending_keys_for_peer(rt, room_id, &device_id, ws).await;

                // Retry durable JoinRequest if our inviter just came online (P1-08).
                if let Ok(Some(pending)) = rt.manager.load_pending_join(room_id) {
                    if pending.inviter_device_id == device_id {
                        if let Ok(sig_payload) = serde_json::to_value(
                            DirectSignalKind::JoinRequest {
                                request: pending.join_request,
                            },
                        ) {
                            send_ws_frame(
                                ws,
                                &RoomRelayFrame::DirectSignal {
                                    room_id: room_id.to_string(),
                                    target_device_id: Some(pending.inviter_device_id),
                                    from_device_id: None,
                                    payload: sig_payload,
                                },
                            )
                            .await;
                        }
                    }
                }
            }
        }
        RoomRelayFrame::RoomEvent {
            spool_seq,
            envelope,
            ..
        } => {
            let Ok(signed) = serde_json::from_value::<SignedRoomEnvelope>(envelope) else {
                return InboundFrameAction::Continue;
            };
            match rt
                .manager
                .ingest_envelope(room_id, &signed, rt.is_owner_online())
            {
                Ok(outcome) => {
                    // Advance spool cursor ONLY AFTER verified persistence (P1-07)!
                    if let Some(seq) = spool_seq {
                        let _ = rt.manager.record_spool_seq(
                            room_id,
                            (!relay_generation.is_empty()).then_some(relay_generation),
                            seq,
                        );
                    }
                    if outcome.inserted {
                        if let Some(ref item) = outcome.item {
                            if item
                                .payload
                                .as_member_update()
                                .is_some_and(|mu| mu.action == MemberUpdateAction::Removed)
                            {
                                // Immediately abort any in-flight LLM turns when a remote removal arrives (P2).
                                rt.cancel_room_mentions(room_id).await;
                            }
                            rt.emit_event(
                                COLLAB_MESSAGE_EVENT,
                                serde_json::to_value(item).unwrap_or(Value::Null),
                            );
                        }
                        rt.emit_event(COLLAB_ROOM_UPDATED_EVENT, json!({ "roomId": room_id }));
                        if !outcome.triggered_mentions.is_empty() || !outcome.triggered_handoffs.is_empty() {
                            if !outcome.triggered_mentions.is_empty() {
                                rt.dispatch_pending_mention_jobs(room_id).await;
                            }
                            if !outcome.triggered_handoffs.is_empty() {
                                rt.dispatch_pending_handoff_jobs(room_id).await;
                            }
                        }
                    }
                }
                Err(CollabRoomError::MissingEpochKey { .. }) => {
                    // Durably defer envelope; advance spool cursor ONLY if persistence succeeded (P1-R02)!
                    match rt
                        .manager
                        .store_deferred_envelope(room_id, &signed, spool_seq)
                    {
                        Ok(()) => {
                            if let Some(seq) = spool_seq {
                                let _ = rt.manager.record_spool_seq(
                                    room_id,
                                    (!relay_generation.is_empty()).then_some(relay_generation),
                                    seq,
                                );
                            }
                        }
                        Err(err) => {
                            warn!(
                                "collab_runtime: failed to persist deferred envelope for {room_id}; holding spool cursor: {err}"
                            );
                        }
                    }
                    let cur_ep = rt.manager.current_epoch(room_id).unwrap_or(0);
                    let have_epochs = rt.manager.list_owned_epochs(room_id).unwrap_or_default();
                    if let Ok(ks_payload) = serde_json::to_value(DirectSignalKind::KeySyncRequest {
                        current_epoch: cur_ep,
                        have_epochs,
                    }) {
                        send_ws_frame(
                            ws,
                            &RoomRelayFrame::DirectSignal {
                                room_id: room_id.to_string(),
                                target_device_id: None,
                                from_device_id: None,
                                payload: ks_payload,
                            },
                        )
                        .await;
                    }
                }
                Err(err) => {
                    debug!("collab_runtime: rejected envelope for {room_id}: {err}");
                }
            }
        }
        RoomRelayFrame::DirectSignal {
            from_device_id,
            payload,
            ..
        } => {
            let Ok(signal) = serde_json::from_value::<DirectSignalKind>(payload) else {
                return InboundFrameAction::Continue;
            };
            match signal {
                DirectSignalKind::JoinRequest { request } => {
                    match rt.manager.handle_join_request(room_id, &request) {
                        Ok(accepted) => {
                            let joiner_id = request.joiner_device_id.clone();
                            if let Ok(ke_payload) = serde_json::to_value(
                                DirectSignalKind::KeyEnvelope {
                                    envelope: accepted.joiner_key_envelope,
                                },
                            ) {
                                send_ws_frame(
                                    ws,
                                    &RoomRelayFrame::DirectSignal {
                                        room_id: room_id.to_string(),
                                        target_device_id: Some(joiner_id),
                                        from_device_id: None,
                                        payload: ke_payload,
                                    },
                                )
                                .await;
                            }
                            for extra in accepted.extra_key_envelopes {
                                let target = extra.recipient_device_id.clone();
                                if let Ok(p) = serde_json::to_value(DirectSignalKind::KeyEnvelope {
                                    envelope: extra,
                                }) {
                                    send_ws_frame(
                                        ws,
                                        &RoomRelayFrame::DirectSignal {
                                            room_id: room_id.to_string(),
                                            target_device_id: Some(target),
                                            from_device_id: None,
                                            payload: p,
                                        },
                                    )
                                    .await;
                                }
                            }
                            if let Ok(env_val) = serde_json::to_value(&accepted.member_event_envelope) {
                                send_ws_frame(
                                    ws,
                                    &RoomRelayFrame::RoomEvent {
                                        room_id: room_id.to_string(),
                                        spool_seq: None,
                                        envelope: env_val,
                                    },
                                )
                                .await;
                            }
                            rt.emit_event(
                                COLLAB_ROOM_UPDATED_EVENT,
                                json!({ "roomId": room_id }),
                            );
                        }
                        Err(err) => {
                            warn!("collab_runtime: rejected JoinRequest for {room_id}: {err}");
                        }
                    }
                }
                DirectSignalKind::KeyEnvelope { envelope } => {
                    let applied_epoch = envelope.epoch;
                    let sender_id = envelope.sender_device_id.clone();
                    let env_digest = key_envelope_digest(&envelope);
                    match rt.manager.apply_key_envelope(room_id, &envelope) {
                        Ok((_, routing_rotated)) => {
                            // Send signed, delivery-bound KeyEnvelopeAck back to sender (P1-R03).
                            let acked_epochs = rt
                                .manager
                                .list_owned_epochs(room_id)
                                .unwrap_or_else(|_| vec![applied_epoch]);
                            let ack_sig = sign_key_envelope_ack(
                                rt.manager.identity(),
                                room_id,
                                applied_epoch,
                                &env_digest,
                                &acked_epochs,
                            );
                            if let Ok(ack_payload) = serde_json::to_value(
                                DirectSignalKind::KeyEnvelopeAck {
                                    epoch: applied_epoch,
                                    envelope_digest: Some(env_digest),
                                    acked_epochs,
                                    sig: Some(ack_sig),
                                },
                            ) {
                                send_ws_frame(
                                    ws,
                                    &RoomRelayFrame::DirectSignal {
                                        room_id: room_id.to_string(),
                                        target_device_id: Some(sender_id),
                                        from_device_id: None,
                                        payload: ack_payload,
                                    },
                                )
                                .await;
                            }

                            // Replay any deferred envelopes that were waiting on this epoch key (P1-R02)!
                            if let Ok(replayed) =
                                rt.manager.replay_deferred_envelopes(room_id, rt.is_owner_online())
                            {
                                let mut has_mentions = false;
                                let mut has_handoffs = false;
                                for out in replayed {
                                    if out.inserted {
                                        if let Some(ref item) = out.item {
                                            rt.emit_event(
                                                COLLAB_MESSAGE_EVENT,
                                                serde_json::to_value(item).unwrap_or(Value::Null),
                                            );
                                        }
                                        if !out.triggered_mentions.is_empty() {
                                            has_mentions = true;
                                        }
                                        if !out.triggered_handoffs.is_empty() {
                                            has_handoffs = true;
                                        }
                                    }
                                }
                                if has_mentions {
                                    rt.dispatch_pending_mention_jobs(room_id).await;
                                }
                                if has_handoffs {
                                    rt.dispatch_pending_handoff_jobs(room_id).await;
                                }
                            }

                            rt.emit_event(
                                COLLAB_ROOM_UPDATED_EVENT,
                                json!({ "roomId": room_id }),
                            );

                            if routing_rotated {
                                // Reconnect immediately with rotated `room_auth_tag` (P1-12)!
                                return InboundFrameAction::ReconnectFast;
                            }

                            if let Ok(vec) = rt.manager.build_sync_vector(room_id) {
                                if let Ok(req_payload) = serde_json::to_value(
                                    DirectSignalKind::SyncVectorRequest {
                                        vector: vec,
                                        max_bytes: Some(DEFAULT_SYNC_BATCH_MAX_BYTES),
                                        cursor: None,
                                    },
                                ) {
                                    send_ws_frame(
                                        ws,
                                        &RoomRelayFrame::DirectSignal {
                                            room_id: room_id.to_string(),
                                            target_device_id: from_device_id,
                                            from_device_id: None,
                                            payload: req_payload,
                                        },
                                    )
                                    .await;
                                }
                            }
                        }
                        Err(err) => {
                            warn!("collab_runtime: rejected KeyEnvelope for {room_id}: {err}");
                        }
                    }
                }
                DirectSignalKind::KeyEnvelopeAck {
                    epoch,
                    envelope_digest,
                    acked_epochs,
                    sig,
                } => {
                    if let Some(peer) = from_device_id.as_deref() {
                        if let Err(err) = rt.manager.ack_key_delivery_verified(
                            room_id,
                            peer,
                            epoch,
                            envelope_digest.as_deref(),
                            &acked_epochs,
                            sig.as_deref(),
                        ) {
                            warn!(
                                "collab_runtime: rejected KeyEnvelopeAck from {peer} on {room_id}: {err}"
                            );
                        }
                    }
                }
                DirectSignalKind::KeySyncRequest {
                    current_epoch,
                    have_epochs,
                } => {
                    if let Some(peer) = from_device_id {
                        if let Ok(Some(ke)) = rt.manager.wrap_missing_keys_for_member_set(
                            room_id,
                            &peer,
                            current_epoch,
                            &have_epochs,
                        ) {
                            if let Ok(p) =
                                serde_json::to_value(DirectSignalKind::KeyEnvelope { envelope: ke })
                            {
                                send_ws_frame(
                                    ws,
                                    &RoomRelayFrame::DirectSignal {
                                        room_id: room_id.to_string(),
                                        target_device_id: Some(peer),
                                        from_device_id: None,
                                        payload: p,
                                    },
                                )
                                .await;
                            }
                        }
                    }
                }
                DirectSignalKind::SyncVectorRequest {
                    vector,
                    max_bytes,
                    cursor,
                } => {
                    let budget = max_bytes
                        .unwrap_or(DEFAULT_SYNC_BATCH_MAX_BYTES)
                        .clamp(4 * 1024, DEFAULT_SYNC_BATCH_MAX_BYTES);
                    if let Ok(page) = rt.manager.collect_missing_envelopes_paginated(
                        room_id,
                        &vector,
                        budget,
                        cursor.as_deref(),
                    ) {
                        if !page.envelopes.is_empty() {
                            let batch_id = format!("batch_{}", uuid::Uuid::new_v4().simple());
                            if let Ok(batch_payload) = serde_json::to_value(
                                DirectSignalKind::SyncVectorBatch {
                                    envelopes: page.envelopes,
                                    batch_id: Some(batch_id),
                                    has_more: page.has_more,
                                    next_cursor: page.next_cursor,
                                },
                            ) {
                                let frame = RoomRelayFrame::DirectSignal {
                                    room_id: room_id.to_string(),
                                    target_device_id: from_device_id,
                                    from_device_id: None,
                                    payload: batch_payload,
                                };
                                // Enforce hard final serialized frame limit under 2 MiB WebSocket cap (P1-R07).
                                if let Ok(txt) = serde_json::to_string(&frame) {
                                    if txt.len() <= MAX_ROOM_FRAME_BYTES {
                                        let _ = ws.send(WsMsg::Text(txt.into())).await;
                                    } else {
                                        warn!(
                                            "collab_runtime: dropping oversized SyncVectorBatch frame ({} > {})",
                                            txt.len(),
                                            MAX_ROOM_FRAME_BYTES
                                        );
                                    }
                                }
                            }
                        }
                    }
                }
                DirectSignalKind::SyncVectorBatch {
                    envelopes,
                    has_more,
                    next_cursor,
                    ..
                } => {
                    let mut any_inserted = false;
                    let mut any_mentions = false;
                    let mut any_handoffs = false;
                    for env in envelopes {
                        match rt
                            .manager
                            .ingest_envelope(room_id, &env, rt.is_owner_online())
                        {
                            Ok(outcome) if outcome.inserted => {
                                any_inserted = true;
                                if let Some(ref item) = outcome.item {
                                    rt.emit_event(
                                        COLLAB_MESSAGE_EVENT,
                                        serde_json::to_value(item).unwrap_or(Value::Null),
                                    );
                                }
                                if !outcome.triggered_mentions.is_empty() {
                                    any_mentions = true;
                                }
                                if !outcome.triggered_handoffs.is_empty() {
                                    any_handoffs = true;
                                }
                            }
                            Err(CollabRoomError::MissingEpochKey { .. }) => {
                                let _ = rt.manager.store_deferred_envelope(room_id, &env, None);
                            }
                            _ => {}
                        }
                    }
                    if any_inserted {
                        rt.emit_event(COLLAB_ROOM_UPDATED_EVENT, json!({ "roomId": room_id }));
                    }
                    // Unified mention consumer across SyncVectorBatch as well as real-time/spool (P1-09)!
                    if any_mentions {
                        rt.dispatch_pending_mention_jobs(room_id).await;
                    }
                    if any_handoffs {
                        rt.dispatch_pending_handoff_jobs(room_id).await;
                    }
                    // Paginated continuation if more missing events remain (P1-10)!
                    if has_more {
                        if let Ok(vec) = rt.manager.build_sync_vector(room_id) {
                            if let Ok(next_req) = serde_json::to_value(
                                DirectSignalKind::SyncVectorRequest {
                                    vector: vec,
                                    max_bytes: Some(DEFAULT_SYNC_BATCH_MAX_BYTES),
                                    cursor: next_cursor,
                                },
                            ) {
                                send_ws_frame(
                                    ws,
                                    &RoomRelayFrame::DirectSignal {
                                        room_id: room_id.to_string(),
                                        target_device_id: from_device_id,
                                        from_device_id: None,
                                        payload: next_req,
                                    },
                                )
                                .await;
                            }
                        }
                    }
                }
            }
        }
        RoomRelayFrame::ResyncRequired { .. } => {
            if let Ok(vec) = rt.manager.build_sync_vector(room_id) {
                if let Ok(payload) = serde_json::to_value(DirectSignalKind::SyncVectorRequest {
                    vector: vec,
                    max_bytes: Some(DEFAULT_SYNC_BATCH_MAX_BYTES),
                    cursor: None,
                }) {
                    send_ws_frame(
                        ws,
                        &RoomRelayFrame::DirectSignal {
                            room_id: room_id.to_string(),
                            target_device_id: None,
                            from_device_id: None,
                            payload,
                        },
                    )
                    .await;
                }
            }
        }
        RoomRelayFrame::Error { code, message } => {
            warn!("collab_runtime: relay error on {room_id} ({code:?}): {message}");
            rt.update_connection_snapshot(room_id, |snap| {
                snap.last_error = Some(message);
            });
            if code == RoomRelayErrorCode::RoomAuthFailed {
                // If we are the cryptographic room route_owner and haven't tried reclaiming yet on
                // this connection (e.g. Relay restarted and a non-owner hijacked the room with a
                // fake tag), assert owner-signed RotateRoomAuthTag and re-subscribe (BL-P0-2).
                let my_id = rt.device_id();
                if !*reclaim_attempted && room_route_owner(room_id) == Some(my_id.as_str()) {
                    *reclaim_attempted = true;
                    if let Ok((auth_tag, rot_seq, revoked_ids)) =
                        rt.manager.room_routing_reclaim_info(room_id)
                    {
                        let admin_sig = sign_room_auth_rotation(
                            rt.manager.identity(),
                            room_id,
                            rot_seq,
                            &auth_tag,
                            &auth_tag,
                            &revoked_ids,
                        );
                        send_ws_frame(
                            ws,
                            &RoomRelayFrame::RotateRoomAuthTag {
                                room_id: room_id.to_string(),
                                current_auth_tag: auth_tag.clone(),
                                new_auth_tag: auth_tag.clone(),
                                rotation_seq: rot_seq,
                                admin_sig: Some(admin_sig),
                                revoked_device_ids: revoked_ids,
                            },
                        )
                        .await;
                        let last_spool_seq = rt.manager.last_spool_seq(room_id).unwrap_or(0);
                        send_ws_frame(
                            ws,
                            &RoomRelayFrame::Subscribe {
                                room_id: room_id.to_string(),
                                room_auth_tag: auth_tag,
                                since_spool_seq: Some(last_spool_seq),
                                presence: Some(rt.build_local_presence(room_id)),
                            },
                        )
                        .await;
                        return InboundFrameAction::Continue;
                    }
                }
                return InboundFrameAction::ReconnectBackoff;
            }
        }
        _ => {}
    }
    InboundFrameAction::Continue
}

fn build_v2_room_ws_url(base_url: &str, device_id: &str) -> String {
    let trimmed = base_url.trim();
    if let Ok(mut parsed) = url::Url::parse(trimmed) {
        match parsed.scheme() {
            "http" => {
                let _ = parsed.set_scheme("ws");
            }
            "https" => {
                let _ = parsed.set_scheme("wss");
            }
            _ => {}
        }
        let path = parsed.path().trim_end_matches('/').to_string();
        if !path.ends_with("/v2/room") {
            let next_path = if path.is_empty() {
                "/v2/room".to_string()
            } else {
                format!("{path}/v2/room")
            };
            parsed.set_path(&next_path);
        }
        parsed.query_pairs_mut().append_pair("id", device_id);
        return parsed.to_string();
    }
    let clean = trimmed.trim_end_matches('/');
    let with_path = if clean.ends_with("/v2/room") {
        clean.to_string()
    } else {
        format!("{clean}/v2/room")
    };
    let sep = if with_path.contains('?') { '&' } else { '?' };
    format!(
        "{with_path}{sep}id={}",
        urlencoding::encode(device_id)
    )
}

/// Sanitize Relay URLs before emitting to logs (strips query parameters, fragments, and userinfo, P2-06).
fn sanitize_relay_url_for_log(raw: &str) -> String {
    match url::Url::parse(raw.trim()) {
        Ok(u) => {
            let host = u.host_str().unwrap_or("<unknown>");
            match u.port() {
                Some(port) => format!("{}://{}:{}", u.scheme(), host, port),
                None => format!("{}://{}", u.scheme(), host),
            }
        }
        Err(_) => "<invalid-relay-url>".to_string(),
    }
}
