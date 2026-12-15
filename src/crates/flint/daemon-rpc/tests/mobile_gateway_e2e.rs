use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use flint_daemon_rpc::{
    config::{ConfigStore, FlintStorageRoots},
    mobile_gateway::{
        MobileGatewayStatus, MobilePairingQrResult, MOBILE_GATEWAY_STATUS_CHANGED_EVENT,
    },
    register_default_commands_with_stores,
    workspace::WorkspaceStore,
    DaemonEventBus, DaemonRouter,
};
use flint_mobile_protocol::{
    methods, now_unix_secs, random_b64u, sign_relay_auth, AuthErrorCode, AuthHelloFrame,
    EncryptedEnvelope, EphemeralX25519KeyPair, IdentityKeyPair, JsonRpcEventNotification,
    JsonRpcMessage, JsonRpcRequest, MobileApprovalsListResult, MobileAssistantsListResult,
    MobileCockpitOverviewResult, MobileEventKind, MobileEventsSyncParams, MobileEventsSyncResult,
    MobileHostStatusResult, MobileSessionSubscribeParams, MobileSessionSubscribeResult,
    PairInitFrame, PairingQrPayload, ProtocolFrame, RelayFrame, RelayRole, SessionCipher,
};
use flint_relay_server::{build_router, RelayState};
use futures_util::{SinkExt, StreamExt};
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use tokio::{
    net::{TcpListener, TcpStream},
    time::timeout,
};
use tokio_tungstenite::{
    connect_async, tungstenite::Message as WsMessage, MaybeTlsStream, WebSocketStream,
};

type WsConn = WebSocketStream<MaybeTlsStream<TcpStream>>;

async fn spawn_local_relay() -> (SocketAddr, tokio::task::JoinHandle<()>) {
    let state = RelayState::new();
    let app = build_router(state);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (addr, handle)
}

async fn recv_ws_text(ws: &mut WsConn) -> String {
    loop {
        let msg = timeout(Duration::from_secs(5), ws.next())
            .await
            .expect("timed out waiting for WS frame")
            .expect("WS closed unexpectedly")
            .expect("WS read error");
        match msg {
            WsMessage::Text(text) => return text.to_string(),
            WsMessage::Ping(p) => {
                let _ = ws.send(WsMessage::Pong(p)).await;
            }
            WsMessage::Pong(_) => continue,
            other => panic!("unexpected WS message: {other:?}"),
        }
    }
}

async fn send_ws_json<T: serde::Serialize>(ws: &mut WsConn, value: &T) {
    let text = serde_json::to_string(value).unwrap();
    ws.send(WsMessage::Text(text.into())).await.unwrap();
}

async fn call_e2ee_rpc<R: DeserializeOwned>(
    ws: &mut WsConn,
    cipher: &SessionCipher,
    req_id: &str,
    method: &str,
    params: Value,
) -> R {
    let req = JsonRpcRequest {
        jsonrpc: "2.0".to_string(),
        id: req_id.into(),
        method: method.to_string(),
        params,
    };
    let env = cipher.seal_json(&req).unwrap();
    send_ws_json(ws, &env).await;

    // Skip any interleaved server-pushed `mobile.event` notifications until our response arrives.
    for _ in 0..16 {
        let text = recv_ws_text(ws).await;
        let rx_env: EncryptedEnvelope = serde_json::from_str(&text)
            .unwrap_or_else(|e| panic!("expected EncryptedEnvelope, got `{text}`: {e}"));
        let msg: JsonRpcMessage = cipher.open_json(&rx_env).unwrap();
        match msg {
            JsonRpcMessage::Response(resp) => {
                assert_eq!(resp.id, req_id.into());
                assert!(
                    resp.error.is_none(),
                    "mobile RPC '{method}' returned error: {:?}",
                    resp.error
                );
                return serde_json::from_value(resp.result.unwrap()).unwrap();
            }
            JsonRpcMessage::Event(_) => continue,
            other => panic!("unexpected decrypted JSON-RPC message: {other:?}"),
        }
    }
    panic!("did not receive response for {req_id} ({method})");
}

async fn recv_e2ee_event(ws: &mut WsConn, cipher: &SessionCipher) -> JsonRpcEventNotification {
    let text = recv_ws_text(ws).await;
    let rx_env: EncryptedEnvelope = serde_json::from_str(&text)
        .unwrap_or_else(|e| panic!("expected EncryptedEnvelope event, got `{text}`: {e}"));
    match cipher.open_json::<JsonRpcMessage>(&rx_env).unwrap() {
        JsonRpcMessage::Event(ev) => ev,
        other => panic!("expected mobile.event notification, got: {other:?}"),
    }
}

async fn connect_client_via_relay(
    relay_addr: SocketAddr,
    client: &IdentityKeyPair,
    host_id: &str,
) -> WsConn {
    let url = format!(
        "ws://{relay_addr}/v1/tunnel?role=client&id={}&target={host_id}",
        client.device_id()
    );
    let (mut ws, _) = connect_async(&url).await.expect("connect to local relay");
    let challenge_text = recv_ws_text(&mut ws).await;
    let RelayFrame::Challenge { challenge } = serde_json::from_str(&challenge_text).unwrap() else {
        panic!("expected relay_challenge, got: {challenge_text}");
    };
    let sig = sign_relay_auth(client, RelayRole::Client, &challenge);
    send_ws_json(&mut ws, &RelayFrame::Auth { sig }).await;
    let ready_text = recv_ws_text(&mut ws).await;
    let RelayFrame::Ready { peer_online } = serde_json::from_str(&ready_text).unwrap() else {
        panic!("expected relay_ready, got: {ready_text}");
    };
    assert!(peer_online, "expected daemon host to be online on relay");
    ws
}

#[tokio::test]
async fn mobile_gateway_e2e_lan_pair_relay_resume_events_and_revoke() {
    let temp = tempfile::tempdir().unwrap();
    let roots = FlintStorageRoots::from_user_root(temp.path().to_path_buf());
    let config_store = Arc::new(ConfigStore::new(roots.user_root.join("config/app.json")));
    let workspace_store = Arc::new(WorkspaceStore::with_roots(roots));

    let mut router = DaemonRouter::new();
    register_default_commands_with_stores(
        &mut router,
        "1.0.12-test",
        config_store,
        workspace_store,
    );
    let router = Arc::new(router);
    let events = DaemonEventBus::new(256);
    let mut bus_rx = events.subscribe();

    DaemonRouter::run_startup_hooks_with_router(&router, events.clone());

    // Spawn real local blind relay
    let (relay_addr, relay_handle) = spawn_local_relay().await;
    let relay_url = format!("ws://{relay_addr}/v1/tunnel");

    // ------------------------------------------------------------------------
    // 1. Default disabled state, then configure + create pairing QR
    // ------------------------------------------------------------------------
    let initial_resp = router
        .dispatch("mobile_gateway_status", json!({}), events.clone())
        .await;
    assert!(initial_resp.error.is_none());
    let initial_status: MobileGatewayStatus =
        serde_json::from_value(initial_resp.result.unwrap()).unwrap();
    assert!(!initial_status.enabled);
    assert!(!initial_status.lan_listening);
    assert!(!initial_status.relay_connected);

    // Creating QR while disabled must return an explicit actionable error
    let disabled_qr = router
        .dispatch(
            "mobile_gateway_create_pairing_qr",
            json!({}),
            events.clone(),
        )
        .await;
    assert!(disabled_qr.error.is_some());

    // Configure gateway: enable, ephemeral LAN port 0, point to local relay
    let cfg_resp = router
        .dispatch(
            "mobile_gateway_configure",
            json!({
                "request": {
                    "enabled": true,
                    "lanPort": 0,
                    "relayUrl": relay_url,
                    "hostName": "Flint-Test-PC"
                }
            }),
            events.clone(),
        )
        .await;
    assert!(
        cfg_resp.error.is_none(),
        "configure failed: {:?}",
        cfg_resp.error
    );
    let configured_status: MobileGatewayStatus =
        serde_json::from_value(cfg_resp.result.unwrap()).unwrap();
    assert!(configured_status.enabled);
    assert!(configured_status.lan_listening);
    assert_ne!(configured_status.lan_port, 0);
    assert_eq!(configured_status.host_name, "Flint-Test-PC");
    assert_eq!(
        configured_status.relay_url.as_deref(),
        Some(relay_url.as_str())
    );

    // Wait for Relay outbound connection to reach `relayConnected: true`
    let mut relay_connected = configured_status.relay_connected;
    let mut saw_status_event = false;
    for _ in 0..40 {
        while let Ok(env) = bus_rx.try_recv() {
            if env.event == MOBILE_GATEWAY_STATUS_CHANGED_EVENT {
                saw_status_event = true;
                if let Ok(st) = serde_json::from_value::<MobileGatewayStatus>(env.payload) {
                    if st.relay_connected {
                        relay_connected = true;
                    }
                }
            }
        }
        if relay_connected && saw_status_event {
            break;
        }
        let st_resp = router
            .dispatch("mobile_gateway_status", json!({}), events.clone())
            .await;
        let st: MobileGatewayStatus = serde_json::from_value(st_resp.result.unwrap()).unwrap();
        if st.relay_connected {
            relay_connected = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        relay_connected,
        "expected daemon host to connect to local relay"
    );
    assert!(
        saw_status_event,
        "expected mobile-gateway://status-changed event"
    );

    // Create pairing QR code
    let qr_resp = router
        .dispatch(
            "mobile_gateway_create_pairing_qr",
            json!({ "ttlSecs": 300, "includeRelay": true }),
            events.clone(),
        )
        .await;
    assert!(
        qr_resp.error.is_none(),
        "create_pairing_qr failed: {:?}",
        qr_resp.error
    );
    let qr: MobilePairingQrResult = serde_json::from_value(qr_resp.result.unwrap()).unwrap();
    assert!(qr.qr_uri.starts_with("flint://pair/v1?d="));
    assert!(qr.qr_svg.contains("<svg"));
    assert_eq!(qr.pair_token.len(), 64);
    assert!(!qr.lan_urls.is_empty());
    assert_eq!(qr.relay_url.as_deref(), Some(relay_url.as_str()));

    let parsed_qr = PairingQrPayload::from_uri(&qr.qr_uri).expect("valid pairing QR URI");
    assert_eq!(parsed_qr.host_id, configured_status.host_id);
    assert_eq!(parsed_qr.pair_token, qr.pair_token);

    // ------------------------------------------------------------------------
    // 2. Mobile phone scans QR and pairs over LAN Direct WS, then calls E2EE RPCs
    // ------------------------------------------------------------------------
    let phone = IdentityKeyPair::generate();
    let lan_ws_url = format!("ws://127.0.0.1:{}/mobile/v1", configured_status.lan_port);
    let (mut lan_ws, _) = connect_async(&lan_ws_url)
        .await
        .expect("connect to LAN /mobile/v1");

    let now = now_unix_secs();
    let pair_init = PairInitFrame::new_signed(
        &phone,
        &parsed_qr.host_id,
        "Pixel 9 Pro",
        &parsed_qr.pair_token,
        now,
    );
    send_ws_json(&mut lan_ws, &ProtocolFrame::PairInit(pair_init)).await;

    let pair_ok_text = recv_ws_text(&mut lan_ws).await;
    let ProtocolFrame::PairOk(pair_ok) = serde_json::from_str(&pair_ok_text).unwrap() else {
        panic!("expected pair_ok over LAN, got: {pair_ok_text}");
    };
    pair_ok
        .verify(&phone.device_id(), now)
        .expect("verify host pair_ok signature");
    assert_eq!(pair_ok.host_name, "Flint-Test-PC");

    let shared = phone
        .x25519_diffie_hellman_b64u(&pair_ok.host_x25519)
        .unwrap();
    let lan_cipher =
        SessionCipher::from_shared_secret_b64u_salt(&shared, &pair_ok.session_salt).unwrap();

    // Verify desktop sees the newly paired online device on LAN
    let devices_resp = router
        .dispatch("mobile_gateway_list_devices", json!({}), events.clone())
        .await;
    let devices_val = devices_resp.result.unwrap();
    let devices_arr = devices_val["devices"].as_array().unwrap();
    assert_eq!(devices_arr.len(), 1);
    assert_eq!(devices_arr[0]["clientId"], phone.device_id());
    assert_eq!(devices_arr[0]["clientName"], "Pixel 9 Pro");
    assert_eq!(devices_arr[0]["online"], true);
    assert_eq!(devices_arr[0]["transport"], "lan");

    // E2EE calls: mobile.host.status / assistants.list / approvals.list / cockpit.overview
    let host_status: MobileHostStatusResult = call_e2ee_rpc(
        &mut lan_ws,
        &lan_cipher,
        "rpc_1",
        methods::MOBILE_HOST_STATUS,
        json!({}),
    )
    .await;
    assert_eq!(host_status.host_id, configured_status.host_id);
    assert_eq!(host_status.host_name, "Flint-Test-PC");
    assert_eq!(host_status.daemon_version, "1.0.12-test");

    let assistants_res: MobileAssistantsListResult = call_e2ee_rpc(
        &mut lan_ws,
        &lan_cipher,
        "rpc_2",
        methods::MOBILE_ASSISTANTS_LIST,
        json!({}),
    )
    .await;
    assert!(assistants_res.assistants.len() < 1000);

    let approvals_res: MobileApprovalsListResult = call_e2ee_rpc(
        &mut lan_ws,
        &lan_cipher,
        "rpc_3",
        methods::MOBILE_APPROVALS_LIST,
        json!({ "includeResolved": true }),
    )
    .await;
    assert!(approvals_res.pending.is_empty());

    let cockpit_res: MobileCockpitOverviewResult = call_e2ee_rpc(
        &mut lan_ws,
        &lan_cipher,
        "rpc_4",
        methods::MOBILE_COCKPIT_OVERVIEW,
        json!({}),
    )
    .await;
    assert!(cockpit_res.updated_at > 0);

    // One-time pairing token cannot be replayed
    let (mut replay_ws, _) = connect_async(&lan_ws_url).await.unwrap();
    let replay_init = PairInitFrame::new_signed(
        &IdentityKeyPair::generate(),
        &parsed_qr.host_id,
        "Rogue Phone",
        &parsed_qr.pair_token,
        now_unix_secs(),
    );
    send_ws_json(&mut replay_ws, &ProtocolFrame::PairInit(replay_init)).await;
    let replay_text = recv_ws_text(&mut replay_ws).await;
    let ProtocolFrame::AuthError(replay_err) = serde_json::from_str(&replay_text).unwrap() else {
        panic!("expected auth_error on token replay, got: {replay_text}");
    };
    assert_eq!(replay_err.code, AuthErrorCode::InvalidToken);

    // Close LAN connection before resuming over Relay
    let _ = lan_ws.close(None).await;

    // ------------------------------------------------------------------------
    // 3. Resume via flint-relay (`auth_hello` -> `auth_ok`), verify push + events.sync
    // ------------------------------------------------------------------------
    let mut relay_ws =
        connect_client_via_relay(relay_addr, &phone, &configured_status.host_id).await;

    let phone_eph = EphemeralX25519KeyPair::generate();
    let client_nonce = random_b64u::<32>();
    let resume_ts = now_unix_secs();
    let auth_hello = AuthHelloFrame::new_signed(
        &phone,
        &configured_status.host_id,
        phone_eph.public_b64u(),
        &client_nonce,
        resume_ts,
    );
    send_ws_json(&mut relay_ws, &ProtocolFrame::AuthHello(auth_hello)).await;

    let auth_ok_text = recv_ws_text(&mut relay_ws).await;
    let ProtocolFrame::AuthOk(auth_ok) = serde_json::from_str(&auth_ok_text).unwrap() else {
        panic!("expected auth_ok over relay, got: {auth_ok_text}");
    };
    auth_ok
        .verify(&phone.device_id(), &client_nonce, resume_ts)
        .expect("verify host auth_ok signature");

    let resume_shared = phone_eph
        .diffie_hellman_b64u(&auth_ok.host_ephemeral_x25519)
        .unwrap();
    let relay_cipher =
        SessionCipher::from_shared_secret_b64u_salt(&resume_shared, &auth_ok.session_salt).unwrap();

    // Subscribe to chat deltas for a target session
    let sub_res: MobileSessionSubscribeResult = call_e2ee_rpc(
        &mut relay_ws,
        &relay_cipher,
        "rpc_sub",
        methods::MOBILE_SESSION_SUBSCRIBE,
        serde_json::to_value(MobileSessionSubscribeParams {
            assistant_id: "coder".to_string(),
            session_id: Some("sess_mobile_1".to_string()),
        })
        .unwrap(),
    )
    .await;
    assert!(sub_res.subscribed);
    let baseline_seq = sub_res.latest_seq;
    let gateway_epoch = sub_res.epoch;

    // Emit live DaemonEventBus events and verify real-time push over Relay
    events.emit(
        "agentic://text-chunk",
        json!({
            "assistantId": "coder",
            "sessionId": "sess_mobile_1",
            "turnId": "turn_1",
            "text": "Hello from desktop!"
        }),
    );
    events.emit(
        "backend-event-toolcallconfirmation",
        json!({
            "toolCallId": "call_confirm_99",
            "toolName": "run_command",
            "sessionId": "sess_mobile_1",
            "title": "Run cargo test"
        }),
    );
    events.emit(
        "flint://worker-updated",
        json!({ "id": "worker_1", "status": "running" }),
    );

    let mut received_kinds = Vec::new();
    for _ in 0..3 {
        let ev = recv_e2ee_event(&mut relay_ws, &relay_cipher).await;
        received_kinds.push(ev.params.event);
    }
    assert!(received_kinds.contains(&MobileEventKind::ChatDelta));
    assert!(received_kinds.contains(&MobileEventKind::ApprovalChanged));
    assert!(received_kinds.contains(&MobileEventKind::CockpitUpdated));

    // Verify live tool confirmation shows up in mobile.approvals.list
    let live_approvals: MobileApprovalsListResult = call_e2ee_rpc(
        &mut relay_ws,
        &relay_cipher,
        "rpc_appr",
        methods::MOBILE_APPROVALS_LIST,
        json!({}),
    )
    .await;
    assert!(live_approvals
        .pending
        .iter()
        .any(|a| a.approval_id == "call_confirm_99"));

    // Verify mobile.events.sync cursor replay from baseline_seq
    let sync_res: MobileEventsSyncResult = call_e2ee_rpc(
        &mut relay_ws,
        &relay_cipher,
        "rpc_sync",
        methods::MOBILE_EVENTS_SYNC,
        serde_json::to_value(MobileEventsSyncParams {
            after_seq: baseline_seq,
            epoch: gateway_epoch,
            limit: Some(50),
        })
        .unwrap(),
    )
    .await;
    assert_eq!(sync_res.epoch, gateway_epoch);
    assert!(!sync_res.truncated);
    assert!(sync_res.events.len() >= 3);
    for w in sync_res.events.windows(2) {
        assert!(
            w[0].seq < w[1].seq,
            "events must be strictly ordered by seq"
        );
    }

    // ------------------------------------------------------------------------
    // 4. Desktop revokes device -> active Relay connection kicked + auth_hello rejected
    // ------------------------------------------------------------------------
    let revoke_resp = router
        .dispatch(
            "mobile_gateway_revoke_device",
            json!({ "clientId": phone.device_id() }),
            events.clone(),
        )
        .await;
    assert!(revoke_resp.error.is_none());
    let revoke_val = revoke_resp.result.unwrap();
    assert_eq!(revoke_val["ok"], true);
    assert_eq!(revoke_val["revoked"], true);

    // Active Relay client receives immediate AuthError(UntrustedDevice) kick
    let kicked_text = recv_ws_text(&mut relay_ws).await;
    let ProtocolFrame::AuthError(kicked_err) = serde_json::from_str(&kicked_text).unwrap() else {
        panic!("expected auth_error kick on revoke, got: {kicked_text}");
    };
    assert_eq!(kicked_err.code, AuthErrorCode::UntrustedDevice);

    // Subsequent auth_hello from revoked device must be rejected with `untrusted_device`
    let phone_eph2 = EphemeralX25519KeyPair::generate();
    let nonce2 = random_b64u::<32>();
    let retry_hello = AuthHelloFrame::new_signed(
        &phone,
        &configured_status.host_id,
        phone_eph2.public_b64u(),
        &nonce2,
        now_unix_secs(),
    );
    send_ws_json(&mut relay_ws, &ProtocolFrame::AuthHello(retry_hello)).await;

    let rejected_text = recv_ws_text(&mut relay_ws).await;
    let ProtocolFrame::AuthError(rejected_err) = serde_json::from_str(&rejected_text).unwrap()
    else {
        panic!("expected auth_error(untrusted_device), got: {rejected_text}");
    };
    assert_eq!(rejected_err.code, AuthErrorCode::UntrustedDevice);

    // Clean shutdown
    router.run_shutdown_hooks(events).await;
    relay_handle.abort();
}

#[tokio::test]
async fn mobile_gateway_disconnect_all_live_approval_resolve_and_epoch_sync() {
    let temp = tempfile::tempdir().unwrap();
    let roots = FlintStorageRoots::from_user_root(temp.path().to_path_buf());
    let config_store = Arc::new(ConfigStore::new(roots.user_root.join("config/app.json")));
    let workspace_store = Arc::new(WorkspaceStore::with_roots(roots));

    let mut router = DaemonRouter::new();
    register_default_commands_with_stores(
        &mut router,
        "1.0.12-test",
        config_store,
        workspace_store,
    );
    let router = Arc::new(router);
    let events = DaemonEventBus::new(128);
    DaemonRouter::run_startup_hooks_with_router(&router, events.clone());

    let cfg_resp = router
        .dispatch(
            "mobile_gateway_configure",
            json!({ "enabled": true, "lanPort": 0, "hostName": "Disconnect-Test-PC" }),
            events.clone(),
        )
        .await;
    let status: MobileGatewayStatus = serde_json::from_value(cfg_resp.result.unwrap()).unwrap();
    assert!(status.lan_listening);

    let qr_resp = router
        .dispatch(
            "mobile_gateway_create_pairing_qr",
            json!({ "includeRelay": false }),
            events.clone(),
        )
        .await;
    let qr: MobilePairingQrResult = serde_json::from_value(qr_resp.result.unwrap()).unwrap();
    assert!(qr.relay_url.is_none());

    let phone = IdentityKeyPair::generate();
    let lan_ws_url = format!("ws://127.0.0.1:{}/mobile/v1", status.lan_port);
    let (mut lan_ws, _) = connect_async(&lan_ws_url).await.unwrap();
    let now = now_unix_secs();
    let pair_init =
        PairInitFrame::new_signed(&phone, &status.host_id, "Test-Android", &qr.pair_token, now);
    send_ws_json(&mut lan_ws, &ProtocolFrame::PairInit(pair_init)).await;
    let ProtocolFrame::PairOk(pair_ok) =
        serde_json::from_str(&recv_ws_text(&mut lan_ws).await).unwrap()
    else {
        panic!("expected pair_ok");
    };
    let shared = phone
        .x25519_diffie_hellman_b64u(&pair_ok.host_x25519)
        .unwrap();
    let cipher =
        SessionCipher::from_shared_secret_b64u_salt(&shared, &pair_ok.session_salt).unwrap();

    // Inject a live tool confirmation and resolve it via mobile.approvals.resolve
    events.emit(
        "backend-event-toolcallconfirmation",
        json!({
            "toolCallId": "call_live_1",
            "toolName": "edit_file",
            "title": "Edit config"
        }),
    );
    let ev = recv_e2ee_event(&mut lan_ws, &cipher).await;
    assert_eq!(ev.params.event, MobileEventKind::ApprovalChanged);

    let resolved: flint_mobile_protocol::MobileApprovalsResolveResult = call_e2ee_rpc(
        &mut lan_ws,
        &cipher,
        "r_resolve",
        methods::MOBILE_APPROVALS_RESOLVE,
        json!({
            "approvalId": "call_live_1",
            "decision": "allow_once",
            "note": "approved from mobile"
        }),
    )
    .await;
    assert!(resolved.ok);
    assert_eq!(resolved.approval_id, "call_live_1");

    // Epoch mismatch on mobile.events.sync sets truncated=true
    let sync_mismatch: MobileEventsSyncResult = call_e2ee_rpc(
        &mut lan_ws,
        &cipher,
        "r_epoch",
        methods::MOBILE_EVENTS_SYNC,
        json!({ "afterSeq": 0, "epoch": 12345 }),
    )
    .await;
    assert!(sync_mismatch.truncated);
    assert_ne!(sync_mismatch.epoch, 12345);

    // mobile.alert.dismiss & mobile.chat.abort work cleanly
    let alert_res: flint_mobile_protocol::MobileAlertDismissResult = call_e2ee_rpc(
        &mut lan_ws,
        &cipher,
        "r_alert",
        methods::MOBILE_ALERT_DISMISS,
        json!({ "dismissAll": true, "runPatrol": true }),
    )
    .await;
    assert!(alert_res.ok);

    let abort_res: flint_mobile_protocol::MobileChatAbortResult = call_e2ee_rpc(
        &mut lan_ws,
        &cipher,
        "r_abort",
        methods::MOBILE_CHAT_ABORT,
        json!({ "assistantId": "coder", "sessionId": "nonexistent_session" }),
    )
    .await;
    assert!(!abort_res.aborted);

    // Desktop calls mobile_gateway_disconnect_all -> disconnects 1 client and closes LAN socket
    let disc_resp = router
        .dispatch("mobile_gateway_disconnect_all", json!({}), events.clone())
        .await;
    let disc_val = disc_resp.result.unwrap();
    assert_eq!(disc_val["ok"], true);
    assert_eq!(disc_val["disconnected"], 1);

    let kick_text = recv_ws_text(&mut lan_ws).await;
    let ProtocolFrame::AuthError(kick_err) = serde_json::from_str(&kick_text).unwrap() else {
        panic!("expected auth_error kick on disconnect_all, got: {kick_text}");
    };
    assert_eq!(kick_err.code, AuthErrorCode::UntrustedDevice);

    router.run_shutdown_hooks(events).await;
}
