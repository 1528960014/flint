//! Stateless, zero-database blind WebSocket relay for Flint Mobile v1 (`flint-relay`).
//!
//! Endpoints:
//! - `GET /healthz`
//! - `GET /v1/tunnel?role=host|client&id=<b64u>&target=<b64u>`
//! - `GET /v2/room?id=<b64u>`

pub mod room_v2;

use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc,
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
    routing::get,
    Json, Router,
};
use dashmap::DashMap;
use flint_collab_protocol::{DEFAULT_ROOM_SPOOL_MAX_BYTES, DEFAULT_ROOM_SPOOL_TTL_SECS};
use flint_mobile_protocol::{
    random_b64u, validate_device_id, verify_relay_auth, RelayErrorCode, RelayFrame,
    RelayHealthResponse, RelayRole, MAX_WS_MESSAGE_BYTES, PROTOCOL_VERSION,
    RELAY_IDLE_TIMEOUT_SECS, RELAY_PING_INTERVAL_SECS,
};
use serde::Deserialize;
use serde_json::Value;
use tokio::{
    net::TcpListener,
    sync::mpsc,
    time::{Instant, MissedTickBehavior},
};
use tracing::{debug, info, warn};

/// Runtime configuration for `flint-relay`.
#[derive(Debug, Clone)]
pub struct RelayConfig {
    /// Maximum WebSocket frame/message size in bytes (default: 2 MiB).
    pub max_message_bytes: usize,
    /// Interval between server-initiated WebSocket ping frames (default: 25s).
    pub ping_interval: Duration,
    /// Idle timeout before closing an unresponsive socket (default: 90s).
    pub idle_timeout: Duration,
    /// Timeout waiting for `relay_auth` after sending `relay_challenge` (default: 15s).
    pub auth_timeout: Duration,
    /// Per-connection bounded outbound queue capacity (default: 256).
    pub outbound_queue_capacity: usize,
    /// Enable bounded encrypted ciphertext ring buffer on `/v2/room` (default: true).
    pub room_spool_enabled: bool,
    /// Maximum buffered ciphertext bytes per room when spool is enabled (default: 16 MiB).
    pub room_spool_max_bytes_per_room: usize,
    /// Maximum TTL for buffered encrypted room envelopes (default: 72 hours).
    pub room_spool_ttl: Duration,
    /// Global maximum number of concurrent rooms tracked in memory (default: 1024, P1-11).
    pub room_max_rooms: usize,
    /// Global maximum total spool memory across all rooms (default: 256 MiB, P1-11).
    pub room_spool_max_total_bytes: usize,
    /// Maximum rooms a single WebSocket connection may subscribe to (default: 64, P1-11).
    pub room_max_subscriptions_per_conn: usize,
    /// Maximum buffered spool entries per room (default: 4096, P1-11).
    pub room_max_spool_entries_per_room: usize,
    /// Periodic TTL sweep interval for `/v2/room` (default: 60s, P1-R08).
    pub room_sweep_interval: Duration,
    /// Expiry window for rotated previous `room_auth_tag` grace recovery (default: 300s, P0-R08).
    pub room_grace_ttl: Duration,
    /// Global in-flight outbound/replay byte budget across `/v2/room` connections (default: 64 MiB, P1-R09).
    pub room_max_inflight_bytes: usize,
}

impl Default for RelayConfig {
    fn default() -> Self {
        Self {
            max_message_bytes: MAX_WS_MESSAGE_BYTES,
            ping_interval: Duration::from_secs(RELAY_PING_INTERVAL_SECS),
            idle_timeout: Duration::from_secs(RELAY_IDLE_TIMEOUT_SECS),
            auth_timeout: Duration::from_secs(15),
            outbound_queue_capacity: 256,
            room_spool_enabled: true,
            room_spool_max_bytes_per_room: DEFAULT_ROOM_SPOOL_MAX_BYTES,
            room_spool_ttl: Duration::from_secs(DEFAULT_ROOM_SPOOL_TTL_SECS),
            room_max_rooms: 1024,
            room_spool_max_total_bytes: 256 * 1024 * 1024,
            room_max_subscriptions_per_conn: 64,
            room_max_spool_entries_per_room: 4096,
            room_sweep_interval: Duration::from_secs(60),
            room_grace_ttl: Duration::from_secs(300),
            room_max_inflight_bytes: 64 * 1024 * 1024,
        }
    }
}

#[derive(Debug)]
enum OutboundMsg {
    Text(String),
    Close { code: u16, reason: String },
}

#[derive(Debug, Clone)]
struct HostHandle {
    conn_id: u64,
    tx: mpsc::Sender<OutboundMsg>,
}

#[derive(Debug, Clone)]
struct ClientHandle {
    conn_id: u64,
    target_host_id: String,
    tx: mpsc::Sender<OutboundMsg>,
}

struct RelayStateInner {
    hosts: DashMap<String, HostHandle>,
    clients: DashMap<String, ClientHandle>,
    rooms: room_v2::RoomRelayHub,
    next_conn_id: AtomicU64,
    config: RelayConfig,
}

/// Shared in-memory connection table for `flint-relay`.
#[derive(Clone)]
pub struct RelayState {
    inner: Arc<RelayStateInner>,
}

impl Default for RelayState {
    fn default() -> Self {
        Self::new()
    }
}

impl RelayState {
    /// Create a new relay state with default protocol limits.
    pub fn new() -> Self {
        Self::with_config(RelayConfig::default())
    }

    /// Create a new relay state with custom configuration.
    pub fn with_config(config: RelayConfig) -> Self {
        let rooms = room_v2::RoomRelayHub::with_full_limits(
            config.room_spool_enabled,
            config.room_spool_max_bytes_per_room,
            config.room_spool_ttl,
            config.room_max_rooms,
            config.room_spool_max_total_bytes,
            config.room_max_subscriptions_per_conn,
            config.room_max_spool_entries_per_room,
            config.room_grace_ttl,
            config.room_max_inflight_bytes,
        );
        Self {
            inner: Arc::new(RelayStateInner {
                hosts: DashMap::new(),
                clients: DashMap::new(),
                rooms,
                next_conn_id: AtomicU64::new(1),
                config,
            }),
        }
    }

    /// Borrow the `/v2/room` hub for observability and zero-plaintext tests.
    pub fn room_hub(&self) -> &room_v2::RoomRelayHub {
        &self.inner.rooms
    }

    /// Current number of authenticated online hosts.
    pub fn hosts_online(&self) -> usize {
        self.inner.hosts.len()
    }

    /// Current number of authenticated online clients.
    pub fn clients_online(&self) -> usize {
        self.inner.clients.len()
    }

    /// Borrow the active relay configuration.
    pub fn config(&self) -> &RelayConfig {
        &self.inner.config
    }

    fn next_conn_id(&self) -> u64 {
        self.inner.next_conn_id.fetch_add(1, Ordering::Relaxed)
    }
}

#[derive(Debug, Deserialize)]
struct TunnelQuery {
    role: RelayRole,
    id: String,
    #[serde(default)]
    target: Option<String>,
}

/// Build the embeddable Axum router exposing `/healthz`, `/v1/tunnel`, and `/v2/room`.
pub fn build_router(state: RelayState) -> Router {
    Router::new()
        .route("/healthz", get(healthz_handler))
        .route("/v1/tunnel", get(tunnel_handler))
        .route("/v2/room", get(room_v2::room_handler))
        .with_state(state)
}

/// Serve the relay router on an already-bound `TcpListener` with graceful shutdown and
/// unified periodic TTL sweeper lifecycle (shared by CLI `main.rs`, embedded hosts, and tests, P1-R08).
pub async fn serve_with_shutdown<F>(
    listener: TcpListener,
    state: RelayState,
    shutdown: F,
) -> Result<(), std::io::Error>
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    let sweep_interval = state
        .config()
        .room_sweep_interval
        .max(Duration::from_millis(20));
    let sweep_state = state.clone();
    let sweeper = tokio::spawn(async move {
        let mut interval = tokio::time::interval(sweep_interval);
        interval.set_missed_tick_behavior(MissedTickBehavior::Delay);
        interval.tick().await;
        loop {
            interval.tick().await;
            sweep_state.room_hub().sweep_expired();
        }
    });
    let app = build_router(state);
    let res = axum::serve(listener, app)
        .with_graceful_shutdown(shutdown)
        .await;
    sweeper.abort();
    res
}

/// Serve the relay router on an already-bound `TcpListener` (supports `127.0.0.1:0` in tests).
pub async fn serve(listener: TcpListener, state: RelayState) -> Result<(), std::io::Error> {
    serve_with_shutdown(listener, state, std::future::pending()).await
}

async fn healthz_handler(State(state): State<RelayState>) -> Json<RelayHealthResponse> {
    Json(RelayHealthResponse {
        ok: true,
        version: PROTOCOL_VERSION.to_string(),
        hosts_online: state.hosts_online(),
        clients_online: state.clients_online(),
    })
}

async fn tunnel_handler(
    ws: WebSocketUpgrade,
    Query(query): Query<TunnelQuery>,
    State(state): State<RelayState>,
) -> Response {
    if let Err(err) = validate_device_id(&query.id) {
        return (
            StatusCode::BAD_REQUEST,
            Json(RelayFrame::error(
                RelayErrorCode::BadRequest,
                format!("Invalid device id: {err}"),
            )),
        )
            .into_response();
    }

    let target_host_id = match query.role {
        RelayRole::Host => None,
        RelayRole::Client => match query.target {
            Some(target) => {
                if let Err(err) = validate_device_id(&target) {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(RelayFrame::error(
                            RelayErrorCode::BadRequest,
                            format!("Invalid target host id: {err}"),
                        )),
                    )
                        .into_response();
                }
                Some(target)
            }
            None => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(RelayFrame::error(
                        RelayErrorCode::BadRequest,
                        "Client connections require 'target' host id",
                    )),
                )
                    .into_response();
            }
        },
    };

    let max_bytes = state.inner.config.max_message_bytes;
    let role = query.role;
    let peer_id = query.id;

    ws.max_message_size(max_bytes)
        .max_frame_size(max_bytes)
        .on_upgrade(move |socket| async move {
            handle_socket(socket, state, role, peer_id, target_host_id).await;
        })
}

async fn send_relay_frame(socket: &mut WebSocket, frame: &RelayFrame) -> bool {
    match serde_json::to_string(frame) {
        Ok(text) => socket.send(Message::Text(text.into())).await.is_ok(),
        Err(err) => {
            warn!("Failed to serialize relay frame: {err}");
            false
        }
    }
}

async fn close_with_error(
    socket: &mut WebSocket,
    code: RelayErrorCode,
    message: impl Into<String>,
    ws_code: u16,
    ws_reason: &'static str,
) {
    let _ = send_relay_frame(socket, &RelayFrame::error(code, message)).await;
    let _ = socket
        .send(Message::Close(Some(CloseFrame {
            code: ws_code,
            reason: ws_reason.into(),
        })))
        .await;
}

fn try_send_frame(tx: &mpsc::Sender<OutboundMsg>, frame: &RelayFrame) -> bool {
    match serde_json::to_string(frame) {
        Ok(text) => tx.try_send(OutboundMsg::Text(text)).is_ok(),
        Err(_) => false,
    }
}

async fn authenticate_peer(
    socket: &mut WebSocket,
    role: RelayRole,
    peer_id: &str,
    auth_timeout: Duration,
) -> Result<(), String> {
    let challenge = random_b64u::<32>();
    if !send_relay_frame(
        socket,
        &RelayFrame::Challenge {
            challenge: challenge.clone(),
        },
    )
    .await
    {
        return Err("Failed to send relay_challenge".to_string());
    }

    let deadline = Instant::now() + auth_timeout;
    loop {
        let now = Instant::now();
        if now >= deadline {
            return Err("Authentication timed out".to_string());
        }
        let remaining = deadline - now;
        let next_msg = match tokio::time::timeout(remaining, socket.recv()).await {
            Ok(Some(Ok(msg))) => msg,
            Ok(Some(Err(err))) => return Err(format!("WebSocket error during auth: {err}")),
            Ok(None) => return Err("Peer closed connection before auth".to_string()),
            Err(_) => return Err("Authentication timed out".to_string()),
        };

        match next_msg {
            Message::Text(text) => {
                let parsed: RelayFrame = serde_json::from_str(text.as_str())
                    .map_err(|err| format!("Invalid relay_auth JSON: {err}"))?;
                match parsed {
                    RelayFrame::Auth { sig } => {
                        verify_relay_auth(role, peer_id, &challenge, &sig)
                            .map_err(|_| "Invalid Ed25519 signature".to_string())?;
                        return Ok(());
                    }
                    _ => return Err("Expected relay_auth frame".to_string()),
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

async fn handle_socket(
    mut socket: WebSocket,
    state: RelayState,
    role: RelayRole,
    peer_id: String,
    target_host_id: Option<String>,
) {
    let config = state.inner.config.clone();

    if let Err(reason) = authenticate_peer(&mut socket, role, &peer_id, config.auth_timeout).await {
        debug!(role = %role, peer_id = %peer_id, reason = %reason, "Relay auth failed");
        close_with_error(
            &mut socket,
            RelayErrorCode::AuthFailed,
            reason,
            close_code::POLICY,
            "auth_failed",
        )
        .await;
        return;
    }

    let conn_id = state.next_conn_id();
    let (out_tx, mut out_rx) = mpsc::channel::<OutboundMsg>(config.outbound_queue_capacity);

    match role {
        RelayRole::Host => {
            if let Some(prev) = state.inner.hosts.insert(
                peer_id.clone(),
                HostHandle {
                    conn_id,
                    tx: out_tx.clone(),
                },
            ) {
                debug!(host_id = %peer_id, old_conn_id = prev.conn_id, new_conn_id = conn_id, "Replacing previous host connection");
                let _ = prev.tx.try_send(OutboundMsg::Close {
                    code: close_code::NORMAL,
                    reason: "replaced_by_new_connection".to_string(),
                });
            }

            let matching_clients: Vec<(String, mpsc::Sender<OutboundMsg>)> = state
                .inner
                .clients
                .iter()
                .filter(|entry| entry.value().target_host_id == peer_id)
                .map(|entry| (entry.key().clone(), entry.value().tx.clone()))
                .collect();

            let peer_online = !matching_clients.is_empty();
            if !send_relay_frame(&mut socket, &RelayFrame::Ready { peer_online }).await {
                cleanup_host(&state, &peer_id, conn_id);
                return;
            }

            info!(host_id = %peer_id, conn_id, matching_clients = matching_clients.len(), "Host authenticated on relay");

            let host_online_notice = RelayFrame::PeerStatus {
                peer_id: peer_id.clone(),
                online: true,
            };
            for (client_id, client_tx) in matching_clients {
                let _ = try_send_frame(&client_tx, &host_online_notice);
                let _ = send_relay_frame(
                    &mut socket,
                    &RelayFrame::PeerStatus {
                        peer_id: client_id,
                        online: true,
                    },
                )
                .await;
            }
        }
        RelayRole::Client => {
            let target = match target_host_id.as_ref() {
                Some(t) => t.clone(),
                None => return,
            };

            if let Some(prev) = state.inner.clients.insert(
                peer_id.clone(),
                ClientHandle {
                    conn_id,
                    target_host_id: target.clone(),
                    tx: out_tx.clone(),
                },
            ) {
                debug!(client_id = %peer_id, old_conn_id = prev.conn_id, new_conn_id = conn_id, "Replacing previous client connection");
                let _ = prev.tx.try_send(OutboundMsg::Close {
                    code: close_code::NORMAL,
                    reason: "replaced_by_new_connection".to_string(),
                });
            }

            let host_tx = state.inner.hosts.get(&target).map(|h| h.tx.clone());
            let peer_online = host_tx.is_some();

            if !send_relay_frame(&mut socket, &RelayFrame::Ready { peer_online }).await {
                cleanup_client(&state, &peer_id, &target, conn_id);
                return;
            }

            info!(client_id = %peer_id, target_host_id = %target, conn_id, peer_online, "Client authenticated on relay");

            if let Some(host_tx) = host_tx {
                let _ = try_send_frame(
                    &host_tx,
                    &RelayFrame::PeerStatus {
                        peer_id: peer_id.clone(),
                        online: true,
                    },
                );
            }
        }
    }

    // Main forwarding & keepalive loop
    let mut ping_interval = tokio::time::interval(config.ping_interval);
    ping_interval.set_missed_tick_behavior(MissedTickBehavior::Delay);
    ping_interval.tick().await; // skip immediate tick
    let mut last_activity = Instant::now();

    loop {
        tokio::select! {
            maybe_out = out_rx.recv() => {
                match maybe_out {
                    Some(OutboundMsg::Text(text)) => {
                        if socket.send(Message::Text(text.into())).await.is_err() {
                            break;
                        }
                    }
                    Some(OutboundMsg::Close { code, reason }) => {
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
                            let _ = send_relay_frame(
                                &mut socket,
                                &RelayFrame::error(
                                    RelayErrorCode::FrameTooLarge,
                                    format!("Frame exceeds maximum size of {} bytes", config.max_message_bytes),
                                ),
                            ).await;
                            continue;
                        }

                        match role {
                            RelayRole::Client => {
                                if let Some(target) = target_host_id.as_deref() {
                                    handle_client_text(&mut socket, &state, &peer_id, target, raw).await;
                                }
                            }
                            RelayRole::Host => {
                                handle_host_text(&mut socket, &state, &peer_id, raw).await;
                            }
                        }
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
                        let _ = send_relay_frame(
                            &mut socket,
                            &RelayFrame::error(
                                RelayErrorCode::InvalidFrame,
                                "Binary frames are not supported; send UTF-8 JSON text frames",
                            ),
                        ).await;
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                }
            }
            _ = ping_interval.tick() => {
                if last_activity.elapsed() >= config.idle_timeout {
                    debug!(role = %role, peer_id = %peer_id, conn_id, "Closing idle relay connection");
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

    match role {
        RelayRole::Host => cleanup_host(&state, &peer_id, conn_id),
        RelayRole::Client => {
            if let Some(target) = target_host_id.as_deref() {
                cleanup_client(&state, &peer_id, target, conn_id);
            }
        }
    }
}

async fn handle_client_text(
    socket: &mut WebSocket,
    state: &RelayState,
    client_id: &str,
    target_host_id: &str,
    raw: &str,
) {
    let value: Value = match serde_json::from_str(raw) {
        Ok(v) => v,
        Err(err) => {
            let _ = send_relay_frame(
                socket,
                &RelayFrame::error(
                    RelayErrorCode::InvalidFrame,
                    format!("Invalid JSON frame: {err}"),
                ),
            )
            .await;
            return;
        }
    };

    let host_tx = state.inner.hosts.get(target_host_id).map(|h| h.tx.clone());
    match host_tx {
        Some(tx) => {
            let wrapped = RelayFrame::forward_from_client(client_id, value);
            if !try_send_frame(&tx, &wrapped) {
                let _ = send_relay_frame(
                    socket,
                    &RelayFrame::error(RelayErrorCode::HostOffline, "Target host is offline"),
                )
                .await;
            }
        }
        None => {
            let _ = send_relay_frame(
                socket,
                &RelayFrame::error(RelayErrorCode::HostOffline, "Target host is offline"),
            )
            .await;
        }
    }
}

async fn handle_host_text(socket: &mut WebSocket, state: &RelayState, host_id: &str, raw: &str) {
    let parsed: RelayFrame = match serde_json::from_str(raw) {
        Ok(frame) => frame,
        Err(err) => {
            let _ = send_relay_frame(
                socket,
                &RelayFrame::error(
                    RelayErrorCode::InvalidFrame,
                    format!("Invalid host relay frame: {err}"),
                ),
            )
            .await;
            return;
        }
    };

    match parsed {
        RelayFrame::Forward {
            to: Some(client_id),
            frame,
            ..
        } => {
            let client_tx = state.inner.clients.get(&client_id).and_then(|entry| {
                if entry.value().target_host_id == host_id {
                    Some(entry.value().tx.clone())
                } else {
                    None
                }
            });

            match client_tx {
                Some(tx) => match serde_json::to_string(&frame) {
                    Ok(raw_frame) => {
                        if tx.try_send(OutboundMsg::Text(raw_frame)).is_err() {
                            let _ = send_relay_frame(
                                socket,
                                &RelayFrame::error(
                                    RelayErrorCode::ClientOffline,
                                    "Target client is offline",
                                ),
                            )
                            .await;
                        }
                    }
                    Err(err) => {
                        let _ = send_relay_frame(
                            socket,
                            &RelayFrame::error(
                                RelayErrorCode::InvalidFrame,
                                format!("Failed to serialize inner frame: {err}"),
                            ),
                        )
                        .await;
                    }
                },
                None => {
                    let _ = send_relay_frame(
                        socket,
                        &RelayFrame::error(
                            RelayErrorCode::ClientOffline,
                            "Target client is offline",
                        ),
                    )
                    .await;
                }
            }
        }
        _ => {
            let _ = send_relay_frame(
                socket,
                &RelayFrame::error(
                    RelayErrorCode::InvalidFrame,
                    "Host must send relay_fwd frames with 'to' and 'frame'",
                ),
            )
            .await;
        }
    }
}

fn cleanup_host(state: &RelayState, host_id: &str, conn_id: u64) {
    let removed = state
        .inner
        .hosts
        .remove_if(host_id, |_, handle| handle.conn_id == conn_id)
        .is_some();

    if removed {
        info!(host_id = %host_id, conn_id, "Host disconnected from relay");
        let notice = RelayFrame::PeerStatus {
            peer_id: host_id.to_string(),
            online: false,
        };
        let clients: Vec<mpsc::Sender<OutboundMsg>> = state
            .inner
            .clients
            .iter()
            .filter(|entry| entry.value().target_host_id == host_id)
            .map(|entry| entry.value().tx.clone())
            .collect();
        for tx in clients {
            let _ = try_send_frame(&tx, &notice);
        }
    }
}

fn cleanup_client(state: &RelayState, client_id: &str, target_host_id: &str, conn_id: u64) {
    let removed = state
        .inner
        .clients
        .remove_if(client_id, |_, handle| handle.conn_id == conn_id)
        .is_some();

    if removed {
        info!(client_id = %client_id, target_host_id = %target_host_id, conn_id, "Client disconnected from relay");
        if let Some(host) = state.inner.hosts.get(target_host_id) {
            let _ = try_send_frame(
                &host.tx,
                &RelayFrame::PeerStatus {
                    peer_id: client_id.to_string(),
                    online: false,
                },
            );
        }
    }
}
