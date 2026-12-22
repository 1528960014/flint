use std::sync::{Arc, Mutex};
use std::time::Duration;

use flint_collab_protocol::{
    AgentStatus, MentionTarget, MountedAgentInfo, RoomAccessTier, SenderRole,
};
use flint_collab_room::runtime::{
    CollabAgentInvocation, CollabAgentInvoker, CollabEventSink, COLLAB_MESSAGE_EVENT,
};
use flint_collab_room::{CreateRoomInput, PostMessageInput, RoomLifecycleStatus};
use flint_relay_server::{serve, RelayConfig, RelayState};
use openbitfun_core::service::config::ConfigService;
use serde_json::{json, Value};
use tokio::net::TcpListener;

use super::{
    CollabCreateInviteRequest, CollabCreateRoomRequest, CollabDeleteDotEndpointRequest,
    CollabJoinRoomRequest, CollabMountAgentRequest, CollabResetThreadHopsRequest,
    CollabSendMessageRequest, DesktopCollabState, DesktopKernelCollabInvoker,
};
use crate::kernel_host::DesktopKernelManager;

async fn wait_until<F: FnMut() -> bool>(timeout: Duration, mut pred: F) {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if pred() {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for desktop collab condition"
        );
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
}

struct RecordingSink {
    events: Mutex<Vec<(String, Value)>>,
}

impl CollabEventSink for RecordingSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events
            .lock()
            .unwrap()
            .push((event.to_string(), payload));
    }
}

/// Real Desktop Tauri adapter + real DesktopKernelManager + real `/v2/room` Relay WebSocket E2E (P0-R01, P0-R02, P0-R09, §7.2):
/// - Verifies real Tauri command request deserialization (`CollabCreateRoomRequest`, `CollabMountAgentRequest`, etc.)
/// - Verifies `DesktopCollabState::open` starts OFFLINE by default (`is_owner_online() == false`)
/// - Verifies real dual-host Desktop runtime WebSocket messaging & `CollabEventSink` delivery
/// - Verifies `DesktopKernelManager` rejects ordinary RPCs (`submit_turn`, `steer_turn`, `switch_preset`,
///   `switch_model`, `get_tree`, `switch_branch`, `last_assistant_text`) on `collab_*` sessions
/// - Verifies `DesktopKernelCollabInvoker` fails closed if room ledger directory is ever passed as workspace,
///   and respects `Observe` offline tier without running model turns!
#[tokio::test]
async fn desktop_collab_state_dual_host_relay_and_kernel_isolation_e2e() {
    // 1. Verify real Tauri request JSON deserialization contract (camelCase wire format).
    let create_req: CollabCreateRoomRequest = serde_json::from_value(json!({
        "name": "Desktop Dual Host Room",
        "relayUrls": ["ws://127.0.0.1:18791/v2/room"],
        "ownerDisplayName": "AliceDesktop"
    }))
    .unwrap();
    assert_eq!(create_req.name, "Desktop Dual Host Room");

    let mount_req: CollabMountAgentRequest = serde_json::from_value(json!({
        "roomId": "rm_test_01",
        "assistantId": "assistant-desktop",
        "workspaceId": "ws-123",
        "displayName": "DesktopBot",
        "accessTier": "read_only",
        "offlineAccessTier": "observe",
        "allowProjectMemoryRead": false
    }))
    .unwrap();
    assert_eq!(mount_req.workspace_id.as_deref(), Some("ws-123"));
    assert_eq!(mount_req.offline_access_tier, Some(RoomAccessTier::Observe));

    let _invite_req: CollabCreateInviteRequest = serde_json::from_value(json!({
        "roomId": "rm_test_01",
        "ttlSecs": 3600,
        "shareHistory": false
    }))
    .unwrap();
    let _join_req: CollabJoinRoomRequest = serde_json::from_value(json!({
        "inviteUri": "flint-collab:v1:abc",
        "displayName": "BobDesktop"
    }))
    .unwrap();
    let _send_req: CollabSendMessageRequest = serde_json::from_value(json!({
        "roomId": "rm_test_01",
        "bodyMarkdown": "hello from desktop",
        "mentions": []
    }))
    .unwrap();
    let _del_dot_req: CollabDeleteDotEndpointRequest = serde_json::from_value(json!({
        "endpointSlug": "dot1"
    }))
    .unwrap();
    let _reset_hops_req: CollabResetThreadHopsRequest = serde_json::from_value(json!({
        "roomId": "rm_test_01",
        "threadKey": "main"
    }))
    .unwrap();
    let _dot_mount_req: CollabMountAgentRequest = serde_json::from_value(json!({
        "roomId": "rm_test_01",
        "assistantId": "dot1",
        "displayName": "Dot-1",
        "engineType": "dot_webhook",
        "rolePreset": "builder",
        "endpointSlug": "dot1",
        "accessTier": "read_only"
    }))
    .unwrap();
    assert_eq!(_dot_mount_req.role_preset.as_deref(), Some("builder"));
    assert_eq!(_dot_mount_req.endpoint_slug.as_deref(), Some("dot1"));

    // 2. Start real in-process `/v2/room` Relay server.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let relay_url = format!("ws://{addr}/v2/room");
    let relay_state = RelayState::with_config(RelayConfig::default());
    tokio::spawn(async move {
        let _ = serve(listener, relay_state).await;
    });

    // 3. Instantiate TWO real Desktop hosts with real `DesktopKernelManager` & `DesktopCollabState::open`.
    let dir_a = tempfile::tempdir().unwrap();
    let dir_b = tempfile::tempdir().unwrap();
    let cfg_service = Arc::new(ConfigService::new().await.unwrap());
    let kernel_a = Arc::new(DesktopKernelManager::new(
        dir_a.path().join("kernel-sessions"),
        Arc::clone(&cfg_service),
        None,
    ));
    let kernel_b = Arc::new(DesktopKernelManager::new(
        dir_b.path().join("kernel-sessions"),
        Arc::clone(&cfg_service),
        None,
    ));

    let state_a = DesktopCollabState::open(dir_a.path().to_path_buf(), &kernel_a);
    let state_b = DesktopCollabState::open(dir_b.path().to_path_buf(), &kernel_b);
    let rt_a = Arc::clone(state_a.runtime().unwrap());
    let rt_b = Arc::clone(state_b.runtime().unwrap());

    // P0-R09: Desktop hosts MUST default to owner OFFLINE until window focus / interactive activity!
    assert!(!rt_a.is_owner_online());
    assert!(!rt_b.is_owner_online());

    let sink_b = Arc::new(RecordingSink {
        events: Mutex::new(Vec::new()),
    });
    rt_b.set_event_sink(sink_b.clone());

    // 4. Desktop Host A creates room, invites Desktop Host B, both connect over real `/v2/room` WebSocket.
    rt_a.touch_owner_activity();
    rt_b.touch_owner_activity();
    assert!(rt_a.is_owner_online());

    let room = rt_a
        .create_room(CreateRoomInput {
            name: create_req.name,
            description: String::new(),
            project_slug: None,
            relay_urls: vec![relay_url.clone()],
            git_collab: None,
            owner_display_name: "AliceDesktop".into(),
        })
        .await
        .unwrap();
    let room_id = room.room_id.clone();

    wait_until(Duration::from_secs(5), || {
        rt_a.connection_snapshot(&room_id).connected
    })
    .await;

    let inv = rt_a.create_invite(&room_id, 3600, true, None).unwrap();
    rt_b.join_room(&inv.invite_uri, "BobDesktop").await.unwrap();
    wait_until(Duration::from_secs(5), || {
        rt_b.get_room(&room_id, None, 20)
            .map(|r| r.detail.summary.status == RoomLifecycleStatus::Active)
            .unwrap_or(false)
    })
    .await;

    // 5. Desktop Host A mounts an agent WITHOUT workspace_id -> MUST refuse ledger dir as workspace (P0-R02)!
    let ledger_dir = rt_a.manager().room_dir_checked(&room_id).unwrap();
    let agent_id = format!("{}:desktop-bot", &rt_a.device_id()[..8]);
    let bad_mount = rt_a
        .mount_agent_in_workspace(
            &room_id,
            MountedAgentInfo {
                room_agent_id: agent_id.clone(),
                principal_id: rt_a.device_id(),
                assistant_id: "desktop-bot".into(),
                display_name: "DesktopBot".into(),
                engine_type: "standard".into(),
                role_tags: vec![],
                access_tier: RoomAccessTier::ReadOnly,
                offline_access_tier: RoomAccessTier::Observe,
                status: AgentStatus::Idle,
                priority: 100,
                allow_project_memory_read: false,
                role_preset: None,
                endpoint_slug: None,
                acp_client_id: None,
                capabilities: vec![],
                self_owned_trusted: false,
            },
            Some(ledger_dir),
        )
        .await;
    assert!(
        bad_mount.is_err(),
        "Desktop MUST reject mounting the room ledger directory as agent workspace"
    );

    // 6. Send encrypted message from Desktop A -> Desktop B receives it AND emits `collab://message` on event sink!
    rt_a.send_message(
        &room_id,
        PostMessageInput {
            thread_id: Some("desktop-sync".into()),
            body_markdown: "HELLO_FROM_DESKTOP_A_E2E".into(),
            mentions: Vec::<MentionTarget>::new(),
            reply_to_event_id: None,
            sender_role: SenderRole::Human,
            sender_agent_id: None,
            sender_display_name: Some("AliceDesktop".into()),
        },
    )
    .await
    .unwrap();

    wait_until(Duration::from_secs(5), || {
        sink_b.events.lock().unwrap().iter().any(|(evt, payload)| {
            evt == COLLAB_MESSAGE_EVENT
                && payload.to_string().contains("HELLO_FROM_DESKTOP_A_E2E")
        })
    })
    .await;

    // 7. P0-R01: DesktopKernelManager MUST reject EVERY ordinary RPC on `collab_*` sessions!
    let collab_sid = "collab_rm_desktop_isolation_test";
    assert!(kernel_a.submit_turn(collab_sid, "hi".into(), vec![]).is_err());
    assert!(kernel_a.steer_turn(collab_sid, "hi".into(), vec![]).is_err());
    assert!(kernel_a.queue_follow_up(collab_sid, "hi".into(), vec![]).is_err());
    assert!(kernel_a.cancel_turn(collab_sid).is_err());
    assert!(kernel_a.compact_session(collab_sid, None).is_err());
    assert!(kernel_a.switch_preset(collab_sid, "standard").await.is_err());
    assert!(kernel_a.switch_model(collab_sid, "primary").await.is_err());
    assert!(kernel_a.get_tree(collab_sid).await.is_err());
    assert!(kernel_a.switch_branch(collab_sid, "e1", None).await.is_err());
    assert!(kernel_a.last_assistant_text(collab_sid).await.is_none());

    // 8. DesktopKernelCollabInvoker strictly enforces Observe fail-closed without calling Kernel!
    let invoker = DesktopKernelCollabInvoker {
        kernel: Arc::downgrade(&kernel_a),
    };
    let obs_res = invoker
        .invoke(CollabAgentInvocation {
            room_id: room_id.clone(),
            event_id: "evt_obs".into(),
            thread_key: "main".into(),
            local_session_id: collab_sid.into(),
            reused_session: false,
            room_agent_id: agent_id,
            assistant_id: "desktop-bot".into(),
            engine_type: "standard".into(),
            role_preset: None,
            endpoint_slug: None,
            acp_client_id: None,
            online_agent_capabilities: vec![],
            self_owned_trusted: false,
            playbook: None,
            handoff: None,
            sender_device_id: rt_b.device_id(),
            sender_display_name: "BobDesktop".into(),
            sender_role: SenderRole::Human,
            effective_tier: RoomAccessTier::Observe,
            allowed_tools: vec![],
            allow_project_memory_read: false,
            room_memory_dir: rt_a.manager().room_memory_dir_checked(&room_id).unwrap(),
            workspace_root: std::path::PathBuf::new(),
            wrapped_peer_message: "hi".into(),
            raw_peer_message: "hi".into(),
        })
        .await
        .unwrap();
    assert!(obs_res.is_none(), "Observe tier must never execute Desktop Kernel turn");

    rt_a.shutdown().await;
    rt_b.shutdown().await;
}
