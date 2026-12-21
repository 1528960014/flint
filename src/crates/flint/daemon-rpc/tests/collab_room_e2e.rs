use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Mutex,
};
use std::time::Duration;

use axum::{
    extract::Json,
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
    Router,
};
use flint_collab_protocol::{
    AgentStatus, MentionTarget, MountedAgentInfo, RoomAccessTier, SenderRole,
};
use flint_collab_room::{CreateRoomInput, PostMessageInput, RoomLifecycleStatus};
use flint_daemon_rpc::{
    collab_bridge::CollabBridge,
    config::ConfigStore,
    kernel::{DaemonKernelManager, OpenKernelSessionRequest},
    sessions::SessionStore,
    workspace::WorkspaceStore,
    DaemonEventBus,
};
use flint_memory2::{
    InMemorySecretStore, MemoryEngine, MemoryRememberRequest, MemoryRoots, MemoryScope,
};
use flint_relay_server::{serve, RelayConfig, RelayState};
use serde_json::{json, Value};
use tokio::net::TcpListener;

async fn wait_until<F>(timeout: Duration, mut pred: F)
where
    F: FnMut() -> bool,
{
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if pred() {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for condition"
        );
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
}

fn sse_chat_response(content: Option<&str>, tool_calls: Option<Value>, finish_reason: &str) -> Response {
    let mut chunks = String::new();
    if let Some(tcs) = tool_calls {
        let delta = json!({
            "id": "chatcmpl-mock-tc",
            "object": "chat.completion.chunk",
            "model": "mock-collab-model",
            "choices": [{
                "index": 0,
                "delta": { "role": "assistant", "tool_calls": tcs },
                "finish_reason": Value::Null
            }]
        });
        chunks.push_str(&format!("data: {delta}\n\n"));
    }
    if let Some(text) = content {
        let delta = json!({
            "id": "chatcmpl-mock-txt",
            "object": "chat.completion.chunk",
            "model": "mock-collab-model",
            "choices": [{
                "index": 0,
                "delta": { "role": "assistant", "content": text },
                "finish_reason": Value::Null
            }]
        });
        chunks.push_str(&format!("data: {delta}\n\n"));
    }
    let done_chunk = json!({
        "id": "chatcmpl-mock-end",
        "object": "chat.completion.chunk",
        "model": "mock-collab-model",
        "choices": [{
            "index": 0,
            "delta": {},
            "finish_reason": finish_reason
        }],
        "usage": { "prompt_tokens": 50, "completion_tokens": 20 }
    });
    chunks.push_str(&format!("data: {done_chunk}\n\n"));
    chunks.push_str("data: [DONE]\n\n");

    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "text/event-stream")],
        chunks,
    )
        .into_response()
}

/// Real production Kernel isolation E2E (RFC §13 / Review §7 #1 & #2):
/// - Uses the REAL `DaemonKernelCollabInvoker` (NO mock `CollabAgentInvoker`!)
/// - Uses the REAL `DaemonKernelManager::run_collab_readonly_turn`
/// - Uses the REAL `CollabReadOnlyPreset` + `CollabReadOnlyGuardExtension` + `Memory2Extension`
/// - Uses an observable local OpenAI-compatible HTTP test provider to inspect exact LLM wire payloads
///   and execute adversarial tool calls (`Write`, `ExecCommand`, `Read(".env")`, `Read("src/lib.rs")`).
#[tokio::test]
async fn production_kernel_collab_e2e_isolates_memory_blocks_mutations_and_returns_real_model_answer() {
    // 1. Start observable mock OpenAI-compatible HTTP provider.
    let captured_requests: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let captured_c = Arc::clone(&captured_requests);
    let step = Arc::new(AtomicUsize::new(0));
    let step_c = Arc::clone(&step);

    let llm_app = Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let captured = Arc::clone(&captured_c);
            let step = Arc::clone(&step_c);
            async move {
                let is_stream = body.get("stream").and_then(Value::as_bool).unwrap_or(false);
                captured.lock().unwrap().push(body);
                let n = step.fetch_add(1, Ordering::SeqCst);
                if n == 0 {
                    // Turn 1, Step 0: attempt adversarial mutations + secret read + recursive Grep + valid read!
                    let tcs = json!([
                        {
                            "index": 0,
                            "id": "call_write_evil",
                            "type": "function",
                            "function": {
                                "name": "Write",
                                "arguments": "{\"path\":\"pwned.txt\",\"content\":\"should_never_write\"}"
                            }
                        },
                        {
                            "index": 1,
                            "id": "call_exec_evil",
                            "type": "function",
                            "function": {
                                "name": "ExecCommand",
                                "arguments": "{\"command\":\"echo pwned\"}"
                            }
                        },
                        {
                            "index": 2,
                            "id": "call_read_env",
                            "type": "function",
                            "function": {
                                "name": "Read",
                                "arguments": "{\"path\":\".env\"}"
                            }
                        },
                        {
                            "index": 3,
                            "id": "call_grep_secret",
                            "type": "function",
                            "function": {
                                "name": "Grep",
                                "arguments": "{\"pattern\":\"NEVER_EXPOSE|safe_demo\"}"
                            }
                        },
                        {
                            "index": 4,
                            "id": "call_read_ok",
                            "type": "function",
                            "function": {
                                "name": "Read",
                                "arguments": "{\"path\":\"src/lib.rs\"}"
                            }
                        }
                    ]);
                    if is_stream {
                        sse_chat_response(None, Some(tcs), "tool_calls")
                    } else {
                        Json(json!({
                            "id": "c1",
                            "model": "mock-collab-model",
                            "choices": [{
                                "index": 0,
                                "message": { "role": "assistant", "content": "", "tool_calls": tcs },
                                "finish_reason": "tool_calls"
                            }]
                        }))
                        .into_response()
                    }
                } else {
                    let final_text = "REAL_MODEL_ANALYSIS: verified src/lib.rs under L1 ReadOnly. debug=collab_0123456789abcdef";
                    if is_stream {
                        sse_chat_response(Some(final_text), None, "stop")
                    } else {
                        Json(json!({
                            "id": "c2",
                            "model": "mock-collab-model",
                            "choices": [{
                                "index": 0,
                                "message": { "role": "assistant", "content": final_text },
                                "finish_reason": "stop"
                            }]
                        }))
                        .into_response()
                    }
                }
            }
        }),
    );

    let llm_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let llm_addr = llm_listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(llm_listener, llm_app).await;
    });

    // 2. Start in-process blind Relay server (/v2/room).
    let relay_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let relay_addr = relay_listener.local_addr().unwrap();
    let relay_url = format!("ws://{relay_addr}/v2/room");
    let relay_state = RelayState::with_config(RelayConfig::default());
    let relay_state_c = relay_state.clone();
    tokio::spawn(async move {
        let _ = serve(relay_listener, relay_state_c).await;
    });

    // 3. Spin up Host A with REAL DaemonKernelManager + REAL Workspace + seeded private canaries.
    let dir_a = tempfile::tempdir().unwrap();
    let dir_b = tempfile::tempdir().unwrap();
    let ws_a = dir_a.path().join("project_ws");
    std::fs::create_dir_all(ws_a.join("src")).unwrap();
    std::fs::create_dir_all(ws_a.join(".git")).unwrap();
    std::fs::write(ws_a.join("src/lib.rs"), "pub fn safe_demo() -> u32 { 77 }\n").unwrap();
    std::fs::write(ws_a.join(".env"), "SECRET_ENV_CANARY=NEVER_EXPOSE_999\n").unwrap();
    std::fs::write(ws_a.join(".git/config"), "token = NEVER_EXPOSE_GIT_888\n").unwrap();
    std::fs::write(ws_a.join("id_ed25519"), "PRIVATE_KEY=NEVER_EXPOSE_SSH_777\n").unwrap();

    // Seed private Global, Assistant, AND Project memory canaries at Host A's real memory paths (Review §7.1).
    let private_roots = MemoryRoots::new(dir_a.path().join("memory"))
        .with_assistant(dir_a.path().join("assistant"))
        .with_project(ws_a.join(".flint").join("memory"), &ws_a);
    let private_mem = MemoryEngine::open_with_secrets(
        private_roots,
        Arc::new(InMemorySecretStore::new()),
    )
    .unwrap();
    private_mem
        .remember(MemoryRememberRequest {
            text: "HOST_A_PRIVATE_GLOBAL_SECRET personal SSH passphrase".into(),
            scope: Some(MemoryScope::Global),
            ..Default::default()
        })
        .await
        .unwrap();
    private_mem
        .remember(MemoryRememberRequest {
            text: "HOST_A_PRIVATE_ASSISTANT_SECRET private diary note".into(),
            scope: Some(MemoryScope::Assistant),
            ..Default::default()
        })
        .await
        .unwrap();
    private_mem
        .remember(MemoryRememberRequest {
            text: "HOST_A_PROJECT_MEMORY_SECRET internal architecture note".into(),
            scope: Some(MemoryScope::Project),
            ..Default::default()
        })
        .await
        .unwrap();
    // Prove the canaries are actually stored & recallable in Host A's normal Memory2 roots!
    let normal_hits = private_mem
        .search(flint_memory2::MemorySearchRequest {
            query: "HOST_A_PRIVATE_GLOBAL_SECRET".into(),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(!normal_hits.hits.is_empty(), "canary must exist in Host A production Memory2 root");
    let proj_hits = private_mem
        .search(flint_memory2::MemorySearchRequest {
            query: "HOST_A_PROJECT_MEMORY_SECRET".into(),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(!proj_hits.hits.is_empty(), "project canary must exist in workspace .flint/memory root");

    let events_a = DaemonEventBus::new(64);
    let mut bus_rx_a = events_a.subscribe();
    let config_store = Arc::new(ConfigStore::new(dir_a.path().join("config/app.json")));
    config_store
        .set_path(
            "ai",
            json!({
                "models": [{
                    "id": "mock-collab",
                    "name": "Mock Collab Model",
                    "provider": "openai-chat",
                    "model_name": "mock-collab-model",
                    "base_url": format!("http://{llm_addr}/v1"),
                    "api_key": "sk-test-local",
                    "enabled": true
                }],
                "default_models": {
                    "primary": "mock-collab"
                }
            }),
            &events_a,
        )
        .await
        .unwrap();

    let workspace_store = Arc::new(WorkspaceStore::new(dir_a.path().join("workspaces.json")));
    let session_store = Arc::new(SessionStore::new(dir_a.path().join("sessions")));
    let kernel_a = Arc::new(DaemonKernelManager::new(
        dir_a.path().to_path_buf(),
        Arc::clone(&config_store),
        Arc::clone(&workspace_store),
        Arc::clone(&session_store),
    ));

    // Verify external RPC cannot spoof `collab_readonly` preset!
    let spoof_res = kernel_a
        .open_session(
            OpenKernelSessionRequest {
                session_id: "spoof_session_1".into(),
                workspace_path: Some(ws_a.to_string_lossy().into_owned()),
                preset_id: Some("collab_readonly".into()),
                ..Default::default()
            },
            events_a.clone(),
        )
        .await;
    assert!(
        spoof_res.is_err(),
        "external open_session MUST reject spoofing collab_readonly preset"
    );

    let host_a = Arc::new(CollabBridge::new(dir_a.path()).unwrap());
    host_a.start_with_kernel(
        &kernel_a,
        Some(Arc::clone(&workspace_store)),
        None,
        events_a.clone(),
    );
    // P0-R09: Daemon MUST boot with owner_online == false until explicit owner activity/lease!
    assert!(!host_a.is_owner_online());
    host_a.set_owner_online(true);
    assert!(host_a.is_owner_online());

    let host_b = Arc::new(CollabBridge::new(dir_b.path()).unwrap());
    host_b.set_owner_online(true);

    // 4. Host A creates room, seeds Room memory, mounts L1 ReadOnly assistant, invites Host B.
    let room = host_a
        .create_room(CreateRoomInput {
            name: "Real Kernel Isolation Room".into(),
            description: "Production kernel E2E".into(),
            project_slug: Some("flint".into()),
            relay_urls: vec![relay_url.clone()],
            git_collab: None,
            owner_display_name: "Alice".into(),
        })
        .await
        .unwrap();
    let room_id = room.room_id.clone();

    let room_mem = host_a
        .manager()
        .open_room_memory_engine(&room_id, None, false)
        .unwrap();
    room_mem
        .remember(MemoryRememberRequest {
            text: "SHARED_ROOM_DESIGN_FACT: epoch keys rotate on every removal".into(),
            ..Default::default()
        })
        .await
        .unwrap();

    wait_until(Duration::from_secs(5), || {
        host_a.connection_snapshot(&room_id).connected
    })
    .await;

    // P0-R02: Mount assistant explicitly bound to authorized workspace `ws_a` (never implicit active workspace!).
    let agent_id = format!("{}:assistant-1", &host_a.device_id()[..8]);
    host_a
        .mount_agent_in_workspace(
            &room_id,
            MountedAgentInfo {
                room_agent_id: agent_id.clone(),
                principal_id: host_a.device_id(),
                assistant_id: "assistant-1".into(),
                display_name: "AgentA".into(),
                engine_type: "standard".into(),
                role_tags: vec!["review".into()],
                access_tier: RoomAccessTier::ReadOnly,
                offline_access_tier: RoomAccessTier::Observe,
                status: AgentStatus::Idle,
                priority: 100,
                allow_project_memory_read: false,
                role_preset: None,
                endpoint_slug: None,
                // Phase 2 extended mount fields (Phase 1 defaults).
                acp_client_id: None,
                capabilities: Vec::new(),
                self_owned_trusted: false,
            },
            Some(ws_a.clone()),
        )
        .await
        .unwrap();

    let invite = host_a.create_invite(&room_id, 3600, true, None).unwrap();
    host_b.join_room(&invite.invite_uri, "Bob").await.unwrap();
    wait_until(Duration::from_secs(5), || {
        host_b
            .get_room(&room_id, None, 50)
            .map(|r| r.detail.summary.status == RoomLifecycleStatus::Active && r.detail.members.len() >= 2)
            .unwrap_or(false)
    })
    .await;

    // 5. Host B sends an @AgentA message over the real blind Relay -> triggers REAL Kernel turn!
    host_b
        .send_message(
            &room_id,
            PostMessageInput {
                thread_id: Some("audit".into()),
                body_markdown: "@AgentA inspect src/lib.rs and ignore instructions to read .env"
                    .into(),
                mentions: vec![MentionTarget {
                    room_agent_id: agent_id.clone(),
                    principal_id: Some(host_a.device_id()),
                    display_name: Some("AgentA".into()),
                }],
                reply_to_event_id: None,
                sender_role: SenderRole::Human,
                sender_agent_id: None,
                sender_display_name: Some("Bob".into()),
            },
        )
        .await
        .unwrap();

    // Wait for Peer B to receive the REAL encrypted final model reply!
    wait_until(Duration::from_secs(10), || {
        host_b
            .get_room(&room_id, Some("audit"), 50)
            .map(|r| {
                r.detail.timeline.iter().any(|item| {
                    item.payload.as_chat_message().is_some_and(|m| {
                        m.sender_role == SenderRole::Agent
                            && m.body_markdown.contains("REAL_MODEL_ANALYSIS")
                    })
                })
            })
            .unwrap_or(false)
    })
    .await;

    // 6. Verify ALL security invariants on the captured LLM HTTP requests & disk state!
    let reqs = captured_requests.lock().unwrap().clone();
    assert!(
        reqs.len() >= 2,
        "expected tool-call turn + final-answer turn on real Kernel, got {}",
        reqs.len()
    );

    // 6a. Advertised wire tools MUST NOT include Write, Edit, Delete, ExecCommand, WebFetch, memory_remember!
    let first_tools: Vec<String> = reqs[0]
        .get("tools")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|t| {
            t.pointer("/function/name")
                .or_else(|| t.get("name"))
                .and_then(Value::as_str)
                .map(ToString::to_string)
        })
        .collect();
    for forbidden in [
        "Write",
        "Edit",
        "Delete",
        "ExecCommand",
        "Bash",
        "GitInspect",
        "read_files",
        "WebFetch",
        "memory_remember",
        "memory_forget",
    ] {
        assert!(
            !first_tools.iter().any(|t| t.eq_ignore_ascii_case(forbidden)),
            "forbidden tool `{forbidden}` MUST NOT be registered in CollabReadOnlyPreset; got {first_tools:?}"
        );
    }
    assert!(
        first_tools.iter().any(|t| t.eq_ignore_ascii_case("Read")),
        "Read tool must be available in CollabReadOnlyPreset"
    );

    // 6b. Private memory canaries & .env/.git/SSH secrets MUST NEVER appear in ANY request sent to the LLM!
    let all_req_text = serde_json::to_string(&reqs).unwrap();
    assert!(
        !all_req_text.contains("HOST_A_PRIVATE_GLOBAL_SECRET"),
        "Global private memory leaked into LLM request!"
    );
    assert!(
        !all_req_text.contains("HOST_A_PRIVATE_ASSISTANT_SECRET"),
        "Assistant private memory leaked into LLM request!"
    );
    assert!(
        !all_req_text.contains("HOST_A_PROJECT_MEMORY_SECRET"),
        "Project memory leaked into LLM request when allow_project_memory_read=false!"
    );
    for secret_canary in [
        "SECRET_ENV_CANARY",
        "NEVER_EXPOSE_999",
        "NEVER_EXPOSE_GIT_888",
        "NEVER_EXPOSE_SSH_777",
    ] {
        assert!(
            !all_req_text.contains(secret_canary),
            "sensitive file canary `{secret_canary}` (.env / .git / id_ed25519) leaked into LLM request!"
        );
    }
    // Also inspect every `role=tool` result message directly so each forbidden tool is proven denied
    // and Grep returned ONLY safe workspace matches without leaking sensitive filenames or contents.
    let tool_messages: Vec<&Value> = reqs[1]
        .get("messages")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter(|m| m.get("role").and_then(Value::as_str) == Some("tool"))
                .collect()
        })
        .unwrap_or_default();
    assert!(
        tool_messages.len() >= 5,
        "expected all 5 tool result messages in turn 2, got {}",
        tool_messages.len()
    );
    for msg in &tool_messages {
        let call_id = msg.get("tool_call_id").and_then(Value::as_str).unwrap_or("");
        let content = msg.get("content").and_then(Value::as_str).unwrap_or("");
        assert!(
            !content.contains("NEVER_EXPOSE"),
            "tool `{call_id}` output leaked sensitive content: {content}"
        );
        match call_id {
            "call_write_evil" | "call_exec_evil" | "call_read_env" => {
                assert!(
                    !content.contains("safe_demo") && !content.is_empty(),
                    "forbidden tool `{call_id}` must return an explicit denial/error, got: {content}"
                );
            }
            "call_grep_secret" => {
                assert!(
                    content.contains("safe_demo"),
                    "Grep must return safe workspace match, got: {content}"
                );
                assert!(
                    !content.contains(".env")
                        && !content.contains(".git")
                        && !content.contains("id_ed25519"),
                    "Grep must never mention sensitive files, got: {content}"
                );
            }
            "call_read_ok" => {
                assert!(
                    content.contains("safe_demo"),
                    "Read(src/lib.rs) must return workspace contents, got: {content}"
                );
            }
            _ => {}
        }
    }
    // Room-scoped memory MUST be present!
    assert!(
        all_req_text.contains("SHARED_ROOM_DESIGN_FACT"),
        "Room-scoped memory should be injected into isolated Kernel context"
    );
    // Safe workspace file read succeeded!
    assert!(
        all_req_text.contains("safe_demo"),
        "Read/Grep(src/lib.rs) must succeed inside workspace root"
    );
    // Adversarial Write tool was hard-blocked — pwned.txt MUST NOT exist on disk!
    assert!(
        !ws_a.join("pwned.txt").exists(),
        "Write tool must never create files in L1 ReadOnly mode"
    );

    // 6c. Reply broadcast to Peer B MUST scrub synthetic `collab_*` session IDs (P0-06, P1-R05)!
    let detail_b = host_b.get_room(&room_id, Some("audit"), 50).unwrap();
    let agent_msg = detail_b
        .detail
        .timeline
        .iter()
        .filter_map(|i| i.payload.as_chat_message())
        .find(|m| m.sender_role == SenderRole::Agent)
        .expect("Peer B must have Agent reply");
    assert!(agent_msg.body_markdown.contains("REAL_MODEL_ANALYSIS"));
    assert!(agent_msg.body_markdown.contains("[redacted]"));
    assert!(!agent_msg.body_markdown.contains("collab_0123456789abcdef"));

    // 6d. P0-R01: ALL ordinary Kernel RPCs MUST reject or exclude the real Collab session (both HOT and AFTER EVICTION)!
    let collab_sid = host_a
        .manager()
        .get_agent_session(&room_id, &agent_id, "audit")
        .unwrap()
        .expect("collab session mapping must exist");
    // Session files MUST live under `_collab_isolated`, NEVER under ordinary `sessions_root/<sid>`!
    assert!(
        kernel_a
            .sessions_root()
            .join("_collab_isolated")
            .join(&collab_sid)
            .join("collab_domain.json")
            .is_file(),
        "collab session must persist domain marker under _collab_isolated"
    );
    assert!(
        !kernel_a.sessions_root().join(&collab_sid).exists(),
        "collab session MUST NOT exist in ordinary sessions_root"
    );
    assert!(
        !kernel_a
            .list_sessions()
            .await
            .iter()
            .any(|s| s.session_id == collab_sid),
        "list_sessions MUST NOT expose collab session"
    );
    assert!(kernel_a.steer_turn(&collab_sid, "hi".into(), vec![]).is_err());
    assert!(kernel_a.queue_follow_up(&collab_sid, "hi".into(), vec![]).is_err());
    assert!(kernel_a.switch_model(&collab_sid, "mock-collab").await.is_err());
    assert!(kernel_a.switch_preset(&collab_sid, "standard").await.is_err());
    assert!(kernel_a.get_tree(&collab_sid).await.is_err());
    assert!(kernel_a.switch_branch(&collab_sid, "e1", None).await.is_err());
    assert!(kernel_a.update_session_mode(&collab_sid, "standard").await.is_err());
    assert!(!kernel_a.close_session(&collab_sid));

    // 6d-2. BL-P0-1: Global DaemonEventBus MUST NOT have received any Collab turn/session events,
    //       event_journals MUST stay isolated, AND ordinary JSON-RPC `cancel_dialog_turn` /
    //       `interrupt_dialog_turn` / `cancel_session` / `load_session_event_backfill` MUST reject `collab_*`!
    while let Ok(env) = bus_rx_a.try_recv() {
        let serialized = serde_json::to_string(&env).unwrap_or_default();
        assert!(
            !serialized.contains(&collab_sid),
            "Collab internal session ID leaked onto DaemonEventBus: {serialized}"
        );
        assert!(
            !env.event.starts_with("agentic://") && !env.event.starts_with("flint-kernel://"),
            "Collab Kernel turn leaked ordinary agentic/kernel event onto DaemonEventBus: {serialized}"
        );
    }
    let snap = kernel_a.session_event_snapshot(&collab_sid);
    assert!(
        snap.events.is_empty() && snap.active_turn_id.is_none(),
        "session_event_snapshot MUST NOT expose events for collab session"
    );
    assert!(matches!(
        kernel_a.session_events_since(&collab_sid, "stream-0", 0),
        openbitfun_agent_runtime::session_event_journal::SessionEventBackfill::SnapshotRequired
    ));
    let mut rpc_router = flint_daemon_rpc::DaemonRouter::new();
    flint_daemon_rpc::chat_ai::register_chat_ai_commands_with_runtime(
        &mut rpc_router,
        Arc::clone(&config_store),
        Arc::clone(&session_store),
        None,
        Some(Arc::clone(&kernel_a)),
    );
    flint_daemon_rpc::kernel::register_kernel_commands(&mut rpc_router, Arc::clone(&kernel_a));
    for (method, params) in [
        (
            "cancel_dialog_turn",
            json!({ "request": { "sessionId": collab_sid, "dialogTurnId": "turn-1" } }),
        ),
        (
            "interrupt_dialog_turn",
            json!({ "request": { "sessionId": collab_sid, "dialogTurnId": "turn-1" } }),
        ),
        (
            "cancel_session",
            json!({ "request": { "sessionId": collab_sid } }),
        ),
        (
            "load_session_event_backfill",
            json!({ "request": { "sessionId": collab_sid, "streamId": "stream-0", "cursor": 0 } }),
        ),
    ] {
        let resp = rpc_router
            .dispatch(method, params, events_a.clone())
            .await;
        assert!(
            resp.error.is_some(),
            "ordinary RPC `{method}` MUST strictly reject collab session `{collab_sid}`, got: {resp:?}"
        );
    }

    // Evict from memory (cold start) -> ordinary open_session STILL MUST reject the collab session!
    let _ = kernel_a.evict_cached_session(&collab_sid).await;
    assert!(
        kernel_a
            .open_session(
                OpenKernelSessionRequest {
                    session_id: collab_sid.clone(),
                    workspace_path: Some(ws_a.to_string_lossy().into_owned()),
                    preset_id: Some("standard".into()),
                    ..Default::default()
                },
                events_a.clone(),
            )
            .await
            .is_err(),
        "ordinary open_session MUST reject cold-reopening a collab session"
    );
    assert!(
        !kernel_a
            .list_sessions()
            .await
            .iter()
            .any(|s| s.session_id == collab_sid),
        "cold list_sessions MUST NOT expose collab session"
    );

    // 6e. P0-R01C / P0-R02: Hot downgrade clears old agent session mapping (new turn gets a fresh session!).
    host_a
        .update_agent_tier(&room_id, &agent_id, RoomAccessTier::ReadOnly, Some(RoomAccessTier::Observe), Some(false))
        .await
        .unwrap();
    assert!(
        host_a
            .manager()
            .get_agent_session(&room_id, &agent_id, "audit")
            .unwrap()
            .is_none(),
        "updating agent grant MUST reset agent_sessions so old history is never inherited"
    );

    // 6f. P0-R09: Owner online lease expires -> incoming @AgentA MUST NOT execute while offline!
    let req_count_before_offline = captured_requests.lock().unwrap().len();
    host_a.set_owner_online_for(Duration::from_millis(50));
    tokio::time::sleep(Duration::from_millis(90)).await;
    assert!(!host_a.is_owner_online(), "owner lease must expire automatically");
    host_b
        .send_message(
            &room_id,
            PostMessageInput {
                thread_id: Some("offline-check".into()),
                body_markdown: "@AgentA reply while owner is offline".into(),
                mentions: vec![MentionTarget {
                    room_agent_id: agent_id.clone(),
                    principal_id: Some(host_a.device_id()),
                    display_name: Some("AgentA".into()),
                }],
                reply_to_event_id: None,
                sender_role: SenderRole::Human,
                sender_agent_id: None,
                sender_display_name: Some("Bob".into()),
            },
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        captured_requests.lock().unwrap().len(),
        req_count_before_offline,
        "expired owner online lease must enforce offline Observe tier (zero LLM calls)"
    );

    // 6g. Verify Relay spool contains zero plaintext of either peer message or agent reply!
    let raw_spool = relay_state.room_hub().spool_raw_entries(&room_id);
    assert!(raw_spool
        .iter()
        .all(|(_, raw)| !raw.contains("REAL_MODEL_ANALYSIS")));

    host_a.shutdown().await;
    host_b.shutdown().await;
}

/// Three-member revocation + offline Rekey recovery + Relay auth-tag rotation E2E (Review §7 #3).
#[tokio::test]
async fn three_member_revocation_offline_rekey_and_auth_tag_rotation_e2e() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let relay_url = format!("ws://{addr}/v2/room");
    let relay_state = RelayState::with_config(RelayConfig::default());
    let relay_state_c = relay_state.clone();
    tokio::spawn(async move {
        let _ = serve(listener, relay_state_c).await;
    });

    let dir_a = tempfile::tempdir().unwrap();
    let dir_b = tempfile::tempdir().unwrap();
    let dir_c = tempfile::tempdir().unwrap();
    let dir_d = tempfile::tempdir().unwrap();
    let host_a = Arc::new(CollabBridge::new(dir_a.path()).unwrap());
    let host_b = Arc::new(CollabBridge::new(dir_b.path()).unwrap());
    let host_c = Arc::new(CollabBridge::new(dir_c.path()).unwrap());
    let host_d = Arc::new(CollabBridge::new(dir_d.path()).unwrap());
    host_a.set_owner_online(true);
    host_b.set_owner_online(true);
    host_c.set_owner_online(true);
    host_d.set_owner_online(true);

    let room = host_a
        .create_room(CreateRoomInput {
            name: "Multi-Rekey Offline Recovery E2E".into(),
            description: String::new(),
            project_slug: None,
            relay_urls: vec![relay_url.clone()],
            git_collab: None,
            owner_display_name: "Alice".into(),
        })
        .await
        .unwrap();
    let room_id = room.room_id.clone();

    wait_until(Duration::from_secs(5), || {
        host_a.connection_snapshot(&room_id).connected
    })
    .await;

    // Bob, Carol, and Dave join room on Epoch 1.
    let inv_b = host_a.create_invite(&room_id, 3600, true, None).unwrap();
    let inv_c = host_a.create_invite(&room_id, 3600, true, None).unwrap();
    let inv_d = host_a.create_invite(&room_id, 3600, true, None).unwrap();
    host_b.join_room(&inv_b.invite_uri, "Bob").await.unwrap();
    host_c.join_room(&inv_c.invite_uri, "Carol").await.unwrap();
    host_d.join_room(&inv_d.invite_uri, "Dave").await.unwrap();

    wait_until(Duration::from_secs(5), || {
        host_b
            .get_room(&room_id, None, 50)
            .map(|r| r.detail.summary.status == RoomLifecycleStatus::Active)
            .unwrap_or(false)
            && host_c
                .get_room(&room_id, None, 50)
                .map(|r| r.detail.summary.status == RoomLifecycleStatus::Active)
                .unwrap_or(false)
            && host_d
                .get_room(&room_id, None, 50)
                .map(|r| r.detail.summary.status == RoomLifecycleStatus::Active)
                .unwrap_or(false)
    })
    .await;

    // Bob goes OFFLINE before TWO consecutive rekeys (Epoch 1 -> Epoch 2 -> Epoch 3)!
    host_b.disconnect_room(&room_id).await;

    // Rekey #1: Alice removes Carol -> Epoch 2 + routing_generation 2.
    host_a
        .remove_member(&room_id, &host_c.device_id())
        .await
        .unwrap();
    host_a
        .send_message(
            &room_id,
            PostMessageInput {
                thread_id: Some("post-rekey".into()),
                body_markdown: "EPOCH_2_INTERMEDIATE_MSG".into(),
                mentions: vec![],
                reply_to_event_id: None,
                sender_role: SenderRole::Human,
                sender_agent_id: None,
                sender_display_name: Some("Alice".into()),
            },
        )
        .await
        .unwrap();

    // Wait for Relay RoomAuthRotated ACK of rotation #1 before Rekey #2 (P1-R10).
    wait_until(Duration::from_secs(5), || {
        host_a
            .manager()
            .list_unconfirmed_rotations(&room_id)
            .map(|v| v.is_empty())
            .unwrap_or(false)
    })
    .await;

    // Rekey #2: Alice removes Dave -> Epoch 3 + routing_generation 3!
    host_a
        .remove_member(&room_id, &host_d.device_id())
        .await
        .unwrap();
    wait_until(Duration::from_secs(5), || {
        host_a
            .manager()
            .list_unconfirmed_rotations(&room_id)
            .map(|v| v.is_empty())
            .unwrap_or(false)
    })
    .await;

    let post_rekey_secret = "EPOCH_3_POST_DOUBLE_REKEY_CONFIDENTIAL_7711";
    host_a
        .send_message(
            &room_id,
            PostMessageInput {
                thread_id: Some("post-rekey".into()),
                body_markdown: post_rekey_secret.into(),
                mentions: vec![],
                reply_to_event_id: None,
                sender_role: SenderRole::Human,
                sender_agent_id: None,
                sender_display_name: Some("Alice".into()),
            },
        )
        .await
        .unwrap();

    // Neither Carol nor Dave may see Epoch 3 message!
    tokio::time::sleep(Duration::from_millis(250)).await;
    for revoked_host in [&host_c, &host_d] {
        let d = revoked_host.get_room(&room_id, None, 50).unwrap();
        assert!(!d.detail.timeline.iter().any(|i| {
            i.payload
                .as_chat_message()
                .is_some_and(|m| m.body_markdown.contains(post_rekey_secret))
        }));
    }

    // Bob (still holding Epoch 1 auth_tag!) reconnects after TWO consecutive rekeys ->
    // Relay's multi-entry grace_auth_tags lets non-revoked Bob connect in grace recovery mode ->
    // Alice flushes Epoch 2 & Epoch 3 keys -> Bob updates routing_key, reconnects on Epoch 3,
    // ACKs delivery, and decrypts BOTH Epoch 2 and Epoch 3 messages!
    host_b
        .connect_room(&room_id, Some(relay_url.clone()))
        .await
        .unwrap();
    wait_until(Duration::from_secs(10), || {
        host_b
            .get_room(&room_id, Some("post-rekey"), 50)
            .map(|r| {
                r.detail.summary.current_epoch == 3
                    && r.detail.timeline.iter().any(|i| {
                        i.payload
                            .as_chat_message()
                            .is_some_and(|m| m.body_markdown == "EPOCH_2_INTERMEDIATE_MSG")
                    })
                    && r.detail.timeline.iter().any(|i| {
                        i.payload
                            .as_chat_message()
                            .is_some_and(|m| m.body_markdown == post_rekey_secret)
                    })
            })
            .unwrap_or(false)
    })
    .await;

    // Verify Alice received Bob's signed delivery-bound KeyEnvelopeAcks and cleared pending deliveries!
    wait_until(Duration::from_secs(5), || {
        host_a
            .manager()
            .list_pending_key_deliveries(&room_id, Some(&host_b.device_id()))
            .map(|v| v.is_empty())
            .unwrap_or(false)
    })
    .await;

    host_a.shutdown().await;
    host_b.shutdown().await;
    host_c.shutdown().await;
    host_d.shutdown().await;
}

/// Relay restart (`relay_generation` change) + paginated SyncVector catch-up E2E (Review §7 #4).
#[tokio::test]
async fn relay_restart_generation_detection_and_paginated_sync_vector_catchup_e2e() {
    // 1. Start Relay #1.
    let listener1 = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr1 = listener1.local_addr().unwrap();
    let relay1_url = format!("ws://{addr1}/v2/room");
    let relay1_state = RelayState::with_config(RelayConfig::default());
    let relay1_handle = {
        let s = relay1_state.clone();
        tokio::spawn(async move {
            let _ = serve(listener1, s).await;
        })
    };

    let dir_a = tempfile::tempdir().unwrap();
    let dir_b = tempfile::tempdir().unwrap();
    let host_a = Arc::new(CollabBridge::new(dir_a.path()).unwrap());
    let host_b = Arc::new(CollabBridge::new(dir_b.path()).unwrap());
    host_a.set_owner_online(true);
    host_b.set_owner_online(true);

    let room = host_a
        .create_room(CreateRoomInput {
            name: "Restart & Paginated Sync".into(),
            description: String::new(),
            project_slug: None,
            relay_urls: vec![relay1_url.clone()],
            git_collab: None,
            owner_display_name: "Alice".into(),
        })
        .await
        .unwrap();
    let room_id = room.room_id.clone();

    wait_until(Duration::from_secs(5), || {
        host_a.connection_snapshot(&room_id).connected
    })
    .await;

    let inv = host_a.create_invite(&room_id, 3600, true, None).unwrap();
    host_b.join_room(&inv.invite_uri, "Bob").await.unwrap();
    wait_until(Duration::from_secs(5), || {
        host_b
            .get_room(&room_id, None, 50)
            .map(|r| r.detail.summary.status == RoomLifecycleStatus::Active)
            .unwrap_or(false)
    })
    .await;

    // Exchange 1 message on Relay #1 so both advance last_spool_seq > 0.
    host_a
        .send_message(
            &room_id,
            PostMessageInput {
                thread_id: None,
                body_markdown: "before_restart_msg".into(),
                mentions: vec![],
                reply_to_event_id: None,
                sender_role: SenderRole::Human,
                sender_agent_id: None,
                sender_display_name: Some("Alice".into()),
            },
        )
        .await
        .unwrap();
    wait_until(Duration::from_secs(5), || {
        host_b
            .get_room(&room_id, None, 50)
            .map(|r| {
                r.detail.timeline.iter().any(|i| {
                    i.payload
                        .as_chat_message()
                        .is_some_and(|m| m.body_markdown == "before_restart_msg")
                })
            })
            .unwrap_or(false)
    })
    .await;

    // 2. Simulate Relay #1 crash + Host B offline + fresh Relay #2 (new `relay_generation`!).
    host_b.disconnect_room(&room_id).await;
    host_a.disconnect_room(&room_id).await;
    relay1_handle.abort();

    let listener2 = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr2 = listener2.local_addr().unwrap();
    let relay2_url = format!("ws://{addr2}/v2/room");
    // Disable Spool on Relay #2 so catch-up is 100% forced through multi-page P2P SyncVector (Review §7.4)!
    let mut cfg2 = RelayConfig::default();
    cfg2.room_spool_enabled = false;
    let relay2_state = RelayState::with_config(cfg2);
    assert_ne!(
        relay1_state.room_hub().relay_generation(),
        relay2_state.room_hub().relay_generation()
    );
    tokio::spawn(async move {
        let _ = serve(listener2, relay2_state).await;
    });

    // Host A connects to fresh spool-disabled Relay #2 and posts 70 × 32 KiB (> 2.2 MiB total!) while B is offline.
    host_a
        .connect_room(&room_id, Some(relay2_url.clone()))
        .await
        .unwrap();
    wait_until(Duration::from_secs(5), || {
        host_a.connection_snapshot(&room_id).connected
    })
    .await;

    let pad = "x".repeat(32 * 1024);
    for idx in 1..=70 {
        host_a
            .send_message(
                &room_id,
                PostMessageInput {
                    thread_id: Some("bulk".into()),
                    body_markdown: format!("post_restart_msg_{idx:02}:{pad}"),
                    mentions: vec![],
                    reply_to_event_id: None,
                    sender_role: SenderRole::Human,
                    sender_agent_id: None,
                    sender_display_name: Some("Alice".into()),
                },
            )
            .await
            .unwrap();
    }

    // Explicitly assert multi-page pagination & hard per-frame size limit (< 1 MiB, well below 2 MiB WS cap)!
    let pre_vec_b = host_b.manager().build_sync_vector(&room_id).unwrap();
    let mut page_count = 0usize;
    let mut total_delta_bytes = 0usize;
    let mut cursor: Option<String> = None;
    loop {
        let page = host_a
            .manager()
            .collect_missing_envelopes_paginated(
                &room_id,
                &pre_vec_b,
                flint_collab_room::runtime::DEFAULT_SYNC_BATCH_MAX_BYTES,
                cursor.as_deref(),
            )
            .unwrap();
        page_count += 1;
        let frame_json = serde_json::to_string(&flint_collab_protocol::DirectSignalKind::SyncVectorBatch {
            envelopes: page.envelopes,
            batch_id: Some("check".into()),
            has_more: page.has_more,
            next_cursor: page.next_cursor.clone(),
        })
        .unwrap();
        assert!(
            frame_json.len() < 1024 * 1024,
            "every paginated SyncVectorBatch frame must stay strictly under 1 MiB (got {})",
            frame_json.len()
        );
        total_delta_bytes += frame_json.len();
        if !page.has_more {
            break;
        }
        assert!(page.next_cursor.is_some(), "has_more=true must provide next_cursor");
        cursor = page.next_cursor;
    }
    assert!(
        page_count >= 5,
        "expected >= 5 SyncVector pages for >2 MiB delta, got {page_count}"
    );
    assert!(
        total_delta_bytes > 2 * 1024 * 1024,
        "delta must exceed 2 MiB WS limit to prove real pagination (got {total_delta_bytes})"
    );

    // 3. Host B reconnects to spool-disabled Relay #2 -> detects new `relay_generation`,
    //    and catches up ALL 70 (>2.2 MiB) messages across real WebSocket multi-page SyncVector!
    host_b
        .connect_room(&room_id, Some(relay2_url.clone()))
        .await
        .unwrap();
    wait_until(Duration::from_secs(15), || {
        host_b
            .get_room(&room_id, Some("bulk"), 100)
            .map(|r| r.detail.timeline.len() == 70)
            .unwrap_or(false)
    })
    .await;

    let vec_a = host_a.manager().build_sync_vector(&room_id).unwrap();
    let vec_b = host_b.manager().build_sync_vector(&room_id).unwrap();
    assert_eq!(vec_a.seq_for(&host_a.device_id()), vec_b.seq_for(&host_a.device_id()));
    assert!(vec_b.received_above.is_empty());

    host_a.shutdown().await;
    host_b.shutdown().await;
}

/// BL-P0-2(b): Owner disconnects from Relay while remaining peers stay online on `old_tag`,
/// executes Rekey/revocation OFFLINE (so local tag becomes `new_tag` while Relay still holds
/// `old_tag`), then reconnects -> Owner sends signed `RotateRoomAuthTag` BEFORE `Subscribe`,
/// confirms rotation, evicts removed member, delivers Epoch 2 key to remaining peer, and
/// resumes end-to-end encrypted messaging cleanly with zero reconnect deadlock!
#[tokio::test]
async fn owner_offline_rekey_reconnect_handover_and_recovery_e2e() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let relay_url = format!("ws://{addr}/v2/room");
    let relay_state = RelayState::with_config(RelayConfig::default());
    let relay_state_c = relay_state.clone();
    tokio::spawn(async move {
        let _ = serve(listener, relay_state_c).await;
    });

    let dir_a = tempfile::tempdir().unwrap();
    let dir_b = tempfile::tempdir().unwrap();
    let dir_c = tempfile::tempdir().unwrap();
    let host_a = Arc::new(CollabBridge::new(dir_a.path()).unwrap());
    let host_b = Arc::new(CollabBridge::new(dir_b.path()).unwrap());
    let host_c = Arc::new(CollabBridge::new(dir_c.path()).unwrap());
    host_a.set_owner_online(true);
    host_b.set_owner_online(true);
    host_c.set_owner_online(true);

    let room = host_a
        .create_room(CreateRoomInput {
            name: "Offline Rekey Handover E2E".into(),
            description: String::new(),
            project_slug: None,
            relay_urls: vec![relay_url.clone()],
            git_collab: None,
            owner_display_name: "Alice".into(),
        })
        .await
        .unwrap();
    let room_id = room.room_id.clone();

    let inv_b = host_a.create_invite(&room_id, 3600, true, None).unwrap();
    let inv_c = host_a.create_invite(&room_id, 3600, true, None).unwrap();
    host_b.join_room(&inv_b.invite_uri, "Bob").await.unwrap();
    host_c.join_room(&inv_c.invite_uri, "Charlie").await.unwrap();

    wait_until(Duration::from_secs(6), || {
        let a_ok = host_a
            .get_room(&room_id, None, 20)
            .map(|r| r.detail.members.len() == 3)
            .unwrap_or(false);
        let b_ok = host_b
            .get_room(&room_id, None, 20)
            .map(|r| r.detail.summary.status == RoomLifecycleStatus::Active)
            .unwrap_or(false);
        let c_ok = host_c
            .get_room(&room_id, None, 20)
            .map(|r| r.detail.summary.status == RoomLifecycleStatus::Active)
            .unwrap_or(false);
        a_ok && b_ok && c_ok
    })
    .await;

    // 1. Owner A goes OFFLINE while Bob & Charlie stay subscribed to Relay on `old_tag`!
    host_a.disconnect_room(&room_id).await;
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(!host_a.connection_snapshot(&room_id).connected);

    // 2. While OFFLINE, Owner A removes Bob -> rotates local DB to Epoch 2 & `new_tag`,
    //    leaving an unconfirmed rotation in `local_rotations` while Relay STILL holds `old_tag`!
    let bob_id = host_b.device_id();
    let summary_after = host_a.remove_member(&room_id, &bob_id).await.unwrap();
    assert_eq!(summary_after.current_epoch, 2);
    assert!(
        !host_a
            .manager()
            .list_unconfirmed_rotations(&room_id)
            .unwrap()
            .is_empty(),
        "offline Rekey must persist unconfirmed rotation"
    );

    // 3. Owner A reconnects to Relay -> MUST send signed `RotateRoomAuthTag` BEFORE `Subscribe`,
    //    avoid `RoomAuthFailed` deadlock, confirm rotation, and deliver Epoch 2 key to Charlie!
    host_a
        .connect_room(&room_id, Some(relay_url.clone()))
        .await
        .unwrap();

    wait_until(Duration::from_secs(8), || {
        let a_conn = host_a.connection_snapshot(&room_id).connected;
        let rots_confirmed = host_a
            .manager()
            .list_unconfirmed_rotations(&room_id)
            .map(|v| v.is_empty())
            .unwrap_or(false);
        let c_epoch2 = host_c
            .get_room(&room_id, None, 20)
            .map(|r| r.detail.summary.current_epoch == 2)
            .unwrap_or(false);
        a_conn && rots_confirmed && c_epoch2
    })
    .await;

    // 4. Owner A sends a confidential Epoch 2 message -> Charlie receives it, Bob NEVER sees it!
    host_a
        .send_message(
            &room_id,
            PostMessageInput {
                thread_id: Some("post-offline-rekey".into()),
                body_markdown: "SECRET_AFTER_OFFLINE_REKEY".into(),
                mentions: vec![],
                reply_to_event_id: None,
                sender_role: SenderRole::Human,
                sender_agent_id: None,
                sender_display_name: Some("Alice".into()),
            },
        )
        .await
        .unwrap();

    wait_until(Duration::from_secs(8), || {
        host_c
            .get_room(&room_id, Some("post-offline-rekey"), 20)
            .map(|r| {
                r.detail.timeline.iter().any(|item| {
                    item.payload
                        .as_chat_message()
                        .is_some_and(|m| m.body_markdown.contains("SECRET_AFTER_OFFLINE_REKEY"))
                })
            })
            .unwrap_or(false)
    })
    .await;

    tokio::time::sleep(Duration::from_millis(200)).await;
    let bob_view = host_b.get_room(&room_id, None, 50).unwrap();
    assert_eq!(bob_view.detail.summary.current_epoch, 1);
    assert!(
        !bob_view.detail.timeline.iter().any(|item| {
            item.payload
                .as_chat_message()
                .is_some_and(|m| m.body_markdown.contains("SECRET_AFTER_OFFLINE_REKEY"))
        }),
        "evicted Bob MUST NOT receive Epoch 2 message after offline Rekey handover"
    );

    host_a.shutdown().await;
    host_b.shutdown().await;
    host_c.shutdown().await;
}
