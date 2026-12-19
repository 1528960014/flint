//! Dual-mode transport runtimes for `mobile_gateway`:
//! - L1 LAN Direct WebSocket (`axum` on `0.0.0.0:<lanPort>`, path `/mobile/v1`)
//! - L2 Relay Outbound Tunnel (`tokio-tungstenite` to `<relayUrl>?role=host&id=<hostId>`)

use std::collections::{BTreeSet, HashMap};
use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::{
    body::Bytes,
    extract::{
        ws::{close_code, CloseFrame, Message as AxumWsMsg, WebSocket, WebSocketUpgrade},
        State,
    },
    response::IntoResponse,
    routing::get,
    Router,
};
use flint_mobile_protocol::{
    sign_relay_auth, AuthErrorCode, AuthErrorFrame, ProtocolFrame, RelayFrame, RelayRole,
    MAX_WS_MESSAGE_BYTES, RELAY_PING_INTERVAL_SECS,
};
use futures_util::{SinkExt, StreamExt};
use tokio::{
    net::TcpListener,
    sync::{mpsc, watch},
    task::JoinHandle,
    time::MissedTickBehavior,
};
use tokio_tungstenite::{connect_async, tungstenite::Message as TungMsg};

use crate::mobile_gateway::{
    session::{
        handle_auth_hello, handle_authenticated_frame, handle_pair_init, AuthenticatedSession,
        ClientOutbound, ClientTransportKind,
    },
    MobileGatewayManager,
};
use crate::{DaemonEventBus, DaemonRouter};

const MAX_QR_LAN_URLS: usize = 8;

fn is_virtual_container_interface(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [
        "docker", "br-", "veth", "virbr", "cni", "flannel", "kube", "podman", "cali", "tunl",
    ]
    .iter()
    .any(|prefix| lower.starts_with(prefix))
}

/// Discover LAN WebSocket URLs (`ws://<ipv4>:<port>/mobile/v1`) for QR code generation.
/// Prioritizes the primary outbound LAN address and non-virtual interfaces, and caps
/// the list so pairing QR codes remain scannable even on multi-NIC / container hosts.
pub(crate) fn discover_lan_urls(port: u16) -> Vec<String> {
    if port == 0 {
        return Vec::new();
    }
    let mut ordered = Vec::new();
    let mut seen = BTreeSet::new();
    let push_ip = |v4: std::net::Ipv4Addr,
                   ordered: &mut Vec<std::net::Ipv4Addr>,
                   seen: &mut BTreeSet<std::net::Ipv4Addr>| {
        if !v4.is_loopback() && !v4.is_link_local() && !v4.is_unspecified() && seen.insert(v4) {
            ordered.push(v4);
        }
    };

    if let Ok(IpAddr::V4(v4)) = local_ip_address::local_ip() {
        push_ip(v4, &mut ordered, &mut seen);
    }

    let mut primary_ifaces = BTreeSet::new();
    let mut secondary_ifaces = BTreeSet::new();
    if let Ok(ifaces) = local_ip_address::list_afinet_netifas() {
        for (name, ip) in ifaces {
            if let IpAddr::V4(v4) = ip {
                if !v4.is_loopback() && !v4.is_link_local() && !v4.is_unspecified() {
                    if is_virtual_container_interface(&name) {
                        secondary_ifaces.insert(v4);
                    } else {
                        primary_ifaces.insert(v4);
                    }
                }
            }
        }
    }
    for v4 in primary_ifaces {
        push_ip(v4, &mut ordered, &mut seen);
    }
    if ordered.is_empty() {
        for v4 in secondary_ifaces {
            push_ip(v4, &mut ordered, &mut seen);
        }
    }
    if ordered.is_empty() {
        return vec![format!("ws://127.0.0.1:{port}/mobile/v1")];
    }
    ordered
        .into_iter()
        .take(MAX_QR_LAN_URLS)
        .map(|ip| format!("ws://{ip}:{port}/mobile/v1"))
        .collect()
}

// ============================================================================
// L1: LAN Direct WebSocket Server (axum)
// ============================================================================

#[derive(Clone)]
struct LanServerState {
    gateway: Arc<MobileGatewayManager>,
    router: Arc<DaemonRouter>,
    events: DaemonEventBus,
    shutdown_rx: watch::Receiver<bool>,
}

pub(crate) struct LanServerHandle {
    pub bound_port: u16,
    shutdown_tx: watch::Sender<bool>,
    task: JoinHandle<()>,
}

impl LanServerHandle {
    pub(crate) async fn stop(self) {
        let _ = self.shutdown_tx.send(true);
        let _ = tokio::time::timeout(Duration::from_secs(2), self.task).await;
    }
}

/// Bind `0.0.0.0:<port>` and start serving `/mobile/v1` WebSockets.
pub(crate) async fn start_lan_server(
    port: u16,
    gateway: Arc<MobileGatewayManager>,
    router: Arc<DaemonRouter>,
    events: DaemonEventBus,
) -> Result<LanServerHandle, String> {
    let listener = TcpListener::bind(("0.0.0.0", port))
        .await
        .map_err(|err| format!("Failed to bind mobile LAN listener on 0.0.0.0:{port}: {err}"))?;
    let bound_port = listener
        .local_addr()
        .map_err(|err| format!("Failed to inspect bound LAN port: {err}"))?
        .port();

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let mut serve_shutdown = shutdown_rx.clone();

    let state = LanServerState {
        gateway,
        router,
        events,
        shutdown_rx,
    };

    let app = Router::new()
        .route("/mobile/v1", get(lan_ws_handler))
        .with_state(state);

    let task = tokio::spawn(async move {
        let server = axum::serve(listener, app).with_graceful_shutdown(async move {
            let _ = serve_shutdown.wait_for(|v| *v).await;
        });
        if let Err(err) = server.await {
            log::warn!("Mobile LAN WebSocket server exited with error: {err}");
        }
    });

    Ok(LanServerHandle {
        bound_port,
        shutdown_tx,
        task,
    })
}

async fn lan_ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<LanServerState>,
) -> impl IntoResponse {
    ws.max_message_size(MAX_WS_MESSAGE_BYTES)
        .max_frame_size(MAX_WS_MESSAGE_BYTES)
        .on_upgrade(move |socket| async move {
            handle_lan_socket(socket, state).await;
        })
}

async fn send_axum_protocol_frame(socket: &mut WebSocket, frame: &ProtocolFrame) -> bool {
    match serde_json::to_string(frame) {
        Ok(text) => socket.send(AxumWsMsg::Text(text.into())).await.is_ok(),
        Err(_) => false,
    }
}

async fn handle_lan_socket(mut socket: WebSocket, state: LanServerState) {
    let (out_tx, mut out_rx) = mpsc::channel::<ClientOutbound>(128);

    // Phase 1: Wait for `pair_init` or `auth_hello`
    let session = match await_lan_handshake(&mut socket, &state.gateway, out_tx.clone()).await {
        Some(sess) => Arc::new(sess),
        None => return,
    };

    // Phase 2: Encrypted RPC + event push loop
    let mut shutdown_rx = state.shutdown_rx.clone();
    let mut ping_interval = tokio::time::interval(Duration::from_secs(RELAY_PING_INTERVAL_SECS));
    ping_interval.set_missed_tick_behavior(MissedTickBehavior::Delay);
    ping_interval.tick().await;

    loop {
        tokio::select! {
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    let _ = socket.send(AxumWsMsg::Close(Some(CloseFrame {
                        code: close_code::NORMAL,
                        reason: "gateway_stopped".into(),
                    }))).await;
                    break;
                }
            }
            maybe_out = out_rx.recv() => {
                match maybe_out {
                    Some(ClientOutbound::Frame(frame)) => {
                        if !send_axum_protocol_frame(&mut socket, &frame).await {
                            break;
                        }
                    }
                    Some(ClientOutbound::Disconnect(reason)) => {
                        let _ = send_axum_protocol_frame(
                            &mut socket,
                            &ProtocolFrame::AuthError(AuthErrorFrame::new(
                                AuthErrorCode::UntrustedDevice,
                                reason,
                            )),
                        ).await;
                        let _ = socket.send(AxumWsMsg::Close(Some(CloseFrame {
                            code: close_code::POLICY,
                            reason: reason.into(),
                        }))).await;
                        break;
                    }
                    None => break,
                }
            }
            maybe_in = socket.recv() => {
                match maybe_in {
                    Some(Ok(AxumWsMsg::Text(text))) => {
                        let Ok(frame) = serde_json::from_str::<ProtocolFrame>(text.as_str()) else {
                            continue;
                        };
                        let gw = Arc::clone(&state.gateway);
                        let router = Arc::clone(&state.router);
                        let events = state.events.clone();
                        let sess = Arc::clone(&session);
                        let reply_tx = out_tx.clone();
                        tokio::spawn(async move {
                            if let Some(reply) =
                                handle_authenticated_frame(&gw, &router, &events, &sess, frame).await
                            {
                                let _ = reply_tx.send(ClientOutbound::Frame(reply)).await;
                            }
                        });
                    }
                    Some(Ok(AxumWsMsg::Ping(payload))) => {
                        if socket.send(AxumWsMsg::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(AxumWsMsg::Pong(_))) => {}
                    Some(Ok(AxumWsMsg::Close(_))) | Some(Err(_)) | None => break,
                    Some(Ok(AxumWsMsg::Binary(_))) => {}
                }
            }
            _ = ping_interval.tick() => {
                if socket.send(AxumWsMsg::Ping(Bytes::new())).await.is_err() {
                    break;
                }
            }
        }
    }

    state
        .gateway
        .unregister_active_client(&session.client_id, session.conn_id);
}

async fn await_lan_handshake(
    socket: &mut WebSocket,
    gateway: &Arc<MobileGatewayManager>,
    out_tx: mpsc::Sender<ClientOutbound>,
) -> Option<AuthenticatedSession> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            let _ = socket
                .send(AxumWsMsg::Close(Some(CloseFrame {
                    code: close_code::POLICY,
                    reason: "handshake_timeout".into(),
                })))
                .await;
            return None;
        }
        let msg = match tokio::time::timeout(deadline - now, socket.recv()).await {
            Ok(Some(Ok(msg))) => msg,
            _ => return None,
        };
        match msg {
            AxumWsMsg::Text(text) => {
                let parsed = match serde_json::from_str::<ProtocolFrame>(text.as_str()) {
                    Ok(f) => f,
                    Err(_) => {
                        let _ = send_axum_protocol_frame(
                            socket,
                            &ProtocolFrame::AuthError(AuthErrorFrame::new(
                                AuthErrorCode::InvalidSignature,
                                "Invalid handshake JSON frame",
                            )),
                        )
                        .await;
                        let _ = socket.send(AxumWsMsg::Close(None)).await;
                        return None;
                    }
                };
                let outcome = match parsed {
                    ProtocolFrame::PairInit(f) => {
                        handle_pair_init(gateway, ClientTransportKind::Lan, f, out_tx, None)
                    }
                    ProtocolFrame::AuthHello(f) => {
                        handle_auth_hello(gateway, ClientTransportKind::Lan, f, out_tx, None)
                    }
                    _ => {
                        let _ = send_axum_protocol_frame(
                            socket,
                            &ProtocolFrame::AuthError(AuthErrorFrame::new(
                                AuthErrorCode::InvalidSignature,
                                "Expected pair_init or auth_hello frame",
                            )),
                        )
                        .await;
                        let _ = socket.send(AxumWsMsg::Close(None)).await;
                        return None;
                    }
                };
                let _ = send_axum_protocol_frame(socket, &outcome.response_frame).await;
                if outcome.authenticated.is_none() {
                    let _ = socket.send(AxumWsMsg::Close(None)).await;
                }
                return outcome.authenticated;
            }
            AxumWsMsg::Ping(payload) => {
                let _ = socket.send(AxumWsMsg::Pong(payload)).await;
            }
            AxumWsMsg::Pong(_) => {}
            _ => return None,
        }
    }
}

// ============================================================================
// L2: Relay Outbound Tunnel Client (tokio-tungstenite)
// ============================================================================

pub(crate) struct RelayClientHandle {
    shutdown_tx: watch::Sender<bool>,
    task: JoinHandle<()>,
}

impl RelayClientHandle {
    pub(crate) async fn stop(self) {
        let _ = self.shutdown_tx.send(true);
        let _ = tokio::time::timeout(Duration::from_secs(3), self.task).await;
    }
}

pub(crate) fn start_relay_client(
    relay_url: String,
    gateway: Arc<MobileGatewayManager>,
    router: Arc<DaemonRouter>,
    events: DaemonEventBus,
) -> RelayClientHandle {
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let task = tokio::spawn(async move {
        run_relay_loop(relay_url, gateway, router, events, shutdown_rx).await;
    });
    RelayClientHandle { shutdown_tx, task }
}

fn build_host_relay_url(base: &str, host_id: &str) -> Result<String, String> {
    let mut parsed =
        url::Url::parse(base.trim()).map_err(|err| format!("Invalid relayUrl '{base}': {err}"))?;
    {
        let mut pairs = parsed.query_pairs_mut();
        pairs.append_pair("role", "host");
        pairs.append_pair("id", host_id);
    }
    Ok(parsed.to_string())
}

enum RelayOutbound {
    Forward {
        to: String,
        frame: ProtocolFrame,
    },
    Kick {
        client_id: String,
        reason: &'static str,
    },
}

async fn run_relay_loop(
    relay_url: String,
    gateway: Arc<MobileGatewayManager>,
    router: Arc<DaemonRouter>,
    events: DaemonEventBus,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    openbitfun_core::service::remote_connect::ensure_rustls_crypto_provider();
    let host_id = gateway.host_id();
    let full_url = match build_host_relay_url(&relay_url, &host_id) {
        Ok(u) => u,
        Err(err) => {
            gateway.set_relay_connected(false, Some(err));
            return;
        }
    };

    let mut backoff_secs = 1u64;

    loop {
        if *shutdown_rx.borrow() {
            break;
        }

        match connect_and_run_relay_once(&full_url, &gateway, &router, &events, &mut shutdown_rx)
            .await
        {
            Ok(()) => {
                backoff_secs = 1;
                if *shutdown_rx.borrow() {
                    break;
                }
                gateway.set_relay_connected(false, None);
            }
            Err(err) => {
                log::warn!("Mobile relay tunnel disconnected: {err}");
                gateway.set_relay_connected(false, Some(err));
                if *shutdown_rx.borrow() {
                    break;
                }
            }
        }

        tokio::select! {
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    break;
                }
            }
            _ = tokio::time::sleep(Duration::from_secs(backoff_secs)) => {}
        }
        backoff_secs = (backoff_secs * 2).min(30);
    }

    gateway.set_relay_connected(false, None);
}

async fn connect_and_run_relay_once(
    full_url: &str,
    gateway: &Arc<MobileGatewayManager>,
    router: &Arc<DaemonRouter>,
    events: &DaemonEventBus,
    shutdown_rx: &mut watch::Receiver<bool>,
) -> Result<(), String> {
    let (mut ws, _) = tokio::time::timeout(Duration::from_secs(15), connect_async(full_url))
        .await
        .map_err(|_| "Timed out connecting to relay server".to_string())?
        .map_err(|err| format!("Relay WebSocket connect failed: {err}"))?;

    // 1. Read relay_challenge
    let challenge = loop {
        let msg = tokio::time::timeout(Duration::from_secs(15), ws.next())
            .await
            .map_err(|_| "Timed out waiting for relay_challenge".to_string())?
            .ok_or_else(|| "Relay closed before challenge".to_string())?
            .map_err(|err| format!("Relay read error during challenge: {err}"))?;
        match msg {
            TungMsg::Text(text) => {
                let frame: RelayFrame = serde_json::from_str(text.as_str())
                    .map_err(|err| format!("Invalid relay_challenge JSON: {err}"))?;
                match frame {
                    RelayFrame::Challenge { challenge } => break challenge,
                    RelayFrame::Error { message, .. } => {
                        return Err(format!("Relay rejected connection: {message}"));
                    }
                    other => {
                        return Err(format!("Unexpected relay frame before auth: {other:?}"));
                    }
                }
            }
            TungMsg::Ping(p) => {
                let _ = ws.send(TungMsg::Pong(p)).await;
            }
            TungMsg::Close(_) => return Err("Relay closed before challenge".to_string()),
            _ => {}
        }
    };

    // 2. Send relay_auth
    let sig = sign_relay_auth(gateway.store().identity(), RelayRole::Host, &challenge);
    let auth_text = serde_json::to_string(&RelayFrame::Auth { sig })
        .map_err(|err| format!("Failed to serialize relay_auth: {err}"))?;
    ws.send(TungMsg::Text(auth_text.into()))
        .await
        .map_err(|err| format!("Failed to send relay_auth: {err}"))?;

    // 3. Wait for relay_ready
    loop {
        let msg = tokio::time::timeout(Duration::from_secs(15), ws.next())
            .await
            .map_err(|_| "Timed out waiting for relay_ready".to_string())?
            .ok_or_else(|| "Relay closed before relay_ready".to_string())?
            .map_err(|err| format!("Relay read error during auth: {err}"))?;
        match msg {
            TungMsg::Text(text) => {
                let frame: RelayFrame = serde_json::from_str(text.as_str())
                    .map_err(|err| format!("Invalid relay_ready JSON: {err}"))?;
                match frame {
                    RelayFrame::Ready { .. } => break,
                    RelayFrame::Error { code, message } => {
                        return Err(format!("Relay auth error ({code:?}): {message}"));
                    }
                    _ => {}
                }
            }
            TungMsg::Ping(p) => {
                let _ = ws.send(TungMsg::Pong(p)).await;
            }
            TungMsg::Close(_) => return Err("Relay closed during auth".to_string()),
            _ => {}
        }
    }

    gateway.set_relay_connected(true, None);

    let (relay_tx, mut relay_rx) = mpsc::channel::<RelayOutbound>(256);
    let mut virtual_sessions: HashMap<String, Arc<AuthenticatedSession>> = HashMap::new();
    let mut ping_interval = tokio::time::interval(Duration::from_secs(RELAY_PING_INTERVAL_SECS));
    ping_interval.set_missed_tick_behavior(MissedTickBehavior::Delay);
    ping_interval.tick().await;

    let loop_res: Result<(), String> = loop {
        tokio::select! {
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    let _ = ws.close(None).await;
                    break Ok(());
                }
            }
            maybe_out = relay_rx.recv() => {
                match maybe_out {
                    Some(RelayOutbound::Forward { to, frame }) => {
                        if let Ok(inner_val) = serde_json::to_value(&frame) {
                            let wrapped = RelayFrame::forward_to_client(to, inner_val);
                            if let Ok(text) = serde_json::to_string(&wrapped) {
                                if let Err(err) = ws.send(TungMsg::Text(text.into())).await {
                                    break Err(format!("Relay write failed: {err}"));
                                }
                            }
                        }
                    }
                    Some(RelayOutbound::Kick { client_id, reason }) => {
                        if let Some(removed) = virtual_sessions.remove(&client_id) {
                            gateway.unregister_active_client(&removed.client_id, removed.conn_id);
                        }
                        let err_frame = ProtocolFrame::AuthError(AuthErrorFrame::new(
                            AuthErrorCode::UntrustedDevice,
                            reason,
                        ));
                        if let Ok(inner_val) = serde_json::to_value(&err_frame) {
                            let wrapped = RelayFrame::forward_to_client(client_id, inner_val);
                            if let Ok(text) = serde_json::to_string(&wrapped) {
                                let _ = ws.send(TungMsg::Text(text.into())).await;
                            }
                        }
                    }
                    None => break Ok(()),
                }
            }
            maybe_in = ws.next() => {
                match maybe_in {
                    Some(Ok(TungMsg::Text(text))) => {
                        let Ok(relay_frame) = serde_json::from_str::<RelayFrame>(text.as_str()) else {
                            continue;
                        };
                        match relay_frame {
                            RelayFrame::Forward { from: Some(client_id), frame, .. } => {
                                let Ok(proto_frame) = serde_json::from_value::<ProtocolFrame>(frame) else {
                                    continue;
                                };
                                handle_relay_client_frame(
                                    gateway,
                                    router,
                                    events,
                                    &relay_tx,
                                    &mut virtual_sessions,
                                    client_id,
                                    proto_frame,
                                );
                            }
                            RelayFrame::PeerStatus { peer_id, online: false } => {
                                if let Some(removed) = virtual_sessions.remove(&peer_id) {
                                    gateway.unregister_active_client(&removed.client_id, removed.conn_id);
                                }
                            }
                            _ => {}
                        }
                    }
                    Some(Ok(TungMsg::Ping(payload))) => {
                        if let Err(err) = ws.send(TungMsg::Pong(payload)).await {
                            break Err(format!("Relay pong failed: {err}"));
                        }
                    }
                    Some(Ok(TungMsg::Pong(_))) => {}
                    Some(Ok(TungMsg::Close(_))) | None => {
                        break Err("Relay server closed connection".to_string());
                    }
                    Some(Err(err)) => {
                        break Err(format!("Relay read error: {err}"));
                    }
                    Some(Ok(_)) => {}
                }
            }
            _ = ping_interval.tick() => {
                if let Err(err) = ws.send(TungMsg::Ping(Vec::new().into())).await {
                    break Err(format!("Relay ping failed: {err}"));
                }
            }
        }
    };

    for (_, sess) in virtual_sessions.drain() {
        gateway.unregister_active_client(&sess.client_id, sess.conn_id);
    }
    loop_res
}

fn spawn_relay_client_bridge(
    client_id: String,
    relay_tx: mpsc::Sender<RelayOutbound>,
) -> mpsc::Sender<ClientOutbound> {
    let (client_tx, mut client_rx) = mpsc::channel::<ClientOutbound>(128);
    tokio::spawn(async move {
        while let Some(msg) = client_rx.recv().await {
            let mapped = match msg {
                ClientOutbound::Frame(frame) => RelayOutbound::Forward {
                    to: client_id.clone(),
                    frame,
                },
                ClientOutbound::Disconnect(reason) => RelayOutbound::Kick {
                    client_id: client_id.clone(),
                    reason,
                },
            };
            if relay_tx.send(mapped).await.is_err() {
                break;
            }
        }
    });
    client_tx
}

fn handle_relay_client_frame(
    gateway: &Arc<MobileGatewayManager>,
    router: &Arc<DaemonRouter>,
    events: &DaemonEventBus,
    relay_tx: &mpsc::Sender<RelayOutbound>,
    virtual_sessions: &mut HashMap<String, Arc<AuthenticatedSession>>,
    client_id: String,
    proto_frame: ProtocolFrame,
) {
    match proto_frame {
        ProtocolFrame::PairInit(f) => {
            let bridge_tx = spawn_relay_client_bridge(client_id.clone(), relay_tx.clone());
            let outcome = handle_pair_init(
                gateway,
                ClientTransportKind::Relay,
                f,
                bridge_tx,
                Some(&client_id),
            );
            if let Some(sess) = outcome.authenticated {
                virtual_sessions.insert(client_id.clone(), Arc::new(sess));
            }
            let _ = relay_tx.try_send(RelayOutbound::Forward {
                to: client_id,
                frame: outcome.response_frame,
            });
        }
        ProtocolFrame::AuthHello(f) => {
            let bridge_tx = spawn_relay_client_bridge(client_id.clone(), relay_tx.clone());
            let outcome = handle_auth_hello(
                gateway,
                ClientTransportKind::Relay,
                f,
                bridge_tx,
                Some(&client_id),
            );
            if let Some(sess) = outcome.authenticated {
                virtual_sessions.insert(client_id.clone(), Arc::new(sess));
            }
            let _ = relay_tx.try_send(RelayOutbound::Forward {
                to: client_id,
                frame: outcome.response_frame,
            });
        }
        other => {
            if let Some(sess) = virtual_sessions.get(&client_id).cloned() {
                let gw = Arc::clone(gateway);
                let router = Arc::clone(router);
                let events = events.clone();
                let tx = relay_tx.clone();
                tokio::spawn(async move {
                    if let Some(reply) =
                        handle_authenticated_frame(&gw, &router, &events, &sess, other).await
                    {
                        let _ = tx
                            .send(RelayOutbound::Forward {
                                to: client_id,
                                frame: reply,
                            })
                            .await;
                    }
                });
            } else {
                let _ = relay_tx.try_send(RelayOutbound::Forward {
                    to: client_id,
                    frame: ProtocolFrame::AuthError(AuthErrorFrame::new(
                        AuthErrorCode::UntrustedDevice,
                        "Unauthenticated session; send pair_init or auth_hello first",
                    )),
                });
            }
        }
    }
}
