use serde_json::json;

use crate::{
    compute_room_auth_tag, derive_room_routing_key, open_key_envelope, open_room_event,
    seal_key_envelope_with_nonce, seal_room_event, seal_room_event_with_nonce,
    sign_room_relay_auth, verify_envelope_signature, verify_room_relay_auth, ChatMessagePayload,
    CollabInviteToken, CollabProtocolError, EpochKeyEntry, HlcClock, HlcTimestamp,
    IdentityKeyPair, JoinRequest, MentionTarget, RoomAccessTier, RoomEventPayload, SenderRole,
    SyncVector, WrappedRoomKeys,
};

fn alice_identity() -> IdentityKeyPair {
    IdentityKeyPair::from_seeds([0x11; 32], [0x22; 32])
}

fn bob_identity() -> IdentityKeyPair {
    IdentityKeyPair::from_seeds([0x33; 32], [0x44; 32])
}

fn carol_identity() -> IdentityKeyPair {
    IdentityKeyPair::from_seeds([0x55; 32], [0x66; 32])
}

#[test]
fn golden_vector_room_event_seal_and_open_is_deterministic() {
    let alice = alice_identity();
    let room_key = [0xA5; 32];
    let nonce = [0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0A, 0x0B, 0x0C];
    let payload = RoomEventPayload::chat_message(ChatMessagePayload {
        thread_id: Some("main".to_string()),
        body_markdown: "Hello deterministic golden vector".to_string(),
        mentions: vec![MentionTarget {
            room_agent_id: "alice:assistant-1".to_string(),
            principal_id: Some(alice.device_id()),
            display_name: Some("AgentA".to_string()),
        }],
        reply_to_event_id: None,
        sender_role: SenderRole::Human,
        sender_agent_id: None,
        sender_display_name: Some("Alice".to_string()),
    })
    .unwrap();

    let env1 = seal_room_event_with_nonce(
        &alice,
        &room_key,
        "rm_golden_001",
        1,
        "evt_0001",
        1,
        "1797354000000:0000:alice",
        vec![],
        &payload,
        &nonce,
    )
    .unwrap();

    let env2 = seal_room_event_with_nonce(
        &alice,
        &room_key,
        "rm_golden_001",
        1,
        "evt_0001",
        1,
        "1797354000000:0000:alice",
        vec![],
        &payload,
        &nonce,
    )
    .unwrap();

    // Exact byte-for-byte determinism across runs.
    assert_eq!(env1, env2);
    assert_eq!(env1.nonce, "AQIDBAUGBwgJCgsM");
    assert_eq!(env1.sender_device_id, alice.device_id());
    assert!(!env1.ciphertext.contains("golden vector"));

    // Verify and decrypt cleanly.
    verify_envelope_signature(&env1).unwrap();
    let decoded: RoomEventPayload = open_room_event(&room_key, &env1).unwrap();
    assert_eq!(decoded, payload);
}

#[test]
fn tamper_rejection_on_aad_header_ciphertext_and_signature() {
    let alice = alice_identity();
    let room_key = [0x77; 32];
    let payload = RoomEventPayload::chat_message(ChatMessagePayload {
        thread_id: None,
        body_markdown: "integrity check".to_string(),
        mentions: vec![],
        reply_to_event_id: None,
        sender_role: SenderRole::Human,
        sender_agent_id: None,
        sender_display_name: None,
    })
    .unwrap();

    let env = seal_room_event(
        &alice,
        &room_key,
        "rm_tamper_001",
        1,
        "evt_100",
        7,
        "1797354000000:0001:alice",
        vec!["evt_099".to_string()],
        &payload,
    )
    .unwrap();

    // 1. Tamper sender_seq -> signature fails immediately.
    let mut bad_seq = env.clone();
    bad_seq.sender_seq = 8;
    assert!(matches!(
        open_room_event::<RoomEventPayload>(&room_key, &bad_seq),
        Err(CollabProtocolError::InvalidSignature { .. })
    ));

    // 2. Tamper room_id -> signature fails.
    let mut bad_room = env.clone();
    bad_room.room_id = "rm_other_room".to_string();
    assert!(matches!(
        open_room_event::<RoomEventPayload>(&room_key, &bad_room),
        Err(CollabProtocolError::InvalidSignature { .. })
    ));

    // 3. Re-sign with a forged room_id (without re-encrypting) -> AEAD AAD check rejects!
    let mut forged_aad = env.clone();
    forged_aad.room_id = "rm_forged_aad".to_string();
    let forged_sig_bytes = crate::canonical_envelope_signing_bytes(
        &forged_aad.t,
        &forged_aad.room_id,
        forged_aad.epoch,
        &forged_aad.event_id,
        &forged_aad.sender_device_id,
        forged_aad.sender_seq,
        &forged_aad.hlc,
        &forged_aad.prev_heads,
        &forged_aad.nonce,
        &forged_aad.ciphertext,
    );
    forged_aad.sig = alice.sign_b64u(&forged_sig_bytes);
    assert!(matches!(
        open_room_event::<RoomEventPayload>(&room_key, &forged_aad),
        Err(CollabProtocolError::DecryptionFailed)
    ));

    // 4. Tamper ciphertext bit -> signature fails before decrypt.
    let mut bad_ct = env.clone();
    bad_ct.ciphertext.push('A');
    assert!(open_room_event::<RoomEventPayload>(&room_key, &bad_ct).is_err());

    // 5. Wrong tag -> rejected.
    let mut bad_tag = env.clone();
    bad_tag.t = "other_frame".to_string();
    assert!(matches!(
        open_room_event::<RoomEventPayload>(&room_key, &bad_tag),
        Err(CollabProtocolError::UnexpectedTag { .. })
    ));
}

#[test]
fn rekey_enforces_backward_isolation_after_member_removal() {
    let alice = alice_identity();
    let bob = bob_identity();
    let carol = carol_identity();

    let key_epoch_1 = [0x10; 32];
    let key_epoch_2 = [0x20; 32];
    let room_id = "rm_rekey_test";

    // Epoch 1: Bob and Carol both receive key_epoch_1.
    let env_e1 = seal_room_event(
        &alice,
        &key_epoch_1,
        room_id,
        1,
        "evt_e1",
        1,
        "1797354000001:0000:alice",
        vec![],
        &json!({"kind": "chat.message", "data": {"bodyMarkdown": "epoch 1 secret"}}),
    )
    .unwrap();
    let dec_e1: RoomEventPayload = open_room_event(&key_epoch_1, &env_e1).unwrap();
    assert_eq!(dec_e1.as_chat_message().unwrap().body_markdown, "epoch 1 secret");

    // Carol is removed -> Alice rotates to key_epoch_2 and wraps it ONLY for Bob.
    let wrapped_for_bob = WrappedRoomKeys {
        room_id: room_id.to_string(),
        current_epoch: 2,
        keys: vec![EpochKeyEntry::from_bytes(2, &key_epoch_2)],
        routing_key_b64u: None,
        routing_generation: 2,
        members_snapshot: Vec::new(),
    };
    let key_env = seal_key_envelope_with_nonce(
        &alice,
        &bob.device_id(),
        &bob.x25519_public_b64u(),
        &wrapped_for_bob,
        &[0x99; 12],
    )
    .unwrap();

    // Bob opens the KeyEnvelope; Carol cannot open Bob's KeyEnvelope.
    let unwrapped = open_key_envelope(&bob, &key_env, Some(&alice.device_id())).unwrap();
    assert_eq!(unwrapped.current_epoch, 2);
    assert_eq!(unwrapped.keys[0].key_bytes().unwrap(), key_epoch_2);
    assert!(open_key_envelope(&carol, &key_env, Some(&alice.device_id())).is_err());

    // Epoch 2 message encrypted with key_epoch_2.
    let env_e2 = seal_room_event(
        &alice,
        &key_epoch_2,
        room_id,
        2,
        "evt_e2",
        2,
        "1797354000002:0000:alice",
        vec!["evt_e1".to_string()],
        &json!({"kind": "chat.message", "data": {"bodyMarkdown": "post-removal secret"}}),
    )
    .unwrap();

    // Bob decrypts epoch 2; Carol (holding only key_epoch_1) CANNOT decrypt epoch 2!
    let bob_dec: RoomEventPayload = open_room_event(&key_epoch_2, &env_e2).unwrap();
    assert_eq!(
        bob_dec.as_chat_message().unwrap().body_markdown,
        "post-removal secret"
    );
    assert!(matches!(
        open_room_event::<RoomEventPayload>(&key_epoch_1, &env_e2),
        Err(CollabProtocolError::DecryptionFailed)
    ));
}

#[test]
fn invite_token_and_join_request_roundtrip_and_expiry() {
    let alice = alice_identity();
    let bob = bob_identity();
    let routing_key = derive_room_routing_key("rm_invite_01", &[0xAB; 32]).unwrap();

    let token = CollabInviteToken::create_signed(
        &alice,
        "rm_invite_01",
        "Core Engine Room",
        vec!["wss://relay.example.com/v2/room".to_string()],
        &routing_key,
        1_800_000_000,
    )
    .unwrap();

    let uri = token.encode_uri().unwrap();
    assert!(uri.starts_with("flint-collab:v1:"));
    let parsed = CollabInviteToken::decode_uri(&uri).unwrap();
    assert_eq!(parsed, token);

    // Valid before expiry.
    parsed.verify(1_799_999_900).unwrap();
    // Expired after expiry.
    assert!(matches!(
        parsed.verify(1_800_000_001),
        Err(CollabProtocolError::InviteExpired { .. })
    ));

    // Tampered room_name fails signature check.
    let mut tampered = parsed.clone();
    tampered.room_name = "Evil Room".to_string();
    assert!(matches!(
        tampered.verify(1_799_999_900),
        Err(CollabProtocolError::InvalidSignature { .. })
    ));

    // JoinRequest signs and verifies WITHOUT exposing invite_secret to the Relay (P0-04).
    let join_req = JoinRequest::create_signed_from_token(&bob, &parsed, "Bob").unwrap();
    let req_json = serde_json::to_string(&join_req).unwrap();
    assert!(
        !req_json.contains(&parsed.invite_secret),
        "invite_secret must NEVER appear on the wire in JoinRequest"
    );
    let secret = parsed.invite_secret_bytes().unwrap();
    join_req
        .verify_with_secret(&alice.device_id(), &secret)
        .unwrap();

    // A malicious blind Relay that intercepts JoinRequest cannot forge a valid JoinRequest
    // for its own identity without knowing invite_secret!
    let evil_relay = carol_identity();
    let mut forged = JoinRequest::create_signed(
        &evil_relay,
        &parsed.room_id,
        &join_req.invite_id,
        &parsed.inviter_device_id,
        &[0x00; 32],
        "EvilRelay",
    )
    .unwrap();
    forged.join_proof = join_req.join_proof.clone(); // replay Bob's proof under Relay's keypair
    forged.joiner_nonce = join_req.joiner_nonce.clone();
    forged.ts = join_req.ts;
    let forged_msg = crate::canonical_join_request_signing_bytes(
        &forged.room_id,
        &forged.invite_id,
        &forged.inviter_device_id,
        &forged.joiner_device_id,
        &forged.joiner_x25519,
        &forged.display_name,
        &forged.joiner_nonce,
        &forged.join_proof,
        forged.ts,
    );
    forged.sig = evil_relay.sign_b64u(&forged_msg);
    assert!(
        forged
            .verify_with_secret(&alice.device_id(), &secret)
            .is_err(),
        "blind Relay replaying join_proof under its own identity MUST fail"
    );

    // Relay auth challenge signing and verification.
    let challenge = "test_challenge_token_1234567890";
    let sig = sign_room_relay_auth(&alice, challenge);
    verify_room_relay_auth(&alice.device_id(), challenge, &sig).unwrap();
    assert!(verify_room_relay_auth(&bob.device_id(), challenge, &sig).is_err());

    // Room auth tag is deterministic and distinct per room.
    let tag1 = compute_room_auth_tag("rm_invite_01", &routing_key);
    let tag2 = compute_room_auth_tag("rm_invite_02", &routing_key);
    assert_ne!(tag1, tag2);
    assert_eq!(tag1, compute_room_auth_tag("rm_invite_01", &routing_key));
}

#[test]
fn legacy_and_future_payload_deserialization_is_tolerant() {
    // Minimal legacy chat payload without optional fields (threadId, mentions, senderRole, schemaVersion).
    let legacy_json = json!({
        "kind": "chat.message",
        "data": {
            "bodyMarkdown": "hello from an older client"
        }
    });
    let payload: RoomEventPayload = serde_json::from_value(legacy_json).unwrap();
    assert_eq!(payload.schema_version, 1);
    let msg = payload.as_chat_message().unwrap();
    assert_eq!(msg.body_markdown, "hello from an older client");
    assert_eq!(msg.sender_role, SenderRole::Human);
    assert!(msg.mentions.is_empty());

    // Future unknown event kind with extra unknown fields still deserializes without error!
    let future_json = json!({
        "schemaVersion": 99,
        "kind": "future.whiteboard.stroke",
        "data": {
            "strokeId": "st_1",
            "points": [[0, 0], [10, 20]]
        },
        "unknownTopLevelField": true
    });
    let future_payload: RoomEventPayload = serde_json::from_value(future_json).unwrap();
    assert_eq!(future_payload.schema_version, 99);
    assert!(!future_payload.is_known_kind());
    assert!(future_payload.as_chat_message().is_none());

    // Access tier parsing & ordering.
    assert!(RoomAccessTier::Observe < RoomAccessTier::ReadOnly);
    assert!(RoomAccessTier::ReadOnly < RoomAccessTier::SandboxWrite);
    assert!(RoomAccessTier::SandboxWrite < RoomAccessTier::PrivilegedWithApproval);
    assert!(!RoomAccessTier::Observe.allows_agent_trigger());
    assert!(RoomAccessTier::ReadOnly.allows_agent_trigger());
    assert!(!RoomAccessTier::ReadOnly.allows_sandbox_write());
    assert_eq!(RoomAccessTier::parse("l1"), Some(RoomAccessTier::ReadOnly));
}

#[test]
fn hlc_monotonic_ordering_and_sync_vector_merge() {
    let mut clock_a = HlcClock::new("nodeA123456");
    let mut clock_b = HlcClock::new("nodeB123456");

    let t1 = clock_a.tick_at(1_700_000_000_000);
    let t2 = clock_a.tick_at(1_700_000_000_000); // same ms -> logical increments
    assert!(t2 > t1);
    assert_eq!(t1.to_canonical_string().len(), t2.to_canonical_string().len());
    assert_eq!(HlcTimestamp::parse(&t2.to_canonical_string()).unwrap(), t2);

    // Clock B behind by 5 seconds observes t2 -> jumps forward causally.
    let t3 = clock_b.observe_at(&t2, 1_699_999_995_000);
    assert!(t3 > t2);

    // SyncVector gap-free watermark & out-of-order hole detection (P1-06).
    let mut va = SyncVector::new();
    for s in 1..=5 {
        va.observe("dev_a", s);
    }
    va.observe("dev_b", 1);
    va.observe("dev_b", 2);

    let mut vb = SyncVector::new();
    vb.observe("dev_a", 1);
    vb.observe("dev_a", 3); // gap at seq=2!
    assert_eq!(vb.seq_for("dev_a"), 1);
    assert!(vb.is_missing("dev_a", 2), "hole at seq=2 MUST stay missing");
    assert!(!vb.is_missing("dev_a", 3), "seq=3 already received");
    assert!(vb.is_missing("dev_a", 4));

    // Filling the hole at seq=2 advances contiguous watermark directly to 3!
    vb.observe("dev_a", 2);
    assert_eq!(vb.seq_for("dev_a"), 3);
    assert!(!vb.is_missing("dev_a", 2));
    assert!(vb.received_above.is_empty());

    for s in 1..=4 {
        vb.observe("dev_b", s);
    }
    vb.merge(&va);
    assert_eq!(vb.seq_for("dev_a"), 5);
    assert_eq!(vb.seq_for("dev_b"), 4);
}

#[test]
fn room_id_rejects_traversal_and_non_canonical_inputs() {
    assert!(crate::RoomId::parse("rm_valid_123-abc").is_ok());
    for bad in [
        "",
        "ab",
        " rm_leading",
        "rm_trailing ",
        "../escape",
        "rm_a/../b",
        "rm/slash",
        "rm\\backslash",
        "C:\\Windows",
        "rm_with\0null",
        "rm:colon",
    ] {
        assert!(
            crate::RoomId::parse(bad).is_err(),
            "RoomId must reject invalid input `{bad}`"
        );
    }
}

#[test]
fn crypto_rejects_zero_shared_secret_and_future_schema_version_projection() {
    // Low-order all-zero X25519 public key yields all-zero shared secret -> MUST be rejected (P2-02).
    let alice = alice_identity();
    let bob = bob_identity();
    let zero_pub = crate::b64u_encode(&[0u8; 32]);
    let wrapped = WrappedRoomKeys {
        room_id: "rm_weak_x25519".to_string(),
        current_epoch: 1,
        keys: vec![EpochKeyEntry::from_bytes(1, &[0x42; 32])],
        routing_key_b64u: None,
        routing_generation: 1,
        members_snapshot: Vec::new(),
    };
    assert!(
        seal_key_envelope_with_nonce(&alice, &bob.device_id(), &zero_pub, &wrapped, &[0x11; 12])
            .is_err(),
        "all-zero X25519 shared secret MUST be rejected"
    );

    // Known kind with unknown future schema_version must NOT execute projections (P2-03).
    let future_chat: RoomEventPayload = serde_json::from_value(json!({
        "schemaVersion": 2,
        "kind": "chat.message",
        "data": { "bodyMarkdown": "v2 message" }
    }))
    .unwrap();
    assert!(future_chat.is_known_kind());
    assert!(!future_chat.is_supported_for_projection());
}

#[test]
fn signed_key_ack_and_room_auth_rotation_and_route_owner_verify_strictly() {
    let alice = alice_identity();
    let bob = bob_identity();
    let room_id = format!("rm_{}_{}", alice.device_id(), crate::b64u_encode(&[0x55; 16]));
    assert_eq!(crate::room_route_owner(&room_id), Some(alice.device_id().as_str()));
    assert_eq!(crate::room_route_owner("rm_legacy_short"), None);

    let revoked = vec![bob.device_id()];
    let rot_sig = crate::sign_room_auth_rotation(
        &alice,
        &room_id,
        2,
        "old_tag_1234567890123456",
        "new_tag_1234567890123456",
        &revoked,
    );
    crate::verify_room_auth_rotation(
        &alice.device_id(),
        &room_id,
        2,
        "old_tag_1234567890123456",
        "new_tag_1234567890123456",
        &revoked,
        &rot_sig,
    )
    .unwrap();
    // Non-owner or tampered rotation_seq MUST fail.
    assert!(crate::verify_room_auth_rotation(
        &bob.device_id(),
        &room_id,
        2,
        "old_tag_1234567890123456",
        "new_tag_1234567890123456",
        &revoked,
        &rot_sig,
    )
    .is_err());
    assert!(crate::verify_room_auth_rotation(
        &alice.device_id(),
        &room_id,
        3,
        "old_tag_1234567890123456",
        "new_tag_1234567890123456",
        &revoked,
        &rot_sig,
    )
    .is_err());

    // Delivery-bound signed KeyEnvelopeAck.
    let ack_sig = crate::sign_key_envelope_ack(&bob, &room_id, 2, "digest_abc123", &[1, 2]);
    crate::verify_key_envelope_ack(&bob.device_id(), &room_id, 2, "digest_abc123", &[1, 2], &ack_sig)
        .unwrap();
    assert!(crate::verify_key_envelope_ack(
        &bob.device_id(),
        &room_id,
        2,
        "digest_other",
        &[1, 2],
        &ack_sig
    )
    .is_err());
    assert!(crate::verify_key_envelope_ack(
        &alice.device_id(),
        &room_id,
        2,
        "digest_abc123",
        &[1, 2],
        &ack_sig
    )
    .is_err());
}

#[test]
fn mounted_agent_info_dot_webhook_backward_compat_and_validation() {
    // 1. Legacy payload (written before rolePreset / endpointSlug existed) must deserialize cleanly.
    let legacy_json = json!({
        "roomAgentId": "alice123:assistant-1",
        "principalId": "alice1234567890",
        "assistantId": "assistant-1",
        "displayName": "LegacyBot",
        "engineType": "standard",
        "roleTags": ["coder"],
        "accessTier": "read_only",
        "offlineAccessTier": "observe",
        "status": "idle",
        "priority": 100,
        "allowProjectMemoryRead": false
    });
    let legacy: crate::MountedAgentInfo = serde_json::from_value(legacy_json).unwrap();
    assert!(!legacy.is_dot_webhook());
    assert!(legacy.role_preset.is_none());
    assert!(legacy.endpoint_slug.is_none());

    // 2. Dot Webhook payload round-trip preserves rolePreset & endpointSlug and omits secrets.
    let dot = crate::MountedAgentInfo {
        room_agent_id: "alice123:dot1".to_string(),
        principal_id: "alice1234567890".to_string(),
        assistant_id: "dot1".to_string(),
        display_name: "Dot-1".to_string(),
        engine_type: crate::ENGINE_TYPE_DOT_WEBHOOK.to_string(),
        role_tags: vec!["builder".to_string()],
        access_tier: RoomAccessTier::ReadOnly,
        offline_access_tier: RoomAccessTier::Observe,
        status: crate::AgentStatus::Idle,
        priority: 100,
        allow_project_memory_read: false,
        role_preset: Some(crate::DOT_ROLE_BUILDER.to_string()),
        endpoint_slug: Some("dot1".to_string()),
        acp_client_id: None,
        capabilities: Vec::new(),
        self_owned_trusted: false,
    };
    assert!(dot.is_dot_webhook());
    let serialized = serde_json::to_value(&dot).unwrap();
    assert_eq!(serialized["engineType"], "dot_webhook");
    assert_eq!(serialized["rolePreset"], "builder");
    assert_eq!(serialized["endpointSlug"], "dot1");
    let decoded: crate::MountedAgentInfo = serde_json::from_value(serialized).unwrap();
    assert_eq!(decoded, dot);

    // 3. Slug validation rejects URLs, paths, and whitespace; accepts clean slugs.
    assert!(crate::MountedAgentInfo::validate_endpoint_slug("dot1"));
    assert!(crate::MountedAgentInfo::validate_endpoint_slug("dot-reviewer_2"));
    assert!(!crate::MountedAgentInfo::validate_endpoint_slug(""));
    assert!(!crate::MountedAgentInfo::validate_endpoint_slug("https://example.com/cb"));
    assert!(!crate::MountedAgentInfo::validate_endpoint_slug("../dot1"));
    assert!(!crate::MountedAgentInfo::validate_endpoint_slug("C:\\Users\\foo"));
    assert!(!crate::MountedAgentInfo::validate_endpoint_slug("dot 1"));
    assert!(!crate::MountedAgentInfo::validate_endpoint_slug("-dot1"));

    // 4. Role preset normalization.
    assert_eq!(crate::MountedAgentInfo::normalize_role_preset("Builder"), Some("builder"));
    assert_eq!(crate::MountedAgentInfo::normalize_role_preset("REVIEWER"), Some("reviewer"));
    assert_eq!(crate::MountedAgentInfo::normalize_role_preset("general"), Some("general"));
    assert_eq!(crate::MountedAgentInfo::normalize_role_preset("admin"), None);
}

#[test]
fn phase2_backward_compatible_serde_and_new_event_constructors() {
    // 1. Old Phase 1 JSON (missing Phase 2 fields) deserializes with defaults.
    let legacy_json = serde_json::json!({
        "roomAgentId": "alice123:assistant-1",
        "principalId": "alice1234567890",
        "assistantId": "assistant-1",
        "displayName": "ArchAssistant",
        "engineType": "standard",
        "roleTags": [],
        "accessTier": "read_only",
        "offlineAccessTier": "observe",
        "status": "idle",
        "priority": 100,
        "allowProjectMemoryRead": false,
    });
    let legacy: crate::MountedAgentInfo = serde_json::from_value(legacy_json).unwrap();
    assert_eq!(legacy.acp_client_id, None);
    assert!(legacy.capabilities.is_empty());
    assert!(!legacy.self_owned_trusted);
    assert!(!legacy.is_acp());
    assert!(!legacy.is_dot_webhook());

    // 2. ACP engine type detection + capabilities round-trip.
    let acp = crate::MountedAgentInfo {
        engine_type: crate::ENGINE_TYPE_ACP.to_string(),
        acp_client_id: Some("acp_k3".to_string()),
        capabilities: vec!["macos-arm64".to_string(), "gpu05-gate".to_string()],
        self_owned_trusted: true,
        ..legacy.clone()
    };
    assert!(acp.is_acp());
    let val = serde_json::to_value(&acp).unwrap();
    assert_eq!(val["acpClientId"], "acp_k3");
    assert_eq!(val["capabilities"][0], "macos-arm64");
    let decoded: crate::MountedAgentInfo = serde_json::from_value(val).unwrap();
    assert_eq!(decoded, acp);

    // 3. RoomPlaybook round-trip on room.meta (absent playbook stays None).
    let pb = crate::RoomPlaybook {
        repo_guide_paths: vec!["docs/ARCH.md".to_string()],
        shared_rules_markdown: "# Rules\n- be terse".to_string(),
    };
    let meta = crate::RoomMetaPayload {
        name: "Room".into(),
        description: String::new(),
        project_slug: None,
        git_collab: None,
        playbook: Some(pb.clone()),
    };
    let ev = crate::RoomEventPayload::room_meta(meta).unwrap();
    assert_eq!(ev.as_room_meta().unwrap().playbook.as_ref().unwrap(), &pb);
    let old_meta_json = serde_json::json!({ "name": "Old" });
    let old_meta: crate::RoomMetaPayload = serde_json::from_value(old_meta_json).unwrap();
    assert!(old_meta.playbook.is_none());

    // 4. New constructors + as_* parsers for item.op / handoff.dispatch / handoff.ack /
    //    autopilot.control; ArtifactRefPayload.sender_agent_id & HandoffDispatchPayload.artifact_refs.
    let item_ev = crate::RoomEventPayload::item_op(crate::ItemOpPayload {
        action: crate::ItemOpAction::Status,
        item_id: "itm_1".into(),
        title: None,
        status: Some("in_progress".into()),
        assignee: Some("agent-a".into()),
        note: Some("moving".into()),
    })
    .unwrap();
    assert_eq!(item_ev.kind, "item.op");
    let op = item_ev.as_item_op().unwrap();
    assert_eq!(op.item_id, "itm_1");
    assert_eq!(op.status.as_deref(), Some("in_progress"));

    let disp = crate::HandoffDispatchPayload {
        handoff_id: "ho_1".into(),
        autopilot_run_id: "ap_1".into(),
        hop_index: 2,
        target_agent_id: "bob:agent".into(),
        objective: "fix build".into(),
        expected_action: "commit".into(),
        done_criteria: vec!["cargo test passes".into()],
        summary: String::new(),
        artifact_refs: vec!["evt_art1".into()],
        is_manual: false,
    };
    let disp_ev = crate::RoomEventPayload::handoff_dispatch(disp.clone()).unwrap();
    assert_eq!(disp_ev.as_handoff_dispatch().unwrap(), disp);

    let ack_ev = crate::RoomEventPayload::handoff_ack(crate::HandoffAckPayload {
        handoff_id: "ho_1".into(),
        status: crate::HandoffAckStatus::Completed,
        note: Some("done".into()),
    })
    .unwrap();
    assert_eq!(ack_ev.kind, "handoff.ack");
    assert!(ack_ev.as_handoff_ack().is_some());

    let ctl_ev = crate::RoomEventPayload::autopilot_control(crate::AutopilotControlPayload {
        autopilot_run_id: "ap_1".into(),
        action: crate::AutopilotAction::Pause,
        max_handoff_hops: Some(8),
        goal: Some("ship".into()),
    })
    .unwrap();
    assert_eq!(ctl_ev.kind, "autopilot.control");
    assert!(ctl_ev.as_autopilot_control().is_some());

    let art = crate::ArtifactRefPayload {
        thread_id: None,
        git_remote_ref: Some("origin/collab/x".into()),
        branch: Some("collab/x".into()),
        commit_sha: Some("abc123".into()),
        diff_stats: Some("+12 -3".into()),
        summary: "shipped".into(),
        relative_paths: vec!["src/lib.rs".into()],
        sender_agent_id: Some("alice:agent".into()),
    };
    let art_ev = crate::RoomEventPayload::artifact_ref(art.clone()).unwrap();
    assert_eq!(art_ev.as_artifact_ref().unwrap().sender_agent_id, art.sender_agent_id);

    // 5. Legacy artifact JSON without senderAgentId deserializes with default.
    let legacy_art: crate::ArtifactRefPayload =
        serde_json::from_value(serde_json::json!({ "summary": "old" })).unwrap();
    assert_eq!(legacy_art.sender_agent_id, None);
    let legacy_disp: crate::HandoffDispatchPayload = serde_json::from_value(serde_json::json!({
        "handoffId": "ho_2", "autopilotRunId": "ap_2", "hopIndex": 0, "targetAgentId": "x", "objective": "y"
    }))
    .unwrap();
    assert!(legacy_disp.artifact_refs.is_empty());

    // 6. All new kinds are known + supported for projection.
    for kind in ["item.op", "handoff.dispatch", "handoff.ack", "autopilot.control"] {
        assert!(crate::RoomEventPayload {
            schema_version: crate::COLLAB_PROTOCOL_VERSION,
            kind: kind.to_string(),
            data: serde_json::json!({}),
        }
        .is_supported_for_projection());
    }
}
