//! Chaos Network Disconnect, Out-of-Order SyncVector Catch-up, and Idempotency Moat
//! for `flint-collab-room` (Lane 13).
//!
//! Exercises the real `CollabRoomManager`, `RoomJournal`, `DotBridgeStore`, and
//! `flint-collab-protocol` E2EE envelopes without requiring external network services:
//! 1. 30-second simulated network partition + jittery 3x duplicate / shuffled / reverse-order
//!    delivery of encrypted envelopes across Alice, Bob, and Carol -> 100% deduplication,
//!    zero duplicate SQLite rows, gap-free SyncVector convergence, and identical causal timeline.
//! 2. Relay generation restart (`observe_relay_generation`) + byte-bounded paginated SyncVector
//!    catch-up (`collect_missing_envelopes_paginated`) + deferred future-epoch envelopes ->
//!    exact atomic convergence after rekey + reconnect without losing or duplicating messages.
//! 3. Dot Webhook Bridge (`DotBridgeStore`) idempotency & circuit-breaker recovery:
//!    - Concurrent/duplicate `try_create_task_idempotent` deliveries for the same `(event_id, slug)`
//!      must create exactly 1 task row (100% dedup).
//!    - Ping-pong Agent-to-Agent hop circuit-breaker (`check_and_advance_hop`) trips at `max_hops`,
//!      stays idempotent on duplicate `event_id` retries, and cleanly resets when a human speaks
//!      (`reset_thread_hops` or live-epoch human `chat.message`).
//!    - Conflicting forged envelope reusing an already-committed `(sender_device_id, sender_seq)`
//!      with altered content must be strictly rejected without corrupting the committed ledger.

use std::collections::HashSet;
use std::sync::{Arc, Barrier};

use flint_collab_protocol::{
    now_unix_secs, seal_room_event, AgentStatus, ChatMessagePayload, IdentityKeyPair,
    MentionTarget, MountedAgentInfo, RoomAccessTier, RoomEventPayload, SenderRole,
    SignedRoomEnvelope, DOT_ROLE_BUILDER, ENGINE_TYPE_DOT_WEBHOOK,
};
use flint_collab_room::{
    compute_standard_webhook_signature, compute_webhook_signature,
    verify_standard_webhook_signature, verify_webhook_signature, CollabRoomError,
    CollabRoomManager, CreateRoomInput, DotBridgeStore, HopAdvanceOutcome, PostMessageInput,
    RoomJournal, RoomLifecycleStatus, UpsertDotEndpointInput,
};
use tempfile::TempDir;

struct ChaosCluster {
    _dir_a: TempDir,
    _dir_b: TempDir,
    _dir_c: TempDir,
    alice: CollabRoomManager,
    bob: CollabRoomManager,
    carol: CollabRoomManager,
    room_id: String,
    initial_envelopes: Vec<SignedRoomEnvelope>,
}

fn setup_three_peer_room() -> ChaosCluster {
    let dir_a = TempDir::new().expect("tempdir alice");
    let dir_b = TempDir::new().expect("tempdir bob");
    let dir_c = TempDir::new().expect("tempdir carol");

    let alice = CollabRoomManager::open_with_identity(
        dir_a.path(),
        IdentityKeyPair::from_seeds([0x41; 32], [0x42; 32]),
    )
    .expect("open alice manager");
    let bob = CollabRoomManager::open_with_identity(
        dir_b.path(),
        IdentityKeyPair::from_seeds([0x51; 32], [0x52; 32]),
    )
    .expect("open bob manager");
    let carol = CollabRoomManager::open_with_identity(
        dir_c.path(),
        IdentityKeyPair::from_seeds([0x61; 32], [0x62; 32]),
    )
    .expect("open carol manager");

    let summary = alice
        .create_room(CreateRoomInput {
            name: "Chaos Reconnect Room".into(),
            description: "Partition, replay, and idempotency verification".into(),
            project_slug: Some("flint-chaos".into()),
            relay_urls: vec!["ws://127.0.0.1:8787/v2/room".into()],
            git_collab: None,
            owner_display_name: "Alice".into(),
        })
        .expect("alice creates room");
    assert_eq!(summary.status, RoomLifecycleStatus::Active);

    // Admit Bob.
    let inv_b = alice
        .create_invite(&summary.room_id, 3600, true, None)
        .expect("create invite for bob");
    let prep_b = bob
        .prepare_join_from_invite(&inv_b.invite_uri, "Bob")
        .expect("bob prepares join");
    let acc_b = alice
        .handle_join_request(&summary.room_id, &prep_b.join_request)
        .expect("alice admits bob");
    bob.apply_key_envelope(&summary.room_id, &acc_b.joiner_key_envelope)
        .expect("bob applies key envelope");

    // Admit Carol.
    let inv_c = alice
        .create_invite(&summary.room_id, 3600, true, None)
        .expect("create invite for carol");
    let prep_c = carol
        .prepare_join_from_invite(&inv_c.invite_uri, "Carol")
        .expect("carol prepares join");
    let acc_c = alice
        .handle_join_request(&summary.room_id, &prep_c.join_request)
        .expect("alice admits carol");
    carol
        .apply_key_envelope(&summary.room_id, &acc_c.joiner_key_envelope)
        .expect("carol applies key envelope");

    // Initial full SyncVector catch-up so all 3 peers start from an identical active baseline.
    let bob_vec = bob
        .build_sync_vector(&summary.room_id)
        .expect("bob initial sync vector");
    let initial_envelopes = alice
        .collect_missing_envelopes(&summary.room_id, &bob_vec)
        .expect("alice collects initial envelopes");
    for env in &initial_envelopes {
        bob.ingest_envelope(&summary.room_id, env, true)
            .expect("bob ingests initial");
        carol
            .ingest_envelope(&summary.room_id, env, true)
            .expect("carol ingests initial");
    }

    ChaosCluster {
        _dir_a: dir_a,
        _dir_b: dir_b,
        _dir_c: dir_c,
        alice,
        bob,
        carol,
        room_id: summary.room_id,
        initial_envelopes,
    }
}

/// Deterministic shuffle (Fisher-Yates with LCG) so chaos order is reproducible across runs.
fn deterministic_shuffle<T>(slice: &mut [T], mut seed: u64) {
    let n = slice.len();
    for i in (1..n).rev() {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        let j = ((seed >> 33) as usize) % (i + 1);
        slice.swap(i, j);
    }
}

fn assert_journal_integrity(mgr: &CollabRoomManager, room_id: &str) {
    let path = mgr
        .journal_path_checked(room_id)
        .expect("resolve journal path");
    let conn = rusqlite::Connection::open(&path).expect("open journal sqlite");
    let check: String = conn
        .query_row("PRAGMA integrity_check", [], |r| r.get(0))
        .expect("run journal integrity_check");
    assert_eq!(check, "ok", "room journal integrity_check failed");
}

#[test]
fn partition_30s_duplicate_storm_and_out_of_order_sync_vector_converge_with_zero_duplicates() {
    let cluster = setup_three_peer_room();
    let rid = &cluster.room_id;

    // Mount an L1 ReadOnly assistant on Bob so we also verify mention_jobs deduplication
    // when the triggering encrypted message is replayed 3+ times over a flaky link.
    let bob_agent_id = format!("{}:chaos-reviewer", &cluster.bob.device_id()[..8]);
    let (_, mount_env) = cluster
        .bob
        .mount_agent(
            rid,
            MountedAgentInfo {
                room_agent_id: bob_agent_id.clone(),
                principal_id: cluster.bob.device_id(),
                assistant_id: "chaos-reviewer".into(),
                display_name: "ChaosReviewer".into(),
                engine_type: "standard".into(),
                role_tags: vec!["chaos".into()],
                access_tier: RoomAccessTier::ReadOnly,
                offline_access_tier: RoomAccessTier::Observe,
                status: AgentStatus::Idle,
                priority: 50,
                allow_project_memory_read: false,
                role_preset: None,
                endpoint_slug: None,
                acp_client_id: None,
                capabilities: Vec::new(),
                self_owned_trusted: false,
            },
        )
        .expect("bob mounts local assistant");
    cluster
        .alice
        .ingest_envelope(rid, &mount_env, true)
        .expect("alice sees bob agent");
    cluster
        .carol
        .ingest_envelope(rid, &mount_env, true)
        .expect("carol sees bob agent");

    // Simulate a 30-second network partition where Alice, Bob, and Carol each post
    // batches of encrypted messages concurrently offline (45 new messages total).
    let mut alice_offline_envs = Vec::new();
    let mut bob_offline_envs = Vec::new();
    let mut carol_offline_envs = Vec::new();

    for i in 0..15 {
        let mentions = if i % 5 == 0 {
            vec![MentionTarget {
                room_agent_id: bob_agent_id.clone(),
                principal_id: Some(cluster.bob.device_id()),
                display_name: Some("ChaosReviewer".into()),
            }]
        } else {
            vec![]
        };
        let (_, env_a) = cluster
            .alice
            .post_chat_message(
                rid,
                PostMessageInput {
                    thread_id: Some(format!("thread-{}", i % 3)),
                    body_markdown: format!(
                        "Alice offline msg #{i} during 30s partition :: {}",
                        "payload-block-".repeat(40)
                    ),
                    mentions,
                    reply_to_event_id: None,
                    sender_role: SenderRole::Human,
                    sender_agent_id: None,
                    sender_display_name: Some("Alice".into()),
                },
            )
            .expect("alice offline post");
        alice_offline_envs.push(env_a);

        let (_, env_b) = cluster
            .bob
            .post_chat_message(
                rid,
                PostMessageInput {
                    thread_id: Some(format!("thread-{}", (i + 1) % 3)),
                    body_markdown: format!("Bob offline msg #{i} during 30s partition"),
                    mentions: vec![],
                    reply_to_event_id: None,
                    sender_role: SenderRole::Human,
                    sender_agent_id: None,
                    sender_display_name: Some("Bob".into()),
                },
            )
            .expect("bob offline post");
        bob_offline_envs.push(env_b);

        let (_, env_c) = cluster
            .carol
            .post_chat_message(
                rid,
                PostMessageInput {
                    thread_id: Some(format!("thread-{}", (i + 2) % 3)),
                    body_markdown: format!("Carol offline msg #{i} during 30s partition"),
                    mentions: vec![],
                    reply_to_event_id: None,
                    sender_role: SenderRole::Human,
                    sender_agent_id: None,
                    sender_display_name: Some("Carol".into()),
                },
            )
            .expect("carol offline post");
        carol_offline_envs.push(env_c);
    }

    // Reconnect storm #1: Bob receives ONLY odd-indexed messages from Alice first (creating
    // deliberate sequence holes in Bob's SyncVector), plus 3x duplicate replays of every envelope
    // in shuffled order.
    let mut partial_storm: Vec<SignedRoomEnvelope> = Vec::new();
    for (idx, env) in alice_offline_envs.iter().enumerate() {
        if idx % 2 == 1 {
            partial_storm.push(env.clone());
            partial_storm.push(env.clone());
            partial_storm.push(env.clone());
        }
    }
    for env in &cluster.initial_envelopes {
        partial_storm.push(env.clone()); // stale pre-partition replay
    }
    deterministic_shuffle(&mut partial_storm, 0xC0FFEE_2026_1217);

    let mut newly_inserted_on_bob = 0usize;
    let mut duplicate_ignored_on_bob = 0usize;
    for env in &partial_storm {
        let out = cluster
            .bob
            .ingest_envelope(rid, env, true)
            .expect("bob ingests storm envelope");
        if out.inserted {
            newly_inserted_on_bob += 1;
        } else {
            duplicate_ignored_on_bob += 1;
        }
    }
    // 7 odd indices in 0..15 (1,3,5,7,9,11,13) must insert exactly once; all others deduped.
    assert_eq!(newly_inserted_on_bob, 7);
    assert_eq!(duplicate_ignored_on_bob, partial_storm.len() - 7);

    // Bob's SyncVector must accurately report holes (`received_above` non-empty for Alice).
    let bob_gapped_vec = cluster
        .bob
        .build_sync_vector(rid)
        .expect("bob gapped sync vector");
    assert!(
        !bob_gapped_vec.received_above.is_empty(),
        "out-of-order ingestion must populate received_above holes in SyncVector"
    );

    // Reconnect storm #2: Relay generation rotated during the 30s outage -> client observes new
    // generation (spool cursor resets to 0) and performs byte-bounded paginated SyncVector catch-up
    // with tiny 8 KiB page budget to stress multi-page cursor pagination.
    let changed_first = cluster
        .bob
        .observe_relay_generation(rid, "relay-gen-001")
        .expect("observe initial relay gen");
    assert!(!changed_first);
    cluster
        .bob
        .record_spool_seq(rid, Some("relay-gen-001"), 900)
        .expect("record spool seq");
    assert_eq!(cluster.bob.last_spool_seq(rid).expect("read spool seq"), 900);

    let rotated_gen = cluster
        .bob
        .observe_relay_generation(rid, "relay-gen-002-post-outage")
        .expect("observe rotated relay gen");
    assert!(
        rotated_gen,
        "relay restart with new generation must signal SyncVector catch-up"
    );
    assert_eq!(
        cluster.bob.last_spool_seq(rid).expect("spool seq reset"),
        0,
        "relay generation change must reset last_spool_seq to 0"
    );

    // Pull missing envelopes from Alice to Bob via paginated SyncVector (4 KiB min page budget).
    let mut cursor: Option<String> = None;
    let mut page_count = 0usize;
    let mut fetched_for_bob = Vec::new();
    loop {
        let batch = cluster
            .alice
            .collect_missing_envelopes_paginated(rid, &bob_gapped_vec, 4 * 1024, cursor.as_deref())
            .expect("paginated missing batch");
        page_count += 1;
        fetched_for_bob.extend(batch.envelopes);
        if !batch.has_more {
            break;
        }
        cursor = batch.next_cursor;
        assert!(cursor.is_some(), "has_more=true must provide next_cursor");
        assert!(page_count < 64, "pagination must terminate cleanly");
    }
    assert!(
        page_count >= 2,
        "4 KiB page budget with ~1 KiB envelopes must exercise multi-page catch-up (got {page_count} page)"
    );
    // All 8 missing even-indexed messages (0,2,4,6,8,10,12,14) from Alice must be fetched.
    assert_eq!(fetched_for_bob.len(), 8);

    // Feed fetched batch twice (duplicate replay) -> first pass inserts 8, second pass inserts 0.
    let mut first_pass = 0usize;
    for env in &fetched_for_bob {
        if cluster
            .bob
            .ingest_envelope(rid, env, true)
            .expect("bob catch-up ingest")
            .inserted
        {
            first_pass += 1;
        }
    }
    assert_eq!(first_pass, 8);
    for env in &fetched_for_bob {
        let dup = cluster
            .bob
            .ingest_envelope(rid, env, true)
            .expect("bob duplicate catch-up ingest");
        assert!(!dup.inserted);
        assert!(dup.triggered_mentions.is_empty());
    }

    // Now complete full 3-way mesh convergence with shuffled duplicate batches across all peers.
    let mut full_mesh_batch = Vec::new();
    full_mesh_batch.extend(alice_offline_envs.iter().cloned());
    full_mesh_batch.extend(bob_offline_envs.iter().cloned());
    full_mesh_batch.extend(carol_offline_envs.iter().cloned());
    // Double every envelope to simulate aggressive relay re-delivery on reconnect.
    let dup_copy = full_mesh_batch.clone();
    full_mesh_batch.extend(dup_copy);
    deterministic_shuffle(&mut full_mesh_batch, 0xBAD5EED_99);

    for env in &full_mesh_batch {
        cluster
            .alice
            .ingest_envelope(rid, env, true)
            .expect("alice mesh ingest");
        cluster
            .bob
            .ingest_envelope(rid, env, true)
            .expect("bob mesh ingest");
        cluster
            .carol
            .ingest_envelope(rid, env, true)
            .expect("carol mesh ingest");
    }

    // Verify 100% convergence:
    // - Identical gap-free SyncVectors (`received_above` empty on all 3 peers)
    // - Identical total SQLite event counts (zero duplicates)
    // - Identical causally ordered timeline event_id sequences across Alice, Bob, Carol
    let sv_a = cluster.alice.build_sync_vector(rid).expect("sv alice");
    let sv_b = cluster.bob.build_sync_vector(rid).expect("sv bob");
    let sv_c = cluster.carol.build_sync_vector(rid).expect("sv carol");
    assert!(sv_a.received_above.is_empty());
    assert!(sv_b.received_above.is_empty());
    assert!(sv_c.received_above.is_empty());
    assert_eq!(sv_a, sv_b);
    assert_eq!(sv_b, sv_c);

    let detail_a = cluster
        .alice
        .get_room_detail(rid, None, 200)
        .expect("detail alice");
    let detail_b = cluster
        .bob
        .get_room_detail(rid, None, 200)
        .expect("detail bob");
    let detail_c = cluster
        .carol
        .get_room_detail(rid, None, 200)
        .expect("detail carol");

    let ids_a: Vec<&str> = detail_a
        .timeline
        .iter()
        .map(|it| it.event_id.as_str())
        .collect();
    let ids_b: Vec<&str> = detail_b
        .timeline
        .iter()
        .map(|it| it.event_id.as_str())
        .collect();
    let ids_c: Vec<&str> = detail_c
        .timeline
        .iter()
        .map(|it| it.event_id.as_str())
        .collect();

    // Every event_id must be unique (zero duplicate rows).
    let unique_ids: HashSet<&str> = ids_a.iter().copied().collect();
    assert_eq!(unique_ids.len(), ids_a.len());
    assert_eq!(ids_a, ids_b);
    assert_eq!(ids_b, ids_c);

    // Exact event count in SQLite matches unique timeline count.
    let count_b = RoomJournal::open(cluster.bob.journal_path_checked(rid).unwrap())
        .unwrap()
        .event_count()
        .unwrap();
    assert_eq!(count_b, ids_b.len());

    // Bob had 3 @mention messages from Alice (i = 0, 5, 10). Despite 3x-5x duplicate delivery
    // storms, mention_jobs must contain EXACTLY 3 pending jobs — zero duplicate triggers!
    let pending_mentions = cluster
        .bob
        .list_pending_mention_jobs(rid)
        .expect("list bob pending mentions");
    assert_eq!(
        pending_mentions.len(),
        3,
        "duplicate delivery storm must produce exactly 3 unique mention jobs"
    );

    assert_journal_integrity(&cluster.alice, rid);
    assert_journal_integrity(&cluster.bob, rid);
    assert_journal_integrity(&cluster.carol, rid);
}

#[test]
fn deferred_rekey_envelopes_and_conflicting_seq_replay_are_handled_atomically() {
    let cluster = setup_three_peer_room();
    let rid = &cluster.room_id;

    // While Bob is disconnected, Alice removes Carol (Epoch 1 -> Epoch 2 + routing key rotation)
    // and posts 5 Epoch-2 messages.
    let rekey = cluster
        .alice
        .remove_member_and_rekey(rid, &cluster.carol.device_id())
        .expect("alice removes carol and rekeys");
    assert_eq!(cluster.alice.current_epoch(rid).unwrap(), 2);

    let mut epoch2_envelopes = vec![rekey.event_envelope.clone()];
    for i in 0..5 {
        let (_, env) = cluster
            .alice
            .post_chat_message(
                rid,
                PostMessageInput {
                    thread_id: Some("post-rekey".into()),
                    body_markdown: format!("Secret epoch-2 message #{i}"),
                    mentions: vec![],
                    reply_to_event_id: None,
                    sender_role: SenderRole::Human,
                    sender_agent_id: None,
                    sender_display_name: Some("Alice".into()),
                },
            )
            .expect("alice posts epoch-2 message");
        epoch2_envelopes.push(env);
    }

    // Bob reconnects and receives the Epoch-2 envelopes BEFORE the KeyEnvelope arrives!
    // Each must fail with MissingEpochKey and be stored idempotently in deferred_envelopes
    // even when delivered twice in reverse order.
    for env in epoch2_envelopes.iter().rev() {
        let err = cluster
            .bob
            .ingest_envelope(rid, env, true)
            .expect_err("must fail with MissingEpochKey before KeyEnvelope arrives");
        assert!(matches!(
            err,
            CollabRoomError::MissingEpochKey { epoch: 2, .. }
        ));
        cluster
            .bob
            .store_deferred_envelope(rid, env, Some(42))
            .expect("store deferred envelope");
        // Duplicate defer must be idempotent.
        cluster
            .bob
            .store_deferred_envelope(rid, env, Some(42))
            .expect("duplicate store deferred envelope");
    }
    assert_eq!(
        cluster
            .bob
            .list_deferred_envelopes(rid)
            .expect("list deferred")
            .len(),
        epoch2_envelopes.len()
    );

    // Replay before key arrives must keep all deferred rows intact.
    let premature = cluster
        .bob
        .replay_deferred_envelopes(rid, true)
        .expect("premature replay");
    assert!(premature.is_empty());
    assert_eq!(
        cluster.bob.list_deferred_envelopes(rid).unwrap().len(),
        epoch2_envelopes.len()
    );

    // Now Bob receives the Epoch-2 KeyEnvelope (and even a duplicate replay of it).
    let bob_ke = rekey
        .key_envelopes
        .iter()
        .find(|k| k.recipient_device_id == cluster.bob.device_id())
        .expect("bob key envelope in rekey output");
    let (_, rotated_first) = cluster
        .bob
        .apply_key_envelope(rid, bob_ke)
        .expect("bob applies epoch-2 key");
    assert!(rotated_first);
    let (_, rotated_dup) = cluster
        .bob
        .apply_key_envelope(rid, bob_ke)
        .expect("duplicate key envelope apply must be idempotent");
    assert!(!rotated_dup);

    // Replay deferred envelopes -> all 6 epoch-2 envelopes ingest atomically and clear deferred table.
    let replayed = cluster
        .bob
        .replay_deferred_envelopes(rid, true)
        .expect("replay deferred after key");
    assert_eq!(replayed.len(), epoch2_envelopes.len());
    assert!(replayed.iter().all(|o| o.inserted));
    assert!(
        cluster.bob.list_deferred_envelopes(rid).unwrap().is_empty(),
        "deferred_envelopes must be empty once all envelopes committed"
    );

    // Conflicting sequence attack: craft a signed envelope reusing an already-committed
    // (alice.device_id, sender_seq) with a DIFFERENT event_id & body -> must be rejected!
    let target_env = &epoch2_envelopes[1];
    let journal_a = RoomJournal::open(cluster.alice.journal_path_checked(rid).unwrap()).unwrap();
    let epoch2_key = journal_a
        .get_epoch_key(2)
        .unwrap()
        .expect("epoch 2 key exists on alice");
    let conflict_payload = RoomEventPayload::chat_message(ChatMessagePayload {
        thread_id: Some("post-rekey".into()),
        body_markdown: "CONFLICTING_REPLAY_PAYLOAD".into(),
        mentions: vec![],
        reply_to_event_id: None,
        sender_role: SenderRole::Human,
        sender_agent_id: None,
        sender_display_name: Some("Alice".into()),
    })
    .unwrap();
    let conflicting_env = seal_room_event(
        cluster.alice.identity(),
        &epoch2_key,
        rid,
        2,
        "evt_conflicting_seq_replay",
        target_env.sender_seq,
        &target_env.hlc,
        vec![],
        &conflict_payload,
    )
    .unwrap();
    let conflict_res = cluster.bob.ingest_envelope(rid, &conflicting_env, true);
    assert!(
        matches!(conflict_res, Err(CollabRoomError::InvalidState(_))),
        "conflicting (sender_device_id, sender_seq) with mutated payload must be rejected, got {conflict_res:?}"
    );
    assert_journal_integrity(&cluster.bob, rid);
}

#[test]
fn dot_webhook_duplicate_event_ids_and_circuit_breaker_recovery_under_concurrency() {
    let dir = TempDir::new().expect("tempdir dot store");
    let db_path = dir.path().join("dot_bridge.sqlite3");

    let mut store = DotBridgeStore::open(&db_path).expect("open dot store");
    let endpoint = store
        .upsert_endpoint(UpsertDotEndpointInput {
            endpoint_slug: "dot-chaos".into(),
            display_name: "DotChaos".into(),
            role_preset: Some(DOT_ROLE_BUILDER.into()),
            max_hops: Some(4),
            enabled: Some(true),
            ..Default::default()
        })
        .expect("create dot endpoint");

    // 1. Verify both legacy and Standard Webhooks HMAC signature checks reject tampered payloads.
    let now = now_unix_secs();
    let body = br#"{"eventId":"evt_chaos_001","roomId":"room_chaos"}"#;
    let legacy_sig = compute_webhook_signature(&endpoint.signing_secret, now, body);
    assert!(verify_webhook_signature(
        &endpoint.signing_secret,
        now,
        body,
        &legacy_sig
    ));
    assert!(!verify_webhook_signature(
        &endpoint.signing_secret,
        now + 1,
        body,
        &legacy_sig
    ));

    let std_sig =
        compute_standard_webhook_signature(&endpoint.signing_secret, "msg_001", now, body);
    assert!(verify_standard_webhook_signature(
        &endpoint.signing_secret,
        "msg_001",
        now,
        body,
        &std_sig
    ));
    assert!(!verify_standard_webhook_signature(
        &endpoint.signing_secret,
        "msg_002",
        now,
        body,
        &std_sig
    ));

    // 2. Concurrent duplicate Webhook event delivery storm:
    //    8 threads race to insert the exact same 10 `(event_id, endpoint_slug)` pairs
    //    across independent SQLite connections -> each event_id MUST create EXACTLY 1 task!
    let thread_count = 8usize;
    let unique_events = 10usize;
    let barrier = Arc::new(Barrier::new(thread_count));
    let mut handles = Vec::with_capacity(thread_count);

    for _ in 0..thread_count {
        let p = db_path.clone();
        let b = Arc::clone(&barrier);
        handles.push(std::thread::spawn(move || {
            let mut local = DotBridgeStore::open(&p).expect("open concurrent dot store");
            b.wait();
            let mut created_here = 0usize;
            for idx in 0..unique_events {
                let eid = format!("evt_webhook_dup_{idx:03}");
                if local
                    .try_create_task_idempotent(
                        "dot-chaos",
                        "room_chaos_1",
                        "thread_alpha",
                        &eid,
                        "dev:dot-chaos",
                        "dev_sender_1",
                        "Alice",
                        "human",
                        &format!("@DotChaos handle {eid} ({ENGINE_TYPE_DOT_WEBHOOK})"),
                        "dispatched",
                    )
                    .expect("try_create_task_idempotent")
                    .is_some()
                {
                    created_here += 1;
                }
            }
            created_here
        }));
    }

    let total_created: usize = handles
        .into_iter()
        .map(|h| h.join().expect("dot idempotency worker panicked"))
        .sum();
    assert_eq!(
        total_created, unique_events,
        "8x concurrent duplicate webhook storm must create exactly 1 task per unique event_id"
    );

    let persisted_tasks = store
        .list_tasks_for_room("room_chaos_1", 100)
        .expect("list persisted dot tasks");
    assert_eq!(persisted_tasks.len(), unique_events);

    // 3. Circuit-breaker trip + duplicate event_id idempotency + human recovery reset:
    let max_hops = 4u32;
    for hop in 1..=max_hops {
        let eid = format!("evt_hop_{hop}");
        let outcome = store
            .check_and_advance_hop("room_chaos_1", "thread_alpha", max_hops, Some(&eid))
            .expect("advance hop");
        match outcome {
            HopAdvanceOutcome::Allowed(rec) => {
                assert_eq!(rec.hop_count, hop);
                assert!(!rec.tripped);
            }
            HopAdvanceOutcome::Tripped(rec) => {
                panic!("hop {hop} unexpectedly tripped before max_hops={max_hops}: {rec:?}");
            }
        }

        // Retrying the exact same event_id must NOT double-count hop_count!
        let retry = store
            .check_and_advance_hop("room_chaos_1", "thread_alpha", max_hops, Some(&eid))
            .expect("duplicate hop event_id retry");
        match retry {
            HopAdvanceOutcome::Allowed(rec) => {
                assert_eq!(
                    rec.hop_count, hop,
                    "duplicate webhook event_id must not advance hop_count"
                );
            }
            HopAdvanceOutcome::Tripped(rec) => {
                panic!("duplicate retry of hop {hop} unexpectedly tripped: {rec:?}");
            }
        }
    }

    // 5th distinct Agent-to-Agent hop MUST trip the circuit breaker.
    let tripped = store
        .check_and_advance_hop("room_chaos_1", "thread_alpha", max_hops, Some("evt_hop_5"))
        .expect("5th hop should trip circuit breaker");
    match tripped {
        HopAdvanceOutcome::Tripped(rec) => {
            assert!(rec.tripped);
            assert_eq!(rec.hop_count, max_hops);
        }
        HopAdvanceOutcome::Allowed(rec) => {
            panic!("expected circuit breaker to trip at hop > {max_hops}, got {rec:?}");
        }
    }

    // Subsequent agent hops stay tripped until a human intervenes.
    let still_tripped = store
        .check_and_advance_hop("room_chaos_1", "thread_alpha", max_hops, Some("evt_hop_6"))
        .expect("post-trip hop");
    assert!(matches!(still_tripped, HopAdvanceOutcome::Tripped(_)));

    // Human speaks -> circuit breaker resets cleanly and allows fresh hops again.
    let reset = store
        .reset_thread_hops("room_chaos_1", "thread_alpha", Some("evt_human_resume_1"))
        .expect("human resets thread hops");
    assert!(!reset.tripped);
    assert_eq!(reset.hop_count, 0);
    assert_eq!(
        reset.last_human_event_id.as_deref(),
        Some("evt_human_resume_1")
    );

    let resumed = store
        .check_and_advance_hop(
            "room_chaos_1",
            "thread_alpha",
            max_hops,
            Some("evt_hop_after_resume_1"),
        )
        .expect("hop after human recovery");
    assert!(matches!(
        resumed,
        HopAdvanceOutcome::Allowed(rec) if rec.hop_count == 1 && !rec.tripped
    ));

    // Verify SQLite integrity of dot_bridge.sqlite3 as well.
    let conn = rusqlite::Connection::open(&db_path).expect("open dot sqlite for integrity_check");
    let integrity: String = conn
        .query_row("PRAGMA integrity_check", [], |r| r.get(0))
        .expect("dot sqlite integrity_check");
    assert_eq!(integrity, "ok");
}
