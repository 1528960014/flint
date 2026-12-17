use std::path::PathBuf;

use flint_mobile_protocol::{
    b64u_decode, b64u_decode_array, b64u_encode, canonical_pair_init_message,
    canonical_relay_auth_message, derive_session_key, methods, open, open_envelope, random_b64u,
    random_pair_token_hex, seal_envelope_with_nonce, seal_with_nonce, sign_pair_init,
    sign_relay_auth, verify_pair_init_signature, verify_relay_auth, ApprovalDecision,
    AuthErrorCode, AuthErrorFrame, AuthHelloFrame, AuthOkFrame, EncryptedEnvelope,
    EphemeralX25519KeyPair, IdentityKeyPair, JsonRpcEventNotification, JsonRpcMessage,
    JsonRpcRequest, JsonRpcResponse, MobileAlertDismissParams, MobileAlertDismissResult,
    MobileApprovalChangedEvent, MobileApprovalItem, MobileApprovalsListParams,
    MobileApprovalsListResult, MobileApprovalsResolveParams, MobileApprovalsResolveResult,
    MobileAssistantSummary, MobileAssistantsListParams, MobileAssistantsListResult,
    MobileChatAbortParams, MobileChatAbortResult, MobileChatDeltaEvent, MobileChatSendParams,
    MobileChatSendResult, MobileChatTurn, MobileChatTurnStateEvent, MobileCockpitAlert,
    MobileCockpitMission, MobileCockpitOverviewParams, MobileCockpitOverviewResult,
    MobileCockpitUpdatedEvent, MobileEventEnvelope, MobileEventKind, MobileEventsSyncParams,
    MobileEventsSyncResult, MobileHostHeartbeatEvent, MobileHostStatusParams,
    MobileHostStatusResult, MobileJobAction, MobileJobActionParams, MobileJobActionResult,
    MobileJobDetailParams, MobileJobDetailResult, MobileJobKind, MobileJobSummary,
    MobileSessionHistoryParams, MobileSessionHistoryResult, MobileSessionSubscribeParams,
    MobileSessionSubscribeResult, MobileSessionSummary, MobileSessionsListParams,
    MobileSessionsListResult, MobileToolCallSummary, PairInitFrame, PairOkFrame, PairingEndpoints,
    PairingQrPayload, ProtocolError, ProtocolFrame, RelayErrorCode, RelayFrame,
    RelayHealthResponse, RelayRole, RpcId, SessionCipher, SESSION_KEY_INFO,
};
use serde::Deserialize;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GoldenVectors {
    version: u8,
    info: String,
    host: KeyVector,
    client: KeyVector,
    ecdh: EcdhVector,
    aead: AeadVector,
    signatures: SignaturesVector,
    qr: QrVector,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KeyVector {
    ed25519_seed_hex: String,
    ed25519_pub_b64u: String,
    x25519_seed_hex: String,
    x25519_pub_b64u: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EcdhVector {
    shared_secret_b64u: String,
    salt_b64u: String,
    session_key_b64u: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AeadVector {
    nonce_b64u: String,
    plaintext: String,
    ciphertext_b64u: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SignaturesVector {
    relay_auth: RelayAuthVector,
    pair_init: PairInitVector,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RelayAuthVector {
    role: RelayRole,
    device_id: String,
    challenge_b64u: String,
    message: String,
    signature_b64u: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairInitVector {
    host_id: String,
    client_id: String,
    client_x25519_b64u: String,
    pair_token: String,
    ts: i64,
    message: String,
    signature_b64u: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct QrVector {
    payload: PairingQrPayload,
    uri: String,
}

fn load_golden_vectors() -> GoldenVectors {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let path = manifest_dir
        .join("../../../..")
        .join("docs/mobile/crypto-v1-vectors.json");
    let raw = std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("failed to read golden vectors at {}: {e}", path.display()));
    serde_json::from_str(&raw).expect("failed to parse crypto-v1-vectors.json")
}

#[test]
fn golden_vectors_byte_for_byte() {
    let v = load_golden_vectors();
    assert_eq!(v.version, 1);
    assert_eq!(v.info.as_bytes(), SESSION_KEY_INFO);

    // 1. Host & client identity derivation from seeds
    let host = IdentityKeyPair::from_seed_hex(&v.host.ed25519_seed_hex, &v.host.x25519_seed_hex)
        .expect("host seed import");
    assert_eq!(host.device_id(), v.host.ed25519_pub_b64u);
    assert_eq!(host.ed25519_public_b64u(), v.host.ed25519_pub_b64u);
    assert_eq!(host.x25519_public_b64u(), v.host.x25519_pub_b64u);

    let client =
        IdentityKeyPair::from_seed_hex(&v.client.ed25519_seed_hex, &v.client.x25519_seed_hex)
            .expect("client seed import");
    assert_eq!(client.device_id(), v.client.ed25519_pub_b64u);
    assert_eq!(client.ed25519_public_b64u(), v.client.ed25519_pub_b64u);
    assert_eq!(client.x25519_public_b64u(), v.client.x25519_pub_b64u);

    // Seed export round-trip
    let host_seeds = host.to_serialized_seeds();
    assert_eq!(host_seeds.ed25519_seed_hex, v.host.ed25519_seed_hex);
    assert_eq!(host_seeds.x25519_seed_hex, v.host.x25519_seed_hex);
    let host_reloaded = IdentityKeyPair::from_serialized_seeds(&host_seeds).unwrap();
    assert_eq!(host_reloaded.device_id(), host.device_id());

    // 2. X25519 ECDH shared secret (both directions)
    let shared_from_host = host
        .x25519_diffie_hellman_b64u(&v.client.x25519_pub_b64u)
        .expect("host DH");
    let shared_from_client = client
        .x25519_diffie_hellman_b64u(&v.host.x25519_pub_b64u)
        .expect("client DH");
    assert_eq!(shared_from_host, shared_from_client);
    assert_eq!(b64u_encode(&shared_from_host), v.ecdh.shared_secret_b64u);

    // 3. HKDF-SHA256 session key derivation
    let salt = b64u_decode_array::<32>(&v.ecdh.salt_b64u, "salt").expect("salt decode");
    let session_key = derive_session_key(&shared_from_host, &salt).expect("hkdf derive");
    assert_eq!(b64u_encode(&session_key), v.ecdh.session_key_b64u);

    // 4. AES-256-GCM encryption & decryption
    let nonce = b64u_decode_array::<12>(&v.aead.nonce_b64u, "nonce").expect("nonce decode");
    let sealed = seal_with_nonce(&session_key, &nonce, v.aead.plaintext.as_bytes())
        .expect("aes-256-gcm seal");
    assert_eq!(b64u_encode(&sealed), v.aead.ciphertext_b64u);

    let opened = open(&session_key, &nonce, &sealed).expect("aes-256-gcm open");
    assert_eq!(String::from_utf8(opened).unwrap(), v.aead.plaintext);

    // Envelope format & round-trip
    let env = seal_envelope_with_nonce(&session_key, &nonce, v.aead.plaintext.as_bytes())
        .expect("seal envelope");
    assert_eq!(
        env,
        EncryptedEnvelope {
            t: "enc".to_string(),
            n: v.aead.nonce_b64u.clone(),
            c: v.aead.ciphertext_b64u.clone(),
        }
    );
    let env_plain = open_envelope(&session_key, &env).expect("open envelope");
    assert_eq!(String::from_utf8(env_plain).unwrap(), v.aead.plaintext);

    // Tampered ciphertext must fail authentication
    let mut tampered = b64u_decode(&v.aead.ciphertext_b64u).unwrap();
    tampered[0] ^= 0x01;
    let tampered_env = EncryptedEnvelope::new(v.aead.nonce_b64u.clone(), b64u_encode(&tampered));
    assert!(matches!(
        open_envelope(&session_key, &tampered_env),
        Err(ProtocolError::DecryptionFailed)
    ));

    // 5. relayAuth canonical payload + Ed25519 sign/verify
    let ra = &v.signatures.relay_auth;
    let ra_msg = canonical_relay_auth_message(ra.role, &ra.device_id, &ra.challenge_b64u);
    assert_eq!(ra_msg, ra.message);
    let ra_sig = sign_relay_auth(&host, ra.role, &ra.challenge_b64u);
    assert_eq!(ra_sig, ra.signature_b64u);
    verify_relay_auth(ra.role, &ra.device_id, &ra.challenge_b64u, &ra_sig)
        .expect("relay_auth verify");
    assert!(matches!(
        verify_relay_auth(
            RelayRole::Client,
            &ra.device_id,
            &ra.challenge_b64u,
            &ra_sig
        ),
        Err(ProtocolError::InvalidSignature)
    ));

    // 6. pairInit canonical payload + Ed25519 sign/verify
    let pi = &v.signatures.pair_init;
    let pi_msg = canonical_pair_init_message(
        &pi.host_id,
        &pi.client_id,
        &pi.client_x25519_b64u,
        &pi.pair_token,
        pi.ts,
    );
    assert_eq!(pi_msg, pi.message);
    let pi_sig = sign_pair_init(&client, &pi.host_id, &pi.pair_token, pi.ts);
    assert_eq!(pi_sig, pi.signature_b64u);
    verify_pair_init_signature(
        &pi.host_id,
        &pi.client_id,
        &pi.client_x25519_b64u,
        &pi.pair_token,
        pi.ts,
        &pi_sig,
    )
    .expect("pair_init verify");

    let pi_frame =
        PairInitFrame::new_signed(&client, &pi.host_id, "Pixel 9 Pro", &pi.pair_token, pi.ts);
    assert_eq!(pi_frame.sig, pi.signature_b64u);
    pi_frame.verify(pi.ts + 120).expect("within replay window");
    assert!(matches!(
        pi_frame.verify(pi.ts + 301),
        Err(ProtocolError::ClockSkew { .. })
    ));

    // 7. QR pairing URI parse & encode byte-for-byte
    let parsed_qr = PairingQrPayload::from_uri(&v.qr.uri).expect("parse golden QR URI");
    assert_eq!(parsed_qr, v.qr.payload);
    let encoded_uri = v.qr.payload.to_uri().expect("encode golden QR URI");
    assert_eq!(encoded_uri, v.qr.uri);
}

#[test]
fn pairing_and_resume_handshakes_derive_matching_session_ciphers() {
    let host = IdentityKeyPair::generate();
    let client = IdentityKeyPair::generate();
    let now = 1_797_253_800i64;
    let pair_token = random_pair_token_hex();
    assert_eq!(pair_token.len(), 64);

    // --- Initial Pairing (`pair_init` -> `pair_ok`) ---
    let pair_init =
        PairInitFrame::new_signed(&client, host.device_id(), "Pixel 9 Pro", &pair_token, now);
    let wire_init = serde_json::to_string(&ProtocolFrame::PairInit(pair_init.clone())).unwrap();
    let decoded_init: ProtocolFrame = serde_json::from_str(&wire_init).unwrap();
    let ProtocolFrame::PairInit(host_rx_init) = decoded_init else {
        panic!("expected PairInit frame");
    };
    host_rx_init
        .verify(now + 2)
        .expect("host verifies pair_init");

    let pair_salt = random_b64u::<32>();
    let pair_ok = PairOkFrame::new_signed(
        &host,
        &host_rx_init.client_id,
        "Flint-Host-Example",
        &pair_salt,
        now + 2,
    );
    let wire_ok = serde_json::to_string(&ProtocolFrame::PairOk(pair_ok)).unwrap();
    let ProtocolFrame::PairOk(client_rx_ok) = serde_json::from_str(&wire_ok).unwrap() else {
        panic!("expected PairOk frame");
    };
    client_rx_ok
        .verify(&client.device_id(), now + 3)
        .expect("client verifies pair_ok");

    let host_shared = host
        .x25519_diffie_hellman_b64u(&host_rx_init.client_x25519)
        .unwrap();
    let client_shared = client
        .x25519_diffie_hellman_b64u(&client_rx_ok.host_x25519)
        .unwrap();
    let host_cipher =
        SessionCipher::from_shared_secret_b64u_salt(&host_shared, &pair_salt).unwrap();
    let client_cipher =
        SessionCipher::from_shared_secret_b64u_salt(&client_shared, &client_rx_ok.session_salt)
            .unwrap();
    assert_eq!(host_cipher.key_bytes(), client_cipher.key_bytes());

    // --- Session Resume (`auth_hello` -> `auth_ok`) ---
    let client_eph = EphemeralX25519KeyPair::generate();
    let client_nonce = random_b64u::<32>();
    let auth_hello = AuthHelloFrame::new_signed(
        &client,
        host.device_id(),
        client_eph.public_b64u(),
        &client_nonce,
        now + 10,
    );
    auth_hello
        .verify(now + 11)
        .expect("host verifies auth_hello");

    let host_eph = EphemeralX25519KeyPair::generate();
    let resume_salt = random_b64u::<32>();
    let auth_ok = AuthOkFrame::new_signed(
        &host,
        &auth_hello.client_id,
        "Flint-Host-Example",
        host_eph.public_b64u(),
        &auth_hello.client_nonce,
        &resume_salt,
        now + 11,
    );
    auth_ok
        .verify(&client.device_id(), &client_nonce, now + 12)
        .expect("client verifies auth_ok");

    // Nonce mismatch must be rejected
    assert!(matches!(
        auth_ok.verify(&client.device_id(), &random_b64u::<32>(), now + 12),
        Err(ProtocolError::NonceMismatch)
    ));

    let host_resume_shared = host_eph
        .diffie_hellman_b64u(&auth_hello.client_ephemeral_x25519)
        .unwrap();
    let client_resume_shared = client_eph
        .diffie_hellman_b64u(&auth_ok.host_ephemeral_x25519)
        .unwrap();
    let host_resume_cipher =
        SessionCipher::from_shared_secret_b64u_salt(&host_resume_shared, &resume_salt).unwrap();
    let client_resume_cipher =
        SessionCipher::from_shared_secret_b64u_salt(&client_resume_shared, &auth_ok.session_salt)
            .unwrap();
    assert_eq!(
        host_resume_cipher.key_bytes(),
        client_resume_cipher.key_bytes()
    );
    assert_ne!(host_resume_cipher.key_bytes(), host_cipher.key_bytes());

    // Encrypted JSON-RPC exchange over resumed session
    let req = JsonRpcRequest::with_empty_params("req_1", methods::MOBILE_HOST_STATUS);
    let env = client_resume_cipher.seal_json(&req).unwrap();
    let decrypted_msg: JsonRpcMessage = host_resume_cipher.open_json(&env).unwrap();
    assert_eq!(decrypted_msg, JsonRpcMessage::Request(req));
}

#[test]
fn relay_frames_and_auth_error_wire_shapes() {
    let err_frame = ProtocolFrame::AuthError(AuthErrorFrame::new(
        AuthErrorCode::ExpiredToken,
        "Pairing token expired",
    ));
    let json = serde_json::to_value(&err_frame).unwrap();
    assert_eq!(json["t"], "auth_error");
    assert_eq!(json["code"], "expired_token");

    let fwd_in = RelayFrame::forward_from_client("client_abc", serde_json::json!({"t":"ping"}));
    let fwd_in_val = serde_json::to_value(&fwd_in).unwrap();
    assert_eq!(fwd_in_val["t"], "relay_fwd");
    assert_eq!(fwd_in_val["from"], "client_abc");
    assert!(fwd_in_val.get("to").is_none());

    let fwd_out = RelayFrame::forward_to_client("client_abc", serde_json::json!({"t":"pong"}));
    let fwd_out_val = serde_json::to_value(&fwd_out).unwrap();
    assert_eq!(fwd_out_val["t"], "relay_fwd");
    assert_eq!(fwd_out_val["to"], "client_abc");
    assert!(fwd_out_val.get("from").is_none());

    let ready: RelayFrame =
        serde_json::from_str(r#"{"t":"relay_ready","peerOnline":true}"#).unwrap();
    assert_eq!(ready, RelayFrame::Ready { peer_online: true });

    let status: RelayFrame =
        serde_json::from_str(r#"{"t":"relay_peer_status","peerId":"host_1","online":false}"#)
            .unwrap();
    assert_eq!(
        status,
        RelayFrame::PeerStatus {
            peer_id: "host_1".to_string(),
            online: false
        }
    );

    let r_err = RelayFrame::error(RelayErrorCode::HostOffline, "Target host is offline");
    let r_err_val = serde_json::to_value(&r_err).unwrap();
    assert_eq!(r_err_val["t"], "relay_error");
    assert_eq!(r_err_val["code"], "host_offline");

    let health = RelayHealthResponse {
        ok: true,
        version: "1".to_string(),
        hosts_online: 2,
        clients_online: 5,
    };
    let health_val = serde_json::to_value(&health).unwrap();
    assert_eq!(health_val["hostsOnline"], 2);
    assert_eq!(health_val["clientsOnline"], 5);
}

#[test]
fn qr_uri_lan_only_and_validation() {
    let host = IdentityKeyPair::generate();
    let qr = PairingQrPayload {
        v: 1,
        host_id: host.device_id(),
        host_name: "Dev-PC".to_string(),
        host_x25519: host.x25519_public_b64u(),
        pair_token: random_pair_token_hex(),
        exp: 1_797_254_100,
        endpoints: PairingEndpoints {
            lan: vec!["ws://192.0.2.50:18790/mobile/v1".to_string()],
            relay: None,
        },
    };
    let uri = qr.to_uri().unwrap();
    assert!(uri.starts_with("flint://pair/v1?d="));
    let decoded = PairingQrPayload::from_uri(&uri).unwrap();
    assert_eq!(decoded, qr);
    assert!(decoded.endpoints.relay.is_none());

    assert!(PairingQrPayload::from_uri("https://example.com/pair").is_err());
    assert!(PairingQrPayload::from_uri("flint://pair/v1").is_err());
}

#[test]
fn all_14_rpc_methods_and_5_events_round_trip() {
    // 1. mobile.host.status
    let _: MobileHostStatusParams = serde_json::from_str("{}").unwrap();
    let status_res = MobileHostStatusResult {
        host_id: "host1".into(),
        host_name: "PC".into(),
        daemon_version: "1.0.12".into(),
        active_assistants: 3,
        pending_approvals: 1,
        running_jobs: 2,
        epoch: 1_797_253_000,
        latest_seq: 42,
    };
    let resp = JsonRpcResponse::ok(RpcId::from("req_1"), &status_res).unwrap();
    let msg: JsonRpcMessage = serde_json::from_value(serde_json::to_value(&resp).unwrap()).unwrap();
    assert_eq!(msg, JsonRpcMessage::Response(resp));

    // 2. mobile.events.sync
    let sync_params = MobileEventsSyncParams {
        after_seq: 10,
        epoch: 1_797_253_000,
        limit: Some(50),
    };
    let _: MobileEventsSyncParams =
        serde_json::from_value(serde_json::to_value(&sync_params).unwrap()).unwrap();
    let ev = MobileEventEnvelope::new(
        42,
        1_797_253_000,
        MobileEventKind::HostHeartbeat,
        &MobileHostHeartbeatEvent {
            host_id: "host1".into(),
            epoch: 1_797_253_000,
            latest_seq: 42,
            ts: 1_797_253_888,
        },
    )
    .unwrap();
    let notif = JsonRpcEventNotification::new(ev.clone());
    let notif_msg: JsonRpcMessage =
        serde_json::from_value(serde_json::to_value(&notif).unwrap()).unwrap();
    assert_eq!(notif_msg, JsonRpcMessage::Event(notif));
    let sync_res = MobileEventsSyncResult {
        epoch: 1_797_253_000,
        latest_seq: 42,
        truncated: false,
        events: vec![ev],
    };
    let _: MobileEventsSyncResult =
        serde_json::from_value(serde_json::to_value(&sync_res).unwrap()).unwrap();

    // 3. mobile.assistants.list
    let _: MobileAssistantsListParams = serde_json::from_str("{}").unwrap();
    let assistant = MobileAssistantSummary {
        assistant_id: "a1".into(),
        name: "Coder".into(),
        role: Some("Engineer".into()),
        avatar: None,
        emoji: None,
        status: "idle".into(),
        active_session_id: Some("s1".into()),
        unread_count: 0,
        updated_at: Some(1_797_253_800),
    };
    let _: MobileAssistantsListResult = serde_json::from_value(
        serde_json::to_value(&MobileAssistantsListResult {
            assistants: vec![assistant.clone()],
        })
        .unwrap(),
    )
    .unwrap();

    // 4. mobile.sessions.list
    let _: MobileSessionsListParams = serde_json::from_value(
        serde_json::to_value(&MobileSessionsListParams {
            assistant_id: "a1".into(),
            limit: Some(20),
        })
        .unwrap(),
    )
    .unwrap();
    let _: MobileSessionsListResult = serde_json::from_value(
        serde_json::to_value(&MobileSessionsListResult {
            sessions: vec![MobileSessionSummary {
                session_id: "s1".into(),
                assistant_id: "a1".into(),
                title: "Build M0".into(),
                status: "active".into(),
                turn_count: 4,
                last_message_preview: Some("Done".into()),
                created_at: 100,
                updated_at: 200,
            }],
        })
        .unwrap(),
    )
    .unwrap();

    // 5. mobile.session.history
    let _: MobileSessionHistoryParams = serde_json::from_value(
        serde_json::to_value(&MobileSessionHistoryParams {
            assistant_id: "a1".into(),
            session_id: "s1".into(),
            before_turn_id: None,
            limit: Some(30),
        })
        .unwrap(),
    )
    .unwrap();
    let _: MobileSessionHistoryResult = serde_json::from_value(
        serde_json::to_value(&MobileSessionHistoryResult {
            session_id: "s1".into(),
            turns: vec![MobileChatTurn {
                turn_id: "t1".into(),
                role: "assistant".into(),
                content: "Hello".into(),
                state: "completed".into(),
                created_at: 100,
                updated_at: Some(105),
                tool_calls: vec![MobileToolCallSummary {
                    id: "tc1".into(),
                    name: "read_file".into(),
                    status: "done".into(),
                    summary: Some("Read Cargo.toml".into()),
                }],
            }],
            has_more: false,
        })
        .unwrap(),
    )
    .unwrap();

    // 6. mobile.chat.send
    let _: MobileChatSendParams = serde_json::from_value(
        serde_json::to_value(&MobileChatSendParams {
            assistant_id: "a1".into(),
            session_id: Some("s1".into()),
            content: "Run tests".into(),
            mode: Some("code".into()),
        })
        .unwrap(),
    )
    .unwrap();
    let _: MobileChatSendResult = serde_json::from_value(
        serde_json::to_value(&MobileChatSendResult {
            session_id: "s1".into(),
            turn_id: "t2".into(),
            queued: false,
        })
        .unwrap(),
    )
    .unwrap();

    // 7. mobile.chat.abort
    let _: MobileChatAbortParams = serde_json::from_value(
        serde_json::to_value(&MobileChatAbortParams {
            assistant_id: "a1".into(),
            session_id: "s1".into(),
        })
        .unwrap(),
    )
    .unwrap();
    let _: MobileChatAbortResult = serde_json::from_value(
        serde_json::to_value(&MobileChatAbortResult { aborted: true }).unwrap(),
    )
    .unwrap();

    // 8. mobile.session.subscribe
    let sub_params = MobileSessionSubscribeParams {
        assistant_id: "a1".into(),
        session_id: None,
    };
    let sub_val = serde_json::to_value(&sub_params).unwrap();
    assert!(sub_val.get("sessionId").unwrap().is_null());
    let _: MobileSessionSubscribeParams = serde_json::from_value(sub_val).unwrap();
    let _: MobileSessionSubscribeResult = serde_json::from_value(
        serde_json::to_value(&MobileSessionSubscribeResult {
            subscribed: true,
            latest_seq: 42,
            epoch: 1_797_253_000,
        })
        .unwrap(),
    )
    .unwrap();

    // 9 & 10. mobile.approvals.list & mobile.approvals.resolve
    let approval = MobileApprovalItem {
        approval_id: "apr_1".into(),
        assistant_id: Some("a1".into()),
        session_id: Some("s1".into()),
        kind: "tool".into(),
        title: "Run cargo test".into(),
        description: None,
        status: "pending".into(),
        tool_name: Some("run_command".into()),
        risk_level: Some("low".into()),
        created_at: 100,
        resolved_at: None,
        decision: None,
        note: None,
    };
    let _: MobileApprovalsListParams = serde_json::from_value(
        serde_json::to_value(&MobileApprovalsListParams {
            include_resolved: Some(true),
        })
        .unwrap(),
    )
    .unwrap();
    let _: MobileApprovalsListResult = serde_json::from_value(
        serde_json::to_value(&MobileApprovalsListResult {
            pending: vec![approval.clone()],
            recent_resolved: Some(vec![]),
        })
        .unwrap(),
    )
    .unwrap();
    let resolve_params = MobileApprovalsResolveParams {
        approval_id: "apr_1".into(),
        decision: ApprovalDecision::AllowOnce,
        note: Some("Looks good".into()),
    };
    let resolve_val = serde_json::to_value(&resolve_params).unwrap();
    assert_eq!(resolve_val["decision"], "allow_once");
    let _: MobileApprovalsResolveParams = serde_json::from_value(resolve_val).unwrap();
    let _: MobileApprovalsResolveResult = serde_json::from_value(
        serde_json::to_value(&MobileApprovalsResolveResult {
            ok: true,
            approval_id: "apr_1".into(),
        })
        .unwrap(),
    )
    .unwrap();

    // 11. mobile.cockpit.overview
    let _: MobileCockpitOverviewParams = serde_json::from_str("{}").unwrap();
    let _: MobileCockpitOverviewResult = serde_json::from_value(
        serde_json::to_value(&MobileCockpitOverviewResult {
            missions: vec![MobileCockpitMission {
                mission_id: "m1".into(),
                title: "M0-Rust".into(),
                status: "running".into(),
                lead_assistant_id: Some("a1".into()),
                updated_at: 200,
            }],
            assistants: vec![assistant],
            bg_jobs: vec![MobileJobSummary {
                id: "j1".into(),
                kind: MobileJobKind::BgJob,
                title: "cargo test".into(),
                status: "running".into(),
                exit_code: None,
                updated_at: 200,
            }],
            workers: vec![MobileJobSummary {
                id: "w1".into(),
                kind: MobileJobKind::Worker,
                title: "verifier".into(),
                status: "done".into(),
                exit_code: Some(0),
                updated_at: 201,
            }],
            alerts: vec![MobileCockpitAlert {
                alert_id: "al1".into(),
                kind: "stalled_worker".into(),
                severity: "warn".into(),
                title: "Worker slow".into(),
                message: "No output for 5m".into(),
                created_at: 199,
            }],
            updated_at: 201,
        })
        .unwrap(),
    )
    .unwrap();

    // 12 & 13. mobile.job.detail & mobile.job.action
    let _: MobileJobDetailParams = serde_json::from_value(
        serde_json::to_value(&MobileJobDetailParams {
            kind: MobileJobKind::BgJob,
            id: "j1".into(),
            tail_lines: Some(50),
        })
        .unwrap(),
    )
    .unwrap();
    let _: MobileJobDetailResult = serde_json::from_value(
        serde_json::to_value(&MobileJobDetailResult {
            id: "j1".into(),
            kind: MobileJobKind::BgJob,
            title: "cargo test".into(),
            status: "succeeded".into(),
            exit_code: Some(0),
            log_tail: vec!["test result: ok.".into()],
            updated_at: 205,
        })
        .unwrap(),
    )
    .unwrap();
    let job_action = MobileJobActionParams {
        kind: MobileJobKind::Worker,
        id: "w1".into(),
        action: MobileJobAction::Send,
        message: Some("continue".into()),
    };
    let job_action_val = serde_json::to_value(&job_action).unwrap();
    assert_eq!(job_action_val["kind"], "worker");
    assert_eq!(job_action_val["action"], "send");
    let _: MobileJobActionParams = serde_json::from_value(job_action_val).unwrap();
    let _: MobileJobActionResult =
        serde_json::from_value(serde_json::to_value(&MobileJobActionResult { ok: true }).unwrap())
            .unwrap();

    // 14. mobile.alert.dismiss
    let _: MobileAlertDismissParams = serde_json::from_value(
        serde_json::to_value(&MobileAlertDismissParams {
            alert_id: None,
            dismiss_all: Some(true),
            run_patrol: Some(false),
        })
        .unwrap(),
    )
    .unwrap();
    let _: MobileAlertDismissResult = serde_json::from_value(
        serde_json::to_value(&MobileAlertDismissResult { ok: true }).unwrap(),
    )
    .unwrap();

    // Remaining 4 event payloads
    let _ = MobileEventEnvelope::new(
        1,
        10,
        MobileEventKind::ChatDelta,
        &MobileChatDeltaEvent {
            assistant_id: "a1".into(),
            session_id: "s1".into(),
            turn_id: "t1".into(),
            delta: "hi".into(),
            channel: Some("content".into()),
        },
    )
    .unwrap();
    let _ = MobileEventEnvelope::new(
        2,
        10,
        MobileEventKind::ChatTurnState,
        &MobileChatTurnStateEvent {
            assistant_id: "a1".into(),
            session_id: "s1".into(),
            turn_id: "t1".into(),
            state: "running".into(),
            error: None,
        },
    )
    .unwrap();
    let _ = MobileEventEnvelope::new(
        3,
        10,
        MobileEventKind::ApprovalChanged,
        &MobileApprovalChangedEvent {
            action: "created".into(),
            approval,
            pending_count: 1,
        },
    )
    .unwrap();
    let _ = MobileEventEnvelope::new(
        4,
        10,
        MobileEventKind::CockpitUpdated,
        &MobileCockpitUpdatedEvent {
            reason: Some("job_done".into()),
            active_missions: Some(1),
            running_jobs: Some(0),
            pending_approvals: Some(1),
            alerts_count: Some(0),
            updated_at: 210,
        },
    )
    .unwrap();
}
