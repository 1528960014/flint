#![cfg(feature = "runtime")]

use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::post;
use axum::{Json, Router};
use flint_collab_protocol::{
    now_unix_secs, AgentStatus, MentionTarget, MountedAgentInfo, RoomAccessTier, SenderRole,
    DOT_ROLE_BUILDER, DOT_ROLE_GENERAL, DOT_ROLE_REVIEWER, ENGINE_TYPE_DOT_WEBHOOK,
};
use flint_collab_room::runtime::{
    CollabAgentInvocation, CollabAgentInvoker, CollabEventSink, CollabRuntime,
};
use flint_collab_room::{
    verify_standard_webhook_signature, verify_webhook_signature, CreateRoomInput,
    DispatchingCollabInvoker, DotBridgeControlInput, DotPromptTemplateQuery, PostMessageInput,
    SubscriptionLiveness, UpsertDotEndpointInput, COLLAB_DOT_BRIDGE_UPDATED_EVENT,
    COLLAB_DOT_PROGRESS_EVENT, DOT_EVENT_MENTIONED,
};
use serde_json::{json, Value};
use tokio::net::TcpListener;

async fn wait_until<F: FnMut() -> bool>(timeout: Duration, mut pred: F) {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if pred() {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for dot bridge condition"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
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

#[derive(Clone)]
struct MockDotCallbackState {
    signing_secret: String,
    echo_wrong_challenge: bool,
    received_events: Arc<Mutex<Vec<Value>>>,
}

async fn start_mock_callback(
    signing_secret: String,
    echo_wrong_challenge: bool,
) -> (String, Arc<Mutex<Vec<Value>>>) {
    let received = Arc::new(Mutex::new(Vec::new()));
    let state = MockDotCallbackState {
        signing_secret,
        echo_wrong_challenge,
        received_events: Arc::clone(&received),
    };
    let app = Router::new()
        .route("/webhook", post(handle_mock_webhook))
        .with_state(state);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}/webhook"), received)
}

async fn handle_mock_webhook(
    State(state): State<MockDotCallbackState>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> (StatusCode, Json<Value>) {
    let ts: i64 = headers
        .get("x-flint-timestamp")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let sig = headers
        .get("x-flint-signature")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(
        verify_webhook_signature(&state.signing_secret, ts, &body, sig),
        "incoming webhook MUST carry a valid HMAC-SHA256 X-Flint-Signature"
    );

    let payload: Value = serde_json::from_slice(&body).unwrap();
    if payload.get("type").and_then(|v| v.as_str()) == Some("challenge") {
        let ch = payload
            .get("challenge")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let reply_ch = if state.echo_wrong_challenge {
            "WRONG_CHALLENGE_TOKEN".to_string()
        } else {
            ch.to_string()
        };
        return (StatusCode::OK, Json(json!({ "challenge": reply_ch })));
    }

    state.received_events.lock().unwrap().push(payload);
    (StatusCode::ACCEPTED, Json(json!({ "accepted": true })))
}

fn loopback_http_client() -> reqwest::Client {
    flint_host_paths::ensure_ring_crypto_provider();
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap()
}

async fn mcp_call(
    client: &reqwest::Client,
    mcp_url: &str,
    bearer_token: &str,
    method: &str,
    params: Value,
) -> (reqwest::StatusCode, Value) {
    let resp = client
        .post(mcp_url)
        .header("Authorization", format!("Bearer {bearer_token}"))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": method,
            "params": params
        }))
        .send()
        .await
        .unwrap();
    let status = resp.status();
    let val: Value = resp.json().await.unwrap();
    (status, val)
}

#[tokio::test]
async fn dot_endpoints_crud_role_switch_and_prompt_templates() {
    let tmp = tempfile::tempdir().unwrap();
    let rt = Arc::new(CollabRuntime::open(tmp.path(), "test").unwrap());
    let bridge = rt.dot_bridge();

    // Configure public base URL and create dual Dot endpoints.
    let status = bridge
        .control(DotBridgeControlInput {
            action: "configure".into(),
            port: Some(18799),
            auto_start: Some(false),
            public_base_url: Some("https://dot.example.com/".into()),
        })
        .await
        .unwrap();
    assert!(!status.running);
    assert_eq!(status.configured_port, 18799);
    assert_eq!(status.public_base_url.as_deref(), Some("https://dot.example.com"));

    let ep1 = bridge
        .upsert_endpoint(UpsertDotEndpointInput {
            endpoint_slug: "dot1".into(),
            display_name: "Dot-1".into(),
            role_preset: Some(DOT_ROLE_BUILDER.into()),
            workspace_hint: Some("flint-builder-wt".into()),
            branch_hint: Some("collab/dot-1".into()),
            max_hops: Some(6),
            enabled: Some(true),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(ep1.endpoint.role_preset, DOT_ROLE_BUILDER);
    assert!(ep1.endpoint.bearer_token.starts_with("flint_dot_"));
    assert!(ep1.endpoint.signing_secret.starts_with("whsec_"));
    assert_eq!(ep1.public_mcp_url.as_deref(), Some("https://dot.example.com/dot/dot1/mcp"));

    let ep2 = bridge
        .upsert_endpoint(UpsertDotEndpointInput {
            endpoint_slug: "dot2".into(),
            display_name: "Dot-2".into(),
            role_preset: Some(DOT_ROLE_REVIEWER.into()),
            workspace_hint: Some("flint-reviewer-wt".into()),
            branch_hint: Some("collab/dot-2".into()),
            max_hops: Some(4),
            enabled: Some(true),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(ep2.endpoint.role_preset, DOT_ROLE_REVIEWER);
    assert_eq!(bridge.list_endpoints().await.unwrap().len(), 2);

    // Switch Dot-1 role builder -> reviewer -> general preserving tokens.
    let switched_rev = bridge
        .upsert_endpoint(UpsertDotEndpointInput {
            endpoint_slug: "dot1".into(),
            display_name: "Dot-1".into(),
            role_preset: Some(DOT_ROLE_REVIEWER.into()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(switched_rev.endpoint.role_preset, DOT_ROLE_REVIEWER);
    assert_eq!(switched_rev.endpoint.bearer_token, ep1.endpoint.bearer_token);
    assert_eq!(switched_rev.endpoint.signing_secret, ep1.endpoint.signing_secret);

    let switched_gen = bridge
        .upsert_endpoint(UpsertDotEndpointInput {
            endpoint_slug: "dot1".into(),
            display_name: "Dot-1".into(),
            role_preset: Some(DOT_ROLE_GENERAL.into()),
            rotate_tokens: Some(true),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(switched_gen.endpoint.role_preset, DOT_ROLE_GENERAL);
    assert_ne!(switched_gen.endpoint.bearer_token, ep1.endpoint.bearer_token);

    // Prompt templates cover builder / reviewer / general and interpolate hints.
    let all_tpls = bridge.prompt_templates(&DotPromptTemplateQuery::default());
    assert_eq!(all_tpls.len(), 3);
    let builder_only = bridge.prompt_templates(&DotPromptTemplateQuery {
        role_preset: Some("builder".into()),
        endpoint_slug: Some("dot1".into()),
        display_name: Some("Dot-1".into()),
        workspace_hint: Some("my-wt".into()),
        branch_hint: Some("collab/b1".into()),
    });
    assert_eq!(builder_only.len(), 1);
    assert!(builder_only[0].instructions_markdown.contains("collab_read_thread"));
    assert!(builder_only[0].instructions_markdown.contains("collab_post_reply"));
    assert!(builder_only[0].instructions_markdown.contains("my-wt"));

    // Delete endpoint.
    let del = bridge.delete_endpoint("dot2").unwrap();
    assert!(del.deleted);
    assert_eq!(bridge.list_endpoints().await.unwrap().len(), 1);

    rt.shutdown().await;
}

#[tokio::test]
async fn dot_mcp_auth_challenge_verification_and_refresh_before_expiry() {
    let tmp = tempfile::tempdir().unwrap();
    let rt = Arc::new(CollabRuntime::open(tmp.path(), "test").unwrap());
    let bridge = rt.dot_bridge();

    let ep = bridge
        .upsert_endpoint(UpsertDotEndpointInput {
            endpoint_slug: "dot1".into(),
            display_name: "Dot-1".into(),
            role_preset: Some(DOT_ROLE_BUILDER.into()),
            enabled: Some(true),
            ..Default::default()
        })
        .await
        .unwrap();
    let status = bridge.start(Some(0)).await.unwrap();
    assert!(status.running);
    let mcp_url = format!("{}/dot/dot1/mcp", status.local_base_url);
    let client = loopback_http_client();

    // 1. Missing or wrong Bearer token -> 401 Unauthorized.
    let unauth = client
        .post(&mcp_url)
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"events/list","params":{}}))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), reqwest::StatusCode::UNAUTHORIZED);

    let (bad_st, _) = mcp_call(&client, &mcp_url, "wrong-token", "events/list", json!({})).await;
    assert_eq!(bad_st, reqwest::StatusCode::UNAUTHORIZED);

    // 2. Valid token -> events/list exposes collab_room.mentioned.
    let (ok_st, ev_list) = mcp_call(
        &client,
        &mcp_url,
        &ep.endpoint.bearer_token,
        "events/list",
        json!({}),
    )
    .await;
    assert_eq!(ok_st, reqwest::StatusCode::OK);
    assert_eq!(
        ev_list["result"]["events"][0]["eventType"],
        DOT_EVENT_MENTIONED
    );

    // 3. Challenge mismatch callback -> subscribe REJECTED (-32001) and NOT active.
    let (bad_cb_url, _) = start_mock_callback(ep.endpoint.signing_secret.clone(), true).await;
    let (_, bad_sub) = mcp_call(
        &client,
        &mcp_url,
        &ep.endpoint.bearer_token,
        "events/subscribe",
        json!({
            "eventType": DOT_EVENT_MENTIONED,
            "callbackUrl": bad_cb_url,
            "refreshBefore": now_unix_secs() + 3600
        }),
    )
    .await;
    assert_eq!(bad_sub["error"]["code"], -32001);

    // 4. Valid challenge callback with future refreshBefore -> active subscription persisted!
    let (good_cb_url, received) =
        start_mock_callback(ep.endpoint.signing_secret.clone(), false).await;
    let (_, good_sub) = mcp_call(
        &client,
        &mcp_url,
        &ep.endpoint.bearer_token,
        "events/subscribe",
        json!({
            "eventType": DOT_EVENT_MENTIONED,
            "callbackUrl": good_cb_url,
            "refreshBefore": now_unix_secs() + 3600
        }),
    )
    .await;
    assert_eq!(good_sub["result"]["verified"], true);
    assert_eq!(good_sub["result"]["status"], "active");

    let listed = bridge.list_endpoints().await.unwrap();
    let sub_view = listed[0].subscription.as_ref().unwrap();
    assert_eq!(sub_view.liveness, SubscriptionLiveness::Active);

    // 5. Subscribe with expired refreshBefore -> liveness is Expired and dispatch refuses Webhook!
    let past_ts = now_unix_secs() - 60;
    let (_, exp_sub) = mcp_call(
        &client,
        &mcp_url,
        &ep.endpoint.bearer_token,
        "events/subscribe",
        json!({
            "eventType": DOT_EVENT_MENTIONED,
            "callbackUrl": good_cb_url,
            "refreshBefore": past_ts
        }),
    )
    .await;
    assert_eq!(exp_sub["result"]["status"], "expired");

    let listed_exp = bridge.list_endpoints().await.unwrap();
    assert_eq!(
        listed_exp[0].subscription.as_ref().unwrap().liveness,
        SubscriptionLiveness::Expired
    );
    let st_exp = bridge.status().await.unwrap();
    assert_eq!(st_exp.expired_subscriptions_count, 1);

    // Attempting to dispatch while expired MUST fail and send 0 Webhooks.
    let room = rt
        .create_room(CreateRoomInput {
            name: "Expiry Room".into(),
            description: String::new(),
            project_slug: None,
            relay_urls: vec![],
            git_collab: None,
            owner_display_name: "Alice".into(),
        })
        .await
        .unwrap();
    let dot1_id = format!("{}:dot1", &rt.device_id()[..8]);
    let dispatcher = DispatchingCollabInvoker::new(
        Arc::new(NoopLocalInvoker),
        Arc::clone(&bridge),
    );
    let dispatch_err = dispatcher
        .invoke(CollabAgentInvocation {
            room_id: room.room_id.clone(),
            event_id: "evt_expired_1".into(),
            thread_key: "main".into(),
            local_session_id: "collab_s1".into(),
            reused_session: false,
            room_agent_id: dot1_id,
            assistant_id: "dot1".into(),
            engine_type: ENGINE_TYPE_DOT_WEBHOOK.into(),
            role_preset: Some(DOT_ROLE_BUILDER.into()),
            endpoint_slug: Some("dot1".into()),
            acp_client_id: None,
            online_agent_capabilities: Vec::new(),
            self_owned_trusted: false,
            playbook: None,
            handoff: None,
            sender_device_id: rt.device_id(),
            sender_display_name: "Alice".into(),
            sender_role: SenderRole::Human,
            effective_tier: RoomAccessTier::ReadOnly,
            allowed_tools: vec![],
            allow_project_memory_read: false,
            room_memory_dir: rt.manager().room_memory_dir_checked(&room.room_id).unwrap(),
            workspace_root: std::path::PathBuf::new(),
            wrapped_peer_message: "hello".into(),
            raw_peer_message: "hello".into(),
        })
        .await;
    assert!(dispatch_err.is_err());
    assert!(received.lock().unwrap().is_empty());

    // 6. Unsubscribe clears subscription.
    let (_, unsub) = mcp_call(
        &client,
        &mcp_url,
        &ep.endpoint.bearer_token,
        "events/unsubscribe",
        json!({ "eventType": DOT_EVENT_MENTIONED }),
    )
    .await;
    assert_eq!(unsub["result"]["unsubscribed"], true);
    assert!(bridge.list_endpoints().await.unwrap()[0].subscription.is_none());

    rt.shutdown().await;
}

struct NoopLocalInvoker;
#[async_trait::async_trait]
impl CollabAgentInvoker for NoopLocalInvoker {
    async fn invoke(&self, _invocation: CollabAgentInvocation) -> Result<Option<String>, String> {
        Ok(Some("local-kernel-reply".to_string()))
    }
}

#[tokio::test]
async fn dual_dot_webhook_relay_ping_pong_circuit_breaker_human_reset_idempotency_and_zero_secret_leak()
{
    let tmp = tempfile::tempdir().unwrap();
    let rt = Arc::new(CollabRuntime::open(tmp.path(), "test").unwrap());
    rt.touch_owner_activity();
    let sink = Arc::new(RecordingSink {
        events: Mutex::new(Vec::new()),
    });
    rt.set_event_sink(sink.clone());

    let bridge = rt.dot_bridge();
    let status = bridge.start(Some(0)).await.unwrap();
    let client = loopback_http_client();

    // 1. Configure Dot-1 (Builder) and Dot-2 (Reviewer) with max_hops = 2 for fast circuit-breaker proof.
    let ep1 = bridge
        .upsert_endpoint(UpsertDotEndpointInput {
            endpoint_slug: "dot1".into(),
            display_name: "Dot-1".into(),
            role_preset: Some(DOT_ROLE_BUILDER.into()),
            workspace_hint: Some("wt-builder".into()),
            branch_hint: Some("collab/dot1".into()),
            max_hops: Some(2),
            enabled: Some(true),
            ..Default::default()
        })
        .await
        .unwrap();
    let ep2 = bridge
        .upsert_endpoint(UpsertDotEndpointInput {
            endpoint_slug: "dot2".into(),
            display_name: "Dot-2".into(),
            role_preset: Some(DOT_ROLE_REVIEWER.into()),
            workspace_hint: Some("wt-reviewer".into()),
            branch_hint: Some("collab/dot2".into()),
            max_hops: Some(2),
            enabled: Some(true),
            ..Default::default()
        })
        .await
        .unwrap();

    let (cb1_url, cb1_events) =
        start_mock_callback(ep1.endpoint.signing_secret.clone(), false).await;
    let (cb2_url, cb2_events) =
        start_mock_callback(ep2.endpoint.signing_secret.clone(), false).await;

    let mcp1 = format!("{}/dot/dot1/mcp", status.local_base_url);
    let mcp2 = format!("{}/dot/dot2/mcp", status.local_base_url);

    // Subscribe both Dots via real challenge handshake.
    for (mcp, tok, cb) in [
        (&mcp1, &ep1.endpoint.bearer_token, &cb1_url),
        (&mcp2, &ep2.endpoint.bearer_token, &cb2_url),
    ] {
        let (_, res) = mcp_call(
            &client,
            mcp,
            tok,
            "events/subscribe",
            json!({
                "eventType": DOT_EVENT_MENTIONED,
                "callbackUrl": cb,
                "refreshBefore": now_unix_secs() + 7200
            }),
        )
        .await;
        assert_eq!(res["result"]["verified"], true);
    }

    // 2. Create room and mount BOTH Dot-1 and Dot-2 as first-class `dot_webhook` agents.
    let room = rt
        .create_room(CreateRoomInput {
            name: "Dual Dot Engineering Room".into(),
            description: "Builder + Reviewer loop".into(),
            project_slug: Some("flint".into()),
            relay_urls: vec![],
            git_collab: None,
            owner_display_name: "Alice".into(),
        })
        .await
        .unwrap();
    let room_id = room.room_id.clone();
    let short: String = rt.device_id().chars().take(8).collect();
    let dot1_agent_id = format!("{short}:dot1");
    let dot2_agent_id = format!("{short}:dot2");

    rt.mount_agent(
        &room_id,
        MountedAgentInfo {
            room_agent_id: dot1_agent_id.clone(),
            principal_id: rt.device_id(),
            assistant_id: "dot1".into(),
            display_name: "Dot-1".into(),
            engine_type: ENGINE_TYPE_DOT_WEBHOOK.into(),
            role_tags: vec!["builder".into()],
            access_tier: RoomAccessTier::ReadOnly,
            offline_access_tier: RoomAccessTier::Observe,
            status: AgentStatus::Idle,
            priority: 100,
            allow_project_memory_read: false,
            role_preset: Some(DOT_ROLE_BUILDER.into()),
            endpoint_slug: Some("dot1".into()),
            acp_client_id: None,
            capabilities: Vec::new(),
            self_owned_trusted: false,
        },
    )
    .await
    .unwrap();

    rt.mount_agent(
        &room_id,
        MountedAgentInfo {
            room_agent_id: dot2_agent_id.clone(),
            principal_id: rt.device_id(),
            assistant_id: "dot2".into(),
            display_name: "Dot-2".into(),
            engine_type: ENGINE_TYPE_DOT_WEBHOOK.into(),
            role_tags: vec!["reviewer".into()],
            access_tier: RoomAccessTier::ReadOnly,
            offline_access_tier: RoomAccessTier::Observe,
            status: AgentStatus::Idle,
            priority: 100,
            allow_project_memory_read: false,
            role_preset: Some(DOT_ROLE_REVIEWER.into()),
            endpoint_slug: Some("dot2".into()),
            acp_client_id: None,
            capabilities: Vec::new(),
            self_owned_trusted: false,
        },
    )
    .await
    .unwrap();

    // 3. Human mentions @Dot-1 -> triggers signed Webhook to Dot-1!
    let human_msg = rt
        .send_message(
            &room_id,
            PostMessageInput {
                thread_id: Some("sprint-1".into()),
                body_markdown: "@Dot-1 请实现 Webhook 桥接并交接 @Dot-2 终审".into(),
                mentions: vec![MentionTarget {
                    room_agent_id: dot1_agent_id.clone(),
                    principal_id: Some(rt.device_id()),
                    display_name: Some("Dot-1".into()),
                }],
                reply_to_event_id: None,
                sender_role: SenderRole::Human,
                sender_agent_id: None,
                sender_display_name: Some("Alice".into()),
            },
        )
        .await
        .unwrap();

    wait_until(Duration::from_secs(5), || {
        cb1_events.lock().unwrap().len() == 1
    })
    .await;
    let task1_id = cb1_events.lock().unwrap()[0]["data"]["taskId"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(cb1_events.lock().unwrap()[0]["data"]["rolePreset"], "builder");
    assert_eq!(cb1_events.lock().unwrap()[0]["data"]["hopCount"], 0);

    // 4. Dot-1 reads thread via MCP -> fenced with `<untrusted_peer_message_...>` and zero secrets!
    let (_, read1) = mcp_call(
        &client,
        &mcp1,
        &ep1.endpoint.bearer_token,
        "tools/call",
        json!({
            "name": "collab_read_thread",
            "arguments": { "task_id": task1_id, "limit": 20 }
        }),
    )
    .await;
    assert_eq!(read1["result"]["isError"], false);
    let read1_sc = &read1["result"]["structuredContent"];
    assert_eq!(read1_sc["rolePreset"], "builder");
    assert_eq!(read1_sc["workspaceHint"], "wt-builder");
    let fenced_body = read1_sc["messages"][0]["fencedBody"].as_str().unwrap();
    assert!(fenced_body.contains("<untrusted_peer_message_"));
    let read1_dump = read1.to_string();
    assert!(!read1_dump.contains(&ep1.endpoint.bearer_token));
    assert!(!read1_dump.contains(&ep1.endpoint.signing_secret));
    assert!(!read1_dump.contains(&cb1_url));

    // Cross-endpoint isolation: Dot-2 MUST NOT read Dot-1's task!
    let (_, cross_read) = mcp_call(
        &client,
        &mcp2,
        &ep2.endpoint.bearer_token,
        "tools/call",
        json!({
            "name": "collab_read_thread",
            "arguments": { "task_id": task1_id }
        }),
    )
    .await;
    assert_eq!(cross_read["result"]["isError"], true);

    // 5. Dot-1 reports progress -> emits `collab://dot-progress`.
    let (_, prog) = mcp_call(
        &client,
        &mcp1,
        &ep1.endpoint.bearer_token,
        "tools/call",
        json!({
            "name": "collab_report_progress",
            "arguments": {
                "task_id": task1_id,
                "status": "testing",
                "summary": "Verifier running tests"
            }
        }),
    )
    .await;
    assert_eq!(prog["result"]["isError"], false);
    assert!(sink
        .events
        .lock()
        .unwrap()
        .iter()
        .any(|(evt, p)| evt == COLLAB_DOT_PROGRESS_EVENT && p["status"] == "testing"));

    // 6. Hop 1: Dot-1 replies and @mentions Dot-2 -> automatically wakes Dot-2 Webhook!
    let (_, reply1) = mcp_call(
        &client,
        &mcp1,
        &ep1.endpoint.bearer_token,
        "tools/call",
        json!({
            "name": "collab_post_reply",
            "arguments": {
                "task_id": task1_id,
                "body_markdown": "实现完成，请 @Dot-2 终审。",
                "mention_targets": ["dot2"]
            }
        }),
    )
    .await;
    assert_eq!(reply1["result"]["isError"], false);
    assert_eq!(reply1["result"]["structuredContent"]["circuitTripped"], false);
    assert_eq!(reply1["result"]["structuredContent"]["hopCount"], 1);

    wait_until(Duration::from_secs(5), || {
        cb2_events.lock().unwrap().len() == 1
    })
    .await;
    let task2_id = cb2_events.lock().unwrap()[0]["data"]["taskId"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(cb2_events.lock().unwrap()[0]["data"]["rolePreset"], "reviewer");
    assert_eq!(cb2_events.lock().unwrap()[0]["data"]["hopCount"], 1);

    // 7. Hop 2: Dot-2 replies and @mentions Dot-1 -> wakes Dot-1 Webhook #2!
    let (_, reply2) = mcp_call(
        &client,
        &mcp2,
        &ep2.endpoint.bearer_token,
        "tools/call",
        json!({
            "name": "collab_post_reply",
            "arguments": {
                "task_id": task2_id,
                "body_markdown": "CHANGES_REQUESTED：请 @Dot-1 补一条测试。",
                "mention_targets": ["@Dot-1"]
            }
        }),
    )
    .await;
    assert_eq!(reply2["result"]["structuredContent"]["circuitTripped"], false);
    assert_eq!(reply2["result"]["structuredContent"]["hopCount"], 2);

    wait_until(Duration::from_secs(5), || {
        cb1_events.lock().unwrap().len() == 2
    })
    .await;
    let task3_id = cb1_events.lock().unwrap()[1]["data"]["taskId"]
        .as_str()
        .unwrap()
        .to_string();

    // 8. Hop 3 attempted (exceeds max_hops = 2) -> CIRCUIT BREAKER TRIPS!
    // Dot-2 MUST NOT receive a 2nd Webhook, and room MUST receive human-intervention notice!
    let (_, reply3) = mcp_call(
        &client,
        &mcp1,
        &ep1.endpoint.bearer_token,
        "tools/call",
        json!({
            "name": "collab_post_reply",
            "arguments": {
                "task_id": task3_id,
                "body_markdown": "已补测，请 @Dot-2 再看一次。",
                "mention_targets": ["dot2"]
            }
        }),
    )
    .await;
    assert_eq!(reply3["result"]["structuredContent"]["circuitTripped"], true);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(
        cb2_events.lock().unwrap().len(),
        1,
        "circuit-breaker MUST block Dot-2 Webhook when max_hops is exceeded"
    );

    let room_after_trip = rt.get_room(&room_id, Some("sprint-1"), 50).unwrap();
    assert!(
        room_after_trip.detail.timeline.iter().any(|item| {
            item.payload
                .as_chat_message()
                .is_some_and(|c| c.body_markdown.contains("已触达连续交接上限"))
        }),
        "room timeline must contain human-intervention circuit-breaker notice"
    );

    // 9. Human speaks in thread -> hop counter AUTOMATICALLY resets and @Dot-2 works again!
    rt.send_message(
        &room_id,
        PostMessageInput {
            thread_id: Some("sprint-1".into()),
            body_markdown: "人类确认继续，@Dot-2 请终审收口。".into(),
            mentions: vec![MentionTarget {
                room_agent_id: dot2_agent_id.clone(),
                principal_id: Some(rt.device_id()),
                display_name: Some("Dot-2".into()),
            }],
            reply_to_event_id: None,
            sender_role: SenderRole::Human,
            sender_agent_id: None,
            sender_display_name: Some("Alice".into()),
        },
    )
    .await
    .unwrap();

    wait_until(Duration::from_secs(5), || {
        cb2_events.lock().unwrap().len() == 2
    })
    .await;
    let task4_id = cb2_events.lock().unwrap()[1]["data"]["taskId"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(cb2_events.lock().unwrap()[1]["data"]["hopCount"], 0);

    // 10. Dot-2 calls `collab_yield_human` -> posts question notice without triggering Dot-1.
    let (_, yield_res) = mcp_call(
        &client,
        &mcp2,
        &ep2.endpoint.bearer_token,
        "tools/call",
        json!({
            "name": "collab_yield_human",
            "arguments": {
                "task_id": task4_id,
                "reason": "发现生产配置边界需要拍板",
                "questions": ["默认端口是否保持 18793？"]
            }
        }),
    )
    .await;
    assert_eq!(yield_res["result"]["isError"], false);
    assert_eq!(yield_res["result"]["structuredContent"]["status"], "yielded");
    assert_eq!(cb1_events.lock().unwrap().len(), 2);

    // 11. Event ID idempotency: re-dispatching the exact same human `event_id` for dot1 is a no-op!
    let dispatcher = DispatchingCollabInvoker::new(
        Arc::new(NoopLocalInvoker),
        Arc::clone(&bridge),
    );
    let dup_res = dispatcher
        .invoke(CollabAgentInvocation {
            room_id: room_id.clone(),
            event_id: human_msg.event_id.clone(),
            thread_key: "sprint-1".into(),
            local_session_id: "collab_dup".into(),
            reused_session: false,
            room_agent_id: dot1_agent_id.clone(),
            assistant_id: "dot1".into(),
            engine_type: ENGINE_TYPE_DOT_WEBHOOK.into(),
            role_preset: Some(DOT_ROLE_BUILDER.into()),
            endpoint_slug: Some("dot1".into()),
            acp_client_id: None,
            online_agent_capabilities: Vec::new(),
            self_owned_trusted: false,
            playbook: None,
            handoff: None,
            sender_device_id: rt.device_id(),
            sender_display_name: "Alice".into(),
            sender_role: SenderRole::Human,
            effective_tier: RoomAccessTier::ReadOnly,
            allowed_tools: vec![],
            allow_project_memory_read: false,
            room_memory_dir: rt.manager().room_memory_dir_checked(&room_id).unwrap(),
            workspace_root: std::path::PathBuf::new(),
            wrapped_peer_message: "dup".into(),
            raw_peer_message: "dup".into(),
        })
        .await
        .unwrap();
    assert!(dup_res.is_none());
    assert_eq!(
        cb1_events.lock().unwrap().len(),
        2,
        "duplicate event_id MUST NOT re-fire Dot-1 Webhook"
    );

    // 12. ZERO SECRET LEAK AUDIT across every raw E2EE envelope & decrypted payload in room journal!
    let db_path = rt.manager().journal_path_checked(&room_id).unwrap();
    let conn = rusqlite::Connection::open(db_path).unwrap();
    let mut stmt = conn
        .prepare("SELECT raw_envelope_json, decrypted_payload_json FROM events")
        .unwrap();
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .unwrap();
    let forbidden_secrets = [
        cb1_url.as_str(),
        cb2_url.as_str(),
        ep1.endpoint.bearer_token.as_str(),
        ep2.endpoint.bearer_token.as_str(),
        ep1.endpoint.signing_secret.as_str(),
        ep2.endpoint.signing_secret.as_str(),
    ];
    let mut checked_rows = 0usize;
    for row in rows {
        let (raw_env, dec_payload) = row.unwrap();
        checked_rows += 1;
        for secret in forbidden_secrets {
            assert!(
                !raw_env.contains(secret),
                "raw E2EE envelope leaked secret!"
            );
            assert!(
                !dec_payload.contains(secret),
                "decrypted E2EE room payload leaked secret!"
            );
        }
    }
    assert!(checked_rows >= 8, "expected at least 8 persisted room events");

    rt.shutdown().await;
}

#[derive(Clone)]
struct Mcp2MockCallbackState {
    expected_secret: String,
    received_events: Arc<Mutex<Vec<(String, Value)>>>,
}

async fn handle_mcp2_webhook(
    State(state): State<Mcp2MockCallbackState>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> (StatusCode, Json<Value>) {
    let wh_id = headers
        .get("webhook-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let wh_ts: i64 = headers
        .get("webhook-timestamp")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let wh_sig = headers
        .get("webhook-signature")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let sub_id = headers
        .get("x-mcp-subscription-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    assert!(
        verify_standard_webhook_signature(&state.expected_secret, wh_id, wh_ts, &body, wh_sig),
        "incoming MCP 2.0 webhook MUST carry a valid Standard Webhooks signature"
    );
    assert!(!sub_id.is_empty(), "X-MCP-Subscription-Id MUST be present");

    let payload: Value = serde_json::from_slice(&body).unwrap();
    if payload.get("type").and_then(|v| v.as_str()) == Some("verification") {
        let ch = payload
            .get("challenge")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        return (StatusCode::OK, Json(json!({ "challenge": ch })));
    }

    state.received_events.lock().unwrap().push((sub_id, payload));
    (StatusCode::ACCEPTED, Json(json!({ "ok": true })))
}

#[tokio::test]
async fn dot_mcp2_2026_07_28_discover_subscribe_standard_webhooks_and_unsubscribe() {
    let tmp = tempfile::tempdir().unwrap();
    let rt = Arc::new(CollabRuntime::open(tmp.path(), "test").unwrap());
    let bridge = rt.dot_bridge();
    let st = bridge.start(Some(0)).await.unwrap();
    assert!(st.running);

    let ep = bridge
        .upsert_endpoint(UpsertDotEndpointInput {
            endpoint_slug: "dot1".into(),
            display_name: "Dot-1".into(),
            role_preset: Some(DOT_ROLE_BUILDER.into()),
            enabled: Some(true),
            ..Default::default()
        })
        .await
        .unwrap();
    let mcp_url = ep.local_mcp_url.clone();
    let tok = ep.endpoint.bearer_token.clone();
    let client = loopback_http_client();

    // 1. server/discover (MCP 2.0 stateless discovery)
    let (disc_st, disc) = mcp_call(&client, &mcp_url, &tok, "server/discover", json!({})).await;
    assert_eq!(disc_st, reqwest::StatusCode::OK);
    assert_eq!(disc["result"]["resultType"], "complete");
    let versions = disc["result"]["supportedVersions"].as_array().unwrap();
    assert!(versions.iter().any(|v| v.as_str() == Some("2026-07-28")));
    assert!(disc["result"]["capabilities"]["events"].is_object());

    // 2. initialize protocolVersion negotiation
    let (_, init_v2) = mcp_call(
        &client,
        &mcp_url,
        &tok,
        "initialize",
        json!({ "protocolVersion": "2026-07-28" }),
    )
    .await;
    assert_eq!(init_v2["result"]["protocolVersion"], "2026-07-28");

    let (_, init_v1) = mcp_call(
        &client,
        &mcp_url,
        &tok,
        "initialize",
        json!({ "protocolVersion": "2025-03-26" }),
    )
    .await;
    assert_eq!(init_v1["result"]["protocolVersion"], "2025-03-26");

    // 3. events/list includes MCP 2.0 delivery=["webhook"] and inputSchema
    let (_, ev_list) = mcp_call(&client, &mcp_url, &tok, "events/list", json!({})).await;
    let ev0 = &ev_list["result"]["events"][0];
    assert_eq!(ev0["name"], DOT_EVENT_MENTIONED);
    assert_eq!(ev0["delivery"], json!(["webhook"]));
    assert_eq!(ev0["inputSchema"]["type"], "object");

    // 4. Create room + mount Dot-1 + start MCP 2.0 callback verifying Standard Webhooks with whsec_
    let room = rt
        .create_room(CreateRoomInput {
            name: "MCP2 Room".into(),
            description: String::new(),
            project_slug: None,
            relay_urls: vec![],
            git_collab: None,
            owner_display_name: "Alice".into(),
        })
        .await
        .unwrap();
    let short: String = rt.device_id().chars().take(8).collect();
    let dot_agent_id = format!("{short}:dot1");
    rt.mount_agent(
        &room.room_id,
        MountedAgentInfo {
            room_agent_id: dot_agent_id.clone(),
            principal_id: rt.device_id(),
            assistant_id: "dot1".into(),
            display_name: "Dot-1".into(),
            engine_type: ENGINE_TYPE_DOT_WEBHOOK.into(),
            role_tags: vec!["builder".into()],
            access_tier: RoomAccessTier::ReadOnly,
            offline_access_tier: RoomAccessTier::Observe,
            status: AgentStatus::Idle,
            priority: 100,
            allow_project_memory_read: false,
            role_preset: Some(DOT_ROLE_BUILDER.into()),
            endpoint_slug: Some("dot1".into()),
            acp_client_id: None,
            capabilities: Vec::new(),
            self_owned_trusted: false,
        },
    )
    .await
    .unwrap();

    // Standard Webhooks base64 key (32 bytes)
    let whsec = "whsec_MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=".to_string();
    let received = Arc::new(Mutex::new(Vec::new()));
    let app = Router::new()
        .route("/cb", post(handle_mcp2_webhook))
        .with_state(Mcp2MockCallbackState {
            expected_secret: whsec.clone(),
            received_events: Arc::clone(&received),
        });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cb_url = format!("http://{}/cb", listener.local_addr().unwrap());
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    // 5. events/subscribe with the exact OpenAI MCP 2.0 payload:
    //    delivery.url (no callbackUrl anywhere) + name + arguments.
    let (_, sub_res) = mcp_call(
        &client,
        &mcp_url,
        &tok,
        "events/subscribe",
        json!({
            "name": DOT_EVENT_MENTIONED,
            "arguments": { "roomId": room.room_id },
            "delivery": {
                "mode": "webhook",
                "url": cb_url,
                "secret": whsec
            },
            "ttlMs": 3_600_000
        }),
    )
    .await;
    // SEP-3415 strict schema: exactly {id, refreshBefore, cursor, truncated}.
    let result_obj = sub_res["result"].as_object().expect("subscribe result object");
    let keys: std::collections::BTreeSet<&str> = result_obj.keys().map(String::as_str).collect();
    let expected_keys: std::collections::BTreeSet<&str> = ["id", "refreshBefore", "cursor", "truncated"]
        .into_iter()
        .collect();
    assert_eq!(
        keys, expected_keys,
        "MCP 2.0 subscribe result MUST contain exactly {{id, refreshBefore, cursor, truncated}}"
    );
    let sub_id = sub_res["result"]["id"].as_str().unwrap().to_string();
    assert!(!sub_id.is_empty());
    assert_eq!(sub_res["result"]["cursor"], Value::Null);
    assert_eq!(sub_res["result"]["truncated"], false);
    let refresh_iso = sub_res["result"]["refreshBefore"].as_str().unwrap();
    assert!(
        refresh_iso.ends_with('Z'),
        "MCP 2.0 refreshBefore MUST use UTC 'Z' suffix: got {refresh_iso}"
    );
    assert!(
        chrono::DateTime::parse_from_rfc3339(refresh_iso).is_ok(),
        "MCP 2.0 refreshBefore MUST be RFC3339 ISO-8601: got {refresh_iso}"
    );

    // 6. Trigger @Dot-1 mention -> receives Standard Webhooks signed MCP 2.0 event body
    let invoker = Arc::new(DispatchingCollabInvoker::new(
        Arc::new(NoopLocalInvoker),
        Arc::clone(&bridge),
    ));
    rt.set_invoker(invoker);
    rt.touch_owner_activity();

    let _msg = rt
        .send_message(
            &room.room_id,
            PostMessageInput {
                thread_id: None,
                body_markdown: "@Dot-1 MCP2 test".into(),
                mentions: vec![MentionTarget {
                    room_agent_id: dot_agent_id.clone(),
                    principal_id: Some(rt.device_id()),
                    display_name: Some("Dot-1".into()),
                }],
                reply_to_event_id: None,
                sender_role: SenderRole::Human,
                sender_agent_id: None,
                sender_display_name: Some("Alice".into()),
            },
        )
        .await
        .unwrap();

    wait_until(Duration::from_secs(5), || !received.lock().unwrap().is_empty()).await;
    let (recv_sub_id, recv_payload) = received.lock().unwrap()[0].clone();
    assert_eq!(recv_sub_id, sub_id);
    assert_eq!(recv_payload["name"], DOT_EVENT_MENTIONED);
    assert!(recv_payload["eventId"].as_str().is_some());
    assert!(recv_payload["cursor"].is_null());
    assert_eq!(recv_payload["data"]["roomId"], room.room_id);

    // 7a. events/unsubscribe with a MISMATCHED delivery.url MUST NOT remove the
    //     active subscription and MUST NOT emit a false unsubscribed event;
    //     subsequent @Dot-1 mentions MUST still deliver to the active callback.
    let sink = Arc::new(RecordingSink {
        events: Mutex::new(Vec::new()),
    });
    rt.set_event_sink(Arc::clone(&sink) as Arc<dyn CollabEventSink>);

    let (_, mismatch_url_unsub) = mcp_call(
        &client,
        &mcp_url,
        &tok,
        "events/unsubscribe",
        json!({
            "name": DOT_EVENT_MENTIONED,
            "arguments": {},
            "delivery": {
                "mode": "webhook",
                "url": "http://127.0.0.1:9/other-stale-callback"
            }
        }),
    )
    .await;
    assert!(
        mismatch_url_unsub["result"]
            .as_object()
            .expect("mismatch url unsubscribe result object")
            .is_empty(),
        "MCP 2.0 unsubscribe result MUST be strictly {{}}"
    );
    let eps_after_mismatch = bridge.list_endpoints().await.unwrap();
    assert!(
        eps_after_mismatch[0].subscription.is_some(),
        "mismatched delivery.url MUST NOT delete active subscription"
    );
    assert!(
        !sink.events.lock().unwrap().iter().any(|(ev, payload)| {
            ev == COLLAB_DOT_BRIDGE_UPDATED_EVENT
                && payload.get("unsubscribed").and_then(|v| v.as_bool()) == Some(true)
        }),
        "mismatched delivery.url MUST NOT emit unsubscribed: true event"
    );

    // 7b. events/unsubscribe with a stale/wrong id MUST NOT fall back to deleting
    //     the active subscription (and MUST NOT emit unsubscribed: true).
    let (_, wrong_id_unsub) = mcp_call(
        &client,
        &mcp_url,
        &tok,
        "events/unsubscribe",
        json!({
            "eventType": DOT_EVENT_MENTIONED,
            "subscriptionId": "sub_stale_nonexistent_id"
        }),
    )
    .await;
    assert_eq!(wrong_id_unsub["result"]["unsubscribed"], false);
    assert!(
        bridge.list_endpoints().await.unwrap()[0].subscription.is_some(),
        "wrong/stale subscriptionId MUST NOT fall back to deleting active subscription"
    );
    assert!(
        !sink.events.lock().unwrap().iter().any(|(ev, payload)| {
            ev == COLLAB_DOT_BRIDGE_UPDATED_EVENT
                && payload.get("unsubscribed").and_then(|v| v.as_bool()) == Some(true)
        }),
        "wrong/stale subscriptionId MUST NOT emit unsubscribed: true event"
    );

    // Confirm the active subscription still receives webhook deliveries after
    // both rejected unsubscribe attempts.
    let _msg_still_active = rt
        .send_message(
            &room.room_id,
            PostMessageInput {
                thread_id: None,
                body_markdown: "@Dot-1 still active after mismatched unsub".into(),
                mentions: vec![MentionTarget {
                    room_agent_id: dot_agent_id.clone(),
                    principal_id: Some(rt.device_id()),
                    display_name: Some("Dot-1".into()),
                }],
                reply_to_event_id: None,
                sender_role: SenderRole::Human,
                sender_agent_id: None,
                sender_display_name: Some("Alice".into()),
            },
        )
        .await
        .unwrap();
    wait_until(Duration::from_secs(5), || received.lock().unwrap().len() >= 2).await;
    assert_eq!(received.lock().unwrap().len(), 2);

    // 7c. events/unsubscribe with the exact OpenAI MCP 2.0 payload:
    //     no id, just name + matching delivery.url. Must clean the endpoint
    //     subscription, emit unsubscribed: true, return strict empty {},
    //     and stop subsequent webhook deliveries.
    let (_, unsub_res) = mcp_call(
        &client,
        &mcp_url,
        &tok,
        "events/unsubscribe",
        json!({
            "name": DOT_EVENT_MENTIONED,
            "arguments": {},
            "delivery": {
                "mode": "webhook",
                "url": cb_url
            }
        }),
    )
    .await;
    let unsub_obj = unsub_res["result"].as_object().expect("unsubscribe result object");
    assert!(
        unsub_obj.is_empty(),
        "MCP 2.0 unsubscribe result MUST be exactly {{}}: got {unsub_obj:?}"
    );
    let eps = bridge.list_endpoints().await.unwrap();
    assert!(eps[0].subscription.is_none());
    assert!(
        sink.events.lock().unwrap().iter().any(|(ev, payload)| {
            ev == COLLAB_DOT_BRIDGE_UPDATED_EVENT
                && payload.get("unsubscribed").and_then(|v| v.as_bool()) == Some(true)
        }),
        "matching unsubscribe MUST emit COLLAB_DOT_BRIDGE_UPDATED_EVENT with unsubscribed: true"
    );

    // 7d. Trigger @Dot-1 again after unsubscribe -> old callback MUST receive
    //     0 additional webhooks.
    let count_before_post_unsub = received.lock().unwrap().len();
    let _msg_after_unsub = rt
        .send_message(
            &room.room_id,
            PostMessageInput {
                thread_id: None,
                body_markdown: "@Dot-1 after unsubscribe should not deliver".into(),
                mentions: vec![MentionTarget {
                    room_agent_id: dot_agent_id.clone(),
                    principal_id: Some(rt.device_id()),
                    display_name: Some("Dot-1".into()),
                }],
                reply_to_event_id: None,
                sender_role: SenderRole::Human,
                sender_agent_id: None,
                sender_display_name: Some("Alice".into()),
            },
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(350)).await;
    assert_eq!(
        received.lock().unwrap().len(),
        count_before_post_unsub,
        "no webhook MUST be delivered after events/unsubscribe"
    );

    // 8. Re-subscribe with empty delivery.url ("") + valid delivery.callbackUrl
    //    AND out-of-range refreshBefore -> empty string MUST fall back cleanly
    //    to delivery.callbackUrl, and out-of-range refreshBefore MUST NOT produce
    //    refreshBefore: null in MCP 2.0 response.
    let (_, fallback_sub) = mcp_call(
        &client,
        &mcp_url,
        &tok,
        "events/subscribe",
        json!({
            "name": DOT_EVENT_MENTIONED,
            "delivery": {
                "mode": "webhook",
                "url": "",
                "callbackUrl": cb_url,
                "secret": whsec
            },
            "refreshBefore": i64::MAX
        }),
    )
    .await;
    let fb_obj = fallback_sub["result"]
        .as_object()
        .expect("fallback subscribe result object");
    let fb_keys: std::collections::BTreeSet<&str> = fb_obj.keys().map(String::as_str).collect();
    assert_eq!(
        fb_keys, expected_keys,
        "fallback MCP 2.0 subscribe MUST still return strict 4-key schema"
    );
    let fb_refresh = fallback_sub["result"]["refreshBefore"]
        .as_str()
        .expect("out-of-range refreshBefore MUST fall back to valid RFC3339 string, not null");
    assert!(chrono::DateTime::parse_from_rfc3339(fb_refresh).is_ok());

    // 9. Missing URL error message mentions both delivery.url and callbackUrl,
    //    and delivery: null is NOT misclassified as MCP 2.0.
    let (_, missing_url_res) = mcp_call(
        &client,
        &mcp_url,
        &tok,
        "events/subscribe",
        json!({
            "eventType": DOT_EVENT_MENTIONED,
            "delivery": Value::Null
        }),
    )
    .await;
    assert_eq!(missing_url_res["error"]["code"], -32602);
    let err_msg = missing_url_res["error"]["message"].as_str().unwrap_or("");
    assert!(
        err_msg.contains("delivery.url") && err_msg.contains("callbackUrl"),
        "missing URL error should mention both delivery.url and callbackUrl: got {err_msg}"
    );

    // Legacy unsubscribe with delivery: null MUST return legacy shape (not {}).
    let (_, legacy_null_delivery_unsub) = mcp_call(
        &client,
        &mcp_url,
        &tok,
        "events/unsubscribe",
        json!({
            "eventType": DOT_EVENT_MENTIONED,
            "delivery": Value::Null
        }),
    )
    .await;
    assert_eq!(legacy_null_delivery_unsub["result"]["unsubscribed"], true);
    assert_eq!(
        legacy_null_delivery_unsub["result"]["eventType"],
        DOT_EVENT_MENTIONED
    );

    // 10. Dual-endpoint isolation: subscribing Dot-1 and Dot-2 independently,
    //     then unsubscribing Dot-1 by delivery.url MUST leave Dot-2 active and
    //     still receiving webhooks.
    let ep2 = bridge
        .upsert_endpoint(UpsertDotEndpointInput {
            endpoint_slug: "dot2".into(),
            display_name: "Dot-2".into(),
            role_preset: Some(DOT_ROLE_REVIEWER.into()),
            enabled: Some(true),
            ..Default::default()
        })
        .await
        .unwrap();
    let dot2_agent_id = format!("{short}:dot2");
    rt.mount_agent(
        &room.room_id,
        MountedAgentInfo {
            room_agent_id: dot2_agent_id.clone(),
            principal_id: rt.device_id(),
            assistant_id: "dot2".into(),
            display_name: "Dot-2".into(),
            engine_type: ENGINE_TYPE_DOT_WEBHOOK.into(),
            role_tags: vec!["reviewer".into()],
            access_tier: RoomAccessTier::ReadOnly,
            offline_access_tier: RoomAccessTier::Observe,
            status: AgentStatus::Idle,
            priority: 100,
            allow_project_memory_read: false,
            role_preset: Some(DOT_ROLE_REVIEWER.into()),
            endpoint_slug: Some("dot2".into()),
            acp_client_id: None,
            capabilities: Vec::new(),
            self_owned_trusted: false,
        },
    )
    .await
    .unwrap();

    let received2 = Arc::new(Mutex::new(Vec::new()));
    let app2 = Router::new()
        .route("/cb2", post(handle_mcp2_webhook))
        .with_state(Mcp2MockCallbackState {
            expected_secret: whsec.clone(),
            received_events: Arc::clone(&received2),
        });
    let listener2 = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cb2_url = format!("http://{}/cb2", listener2.local_addr().unwrap());
    tokio::spawn(async move {
        let _ = axum::serve(listener2, app2).await;
    });

    let (_, sub1_iso) = mcp_call(
        &client,
        &mcp_url,
        &tok,
        "events/subscribe",
        json!({
            "name": DOT_EVENT_MENTIONED,
            "delivery": { "mode": "webhook", "url": cb_url, "secret": whsec },
            "ttlMs": 3_600_000
        }),
    )
    .await;
    assert!(sub1_iso["result"]["id"].as_str().is_some());

    let (_, sub2_iso) = mcp_call(
        &client,
        &ep2.local_mcp_url,
        &ep2.endpoint.bearer_token,
        "events/subscribe",
        json!({
            "name": DOT_EVENT_MENTIONED,
            "delivery": { "mode": "webhook", "url": cb2_url, "secret": whsec },
            "ttlMs": 3_600_000
        }),
    )
    .await;
    let sub2_id = sub2_iso["result"]["id"].as_str().unwrap().to_string();

    // Unsubscribe Dot-1 -> Dot-2 MUST stay subscribed and receive @Dot-2 mention.
    let (_, unsub1_iso) = mcp_call(
        &client,
        &mcp_url,
        &tok,
        "events/unsubscribe",
        json!({
            "name": DOT_EVENT_MENTIONED,
            "delivery": { "mode": "webhook", "url": cb_url }
        }),
    )
    .await;
    assert!(unsub1_iso["result"].as_object().unwrap().is_empty());

    let eps_iso = bridge.list_endpoints().await.unwrap();
    let ep1_view = eps_iso
        .iter()
        .find(|e| e.endpoint.endpoint_slug == "dot1")
        .unwrap();
    let ep2_view = eps_iso
        .iter()
        .find(|e| e.endpoint.endpoint_slug == "dot2")
        .unwrap();
    assert!(ep1_view.subscription.is_none());
    assert!(ep2_view.subscription.is_some());

    let _msg_dot2 = rt
        .send_message(
            &room.room_id,
            PostMessageInput {
                thread_id: None,
                body_markdown: "@Dot-2 isolation check".into(),
                mentions: vec![MentionTarget {
                    room_agent_id: dot2_agent_id,
                    principal_id: Some(rt.device_id()),
                    display_name: Some("Dot-2".into()),
                }],
                reply_to_event_id: None,
                sender_role: SenderRole::Human,
                sender_agent_id: None,
                sender_display_name: Some("Alice".into()),
            },
        )
        .await
        .unwrap();
    wait_until(Duration::from_secs(5), || !received2.lock().unwrap().is_empty()).await;
    assert_eq!(received2.lock().unwrap()[0].0, sub2_id);

    rt.shutdown().await;
}
