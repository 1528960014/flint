use std::time::Duration;

use flint_collab_protocol::{
    sign_room_relay_auth, DirectSignalKind, IdentityKeyPair, PresencePayload, RoomRelayErrorCode,
    RoomRelayFrame, SignedRoomEnvelope,
};
use flint_collab_room::{CollabRoomManager, CreateRoomInput, PostMessageInput};
use flint_mobile_protocol::{sign_relay_auth, RelayFrame, RelayRole};
use futures_util::{SinkExt, StreamExt};
use tokio::net::TcpListener;
use tokio_tungstenite::{connect_async, tungstenite::Message};

use flint_relay_server::{serve_with_shutdown, RelayConfig, RelayState};

struct TestRelayGuard {
    stop_tx: Option<tokio::sync::oneshot::Sender<()>>,
    server: tokio::task::JoinHandle<()>,
}

impl Drop for TestRelayGuard {
    fn drop(&mut self) {
        if let Some(tx) = self.stop_tx.take() {
            let _ = tx.send(());
        }
        // Do not call `self.server.abort()` here: sending `stop_tx` triggers
        // `serve_with_shutdown`'s graceful shutdown path, which cleanly runs
        // `sweeper.abort()` instead of leaking the detached sweeper task.
    }
}

impl TestRelayGuard {
    async fn shutdown(mut self) {
        if let Some(tx) = self.stop_tx.take() {
            let _ = tx.send(());
        }
        let _ = tokio::time::timeout(Duration::from_secs(2), &mut self.server).await;
        self.server.abort();
    }
}

async fn spawn_relay(config: RelayConfig) -> (String, RelayState, TestRelayGuard) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let state = RelayState::with_config(config);
    let state_clone = state.clone();
    let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
    let server = tokio::spawn(async move {
        let _ = serve_with_shutdown(listener, state_clone, async move {
            let _ = stop_rx.await;
        })
        .await;
    });
    (
        format!("ws://{addr}"),
        state,
        TestRelayGuard {
            stop_tx: Some(stop_tx),
            server,
        },
    )
}

async fn connect_v2_room(
    base_ws: &str,
    identity: &IdentityKeyPair,
) -> (
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    bool,
) {
    let url = format!("{base_ws}/v2/room?id={}", identity.device_id());
    let (mut ws, _) = connect_async(&url).await.unwrap();

    // Receive Challenge
    let challenge = match ws.next().await.unwrap().unwrap() {
        Message::Text(txt) => match serde_json::from_str::<RoomRelayFrame>(&txt).unwrap() {
            RoomRelayFrame::Challenge { challenge } => challenge,
            other => panic!("expected challenge, got {other:?}"),
        },
        other => panic!("expected text challenge, got {other:?}"),
    };

    // Send signed Auth
    let sig = sign_room_relay_auth(identity, &challenge);
    let auth = serde_json::to_string(&RoomRelayFrame::Auth {
        device_id: identity.device_id(),
        sig,
    })
    .unwrap();
    ws.send(Message::Text(auth.into())).await.unwrap();

    // Receive Ready
    let spool_enabled = match ws.next().await.unwrap().unwrap() {
        Message::Text(txt) => match serde_json::from_str::<RoomRelayFrame>(&txt).unwrap() {
            RoomRelayFrame::Ready { spool_enabled, .. } => spool_enabled,
            other => panic!("expected ready, got {other:?}"),
        },
        other => panic!("expected text ready, got {other:?}"),
    };
    (ws, spool_enabled)
}

async fn recv_frame(
    ws: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
) -> RoomRelayFrame {
    let msg = tokio::time::timeout(Duration::from_secs(5), ws.next())
        .await
        .expect("timed out waiting for frame")
        .expect("stream closed")
        .expect("ws error");
    match msg {
        Message::Text(txt) => serde_json::from_str(&txt).unwrap(),
        other => panic!("expected text frame, got {other:?}"),
    }
}

#[tokio::test]
async fn v1_tunnel_remains_backward_compatible_alongside_v2_room() {
    let (base_ws, _state, relay_guard) = spawn_relay(RelayConfig::default()).await;
    let host_kp = IdentityKeyPair::generate();
    let url = format!("{base_ws}/v1/tunnel?role=host&id={}", host_kp.device_id());
    let (mut ws, _) = connect_async(&url).await.unwrap();
    let challenge = match ws.next().await.unwrap().unwrap() {
        Message::Text(txt) => match serde_json::from_str::<RelayFrame>(&txt).unwrap() {
            RelayFrame::Challenge { challenge } => challenge,
            other => panic!("unexpected v1 frame: {other:?}"),
        },
        other => panic!("unexpected v1 msg: {other:?}"),
    };
    let sig = sign_relay_auth(&host_kp, RelayRole::Host, &challenge);
    ws.send(Message::Text(
        serde_json::to_string(&RelayFrame::Auth { sig })
            .unwrap()
            .into(),
    ))
    .await
    .unwrap();
    let ready = match ws.next().await.unwrap().unwrap() {
        Message::Text(txt) => serde_json::from_str::<RelayFrame>(&txt).unwrap(),
        other => panic!("unexpected v1 msg: {other:?}"),
    };
    assert!(matches!(ready, RelayFrame::Ready { peer_online: false }));
    let _ = ws.close(None).await;
    relay_guard.shutdown().await;
}

#[tokio::test]
async fn dual_host_encrypted_exchange_auth_isolation_offline_spool_and_zero_plaintext() {
    let (base_ws, state, relay_guard) = spawn_relay(RelayConfig::default()).await;

    let dir_a = tempfile::tempdir().unwrap();
    let dir_b = tempfile::tempdir().unwrap();
    let alice = CollabRoomManager::open(dir_a.path()).unwrap();
    let bob = CollabRoomManager::open(dir_b.path()).unwrap();
    let intruder = IdentityKeyPair::generate();

    let room = alice
        .create_room(CreateRoomInput {
            name: "Relay E2E Room".into(),
            description: String::new(),
            project_slug: Some("flint".into()),
            relay_urls: vec![format!("{base_ws}/v2/room")],
            git_collab: None,
            owner_display_name: "Alice".into(),
        })
        .unwrap();
    let room_id = room.room_id.clone();
    let auth_tag = alice.room_auth_tag(&room_id).unwrap();

    // Connect Alice & subscribe.
    let (mut ws_a, spool_enabled) = connect_v2_room(&base_ws, alice.identity()).await;
    assert!(spool_enabled);
    ws_a.send(Message::Text(
        serde_json::to_string(&RoomRelayFrame::Subscribe {
            room_id: room_id.clone(),
            room_auth_tag: auth_tag.clone(),
            since_spool_seq: None,
            presence: Some(PresencePayload {
                display_name: "Alice".into(),
                host_kind: "desktop".into(),
                ..Default::default()
            }),
        })
        .unwrap()
        .into(),
    ))
    .await
    .unwrap();
    assert!(matches!(
        recv_frame(&mut ws_a).await,
        RoomRelayFrame::Subscribed { .. }
    ));

    // Intruder tries to subscribe with wrong room_auth_tag -> REJECTED!
    let (mut ws_evil, _) = connect_v2_room(&base_ws, &intruder).await;
    ws_evil
        .send(Message::Text(
            serde_json::to_string(&RoomRelayFrame::Subscribe {
                room_id: room_id.clone(),
                room_auth_tag: "wrong_auth_tag_0123456789abcdef".into(),
                since_spool_seq: None,
                presence: None,
            })
            .unwrap()
            .into(),
        ))
        .await
        .unwrap();
    match recv_frame(&mut ws_evil).await {
        RoomRelayFrame::Error { code, .. } => assert_eq!(code, RoomRelayErrorCode::RoomAuthFailed),
        other => panic!("expected RoomAuthFailed, got {other:?}"),
    }

    // Invite Bob & complete join handshake over /v2/room DirectSignal.
    let invite = alice.create_invite(&room_id, 3600, true, None).unwrap();
    let prepared = bob
        .prepare_join_from_invite(&invite.invite_uri, "Bob")
        .unwrap();
    let (mut ws_b, _) = connect_v2_room(&base_ws, bob.identity()).await;
    ws_b.send(Message::Text(
        serde_json::to_string(&RoomRelayFrame::Subscribe {
            room_id: room_id.clone(),
            room_auth_tag: prepared.room_auth_tag.clone(),
            since_spool_seq: None,
            presence: Some(PresencePayload {
                display_name: "Bob".into(),
                host_kind: "desktop".into(),
                ..Default::default()
            }),
        })
        .unwrap()
        .into(),
    ))
    .await
    .unwrap();
    match recv_frame(&mut ws_b).await {
        RoomRelayFrame::Subscribed { online_peers, .. } => {
            assert_eq!(online_peers.len(), 2);
        }
        other => panic!("expected Subscribed, got {other:?}"),
    }
    // Alice gets Bob's Presence online frame.
    assert!(matches!(
        recv_frame(&mut ws_a).await,
        RoomRelayFrame::Presence { online: true, .. }
    ));

    // Bob sends JoinRequest via DirectSignal -> Alice handles & replies with KeyEnvelope.
    ws_b.send(Message::Text(
        serde_json::to_string(&RoomRelayFrame::DirectSignal {
            room_id: room_id.clone(),
            target_device_id: Some(alice.device_id()),
            from_device_id: None,
            payload: serde_json::to_value(DirectSignalKind::JoinRequest {
                request: prepared.join_request.clone(),
            })
            .unwrap(),
        })
        .unwrap()
        .into(),
    ))
    .await
    .unwrap();

    let accepted = match recv_frame(&mut ws_a).await {
        RoomRelayFrame::DirectSignal { payload, .. } => {
            match serde_json::from_value::<DirectSignalKind>(payload).unwrap() {
                DirectSignalKind::JoinRequest { request } => {
                    alice.handle_join_request(&room_id, &request).unwrap()
                }
                other => panic!("expected JoinRequest, got {other:?}"),
            }
        }
        other => panic!("expected DirectSignal, got {other:?}"),
    };
    let key_env = accepted.joiner_key_envelope;

    ws_a.send(Message::Text(
        serde_json::to_string(&RoomRelayFrame::DirectSignal {
            room_id: room_id.clone(),
            target_device_id: Some(bob.device_id()),
            from_device_id: None,
            payload: serde_json::to_value(DirectSignalKind::KeyEnvelope { envelope: key_env })
                .unwrap(),
        })
        .unwrap()
        .into(),
    ))
    .await
    .unwrap();

    match recv_frame(&mut ws_b).await {
        RoomRelayFrame::DirectSignal { payload, .. } => {
            match serde_json::from_value::<DirectSignalKind>(payload).unwrap() {
                DirectSignalKind::KeyEnvelope { envelope } => {
                    bob.apply_key_envelope(&room_id, &envelope).unwrap();
                }
                other => panic!("expected KeyEnvelope, got {other:?}"),
            }
        }
        other => panic!("expected DirectSignal, got {other:?}"),
    }

    // Bob goes OFFLINE before Alice sends an encrypted message.
    ws_b.close(None).await.unwrap();
    assert!(matches!(
        recv_frame(&mut ws_a).await,
        RoomRelayFrame::Presence { online: false, .. }
    ));

    let secret_body = "TOP_SECRET_OFFLINE_PAYLOAD_4291";
    let (_item, env) = alice
        .post_chat_message(
            &room_id,
            PostMessageInput {
                thread_id: None,
                body_markdown: secret_body.into(),
                mentions: vec![],
                reply_to_event_id: None,
                sender_role: flint_collab_protocol::SenderRole::Human,
                sender_agent_id: None,
                sender_display_name: Some("Alice".into()),
            },
        )
        .unwrap();

    ws_a.send(Message::Text(
        serde_json::to_string(&RoomRelayFrame::RoomEvent {
            room_id: room_id.clone(),
            spool_seq: None,
            envelope: serde_json::to_value(&env).unwrap(),
        })
        .unwrap()
        .into(),
    ))
    .await
    .unwrap();

    // Poll deterministically until the relay finishes buffering the encrypted envelope.
    let mut raw_spooled = Vec::new();
    for _ in 0..80 {
        raw_spooled = state.room_hub().spool_raw_entries(&room_id);
        if !raw_spooled.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    // ZERO-PLAINTEXT ASSERTION: inspect raw spool entries inside RelayState.
    assert_eq!(raw_spooled.len(), 1);
    assert!(
        !raw_spooled[0].1.contains(secret_body),
        "Relay spool must NEVER contain plaintext!"
    );

    // Bob reconnects later with since_spool_seq = Some(0) -> receives buffered ciphertext & decrypts!
    let (mut ws_b2, _) = connect_v2_room(&base_ws, bob.identity()).await;
    ws_b2
        .send(Message::Text(
            serde_json::to_string(&RoomRelayFrame::Subscribe {
                room_id: room_id.clone(),
                room_auth_tag: auth_tag.clone(),
                since_spool_seq: Some(0),
                presence: None,
            })
            .unwrap()
            .into(),
        ))
        .await
        .unwrap();

    assert!(matches!(
        recv_frame(&mut ws_b2).await,
        RoomRelayFrame::Subscribed { latest_spool_seq: 1, .. }
    ));
    match recv_frame(&mut ws_b2).await {
        RoomRelayFrame::RoomEvent {
            spool_seq: Some(1),
            envelope,
            ..
        } => {
            let signed: SignedRoomEnvelope = serde_json::from_value(envelope).unwrap();
            let outcome = bob.ingest_envelope(&room_id, &signed, true).unwrap();
            assert!(outcome.inserted);
            let msg = outcome
                .item
                .unwrap()
                .payload
                .as_chat_message()
                .unwrap();
            assert_eq!(msg.body_markdown, secret_body);
        }
        other => panic!("expected replayed RoomEvent, got {other:?}"),
    }
    let _ = ws_a.close(None).await;
    let _ = ws_evil.close(None).await;
    let _ = ws_b2.close(None).await;
    relay_guard.shutdown().await;
}

#[tokio::test]
async fn relay_enforces_global_room_quota_and_rotates_auth_tag_to_evict_removed_peer() {
    let mut cfg = RelayConfig::default();
    cfg.room_max_rooms = 2;
    cfg.room_max_subscriptions_per_conn = 4;
    cfg.room_grace_ttl = Duration::from_millis(250);
    let (base_ws, state, relay_guard) = spawn_relay(cfg).await;

    let alice = IdentityKeyPair::generate();
    let bob = IdentityKeyPair::generate();
    let carol = IdentityKeyPair::generate();
    let (mut ws_a, _) = connect_v2_room(&base_ws, &alice).await;
    let (mut ws_b, _) = connect_v2_room(&base_ws, &bob).await;
    let (mut ws_c, _) = connect_v2_room(&base_ws, &carol).await;

    // Owner-bound room IDs (P0-R08).
    let room_1 = format!("rm_{}_{}", alice.device_id(), flint_collab_protocol::b64u_encode(&[0x11; 16]));
    let room_2 = format!("rm_{}_{}", alice.device_id(), flint_collab_protocol::b64u_encode(&[0x22; 16]));
    let room_3 = format!("rm_{}_{}", alice.device_id(), flint_collab_protocol::b64u_encode(&[0x33; 16]));
    let old_tag = "old_auth_tag_0123456789abcdef";
    let new_tag = "new_auth_tag_fedcba9876543210";

    // Alice, Bob, and Carol subscribe to room_1.
    for ws in [&mut ws_a, &mut ws_b, &mut ws_c] {
        ws.send(Message::Text(
            serde_json::to_string(&RoomRelayFrame::Subscribe {
                room_id: room_1.clone(),
                room_auth_tag: old_tag.into(),
                since_spool_seq: None,
                presence: None,
            })
            .unwrap()
            .into(),
        ))
        .await
        .unwrap();
        assert!(matches!(
            recv_frame(ws).await,
            RoomRelayFrame::Subscribed { .. }
        ));
    }
    // Drain presence notices on Alice.
    let _ = recv_frame(&mut ws_a).await;
    let _ = recv_frame(&mut ws_a).await;

    // P0-R08: Non-owner (Bob) holding current `room_auth_tag` CANNOT rotate room auth tag!
    let bob_revoked = vec![carol.device_id()];
    let bob_sig = flint_collab_protocol::sign_room_auth_rotation(
        &bob,
        &room_1,
        2,
        old_tag,
        new_tag,
        &bob_revoked,
    );
    ws_b.send(Message::Text(
        serde_json::to_string(&RoomRelayFrame::RotateRoomAuthTag {
            room_id: room_1.clone(),
            current_auth_tag: old_tag.into(),
            new_auth_tag: new_tag.into(),
            rotation_seq: 2,
            admin_sig: Some(bob_sig),
            revoked_device_ids: bob_revoked,
        })
        .unwrap()
        .into(),
    ))
    .await
    .unwrap();
    // Drain Carol presence notice on Bob if any, then assert RoomAuthFailed.
    loop {
        match recv_frame(&mut ws_b).await {
            RoomRelayFrame::Presence { .. } => continue,
            RoomRelayFrame::Error { code, .. } => {
                assert_eq!(code, RoomRelayErrorCode::RoomAuthFailed);
                break;
            }
            other => panic!("expected RoomAuthFailed for non-owner rotation, got {other:?}"),
        }
    }

    // P0-R08 + P1-R10: Founding owner (Alice) signs RotateRoomAuthTag -> Relay ACKs RoomAuthRotated & evicts Carol!
    let revoked = vec![carol.device_id()];
    let owner_sig = flint_collab_protocol::sign_room_auth_rotation(
        &alice,
        &room_1,
        2,
        old_tag,
        new_tag,
        &revoked,
    );
    ws_a.send(Message::Text(
        serde_json::to_string(&RoomRelayFrame::RotateRoomAuthTag {
            room_id: room_1.clone(),
            current_auth_tag: old_tag.into(),
            new_auth_tag: new_tag.into(),
            rotation_seq: 2,
            admin_sig: Some(owner_sig.clone()),
            revoked_device_ids: revoked.clone(),
        })
        .unwrap()
        .into(),
    ))
    .await
    .unwrap();
    loop {
        match recv_frame(&mut ws_a).await {
            RoomRelayFrame::Presence { .. } => continue,
            RoomRelayFrame::RoomAuthRotated {
                room_id,
                new_auth_tag,
                rotation_seq,
            } => {
                assert_eq!(room_id, room_1);
                assert_eq!(new_auth_tag, new_tag);
                assert_eq!(rotation_seq, 2);
                break;
            }
            other => panic!("expected RoomAuthRotated, got {other:?}"),
        }
    }

    // Carol receives Close frame from relay (drain any in-flight presence frames before close).
    let carol_evicted = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            match ws_c.next().await {
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return true,
                Some(Ok(_)) => continue,
            }
        }
    })
    .await
    .unwrap_or(false);
    assert!(carol_evicted, "evicted peer must receive Close promptly");

    // P0-R08D: Even after ALL subscribers disconnect (0 subscribers, 0 spool), authorization &
    // revocation state MUST persist so Carol STILL cannot re-subscribe with old_tag or new_tag!
    let _ = ws_a.close(None).await;
    let _ = ws_b.close(None).await;
    // Poll deterministically until all subscribers finish disconnect cleanup (zero subscribers).
    let mut all_disconnected = false;
    for _ in 0..80 {
        if state.room_hub().room_subscriber_count(&room_1) == 0 {
            all_disconnected = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(all_disconnected, "all subscribers should disconnect before empty-room auth persistence check");
    assert_eq!(state.room_hub().active_room_count(), 1, "rotated room auth state must persist while empty");
    let (mut ws_c2, _) = connect_v2_room(&base_ws, &carol).await;
    ws_c2
        .send(Message::Text(
            serde_json::to_string(&RoomRelayFrame::Subscribe {
                room_id: room_1.clone(),
                room_auth_tag: old_tag.into(),
                since_spool_seq: None,
                presence: None,
            })
            .unwrap()
            .into(),
        ))
        .await
        .unwrap();
    match recv_frame(&mut ws_c2).await {
        RoomRelayFrame::Error { code, .. } => assert_eq!(code, RoomRelayErrorCode::RoomAuthFailed),
        other => panic!("expected RoomAuthFailed for revoked Carol after empty room, got {other:?}"),
    }

    // P0-R08B: Legitimate offline Bob CAN subscribe during grace window with old_tag,
    // is BLOCKED from publishing RoomEvent (grace-only!), and after grace expires old_tag is rejected!
    let (mut ws_b2, _) = connect_v2_room(&base_ws, &bob).await;
    ws_b2
        .send(Message::Text(
            serde_json::to_string(&RoomRelayFrame::Subscribe {
                room_id: room_1.clone(),
                room_auth_tag: old_tag.into(),
                since_spool_seq: None,
                presence: None,
            })
            .unwrap()
            .into(),
        ))
        .await
        .unwrap();
    assert!(matches!(
        recv_frame(&mut ws_b2).await,
        RoomRelayFrame::Subscribed { .. }
    ));
    ws_b2
        .send(Message::Text(
            serde_json::to_string(&RoomRelayFrame::RoomEvent {
                room_id: room_1.clone(),
                spool_seq: None,
                envelope: serde_json::json!({"t": "room_event"}),
            })
            .unwrap()
            .into(),
        ))
        .await
        .unwrap();
    match recv_frame(&mut ws_b2).await {
        RoomRelayFrame::Error { code, .. } => assert_eq!(code, RoomRelayErrorCode::RoomAuthFailed),
        other => panic!("grace-only subscriber MUST be blocked from RoomEvent, got {other:?}"),
    }
    let _ = ws_b2.close(None).await;

    // Wait for grace TTL (250ms) to expire via bounded polling -> old_tag MUST now be rejected even for legitimate Bob!
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    let mut grace_rejected = false;
    while tokio::time::Instant::now() < deadline {
        let (mut ws_b3, _) = connect_v2_room(&base_ws, &bob).await;
        ws_b3
            .send(Message::Text(
                serde_json::to_string(&RoomRelayFrame::Subscribe {
                    room_id: room_1.clone(),
                    room_auth_tag: old_tag.into(),
                    since_spool_seq: None,
                    presence: None,
                })
                .unwrap()
                .into(),
            ))
            .await
            .unwrap();
        match recv_frame(&mut ws_b3).await {
            RoomRelayFrame::Error { code, .. } => {
                assert_eq!(code, RoomRelayErrorCode::RoomAuthFailed);
                let _ = ws_b3.close(None).await;
                grace_rejected = true;
                break;
            }
            RoomRelayFrame::Subscribed { .. } => {
                let _ = ws_b3.close(None).await;
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            other => panic!("unexpected frame while polling grace expiry, got {other:?}"),
        }
    }
    assert!(grace_rejected, "expired grace tag MUST be rejected within 3s budget");

    // P1-R09: ACTUALLY trigger global room quota (`room_max_rooms = 2`)!
    // room_1 is already tracked; subscribe room_2 (2/2 succeeds) -> room_3 (3/2 MUST return QuotaExceeded!).
    let (mut ws_a2, _) = connect_v2_room(&base_ws, &alice).await;
    ws_a2
        .send(Message::Text(
            serde_json::to_string(&RoomRelayFrame::Subscribe {
                room_id: room_2.clone(),
                room_auth_tag: "room2_tag_0123456789abcdef".into(),
                since_spool_seq: None,
                presence: None,
            })
            .unwrap()
            .into(),
        ))
        .await
        .unwrap();
    assert!(matches!(
        recv_frame(&mut ws_a2).await,
        RoomRelayFrame::Subscribed { .. }
    ));
    ws_a2
        .send(Message::Text(
            serde_json::to_string(&RoomRelayFrame::Subscribe {
                room_id: room_3.clone(),
                room_auth_tag: "room3_tag_0123456789abcdef".into(),
                since_spool_seq: None,
                presence: None,
            })
            .unwrap()
            .into(),
        ))
        .await
        .unwrap();
    match recv_frame(&mut ws_a2).await {
        RoomRelayFrame::Error { code, .. } => assert_eq!(code, RoomRelayErrorCode::QuotaExceeded),
        other => panic!("3rd room beyond room_max_rooms=2 MUST return QuotaExceeded, got {other:?}"),
    }
    assert_eq!(state.room_hub().active_room_count(), 2);
    assert!(!state.room_hub().relay_generation().is_empty());
    let _ = ws_c.close(None).await;
    let _ = ws_c2.close(None).await;
    let _ = ws_a2.close(None).await;
    relay_guard.shutdown().await;
}

#[tokio::test]
async fn relay_production_serve_sweeps_ttl_without_new_traffic_and_bounds_global_spool_bytes() {
    let mut cfg = RelayConfig::default();
    cfg.room_spool_enabled = true;
    cfg.room_spool_ttl = Duration::from_millis(120);
    cfg.room_grace_ttl = Duration::from_millis(120);
    cfg.room_sweep_interval = Duration::from_millis(40);
    cfg.room_spool_max_bytes_per_room = 4096;
    cfg.room_spool_max_total_bytes = 2048;

    let state = RelayState::with_config(cfg);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (tx_stop, rx_stop) = tokio::sync::oneshot::channel::<()>();
    let srv_state = state.clone();
    // Exercise the EXACT production entrypoint `serve_with_shutdown` used by `main.rs` (P1-R08)!
    let server = tokio::spawn(async move {
        let _ = flint_relay_server::serve_with_shutdown(listener, srv_state, async move {
            let _ = rx_stop.await;
        })
        .await;
    });
    let base_ws = format!("ws://{addr}");

    let alice = IdentityKeyPair::generate();
    let (mut ws_a, _) = connect_v2_room(&base_ws, &alice).await;
    let room_id = format!("rm_{}_{}", alice.device_id(), flint_collab_protocol::b64u_encode(&[0x77; 16]));
    ws_a.send(Message::Text(
        serde_json::to_string(&RoomRelayFrame::Subscribe {
            room_id: room_id.clone(),
            room_auth_tag: "spool_tag_0123456789abcdef".into(),
            since_spool_seq: None,
            presence: None,
        })
        .unwrap()
        .into(),
    ))
    .await
    .unwrap();
    assert!(matches!(
        recv_frame(&mut ws_a).await,
        RoomRelayFrame::Subscribed { .. }
    ));

    // Push 10 envelopes of ~400 bytes each -> MUST stay strictly <= global cap (2048 bytes)!
    for i in 0..10 {
        let pad = "x".repeat(350);
        ws_a.send(Message::Text(
            serde_json::to_string(&RoomRelayFrame::RoomEvent {
                room_id: room_id.clone(),
                spool_seq: None,
                envelope: serde_json::json!({ "seq": i, "pad": pad }),
            })
            .unwrap()
            .into(),
        ))
        .await
        .unwrap();
    }
    // Poll deterministically until all 10 frames are processed (bounded by global cap 2048 bytes),
    // then disconnect so ZERO new traffic arrives during background TTL sweep.
    let mut bytes_before = 0usize;
    for _ in 0..80 {
        bytes_before = state.room_hub().total_spool_bytes();
        if bytes_before > 0 && state.room_hub().spool_raw_entries(&room_id).last().is_some_and(|(seq, _)| *seq >= 10) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(bytes_before > 0, "spool should have buffered encrypted entries");
    assert!(
        bytes_before <= 2048,
        "global spool bytes ({bytes_before}) MUST stay <= max_total_spool_bytes (2048)"
    );
    let _ = ws_a.close(None).await;
    // Wait until disconnect completes so room has 0 subscribers before TTL sweep countdown.
    for _ in 0..80 {
        if state.room_hub().room_subscriber_count(&room_id) == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(
        state.room_hub().room_subscriber_count(&room_id),
        0,
        "room should have 0 subscribers after client disconnect"
    );

    // Wait with ZERO new traffic for periodic background sweeper to reclaim TTL-expired spool & room!
    // Bounded 3s timeout budget polled every 25ms (exits immediately once reclaimed).
    let sweep_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    let mut reclaimed = false;
    while tokio::time::Instant::now() < sweep_deadline {
        if state.room_hub().total_spool_bytes() == 0 && state.room_hub().active_room_count() == 0 {
            reclaimed = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(
        reclaimed,
        "background TTL sweeper MUST reclaim spool ({}) and empty room ({}) with zero new traffic",
        state.room_hub().total_spool_bytes(),
        state.room_hub().active_room_count()
    );
    assert_eq!(state.room_hub().total_inflight_bytes(), 0);

    let _ = tx_stop.send(());
    let _ = server.await;
}

/// BL-P0-2(a): After Relay restart (fresh empty state), a non-Owner attacker who knows `room_id`
/// subscribes FIRST with a fake `room_auth_tag`. The real cryptographic `route_owner` sends an
/// Ed25519-signed `RotateRoomAuthTag` WITHOUT prior `Subscribe` -> Relay resets the hijacked slot
/// to the owner's real tag, immediately evicts the hijacker, does NOT grant grace to the fake tag,
/// and allows the legitimate owner to subscribe cleanly.
#[tokio::test]
async fn non_owner_first_subscribe_hijack_reclaimed_by_owner_signed_rotation() {
    let (base_ws, _state, relay_guard) = spawn_relay(RelayConfig::default()).await;

    let owner = IdentityKeyPair::generate();
    let attacker = IdentityKeyPair::generate();
    let room_id = format!(
        "rm_{}_{}",
        owner.device_id(),
        flint_collab_protocol::b64u_encode(&[0x55; 16])
    );
    let fake_tag = "attacker_hijack_fake_tag_0123456789";
    let real_tag = "owner_legitimate_auth_tag_9876543210";

    // 1. Attacker races ahead after Relay restart and subscribes FIRST with a fake tag!
    let (mut ws_attacker, _) = connect_v2_room(&base_ws, &attacker).await;
    ws_attacker
        .send(Message::Text(
            serde_json::to_string(&RoomRelayFrame::Subscribe {
                room_id: room_id.clone(),
                room_auth_tag: fake_tag.into(),
                since_spool_seq: None,
                presence: None,
            })
            .unwrap()
            .into(),
        ))
        .await
        .unwrap();
    assert!(matches!(
        recv_frame(&mut ws_attacker).await,
        RoomRelayFrame::Subscribed { .. }
    ));

    // 2. Real Owner connects and tries `Subscribe` with real_tag -> rejected because attacker hijacked!
    let (mut ws_owner, _) = connect_v2_room(&base_ws, &owner).await;
    ws_owner
        .send(Message::Text(
            serde_json::to_string(&RoomRelayFrame::Subscribe {
                room_id: room_id.clone(),
                room_auth_tag: real_tag.into(),
                since_spool_seq: None,
                presence: None,
            })
            .unwrap()
            .into(),
        ))
        .await
        .unwrap();
    match recv_frame(&mut ws_owner).await {
        RoomRelayFrame::Error { code, .. } => {
            assert_eq!(code, flint_collab_protocol::RoomRelayErrorCode::RoomAuthFailed);
        }
        other => panic!("expected RoomAuthFailed before owner reclaim, got {other:?}"),
    }

    // 3. Real Owner (still NOT subscribed!) asserts signed `RotateRoomAuthTag` to reclaim room!
    let reclaim_sig = flint_collab_protocol::sign_room_auth_rotation(
        &owner,
        &room_id,
        1,
        real_tag,
        real_tag,
        &[],
    );
    ws_owner
        .send(Message::Text(
            serde_json::to_string(&RoomRelayFrame::RotateRoomAuthTag {
                room_id: room_id.clone(),
                current_auth_tag: real_tag.into(),
                new_auth_tag: real_tag.into(),
                rotation_seq: 1,
                admin_sig: Some(reclaim_sig),
                revoked_device_ids: vec![],
            })
            .unwrap()
            .into(),
        ))
        .await
        .unwrap();
    match recv_frame(&mut ws_owner).await {
        RoomRelayFrame::RoomAuthRotated {
            room_id: r,
            new_auth_tag,
            rotation_seq,
        } => {
            assert_eq!(r, room_id);
            assert_eq!(new_auth_tag, real_tag);
            assert_eq!(rotation_seq, 1);
        }
        other => panic!("expected RoomAuthRotated ACK on owner reclaim, got {other:?}"),
    }

    // 4. Hijacker's live WebSocket MUST be immediately evicted/closed!
    let evicted = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            match ws_attacker.next().await {
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return true,
                Some(Ok(_)) => continue,
            }
        }
    })
    .await
    .unwrap_or(false);
    assert!(evicted, "hijacker WebSocket MUST be immediately evicted on owner reclaim");

    // 5. Real Owner now subscribes cleanly with `real_tag`!
    ws_owner
        .send(Message::Text(
            serde_json::to_string(&RoomRelayFrame::Subscribe {
                room_id: room_id.clone(),
                room_auth_tag: real_tag.into(),
                since_spool_seq: None,
                presence: None,
            })
            .unwrap()
            .into(),
        ))
        .await
        .unwrap();
    assert!(matches!(
        recv_frame(&mut ws_owner).await,
        RoomRelayFrame::Subscribed { .. }
    ));

    // 6. Attacker reconnects with `fake_tag` -> MUST be rejected (fake tag NEVER enters grace)!
    let (mut ws_attacker2, _) = connect_v2_room(&base_ws, &attacker).await;
    ws_attacker2
        .send(Message::Text(
            serde_json::to_string(&RoomRelayFrame::Subscribe {
                room_id: room_id.clone(),
                room_auth_tag: fake_tag.into(),
                since_spool_seq: None,
                presence: None,
            })
            .unwrap()
            .into(),
        ))
        .await
        .unwrap();
    match recv_frame(&mut ws_attacker2).await {
        RoomRelayFrame::Error { code, .. } => {
            assert_eq!(code, flint_collab_protocol::RoomRelayErrorCode::RoomAuthFailed);
        }
        other => panic!("attacker fake tag must be rejected after owner reclaim, got {other:?}"),
    }
    let _ = ws_attacker.close(None).await;
    let _ = ws_owner.close(None).await;
    let _ = ws_attacker2.close(None).await;
    relay_guard.shutdown().await;
}
