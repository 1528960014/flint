use super::*;
use axum::{routing::post, Json, Router};
use flint_kernel::session_tree::{CompactionReceipt, DisplayHint};
use tokio::sync::Notify;

async fn call(router: &DaemonRouter, bus: &DaemonEventBus, name: &str, req: Value) -> Value {
    let resp = router
        .dispatch(name, json!({"request":req}), bus.clone())
        .await;
    assert!(resp.error.is_none(), "{name}: {:?}", resp.error);
    resp.result.unwrap()
}

#[tokio::test]
async fn compact_rpc_cold_open_streams_privately_and_restores_card_without_renderer_save() {
    let base = std::env::temp_dir().join(format!("compact-rpc-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&base).unwrap();
    let cfg = Arc::new(ConfigStore::new(base.join("config/app.json")));
    let store = Arc::new(SessionStore::new(base.join("sessions")));
    let manager = Arc::new(DaemonKernelManager::new(
        base.clone(),
        cfg.clone(),
        Arc::new(WorkspaceStore::new(base.join("workspaces.json"))),
        store.clone(),
    ));
    let mut router = DaemonRouter::new();
    crate::sessions::register_session_commands(&mut router, store.clone());
    crate::chat_ai::register_chat_ai_commands(&mut router, cfg.clone(), store.clone());
    register_kernel_commands(&mut router, manager.clone());
    let bus = DaemonEventBus::new(64);

    let gate = Arc::new(Notify::new());
    let provider_gate = gate.clone();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = Router::new().route("/v1/chat/completions",post(move |Json(body): Json<Value>| {
        let ready = provider_gate.clone();
        async move {
            assert!(body.to_string().contains("preserve decision"));
            ready.notified().await;
            ([("content-type","text/event-stream")], concat!(
                "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"checkpoint from fixture\"},\"finish_reason\":null}]}\n\n",
                "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
                "data: [DONE]\n\n"))
        }
    }));
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    cfg.set_path(
        "ai",
        json!({"models":[{"id":"test","model_name":"test","provider":"openai-chat",
        "api_key":"test","base_url":format!("http://{addr}/v1"),"context_window":64000}],
        "compaction":{"threshold_tokens":11000,"keep_recent_tokens":1}}),
        &bus,
    )
    .await
    .unwrap();
    assert!(cfg
        .set_path("ai.compaction.reserve_tokens", json!(-1), &bus)
        .await
        .is_err());

    let sid = "compact-rpc";
    let mut req =
        json!({"sessionId":sid,"workspacePath":base.to_string_lossy(),"turnId":"requested-id"});
    let mut create = req.clone();
    create["config"] = json!({"modelName":"test","autoCompact":false});
    call(&router, &bus, "create_session", create).await;
    // Native log contains an earlier automatic cut. No frontend tool/turn files at all.
    let mut tree = SessionTree::open_or_create(
        base.join("kernel_sessions").join(sid).join("session.jsonl"),
        "ws",
        "standard",
    )
    .unwrap();
    let p = ProviderKind::OpenAiChat;
    let uid = tree
        .append_wire_item(
            Some("old-dialog".into()),
            p,
            json!({"role":"user","content":"task"}),
            Some(DisplayHint {
                role: Some("user".into()),
                preview: Some("task".into()),
                tool_name: None,
            }),
        )
        .unwrap();
    tree.append(
        Some("old-dialog".into()),
        SessionEntryKind::Compaction {
            summary: "first summary".into(),
            kept_from_entry_id: Some(uid),
            tokens_before: 20000,
            archive_ref: None,
            receipt: Some(CompactionReceipt {
                id: "cmp-old".into(),
                trigger: "threshold".into(),
                tokens_after: 500,
                context_window: 64000,
                turn_index: 0,
                duration_ms: 5,
                summary_source: "model".into(),
            }),
        },
    )
    .unwrap();
    tree.append_wire_item(
        Some("old-dialog".into()),
        p,
        json!({"role":"user","content":format!("preserve decision {}", "x".repeat(4000))}),
        None,
    )
    .unwrap();
    tree.append_wire_item(
        Some("old-dialog".into()),
        p,
        json!({"role":"assistant","content":"tail"}),
        None,
    )
    .unwrap();

    let mut rx = bus.subscribe();
    let accepted = call(&router, &bus, "compact_session", req.clone()).await;
    assert_eq!(accepted["turnId"], "requested-id");
    assert!(manager.is_session_busy(sid));
    assert!(manager.compact_session(sid, None).is_err());
    gate.notify_one();
    let mut events = Vec::new();
    tokio::time::timeout(std::time::Duration::from_secs(8), async {
        loop {
            let env = rx.recv().await.unwrap();
            let done = env.event == "agentic://dialog-turn-completed"
                || env.event == "agentic://dialog-turn-failed";
            events.push(env);
            if done {
                break;
            }
        }
    })
    .await
    .unwrap();
    let payload = |name: &str| &events.iter().find(|e| e.event == name).unwrap().payload;
    assert_eq!(
        payload("agentic://dialog-turn-started")["userMessageMetadata"]["kind"],
        "manual_compaction"
    );
    let start = payload("agentic://context-compression-started");
    assert_eq!(start["turnId"], "requested-id");
    assert_eq!(start["contextWindow"], 64000);
    assert_eq!(
        payload("agentic://context-compression-progress")["compressionId"],
        start["compressionId"]
    );
    let done = payload("agentic://context-compression-completed");
    assert_eq!(done["compressionCount"], 2);
    assert_eq!(done["compressionId"], start["compressionId"]);
    assert_eq!(done["summaryContent"], "checkpoint from fixture");
    assert!(!events.iter().any(|e| e.event == "agentic://text-chunk"));
    {
        let s = manager.sessions.get(sid).unwrap().clone();
        let s = s.lock().await;
        assert_eq!(s.config().compaction.threshold_tokens, Some(11000));
        assert!(!s.config().compaction.enabled);
    }
    assert_eq!(
        manager
            .compact_session(sid, Some("requested-id".into()))
            .unwrap(),
        ("requested-id".into(), true)
    );
    manager.close_session(sid);
    let view = call(&router, &bus, "restore_session_view", req.clone()).await;
    assert_eq!(
        view["currentContextUsage"]["inputTokens"],
        done["tokensAfter"]
    );
    assert_eq!(view["turns"][1]["kind"], "manual_compaction");
    req["targetStorageTurnIndex"] = json!(1);
    let window = call(&router, &bus, "load_session_turn_window", req.clone()).await;
    assert_eq!(window["status"], "ready");
    assert_eq!(window["compactionCount"], 2);
    assert_eq!(view["session"]["compactionCount"], 2);
    assert_eq!(
        window["turns"][1]["modelRounds"][0]["toolItems"][0]["toolResult"]["result"]
            ["summary_content"],
        done["summaryContent"]
    );
    let report = call(&router, &bus, "get_session_usage_report", req).await;
    assert_eq!(
        report["compression"],
        json!({"compactionCount":2,"manualCompactionCount":1,"automaticCompactionCount":1})
    );
    server.abort();
    let _ = fs::remove_dir_all(base);
}
