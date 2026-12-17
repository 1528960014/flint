use std::net::SocketAddr;
use std::time::Duration;

use flint_mobile_protocol::{
    methods, now_unix_secs, random_b64u, random_pair_token_hex, sign_relay_auth, EncryptedEnvelope,
    IdentityKeyPair, JsonRpcEventNotification, JsonRpcMessage, JsonRpcRequest, JsonRpcResponse,
    MobileApprovalChangedEvent, MobileApprovalItem, MobileEventEnvelope, MobileEventKind,
    MobileHostStatusResult, PairInitFrame, PairOkFrame, ProtocolFrame, RelayErrorCode, RelayFrame,
    RelayHealthResponse, RelayRole, RpcId, SessionCipher,
};
use flint_relay_server::{build_router, RelayState};
use futures_util::{SinkExt, StreamExt};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::timeout,
};
use tokio_tungstenite::{
    connect_async, tungstenite::Message as WsMessage, MaybeTlsStream, WebSocketStream,
};

type WsConn = WebSocketStream<MaybeTlsStream<TcpStream>>;

async fn spawn_relay() -> (SocketAddr, RelayState, tokio::task::JoinHandle<()>) {
    let state = RelayState::new();
    let app = build_router(state.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (addr, state, handle)
}

async fn http_get_healthz(addr: SocketAddr) -> RelayHealthResponse {
    let mut stream = TcpStream::connect(addr).await.unwrap();
    let req = format!("GET /healthz HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n");
    stream.write_all(req.as_bytes()).await.unwrap();
    let mut resp = Vec::new();
    stream.read_to_end(&mut resp).await.unwrap();
    let text = String::from_utf8(resp).unwrap();
    let (headers, body) = text.split_once("\r\n\r\n").expect("valid HTTP response");
    assert!(
        headers.starts_with("HTTP/1.1 200"),
        "expected 200 OK, got: {headers}"
    );
    serde_json::from_str(body).expect("valid healthz JSON")
}

async fn recv_text(ws: &mut WsConn) -> String {
    let msg = timeout(Duration::from_secs(5), ws.next())
        .await
        .expect("timed out waiting for WS message")
        .expect("WS stream ended unexpectedly")
        .expect("WS read error");
    match msg {
        WsMessage::Text(text) => text.to_string(),
        other => panic!("expected text WS message, got: {other:?}"),
    }
}

async fn recv_relay_frame(ws: &mut WsConn) -> RelayFrame {
    let text = recv_text(ws).await;
    serde_json::from_str(&text)
        .unwrap_or_else(|e| panic!("failed to parse RelayFrame from `{text}`: {e}"))
}

async fn send_json<T: serde::Serialize>(ws: &mut WsConn, value: &T) {
    let text = serde_json::to_string(value).unwrap();
    ws.send(WsMessage::Text(text.into())).await.unwrap();
}

async fn connect_and_auth(
    addr: SocketAddr,
    role: RelayRole,
    identity: &IdentityKeyPair,
    target_host_id: Option<&str>,
) -> (WsConn, bool) {
    let url = match (role, target_host_id) {
        (RelayRole::Host, _) => {
            format!(
                "ws://{addr}/v1/tunnel?role=host&id={}",
                identity.device_id()
            )
        }
        (RelayRole::Client, Some(target)) => format!(
            "ws://{addr}/v1/tunnel?role=client&id={}&target={target}",
            identity.device_id()
        ),
        (RelayRole::Client, None) => panic!("client requires target host id"),
    };

    let (mut ws, _) = connect_async(&url).await.expect("WS connect failed");
    let RelayFrame::Challenge { challenge } = recv_relay_frame(&mut ws).await else {
        panic!("expected relay_challenge");
    };
    let sig = sign_relay_auth(identity, role, &challenge);
    send_json(&mut ws, &RelayFrame::Auth { sig }).await;

    match recv_relay_frame(&mut ws).await {
        RelayFrame::Ready { peer_online } => (ws, peer_online),
        other => panic!("expected relay_ready, got: {other:?}"),
    }
}

#[tokio::test]
async fn healthz_reports_online_counts() {
    let (addr, _state, server) = spawn_relay().await;
    let host_id = IdentityKeyPair::generate();
    let client_id = IdentityKeyPair::generate();

    let h0 = http_get_healthz(addr).await;
    assert!(h0.ok);
    assert_eq!(h0.version, "1");
    assert_eq!(h0.hosts_online, 0);
    assert_eq!(h0.clients_online, 0);

    let (mut host_ws, peer_online) = connect_and_auth(addr, RelayRole::Host, &host_id, None).await;
    assert!(!peer_online);

    let (mut client_ws, peer_online) = connect_and_auth(
        addr,
        RelayRole::Client,
        &client_id,
        Some(&host_id.device_id()),
    )
    .await;
    assert!(peer_online);

    let h1 = http_get_healthz(addr).await;
    assert_eq!(h1.hosts_online, 1);
    assert_eq!(h1.clients_online, 1);

    let _ = client_ws.close(None).await;
    let _ = host_ws.close(None).await;

    // Poll deterministically for disconnect cleanup (no fixed blind sleep race under CI load)
    let mut cleaned = false;
    for _ in 0..80 {
        let h = http_get_healthz(addr).await;
        if h.hosts_online == 0 && h.clients_online == 0 {
            cleaned = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    if !cleaned {
        let h_final = http_get_healthz(addr).await;
        assert_eq!(h_final.hosts_online, 0);
        assert_eq!(h_final.clients_online, 0);
    }
    server.abort();
}

#[tokio::test]
async fn auth_failure_sends_relay_error_and_closes() {
    let (addr, _state, server) = spawn_relay().await;
    let claimed_host = IdentityKeyPair::generate();
    let impostor = IdentityKeyPair::generate();

    let url = format!(
        "ws://{addr}/v1/tunnel?role=host&id={}",
        claimed_host.device_id()
    );
    let (mut ws, _) = connect_async(&url).await.expect("WS connect");

    let RelayFrame::Challenge { challenge } = recv_relay_frame(&mut ws).await else {
        panic!("expected relay_challenge");
    };

    // Impostor signs with a different keypair
    let bad_sig = sign_relay_auth(&impostor, RelayRole::Host, &challenge);
    send_json(&mut ws, &RelayFrame::Auth { sig: bad_sig }).await;

    let err_frame = recv_relay_frame(&mut ws).await;
    match err_frame {
        RelayFrame::Error { code, .. } => assert_eq!(code, RelayErrorCode::AuthFailed),
        other => panic!("expected relay_error(auth_failed), got: {other:?}"),
    }

    // Socket must close immediately after relay_error
    let next = timeout(Duration::from_secs(3), ws.next())
        .await
        .expect("timed out waiting for close");
    match next {
        Some(Ok(WsMessage::Close(_))) | None => {}
        other => panic!("expected close after auth failure, got: {other:?}"),
    }

    // Invalid query (missing target for client) must be rejected before upgrade
    let bad_url = format!(
        "ws://{addr}/v1/tunnel?role=client&id={}",
        impostor.device_id()
    );
    assert!(connect_async(&bad_url).await.is_err());

    server.abort();
}

#[tokio::test]
async fn full_e2ee_pairing_and_bidirectional_rpc_over_relay() {
    let (addr, _state, server) = spawn_relay().await;
    let host = IdentityKeyPair::generate();
    let client = IdentityKeyPair::generate();
    let pair_token = random_pair_token_hex();
    let now = now_unix_secs();

    // 1. Host & Client authenticate on Relay
    let (mut host_ws, host_peer_online) =
        connect_and_auth(addr, RelayRole::Host, &host, None).await;
    assert!(!host_peer_online);

    let (mut client_ws, client_peer_online) =
        connect_and_auth(addr, RelayRole::Client, &client, Some(&host.device_id())).await;
    assert!(client_peer_online);

    // Host receives peer_status(online=true) for client
    assert_eq!(
        recv_relay_frame(&mut host_ws).await,
        RelayFrame::PeerStatus {
            peer_id: client.device_id(),
            online: true,
        }
    );

    // 2. Client sends raw `pair_init` -> Relay wraps into `relay_fwd(from=clientId)` for Host
    let pair_init =
        PairInitFrame::new_signed(&client, host.device_id(), "Pixel 9 Pro", &pair_token, now);
    send_json(&mut client_ws, &ProtocolFrame::PairInit(pair_init)).await;

    let RelayFrame::Forward {
        from: Some(from_id),
        to: None,
        frame: raw_init,
    } = recv_relay_frame(&mut host_ws).await
    else {
        panic!("expected relay_fwd from client");
    };
    assert_eq!(from_id, client.device_id());

    let ProtocolFrame::PairInit(host_rx_init) = serde_json::from_value(raw_init).unwrap() else {
        panic!("expected PairInit inside relay_fwd");
    };
    host_rx_init
        .verify(now)
        .expect("host verifies pair_init signature");
    assert_eq!(host_rx_init.pair_token, pair_token);

    // 3. Host derives session cipher and sends `pair_ok` wrapped in `relay_fwd(to=clientId)`
    let session_salt = random_b64u::<32>();
    let host_shared = host
        .x25519_diffie_hellman_b64u(&host_rx_init.client_x25519)
        .unwrap();
    let host_cipher =
        SessionCipher::from_shared_secret_b64u_salt(&host_shared, &session_salt).unwrap();

    let pair_ok = PairOkFrame::new_signed(&host, &from_id, "Flint-Test-Host", &session_salt, now);
    let pair_ok_val = serde_json::to_value(ProtocolFrame::PairOk(pair_ok)).unwrap();
    send_json(
        &mut host_ws,
        &RelayFrame::forward_to_client(&from_id, pair_ok_val),
    )
    .await;

    // 4. Client receives raw unwrapped `pair_ok` (identical to LAN direct!)
    let client_rx_text = recv_text(&mut client_ws).await;
    let ProtocolFrame::PairOk(client_rx_ok) = serde_json::from_str(&client_rx_text).unwrap() else {
        panic!("expected raw PairOk on client, got: {client_rx_text}");
    };
    client_rx_ok
        .verify(&client.device_id(), now)
        .expect("client verifies pair_ok signature");

    let client_shared = client
        .x25519_diffie_hellman_b64u(&client_rx_ok.host_x25519)
        .unwrap();
    let client_cipher =
        SessionCipher::from_shared_secret_b64u_salt(&client_shared, &client_rx_ok.session_salt)
            .unwrap();
    assert_eq!(host_cipher.key_bytes(), client_cipher.key_bytes());

    // 5. Bidirectional E2EE JSON-RPC: Client -> Host request
    let rpc_req = JsonRpcRequest::with_empty_params("req_status_1", methods::MOBILE_HOST_STATUS);
    let enc_req = client_cipher.seal_json(&rpc_req).unwrap();
    send_json(&mut client_ws, &enc_req).await;

    let RelayFrame::Forward {
        from: Some(req_from),
        frame: host_rx_enc_val,
        ..
    } = recv_relay_frame(&mut host_ws).await
    else {
        panic!("expected relay_fwd for encrypted RPC request");
    };
    assert_eq!(req_from, client.device_id());
    let host_rx_enc: EncryptedEnvelope = serde_json::from_value(host_rx_enc_val).unwrap();
    let JsonRpcMessage::Request(decrypted_req) = host_cipher.open_json(&host_rx_enc).unwrap()
    else {
        panic!("expected JSON-RPC request");
    };
    assert_eq!(decrypted_req.id, RpcId::from("req_status_1"));
    assert_eq!(decrypted_req.method, methods::MOBILE_HOST_STATUS);

    // 6. Host -> Client encrypted JSON-RPC response
    let status_result = MobileHostStatusResult {
        host_id: host.device_id(),
        host_name: "Flint-Test-Host".to_string(),
        daemon_version: "1.0.12".to_string(),
        active_assistants: 2,
        pending_approvals: 1,
        running_jobs: 0,
        epoch: 1_797_253_000,
        latest_seq: 7,
    };
    let rpc_resp = JsonRpcResponse::ok(decrypted_req.id, &status_result).unwrap();
    let enc_resp = host_cipher.seal_json(&rpc_resp).unwrap();
    send_json(
        &mut host_ws,
        &RelayFrame::forward_to_client(&req_from, serde_json::to_value(&enc_resp).unwrap()),
    )
    .await;

    let client_rx_env: EncryptedEnvelope =
        serde_json::from_str(&recv_text(&mut client_ws).await).unwrap();
    let JsonRpcMessage::Response(decrypted_resp) = client_cipher.open_json(&client_rx_env).unwrap()
    else {
        panic!("expected JSON-RPC response");
    };
    let parsed_status: MobileHostStatusResult =
        serde_json::from_value(decrypted_resp.result.unwrap()).unwrap();
    assert_eq!(parsed_status, status_result);

    // 7. Host -> Client encrypted server push event notification
    let event_notif = JsonRpcEventNotification::new(
        MobileEventEnvelope::new(
            8,
            1_797_253_000,
            MobileEventKind::ApprovalChanged,
            &MobileApprovalChangedEvent {
                action: "created".to_string(),
                approval: MobileApprovalItem {
                    approval_id: "apr_42".to_string(),
                    assistant_id: Some("coder".to_string()),
                    session_id: Some("sess_1".to_string()),
                    kind: "tool".to_string(),
                    title: "Run cargo test".to_string(),
                    description: None,
                    status: "pending".to_string(),
                    tool_name: Some("run_command".to_string()),
                    risk_level: Some("low".to_string()),
                    created_at: now,
                    resolved_at: None,
                    decision: None,
                    note: None,
                },
                pending_count: 1,
            },
        )
        .unwrap(),
    );
    let enc_event = host_cipher.seal_json(&event_notif).unwrap();
    send_json(
        &mut host_ws,
        &RelayFrame::forward_to_client(
            client.device_id(),
            serde_json::to_value(&enc_event).unwrap(),
        ),
    )
    .await;

    let client_rx_ev_env: EncryptedEnvelope =
        serde_json::from_str(&recv_text(&mut client_ws).await).unwrap();
    let JsonRpcMessage::Event(decrypted_event) =
        client_cipher.open_json(&client_rx_ev_env).unwrap()
    else {
        panic!("expected JSON-RPC event notification");
    };
    assert_eq!(decrypted_event.params.seq, 8);
    assert_eq!(
        decrypted_event.params.event,
        MobileEventKind::ApprovalChanged
    );

    server.abort();
}

#[tokio::test]
async fn host_offline_returns_relay_error_and_notifies_when_host_joins() {
    let (addr, _state, server) = spawn_relay().await;
    let host = IdentityKeyPair::generate();
    let client = IdentityKeyPair::generate();

    // Client connects while Host is offline
    let (mut client_ws, peer_online) =
        connect_and_auth(addr, RelayRole::Client, &client, Some(&host.device_id())).await;
    assert!(!peer_online);

    // Sending a frame while Host is offline yields relay_error(host_offline)
    send_json(&mut client_ws, &ProtocolFrame::Ping { ts: Some(123) }).await;
    match recv_relay_frame(&mut client_ws).await {
        RelayFrame::Error { code, .. } => assert_eq!(code, RelayErrorCode::HostOffline),
        other => panic!("expected relay_error(host_offline), got: {other:?}"),
    }

    // Host comes online -> Client receives relay_peer_status(online=true)
    let (mut host_ws, host_peer_online) =
        connect_and_auth(addr, RelayRole::Host, &host, None).await;
    assert!(host_peer_online);

    assert_eq!(
        recv_relay_frame(&mut client_ws).await,
        RelayFrame::PeerStatus {
            peer_id: host.device_id(),
            online: true,
        }
    );
    // Host also receives peer_status(online=true) for already-connected client
    assert_eq!(
        recv_relay_frame(&mut host_ws).await,
        RelayFrame::PeerStatus {
            peer_id: client.device_id(),
            online: true,
        }
    );

    // Now Client's frame reaches Host cleanly
    send_json(&mut client_ws, &ProtocolFrame::Ping { ts: Some(456) }).await;
    let RelayFrame::Forward { from, frame, .. } = recv_relay_frame(&mut host_ws).await else {
        panic!("expected relay_fwd on host");
    };
    assert_eq!(from.as_deref(), Some(client.device_id().as_str()));
    assert_eq!(frame["t"], "ping");
    assert_eq!(frame["ts"], 456);

    server.abort();
}

#[tokio::test]
async fn host_reconnect_cleanly_replaces_previous_connection() {
    let (addr, state, server) = spawn_relay().await;
    let host = IdentityKeyPair::generate();
    let client = IdentityKeyPair::generate();

    // 1. Host #1 and Client connect
    let (mut host_ws_1, _) = connect_and_auth(addr, RelayRole::Host, &host, None).await;
    let (mut client_ws, peer_online) =
        connect_and_auth(addr, RelayRole::Client, &client, Some(&host.device_id())).await;
    assert!(peer_online);

    // Consume client online notice on host #1
    let _ = recv_relay_frame(&mut host_ws_1).await;

    // 2. Host #2 reconnects with the exact same hostId
    let (mut host_ws_2, peer_online_2) = connect_and_auth(addr, RelayRole::Host, &host, None).await;
    assert!(peer_online_2);
    // Consume client online notice on host #2
    assert_eq!(
        recv_relay_frame(&mut host_ws_2).await,
        RelayFrame::PeerStatus {
            peer_id: client.device_id(),
            online: true,
        }
    );

    // Host #1 must receive a clean Close frame with reason `replaced_by_new_connection`
    // (only concurrent PeerStatus and WS Ping/Pong frames may precede Close).
    let closed_old = timeout(Duration::from_secs(3), async {
        loop {
            match host_ws_1.next().await {
                Some(Ok(WsMessage::Close(Some(cf)))) => {
                    assert_eq!(
                        cf.reason.as_str(),
                        "replaced_by_new_connection",
                        "unexpected close reason on replaced host socket: {cf:?}"
                    );
                    return true;
                }
                Some(Ok(WsMessage::Close(None))) | None => return true,
                Some(Ok(WsMessage::Ping(_) | WsMessage::Pong(_))) => continue,
                Some(Ok(WsMessage::Text(txt))) => {
                    let frame: RelayFrame = serde_json::from_str(&txt).unwrap_or_else(|e| {
                        panic!("invalid RelayFrame on replaced host socket `{txt}`: {e}")
                    });
                    match frame {
                        RelayFrame::PeerStatus { .. } => continue,
                        other => panic!(
                            "unexpected RelayFrame on replaced host socket before Close: {other:?}"
                        ),
                    }
                }
                Some(Ok(other)) => panic!(
                    "unexpected WS message on replaced host socket before Close: {other:?}"
                ),
                Some(Err(err)) => {
                    panic!("unexpected WS read error on replaced host socket: {err:?}")
                }
            }
        }
    })
    .await
    .unwrap_or(false);
    assert!(closed_old, "expected old host socket to close promptly");

    // Client receives host online notice (and crucially NOT an offline flicker)
    assert_eq!(
        recv_relay_frame(&mut client_ws).await,
        RelayFrame::PeerStatus {
            peer_id: host.device_id(),
            online: true,
        }
    );

    assert_eq!(state.hosts_online(), 1);
    assert_eq!(state.clients_online(), 1);

    // 3. Client sends frame -> routed to Host #2; Host #2 replies -> received by Client
    send_json(&mut client_ws, &ProtocolFrame::Ping { ts: Some(999) }).await;
    let RelayFrame::Forward { from, frame, .. } = recv_relay_frame(&mut host_ws_2).await else {
        panic!("expected relay_fwd on new host connection");
    };
    assert_eq!(from.as_deref(), Some(client.device_id().as_str()));
    assert_eq!(frame["ts"], 999);

    send_json(
        &mut host_ws_2,
        &RelayFrame::forward_to_client(
            client.device_id(),
            serde_json::to_value(ProtocolFrame::Pong { ts: Some(999) }).unwrap(),
        ),
    )
    .await;

    let pong_text = recv_text(&mut client_ws).await;
    let ProtocolFrame::Pong { ts } = serde_json::from_str(&pong_text).unwrap() else {
        panic!("expected raw Pong on client, got: {pong_text}");
    };
    assert_eq!(ts, Some(999));

    server.abort();
}
