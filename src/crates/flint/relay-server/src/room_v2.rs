//! `/v2/room` blind WebSocket relay endpoint for Flint Collab Room.
//!
//! Security & resource properties:
//! - Strict Ed25519 challenge-response authentication per connection (zero user DB).
//! - Cryptographic capability separation between ordinary room subscription and owner-signed
//!   routing management (`RotateRoomAuthTag` requires `room_route_owner`, monotonic `rotation_seq`,
//!   and strict Ed25519 `admin_sig`; acknowledges with `RoomAuthRotated`) (P0-R08, P1-R10).
//! - Expiring, recovery-only `grace_auth_tags` ring supporting multi-rekey offline catch-up
//!   without allowing revoked peers or grace-only peers to publish `RoomEvent`s (P0-R08).
//! - Per-frame verification of live subscriber `conn_id`, revocation set, and grace restriction (P0-R08).
//! - Authorization state preserved across empty-spool disconnects until TTL expiry (P0-R08).
//! - Atomic room quota reservation, shared immutable `Arc<str>` payloads, global in-flight byte
//!   accounting, single-shot slow-consumer close, and batched streaming replay (P1-R09).
//! - Unique `relay_generation` per process boot so clients detect relay restarts (P1-07).
//! - Blind fan-out of encrypted `SignedRoomEnvelope`s (zero decryption, zero plaintext knowledge).

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc, Mutex,
};
use std::time::Duration;

use axum::{
    body::Bytes,
    extract::{
        ws::{close_code, CloseFrame, Message, WebSocket, WebSocketUpgrade},
        Query, State,
    },
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use dashmap::{mapref::entry::Entry, DashMap};
use flint_collab_protocol::{
    constant_time_eq, random_b64u, room_route_owner, validate_device_id, validate_room_id,
    verify_room_auth_rotation, verify_room_relay_auth, PeerPresence, PresencePayload,
    RoomRelayErrorCode, RoomRelayFrame,
};
use serde::Deserialize;
use tokio::{
    sync::mpsc,
    time::{Instant, MissedTickBehavior},
};
use tracing::{debug, info, warn};

use crate::RelayState;

/// Per-entry fixed heap/struct accounting overhead in bytes for global memory budgeting (P1-11).
const SPOOL_ENTRY_OVERHEAD_BYTES: usize = 128;
/// Subscribe burst limit per connection per 10-second window (P1-12).
const MAX_SUBSCRIBES_PER_WINDOW: usize = 40;
const SUBSCRIBE_RATE_WINDOW: Duration = Duration::from_secs(10);
/// Maximum number of recent rotated auth tags kept in grace recovery window (P0-R08).
const MAX_GRACE_TAGS: usize = 8;
/// Maximum revoked device IDs tracked per room slot to keep memory strictly bounded (P1-R09).
const MAX_REVOKED_DEVICES_PER_ROOM: usize = 1024;
/// Number of spool entries snapshotted per replay batch to avoid full-spool peak clones (P1-R09).
const REPLAY_BATCH_SIZE: usize = 32;

/// Accounted immutable outbound payload whose bytes are released automatically when dropped (P1-R09).
#[derive(Debug)]
struct InflightText {
    text: Arc<str>,
    bytes: usize,
    counter: Arc<AtomicUsize>,
}

impl Drop for InflightText {
    fn drop(&mut self) {
        self.counter.fetch_sub(self.bytes, Ordering::Relaxed);
    }
}

#[derive(Debug)]
enum RoomOutbound {
    Text(InflightText),
    Close { code: u16, reason: String },
}

#[derive(Debug, Clone)]
struct PeerTarget {
    tx: mpsc::Sender<RoomOutbound>,
    closing: Arc<AtomicBool>,
}

impl PeerTarget {
    fn trigger_close_once(&self, code: u16, reason: &'static str) {
        if self.closing.swap(true, Ordering::AcqRel) {
            return;
        }
        match self.tx.try_send(RoomOutbound::Close {
            code,
            reason: reason.to_string(),
        }) {
            Ok(()) | Err(mpsc::error::TrySendError::Closed(_)) => {}
            Err(mpsc::error::TrySendError::Full(_)) => {
                let tx_clone = self.tx.clone();
                tokio::spawn(async move {
                    let _ = tx_clone
                        .send(RoomOutbound::Close {
                            code,
                            reason: reason.to_string(),
                        })
                        .await;
                });
            }
        }
    }
}

#[derive(Debug, Clone)]
struct PeerSubscriber {
    conn_id: u64,
    target: PeerTarget,
    presence: Option<PresencePayload>,
    /// True when subscribed via an unexpired rotated grace tag; limited to DirectSignal key recovery.
    grace_only: bool,
}

#[derive(Debug, Clone)]
struct GraceAuthTag {
    tag: String,
    expires_at: Instant,
}

#[derive(Debug, Clone)]
struct SpoolEntry {
    spool_seq: u64,
    raw_envelope_json: Arc<str>,
    accounted_bytes: usize,
    inserted_at: Instant,
}

struct RoomSlot {
    room_auth_tag: String,
    rotation_seq: u64,
    grace_auth_tags: VecDeque<GraceAuthTag>,
    revoked_device_ids: HashSet<String>,
    revoked_order: VecDeque<String>,
    subscribers: HashMap<String, PeerSubscriber>,
    spool: VecDeque<SpoolEntry>,
    spool_bytes: usize,
    next_spool_seq: u64,
    last_activity: Instant,
}

impl RoomSlot {
    fn new(room_auth_tag: String) -> Self {
        Self {
            room_auth_tag,
            rotation_seq: 0,
            grace_auth_tags: VecDeque::new(),
            revoked_device_ids: HashSet::new(),
            revoked_order: VecDeque::new(),
            subscribers: HashMap::new(),
            spool: VecDeque::new(),
            spool_bytes: 0,
            next_spool_seq: 1,
            last_activity: Instant::now(),
        }
    }

    fn prune_expired_grace_tags(&mut self, now: Instant) {
        while self
            .grace_auth_tags
            .front()
            .is_some_and(|g| g.expires_at <= now)
        {
            self.grace_auth_tags.pop_front();
        }
    }

    fn has_auth_state(&self) -> bool {
        !self.subscribers.is_empty()
            || !self.spool.is_empty()
            || !self.revoked_device_ids.is_empty()
            || self.rotation_seq > 0
            || !self.grace_auth_tags.is_empty()
    }

    fn record_revoked(&mut self, device_id: String) {
        if self.revoked_device_ids.contains(&device_id) {
            return;
        }
        while self.revoked_device_ids.len() >= MAX_REVOKED_DEVICES_PER_ROOM {
            if let Some(oldest) = self.revoked_order.pop_front() {
                self.revoked_device_ids.remove(&oldest);
            } else {
                break;
            }
        }
        self.revoked_device_ids.insert(device_id.clone());
        self.revoked_order.push_back(device_id);
    }

    fn push_grace_tag(&mut self, tag: String, expires_at: Instant) {
        self.grace_auth_tags
            .retain(|g| !constant_time_eq(g.tag.as_bytes(), tag.as_bytes()));
        while self.grace_auth_tags.len() >= MAX_GRACE_TAGS {
            self.grace_auth_tags.pop_front();
        }
        self.grace_auth_tags.push_back(GraceAuthTag { tag, expires_at });
    }

    fn matches_active_grace(&mut self, tag: &str) -> bool {
        let now = Instant::now();
        self.prune_expired_grace_tags(now);
        self.grace_auth_tags
            .iter()
            .any(|g| constant_time_eq(g.tag.as_bytes(), tag.as_bytes()))
    }

    /// Evict TTL-expired spool entries and return the total accounted bytes reclaimed.
    fn evict_expired(&mut self, ttl: Duration) -> usize {
        let now = Instant::now();
        self.prune_expired_grace_tags(now);
        let mut freed = 0usize;
        while let Some(front) = self.spool.front() {
            if now.duration_since(front.inserted_at) >= ttl {
                if let Some(removed) = self.spool.pop_front() {
                    self.spool_bytes = self.spool_bytes.saturating_sub(removed.accounted_bytes);
                    freed = freed.saturating_add(removed.accounted_bytes);
                }
            } else {
                break;
            }
        }
        freed
    }

    fn clear_spool(&mut self) -> usize {
        let freed = self.spool_bytes;
        self.spool.clear();
        self.spool_bytes = 0;
        freed
    }

    /// Push an encrypted envelope into this room's ring buffer, respecting per-room byte cap,
    /// per-room entry cap, and global byte budget.
    fn push_spool(
        &mut self,
        raw_envelope_json: Arc<str>,
        max_bytes: usize,
        max_entries: usize,
        ttl: Duration,
        global_total_bytes: &AtomicUsize,
        max_total_bytes: usize,
    ) -> u64 {
        let expired_freed = self.evict_expired(ttl);
        if expired_freed > 0 {
            global_total_bytes.fetch_sub(expired_freed, Ordering::Relaxed);
        }
        self.last_activity = Instant::now();

        let seq = self.next_spool_seq;
        self.next_spool_seq = self.next_spool_seq.saturating_add(1);

        let accounted = raw_envelope_json.len() + SPOOL_ENTRY_OVERHEAD_BYTES;
        if max_bytes == 0 || max_entries == 0 || accounted > max_bytes || accounted > max_total_bytes
        {
            return seq;
        }

        while self.spool_bytes + accounted > max_bytes || self.spool.len() >= max_entries {
            let Some(evicted) = self.spool.pop_front() else {
                break;
            };
            self.spool_bytes = self.spool_bytes.saturating_sub(evicted.accounted_bytes);
            global_total_bytes.fetch_sub(evicted.accounted_bytes, Ordering::Relaxed);
        }

        // Respect global total spool memory budget across all rooms (P1-11).
        loop {
            let cur = global_total_bytes.load(Ordering::Relaxed);
            if cur.saturating_add(accounted) <= max_total_bytes {
                if global_total_bytes
                    .compare_exchange(cur, cur + accounted, Ordering::Relaxed, Ordering::Relaxed)
                    .is_ok()
                {
                    break;
                }
            } else if let Some(evicted) = self.spool.pop_front() {
                self.spool_bytes = self.spool_bytes.saturating_sub(evicted.accounted_bytes);
                global_total_bytes.fetch_sub(evicted.accounted_bytes, Ordering::Relaxed);
            } else {
                // Global budget exhausted by other rooms; skip buffering this frame (still fan out live).
                return seq;
            }
        }

        self.spool_bytes += accounted;
        self.spool.push_back(SpoolEntry {
            spool_seq: seq,
            raw_envelope_json,
            accounted_bytes: accounted,
            inserted_at: Instant::now(),
        });
        seq
    }

    fn latest_spool_seq(&self) -> u64 {
        self.next_spool_seq.saturating_sub(1)
    }

    fn verify_live_subscriber(&self, device_id: &str, conn_id: u64, require_full_auth: bool) -> bool {
        if self.revoked_device_ids.contains(device_id) {
            return false;
        }
        self.subscribers.get(device_id).is_some_and(|sub| {
            sub.conn_id == conn_id && (!require_full_auth || !sub.grace_only)
        })
    }
}

/// Shared `/v2/room` routing table and globally bounded ciphertext ring buffers.
pub struct RoomRelayHub {
    rooms: DashMap<String, Mutex<RoomSlot>>,
    room_count: AtomicUsize,
    relay_generation: String,
    spool_enabled: bool,
    spool_max_bytes_per_room: usize,
    spool_ttl: Duration,
    grace_ttl: Duration,
    max_rooms: usize,
    max_total_spool_bytes: usize,
    max_subscriptions_per_conn: usize,
    max_spool_entries_per_room: usize,
    max_inflight_bytes: usize,
    total_spool_bytes: AtomicUsize,
    total_inflight_bytes: Arc<AtomicUsize>,
}

impl RoomRelayHub {
    pub fn new(spool_enabled: bool, spool_max_bytes_per_room: usize, spool_ttl: Duration) -> Self {
        Self::with_limits(
            spool_enabled,
            spool_max_bytes_per_room,
            spool_ttl,
            1024,
            256 * 1024 * 1024,
            64,
            4096,
        )
    }

    pub fn with_limits(
        spool_enabled: bool,
        spool_max_bytes_per_room: usize,
        spool_ttl: Duration,
        max_rooms: usize,
        max_total_spool_bytes: usize,
        max_subscriptions_per_conn: usize,
        max_spool_entries_per_room: usize,
    ) -> Self {
        Self::with_full_limits(
            spool_enabled,
            spool_max_bytes_per_room,
            spool_ttl,
            max_rooms,
            max_total_spool_bytes,
            max_subscriptions_per_conn,
            max_spool_entries_per_room,
            Duration::from_secs(300),
            64 * 1024 * 1024,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn with_full_limits(
        spool_enabled: bool,
        spool_max_bytes_per_room: usize,
        spool_ttl: Duration,
        max_rooms: usize,
        max_total_spool_bytes: usize,
        max_subscriptions_per_conn: usize,
        max_spool_entries_per_room: usize,
        grace_ttl: Duration,
        max_inflight_bytes: usize,
    ) -> Self {
        Self {
            rooms: DashMap::new(),
            room_count: AtomicUsize::new(0),
            relay_generation: random_b64u::<16>(),
            spool_enabled,
            spool_max_bytes_per_room,
            spool_ttl,
            grace_ttl,
            max_rooms: max_rooms.max(1),
            max_total_spool_bytes,
            max_subscriptions_per_conn: max_subscriptions_per_conn.max(1),
            max_spool_entries_per_room: max_spool_entries_per_room.max(1),
            max_inflight_bytes: max_inflight_bytes.max(64 * 1024),
            total_spool_bytes: AtomicUsize::new(0),
            total_inflight_bytes: Arc::new(AtomicUsize::new(0)),
        }
    }

    pub fn relay_generation(&self) -> &str {
        &self.relay_generation
    }

    /// Number of active rooms currently tracked in memory.
    pub fn active_room_count(&self) -> usize {
        self.rooms.len()
    }

    /// Number of currently online subscribers in `room_id` (0 if room is absent).
    pub fn room_subscriber_count(&self, room_id: &str) -> usize {
        let Some(entry) = self.rooms.get(room_id) else {
            return 0;
        };
        let slot = entry.lock().unwrap_or_else(|e| e.into_inner());
        slot.subscribers.len()
    }

    /// Current globally accounted spool bytes across all rooms.
    pub fn total_spool_bytes(&self) -> usize {
        self.total_spool_bytes.load(Ordering::Relaxed)
    }

    /// Current globally accounted in-flight outbound bytes across all `/v2/room` queues (P1-R09).
    pub fn total_inflight_bytes(&self) -> usize {
        self.total_inflight_bytes.load(Ordering::Relaxed)
    }

    fn try_reserve_room_slot(&self) -> bool {
        loop {
            let cur = self.room_count.load(Ordering::Acquire);
            if cur >= self.max_rooms {
                return false;
            }
            if self
                .room_count
                .compare_exchange(cur, cur + 1, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
            {
                return true;
            }
        }
    }

    fn release_room_slot(&self) {
        self.room_count.fetch_sub(1, Ordering::AcqRel);
    }

    fn try_reserve_inflight(&self, bytes: usize) -> bool {
        loop {
            let cur = self.total_inflight_bytes.load(Ordering::Relaxed);
            if cur.saturating_add(bytes) > self.max_inflight_bytes {
                return false;
            }
            if self
                .total_inflight_bytes
                .compare_exchange(
                    cur,
                    cur + bytes,
                    Ordering::Relaxed,
                    Ordering::Relaxed,
                )
                .is_ok()
            {
                return true;
            }
        }
    }

    /// Evict expired spool entries, prune expired grace tags, and reclaim inactive empty rooms (P1-11, P0-R08).
    pub fn sweep_expired(&self) {
        let retention = self.spool_ttl.max(self.grace_ttl);
        let mut to_remove = Vec::new();
        for entry in self.rooms.iter() {
            let mut slot = entry.value().lock().unwrap_or_else(|e| e.into_inner());
            let freed = slot.evict_expired(self.spool_ttl);
            if freed > 0 {
                self.total_spool_bytes.fetch_sub(freed, Ordering::Relaxed);
            }
            if slot.subscribers.is_empty()
                && slot.spool.is_empty()
                && slot.grace_auth_tags.is_empty()
                && slot.last_activity.elapsed() >= retention
            {
                to_remove.push(entry.key().clone());
            }
        }
        for room_id in to_remove {
            let removed = self.rooms.remove_if(&room_id, |_, slot_mutex| {
                let mut slot = slot_mutex.lock().unwrap_or_else(|e| e.into_inner());
                let freed = slot.evict_expired(self.spool_ttl);
                if freed > 0 {
                    self.total_spool_bytes.fetch_sub(freed, Ordering::Relaxed);
                }
                slot.subscribers.is_empty()
                    && slot.spool.is_empty()
                    && slot.grace_auth_tags.is_empty()
                    && slot.last_activity.elapsed() >= retention
            });
            if removed.is_some() {
                self.release_room_slot();
            }
        }
    }

    /// Inspect raw encrypted envelope JSON strings currently buffered for `room_id`.
    pub fn spool_raw_entries(&self, room_id: &str) -> Vec<(u64, String)> {
        let Some(entry) = self.rooms.get(room_id) else {
            return Vec::new();
        };
        let slot = entry.lock().unwrap_or_else(|e| e.into_inner());
        slot.spool
            .iter()
            .map(|e| (e.spool_seq, e.raw_envelope_json.to_string()))
            .collect()
    }
}

#[derive(Debug, Deserialize)]
pub(crate) struct RoomQuery {
    id: String,
}

/// HTTP upgrade handler for `GET /v2/room?id=<device_id_b64u>`.
pub(crate) async fn room_handler(
    ws: WebSocketUpgrade,
    Query(query): Query<RoomQuery>,
    State(state): State<RelayState>,
) -> Response {
    if let Err(err) = validate_device_id(&query.id) {
        return (
            StatusCode::BAD_REQUEST,
            Json(RoomRelayFrame::error(
                RoomRelayErrorCode::BadRequest,
                format!("Invalid device id: {err}"),
            )),
        )
            .into_response();
    }

    let max_bytes = state.config().max_message_bytes;
    let device_id = query.id;
    ws.max_message_size(max_bytes)
        .max_frame_size(max_bytes)
        .on_upgrade(move |socket| async move {
            handle_room_socket(socket, state, device_id).await;
        })
}

async fn send_frame(socket: &mut WebSocket, frame: &RoomRelayFrame) -> bool {
    match serde_json::to_string(frame) {
        Ok(text) => socket.send(Message::Text(text.into())).await.is_ok(),
        Err(err) => {
            warn!("Failed to serialize /v2/room frame: {err}");
            false
        }
    }
}

/// Deliver a shared immutable serialized frame to a peer's bounded outbound channel under the
/// global in-flight byte budget; on saturation, trigger a single-shot close/backpressure (P1-R09).
fn send_shared_or_backpressure(target: &PeerTarget, text: &Arc<str>, hub: &RoomRelayHub) -> bool {
    let bytes = text.len();
    if !hub.try_reserve_inflight(bytes) {
        target.trigger_close_once(close_code::AGAIN, "slow_consumer_resync_required");
        return false;
    }
    let payload = InflightText {
        text: Arc::clone(text),
        bytes,
        counter: Arc::clone(&hub.total_inflight_bytes),
    };
    match target.tx.try_send(RoomOutbound::Text(payload)) {
        Ok(()) => true,
        Err(mpsc::error::TrySendError::Full(_dropped_payload)) => {
            target.trigger_close_once(close_code::AGAIN, "slow_consumer_resync_required");
            false
        }
        Err(mpsc::error::TrySendError::Closed(_dropped_payload)) => false,
    }
}

fn fanout_frame(targets: &[PeerTarget], frame: &RoomRelayFrame, hub: &RoomRelayHub) {
    if targets.is_empty() {
        return;
    }
    let Ok(serialized) = serde_json::to_string(frame) else {
        return;
    };
    let shared: Arc<str> = Arc::from(serialized);
    for target in targets {
        let _ = send_shared_or_backpressure(target, &shared, hub);
    }
}

/// Build a `RoomEvent` JSON frame directly from a pre-validated raw envelope JSON string without
/// reparsing or cloning `serde_json::Value` trees (P1-R09).
fn build_room_event_frame_json(room_id: &str, spool_seq: u64, raw_envelope: &str) -> String {
    let escaped_room = serde_json::to_string(room_id).unwrap_or_else(|_| "\"\"".to_string());
    let mut out = String::with_capacity(64 + escaped_room.len() + raw_envelope.len());
    out.push_str("{\"t\":\"room_event\",\"roomId\":");
    out.push_str(&escaped_room);
    out.push_str(",\"spoolSeq\":");
    out.push_str(&spool_seq.to_string());
    out.push_str(",\"envelope\":");
    out.push_str(raw_envelope);
    out.push('}');
    out
}

async fn close_with_error(
    socket: &mut WebSocket,
    code: RoomRelayErrorCode,
    message: impl Into<String>,
    ws_code: u16,
    ws_reason: &'static str,
) {
    let _ = send_frame(socket, &RoomRelayFrame::error(code, message)).await;
    let _ = socket
        .send(Message::Close(Some(CloseFrame {
            code: ws_code,
            reason: ws_reason.into(),
        })))
        .await;
}

async fn authenticate_room_peer(
    socket: &mut WebSocket,
    expected_device_id: &str,
    auth_timeout: Duration,
) -> Result<(), String> {
    let challenge = random_b64u::<32>();
    if !send_frame(
        socket,
        &RoomRelayFrame::Challenge {
            challenge: challenge.clone(),
        },
    )
    .await
    {
        return Err("Failed to send /v2/room challenge".to_string());
    }

    let deadline = Instant::now() + auth_timeout;
    loop {
        let now = Instant::now();
        if now >= deadline {
            return Err("Authentication timed out".to_string());
        }
        let next_msg = match tokio::time::timeout(deadline - now, socket.recv()).await {
            Ok(Some(Ok(msg))) => msg,
            Ok(Some(Err(err))) => return Err(format!("WebSocket error during auth: {err}")),
            Ok(None) => return Err("Peer closed connection before auth".to_string()),
            Err(_) => return Err("Authentication timed out".to_string()),
        };

        match next_msg {
            Message::Text(text) => {
                let frame: RoomRelayFrame = serde_json::from_str(text.as_str())
                    .map_err(|err| format!("Invalid /v2/room auth JSON: {err}"))?;
                match frame {
                    RoomRelayFrame::Auth { device_id, sig } => {
                        if device_id != expected_device_id {
                            return Err("Auth deviceId does not match query id".to_string());
                        }
                        verify_room_relay_auth(&device_id, &challenge, &sig)
                            .map_err(|_| "Invalid Ed25519 signature".to_string())?;
                        return Ok(());
                    }
                    _ => return Err("Expected auth frame".to_string()),
                }
            }
            Message::Ping(payload) => {
                let _ = socket.send(Message::Pong(payload)).await;
            }
            Message::Pong(_) => {}
            Message::Close(_) => return Err("Peer closed connection before auth".to_string()),
            Message::Binary(_) => {
                return Err("Binary frames are not supported during auth".to_string());
            }
        }
    }
}

async fn handle_room_socket(mut socket: WebSocket, state: RelayState, device_id: String) {
    let config = state.config().clone();
    if let Err(reason) = authenticate_room_peer(&mut socket, &device_id, config.auth_timeout).await {
        debug!(device_id = %device_id, reason = %reason, "/v2/room auth failed");
        close_with_error(
            &mut socket,
            RoomRelayErrorCode::AuthFailed,
            reason,
            close_code::POLICY,
            "auth_failed",
        )
        .await;
        return;
    }

    let conn_id = state.next_conn_id();
    let (out_tx, mut out_rx) = mpsc::channel::<RoomOutbound>(config.outbound_queue_capacity);
    let peer_target = PeerTarget {
        tx: out_tx,
        closing: Arc::new(AtomicBool::new(false)),
    };
    let hub = state.room_hub();

    if !send_frame(
        &mut socket,
        &RoomRelayFrame::Ready {
            device_id: device_id.clone(),
            relay_generation: hub.relay_generation().to_string(),
            spool_enabled: config.room_spool_enabled,
            spool_max_bytes_per_room: config.room_spool_max_bytes_per_room,
            spool_ttl_secs: config.room_spool_ttl.as_secs(),
        },
    )
    .await
    {
        return;
    }

    info!(device_id = %device_id, conn_id, "Collab host authenticated on /v2/room");

    let mut subscribed_rooms: HashSet<String> = HashSet::new();
    let mut subscribe_timestamps: VecDeque<Instant> = VecDeque::new();
    let mut ping_interval = tokio::time::interval(config.ping_interval);
    ping_interval.set_missed_tick_behavior(MissedTickBehavior::Delay);
    ping_interval.tick().await;
    let mut last_activity = Instant::now();

    loop {
        tokio::select! {
            maybe_out = out_rx.recv() => {
                match maybe_out {
                    Some(RoomOutbound::Text(inflight)) => {
                        let send_ok = socket.send(Message::Text(inflight.text.as_ref().into())).await.is_ok();
                        drop(inflight);
                        if !send_ok {
                            break;
                        }
                    }
                    Some(RoomOutbound::Close { code, reason }) => {
                        let _ = socket.send(Message::Close(Some(CloseFrame {
                            code,
                            reason: reason.into(),
                        }))).await;
                        break;
                    }
                    None => break,
                }
            }
            maybe_in = socket.recv() => {
                match maybe_in {
                    Some(Ok(Message::Text(text))) => {
                        last_activity = Instant::now();
                        let raw = text.as_str();
                        if raw.len() > config.max_message_bytes {
                            let _ = send_frame(
                                &mut socket,
                                &RoomRelayFrame::error(
                                    RoomRelayErrorCode::FrameTooLarge,
                                    format!("Frame exceeds maximum size of {} bytes", config.max_message_bytes),
                                ),
                            ).await;
                            continue;
                        }
                        handle_client_frame(
                            &mut socket,
                            &state,
                            &device_id,
                            conn_id,
                            &peer_target,
                            &mut subscribed_rooms,
                            &mut subscribe_timestamps,
                            raw,
                        ).await;
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        last_activity = Instant::now();
                        if socket.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(Message::Pong(_))) => {
                        last_activity = Instant::now();
                    }
                    Some(Ok(Message::Binary(_))) => {
                        last_activity = Instant::now();
                        let _ = send_frame(
                            &mut socket,
                            &RoomRelayFrame::error(
                                RoomRelayErrorCode::InvalidFrame,
                                "Binary frames are not supported on /v2/room",
                            ),
                        ).await;
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                }
            }
            _ = ping_interval.tick() => {
                if last_activity.elapsed() >= config.idle_timeout {
                    debug!(device_id = %device_id, conn_id, "Closing idle /v2/room connection");
                    let _ = socket.send(Message::Close(Some(CloseFrame {
                        code: close_code::NORMAL,
                        reason: "idle_timeout".into(),
                    }))).await;
                    break;
                }
                if socket.send(Message::Ping(Bytes::new())).await.is_err() {
                    break;
                }
            }
        }
    }

    for room_id in subscribed_rooms {
        cleanup_room_subscription(&state, &room_id, &device_id, conn_id);
    }
    info!(device_id = %device_id, conn_id, "Collab host disconnected from /v2/room");
}

#[allow(clippy::too_many_arguments)]
async fn handle_client_frame(
    socket: &mut WebSocket,
    state: &RelayState,
    device_id: &str,
    conn_id: u64,
    peer_target: &PeerTarget,
    subscribed_rooms: &mut HashSet<String>,
    subscribe_timestamps: &mut VecDeque<Instant>,
    raw: &str,
) {
    let frame: RoomRelayFrame = match serde_json::from_str(raw) {
        Ok(f) => f,
        Err(err) => {
            let _ = send_frame(
                socket,
                &RoomRelayFrame::error(
                    RoomRelayErrorCode::InvalidFrame,
                    format!("Invalid /v2/room JSON frame: {err}"),
                ),
            )
            .await;
            return;
        }
    };

    match frame {
        RoomRelayFrame::Subscribe {
            room_id,
            room_auth_tag,
            since_spool_seq,
            presence,
        } => {
            // Per-connection subscribe rate limiting (P1-12).
            let now = Instant::now();
            while subscribe_timestamps
                .front()
                .is_some_and(|t| now.duration_since(*t) >= SUBSCRIBE_RATE_WINDOW)
            {
                subscribe_timestamps.pop_front();
            }
            if subscribe_timestamps.len() >= MAX_SUBSCRIBES_PER_WINDOW {
                let _ = send_frame(
                    socket,
                    &RoomRelayFrame::error(
                        RoomRelayErrorCode::RateLimited,
                        "Subscribe rate limit exceeded",
                    ),
                )
                .await;
                return;
            }
            subscribe_timestamps.push_back(now);

            if validate_room_id(&room_id).is_err() || room_auth_tag.trim().len() < 16 {
                let _ = send_frame(
                    socket,
                    &RoomRelayFrame::error(
                        RoomRelayErrorCode::RoomAuthFailed,
                        "Subscription denied",
                    ),
                )
                .await;
                return;
            }

            let hub = state.room_hub();
            if !subscribed_rooms.contains(&room_id)
                && subscribed_rooms.len() >= hub.max_subscriptions_per_conn
            {
                let _ = send_frame(
                    socket,
                    &RoomRelayFrame::error(
                        RoomRelayErrorCode::QuotaExceeded,
                        "Per-connection room subscription quota exceeded",
                    ),
                )
                .await;
                return;
            }

            // Atomic room slot creation & quota reservation eliminating concurrent TOCTOU (P1-R09).
            let room_entry = match hub.rooms.entry(room_id.clone()) {
                Entry::Occupied(occ) => occ.into_ref(),
                Entry::Vacant(vac) => {
                    let mut reserved = hub.try_reserve_room_slot();
                    if !reserved {
                        drop(vac);
                        hub.sweep_expired();
                        match hub.rooms.entry(room_id.clone()) {
                            Entry::Occupied(occ) => occ.into_ref(),
                            Entry::Vacant(vac2) => {
                                reserved = hub.try_reserve_room_slot();
                                if !reserved {
                                    let _ = send_frame(
                                        socket,
                                        &RoomRelayFrame::error(
                                            RoomRelayErrorCode::QuotaExceeded,
                                            "Relay global room quota exceeded",
                                        ),
                                    )
                                    .await;
                                    return;
                                }
                                vac2.insert(Mutex::new(RoomSlot::new(room_auth_tag.clone())))
                            }
                        }
                    } else {
                        vac.insert(Mutex::new(RoomSlot::new(room_auth_tag.clone())))
                    }
                }
            };

            let sub_result = {
                let mut slot = room_entry.lock().unwrap_or_else(|e| e.into_inner());
                let freed = slot.evict_expired(hub.spool_ttl);
                if freed > 0 {
                    hub.total_spool_bytes.fetch_sub(freed, Ordering::Relaxed);
                }

                let has_auth_state = slot.has_auth_state();
                let is_revoked = slot.revoked_device_ids.contains(device_id);
                let tag_matches_current =
                    constant_time_eq(slot.room_auth_tag.as_bytes(), room_auth_tag.as_bytes());
                let tag_matches_grace = !is_revoked && slot.matches_active_grace(&room_auth_tag);

                if is_revoked || (has_auth_state && !tag_matches_current && !tag_matches_grace) {
                    None
                } else {
                    if !has_auth_state {
                        slot.room_auth_tag = room_auth_tag.clone();
                    }
                    let grace_only = !tag_matches_current && tag_matches_grace;
                    slot.last_activity = Instant::now();
                    if let Some(prev) = slot.subscribers.insert(
                        device_id.to_string(),
                        PeerSubscriber {
                            conn_id,
                            target: peer_target.clone(),
                            presence: presence.clone(),
                            grace_only,
                        },
                    ) {
                        if prev.conn_id != conn_id {
                            prev.target
                                .trigger_close_once(close_code::NORMAL, "replaced_by_new_connection");
                        }
                    }
                    let online_peers: Vec<PeerPresence> = slot
                        .subscribers
                        .iter()
                        .map(|(peer_id, sub)| PeerPresence {
                            device_id: peer_id.clone(),
                            online: true,
                            payload: sub.presence.clone(),
                        })
                        .collect();
                    let fanout_targets: Vec<PeerTarget> = slot
                        .subscribers
                        .iter()
                        .filter(|(peer_id, _)| peer_id.as_str() != device_id)
                        .map(|(_, sub)| sub.target.clone())
                        .collect();
                    Some((
                        online_peers,
                        slot.latest_spool_seq(),
                        grace_only,
                        fanout_targets,
                    ))
                }
            };
            drop(room_entry);

            let Some((online_peers, latest_spool_seq, grace_only, fanout_targets)) = sub_result
            else {
                let _ = send_frame(
                    socket,
                    &RoomRelayFrame::error(
                        RoomRelayErrorCode::RoomAuthFailed,
                        "Subscription denied",
                    ),
                )
                .await;
                return;
            };

            subscribed_rooms.insert(room_id.clone());

            if !send_frame(
                socket,
                &RoomRelayFrame::Subscribed {
                    room_id: room_id.clone(),
                    relay_generation: hub.relay_generation().to_string(),
                    online_peers,
                    latest_spool_seq,
                },
            )
            .await
            {
                return;
            }

            // Stream replayed encrypted envelopes in small batches of shared Arc<str> OUTSIDE the lock.
            // Grace-only recovery connections do NOT receive current-epoch spool replay (P0-R08, P1-R09).
            if hub.spool_enabled && !grace_only {
                let mut cursor = since_spool_seq.unwrap_or(0);
                let mut stream_ok = true;
                while stream_ok {
                    let batch: Vec<(u64, Arc<str>)> = {
                        let Some(entry) = hub.rooms.get(&room_id) else {
                            break;
                        };
                        let slot = entry.lock().unwrap_or_else(|e| e.into_inner());
                        if !slot.verify_live_subscriber(device_id, conn_id, true) {
                            break;
                        }
                        slot.spool
                            .iter()
                            .filter(|e| e.spool_seq > cursor)
                            .take(REPLAY_BATCH_SIZE)
                            .map(|e| (e.spool_seq, Arc::clone(&e.raw_envelope_json)))
                            .collect()
                    };
                    if batch.is_empty() {
                        break;
                    }
                    for (seq, raw_env) in batch {
                        cursor = seq;
                        let frame_json = build_room_event_frame_json(&room_id, seq, &raw_env);
                        if socket.send(Message::Text(frame_json.into())).await.is_err() {
                            stream_ok = false;
                            break;
                        }
                    }
                }
            }

            let notice = RoomRelayFrame::Presence {
                room_id,
                device_id: device_id.to_string(),
                online: true,
                payload: presence,
            };
            fanout_frame(&fanout_targets, &notice, hub);
        }
        RoomRelayFrame::RotateRoomAuthTag {
            room_id,
            current_auth_tag,
            new_auth_tag,
            rotation_seq,
            admin_sig,
            revoked_device_ids,
        } => {
            // Strictly separate ordinary subscription authority from room routing management (P0-R08):
            // 1. Only the cryptographic room route owner encoded in `room_id` may rotate auth tags.
            // 2. Must present a strictly verified Ed25519 `admin_sig` binding room_id, rotation_seq,
            //    current_auth_tag, new_auth_tag, and revoked_device_ids.
            // 3. `rotation_seq` must be strictly monotonic (or exact idempotent retry of current seq).
            let Some(route_owner) = room_route_owner(&room_id) else {
                let _ = send_frame(
                    socket,
                    &RoomRelayFrame::error(
                        RoomRelayErrorCode::RoomAuthFailed,
                        "Room auth tag rotation requires an owner-bound room_id",
                    ),
                )
                .await;
                return;
            };
            if route_owner != device_id
                || rotation_seq == 0
                || current_auth_tag.trim().len() < 16
                || new_auth_tag.trim().len() < 16
            {
                let _ = send_frame(
                    socket,
                    &RoomRelayFrame::error(
                        RoomRelayErrorCode::RoomAuthFailed,
                        "Room auth tag rotation denied",
                    ),
                )
                .await;
                return;
            }
            let Some(sig) = admin_sig.as_deref() else {
                let _ = send_frame(
                    socket,
                    &RoomRelayFrame::error(
                        RoomRelayErrorCode::RoomAuthFailed,
                        "Room auth tag rotation requires signed owner authorization",
                    ),
                )
                .await;
                return;
            };
            if verify_room_auth_rotation(
                route_owner,
                &room_id,
                rotation_seq,
                &current_auth_tag,
                &new_auth_tag,
                &revoked_device_ids,
                sig,
            )
            .is_err()
            {
                let _ = send_frame(
                    socket,
                    &RoomRelayFrame::error(
                        RoomRelayErrorCode::RoomAuthFailed,
                        "Invalid room auth rotation signature",
                    ),
                )
                .await;
                return;
            }
            // Cryptographically verified `route_owner` may rotate/reclaim WITHOUT prior Subscribe
            // (BL-P0-2 / P0-R08 / P1-R10): eliminates both first-subscribe hijacking after Relay
            // restart and offline/dropped-Rekey reconnect deadlocks.
            let hub = state.room_hub();
            let room_entry = match hub.rooms.entry(room_id.clone()) {
                Entry::Occupied(occ) => occ.into_ref(),
                Entry::Vacant(vac) => {
                    let mut reserved = hub.try_reserve_room_slot();
                    if !reserved {
                        drop(vac);
                        hub.sweep_expired();
                        match hub.rooms.entry(room_id.clone()) {
                            Entry::Occupied(occ) => occ.into_ref(),
                            Entry::Vacant(vac2) => {
                                reserved = hub.try_reserve_room_slot();
                                if !reserved {
                                    let _ = send_frame(
                                        socket,
                                        &RoomRelayFrame::error(
                                            RoomRelayErrorCode::QuotaExceeded,
                                            "Relay global room quota exceeded",
                                        ),
                                    )
                                    .await;
                                    return;
                                }
                                vac2.insert(Mutex::new(RoomSlot::new(current_auth_tag.clone())))
                            }
                        }
                    } else {
                        vac.insert(Mutex::new(RoomSlot::new(current_auth_tag.clone())))
                    }
                }
            };

            enum RotationOutcome {
                Denied,
                AlreadyApplied,
                Applied(Vec<PeerTarget>),
            }

            let outcome = {
                let mut slot = room_entry.lock().unwrap_or_else(|e| e.into_inner());
                if rotation_seq == slot.rotation_seq
                    && constant_time_eq(slot.room_auth_tag.as_bytes(), new_auth_tag.as_bytes())
                {
                    RotationOutcome::AlreadyApplied
                } else if rotation_seq <= slot.rotation_seq {
                    RotationOutcome::Denied
                } else if slot.rotation_seq > 0
                    && !constant_time_eq(slot.room_auth_tag.as_bytes(), current_auth_tag.as_bytes())
                {
                    RotationOutcome::Denied
                } else {
                    let had_explicit_revocations = !revoked_device_ids.is_empty();
                    let previous_tag = slot.room_auth_tag.clone();
                    // If slot has never been owner-anchored (`rotation_seq == 0`) and its tag
                    // matches neither `current_auth_tag` nor `new_auth_tag`, an unauthorized peer
                    // hijacked the room before owner connected -> reset auth state and evict all!
                    let was_hijacked = slot.rotation_seq == 0
                        && !constant_time_eq(previous_tag.as_bytes(), current_auth_tag.as_bytes())
                        && !constant_time_eq(previous_tag.as_bytes(), new_auth_tag.as_bytes());
                    if was_hijacked {
                        slot.grace_auth_tags.clear();
                        if had_explicit_revocations {
                            if !constant_time_eq(
                                current_auth_tag.as_bytes(),
                                new_auth_tag.as_bytes(),
                            ) {
                                let expires_at = Instant::now() + hub.grace_ttl;
                                slot.push_grace_tag(current_auth_tag.clone(), expires_at);
                            }
                            for rev in &revoked_device_ids {
                                if rev != route_owner {
                                    slot.record_revoked(rev.clone());
                                }
                            }
                        }
                    } else if had_explicit_revocations {
                        let grace_candidate = if !constant_time_eq(
                            previous_tag.as_bytes(),
                            new_auth_tag.as_bytes(),
                        ) {
                            previous_tag
                        } else {
                            current_auth_tag.clone()
                        };
                        if !constant_time_eq(grace_candidate.as_bytes(), new_auth_tag.as_bytes()) {
                            let expires_at = Instant::now() + hub.grace_ttl;
                            slot.push_grace_tag(grace_candidate, expires_at);
                        }
                        for rev in &revoked_device_ids {
                            if rev != route_owner {
                                slot.record_revoked(rev.clone());
                            }
                        }
                    } else {
                        slot.grace_auth_tags.clear();
                    }
                    slot.room_auth_tag = new_auth_tag.clone();
                    slot.rotation_seq = rotation_seq;
                    slot.last_activity = Instant::now();
                    let freed = slot.clear_spool();
                    if freed > 0 {
                        hub.total_spool_bytes.fetch_sub(freed, Ordering::Relaxed);
                    }
                    let mut evicted = Vec::new();
                    let RoomSlot {
                        subscribers,
                        revoked_device_ids: revoked_set,
                        ..
                    } = &mut *slot;
                    subscribers.retain(|peer_id, sub| {
                        if peer_id == device_id {
                            true
                        } else if was_hijacked || !had_explicit_revocations {
                            evicted.push(sub.target.clone());
                            false
                        } else if revoked_set.contains(peer_id) {
                            evicted.push(sub.target.clone());
                            false
                        } else {
                            true
                        }
                    });
                    RotationOutcome::Applied(evicted)
                }
            };
            drop(room_entry);

            match outcome {
                RotationOutcome::Denied => {
                    let _ = send_frame(
                        socket,
                        &RoomRelayFrame::error(
                            RoomRelayErrorCode::RoomAuthFailed,
                            "Room auth tag rotation denied",
                        ),
                    )
                    .await;
                }
                RotationOutcome::AlreadyApplied => {
                    let _ = send_frame(
                        socket,
                        &RoomRelayFrame::RoomAuthRotated {
                            room_id,
                            new_auth_tag,
                            rotation_seq,
                        },
                    )
                    .await;
                }
                RotationOutcome::Applied(evicted_peers) => {
                    for target in evicted_peers {
                        target.trigger_close_once(close_code::POLICY, "room_auth_tag_rotated");
                    }
                    let _ = send_frame(
                        socket,
                        &RoomRelayFrame::RoomAuthRotated {
                            room_id,
                            new_auth_tag,
                            rotation_seq,
                        },
                    )
                    .await;
                }
            }
        }
        RoomRelayFrame::Unsubscribe { room_id } => {
            if subscribed_rooms.remove(&room_id) {
                cleanup_room_subscription(state, &room_id, device_id, conn_id);
            }
        }
        RoomRelayFrame::RoomEvent {
            room_id,
            envelope,
            ..
        } => {
            if !subscribed_rooms.contains(&room_id) {
                let _ = send_frame(
                    socket,
                    &RoomRelayFrame::error(
                        RoomRelayErrorCode::NotSubscribed,
                        "Subscribe to room before publishing events",
                    ),
                )
                .await;
                return;
            }
            let raw_env: Arc<str> = match serde_json::to_string(&envelope) {
                Ok(s) => Arc::from(s),
                Err(err) => {
                    let _ = send_frame(
                        socket,
                        &RoomRelayFrame::error(
                            RoomRelayErrorCode::InvalidFrame,
                            format!("Failed to serialize envelope: {err}"),
                        ),
                    )
                    .await;
                    return;
                }
            };

            let hub = state.room_hub();
            let Some(room_entry) = hub.rooms.get(&room_id) else {
                subscribed_rooms.remove(&room_id);
                let _ = send_frame(
                    socket,
                    &RoomRelayFrame::error(
                        RoomRelayErrorCode::RoomAuthFailed,
                        "Room subscription is no longer valid",
                    ),
                )
                .await;
                return;
            };
            let publish_res = {
                let mut slot = room_entry.lock().unwrap_or_else(|e| e.into_inner());
                // Per-frame live authorization, conn_id, revocation, and grace-only check (P0-R08).
                if !slot.verify_live_subscriber(device_id, conn_id, true) {
                    None
                } else {
                    let seq = if hub.spool_enabled {
                        slot.push_spool(
                            Arc::clone(&raw_env),
                            hub.spool_max_bytes_per_room,
                            hub.max_spool_entries_per_room,
                            hub.spool_ttl,
                            &hub.total_spool_bytes,
                            hub.max_total_spool_bytes,
                        )
                    } else {
                        slot.last_activity = Instant::now();
                        let s = slot.next_spool_seq;
                        slot.next_spool_seq = slot.next_spool_seq.saturating_add(1);
                        s
                    };
                    let targets: Vec<PeerTarget> = slot
                        .subscribers
                        .iter()
                        .filter(|(peer_id, sub)| peer_id.as_str() != device_id && !sub.grace_only)
                        .map(|(_, sub)| sub.target.clone())
                        .collect();
                    Some((seq, targets))
                }
            };
            drop(room_entry);

            let Some((seq, fanout_targets)) = publish_res else {
                subscribed_rooms.remove(&room_id);
                let _ = send_frame(
                    socket,
                    &RoomRelayFrame::error(
                        RoomRelayErrorCode::RoomAuthFailed,
                        "Publishing events is not authorized on this subscription",
                    ),
                )
                .await;
                return;
            };

            if !fanout_targets.is_empty() {
                let shared_frame: Arc<str> =
                    Arc::from(build_room_event_frame_json(&room_id, seq, &raw_env));
                for target in &fanout_targets {
                    let _ = send_shared_or_backpressure(target, &shared_frame, hub);
                }
            }
        }
        RoomRelayFrame::DirectSignal {
            room_id,
            target_device_id,
            payload,
            ..
        } => {
            if !subscribed_rooms.contains(&room_id) {
                let _ = send_frame(
                    socket,
                    &RoomRelayFrame::error(
                        RoomRelayErrorCode::NotSubscribed,
                        "Subscribe to room before sending direct signals",
                    ),
                )
                .await;
                return;
            }
            let hub = state.room_hub();
            let Some(room_entry) = hub.rooms.get(&room_id) else {
                subscribed_rooms.remove(&room_id);
                let _ = send_frame(
                    socket,
                    &RoomRelayFrame::error(
                        RoomRelayErrorCode::RoomAuthFailed,
                        "Room subscription is no longer valid",
                    ),
                )
                .await;
                return;
            };
            let signal_res: Option<Vec<PeerTarget>> = {
                let slot = room_entry.lock().unwrap_or_else(|e| e.into_inner());
                // Per-frame verification of live conn_id & revocation (grace_only MAY send DirectSignal for key recovery).
                if !slot.verify_live_subscriber(device_id, conn_id, false) {
                    None
                } else {
                    let targets = match target_device_id.as_deref() {
                        Some(target) => slot
                            .subscribers
                            .get(target)
                            .map(|sub| vec![sub.target.clone()])
                            .unwrap_or_default(),
                        None => slot
                            .subscribers
                            .iter()
                            .filter(|(peer_id, _)| peer_id.as_str() != device_id)
                            .map(|(_, sub)| sub.target.clone())
                            .collect(),
                    };
                    Some(targets)
                }
            };
            drop(room_entry);

            let Some(targets) = signal_res else {
                subscribed_rooms.remove(&room_id);
                let _ = send_frame(
                    socket,
                    &RoomRelayFrame::error(
                        RoomRelayErrorCode::RoomAuthFailed,
                        "Direct signal denied for revoked or replaced subscription",
                    ),
                )
                .await;
                return;
            };

            if targets.is_empty() && target_device_id.is_some() {
                let _ = send_frame(
                    socket,
                    &RoomRelayFrame::error(
                        RoomRelayErrorCode::PeerOffline,
                        "Target peer is not currently online in this room",
                    ),
                )
                .await;
                return;
            }

            let outbound = RoomRelayFrame::DirectSignal {
                room_id,
                target_device_id,
                from_device_id: Some(device_id.to_string()),
                payload,
            };
            fanout_frame(&targets, &outbound, hub);
        }
        RoomRelayFrame::Presence {
            room_id, payload, ..
        } => {
            if !subscribed_rooms.contains(&room_id) {
                return;
            }
            let hub = state.room_hub();
            let Some(room_entry) = hub.rooms.get(&room_id) else {
                subscribed_rooms.remove(&room_id);
                return;
            };
            let targets: Option<Vec<PeerTarget>> = {
                let mut slot = room_entry.lock().unwrap_or_else(|e| e.into_inner());
                if !slot.verify_live_subscriber(device_id, conn_id, false) {
                    None
                } else {
                    if let Some(sub) = slot.subscribers.get_mut(device_id) {
                        sub.presence = payload.clone();
                    }
                    Some(
                        slot.subscribers
                            .iter()
                            .filter(|(peer_id, _)| peer_id.as_str() != device_id)
                            .map(|(_, sub)| sub.target.clone())
                            .collect(),
                    )
                }
            };
            drop(room_entry);
            let Some(targets) = targets else {
                subscribed_rooms.remove(&room_id);
                return;
            };
            let notice = RoomRelayFrame::Presence {
                room_id,
                device_id: device_id.to_string(),
                online: true,
                payload,
            };
            fanout_frame(&targets, &notice, hub);
        }
        RoomRelayFrame::Ping => {
            let _ = send_frame(socket, &RoomRelayFrame::Pong).await;
        }
        RoomRelayFrame::Pong => {}
        _ => {
            let _ = send_frame(
                socket,
                &RoomRelayFrame::error(
                    RoomRelayErrorCode::InvalidFrame,
                    "Unsupported client frame on /v2/room",
                ),
            )
            .await;
        }
    }
}

fn cleanup_room_subscription(
    state: &RelayState,
    room_id: &str,
    device_id: &str,
    conn_id: u64,
) {
    let hub = state.room_hub();
    let fanout_targets = if let Some(room_entry) = hub.rooms.get(room_id) {
        let mut slot = room_entry.lock().unwrap_or_else(|e| e.into_inner());
        let removed = slot
            .subscribers
            .get(device_id)
            .is_some_and(|sub| sub.conn_id == conn_id);
        if removed {
            slot.subscribers.remove(device_id);
            slot.last_activity = Instant::now();
            slot.subscribers
                .values()
                .map(|sub| sub.target.clone())
                .collect::<Vec<_>>()
        } else {
            Vec::new()
        }
    } else {
        Vec::new()
    };

    if !fanout_targets.is_empty() {
        let notice = RoomRelayFrame::Presence {
            room_id: room_id.to_string(),
            device_id: device_id.to_string(),
            online: false,
            payload: None,
        };
        fanout_frame(&fanout_targets, &notice, hub);
    }

    // Never discard authorization / revocation / rotation state merely because subscribers and
    // spool are empty (P0-R08); only reclaim stateless rooms immediately, leaving rotated rooms
    // for TTL-bounded cleanup in `sweep_expired()`.
    let removed = hub.rooms.remove_if(room_id, |_, slot_mutex| {
        let mut slot = slot_mutex.lock().unwrap_or_else(|e| e.into_inner());
        let freed = slot.evict_expired(hub.spool_ttl);
        if freed > 0 {
            hub.total_spool_bytes.fetch_sub(freed, Ordering::Relaxed);
        }
        slot.subscribers.is_empty()
            && slot.spool.is_empty()
            && slot.rotation_seq == 0
            && slot.revoked_device_ids.is_empty()
            && slot.grace_auth_tags.is_empty()
    });
    if removed.is_some() {
        hub.release_room_slot();
    }
}
