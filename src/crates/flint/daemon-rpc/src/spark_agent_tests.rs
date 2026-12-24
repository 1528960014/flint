//! Exercise the daemon RPC and kernel against a controllable OpenAI-compatible
//! endpoint. The provider never sees real credentials and never leaves loopback.
use super::super::tests::setup_router;
use super::*;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};

fn completion(delta: Value, finish: &str) -> String {
    let frame = |d: Value, reason: Value| {
        json!({
            "id":"spark-test", "object":"chat.completion.chunk", "model":"spark-fixture",
            "choices":[{"index":0, "delta":d, "finish_reason":reason}]
        })
    };
    format!(
        "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
        frame(delta, Value::Null),
        frame(json!({}), json!(finish))
    )
}

async fn workflow() {
    let (dir, store, router, bus) = setup_router("spark-agent-rpc");
    let call =
        |cmd: &'static str, args: Value| router.dispatch(cmd, json!({"request":args}), bus.clone());
    let create = |name: &str| {
        call(
            "flint_spark_create",
            json!({"name":name,
        "source":{"html":"<main>fixture</main>", "css":"", "ui_js":"", "worker_js":""},
        "permissions":{"agent":{"enabled":true}}}),
        )
    };
    let app = create("Agent fixture").await.result.unwrap()["id"].clone();
    let other = create("Other app").await.result.unwrap()["id"].clone();
    let bind = |app: &Value| {
        call(
            "flint_spark_agent_ensure_session",
            json!({"appId":app,"appDataWorkspace":"topic"}),
        )
    };
    let session = bind(&app).await.result.unwrap()["sessionId"].clone();
    let other_session = bind(&app).await.result.unwrap()["sessionId"].clone();
    let rebound = call(
        "flint_spark_agent_ensure_session",
        json!({"appId":app,"sessionId":session,"appDataWorkspace":"topic"}),
    )
    .await;
    assert_eq!(rebound.result.unwrap()["created"], false);
    assert!(call(
        "flint_spark_agent_ensure_session",
        json!({"appId":other,"sessionId":session,"appDataWorkspace":"topic"})
    )
    .await
    .error
    .is_some());
    let mut request = json!({"appId":app,"sessionId":session,"prompt":"Read the supplied note","runId":"read-one",
        "contextFiles":[{"name":"note.txt","content":"Only this turn sees apricot."}]});
    assert!(call("flint_spark_agent_run", request.clone())
        .await
        .error
        .unwrap()
        .message
        .contains("No configured"));

    let (tx, mut requests) = mpsc::unbounded_channel::<(Value, oneshot::Sender<String>)>();
    let server = axum::Router::new().route(
        "/v1/chat/completions",
        axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
            let tx = tx.clone();
            async move {
                let (send, reply) = oneshot::channel();
                tx.send((body, send)).unwrap();
                (
                    [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                    reply.await.unwrap_or_default(),
                )
            }
        }),
    );
    let socket = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!("http://{}/v1", socket.local_addr().unwrap());
    let http = tokio::spawn(async move { axum::serve(socket, server).await.unwrap() });
    store
        .config_store
        .set_path(
            "ai.models",
            json!([{"id":"fixture","provider":"openai",
        "model_name":"spark-fixture","base_url":url,"api_key":"test-key","enabled":true}]),
            &bus,
        )
        .await
        .unwrap();
    let mut events = bus.subscribe();
    let receipt = call("flint_spark_agent_run", request.clone()).await;
    assert_eq!(
        receipt.result.unwrap(),
        json!({"sessionId":session,"turnId":"read-one","actionRunId":"read-one","status":"started"})
    );
    let (body, reply) = requests.recv().await.unwrap();
    let mut names: Vec<_> = body["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["function"]["name"].as_str().unwrap())
        .collect();
    names.sort();
    assert_eq!(names, ["Grep", "Read"]);
    assert!(!body.to_string().contains("apricot"));
    reply
        .send(completion(
            json!({"tool_calls":[{"index":0,"id":"read-call","type":"function",
        "function":{"name":"Read","arguments":"{\"path\":\"note.txt\"}"}}]}),
            "tool_calls",
        ))
        .unwrap();
    let (body, reply) = requests.recv().await.unwrap();
    assert!(
        body["messages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["role"] == "tool" && m["content"].to_string().contains("apricot")),
        "{body}"
    );
    reply
        .send(completion(
            json!({"content":"Answer from the fixture."}),
            "stop",
        ))
        .unwrap();
    // At terminal publication, readback must already be complete, not polling.
    loop {
        let e = events.recv().await.unwrap();
        if e.event == "agentic://dialog-turn-completed" && e.payload["sessionId"] == session {
            assert_eq!(e.payload["turnId"], "read-one");
            break;
        }
    }
    let key = |a: &Value, s: &Value, t: &str| json!({"appId":a,"sessionId":s,"turnId":t});
    let read = call(
        "flint_spark_agent_turn_text",
        key(&app, &session, "read-one"),
    )
    .await;
    assert_eq!(
        read.result.unwrap(),
        json!({"text":"Answer from the fixture.","status":"completed"})
    );
    for (a, s) in [(&other, &session), (&app, &other_session)] {
        assert!(call("flint_spark_agent_turn_text", key(a, s, "read-one"))
            .await
            .error
            .is_some());
        assert!(call("flint_spark_agent_cancel", key(a, s, "read-one"))
            .await
            .error
            .is_some());
    }

    // No tools from a previous turn are inherited. Stale-cancel only acts on
    // this app, including a turn already blocked in the provider.
    request.as_object_mut().unwrap().remove("contextFiles");
    request["runId"] = json!("active");
    request["sessionId"] = other_session.clone();
    assert!(call("flint_spark_agent_run", request.clone())
        .await
        .error
        .is_none());
    let (body, blocked) = requests.recv().await.unwrap();
    assert!(body
        .get("tools")
        .is_none_or(|t| t.as_array().is_some_and(Vec::is_empty)));
    assert!(!body.to_string().contains("apricot"));
    assert_eq!(
        call(
            "flint_spark_agent_cancel_stale_runs",
            json!({"appId":other})
        )
        .await
        .result
        .unwrap()["cancelledRuns"],
        0
    );
    assert_eq!(
        call("flint_spark_agent_cancel_stale_runs", json!({"appId":app}))
            .await
            .result
            .unwrap()["cancelledRuns"],
        1
    );
    loop {
        let e = events.recv().await.unwrap();
        if e.event == "agentic://dialog-turn-cancelled" && e.payload["turnId"] == "active" {
            break;
        }
    }
    drop(blocked);
    assert_eq!(
        call(
            "flint_spark_agent_turn_text",
            key(&app, &other_session, "active")
        )
        .await
        .result
        .unwrap()["status"],
        "cancelled"
    );
    // On this current-thread executor, no yield between run and cancel gives
    // the cancellation epoch a chance to win before the spawned turn starts.
    request["runId"] = json!("startup");
    assert!(call("flint_spark_agent_run", request).await.error.is_none());
    assert!(call(
        "flint_spark_agent_cancel",
        key(&app, &other_session, "startup")
    )
    .await
    .error
    .is_none());
    loop {
        let e = events.recv().await.unwrap();
        if e.event == "agentic://dialog-turn-cancelled" && e.payload["turnId"] == "startup" {
            break;
        }
    }
    assert_eq!(
        call(
            "flint_spark_agent_turn_text",
            key(&app, &other_session, "startup")
        )
        .await
        .result
        .unwrap()["status"],
        "cancelled"
    );
    assert_eq!(
        call("flint_spark_agent_cancel_stale_runs", json!({"appId":app}))
            .await
            .result
            .unwrap()["cancelledRuns"],
        0
    );
    http.abort();
    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn granted_turn_tools_provider_readback_and_cancellation() {
    tokio::time::timeout(Duration::from_secs(15), workflow())
        .await
        .expect("Spark RPC workflow stalled");
}

#[tokio::test]
async fn persists_and_reloads_spark_session_history_across_restart_with_ownership_checks() {
    use crate::remote_spark_voice::{register_remote_spark_voice_commands, RemoteSparkVoiceStore};

    let (dir, store, router, bus) = setup_router("spark-agent-history-restart");
    async fn call(
        router: &DaemonRouter,
        bus: &DaemonEventBus,
        cmd: &'static str,
        args: Value,
    ) -> crate::RpcResponseFrame {
        router
            .dispatch(cmd, json!({ "request": args }), bus.clone())
            .await
    }
    let create = |name: &str| {
        call(
            &router,
            &bus,
            "flint_spark_create",
            json!({
                "name": name,
                "source": { "html": "<main>fixture</main>", "css": "", "ui_js": "", "worker_js": "" },
                "permissions": { "agent": { "enabled": true } }
            }),
        )
    };
    let app = create("PPT Live Fixture").await.result.unwrap()["id"].clone();
    let other = create("Other Spark App").await.result.unwrap()["id"].clone();

    // 1. 不存在的会话目录返回 found: false, authoritativeEmpty: false
    let missing_id = format!("spark-{}", Uuid::new_v4());
    let missing = call(
        &router,
        &bus,
        "flint_spark_agent_load_session_history",
        json!({ "appId": app, "sessionId": missing_id }),
    )
    .await
    .result
    .unwrap();
    assert_eq!(
        missing,
        json!({ "found": false, "turns": [], "authoritativeEmpty": false })
    );

    // 2. 已创建但尚未执行轮次的会话返回 found: true, authoritativeEmpty: true
    let session = call(
        &router,
        &bus,
        "flint_spark_agent_ensure_session",
        json!({ "appId": app, "appDataWorkspace": "deck-restart" }),
    )
    .await
    .result
    .unwrap()["sessionId"]
        .clone();
    let empty_before = call(
        &router,
        &bus,
        "flint_spark_agent_load_session_history",
        json!({ "appId": app, "sessionId": session }),
    )
    .await
    .result
    .unwrap();
    assert_eq!(
        empty_before,
        json!({ "found": true, "turns": [], "authoritativeEmpty": true })
    );

    // 3. 启动真实本地 mock 模型服务并执行一轮完整持久化对话（含 Read 工具调用 + 最终答复）
    let (tx, mut requests) = mpsc::unbounded_channel::<(Value, oneshot::Sender<String>)>();
    let server = axum::Router::new().route(
        "/v1/chat/completions",
        axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
            let tx = tx.clone();
            async move {
                let (send, reply) = oneshot::channel();
                tx.send((body, send)).unwrap();
                (
                    [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                    reply.await.unwrap_or_default(),
                )
            }
        }),
    );
    let socket = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!("http://{}/v1", socket.local_addr().unwrap());
    let http = tokio::spawn(async move { axum::serve(socket, server).await.unwrap() });
    store
        .config_store
        .set_path(
            "ai.models",
            json!([{
                "id": "fixture",
                "provider": "openai",
                "model_name": "spark-fixture",
                "base_url": url,
                "api_key": "test-key",
                "enabled": true
            }]),
            &bus,
        )
        .await
        .unwrap();

    let mut events = bus.subscribe();
    let run_resp = call(
        &router,
        &bus,
        "flint_spark_agent_run",
        json!({
            "appId": app,
            "sessionId": session,
            "runId": "restart-turn-1",
            "prompt": "Summarize the outline",
            "contextFiles": [{ "name": "outline.txt", "content": "Q4 roadmap slide deck" }]
        }),
    )
    .await;
    assert!(run_resp.error.is_none(), "unexpected run error: {:?}", run_resp.error);

    let (_body1, reply1) = requests.recv().await.unwrap();
    reply1
        .send(completion(
            json!({
                "tool_calls": [{
                    "index": 0,
                    "id": "call_outline",
                    "type": "function",
                    "function": { "name": "Read", "arguments": "{\"path\":\"outline.txt\"}" }
                }]
            }),
            "tool_calls",
        ))
        .unwrap();
    let (_body2, reply2) = requests.recv().await.unwrap();
    reply2
        .send(completion(
            json!({ "content": "Recovered across restart." }),
            "stop",
        ))
        .unwrap();

    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let e = events.recv().await.unwrap();
            if e.event == "agentic://dialog-turn-completed" && e.payload["sessionId"] == session {
                assert_eq!(e.payload["turnId"], "restart-turn-1");
                break;
            }
        }
    })
    .await
    .expect("turn completion timed out");
    http.abort();

    // 4. 销毁原服务与路由，在同一磁盘目录重建服务实例模拟重启
    let config_store = store.config_store.clone();
    drop(router);
    drop(store);

    let restarted_store = Arc::new(
        RemoteSparkVoiceStore::new(dir.clone(), config_store).with_offline_slipwing_fixture(&dir),
    );
    let mut restarted_router = DaemonRouter::new();
    register_remote_spark_voice_commands(&mut restarted_router, Arc::clone(&restarted_store));
    let restarted_bus = DaemonEventBus::new(128);

    // 5. 重启后按原 app + sessionId 读回真实持久化历史
    let loaded = call(
        &restarted_router,
        &restarted_bus,
        "flint_spark_agent_load_session_history",
        json!({ "appId": app, "sessionId": session }),
    )
    .await;
    assert!(loaded.error.is_none(), "unexpected reload error: {:?}", loaded.error);
    let payload = loaded.result.unwrap();
    assert_eq!(payload["found"], true);
    assert_eq!(payload["authoritativeEmpty"], false);
    let turns = payload["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 1);
    assert_eq!(turns[0]["turnId"], "restart-turn-1");
    assert_eq!(turns[0]["sessionId"], session);
    assert!(turns[0]["userMessage"]["content"]
        .as_str()
        .unwrap()
        .contains("Summarize the outline"));
    let round = &turns[0]["modelRounds"][0];
    assert_eq!(round["toolItems"][0]["toolName"], "Read");
    assert!(round["toolItems"][0]["toolResult"]["result"]
        .as_str()
        .unwrap()
        .contains("Q4 roadmap slide deck"));
    assert_eq!(round["textItems"][0]["content"], "Recovered across restart.");

    // 6. 跨 app 越权读取必须被拒绝
    let cross_app = call(
        &restarted_router,
        &restarted_bus,
        "flint_spark_agent_load_session_history",
        json!({ "appId": other, "sessionId": session }),
    )
    .await;
    assert!(
        cross_app.error.is_some(),
        "cross-app Spark session history access must be rejected"
    );

    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn missing_session_jsonl_with_execution_evidence_returns_not_found_instead_of_authoritative_empty() {
    use crate::remote_spark_voice::{register_remote_spark_voice_commands, RemoteSparkVoiceStore};

    let (dir, store, router, bus) = setup_router("spark-agent-missing-jsonl");
    async fn call(
        router: &DaemonRouter,
        bus: &DaemonEventBus,
        cmd: &'static str,
        args: Value,
    ) -> crate::RpcResponseFrame {
        router
            .dispatch(cmd, json!({ "request": args }), bus.clone())
            .await
    }

    let app = call(
        &router,
        &bus,
        "flint_spark_create",
        json!({
            "name": "Missing Jsonl Fixture",
            "source": { "html": "<main>fixture</main>", "css": "", "ui_js": "", "worker_js": "" },
            "permissions": { "agent": { "enabled": true } }
        }),
    )
    .await
    .result
    .unwrap()["id"]
        .clone();
    let app_id = app.as_str().unwrap().to_owned();

    let session = call(
        &router,
        &bus,
        "flint_spark_agent_ensure_session",
        json!({ "appId": app, "appDataWorkspace": "deck-evidence" }),
    )
    .await
    .result
    .unwrap()["sessionId"]
        .clone();
    let session_id = session.as_str().unwrap().to_owned();

    let (tx, mut requests) = mpsc::unbounded_channel::<(Value, oneshot::Sender<String>)>();
    let server = axum::Router::new().route(
        "/v1/chat/completions",
        axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
            let tx = tx.clone();
            async move {
                let (send, reply) = oneshot::channel();
                tx.send((body, send)).unwrap();
                (
                    [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                    reply.await.unwrap_or_default(),
                )
            }
        }),
    );
    let socket = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!("http://{}/v1", socket.local_addr().unwrap());
    let http = tokio::spawn(async move { axum::serve(socket, server).await.unwrap() });
    store
        .config_store
        .set_path(
            "ai.models",
            json!([{
                "id": "fixture",
                "provider": "openai",
                "model_name": "spark-fixture",
                "base_url": url,
                "api_key": "test-key",
                "enabled": true
            }]),
            &bus,
        )
        .await
        .unwrap();

    let mut events = bus.subscribe();
    let run_resp = call(
        &router,
        &bus,
        "flint_spark_agent_run",
        json!({
            "appId": app,
            "sessionId": session,
            "runId": "evidence-turn-1",
            "prompt": "{\"action\":\"plan_slides\",\"deck\":\"Q4\",\"slides\":12}",
            "displayText": "帮我生成 Q4 汇报大纲"
        }),
    )
    .await;
    assert!(run_resp.error.is_none(), "unexpected run error: {:?}", run_resp.error);

    let (_body, reply) = requests.recv().await.unwrap();
    reply
        .send(completion(json!({ "content": "已生成 Q4 大纲。" }), "stop"))
        .unwrap();
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let e = events.recv().await.unwrap();
            if e.event == "agentic://dialog-turn-completed" && e.payload["sessionId"] == session {
                break;
            }
        }
    })
    .await
    .expect("turn completion timed out");
    http.abort();

    // P2-R3-02：重建服务验证 displayText 优先于内部 Prompt JSON 恢复
    let config_store = store.config_store.clone();
    drop(router);
    drop(store);

    let restarted_store = Arc::new(
        RemoteSparkVoiceStore::new(dir.clone(), config_store.clone())
            .with_offline_slipwing_fixture(&dir),
    );
    let mut restarted_router = DaemonRouter::new();
    register_remote_spark_voice_commands(&mut restarted_router, Arc::clone(&restarted_store));
    let restarted_bus = DaemonEventBus::new(128);

    let loaded_display = call(
        &restarted_router,
        &restarted_bus,
        "flint_spark_agent_load_session_history",
        json!({ "appId": app, "sessionId": session }),
    )
    .await
    .result
    .unwrap();
    assert_eq!(loaded_display["found"], true);
    assert_eq!(loaded_display["authoritativeEmpty"], false);
    assert_eq!(
        loaded_display["turns"][0]["userMessage"]["content"],
        "帮我生成 Q4 汇报大纲"
    );
    assert_eq!(loaded_display["turns"][0]["status"], "completed");
    assert_eq!(loaded_display["turns"][0]["hasFinalResponse"], true);

    // P1-R3-01：删掉 session.jsonl（保留 .state/turn-receipts/ 执行痕迹）并再次重建服务，绝不可返回 authoritativeEmpty: true
    let jsonl_path = dir
        .join("spark-agent-sessions")
        .join(&app_id)
        .join(&session_id)
        .join("session.jsonl");
    assert!(jsonl_path.is_file(), "expected session.jsonl to exist before removal");
    std::fs::remove_file(&jsonl_path).unwrap();

    drop(restarted_router);
    drop(restarted_store);
    let second_store = Arc::new(
        RemoteSparkVoiceStore::new(dir.clone(), config_store).with_offline_slipwing_fixture(&dir),
    );
    let mut second_router = DaemonRouter::new();
    register_remote_spark_voice_commands(&mut second_router, Arc::clone(&second_store));
    let second_bus = DaemonEventBus::new(128);

    let missing_after_exec = call(
        &second_router,
        &second_bus,
        "flint_spark_agent_load_session_history",
        json!({ "appId": app, "sessionId": session }),
    )
    .await
    .result
    .unwrap();
    assert_eq!(
        missing_after_exec,
        json!({ "found": false, "turns": [], "authoritativeEmpty": false })
    );

    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn projects_gemini_native_wire_history_without_truncating_user_prompt() {
    use crate::remote_spark_voice::{register_remote_spark_voice_commands, RemoteSparkVoiceStore};
    use flint_kernel::{DisplayHint, ProviderKind};

    let (dir, store, router, bus) = setup_router("spark-agent-gemini-history");
    async fn call(
        router: &DaemonRouter,
        bus: &DaemonEventBus,
        cmd: &'static str,
        args: Value,
    ) -> crate::RpcResponseFrame {
        router
            .dispatch(cmd, json!({ "request": args }), bus.clone())
            .await
    }

    let app = call(
        &router,
        &bus,
        "flint_spark_create",
        json!({
            "name": "Gemini Spark Fixture",
            "source": { "html": "<main>fixture</main>", "css": "", "ui_js": "", "worker_js": "" },
            "permissions": { "agent": { "enabled": true } }
        }),
    )
    .await
    .result
    .unwrap()["id"]
        .clone();
    let app_id = app.as_str().unwrap().to_owned();

    let session = call(
        &router,
        &bus,
        "flint_spark_agent_ensure_session",
        json!({ "appId": app, "appDataWorkspace": "deck-gemini" }),
    )
    .await
    .result
    .unwrap()["sessionId"]
        .clone();
    let session_id = session.as_str().unwrap().to_owned();

    let session_dir = dir
        .join("spark-agent-sessions")
        .join(&app_id)
        .join(&session_id);
    let long_user_prompt = format!(
        "请基于以下超长需求生成完整演示文稿架构：{}",
        "包含产品路线图、财务预测与季度复盘指标；".repeat(10)
    );
    assert!(long_user_prompt.chars().count() > 160);

    // 真实写盘 Gemini Native 格式的 session.jsonl（带截断的 DisplayHint，验证不会被截成 120 字符）
    let mut tree =
        SessionTree::open_or_create(session_dir.join("session.jsonl"), "spark", "spark-agent")
            .unwrap();
    tree.append_wire_item(
        Some("gemini-turn-1".into()),
        ProviderKind::GeminiNative,
        json!({
            "role": "user",
            "parts": [{ "text": long_user_prompt }]
        }),
        Some(DisplayHint {
            role: Some("user".into()),
            preview: Some("截断预览...".into()),
            tool_name: None,
        }),
    )
    .unwrap();
    tree.append_wire_item(
        Some("gemini-turn-1".into()),
        ProviderKind::GeminiNative,
        json!({
            "role": "model",
            "parts": [
                { "thought": true, "text": "先读取上下文大纲再组织页数" },
                {
                    "functionCall": {
                        "id": "gcall_read_1",
                        "name": "Read",
                        "args": { "path": "deck.md" }
                    }
                }
            ]
        }),
        None,
    )
    .unwrap();
    tree.append_wire_item(
        Some("gemini-turn-1".into()),
        ProviderKind::GeminiNative,
        json!({
            "role": "user",
            "parts": [{
                "functionResponse": {
                    "id": "gcall_read_1",
                    "name": "Read",
                    "response": { "output": "Slide 1: Revenue +42%" }
                }
            }]
        }),
        None,
    )
    .unwrap();
    tree.append_wire_item(
        Some("gemini-turn-1".into()),
        ProviderKind::GeminiNative,
        json!({
            "role": "model",
            "parts": [{ "text": "已完成 Gemini 原生格式历史投影。" }]
        }),
        None,
    )
    .unwrap();

    // 写入对应 Kernel TurnReceipt
    let receipts_dir = session_dir.join(".state").join("turn-receipts");
    std::fs::create_dir_all(&receipts_dir).unwrap();
    std::fs::write(
        receipts_dir.join("gemini-turn-1.json"),
        serde_json::to_vec(&json!({
            "session_id": session_id,
            "turn_id": "gemini-turn-1",
            "status": "completed",
            "has_final_response": true,
            "ended_at_ms": 1_700_000_010_000u64,
            "error": null
        }))
        .unwrap(),
    )
    .unwrap();

    // 重建服务实例模拟重启并读取
    let config_store = store.config_store.clone();
    drop(router);
    drop(store);
    let restarted_store = Arc::new(
        RemoteSparkVoiceStore::new(dir.clone(), config_store).with_offline_slipwing_fixture(&dir),
    );
    let mut restarted_router = DaemonRouter::new();
    register_remote_spark_voice_commands(&mut restarted_router, Arc::clone(&restarted_store));
    let restarted_bus = DaemonEventBus::new(128);

    let loaded = call(
        &restarted_router,
        &restarted_bus,
        "flint_spark_agent_load_session_history",
        json!({ "appId": app, "sessionId": session }),
    )
    .await
    .result
    .unwrap();
    assert_eq!(loaded["found"], true);
    assert_eq!(loaded["authoritativeEmpty"], false);
    let turns = loaded["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 1);
    assert_eq!(turns[0]["turnId"], "gemini-turn-1");
    assert_eq!(turns[0]["userMessage"]["content"], long_user_prompt);
    assert_eq!(turns[0]["status"], "completed");
    assert_eq!(turns[0]["hasFinalResponse"], true);

    let round = &turns[0]["modelRounds"][0];
    assert_eq!(
        round["thinkingItems"][0]["content"],
        "先读取上下文大纲再组织页数"
    );
    assert_eq!(round["toolItems"][0]["toolName"], "Read");
    assert_eq!(round["toolItems"][0]["toolCall"]["input"]["path"], "deck.md");
    assert_eq!(
        round["toolItems"][0]["toolResult"]["result"],
        "Slide 1: Revenue +42%"
    );
    assert_eq!(round["toolItems"][0]["toolResult"]["success"], true);
    assert_eq!(
        round["textItems"][0]["content"],
        "已完成 Gemini 原生格式历史投影。"
    );

    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn projects_real_turn_receipt_status_and_has_final_response_for_error_cancelled_tool_only_and_inprogress() {
    use crate::remote_spark_voice::{register_remote_spark_voice_commands, RemoteSparkVoiceStore};
    use flint_kernel::ProviderKind;

    let (dir, store, router, bus) = setup_router("spark-agent-receipt-statuses");
    async fn call(
        router: &DaemonRouter,
        bus: &DaemonEventBus,
        cmd: &'static str,
        args: Value,
    ) -> crate::RpcResponseFrame {
        router
            .dispatch(cmd, json!({ "request": args }), bus.clone())
            .await
    }

    let app = call(
        &router,
        &bus,
        "flint_spark_create",
        json!({
            "name": "Receipt Status Fixture",
            "source": { "html": "<main>fixture</main>", "css": "", "ui_js": "", "worker_js": "" },
            "permissions": { "agent": { "enabled": true } }
        }),
    )
    .await
    .result
    .unwrap()["id"]
        .clone();
    let app_id = app.as_str().unwrap().to_owned();

    let session = call(
        &router,
        &bus,
        "flint_spark_agent_ensure_session",
        json!({ "appId": app, "appDataWorkspace": "deck-receipts" }),
    )
    .await
    .result
    .unwrap()["sessionId"]
        .clone();
    let session_id = session.as_str().unwrap().to_owned();

    let session_dir = dir
        .join("spark-agent-sessions")
        .join(&app_id)
        .join(&session_id);
    let mut tree =
        SessionTree::open_or_create(session_dir.join("session.jsonl"), "spark", "spark-agent")
            .unwrap();

    // Turn 1: 失败终态（error receipt）
    tree.append_wire_item(
        Some("turn-err".into()),
        ProviderKind::OpenAiChat,
        json!({ "role": "user", "content": "Trigger failure" }),
        None,
    )
    .unwrap();
    // Turn 2: 取消终态（cancelled receipt）
    tree.append_wire_item(
        Some("turn-cancel".into()),
        ProviderKind::OpenAiChat,
        json!({ "role": "user", "content": "Cancel mid-flight" }),
        None,
    )
    .unwrap();
    // Turn 3: 仅工具调用无最终文本回复（completed receipt, has_final_response: false）
    tree.append_wire_item(
        Some("turn-tool-only".into()),
        ProviderKind::OpenAiChat,
        json!({ "role": "user", "content": "Run Read only" }),
        None,
    )
    .unwrap();
    tree.append_wire_item(
        Some("turn-tool-only".into()),
        ProviderKind::OpenAiChat,
        json!({
            "role": "assistant",
            "content": "",
            "tool_calls": [{
                "id": "call_only_1",
                "type": "function",
                "function": { "name": "Read", "arguments": "{\"path\":\"a.txt\"}" }
            }]
        }),
        None,
    )
    .unwrap();
    tree.append_wire_item(
        Some("turn-tool-only".into()),
        ProviderKind::OpenAiChat,
        json!({ "role": "tool", "tool_call_id": "call_only_1", "content": "tool body" }),
        None,
    )
    .unwrap();
    // Turn 4: 无终态回执的未完成轮次（应保留 inprogress 与 hasFinalResponse: false）
    tree.append_wire_item(
        Some("turn-unsettled".into()),
        ProviderKind::OpenAiChat,
        json!({ "role": "user", "content": "Still running before crash" }),
        None,
    )
    .unwrap();

    let receipts_dir = session_dir.join(".state").join("turn-receipts");
    std::fs::create_dir_all(&receipts_dir).unwrap();
    for (fname, payload) in [
        (
            "turn-err.json",
            json!({
                "session_id": session_id,
                "turn_id": "turn-err",
                "status": "error",
                "has_final_response": false,
                "ended_at_ms": 1_700_000_001_500u64,
                "error": "Upstream provider returned 502"
            }),
        ),
        (
            "turn-cancel.json",
            json!({
                "session_id": session_id,
                "turn_id": "turn-cancel",
                "status": "cancelled",
                "has_final_response": false,
                "ended_at_ms": 1_700_000_002_500u64,
                "error": null
            }),
        ),
        (
            "turn-tool-only.json",
            json!({
                "session_id": session_id,
                "turn_id": "turn-tool-only",
                "status": "completed",
                "has_final_response": false,
                "ended_at_ms": 1_700_000_003_500u64,
                "error": null
            }),
        ),
    ] {
        std::fs::write(
            receipts_dir.join(fname),
            serde_json::to_vec(&payload).unwrap(),
        )
        .unwrap();
    }

    // 重建服务实例模拟重启并验证各轮次真实状态
    let config_store = store.config_store.clone();
    drop(router);
    drop(store);
    let restarted_store = Arc::new(
        RemoteSparkVoiceStore::new(dir.clone(), config_store).with_offline_slipwing_fixture(&dir),
    );
    let mut restarted_router = DaemonRouter::new();
    register_remote_spark_voice_commands(&mut restarted_router, Arc::clone(&restarted_store));
    let restarted_bus = DaemonEventBus::new(128);

    let loaded = call(
        &restarted_router,
        &restarted_bus,
        "flint_spark_agent_load_session_history",
        json!({ "appId": app, "sessionId": session }),
    )
    .await
    .result
    .unwrap();
    assert_eq!(loaded["found"], true);
    let turns = loaded["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 4);

    assert_eq!(turns[0]["turnId"], "turn-err");
    assert_eq!(turns[0]["status"], "error");
    assert_eq!(turns[0]["hasFinalResponse"], false);
    assert_eq!(turns[0]["error"], "Upstream provider returned 502");

    assert_eq!(turns[1]["turnId"], "turn-cancel");
    assert_eq!(turns[1]["status"], "cancelled");
    assert_eq!(turns[1]["hasFinalResponse"], false);

    assert_eq!(turns[2]["turnId"], "turn-tool-only");
    assert_eq!(turns[2]["status"], "completed");
    assert_eq!(turns[2]["hasFinalResponse"], false);
    assert_eq!(turns[2]["modelRounds"][0]["toolItems"].as_array().unwrap().len(), 1);
    assert_eq!(turns[2]["modelRounds"][0]["textItems"].as_array().unwrap().len(), 0);

    assert_eq!(turns[3]["turnId"], "turn-unsettled");
    assert_eq!(turns[3]["status"], "inprogress");
    assert_eq!(turns[3]["hasFinalResponse"], false);

    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn header_only_session_jsonl_respects_all_four_execution_evidence_kinds_and_fresh_empty_counterexample() {
    use crate::remote_spark_voice::{register_remote_spark_voice_commands, RemoteSparkVoiceStore};

    let (dir, store, router, bus) = setup_router("spark-agent-header-only-evidence");
    async fn call(
        router: &DaemonRouter,
        bus: &DaemonEventBus,
        cmd: &'static str,
        args: Value,
    ) -> crate::RpcResponseFrame {
        router
            .dispatch(cmd, json!({ "request": args }), bus.clone())
            .await
    }

    let app = call(
        &router,
        &bus,
        "flint_spark_create",
        json!({
            "name": "Header Only Fixture",
            "source": { "html": "<main>fixture</main>", "css": "", "ui_js": "", "worker_js": "" },
            "permissions": { "agent": { "enabled": true } }
        }),
    )
    .await
    .result
    .unwrap()["id"]
        .clone();
    let app_id = app.as_str().unwrap().to_owned();

    let create_header_only_session = |workspace: &str| {
        let app_v = app.clone();
        let router_ref = &router;
        let bus_ref = &bus;
        let dir_ref = &dir;
        let app_id_ref = &app_id;
        let ws = workspace.to_owned();
        async move {
            let sid = call(
                router_ref,
                bus_ref,
                "flint_spark_agent_ensure_session",
                json!({ "appId": app_v, "appDataWorkspace": ws }),
            )
            .await
            .result
            .unwrap()["sessionId"]
                .as_str()
                .unwrap()
                .to_owned();
            let sdir = dir_ref
                .join("spark-agent-sessions")
                .join(app_id_ref)
                .join(&sid);
            // 仅写入 SessionHeader，无任何 WireItem 轮次
            let _tree =
                SessionTree::open_or_create(sdir.join("session.jsonl"), "spark", "spark-agent")
                    .unwrap();
            (sid, sdir)
        }
    };

    // 1. 真正全新空会话反例：Header-only 且无任何执行痕迹 -> found: true, authoritativeEmpty: true
    let (fresh_sid, _fresh_dir) = create_header_only_session("fresh-empty").await;

    // 2. Header-only + 仅存在 .state/meta.json -> found: false, authoritativeEmpty: false
    let (meta_sid, meta_dir) = create_header_only_session("only-meta").await;
    std::fs::create_dir_all(meta_dir.join(".state")).unwrap();
    std::fs::write(meta_dir.join(".state").join("meta.json"), b"{}").unwrap();

    // 3. Header-only + 仅存在 traces/ -> found: false, authoritativeEmpty: false
    let (traces_sid, traces_dir) = create_header_only_session("only-traces").await;
    std::fs::create_dir_all(traces_dir.join("traces")).unwrap();
    std::fs::write(traces_dir.join("traces").join("call-1.jsonl"), b"{}\n").unwrap();

    // 4. Header-only + 仅存在损坏回执 .state/turn-receipts/corrupt.json -> found: false, authoritativeEmpty: false
    let (corrupt_sid, corrupt_dir) = create_header_only_session("corrupt-receipt").await;
    std::fs::create_dir_all(corrupt_dir.join(".state").join("turn-receipts")).unwrap();
    std::fs::write(
        corrupt_dir
            .join(".state")
            .join("turn-receipts")
            .join("corrupt.json"),
        b"{not valid json",
    )
    .unwrap();

    // 模拟重启并重建服务实例逐一校验
    let config_store = store.config_store.clone();
    drop(router);
    drop(store);
    let restarted_store = Arc::new(
        RemoteSparkVoiceStore::new(dir.clone(), config_store).with_offline_slipwing_fixture(&dir),
    );
    let mut restarted_router = DaemonRouter::new();
    register_remote_spark_voice_commands(&mut restarted_router, Arc::clone(&restarted_store));
    let restarted_bus = DaemonEventBus::new(128);

    let fresh_res = call(
        &restarted_router,
        &restarted_bus,
        "flint_spark_agent_load_session_history",
        json!({ "appId": app, "sessionId": fresh_sid }),
    )
    .await
    .result
    .unwrap();
    assert_eq!(
        fresh_res,
        json!({ "found": true, "turns": [], "authoritativeEmpty": true })
    );

    for sid in [meta_sid, traces_sid, corrupt_sid] {
        let res = call(
            &restarted_router,
            &restarted_bus,
            "flint_spark_agent_load_session_history",
            json!({ "appId": app, "sessionId": sid }),
        )
        .await
        .result
        .unwrap();
        assert_eq!(
            res,
            json!({ "found": false, "turns": [], "authoritativeEmpty": false }),
            "header-only tree with execution evidence must never report authoritativeEmpty for {sid}"
        );
    }

    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn projects_gemini_duplicate_call_ids_uniquely_and_marks_interrupted_or_unanswered_tools_non_success() {
    use crate::remote_spark_voice::{register_remote_spark_voice_commands, RemoteSparkVoiceStore};
    use flint_kernel::ProviderKind;

    let (dir, store, router, bus) = setup_router("spark-agent-gemini-dup-and-interrupt");
    async fn call(
        router: &DaemonRouter,
        bus: &DaemonEventBus,
        cmd: &'static str,
        args: Value,
    ) -> crate::RpcResponseFrame {
        router
            .dispatch(cmd, json!({ "request": args }), bus.clone())
            .await
    }

    let app = call(
        &router,
        &bus,
        "flint_spark_create",
        json!({
            "name": "Gemini Dup Call Fixture",
            "source": { "html": "<main>fixture</main>", "css": "", "ui_js": "", "worker_js": "" },
            "permissions": { "agent": { "enabled": true } }
        }),
    )
    .await
    .result
    .unwrap()["id"]
        .clone();
    let app_id = app.as_str().unwrap().to_owned();

    let session = call(
        &router,
        &bus,
        "flint_spark_agent_ensure_session",
        json!({ "appId": app, "appDataWorkspace": "deck-gemini-dup" }),
    )
    .await
    .result
    .unwrap()["sessionId"]
        .clone();
    let session_id = session.as_str().unwrap().to_owned();

    let session_dir = dir
        .join("spark-agent-sessions")
        .join(&app_id)
        .join(&session_id);
    let mut tree =
        SessionTree::open_or_create(session_dir.join("session.jsonl"), "spark", "spark-agent")
            .unwrap();

    // Turn 1: 同一 Turn 内两次 Gemini 模型响应均复用无原始 ID 合成的 gcall_1 + 第 3 次被用户中断的工具调用
    tree.append_wire_item(
        Some("gemini-dup-turn-1".into()),
        ProviderKind::GeminiNative,
        json!({ "role": "user", "parts": [{ "text": "Read two files then grep" }] }),
        None,
    )
    .unwrap();
    tree.append_wire_item(
        Some("gemini-dup-turn-1".into()),
        ProviderKind::GeminiNative,
        json!({
            "role": "model",
            "parts": [{
                "functionCall": { "id": "gcall_1", "name": "Read", "args": { "path": "first.md" } }
            }]
        }),
        None,
    )
    .unwrap();
    tree.append_wire_item(
        Some("gemini-dup-turn-1".into()),
        ProviderKind::GeminiNative,
        json!({
            "role": "user",
            "parts": [{
                "functionResponse": {
                    "id": "gcall_1",
                    "name": "Read",
                    "response": { "output": "First file body" }
                }
            }]
        }),
        None,
    )
    .unwrap();
    tree.append_wire_item(
        Some("gemini-dup-turn-1".into()),
        ProviderKind::GeminiNative,
        json!({
            "role": "model",
            "parts": [{
                "functionCall": { "id": "gcall_1", "name": "Read", "args": { "path": "second.md" } }
            }]
        }),
        None,
    )
    .unwrap();
    tree.append_wire_item(
        Some("gemini-dup-turn-1".into()),
        ProviderKind::GeminiNative,
        json!({
            "role": "user",
            "parts": [{
                "functionResponse": {
                    "id": "gcall_1",
                    "name": "Read",
                    "response": { "output": "Second file body" }
                }
            }]
        }),
        None,
    )
    .unwrap();
    tree.append_wire_item(
        Some("gemini-dup-turn-1".into()),
        ProviderKind::GeminiNative,
        json!({
            "role": "model",
            "parts": [{
                "functionCall": { "id": "gcall_1", "name": "Grep", "args": { "pattern": "TODO" } }
            }]
        }),
        None,
    )
    .unwrap();
    tree.append_wire_item(
        Some("gemini-dup-turn-1".into()),
        ProviderKind::GeminiNative,
        json!({
            "role": "user",
            "parts": [{
                "functionResponse": {
                    "id": "gcall_1",
                    "name": "Grep",
                    "response": { "output": "[interrupted by the user before this finished]" }
                }
            }]
        }),
        None,
    )
    .unwrap();

    // Turn 2: 被取消且从未收到 functionResponse 的未决工具调用
    tree.append_wire_item(
        Some("gemini-unanswered-turn-2".into()),
        ProviderKind::GeminiNative,
        json!({ "role": "user", "parts": [{ "text": "Cancel before tool responds" }] }),
        None,
    )
    .unwrap();
    tree.append_wire_item(
        Some("gemini-unanswered-turn-2".into()),
        ProviderKind::GeminiNative,
        json!({
            "role": "model",
            "parts": [{
                "functionCall": { "id": "gcall_1", "name": "Read", "args": { "path": "pending.md" } }
            }]
        }),
        None,
    )
    .unwrap();

    let receipts_dir = session_dir.join(".state").join("turn-receipts");
    std::fs::create_dir_all(&receipts_dir).unwrap();
    std::fs::write(
        receipts_dir.join("gemini-dup-turn-1.json"),
        serde_json::to_vec(&json!({
            "session_id": session_id,
            "turn_id": "gemini-dup-turn-1",
            "status": "cancelled",
            "has_final_response": false,
            "ended_at_ms": 1_700_000_020_000u64,
            "error": null
        }))
        .unwrap(),
    )
    .unwrap();
    std::fs::write(
        receipts_dir.join("gemini-unanswered-turn-2.json"),
        serde_json::to_vec(&json!({
            "session_id": session_id,
            "turn_id": "gemini-unanswered-turn-2",
            "status": "cancelled",
            "has_final_response": false,
            "ended_at_ms": 1_700_000_030_000u64,
            "error": null
        }))
        .unwrap(),
    )
    .unwrap();

    let config_store = store.config_store.clone();
    drop(router);
    drop(store);
    let restarted_store = Arc::new(
        RemoteSparkVoiceStore::new(dir.clone(), config_store).with_offline_slipwing_fixture(&dir),
    );
    let mut restarted_router = DaemonRouter::new();
    register_remote_spark_voice_commands(&mut restarted_router, Arc::clone(&restarted_store));
    let restarted_bus = DaemonEventBus::new(128);

    let loaded = call(
        &restarted_router,
        &restarted_bus,
        "flint_spark_agent_load_session_history",
        json!({ "appId": app, "sessionId": session }),
    )
    .await
    .result
    .unwrap();
    let turns = loaded["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 2);

    // Turn 1: 3 次 gcall_1 展示 ID 全部唯一且输入/输出一一对应；第 3 次中断工具为 cancelled + success: false
    let t1_tools = turns[0]["modelRounds"][0]["toolItems"].as_array().unwrap();
    assert_eq!(t1_tools.len(), 3);
    let id0 = t1_tools[0]["id"].as_str().unwrap();
    let id1 = t1_tools[1]["id"].as_str().unwrap();
    let id2 = t1_tools[2]["id"].as_str().unwrap();
    assert_ne!(id0, id1);
    assert_ne!(id1, id2);
    assert_ne!(id0, id2);
    assert_eq!(t1_tools[0]["toolCall"]["id"], id0);
    assert_eq!(t1_tools[1]["toolCall"]["id"], id1);
    assert_eq!(t1_tools[0]["toolCall"]["input"]["path"], "first.md");
    assert_eq!(t1_tools[0]["toolResult"]["result"], "First file body");
    assert_eq!(t1_tools[0]["toolResult"]["success"], true);
    assert_eq!(t1_tools[0]["status"], "completed");

    assert_eq!(t1_tools[1]["toolCall"]["input"]["path"], "second.md");
    assert_eq!(t1_tools[1]["toolResult"]["result"], "Second file body");
    assert_eq!(t1_tools[1]["toolResult"]["success"], true);
    assert_eq!(t1_tools[1]["status"], "completed");

    assert_eq!(t1_tools[2]["toolName"], "Grep");
    assert_eq!(t1_tools[2]["status"], "cancelled");
    assert_eq!(t1_tools[2]["toolResult"]["success"], false);
    assert_eq!(
        t1_tools[2]["toolResult"]["result"],
        "[interrupted by the user before this finished]"
    );

    // Turn 2: 未回包工具不得误标 completed，按取消回执收敛为 cancelled 且无伪造 toolResult
    let t2_tools = turns[1]["modelRounds"][0]["toolItems"].as_array().unwrap();
    assert_eq!(t2_tools.len(), 1);
    assert_eq!(t2_tools[0]["status"], "cancelled");
    assert!(t2_tools[0].get("toolResult").is_none());

    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn explicit_display_text_persistence_failure_blocks_turn_submission() {
    let (dir, store, router, bus) = setup_router("spark-agent-display-text-fail");
    let call =
        |cmd: &'static str, args: Value| router.dispatch(cmd, json!({ "request": args }), bus.clone());

    let app = call(
        "flint_spark_create",
        json!({
            "name": "DisplayText Fail Fixture",
            "source": { "html": "<main>fixture</main>", "css": "", "ui_js": "", "worker_js": "" },
            "permissions": { "agent": { "enabled": true } }
        }),
    )
    .await
    .result
    .unwrap()["id"]
        .clone();
    let app_id = app.as_str().unwrap().to_owned();

    let session = call(
        "flint_spark_agent_ensure_session",
        json!({ "appId": app, "appDataWorkspace": "deck-display-fail" }),
    )
    .await
    .result
    .unwrap()["sessionId"]
        .clone();
    let session_id = session.as_str().unwrap().to_owned();

    store
        .config_store
        .set_path(
            "ai.models",
            json!([{
                "id": "fixture",
                "provider": "openai",
                "model_name": "spark-fixture",
                "base_url": "http://127.0.0.1:9/v1",
                "api_key": "test-key",
                "enabled": true
            }]),
            &bus,
        )
        .await
        .unwrap();

    // 将 .state/turn-meta 置为普通文件，使创建 turn-meta 目录必然失败，同时 session_dir 本身仍可写 session.jsonl
    let session_dir = dir
        .join("spark-agent-sessions")
        .join(&app_id)
        .join(&session_id);
    std::fs::create_dir_all(session_dir.join(".state")).unwrap();
    std::fs::write(session_dir.join(".state").join("turn-meta"), b"blocker").unwrap();

    let resp = call(
        "flint_spark_agent_run",
        json!({
            "appId": app,
            "sessionId": session,
            "runId": "blocked-turn-1",
            "prompt": "{\"secret_internal_prompt\":true}",
            "displayText": "用户可见标题"
        }),
    )
    .await;
    assert!(
        resp.error.is_some(),
        "explicit displayText persistence failure must reject turn submission"
    );
    assert!(
        !session_dir.join("session.jsonl").exists(),
        "blocked turn must not have started or written raw prompt JSON to session.jsonl"
    );

    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn persists_structured_tool_outcomes_from_live_run_and_prefers_them_over_body_text() {
    use crate::remote_spark_voice::{register_remote_spark_voice_commands, RemoteSparkVoiceStore};

    let (dir, store, router, bus) = setup_router("spark-agent-structured-tool-outcomes");
    async fn call(
        router: &DaemonRouter,
        bus: &DaemonEventBus,
        cmd: &'static str,
        args: Value,
    ) -> crate::RpcResponseFrame {
        router
            .dispatch(cmd, json!({ "request": args }), bus.clone())
            .await
    }

    let app = call(
        &router,
        &bus,
        "flint_spark_create",
        json!({
            "name": "Structured Tool Outcome Fixture",
            "source": { "html": "<main>fixture</main>", "css": "", "ui_js": "", "worker_js": "" },
            "permissions": { "agent": { "enabled": true } }
        }),
    )
    .await
    .result
    .unwrap()["id"]
        .clone();
    let app_id = app.as_str().unwrap().to_owned();

    let session = call(
        &router,
        &bus,
        "flint_spark_agent_ensure_session",
        json!({ "appId": app, "appDataWorkspace": "structured-outcomes" }),
    )
    .await
    .result
    .unwrap()["sessionId"]
        .clone();
    let session_id = session.as_str().unwrap().to_owned();

    let (tx, mut requests) = mpsc::unbounded_channel::<(Value, oneshot::Sender<String>)>();
    let server = axum::Router::new().route(
        "/v1/chat/completions",
        axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
            let tx = tx.clone();
            async move {
                let (send, reply) = oneshot::channel();
                tx.send((body, send)).unwrap();
                (
                    [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                    reply.await.unwrap_or_default(),
                )
            }
        }),
    );
    let socket = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!("http://{}/v1", socket.local_addr().unwrap());
    let http = tokio::spawn(async move { axum::serve(socket, server).await.unwrap() });

    store
        .config_store
        .set_path(
            "ai.models",
            json!([{
                "id": "fixture",
                "provider": "openai",
                "model_name": "spark-fixture",
                "base_url": url,
                "api_key": "test-key",
                "enabled": true
            }]),
            &bus,
        )
        .await
        .unwrap();

    let mut events = bus.subscribe();
    let turn_id = "structured-live-turn-1";
    let receipt = call(
        &router,
        &bus,
        "flint_spark_agent_run",
        json!({
            "appId": app,
            "sessionId": session,
            "runId": turn_id,
            "prompt": "Read sentinel.txt and missing.txt",
            "displayText": "检查上下文文件读取状态",
            "contextFiles": [{
                "name": "sentinel.txt",
                "content": "[interrupted by the user before this finished]"
            }]
        }),
    )
    .await;
    assert!(receipt.error.is_none(), "{:?}", receipt.error);

    // 第 1 次模型响应：发起两次 Read（一次读取内容恰好等于取消哨兵的文件，一次读取不存在文件触发真实错误）
    let (_body, reply) = requests.recv().await.unwrap();
    reply
        .send(completion(
            json!({
                "tool_calls": [
                    {
                        "index": 0,
                        "id": "call_read_sentinel",
                        "type": "function",
                        "function": { "name": "Read", "arguments": "{\"path\":\"sentinel.txt\"}" }
                    },
                    {
                        "index": 1,
                        "id": "call_read_missing",
                        "type": "function",
                        "function": { "name": "Read", "arguments": "{\"path\":\"missing.txt\"}" }
                    }
                ]
            }),
            "tool_calls",
        ))
        .unwrap();

    // 第 2 次模型响应：给出最终文本完成本轮
    let (_body, reply) = requests.recv().await.unwrap();
    reply
        .send(completion(
            json!({ "content": "两个工具均已执行完毕。" }),
            "stop",
        ))
        .unwrap();

    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let e = events.recv().await.unwrap();
            if e.event == "agentic://dialog-turn-completed" && e.payload["turnId"] == turn_id {
                break;
            }
        }
    })
    .await
    .expect("live spark turn timed out");
    http.abort();

    // 校验 .state/turn-meta 已保留 displayText 并落盘结构化 toolOutcomes
    let session_dir = dir
        .join("spark-agent-sessions")
        .join(&app_id)
        .join(&session_id);
    let meta_path = session_dir
        .join(".state")
        .join("turn-meta")
        .join(format!("{}.json", super::super::sha256_hex(turn_id.as_bytes())));
    let saved_meta: PersistedSparkTurnMeta =
        serde_json::from_slice(&std::fs::read(&meta_path).unwrap()).unwrap();
    assert_eq!(
        saved_meta.display_text.as_deref(),
        Some("检查上下文文件读取状态")
    );
    assert_eq!(saved_meta.tool_outcomes.len(), 2);

    // 模拟重启并校验历史恢复严格优先依据结构化终态而非猜测正文
    let config_store = store.config_store.clone();
    drop(router);
    drop(store);
    let restarted_store = Arc::new(
        RemoteSparkVoiceStore::new(dir.clone(), config_store).with_offline_slipwing_fixture(&dir),
    );
    let mut restarted_router = DaemonRouter::new();
    register_remote_spark_voice_commands(&mut restarted_router, Arc::clone(&restarted_store));
    let restarted_bus = DaemonEventBus::new(128);

    let loaded = call(
        &restarted_router,
        &restarted_bus,
        "flint_spark_agent_load_session_history",
        json!({ "appId": app, "sessionId": session }),
    )
    .await
    .result
    .unwrap();
    let turns = loaded["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 1);
    assert_eq!(turns[0]["userMessage"]["content"], "检查上下文文件读取状态");
    let tools = turns[0]["modelRounds"][0]["toolItems"].as_array().unwrap();
    assert_eq!(tools.len(), 2);

    // 工具 1：即使正文整段恰好等于取消哨兵，结构化终态为 completed 时仍必须恢复为 completed + success: true
    assert_eq!(tools[0]["id"], "call_read_sentinel");
    assert_eq!(tools[0]["status"], "completed");
    assert_eq!(tools[0]["toolResult"]["success"], true);
    assert!(tools[0]["toolResult"].get("error").is_none());
    assert_eq!(
        tools[0]["toolResult"]["result"].as_str().unwrap().trim(),
        "[interrupted by the user before this finished]"
    );

    // 工具 2：OpenAI Chat role=tool 线格式无 is_error 字段，但结构化终态记录为 error 时必须恢复为 error + success: false
    assert_eq!(tools[1]["id"], "call_read_missing");
    assert_eq!(tools[1]["status"], "error");
    assert_eq!(tools[1]["toolResult"]["success"], false);
    assert!(tools[1]["toolResult"]["error"]
        .as_str()
        .unwrap()
        .contains("Unknown turn context file"));

    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn tool_outcome_legacy_exact_sentinels_avoid_body_false_positives_and_cover_unsettled_cancel_error() {
    use crate::remote_spark_voice::{register_remote_spark_voice_commands, RemoteSparkVoiceStore};
    use flint_kernel::{EventSinkPort, KernelEvent, ProviderKind};

    let (dir, store, router, bus) = setup_router("spark-agent-tool-outcome-sentinels");
    async fn call(
        router: &DaemonRouter,
        bus: &DaemonEventBus,
        cmd: &'static str,
        args: Value,
    ) -> crate::RpcResponseFrame {
        router
            .dispatch(cmd, json!({ "request": args }), bus.clone())
            .await
    }

    let app = call(
        &router,
        &bus,
        "flint_spark_create",
        json!({
            "name": "Tool Sentinel Fixture",
            "source": { "html": "<main>fixture</main>", "css": "", "ui_js": "", "worker_js": "" },
            "permissions": { "agent": { "enabled": true } }
        }),
    )
    .await
    .result
    .unwrap()["id"]
        .clone();
    let app_id = app.as_str().unwrap().to_owned();

    let session = call(
        &router,
        &bus,
        "flint_spark_agent_ensure_session",
        json!({ "appId": app, "appDataWorkspace": "tool-sentinels" }),
    )
    .await
    .result
    .unwrap()["sessionId"]
        .clone();
    let session_id = session.as_str().unwrap().to_owned();

    let session_dir = dir
        .join("spark-agent-sessions")
        .join(&app_id)
        .join(&session_id);
    let mut tree =
        SessionTree::open_or_create(session_dir.join("session.jsonl"), "spark", "spark-agent")
            .unwrap();

    // Turn 1（纯旧历史，无结构化 toolOutcomes）：
    // 1) 正常 Read 返回正文包含取消哨兵子串 -> 严禁子串误判，保持 completed + success: true
    // 2) 精确等于 "tool execution cancelled" -> cancelled + success: false
    // 3) 精确等于 "[blocked by hook] turn cancelled" -> cancelled + success: false
    // 4) 精确等于 "[permission denied] turn cancelled" -> cancelled + success: false
    tree.append_wire_item(
        Some("turn-legacy-sentinels".into()),
        ProviderKind::OpenAiChat,
        json!({ "role": "user", "content": "Inspect legacy tool outcomes" }),
        None,
    )
    .unwrap();
    tree.append_wire_item(
        Some("turn-legacy-sentinels".into()),
        ProviderKind::OpenAiChat,
        json!({
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {
                    "id": "call_read_with_marker_body",
                    "type": "function",
                    "function": { "name": "Read", "arguments": "{\"path\":\"docs.md\"}" }
                },
                {
                    "id": "call_exec_cancelled",
                    "type": "function",
                    "function": { "name": "Grep", "arguments": "{\"path\":\"docs.md\",\"pattern\":\"x\"}" }
                },
                {
                    "id": "call_hook_cancelled",
                    "type": "function",
                    "function": { "name": "Grep", "arguments": "{\"path\":\"docs.md\",\"pattern\":\"y\"}" }
                },
                {
                    "id": "call_perm_cancelled",
                    "type": "function",
                    "function": { "name": "Read", "arguments": "{\"path\":\"secret.md\"}" }
                }
            ]
        }),
        None,
    )
    .unwrap();
    let file_body_with_sentinel = "Doc note:\n[interrupted by the user before this finished]\nAlso mentions tool execution cancelled and [blocked by hook] turn cancelled.";
    tree.append_wire_item(
        Some("turn-legacy-sentinels".into()),
        ProviderKind::OpenAiChat,
        json!({
            "role": "tool",
            "tool_call_id": "call_read_with_marker_body",
            "content": file_body_with_sentinel
        }),
        None,
    )
    .unwrap();
    tree.append_wire_item(
        Some("turn-legacy-sentinels".into()),
        ProviderKind::OpenAiChat,
        json!({
            "role": "tool",
            "tool_call_id": "call_exec_cancelled",
            "content": "tool execution cancelled"
        }),
        None,
    )
    .unwrap();
    tree.append_wire_item(
        Some("turn-legacy-sentinels".into()),
        ProviderKind::OpenAiChat,
        json!({
            "role": "tool",
            "tool_call_id": "call_hook_cancelled",
            "content": "[blocked by hook] turn cancelled"
        }),
        None,
    )
    .unwrap();
    tree.append_wire_item(
        Some("turn-legacy-sentinels".into()),
        ProviderKind::OpenAiChat,
        json!({
            "role": "tool",
            "tool_call_id": "call_perm_cancelled",
            "content": "[permission denied] turn cancelled"
        }),
        None,
    )
    .unwrap();

    // 旧版 .state/turn-meta（仅含 displayText，无 toolOutcomes 字段）升级兼容验证
    let meta_dir = session_dir.join(".state").join("turn-meta");
    std::fs::create_dir_all(&meta_dir).unwrap();
    std::fs::write(
        meta_dir.join("legacy-turn-1.json"),
        serde_json::to_vec(&json!({
            "sessionId": session_id,
            "turnId": "turn-legacy-sentinels",
            "displayText": "旧版仅含标题的轮次"
        }))
        .unwrap(),
    )
    .unwrap();

    // Turn 2（通过真实 DaemonEventBridge 捕获 Gemini 编码 call_id 的结构化终态，含重复 gcall_1）
    tree.append_wire_item(
        Some("turn-gemini-structured".into()),
        ProviderKind::GeminiNative,
        json!({ "role": "user", "parts": [{ "text": "Gemini structured outcomes" }] }),
        None,
    )
    .unwrap();
    for (name, path, resp) in [
        ("Read", "exact.md", "[interrupted by the user before this finished]"),
        ("Read", "abort.md", "tool execution cancelled"),
        ("Grep", "hook.md", "[blocked by hook] turn cancelled"),
    ] {
        tree.append_wire_item(
            Some("turn-gemini-structured".into()),
            ProviderKind::GeminiNative,
            json!({
                "role": "model",
                "parts": [{
                    "functionCall": { "id": "gcall_1", "name": name, "args": { "path": path } }
                }]
            }),
            None,
        )
        .unwrap();
        tree.append_wire_item(
            Some("turn-gemini-structured".into()),
            ProviderKind::GeminiNative,
            json!({
                "role": "user",
                "parts": [{
                    "functionResponse": {
                        "id": "gcall_1",
                        "name": name,
                        "response": { "output": resp }
                    }
                }]
            }),
            None,
        )
        .unwrap();
    }

    // 经真实 DaemonEventBridge 发射 KernelEvent::ToolCompleted 并采集结构化终态落盘
    let captured = Arc::new(std::sync::Mutex::new(Vec::<PersistedSparkToolOutcome>::new()));
    let captured_ref = captured.clone();
    let bridge = DaemonEventBridge::with_publisher(
        session_id.clone(),
        Arc::new(move |name, payload| {
            if name == "agentic://tool-event" {
                if let Some(o) = extract_structured_tool_outcome_from_event(&payload) {
                    captured_ref.lock().unwrap().push(o);
                }
            }
        }),
    );
    bridge.emit(KernelEvent::ToolCompleted {
        call_id: "Read::gcall_1".into(),
        tool_name: "Read".into(),
        effective_tool_name: None,
        duration_ms: 5,
        result_text: "[interrupted by the user before this finished]".into(),
        structured_result: None,
        output_path: None,
        blocked: false,
        is_error: false,
    });
    bridge.emit(KernelEvent::ToolCompleted {
        call_id: "Read::gcall_1".into(),
        tool_name: "Read".into(),
        effective_tool_name: None,
        duration_ms: 8,
        result_text: "tool execution cancelled".into(),
        structured_result: None,
        output_path: None,
        blocked: false,
        is_error: true,
    });
    bridge.emit(KernelEvent::ToolCompleted {
        call_id: "Grep::gcall_1".into(),
        tool_name: "Grep".into(),
        effective_tool_name: None,
        duration_ms: 3,
        result_text: "[blocked by hook] turn cancelled".into(),
        structured_result: None,
        output_path: None,
        blocked: true,
        is_error: true,
    });
    let gemini_outcomes = captured.lock().unwrap().clone();
    assert_eq!(gemini_outcomes.len(), 3);
    persist_spark_turn_meta(
        &session_dir,
        &session_id,
        "turn-gemini-structured",
        None,
        &gemini_outcomes,
    )
    .unwrap();

    // Turn 3：取消终态下未回包工具 -> status: "cancelled" 且无 toolResult
    tree.append_wire_item(
        Some("turn-unsettled-cancel".into()),
        ProviderKind::OpenAiResponses,
        json!({ "type": "message", "role": "user", "content": [{ "type": "input_text", "text": "Cancel pending tool" }] }),
        None,
    )
    .unwrap();
    tree.append_wire_item(
        Some("turn-unsettled-cancel".into()),
        ProviderKind::OpenAiResponses,
        json!({ "type": "function_call", "call_id": "fc_cancel_1", "name": "Read", "arguments": "{\"path\":\"a.md\"}" }),
        None,
    )
    .unwrap();

    // Turn 4：错误终态下未回包工具 -> status: "error" 且无 toolResult
    tree.append_wire_item(
        Some("turn-unsettled-error".into()),
        ProviderKind::Anthropic,
        json!({ "role": "user", "content": [{ "type": "text", "text": "Error with pending tool" }] }),
        None,
    )
    .unwrap();
    tree.append_wire_item(
        Some("turn-unsettled-error".into()),
        ProviderKind::Anthropic,
        json!({
            "role": "assistant",
            "content": [{ "type": "tool_use", "id": "tu_err_1", "name": "Read", "input": { "path": "b.md" } }]
        }),
        None,
    )
    .unwrap();

    // Turn 5：无回执进行中轮次的未回包工具 -> 保留 status: "pending" 且无 toolResult
    tree.append_wire_item(
        Some("turn-unsettled-inprogress".into()),
        ProviderKind::OpenAiChat,
        json!({ "role": "user", "content": "Still running tool" }),
        None,
    )
    .unwrap();
    tree.append_wire_item(
        Some("turn-unsettled-inprogress".into()),
        ProviderKind::OpenAiChat,
        json!({
            "role": "assistant",
            "content": "",
            "tool_calls": [{
                "id": "call_pending_live",
                "type": "function",
                "function": { "name": "Read", "arguments": "{\"path\":\"c.md\"}" }
            }]
        }),
        None,
    )
    .unwrap();

    let receipts_dir = session_dir.join(".state").join("turn-receipts");
    std::fs::create_dir_all(&receipts_dir).unwrap();
    for (fname, payload) in [
        (
            "turn-legacy-sentinels.json",
            json!({
                "session_id": session_id,
                "turn_id": "turn-legacy-sentinels",
                "status": "cancelled",
                "has_final_response": false,
                "ended_at_ms": 1_700_000_040_000u64,
                "error": null
            }),
        ),
        (
            "turn-gemini-structured.json",
            json!({
                "session_id": session_id,
                "turn_id": "turn-gemini-structured",
                "status": "cancelled",
                "has_final_response": false,
                "ended_at_ms": 1_700_000_050_000u64,
                "error": null
            }),
        ),
        (
            "turn-unsettled-cancel.json",
            json!({
                "session_id": session_id,
                "turn_id": "turn-unsettled-cancel",
                "status": "cancelled",
                "has_final_response": false,
                "ended_at_ms": 1_700_000_060_000u64,
                "error": null
            }),
        ),
        (
            "turn-unsettled-error.json",
            json!({
                "session_id": session_id,
                "turn_id": "turn-unsettled-error",
                "status": "error",
                "has_final_response": false,
                "ended_at_ms": 1_700_000_070_000u64,
                "error": "Model stream disconnected"
            }),
        ),
    ] {
        std::fs::write(
            receipts_dir.join(fname),
            serde_json::to_vec(&payload).unwrap(),
        )
        .unwrap();
    }

    let config_store = store.config_store.clone();
    drop(router);
    drop(store);
    let restarted_store = Arc::new(
        RemoteSparkVoiceStore::new(dir.clone(), config_store).with_offline_slipwing_fixture(&dir),
    );
    let mut restarted_router = DaemonRouter::new();
    register_remote_spark_voice_commands(&mut restarted_router, Arc::clone(&restarted_store));
    let restarted_bus = DaemonEventBus::new(128);

    let loaded = call(
        &restarted_router,
        &restarted_bus,
        "flint_spark_agent_load_session_history",
        json!({ "appId": app, "sessionId": session }),
    )
    .await
    .result
    .unwrap();
    let turns = loaded["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 5);

    // Turn 1: 旧历史兜底精确哨兵匹配 + 严禁长正文子串误判 + 旧 turn-meta 升级兼容
    assert_eq!(turns[0]["userMessage"]["content"], "旧版仅含标题的轮次");
    let t1_tools = turns[0]["modelRounds"][0]["toolItems"].as_array().unwrap();
    assert_eq!(t1_tools.len(), 4);
    assert_eq!(t1_tools[0]["status"], "completed");
    assert_eq!(t1_tools[0]["toolResult"]["success"], true);
    assert!(t1_tools[0]["toolResult"].get("error").is_none());
    assert_eq!(t1_tools[0]["toolResult"]["result"], file_body_with_sentinel);

    assert_eq!(t1_tools[1]["status"], "cancelled");
    assert_eq!(t1_tools[1]["toolResult"]["success"], false);
    assert_eq!(t1_tools[1]["toolResult"]["error"], "tool execution cancelled");

    assert_eq!(t1_tools[2]["status"], "cancelled");
    assert_eq!(t1_tools[2]["toolResult"]["success"], false);
    assert_eq!(
        t1_tools[2]["toolResult"]["error"],
        "[blocked by hook] turn cancelled"
    );

    assert_eq!(t1_tools[3]["status"], "cancelled");
    assert_eq!(t1_tools[3]["toolResult"]["success"], false);
    assert_eq!(
        t1_tools[3]["toolResult"]["error"],
        "[permission denied] turn cancelled"
    );

    // Turn 2: Gemini 编码 call_id 结构化终态按序精确匹配（含与取消哨兵完全同文的成功 Read）
    let t2_tools = turns[1]["modelRounds"][0]["toolItems"].as_array().unwrap();
    assert_eq!(t2_tools.len(), 3);
    assert_eq!(t2_tools[0]["status"], "completed");
    assert_eq!(t2_tools[0]["toolResult"]["success"], true);
    assert!(t2_tools[0]["toolResult"].get("error").is_none());

    assert_eq!(t2_tools[1]["status"], "cancelled");
    assert_eq!(t2_tools[1]["toolResult"]["success"], false);
    assert_eq!(t2_tools[1]["toolResult"]["error"], "tool execution cancelled");

    assert_eq!(t2_tools[2]["status"], "cancelled");
    assert_eq!(t2_tools[2]["toolResult"]["success"], false);
    assert_eq!(
        t2_tools[2]["toolResult"]["error"],
        "[blocked by hook] turn cancelled"
    );

    // Turn 3: 取消终态下未回包工具 -> cancelled 且无伪造 toolResult
    let t3_tools = turns[2]["modelRounds"][0]["toolItems"].as_array().unwrap();
    assert_eq!(t3_tools.len(), 1);
    assert_eq!(t3_tools[0]["status"], "cancelled");
    assert!(t3_tools[0].get("toolResult").is_none());

    // Turn 4: 错误终态下未回包工具 -> error 且无伪造 toolResult
    let t4_tools = turns[3]["modelRounds"][0]["toolItems"].as_array().unwrap();
    assert_eq!(t4_tools.len(), 1);
    assert_eq!(t4_tools[0]["status"], "error");
    assert!(t4_tools[0].get("toolResult").is_none());

    // Turn 5: 无回执进行中轮次的未回包工具 -> 保留 pending 且无伪造 toolResult
    assert_eq!(turns[4]["status"], "inprogress");
    let t5_tools = turns[4]["modelRounds"][0]["toolItems"].as_array().unwrap();
    assert_eq!(t5_tools.len(), 1);
    assert_eq!(t5_tools[0]["status"], "pending");
    assert!(t5_tools[0].get("toolResult").is_none());

    let _ = std::fs::remove_dir_all(dir);
}
