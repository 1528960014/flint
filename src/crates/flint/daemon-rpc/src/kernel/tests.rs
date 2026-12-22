use super::*;
use crate::system::AccountIdentityStore;

fn make_temp_base(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "flint-daemon-kernel-{label}-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let _ = fs::create_dir_all(&dir);
    dir
}

async fn seed_test_config(config_store: &ConfigStore, events: &DaemonEventBus) {
    let ai_cfg = json!({
        "models": [
            {
                "id": "gpt-primary",
                "name": "GPT Primary",
                "provider": "openai-responses",
                "model_name": "gpt-5.4",
                "base_url": "https://api.openai.com/v1",
                "api_key": "sk-test-openai",
                "enabled": true,
                "context_window": 200000,
                "max_tokens": 8192,
                "reasoning": { "default_preset": "high" }
            },
            {
                "id": "claude-sonnet",
                "name": "Claude Sonnet",
                "provider": "anthropic",
                "model_name": "claude-sonnet-4-5",
                "base_url": "https://api.anthropic.com",
                "api_key": "sk-test-anthropic",
                "enabled": true,
                "context_window": 200000
            },
            {
                "id": "gemini-pro",
                "name": "Gemini Pro",
                "provider": "gemini",
                "model_name": "gemini-2.5-pro",
                "base_url": "https://generativelanguage.googleapis.com/v1beta",
                "api_key": "sk-test-gemini",
                "enabled": true
            },
            {
                "id": "disabled-model",
                "name": "Disabled",
                "provider": "openai",
                "model_name": "gpt-disabled",
                "enabled": false
            }
        ],
        "default_models": {
            "primary": "gpt-primary",
            "fast": "claude-sonnet"
        },
        "providers": {
            "deepseek": {
                "provider": "openai-chat",
                "base_url": "https://api.deepseek.com/v1",
                "api_key": "sk-test-deepseek"
            }
        },
        "proxy": {
            "enabled": true,
            "url": "http://127.0.0.1:7890",
            "username": "alice"
        }
    });
    config_store.set_path("ai", ai_cfg, events).await.unwrap();
}

fn build_test_manager(base: &Path) -> (Arc<ConfigStore>, Arc<DaemonKernelManager>) {
    let config_store = Arc::new(ConfigStore::new(base.join("config").join("app.json")));
    let workspace_store = Arc::new(WorkspaceStore::new(base.join("workspaces.json")));
    let session_store = Arc::new(SessionStore::new(base.join("sessions")));
    let manager = Arc::new(DaemonKernelManager::new(
        base.to_path_buf(),
        Arc::clone(&config_store),
        workspace_store,
        session_store,
    ));
    (config_store, manager)
}

#[tokio::test]
async fn presets_discovery_returns_builtin_presets() {
    let base = make_temp_base("presets");
    let (_cfg, manager) = build_test_manager(&base);
    let mut router = DaemonRouter::new();
    register_kernel_commands(&mut router, manager);
    let events = DaemonEventBus::new(32);

    let resp = router
        .dispatch("flint_kernel_list_presets", json!({}), events)
        .await;
    assert!(resp.error.is_none(), "unexpected error: {:?}", resp.error);
    let presets: Vec<HarnessPresetInfo> =
        serde_json::from_value(resp.result.unwrap()).unwrap();
    let ids: Vec<&str> = presets.iter().map(|p| p.id.as_str()).collect();
    // Exactly the six full-scenario core modes, no retired extras.
    assert_eq!(
        ids,
        vec!["standard", "plan", "research", "review", "autopilot", "freehand"]
    );

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn retired_agent_types_map_onto_the_six_core_presets() {
    // Core modes stay identity-mapped.
    for core in ["standard", "plan", "research", "review", "autopilot", "freehand"] {
        assert_eq!(map_agent_type_to_preset(core), core);
    }
    // Aliases keep their existing targets.
    assert_eq!(map_agent_type_to_preset("claw"), "standard");
    assert_eq!(map_agent_type_to_preset("architect"), "plan");
    assert_eq!(map_agent_type_to_preset("goal"), "autopilot");
    // Retired modes map smoothly so old sessions and saved configs never break.
    assert_eq!(map_agent_type_to_preset("verify"), "autopilot");
    assert_eq!(map_agent_type_to_preset("flint:verify"), "autopilot");
    for retired in ["code", "ptc", "debug", "swarm", "orchestrate", "orchestrator", "creator"] {
        assert_eq!(
            map_agent_type_to_preset(retired),
            "standard",
            "retired mode `{retired}`"
        );
        assert_eq!(
            map_agent_type_to_preset(&format!("kernel:{retired}")),
            "standard",
            "retired mode `kernel:{retired}`"
        );
    }
    // Custom preset IDs pass through untouched.
    assert_eq!(map_agent_type_to_preset("rust-auditor"), "rust-auditor");
}

#[tokio::test]
async fn fresh_model_save_drives_first_standard_chat_over_http() {
    use axum::{routing::post, Json, Router};
    let base = make_temp_base("fresh-wire");
    let (store, manager) = build_test_manager(&base);
    assert!(!store.path().exists());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/v1", listener.local_addr().unwrap());
    let (tx, mut requests) = tokio::sync::mpsc::unbounded_channel();
    let app = Router::new().fallback(post(move |Json(body): Json<Value>| {
        tx.send(body).unwrap();
        async { Json(json!({"choices":[{"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]})) }
    }));
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut router = DaemonRouter::new();
    register_kernel_commands(&mut router, manager);
    crate::config::register_config_commands(&mut router, store.clone());
    let events = DaemonEventBus::new(128);
    let saved = router.dispatch("set_config", json!({"request":{
        "path":"ai.models", "expectedModels":[], "value":[{
            "id":"initial", "provider":"openai-chat", "model_name":"first-wire",
            "base_url":endpoint, "api_key":"local-fixture", "enabled":true,
            "capabilities":["text_chat"]
        }]
    }}), events.clone()).await;
    assert!(saved.error.is_none(), "{:?}", saved.error);
    let primary = store.get_path(Some("ai.default_models.primary")).await.unwrap();
    assert_eq!(primary, "initial");
    let mut rx = events.subscribe();
    let started = router.dispatch("start_dialog_turn", json!({"request":{
        "sessionId":"first-session", "workspacePath":base, "modelId":primary,
        "turnId":"first-turn", "agentType":"Standard", "userInput":"First wire check"
    }}), events.clone()).await;
    assert!(started.error.is_none(), "{:?}", started.error);
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            let event = rx.recv().await.unwrap();
            if event.payload["turnId"] != "first-turn" { continue; }
            assert_ne!(event.event, "agentic://dialog-turn-failed", "{}", event.payload);
            if event.event == "agentic://dialog-turn-completed" {
                assert_eq!(event.payload["finishReason"], "complete");
                break;
            }
        }
    }).await.expect("first chat did not complete");
    let body = requests.try_recv().unwrap();
    assert_eq!(body["model"], "first-wire");
    assert!(body["messages"].to_string().contains("First wire check"));
    server.abort();
    let _ = fs::remove_dir_all(base);
}

#[tokio::test]
async fn first_model_rpc_is_visible_to_live_and_reopened_chat_catalog() {
    let base = make_temp_base("fresh-chat");
    let path = base.join("config/app.json");
    let store = Arc::new(ConfigStore::new(path.clone()));
    let catalog = DaemonModelCatalog::new(store.clone());
    assert!(catalog.default_model_id().await.is_none());
    let mut router = DaemonRouter::new();
    crate::config::register_config_commands(&mut router, store);
    let response = router.dispatch("set_config", json!({"request": {
        "path":"ai.models", "expectedModels":[], "value":[{
            "id":"first", "provider":"openai-chat", "model_name":"fixture",
            "base_url":"http://127.0.0.1:9/v1", "api_key":"fixture-key",
            "enabled":true, "capabilities":["text_chat"]
        }]
    }}), DaemonEventBus::new(8)).await;
    assert!(response.error.is_none());
    for reader in [catalog, DaemonModelCatalog::new(Arc::new(ConfigStore::new(path)))] {
        assert_eq!(reader.default_model_id().await.as_deref(), Some("first"));
        let resolved = reader.resolve_model("primary").await.unwrap();
        assert_eq!(resolved.id, "first");
        assert_eq!(resolved.api_key.as_deref(), Some("fixture-key"));
    }
    fs::remove_dir_all(base).unwrap();
}

#[tokio::test]
async fn model_catalog_resolves_models_defaults_providers_and_proxy_from_config() {
    let base = make_temp_base("catalog");
    let config_store = Arc::new(ConfigStore::new(base.join("config").join("app.json")));
    let events = DaemonEventBus::new(32);
    seed_test_config(&config_store, &events).await;

    let catalog = DaemonModelCatalog::new(Arc::clone(&config_store));

    let listed = catalog.list_models().await;
    assert_eq!(listed.len(), 3, "disabled model must be filtered out");
    assert_eq!(
        catalog.default_model_id().await.as_deref(),
        Some("gpt-primary")
    );

    let primary = catalog.resolve_model("primary").await.unwrap();
    assert_eq!(primary.id, "gpt-primary");
    assert_eq!(primary.provider, ProviderKind::OpenAiResponses);
    assert_eq!(primary.api_key.as_deref(), Some("sk-test-openai"));
    assert_eq!(primary.default_reasoning_effort.as_deref(), Some("high"));
    assert_eq!(primary.proxy_url.as_deref(), Some("http://127.0.0.1:7890"));
    assert_eq!(primary.proxy_username.as_deref(), Some("alice"));

    let fast = catalog.resolve_model("fast").await.unwrap();
    assert_eq!(fast.id, "claude-sonnet");
    assert_eq!(fast.provider, ProviderKind::Anthropic);

    let gemini = catalog.resolve_model("gemini-2.5-pro").await.unwrap();
    assert_eq!(gemini.provider, ProviderKind::GeminiNative);

    let provider_model = catalog.resolve_model("deepseek/deepseek-reasoner").await.unwrap();
    assert_eq!(provider_model.provider, ProviderKind::OpenAiChat);
    assert_eq!(provider_model.model_name, "deepseek-reasoner");
    assert_eq!(provider_model.api_base, "https://api.deepseek.com/v1");
    assert_eq!(provider_model.api_key.as_deref(), Some("sk-test-deepseek"));

    assert!(catalog.resolve_model("disabled-model").await.is_none());
    assert!(catalog.resolve_model("nonexistent-model").await.is_none());

    assert_eq!(
        ProviderKind::from_catalog_provider("responses"),
        Some(ProviderKind::OpenAiResponses)
    );
    assert_eq!(
        ProviderKind::from_catalog_provider("claude"),
        Some(ProviderKind::Anthropic)
    );
    assert_eq!(
        ProviderKind::from_catalog_provider("google"),
        Some(ProviderKind::GeminiNative)
    );
    assert_eq!(
        ProviderKind::from_catalog_provider("openai"),
        Some(ProviderKind::OpenAiChat)
    );

    let _ = fs::remove_dir_all(&base);
}

#[tokio::test]
async fn kernel_session_lifecycle_open_tree_switch_preset_model_branch_and_list() {
    let base = make_temp_base("session-lifecycle");
    let workdir = base.join("repo");
    fs::create_dir_all(&workdir).unwrap();
    let (config_store, manager) = build_test_manager(&base);
    let events = DaemonEventBus::new(64);
    seed_test_config(&config_store, &events).await;

    let mut rx = events.subscribe();
    let mut router = DaemonRouter::new();
    register_kernel_commands(&mut router, Arc::clone(&manager));

    // 1. Open session
    let open_resp = router
        .dispatch(
            "flint_kernel_open_session",
            json!({
                "request": {
                    "sessionId": "sess-alpha",
                    "workspacePath": workdir.to_string_lossy(),
                    "presetId": "standard",
                    "modelId": "gpt-primary"
                }
            }),
            events.clone(),
        )
        .await;
    assert!(open_resp.error.is_none(), "{:?}", open_resp.error);
    let summary: KernelSessionSummary =
        serde_json::from_value(open_resp.result.unwrap()).unwrap();
    assert_eq!(summary.session_id, "sess-alpha");
    assert_eq!(summary.preset_id, "standard");
    assert_eq!(summary.model, "gpt-5.4");
    assert_eq!(summary.provider, "openai-responses");
    assert!(base
        .join("kernel_sessions")
        .join("sess-alpha")
        .join("session.jsonl")
        .is_file());

    // 2. Inspect tree
    let tree_resp = router
        .dispatch(
            "flint_kernel_get_tree",
            json!({ "request": { "sessionId": "sess-alpha" } }),
            events.clone(),
        )
        .await;
    assert!(tree_resp.error.is_none(), "{:?}", tree_resp.error);
    let tree_nodes: Vec<TreeNodeSummary> =
        serde_json::from_value(tree_resp.result.unwrap()).unwrap();
    assert!(!tree_nodes.is_empty());
    let root_id = tree_nodes[0].id.clone();

    // 3. Switch preset -> freehand
    let preset_resp = router
        .dispatch(
            "flint_kernel_switch_preset",
            json!({ "request": { "sessionId": "sess-alpha", "presetId": "freehand" } }),
            events.clone(),
        )
        .await;
    assert!(preset_resp.error.is_none(), "{:?}", preset_resp.error);
    let preset_summary: KernelSessionSummary =
        serde_json::from_value(preset_resp.result.unwrap()).unwrap();
    assert_eq!(preset_summary.preset_id, "freehand");

    // 4. Switch model -> claude-sonnet
    let model_resp = router
        .dispatch(
            "flint_kernel_switch_model",
            json!({ "request": { "sessionId": "sess-alpha", "modelId": "claude-sonnet" } }),
            events.clone(),
        )
        .await;
    assert!(model_resp.error.is_none(), "{:?}", model_resp.error);
    let model_summary: KernelSessionSummary =
        serde_json::from_value(model_resp.result.unwrap()).unwrap();
    assert_eq!(model_summary.model, "claude-sonnet-4-5");
    assert_eq!(model_summary.provider, "anthropic");

    // 5. Switch branch back to root
    let branch_resp = router
        .dispatch(
            "flint_kernel_switch_branch",
            json!({
                "request": {
                    "sessionId": "sess-alpha",
                    "targetEntryId": root_id,
                    "branchSummary": "rewind test"
                }
            }),
            events.clone(),
        )
        .await;
    assert!(branch_resp.error.is_none(), "{:?}", branch_resp.error);

    // 6. Steer, follow-up, cancel
    let steer_resp = router
        .dispatch(
            "flint_kernel_steer_turn",
            json!({ "request": { "sessionId": "sess-alpha", "text": "focus on tests" } }),
            events.clone(),
        )
        .await;
    assert!(steer_resp.error.is_none());
    assert!(steer_resp.result.unwrap().as_str().is_some_and(|s| !s.is_empty()));

    let followup_resp = router
        .dispatch(
            "flint_kernel_queue_follow_up",
            json!({ "request": { "sessionId": "sess-alpha", "text": "then summarize" } }),
            events.clone(),
        )
        .await;
    assert!(followup_resp.error.is_none());

    let cancel_resp = router
        .dispatch(
            "flint_kernel_cancel_turn",
            json!({ "request": { "sessionId": "sess-alpha" } }),
            events.clone(),
        )
        .await;
    assert!(cancel_resp.error.is_none());

    // 7. List sessions (live)
    let list_resp = router
        .dispatch("flint_kernel_list_sessions", json!({}), events.clone())
        .await;
    assert!(list_resp.error.is_none());
    let listed: Vec<KernelSessionSummary> =
        serde_json::from_value(list_resp.result.unwrap()).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].session_id, "sess-alpha");

    // 8. List sessions on a cold manager reads persisted JSONL from disk
    let (_cfg2, cold_manager) = build_test_manager(&base);
    let cold_listed = cold_manager.list_sessions().await;
    assert_eq!(cold_listed.len(), 1);
    assert_eq!(cold_listed[0].session_id, "sess-alpha");
    assert!(cold_listed[0].entry_count >= 2);

    // 9. Verify mode-switched and branch-switched events arrived on DaemonEventBus
    let mut emitted_names = Vec::new();
    while let Ok(env) = rx.try_recv() {
        emitted_names.push(env.event);
    }
    assert!(emitted_names.contains(&"flint-kernel://mode-switched".to_string()));
    assert!(emitted_names.contains(&"flint-kernel://branch-switched".to_string()));

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn event_bridge_translates_kernel_events_into_agentic_payloads_on_bus() {
    let bus = DaemonEventBus::new(64);
    let mut rx = bus.subscribe();
    let bridge = DaemonEventBridge::new("sess-bridge", bus);

    bridge.set_next_turn_metadata(TurnStartMetadata {
        user_input: "hello kernel".to_string(),
        workspace_path: Some("/repo".to_string()),
        workspace_id: Some("ws-1".to_string()),
        ..Default::default()
    });

    bridge.emit(KernelEvent::TurnStarted {
        manual_compaction: false,
        session_id: "sess-bridge".into(),
        turn_id: "turn-1".into(),
        turn_index: 1,
    });
    bridge.emit(KernelEvent::ModelRoundStarted {
        turn_id: "turn-1".into(),
        round_index: 1,
        model: "claude-sonnet-4-5".into(),
        provider: ProviderKind::Anthropic,
    });
    bridge.emit(KernelEvent::Stream(StreamEvent::ReasoningDelta(
        "thinking...".into(),
    )));
    bridge.emit(KernelEvent::Stream(StreamEvent::ReasoningPartDone));
    bridge.emit(KernelEvent::Stream(StreamEvent::TextDelta("answer".into())));
    bridge.emit(KernelEvent::ToolStarted {
        call_id: "call-1".into(),
        tool_name: "Read".into(),
        effective_tool_name: None,
        input: json!({ "path": "README.md" }),
        description: "Read README.md".into(),
    });
    bridge.emit(KernelEvent::ToolProgress {
        call_id: "call-1".into(),
        tool_name: "Read".into(),
        message: "reading".into(),
        percentage: Some(50.0),
    });
    bridge.emit(KernelEvent::ToolStreamChunk {
        call_id: "call-1".into(),
        tool_name: "Read".into(),
        data: json!({ "chunk": "line1" }),
    });
    bridge.emit(KernelEvent::ToolCompleted {
        call_id: "call-1".into(),
        tool_name: "Read".into(),
        effective_tool_name: None,
        duration_ms: 15,
        result_text: "ok".into(),
        structured_result: None,
        output_path: None,
        blocked: false,
        is_error: false,
    });
    bridge.emit(KernelEvent::UsageUpdated {
        model_config_id: Some("cfg-bridge".into()),
        reported_total_tokens: Some(125),
        cached_tokens_available: true,
        cache_write_tokens: 3,
        is_subagent: false,
        input_tokens: 100,
        cached_tokens: 40,
        output_tokens: 25,
        reasoning_tokens: 10,
        context_tokens: 125,
        context_window: Some(200_000),
        compression_threshold: Some(160_000),
        total_cost_usd: 0.001,
        cost_known: true,
    });
    bridge.emit(KernelEvent::SteeringInjected {
        steering_id: "steer-1".into(),
        text: "adjust plan".into(),
    });
    bridge.emit(KernelEvent::CompactionStarted {
        compression_id: "cmp-a".into(), context_window: 200_000,
        tokens_before: 180_000,
        reason: "auto".into(),
    });
    bridge.emit(KernelEvent::CompactionCompleted {
        tokens_before: 180_000,
        tokens_after_est: 40_000, summary: "summary".into(), count: 1,
        receipt: flint_kernel::session_tree::CompactionReceipt {
            id: "cmp-a".into(), trigger: "threshold".into(), turn_index: 0, context_window: 200_000,
            tokens_after: 40_000, summary_source: "model".into(), duration_ms: 1,
        },
    });
    bridge.emit(KernelEvent::BranchSwitched {
        new_leaf_id: "e_leaf".into(),
    });
    bridge.emit(KernelEvent::ModeSwitched {
        from_preset: "standard".into(),
        to_preset: "code".into(),
    });
    bridge.emit(KernelEvent::TurnCompleted {
        session_id: "sess-bridge".into(),
        turn_id: "turn-1".into(),
        status: "completed".into(),
        summary: "answer".into(),
    });

    let mut received = Vec::new();
    while let Ok(env) = rx.try_recv() {
        received.push(env);
    }
    let names: Vec<&str> = received.iter().map(|e| e.event.as_str()).collect();
    assert_eq!(
        names,
        vec![
            "agentic://dialog-turn-started",
            "agentic://session-state-changed",
            "agentic://model-round-started",
            "agentic://text-chunk",
            "agentic://text-chunk",
            "agentic://text-chunk",
            "agentic://tool-event",
            "agentic://tool-event",
            "agentic://tool-event",
            "agentic://tool-event",
            "agentic://token-usage-updated",
            "agentic://user-steering-injected",
            "agentic://context-compression-started",
            "agentic://context-compression-completed",
            "flint-kernel://branch-switched",
            "agentic://session-history-changed",
            "flint-kernel://mode-switched",
            "agentic://model-round-completed",
            "agentic://dialog-turn-completed",
            "agentic://session-state-changed",
            "agentic://session-history-changed",
        ]
    );
    assert_eq!(received[0].payload["userInput"], "hello kernel");
    assert_eq!(received[1].payload["newState"], "Processing");
    assert_eq!(received[3].payload["contentType"], "thinking");
    assert_eq!(received[4].payload["isThinkingEnd"], true);
    assert_eq!(received[5].payload["text"], "answer");
    assert_eq!(received[6].payload["toolEvent"]["event_type"], "Started");
    assert_eq!(received[9].payload["toolEvent"]["event_type"], "Completed");
    let cmp_started_id = received[12].payload["compressionId"]
        .as_str()
        .expect("compressionId on started");
    assert_eq!(
        received[13].payload["compressionId"].as_str(),
        Some(cmp_started_id)
    );
    assert_eq!(received[15].payload["settledTurnId"], Value::Null);
    assert_eq!(received[18].payload["success"], true);
    assert_eq!(received[18].payload["finishReason"], "complete");
    assert_eq!(received[19].payload["newState"], "Idle");
    assert_eq!(received[20].payload["settledTurnId"], "turn-1");
}

#[tokio::test]
async fn permission_broker_interactive_allow_deny_grants_and_user_input() {
    let base = make_temp_base("permissions");
    let (_cfg, manager) = build_test_manager(&base);
    let events = DaemonEventBus::new(64);
    let mut rx = events.subscribe();

    let mut router = DaemonRouter::new();
    register_kernel_commands(&mut router, Arc::clone(&manager));

    let publisher: RawEventPublisher = {
        let bus = events.clone();
        Arc::new(move |name, payload| bus.emit(name, payload))
    };
    let port = Arc::new(DaemonPermissionPort::new(
        "sess-perm",
        manager.permission_broker().clone(),
        Arc::clone(&publisher),
    ));

    // 1. Interactive allow via `confirm_tool_execution`
    let p1 = Arc::clone(&port);
    let auth_task = tokio::spawn(async move {
        p1.authorize(PermissionRequest {
            call_id: "call-allow".into(),
            tool_name: "ExecCommand".into(),
            description: "Run build".into(),
            intents: vec![PermissionIntent::ExecShell {
                command: "rm -rf target".into(),
                workdir: "/repo".into(),
            }],
            policy: BashPermissionPolicy::AlwaysAsk,
        })
        .await
    });

    tokio::task::yield_now().await;
    let pending_resp = router
        .dispatch(
            "get_pending_permission_requests",
            json!({ "request": { "sessionId": "sess-perm" } }),
            events.clone(),
        )
        .await;
    assert!(pending_resp.error.is_none());
    let pending_list = pending_resp.result.unwrap();
    assert_eq!(pending_list.as_array().unwrap().len(), 1);
    assert_eq!(pending_list[0]["requestId"], "call-allow");

    let confirm_resp = router
        .dispatch(
            "confirm_tool_execution",
            json!({ "request": { "toolCallId": "call-allow" } }),
            events.clone(),
        )
        .await;
    assert!(confirm_resp.error.is_none());
    assert_eq!(confirm_resp.result.unwrap()["resolved"], true);
    assert_eq!(auth_task.await.unwrap(), ApprovalDecision::Allow);

    // Verify expected permission events were emitted
    let mut event_names = HashSet::new();
    while let Ok(env) = rx.try_recv() {
        event_names.insert(env.event);
    }
    assert!(event_names.contains("flint://kernel-permission-requested"));
    assert!(event_names.contains("agentic://tool-confirmation-required"));
    assert!(event_names.contains("permission://event"));

    // 2. Interactive deny via `reject_tool_execution`
    let p2 = Arc::clone(&port);
    let deny_task = tokio::spawn(async move {
        p2.authorize(PermissionRequest {
            call_id: "call-deny".into(),
            tool_name: "Write".into(),
            description: "Overwrite file".into(),
            intents: vec![PermissionIntent::WritePath {
                path: "Cargo.toml".into(),
            }],
            policy: BashPermissionPolicy::AlwaysAsk,
        })
        .await
    });
    tokio::task::yield_now().await;
    let reject_resp = router
        .dispatch(
            "reject_tool_execution",
            json!({ "request": { "callId": "call-deny", "reason": "unsafe" } }),
            events.clone(),
        )
        .await;
    assert!(reject_resp.error.is_none());
    assert_eq!(
        deny_task.await.unwrap(),
        ApprovalDecision::Deny("unsafe".to_string())
    );

    // 2b. Interactive resolve via `flint_kernel_resolve_permission`
    let p2b = Arc::clone(&port);
    let kernel_resolve_task = tokio::spawn(async move {
        p2b.authorize(PermissionRequest {
            call_id: "call-kernel-resolve".into(),
            tool_name: "Delete".into(),
            description: "Delete temp file".into(),
            intents: vec![PermissionIntent::DeletePath {
                path: "tmp.log".into(),
            }],
            policy: BashPermissionPolicy::AlwaysAsk,
        })
        .await
    });
    tokio::task::yield_now().await;
    let kres_resp = router
        .dispatch(
            "flint_kernel_resolve_permission",
            json!({
                "request": {
                    "callId": "call-kernel-resolve",
                    "allow": true
                }
            }),
            events.clone(),
        )
        .await;
    assert!(kres_resp.error.is_none());
    assert_eq!(kres_resp.result, Some(Value::Bool(true)));
    assert_eq!(kernel_resolve_task.await.unwrap(), ApprovalDecision::Allow);

    // 3. Interactive `respond_to_permission_request` with reply = "always" creates grant
    let p3 = Arc::clone(&port);
    let always_task = tokio::spawn(async move {
        p3.authorize(PermissionRequest {
            call_id: "call-always".into(),
            tool_name: "Edit".into(),
            description: "Edit file".into(),
            intents: vec![PermissionIntent::WritePath {
                path: "src/main.rs".into(),
            }],
            policy: BashPermissionPolicy::AlwaysAsk,
        })
        .await
    });
    tokio::task::yield_now().await;
    let resp_always = router
        .dispatch(
            "respond_to_permission_request",
            json!({ "request": { "requestId": "call-always", "reply": "always" } }),
            events.clone(),
        )
        .await;
    assert!(resp_always.error.is_none());
    assert_eq!(always_task.await.unwrap(), ApprovalDecision::Allow);

    // Subsequent Edit call auto-allows without blocking thanks to the session grant!
    let auto_decision = port
        .authorize(PermissionRequest {
            call_id: "call-auto-via-grant".into(),
            tool_name: "Edit".into(),
            description: "Edit another file".into(),
            intents: vec![PermissionIntent::WritePath {
                path: "src/lib.rs".into(),
            }],
            policy: BashPermissionPolicy::AlwaysAsk,
        })
        .await;
    assert_eq!(auto_decision, ApprovalDecision::Allow);

    // 4. List, grant, revoke, and set_session_permission_mode
    let list_grants = router
        .dispatch(
            "list_session_permissions",
            json!({ "request": { "sessionId": "sess-perm" } }),
            events.clone(),
        )
        .await;
    assert_eq!(list_grants.result.unwrap()["grants"].as_array().unwrap().len(), 1);

    let revoke_resp = router
        .dispatch(
            "revoke_session_permission",
            json!({ "request": { "sessionId": "sess-perm", "toolName": "Edit" } }),
            events.clone(),
        )
        .await;
    assert_eq!(revoke_resp.result.unwrap()["revoked"], 1);

    let mode_resp = router
        .dispatch(
            "set_session_permission_mode",
            json!({ "request": { "sessionId": "sess-perm", "mode": "read_only" } }),
            events.clone(),
        )
        .await;
    assert_eq!(mode_resp.result.unwrap()["mode"], "read_only");

    let blocked_in_ro = port
        .authorize(PermissionRequest {
            call_id: "call-ro-write".into(),
            tool_name: "Write".into(),
            description: "Write in read-only".into(),
            intents: vec![PermissionIntent::WritePath {
                path: "foo.txt".into(),
            }],
            policy: BashPermissionPolicy::AutoApprove,
        })
        .await;
    assert!(matches!(blocked_in_ro, ApprovalDecision::Deny(_)));

    // 5. Interactive UserInputPort + submit_user_answer + interaction snapshot
    let user_port = Arc::new(DaemonUserInputPort::new(
        "sess-perm",
        manager.user_input_broker().clone(),
        publisher,
    ));
    let u1 = Arc::clone(&user_port);
    let q_task = tokio::spawn(async move {
        u1.ask_user(UserQuestionRequest {
            call_id: "q-1".into(),
            questions: vec![UserQuestionItem {
                question: "Proceed?".into(),
                options: Vec::new(),
                multi_select: false,
            }],
        })
        .await
    });
    tokio::task::yield_now().await;

    let snap = router
        .dispatch(
            "get_session_interaction_snapshot",
            json!({ "request": { "sessionId": "sess-perm" } }),
            events.clone(),
        )
        .await;
    assert_eq!(
        snap.result.unwrap()["userQuestions"]["questions"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    let ans_resp = router
        .dispatch(
            "submit_user_answer",
            json!({
                "request": {
                    "toolId": "q-1",
                    "answers": { "0": "yes" }
                }
            }),
            events.clone(),
        )
        .await;
    assert!(ans_resp.error.is_none());
    let q_out = q_task.await.unwrap().unwrap();
    assert!(!q_out.cancelled);
    assert_eq!(q_out.answers.get("0"), Some(&json!("yes")));

    let _ = fs::remove_dir_all(&base);
}

#[tokio::test]
async fn flowchat_session_model_mode_and_control_commands_work() {
    let base = make_temp_base("flowchat-controls");
    let workdir = base.join("ws");
    fs::create_dir_all(&workdir).unwrap();
    let (config_store, manager) = build_test_manager(&base);
    let events = DaemonEventBus::new(32);
    seed_test_config(&config_store, &events).await;

    let mut router = DaemonRouter::new();
    register_kernel_commands(&mut router, Arc::clone(&manager));

    // Pre-configure with an advertised ID; budget-based catalogs need not
    // contain the literal "medium". The ACK and the open must agree.
    let preset = manager
        .catalog
        .reasoning_preset_support("claude-sonnet")
        .await
        .supported_presets
        .unwrap()
        .into_iter()
        .find(|id| id != "off")
        .expect("advertised effort");
    let m1 = router
        .dispatch(
            "update_session_model_selection",
            json!({
                "request": {
                    "sessionId": "sess-fc",
                    "selection": {
                        "modelId": "claude-sonnet",
                        "reasoningPreset": preset
                    }
                }
            }),
            events.clone(),
        )
        .await;
    assert!(m1.error.is_none(), "{:?}", m1.error);
    assert_eq!(m1.result.unwrap()["reasoningPreset"], preset);

    let mode1 = router
        .dispatch(
            "update_session_mode",
            json!({ "request": { "sessionId": "sess-fc", "modeId": "research" } }),
            events.clone(),
        )
        .await;
    assert!(mode1.error.is_none(), "{:?}", mode1.error);

    // Open via ensure_coordinator_session -> picks up pre-configured model & mode!
    let ensured = router
        .dispatch(
            "ensure_coordinator_session",
            json!({
                "request": {
                    "sessionId": "sess-fc",
                    "workspacePath": workdir.to_string_lossy()
                }
            }),
            events.clone(),
        )
        .await;
    assert!(ensured.error.is_none(), "{:?}", ensured.error);
    let summary: KernelSessionSummary =
        serde_json::from_value(ensured.result.unwrap()).unwrap();
    assert_eq!(summary.preset_id, "research");
    assert_eq!(summary.model, "claude-sonnet-4-5");
    assert_eq!(summary.provider, "anthropic");

    let session = Arc::clone(manager.sessions.get("sess-fc").unwrap().value());
    assert_eq!(
        session.lock().await.config().reasoning_effort.as_deref(),
        Some(preset.as_str())
    );

    // Hot-swap model via update_session_model
    let m2 = router
        .dispatch(
            "update_session_model",
            json!({
                "request": {
                    "sessionId": "sess-fc",
                    "modelName": "gemini-pro"
                }
            }),
            events.clone(),
        )
        .await;
    assert!(m2.error.is_none(), "{:?}", m2.error);

    // Steer & cancel via FlowChat commands
    let steer = router
        .dispatch(
            "steer_dialog_turn",
            json!({
                "request": {
                    "sessionId": "sess-fc",
                    "dialogTurnId": "t-1",
                    "content": "switch approach"
                }
            }),
            events.clone(),
        )
        .await;
    assert!(steer.error.is_none(), "{:?}", steer.error);
    assert_eq!(steer.result.unwrap()["success"], true);

    let cancel = router
        .dispatch(
            "cancel_dialog_turn",
            json!({ "request": { "sessionId": "sess-fc", "dialogTurnId": "t-1" } }),
            events.clone(),
        )
        .await;
    assert!(cancel.error.is_none(), "{:?}", cancel.error);

    let interrupt = router
        .dispatch(
            "interrupt_dialog_turn",
            json!({ "request": { "sessionId": "sess-fc", "dialogTurnId": "t-1" } }),
            events.clone(),
        )
        .await;
    assert!(interrupt.error.is_none(), "{:?}", interrupt.error);

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn zero_command_collisions_with_all_other_daemon_packs() {
    let base = make_temp_base("no-collisions");
    let config_store = Arc::new(ConfigStore::new(base.join("config").join("app.json")));
    let workspace_store = Arc::new(WorkspaceStore::new(base.join("workspaces.json")));
    let session_store = Arc::new(SessionStore::new(base.join("sessions")));
    let identity_store = Arc::new(AccountIdentityStore::new(
        base.join("account_identity.json"),
    ));

    let mut existing_router = DaemonRouter::new();
    crate::register_bootstrap_commands(&mut existing_router, "1.0.12-test");
    crate::config::register_config_commands(&mut existing_router, Arc::clone(&config_store));
    crate::i18n::register_i18n_commands(&mut existing_router, Arc::clone(&config_store));
    crate::workspace::register_workspace_commands(
        &mut existing_router,
        Arc::clone(&workspace_store),
    );
    crate::filesystem::register_filesystem_commands(&mut existing_router);
    crate::git::register_git_commands_with_workspace_store(
        &mut existing_router,
        Some(Arc::clone(&workspace_store)),
    );
    crate::sessions::register_session_commands(&mut existing_router, Arc::clone(&session_store));
    crate::system::register_system_commands(&mut existing_router, identity_store);
    crate::terminal::register_terminal_commands(
        &mut existing_router,
        Arc::new(crate::terminal::TerminalManager::new()),
    );
    crate::extensions::register_extension_commands(
        &mut existing_router,
        Arc::new(crate::extensions::ExtensionsStore::new(
            base.clone(),
            Arc::clone(&config_store),
        )),
    );
    crate::flint_native::register_flint_native_commands(
        &mut existing_router,
        Arc::new(crate::flint_native::FlintNativeStore::new(base.clone())),
    );
    crate::ai_tools::register_ai_tools_commands(
        &mut existing_router,
        Arc::new(crate::ai_tools::AiToolsStore::new(
            base.clone(),
            Arc::clone(&config_store),
        )),
    );

    let manager = Arc::new(DaemonKernelManager::new(
        base.clone(),
        config_store,
        workspace_store,
        session_store,
    ));
    let mut kernel_router = DaemonRouter::new();
    register_kernel_commands(&mut kernel_router, manager);

    let existing: HashSet<String> = existing_router
        .registered_commands()
        .into_iter()
        .collect();
    let kernel_cmds: HashSet<String> = kernel_router
        .registered_commands()
        .into_iter()
        .collect();

    let collisions: Vec<String> = existing.intersection(&kernel_cmds).cloned().collect();
    assert!(
        collisions.is_empty(),
        "kernel.rs registered colliding commands: {collisions:?}"
    );
    assert_eq!(kernel_cmds.len(), 41);

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn retired_streams_require_snapshot_but_live_producers_keep_their_cursor() {
    let mut journals = KernelJournalDirectory::new();
    let live = journals.acquire("child");
    let retired = journals.acquire("retired").snapshot("retired").stream_id;
    for i in 0..3 * RECENT_REPLAY_JOURNALS {
        journals.acquire(&format!("short-{i}"));
    }
    assert!(Arc::ptr_eq(&live, &journals.acquire("child")));
    assert!(journals.lookup("retired").is_none());
    assert!(journals.known.len() <= RECENT_REPLAY_JOURNALS + 2);
    let fresh = journals.acquire("retired");
    assert_ne!(fresh.snapshot("retired").stream_id, retired);
    assert!(matches!(fresh.events_since("retired", &retired, 0), SessionEventBackfill::SnapshotRequired));
}

#[tokio::test]
async fn kernel_close_session_and_idle_lru_eviction_preserve_busy_sessions() {
    let base = make_temp_base("lru-evict");
    let workdir = base.join("ws");
    fs::create_dir_all(&workdir).unwrap();
    let (config_store, manager) = build_test_manager(&base);
    let events = DaemonEventBus::new(64);
    seed_test_config(&config_store, &events).await;

    // Open 35 sessions: session-00 will be made busy by holding a steering queue item,
    // so session-01 and session-02 (the oldest idle ones) must be evicted when cap=32 hits.
    for idx in 0..35 {
        let sid = format!("sess-lru-{idx:02}");
        manager
            .open_session(
                OpenKernelSessionRequest {
                    session_id: sid.clone(),
                    workspace_path: Some(workdir.to_string_lossy().into_owned()),
                    ..Default::default()
                },
                events.clone(),
            )
            .await
            .unwrap();

        manager.bridges.get(&sid).unwrap().emit_raw_event("agentic://text-chunk", json!({
            "sessionId": sid, "turnId": "turn", "roundId": "round", "text": "streamed"
        }));
        if idx == 0 {
            manager
                .steer_turn(&sid, "keep-busy".to_string(), Vec::new())
                .unwrap();
        }
    }

    // Busy session-00 must NEVER be evicted.
    assert!(manager.has_session("sess-lru-00"));
    assert!(manager.is_session_busy("sess-lru-00"));
    // Oldest non-busy sessions (01, 02) were evicted to keep idle count <= 32.
    assert!(!manager.has_session("sess-lru-01"));
    assert!(!manager.has_session("sess-lru-02"));
    assert!(manager.has_session("sess-lru-03"));
    assert!(manager.has_session("sess-lru-34"));
    assert_eq!(manager.sessions.len(), MAX_IDLE_CACHED_SESSIONS + 1);

    assert!(!manager.session_event_snapshot("sess-lru-00").events.is_empty());
    assert!(manager.event_journals.lock().unwrap().lookup("sess-lru-01").is_none());
    assert!(manager.session_event_snapshot("sess-lru-01").events.is_empty());

    // `list_sessions` still discovers evicted sessions persisted on disk via spawn_blocking.
    let listed = manager.list_sessions().await;
    assert_eq!(listed.len(), 35);

    // `close_session` evicts all in-memory maps for a session (even a busy one).
    assert!(manager.close_session("sess-lru-00"));
    assert!(!manager.has_session("sess-lru-00"));
    assert!(!manager.queues.contains_key("sess-lru-00"));
    assert!(!manager.bridges.contains_key("sess-lru-00"));
    assert!(!manager.close_session("sess-lru-00"));

    let _ = fs::remove_dir_all(&base);
}

#[tokio::test]
async fn kernel_rpc_permissions_mailbox_compact_cancel_and_subscribe_replay() {
    let base = make_temp_base("rpc-perm-replay");
    let workdir = base.join("ws");
    fs::create_dir_all(&workdir).unwrap();
    let (config_store, manager) = build_test_manager(&base);
    let events = DaemonEventBus::new(128);
    seed_test_config(&config_store, &events).await;

    let mut router = DaemonRouter::new();
    register_kernel_commands(&mut router, Arc::clone(&manager));

    // Open a session so compact_session & cancel_session can operate on it.
    let opened = router
        .dispatch(
            "flint_kernel_open_session",
            json!({
                "request": {
                    "sessionId": "sess-k",
                    "workspacePath": workdir.to_string_lossy()
                }
            }),
            events.clone(),
        )
        .await;
    assert!(opened.error.is_none());

    // `update_session_permission_mode`
    let mode_resp = router
        .dispatch(
            "update_session_permission_mode",
            json!({ "request": { "sessionId": "sess-k", "mode": "ask" } }),
            events.clone(),
        )
        .await;
    assert!(mode_resp.error.is_none());
    assert_eq!(mode_resp.result.unwrap()["mode"], "ask");

    // `grant_session_permission`
    let grant_resp = router
        .dispatch(
            "grant_session_permission",
            json!({
                "request": {
                    "sessionId": "sess-k",
                    "toolName": "Read",
                    "resourcePattern": "README.md",
                    "allow": true
                }
            }),
            events.clone(),
        )
        .await;
    assert!(grant_resp.error.is_none());
    assert_eq!(grant_resp.result.unwrap()["toolName"], "Read");

    // Spawn two pending permission requests + one user question.
    let perm_bus = events.clone();
    let port = DaemonPermissionPort::new(
        "sess-k",
        manager.permission_broker().clone(),
        Arc::new(move |ev, payload| perm_bus.emit(ev, payload)),
    );
    let perm_bus_other = events.clone();
    let other_port = DaemonPermissionPort::new(
        "sess-other",
        manager.permission_broker().clone(),
        Arc::new(move |ev, payload| perm_bus_other.emit(ev, payload)),
    );

    let p1 = tokio::spawn({
        let port = Arc::new(port);
        let port_a = Arc::clone(&port);
        async move {
            port_a
                .authorize(PermissionRequest {
                    call_id: "call-b1".to_string(),
                    tool_name: "Bash".to_string(),
                    description: "run cmd 1".to_string(),
                    intents: vec![PermissionIntent::ExecShell {
                        command: "echo 1".to_string(),
                        workdir: ".".to_string(),
                    }],
                    policy: BashPermissionPolicy::AlwaysAsk,
                })
                .await
        }
    });
    let p2 = tokio::spawn(async move {
        other_port
            .authorize(PermissionRequest {
                call_id: "call-other".to_string(),
                tool_name: "Write".to_string(),
                description: "write other".to_string(),
                intents: vec![PermissionIntent::WritePath {
                    path: "x.txt".to_string(),
                }],
                policy: BashPermissionPolicy::AlwaysAsk,
            })
            .await
    });

    let u_bus = events.clone();
    let user_port = DaemonUserInputPort::new(
        "sess-k",
        manager.user_input_broker().clone(),
        Arc::new(move |ev, payload| u_bus.emit(ev, payload)),
    );
    let q_task = tokio::spawn(async move {
        user_port
            .ask_user(UserQuestionRequest {
                call_id: "q-replay".to_string(),
                questions: vec![UserQuestionItem {
                    question: "Proceed?".to_string(),
                    options: Vec::new(),
                    multi_select: false,
                }],
            })
            .await
    });

    // Wait briefly for all three waiters to register.
    tokio::time::sleep(std::time::Duration::from_millis(30)).await;

    // `list_pending_permission_requests`
    let list_pending = router
        .dispatch(
            "list_pending_permission_requests",
            json!({ "request": { "sessionId": "sess-k" } }),
            events.clone(),
        )
        .await;
    assert_eq!(list_pending.result.unwrap().as_array().unwrap().len(), 1);

    // `get_session_interaction_mailbox`
    let mailbox = router
        .dispatch(
            "get_session_interaction_mailbox",
            json!({ "request": { "sessionId": "sess-k" } }),
            events.clone(),
        )
        .await
        .result
        .unwrap();
    assert_eq!(mailbox["permissions"]["requests"].as_array().unwrap().len(), 1);
    assert_eq!(mailbox["userQuestions"]["questions"].as_array().unwrap().len(), 1);
    assert!(manager.is_session_busy("  sess-other ")); // Permission only.
    assert!(!manager.is_session_busy("  missing "));

    // New subscriber reconnects after prompts were already issued -> `subscribe_permission_requests`
    // replays pending requests over the event bus.
    let mut reconnect_rx = events.subscribe();
    let sub_resp = router
        .dispatch(
            "subscribe_permission_requests",
            json!({ "request": { "sessionId": "sess-k" } }),
            events.clone(),
        )
        .await;
    assert!(sub_resp.error.is_none());
    assert_eq!(sub_resp.result, Some(Value::Null));

    let mut replayed = Vec::new();
    while let Ok(env) = reconnect_rx.try_recv() {
        replayed.push(env);
    }
    assert!(replayed.iter().any(|e| {
        e.event == "flint://kernel-permission-requested" && e.payload["callId"] == "call-b1"
    }));
    assert!(!replayed
        .iter()
        .any(|e| e.payload["callId"] == "call-other"));

    // `respond_permission` & `respond_permission_batch` & `submit_user_answers`
    let resp_one = router
        .dispatch(
            "respond_permission",
            json!({ "request": { "requestId": "call-b1", "allow": true } }),
            events.clone(),
        )
        .await;
    assert_eq!(resp_one.result.unwrap()["resolved"], true);
    assert!(matches!(p1.await.unwrap(), ApprovalDecision::Allow));

    let resp_batch = router
        .dispatch(
            "respond_permission_batch",
            json!({ "request": { "requestId": "call-other", "reply": "once" } }),
            events.clone(),
        )
        .await;
    let batch_ids: Vec<String> = serde_json::from_value(resp_batch.result.unwrap()).unwrap();
    assert_eq!(batch_ids, vec!["call-other"]);
    assert!(matches!(p2.await.unwrap(), ApprovalDecision::Allow));
    assert!(manager.is_session_busy(" sess-k ")); // Question only.
    assert!(manager.is_session_busy(" "));

    let ans = router
        .dispatch(
            "submit_user_answers",
            json!({ "request": { "toolId": "q-replay", "answers": { "0": "yes" } } }),
            events.clone(),
        )
        .await;
    assert_eq!(ans.result.unwrap()["resolved"], true);
    assert!(!q_task.await.unwrap().unwrap().cancelled);
    assert!(!manager.is_session_busy(" "));

    // `compact_session` & `cancel_session`
    let compact = router
        .dispatch(
            "compact_session",
            json!({ "request": { "sessionId": "sess-k" } }),
            events.clone(),
        )
        .await;
    assert!(compact.error.is_none(), "{:?}", compact.error);
    assert_eq!(compact.result.unwrap()["success"], true);

    let cancel = router
        .dispatch(
            "cancel_session",
            json!({ "request": { "sessionId": "sess-k" } }),
            events,
        )
        .await;
    assert!(cancel.error.is_none());
    assert!(cancel.result.unwrap().get("cancelled").is_some());

    let _ = fs::remove_dir_all(&base);
}

#[tokio::test]
async fn ssh_remote_session_refuses_local_workspace_execution() {
    let base = std::env::temp_dir().join(format!(
        "flint-daemon-kernel-ssh-guard-{}-{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let config_store = Arc::new(ConfigStore::new(base.join("app.json")));
    let ws_store = Arc::new(WorkspaceStore::new(base.join("ws.json")));
    let session_store = Arc::new(SessionStore::new(base.join("sessions")));
    let manager = Arc::new(DaemonKernelManager::new(
        base.clone(),
        config_store,
        ws_store,
        session_store,
    ));
    let events = DaemonEventBus::new(8);

    let err = manager
        .open_session(
            OpenKernelSessionRequest {
                session_id: "sess-ssh-1".to_string(),
                workspace_path: Some("/home/dev/remote-repo".to_string()),
                workspace_id: None,
                remote_connection_id: Some("ssh-dev@devbox-01".to_string()),
                preset_id: None,
                model_id: None,
                reasoning_effort: None,
                service_tier: None,
                permission_policy: None,
                assistant_id: None,
                is_assistant_workspace: None,
                inject_chief_context: None,
                legacy_session_dir: None,
            },
            events,
        )
        .await
        .expect_err("SSH remote session must not execute against LocalWorkspacePort");
    assert!(err.contains("refusing local execution"));

    // open_remote_workspace need not create a main WorkspaceStore record.
    // Losing connectionId at restore, or supplying a different id with the
    // same root, must not convert that remote workspace into a local port.
    fs::create_dir_all(&base).unwrap();
    fs::write(base.join("workspace_ext_state.json"), json!({
        "remoteWorkspaces":{"remote-1":{"id":"remote-1","rootPath":"/srv/project","connectionId":"ssh-a"}}
    }).to_string()).unwrap();
    for (id, root) in [
        (Some("remote-1"), None),
        (Some("wrong-id"), Some("/srv/project")),
        (None, Some("/srv/project/child")),
    ] {
        let req = OpenKernelSessionRequest {
            session_id: "lost-connection-id".into(),
            workspace_id: id.map(str::to_owned),
            workspace_path: root.map(str::to_owned),
            ..Default::default()
        };
        let err = manager
            .open_session(req, DaemonEventBus::new(4))
            .await
            .unwrap_err();
        assert!(err.contains("refusing local execution"), "{err}");
    }
    assert!(!manager.has_session("lost-connection-id"));
    fs::remove_file(base.join("workspace_ext_state.json")).unwrap();
    fs::write(base.join("remote_workspaces.json"), json!({
        "entries":[{"workspaceId":"legacy-id","remotePath":"/other","connectionId":"disconnected"}]
    }).to_string()).unwrap();
    let err = manager
        .open_session(
            OpenKernelSessionRequest {
                session_id: "legacy-offline".into(),
                workspace_id: Some("legacy-id".into()),
                ..Default::default()
            },
            DaemonEventBus::new(4),
        )
        .await
        .unwrap_err();
    assert!(err.contains("refusing local execution"));
    assert!(!manager.has_session("legacy-offline"));

    // Check the wire boundary, too: the narrower native DTOs do not have
    // a remoteSshHost field. These must reject before opening/reusing a port.
    let mut router = DaemonRouter::new();
    register_kernel_commands(&mut router, manager.clone());
    for cmd in [
        "flint_kernel_open_session",
        "flint_kernel_submit_turn",
        "flint_kernel_queue_follow_up",
        "flint_kernel_steer_turn",
        "start_dialog_turn",
        "steer_dialog_turn",
        "compact_session",
        "ensure_coordinator_session",
    ] {
        let result = router
            .dispatch(
                cmd,
                json!({"request":{"sessionId":"only-ssh-host","remoteSshHost":"test.invalid",
                "userInput":"hello","text":"hello"}}),
                DaemonEventBus::new(4),
            )
            .await;
        assert!(
            result
                .error
                .unwrap()
                .message
                .contains("refusing local execution"),
            "{cmd}"
        );
    }
    assert!(!manager.has_session("only-ssh-host"));

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn event_bridge_enforces_canonical_session_id_and_zero_based_turn_index() {
    let captured: Arc<StdMutex<Vec<(String, Value)>>> = Arc::new(StdMutex::new(Vec::new()));
    let captured_clone = Arc::clone(&captured);
    let publisher: RawEventPublisher = Arc::new(move |name, payload| {
        captured_clone
            .lock()
            .unwrap()
            .push((name.to_string(), payload));
    });
    let bridge = DaemonEventBridge::with_publisher("flowchat-session-canonical", publisher);
    bridge.set_next_turn_metadata(TurnStartMetadata {
        user_input: "hello".to_string(),
        original_user_input: Some("hello".to_string()),
        user_message_metadata: None,
        workspace_path: None,
        workspace_id: None,
        remote_connection_id: None,
    });
    bridge.emit(KernelEvent::TurnStarted {
        manual_compaction: false,
        session_id: "internal-random-uuid-that-must-not-leak".to_string(),
        turn_id: "dialog_custom_turn_1".to_string(),
        turn_index: 1,
    });
    bridge.emit(KernelEvent::ModelRoundStarted {
        turn_id: "dialog_custom_turn_1".to_string(),
        round_index: 1,
        model: "deepseek-v4.1-flash".to_string(),
        provider: ProviderKind::OpenAiChat,
    });
    bridge.emit(KernelEvent::TurnCompleted {
        session_id: "internal-random-uuid-that-must-not-leak".to_string(),
        turn_id: "dialog_custom_turn_1".to_string(),
        status: "completed".to_string(),
        summary: "ok".to_string(),
    });

    let events = captured.lock().unwrap();
    assert_eq!(events.len(), 7);
    assert_eq!(events[0].0, "agentic://dialog-turn-started");
    assert_eq!(events[0].1["sessionId"], "flowchat-session-canonical");
    assert_eq!(events[0].1["turnId"], "dialog_custom_turn_1");
    assert_eq!(events[0].1["turnIndex"], 0);
    assert_eq!(events[1].0, "agentic://session-state-changed");
    assert_eq!(events[1].1["newState"], "Processing");
    assert_eq!(events[2].0, "agentic://model-round-started");
    assert_eq!(events[2].1["sessionId"], "flowchat-session-canonical");
    assert_eq!(events[3].0, "agentic://model-round-completed");
    assert_eq!(events[3].1["sessionId"], "flowchat-session-canonical");
    assert_eq!(events[4].0, "agentic://dialog-turn-completed");
    assert_eq!(events[4].1["sessionId"], "flowchat-session-canonical");
    assert_eq!(events[4].1["turnId"], "dialog_custom_turn_1");
    assert_eq!(events[4].1["finishReason"], "complete");
    assert_eq!(events[4].1["finalText"], "ok");
    assert_eq!(events[5].0, "agentic://session-state-changed");
    assert_eq!(events[5].1["newState"], "Idle");
    assert_eq!(events[6].0, "agentic://session-history-changed");
    assert_eq!(events[6].1["settledTurnId"], "dialog_custom_turn_1");
    assert_eq!(bridge.active_turn_id(), None);
}

fn capture_failed_events(log: &Arc<StdMutex<Vec<(String, Value)>>>) -> Vec<Value> {
    log.lock()
        .unwrap()
        .iter()
        .filter(|(name, _)| name == "agentic://dialog-turn-failed")
        .map(|(_, payload)| payload.clone())
        .collect()
}

#[test]
fn dialog_turn_failed_carries_bound_user_input_on_first_packet_failure() {
    let captured: Arc<StdMutex<Vec<(String, Value)>>> = Arc::new(StdMutex::new(Vec::new()));
    let captured_clone = Arc::clone(&captured);
    let publisher: RawEventPublisher = Arc::new(move |name, payload| {
        captured_clone
            .lock()
            .unwrap()
            .push((name.to_string(), payload));
    });
    let bridge = Arc::new(DaemonEventBridge::with_publisher("flowchat-failed-1", publisher));
    bridge.set_next_turn_metadata(TurnStartMetadata {
        user_input: "帮我查一下天气".to_string(),
        user_message_metadata: Some(json!({ "kind": "btw" })),
        ..Default::default()
    });
    let _pending = bridge.begin_pending_turn(Some("turn-first-packet"));

    // 0-round first-packet failure: the kernel settles the turn without TurnStarted.
    bridge.emit(KernelEvent::TurnCompleted {
        session_id: "kernel-internal".to_string(),
        turn_id: "turn-first-packet".to_string(),
        status: "error".to_string(),
        summary: "tls handshake eof".to_string(),
    });

    let failed = capture_failed_events(&captured);
    assert_eq!(failed.len(), 1);
    assert_eq!(failed[0]["userInput"], "帮我查一下天气");
    assert_eq!(failed[0]["userMessageMetadata"]["kind"], "btw");
    assert!(failed[0].get("originalUserInput").is_none());
}

#[test]
fn dialog_turn_failed_after_start_carries_snapshotted_user_input() {
    let captured: Arc<StdMutex<Vec<(String, Value)>>> = Arc::new(StdMutex::new(Vec::new()));
    let captured_clone = Arc::clone(&captured);
    let publisher: RawEventPublisher = Arc::new(move |name, payload| {
        captured_clone
            .lock()
            .unwrap()
            .push((name.to_string(), payload));
    });
    let bridge = Arc::new(DaemonEventBridge::with_publisher("flowchat-failed-2", publisher));
    bridge.set_next_turn_metadata(TurnStartMetadata {
        user_input: "second prompt".to_string(),
        original_user_input: Some(" second prompt ".to_string()),
        ..Default::default()
    });
    let _pending = bridge.begin_pending_turn(Some("turn-live"));
    bridge.emit(KernelEvent::TurnStarted {
        manual_compaction: false,
        session_id: "kernel-internal".to_string(),
        turn_id: "turn-live".to_string(),
        turn_index: 1,
    });
    bridge.emit(KernelEvent::TurnCompleted {
        session_id: "kernel-internal".to_string(),
        turn_id: "turn-live".to_string(),
        status: "error".to_string(),
        summary: "boom".to_string(),
    });

    let failed = capture_failed_events(&captured);
    assert_eq!(failed.len(), 1);
    assert_eq!(failed[0]["userInput"], "second prompt");
    assert_eq!(failed[0]["originalUserInput"], " second prompt ");
}

#[test]
fn dialog_turn_failed_does_not_misattribute_a_queued_turns_input() {
    let captured: Arc<StdMutex<Vec<(String, Value)>>> = Arc::new(StdMutex::new(Vec::new()));
    let captured_clone = Arc::clone(&captured);
    let publisher: RawEventPublisher = Arc::new(move |name, payload| {
        captured_clone
            .lock()
            .unwrap()
            .push((name.to_string(), payload));
    });
    let bridge = Arc::new(DaemonEventBridge::with_publisher("flowchat-failed-3", publisher));
    // turn-queued runs first with no admission metadata; a later turn is queued
    // behind it carrying its own prompt.
    let _pending_first = bridge.begin_pending_turn(Some("turn-queued"));
    bridge.set_next_turn_metadata(TurnStartMetadata {
        user_input: "queued prompt".to_string(),
        ..Default::default()
    });
    let _pending_second = bridge.begin_pending_turn(Some("turn-second"));

    bridge.emit(KernelEvent::TurnCompleted {
        session_id: "kernel-internal".to_string(),
        turn_id: "turn-queued".to_string(),
        status: "error".to_string(),
        summary: "stuck before start".to_string(),
    });
    // The queued turn's own failure must still carry its own input.
    bridge.emit(KernelEvent::TurnCompleted {
        session_id: "kernel-internal".to_string(),
        turn_id: "turn-second".to_string(),
        status: "error".to_string(),
        summary: "also failed".to_string(),
    });

    let failed = capture_failed_events(&captured);
    assert_eq!(failed.len(), 2);
    // No input was bound to the first turn: omit the field instead of leaking
    // the queued turn's prompt onto its event.
    assert!(failed[0].get("userInput").is_none());
    assert_eq!(failed[1]["userInput"], "queued prompt");
}

#[test]
fn dialog_turn_failed_falls_back_to_unbound_child_bridge_metadata() {
    let captured: Arc<StdMutex<Vec<(String, Value)>>> = Arc::new(StdMutex::new(Vec::new()));
    let captured_clone = Arc::clone(&captured);
    let publisher: RawEventPublisher = Arc::new(move |name, payload| {
        captured_clone
            .lock()
            .unwrap()
            .push((name.to_string(), payload));
    });
    let bridge = Arc::new(DaemonEventBridge::with_publisher("flowchat-failed-4", publisher));
    // Child bridges set admission metadata without going through begin_pending_turn.
    bridge.set_next_turn_metadata(TurnStartMetadata {
        user_input: "child prompt".to_string(),
        ..Default::default()
    });

    bridge.emit(KernelEvent::TurnCompleted {
        session_id: "kernel-internal".to_string(),
        turn_id: "turn-child".to_string(),
        status: "error".to_string(),
        summary: "failed before start".to_string(),
    });

    let failed = capture_failed_events(&captured);
    assert_eq!(failed.len(), 1);
    assert_eq!(failed[0]["userInput"], "child prompt");
}

#[test]
fn bridge_preserves_spec_names_and_normalizes_deferred_exec_once() {
    let captured = Arc::new(StdMutex::new(Vec::new()));
    let sink = Arc::clone(&captured);
    let bridge = DaemonEventBridge::with_publisher("mapping", Arc::new(move |name, payload| {
        if name == "agentic://tool-event" {
            sink.lock().unwrap().push(payload["toolEvent"].clone());
        }
    }));
    let spec = json!({"names":["WebFetch","Search"]});
    for (id, name, effective, input) in [
        ("spec", "GetToolSpec", None, spec.clone()),
        ("raw", "CallDeferredTool", Some("ExecCommand"), json!({"command":"pwd"})),
        ("wrapped", "CallDeferredTool", Some("ExecCommand"),
            json!({"tool_name":"ExecCommand","args":{"cmd":"pwd","command":"pwd"}})),
    ] {
        bridge.emit(KernelEvent::ToolStarted {
            call_id: id.into(),
            tool_name: name.into(),
            effective_tool_name: effective.map(str::to_owned),
            input,
            description: name.into(),
        });
    }
    let events = captured.lock().unwrap();
    assert_eq!(events.len(), 3);
    assert_eq!(events[0]["params"], spec);
    for event in &events[1..] {
        assert_eq!(event["params"], json!({"tool_name":"ExecCommand","args":{"cmd":"pwd"}}));
    }
}

#[test]
fn deferred_tool_wrapping_exec_cmd_mirror_retry_and_journal_backfill() {
    let captured: Arc<StdMutex<Vec<(String, Value)>>> = Arc::new(StdMutex::new(Vec::new()));
    let captured_clone = Arc::clone(&captured);
    let publisher: RawEventPublisher = Arc::new(move |name, payload| {
        captured_clone
            .lock()
            .unwrap()
            .push((name.to_string(), payload));
    });
    let journal = Arc::new(
        openbitfun_agent_runtime::session_event_journal::SessionEventJournal::new(),
    );
    let bridge = DaemonEventBridge::with_publisher_and_journal(
        "sess-journal",
        publisher,
        Arc::clone(&journal),
    );

    bridge.emit(KernelEvent::TurnStarted {
        manual_compaction: false,
        session_id: "sess-journal".into(),
        turn_id: "t-1".into(),
        turn_index: 1,
    });
    bridge.emit(KernelEvent::ModelRoundStarted {
        turn_id: "t-1".into(),
        round_index: 1,
        model: "claude-sonnet-4-5".into(),
        provider: ProviderKind::Anthropic,
    });
    bridge.emit(KernelEvent::Retry {
        reason: "429 Too Many Requests".into(),
        status: Some(429),
        wait_s: 1.5,
        attempt: 1,
        max_retries: Some(3),
        layer: "request".into(),
    });
    bridge.emit(KernelEvent::Stream(StreamEvent::ReasoningDelta(
        "checking".into(),
    )));
    bridge.emit(KernelEvent::Stream(StreamEvent::ReasoningPartDone));
    bridge.emit(KernelEvent::ToolStarted {
        call_id: "c-exec".into(),
        tool_name: "ExecCommand".into(),
        effective_tool_name: None,
        input: json!({ "command": "ls -la", "description": "List files" }),
        description: "List files".into(),
    });
    bridge.emit(KernelEvent::ToolCompleted {
        call_id: "c-exec".into(),
        tool_name: "ExecCommand".into(),
        effective_tool_name: None,
        duration_ms: 42,
        result_text: "exit 1".into(),
        structured_result: None,
        output_path: None,
        blocked: false,
        is_error: true,
    });
    bridge.emit(KernelEvent::ToolStarted {
        call_id: "c-def".into(),
        tool_name: "CallDeferredTool".into(),
        effective_tool_name: Some("mcp__github__search".into()),
        input: json!({ "query": "flint" }),
        description: "Search GitHub".into(),
    });
    bridge.emit(KernelEvent::ToolProgress {
        call_id: "c-def".into(),
        tool_name: "mcp__github__search".into(),
        message: "searching".into(),
        percentage: Some(50.0),
    });
    bridge.emit(KernelEvent::ToolCompleted {
        call_id: "c-def".into(),
        tool_name: "CallDeferredTool".into(),
        effective_tool_name: Some("mcp__github__search".into()),
        duration_ms: 10,
        result_text: "[permission denied] user declined".into(),
        structured_result: None,
        output_path: None,
        blocked: true,
        is_error: true,
    });

    let events = captured.lock().unwrap();
    let retry_ev = events
        .iter()
        .find(|(n, _)| n == "agentic://model-round-attempt-superseded")
        .expect("Retry must map to model-round-attempt-superseded");
    assert_eq!(retry_ev.1["diagnostic"]["attemptIndex"], 1);
    assert_eq!(retry_ev.1["diagnostic"]["category"], "rate_limit");

    let exec_started = events
        .iter()
        .find(|(n, p)| n == "agentic://tool-event" && p["toolEvent"]["tool_id"] == "c-exec" && p["toolEvent"]["event_type"] == "Started")
        .unwrap();
    assert_eq!(exec_started.1["toolEvent"]["params"],
        json!({"cmd":"ls -la", "description":"List files"}));

    let exec_failed = events
        .iter()
        .find(|(n, p)| n == "agentic://tool-event" && p["toolEvent"]["tool_id"] == "c-exec" && p["toolEvent"]["event_type"] == "Failed")
        .unwrap();
    assert_eq!(exec_failed.1["toolEvent"]["duration_ms"], 42);

    let def_started = events
        .iter()
        .find(|(n, p)| n == "agentic://tool-event" && p["toolEvent"]["tool_id"] == "c-def" && p["toolEvent"]["event_type"] == "Started")
        .unwrap();
    assert_eq!(def_started.1["toolEvent"]["tool_name"], "CallDeferredTool");
    assert_eq!(
        def_started.1["toolEvent"]["params"]["tool_name"],
        "mcp__github__search"
    );
    assert_eq!(def_started.1["toolEvent"]["params"]["args"]["query"], "flint");

    let def_progress = events
        .iter()
        .find(|(n, p)| n == "agentic://tool-event" && p["toolEvent"]["tool_id"] == "c-def" && p["toolEvent"]["event_type"] == "Progress")
        .unwrap();
    assert_eq!(def_progress.1["toolEvent"]["tool_name"], "CallDeferredTool");
    assert_eq!(
        def_progress.1["toolEvent"]["effective_tool_name"],
        "mcp__github__search"
    );

    let def_rejected = events
        .iter()
        .find(|(n, p)| n == "agentic://tool-event" && p["toolEvent"]["tool_id"] == "c-def" && p["toolEvent"]["event_type"] == "Rejected")
        .unwrap();
    assert_eq!(
        def_rejected.1["toolEvent"]["reason"],
        "[permission denied] user declined"
    );

    // Journal snapshot must preserve ThinkingChunk & ToolEvent for mid-turn reattach.
    let snap = journal.snapshot("sess-journal");
    assert!(snap
        .events
        .iter()
        .any(|e| matches!(e, openbitfun_events::AgenticEvent::ThinkingChunk { .. })));
    assert!(snap
        .events
        .iter()
        .any(|e| matches!(e, openbitfun_events::AgenticEvent::ToolEvent { .. })));
}

#[tokio::test]
async fn permission_port_wires_round_id_and_resolve_batch_handles_all_replies() {
    let events = DaemonEventBus::new(64);
    let publisher: RawEventPublisher = {
        let bus = events.clone();
        Arc::new(move |name, payload| bus.emit(name, payload))
    };
    let bridge = Arc::new(DaemonEventBridge::with_publisher(
        "sess-batch",
        Arc::clone(&publisher),
    ));
    bridge.emit(KernelEvent::TurnStarted {
        manual_compaction: false,
        session_id: "sess-batch".into(),
        turn_id: "t-batch".into(),
        turn_index: 1,
    });
    bridge.emit(KernelEvent::ModelRoundStarted {
        turn_id: "t-batch".into(),
        round_index: 1,
        model: "gpt-5".into(),
        provider: ProviderKind::OpenAiResponses,
    });

    let broker = DaemonPermissionBroker::new();
    let port = Arc::new(
        DaemonPermissionPort::new("sess-batch", broker.clone(), publisher)
            .with_event_bridge(Arc::clone(&bridge))
            .with_project_id("ws-proj-1"),
    );

    let p1 = {
        let port = Arc::clone(&port);
        tokio::spawn(async move {
            port.authorize(PermissionRequest {
                call_id: "b-1".into(),
                tool_name: "Write".into(),
                description: "write a".into(),
                intents: vec![PermissionIntent::WritePath { path: "a.rs".into() }],
                policy: BashPermissionPolicy::AlwaysAsk,
            })
            .await
        })
    };
    let p2 = {
        let port = Arc::clone(&port);
        tokio::spawn(async move {
            port.authorize(PermissionRequest {
                call_id: "b-2".into(),
                tool_name: "ExecCommand".into(),
                description: "run test".into(),
                intents: vec![PermissionIntent::ExecShell {
                    command: "cargo test".into(),
                    workdir: ".".into(),
                }],
                policy: BashPermissionPolicy::AlwaysAsk,
            })
            .await
        })
    };

    tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    let pending = broker.pending_requests(Some("sess-batch"));
    assert_eq!(pending.len(), 2);
    assert_eq!(pending[0]["roundId"], "t-batch_r1");
    assert_eq!(pending[0]["projectId"], "ws-proj-1");

    // Batch "reject" resolves both requests in the same (session_id, round_id) batch!
    let resolved_ids = broker.resolve_batch("b-1", "reject", Some("nope".into()));
    assert_eq!(resolved_ids, vec!["b-1", "b-2"]);
    assert_eq!(p1.await.unwrap(), ApprovalDecision::Deny("nope".into()));
    assert_eq!(p2.await.unwrap(), ApprovalDecision::Deny("nope".into()));
}

#[tokio::test]
async fn user_input_manager_fallback_and_snake_case_waiting_event_work() {
    let base = make_temp_base("uim-fallback");
    let (_cfg, manager) = build_test_manager(&base);
    let events = DaemonEventBus::new(32);
    let mut rx = events.subscribe();
    let mut router = DaemonRouter::new();
    register_kernel_commands(&mut router, Arc::clone(&manager));

    // 1. DaemonUserInputPort emits snake_case `session_id` and `tool_id` on waiting event.
    let bus_clone = events.clone();
    let uport = Arc::new(DaemonUserInputPort::new(
        "sess-snake",
        manager.user_input_broker().clone(),
        Arc::new(move |ev, payload| bus_clone.emit(ev, payload)),
    ));
    let uport_c = Arc::clone(&uport);
    let ask_task = tokio::spawn(async move {
        uport_c
            .ask_user(UserQuestionRequest {
                call_id: "q-snake".into(),
                questions: vec![],
            })
            .await
    });
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    let mut saw_snake = false;
    while let Ok(env) = rx.try_recv() {
        if env.event == "backend-event-toolawaitinguserinput" {
            assert_eq!(env.payload["session_id"], "sess-snake");
            assert_eq!(env.payload["tool_id"], "q-snake");
            saw_snake = true;
        }
    }
    assert!(saw_snake);
    manager.user_input_broker().cancel_session_pending("sess-snake");
    let _ = ask_task.await;

    // 2. Fallback to global `get_user_input_manager()` for ACP elicitations.
    let uim = openbitfun_core::service::host_bridges::user_input_manager::get_user_input_manager();
    let (tx, rx_ans) = oneshot::channel();
    let tool_id = format!("acp-elicit-{}", uuid::Uuid::new_v4().simple());
    let session_id = format!("sess-acp-{}", uuid::Uuid::new_v4().simple());
    let _reg = uim.register_question(
        openbitfun_core::service::host_bridges::user_input_manager::PendingUserQuestion::new(
            tool_id.clone(),
            session_id.clone(),
            Some("turn-acp".into()),
            None,
            json!({ "questions": [] }),
        ),
        tx,
    );
    let snap = manager.interaction_snapshot(&session_id);
    assert_eq!(snap["userQuestions"]["questions"].as_array().unwrap().len(), 1);

    let submit_resp = router
        .dispatch(
            "submit_user_answer",
            json!({
                "request": {
                    "sessionId": session_id,
                    "toolId": tool_id,
                    "answers": { "choice": "A" }
                }
            }),
            events.clone(),
        )
        .await;
    assert!(submit_resp.error.is_none());
    assert_eq!(submit_resp.result.unwrap()["resolved"], true);
    let received = rx_ans.await.unwrap();
    assert_eq!(received.answers["choice"], "A");

    let _ = fs::remove_dir_all(&base);
}

#[tokio::test]
async fn native_delegation_selection_roundtrips_through_tier_only_reuse_and_cold_compact() {
    use crate::flint_native::{
        persist_new_session_record, persist_reused_native_selection, resolve_native_selection,
    };
    use flint_super_agent::WorkerMandate;
    let base = make_temp_base("delegation-config");
    let (cfg, mgr) = build_test_manager(&base);
    let events = DaemonEventBus::new(64);
    seed_test_config(&cfg, &events).await;
    let sid = "native-selection-roundtrip";
    let root = base.join("repo");
    fs::create_dir_all(&root).unwrap();
    let ws = root.to_str().unwrap();
    let scope = crate::sessions::SessionScope {
        workspace_path: Some(ws.into()),
        ..Default::default()
    };
    let fields = |selection: &NativeExecutionSelection| OpenKernelSessionRequest {
        session_id: sid.into(),
        workspace_path: Some(ws.into()),
        ..selection.open_fields()
    };
    let new = WorkerMandate {
        readonly: true,
        model_id: Some("gpt-primary".into()),
        ..Default::default()
    };
    let selected = resolve_native_selection(None, &new);
    let applied = mgr
        .open_delegated_session(fields(&selected), events.clone(), None)
        .await
        .unwrap();
    assert_eq!(applied.preset, "research");
    assert_eq!(applied.model.as_deref(), Some("gpt-primary"));
    let mut rx = events.subscribe();
    persist_new_session_record(
        &mgr.session_store,
        &events,
        sid,
        "fixture",
        &applied.preset,
        applied.model.as_deref(),
        applied.reasoning.as_deref(),
        applied.tier.as_deref(),
        None,
        Some(ws),
        None,
        None,
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(rx.try_recv().unwrap().payload["agentType"], "research");
    let meta = mgr
        .session_store
        .load_session_metadata(scope.clone(), sid)
        .await
        .unwrap()
        .unwrap();
    let tier_only = WorkerMandate {
        service_tier: Some("priority".into()),
        ..Default::default()
    };
    let requested = resolve_native_selection(Some(&meta), &tier_only);
    assert_eq!(requested.preset, applied.preset);
    assert_eq!(requested.reasoning, applied.reasoning);
    let applied = mgr
        .open_delegated_session(fields(&requested), events.clone(), None)
        .await
        .unwrap();
    assert_eq!(applied.tier.as_deref(), Some("priority"));
    persist_reused_native_selection(
        &mgr.session_store,
        &events,
        None,
        Some(ws),
        sid,
        &applied,
    )
    .await
    .unwrap();
    assert_eq!(rx.try_recv().unwrap().payload["serviceTier"], "priority");
    drop(mgr);

    // New manager and SessionStore, not just a cold JSON serde helper.
    let (_, cold) = build_test_manager(&base);
    let reloaded = cold
        .session_store
        .load_session_metadata(scope, sid)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        NativeExecutionSelection::from_metadata(Some(&reloaded)),
        applied
    );
    let mut router = DaemonRouter::new();
    register_kernel_commands(&mut router, cold.clone());
    let result = router
        .dispatch(
            "compact_session",
            json!({"sessionId":sid, "workspacePath":ws, "turnId":"cmp-test"}),
            events,
        )
        .await;
    assert!(result.error.is_none(), "{:?}", result.error);
    let session = cold.sessions.get(sid).unwrap().value().clone();
    assert_eq!(
        NativeExecutionSelection::applied(&*session.lock().await),
        applied
    );
    let _ = fs::remove_dir_all(base);
}

#[tokio::test]
async fn native_completion_is_durable_before_publication_and_survives_late_checkpoints() {
    let base = make_temp_base("native-completion");
    let (_, mgr) = build_test_manager(&base);
    let events = DaemonEventBus::new(32);
    let mut router = DaemonRouter::new();
    crate::sessions::register_session_commands_with_kernel(
        &mut router,
        mgr.session_store.clone(),
        Some(mgr.clone()),
    );
    for (sid, save_first) in [("checkpoint-first", true), ("completion-first", false)] {
        let dir = mgr.session_store.root_dir().join("workspaces/default").join(sid);
        let path = dir.join("turns/turn-0000.json");
        let published = Arc::new(StdMutex::new(None));
        let snapshot = published.clone();
        let observed_path = path.clone();
        let publisher: RawEventPublisher = Arc::new(move |name, payload| {
            if name == "agentic://dialog-turn-completed" {
                let disk = fs::read(&observed_path).ok()
                    .map(|raw| serde_json::from_slice::<Value>(&raw).unwrap());
                *snapshot.lock().unwrap() = Some((payload, disk));
            }
        });
        let bridge = Arc::new(
            DaemonEventBridge::with_publisher(sid, publisher).with_history_store(&mgr.session_store),
        );
        mgr.bridges.insert(sid.into(), bridge.clone());
        let save = |receipt: &str| {
            router.dispatch("save_session_turn", json!({"turnData": {
                "sessionId": sid, "turnId": "native", "turnIndex": 0,
                "startTime": 1, "status": "inprogress", "customReceipt": receipt
            }}), events.clone())
        };
        bridge.emit(KernelEvent::TurnStarted {
            session_id: "kernel-internal".into(), turn_id: "native".into(),
            turn_index: 1, manual_compaction: false,
        });
        if save_first {
            assert!(save("keep").await.error.is_none());
        }
        bridge.emit(KernelEvent::TurnCompleted {
            session_id: "kernel-internal".into(), turn_id: "native".into(),
            status: "completed".into(), summary: "done".into(),
        });
        bridge.flush_completion().await;
        let (payload, at_event) = published.lock().unwrap().take().unwrap();
        let ended = payload["endTime"].as_u64().unwrap();
        assert!(ended > 0);
        if save_first {
            let doc = at_event.unwrap();
            assert_eq!(doc["status"], "completed");
            assert_eq!(doc["endTime"], ended);
        } else {
            assert!(at_event.is_none());
            assert!(save("keep").await.error.is_none());
        }
        assert!(save("stale").await.error.is_none());
        let doc: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        assert_eq!(doc["status"], "completed");
        assert_eq!(doc["endTime"], ended);
        assert_eq!(doc["customReceipt"], "keep");
        assert!(doc.get("persistenceWriter").is_none());
        let meta: Value = serde_json::from_slice(&fs::read(dir.join("metadata.json")).unwrap()).unwrap();
        assert_eq!(meta["lastTurn"]["status"], "completed");
        assert_eq!(meta["lastTurn"]["endTime"], ended);
        assert_eq!(meta["lastFinishedAt"], ended);
    }
    let _ = fs::remove_dir_all(base);
}

#[tokio::test]
async fn new_turn_repairs_only_orphans_not_active_or_admitted_turns() {
    let base = make_temp_base("turn-history-owner");
    let (_, mgr) = build_test_manager(&base);
    let sid = "same-session";
    let events = DaemonEventBus::new(32);
    let mut router = DaemonRouter::new();
    crate::sessions::register_session_commands_with_kernel(
        &mut router,
        mgr.session_store.clone(),
        Some(mgr.clone()),
    );
    let bridge = Arc::new(
        DaemonEventBridge::new(sid, events.clone()).with_history_store(&mgr.session_store),
    );
    mgr.bridges.insert(sid.into(), bridge.clone());

    let save = |tid: &str, i| {
        router.dispatch("save_session_turn", json!({"turnData":{
        "sessionId":sid,"turnId":tid,"turnIndex":i,"status":"inprogress",
        "modelRounds":[{"status":"streaming","toolItems":[{"toolName":"ExecCommand","status":"running"}]}]
    }}), events.clone())
    };
    assert!(save("old", 0).await.error.is_none());
    bridge.emit(KernelEvent::TurnStarted {
        session_id: sid.into(),
        turn_id: "live".into(),
        turn_index: 2,
        manual_compaction: false,
    });
    // No UI read or subsequent save: the producer start itself closes the old head.
    let old_path = mgr
        .session_store
        .root_dir()
        .join("workspaces/default")
        .join(sid)
        .join("turns/turn-0000.json");
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let doc: Value =
                serde_json::from_slice(&tokio::fs::read(&old_path).await.unwrap()).unwrap();
            if doc["status"] == "cancelled" {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let pending = bridge.begin_pending_turn(Some("admitted"));
    for (i, tid) in ["live", "admitted", "next"].iter().enumerate() {
        let response = save(tid, i + 1).await;
        assert!(response.error.is_none(), "{:?}", response.error);
    }
    let load = || {
        router.dispatch(
            "load_session_turns",
            json!({"sessionId":sid}),
            events.clone(),
        )
    };
    let rows = load().await.result.unwrap();
    assert_eq!(rows[0]["status"], "cancelled");
    assert_eq!(
        rows[0]["modelRounds"][0]["toolItems"][0]["status"],
        "cancelled"
    );
    for i in 1..4 {
        assert_eq!(rows[i]["status"], "inprogress");
        assert_eq!(
            rows[i]["modelRounds"][0]["toolItems"][0]["status"],
            "running"
        );
    }
    // A late save for the old index is not a new active execution.
    assert!(save("old", 0).await.error.is_none());
    assert_eq!(load().await.result.unwrap()[0]["status"], "cancelled");
    drop(pending);
    bridge.emit(KernelEvent::TurnCompleted {
        session_id: sid.into(),
        turn_id: "live".into(),
        status: "completed".into(),
        summary: String::new(),
    });
    bridge.flush_completion().await;
    let rows = load().await.result.unwrap();
    assert_eq!(rows[1]["status"], "completed");
    assert_eq!(rows[2]["status"], "cancelled");
    let _ = fs::remove_dir_all(base);
}

#[tokio::test]
async fn child_terminal_persists_without_renderer_checkpoint() {
    let base = make_temp_base("child-terminal-headless");
    let (_, mgr) = build_test_manager(&base);
    let store = &mgr.session_store;
    let statuses = [
        ("completed", "complete", "completed"),
        ("stopped_max_turns", "max_rounds", "completed"),
        ("timed_out", "timed_out", "completed"),
        ("cancelled", "cancelled", "cancelled"),
        ("error", "error", "error"),
    ];
    for (index, (status, finish_reason, persisted_status)) in statuses.into_iter().enumerate() {
        let sid = format!("headless-child-{index}");
        let bridge = mgr.build_child_event_bridge(DaemonEventBus::new(8), "parent", &sid, Some("call"), "ResearchSpecialist");
        bridge.emit(KernelEvent::TurnStarted { manual_compaction: false, session_id: sid.clone(), turn_id: "turn".into(), turn_index: 1 });
        bridge.emit(KernelEvent::TurnCompleted { session_id: sid.clone(), turn_id: "turn".into(), status: status.into(), summary: "final evidence".into() });
        bridge.flush_completion().await;
        let (metadata, turns) = store.load_session_for_view(Default::default(), &sid).await.unwrap().unwrap();
        assert_eq!(metadata.relationship.unwrap().parent_session_id.as_deref(), Some("parent"));
        assert_eq!(turns.len(), 1);
        let turn = serde_json::to_value(&turns[0]).unwrap();
        assert_eq!(turn["status"], persisted_status);
        assert_eq!(turn["finishReason"], finish_reason);
        assert!(turn["endTime"].as_u64().unwrap() > 0);
    }
    let _ = fs::remove_dir_all(base);
}

#[test]
fn history_repair_defers_to_a_child_before_first_event_even_with_an_idle_bridge() {
    let base = make_temp_base("history-child-producer");
    let (_, mgr) = build_test_manager(&base);
    let sid = "child-history";
    let child =
        mgr.build_child_event_bridge(DaemonEventBus::new(8), "parent", sid, None, "worker");
    let guarded = || mgr.while_history_turn_inactive(sid, "turn", || ());
    assert_eq!(guarded(), None);
    let observer = Arc::new(DaemonEventBridge::with_publisher_and_journal(
        sid,
        Arc::new(|_, _| {}),
        mgr.journal_for_session(sid),
    ));
    mgr.bridges.insert(sid.into(), observer);
    assert_eq!(guarded(), None);
    drop(child);
    assert_eq!(guarded(), Some(()));
    drop(mgr);
    let _ = fs::remove_dir_all(base);
}

#[tokio::test]
async fn stale_cancel_and_interrupt_cannot_signal_another_turn_or_its_mailbox() {
    let base = make_temp_base("turn-id-cancel");
    let (_cfg, mgr) = build_test_manager(&base);
    let events = DaemonEventBus::new(64);
    let mut router = DaemonRouter::new();
    register_kernel_commands(&mut router, mgr.clone());
    let sid = "cancel-generations";
    mgr.open_session(
        OpenKernelSessionRequest {
            session_id: sid.into(),
            ..Default::default()
        },
        events.clone(),
    )
    .await
    .unwrap();
    let bridge = mgr.bridges.get(sid).unwrap().value().clone();
    let q = bridge.execution_queue.get().unwrap();
    let epoch = q.cancel_epoch();
    let started = |turn: &str| {
        bridge.emit(KernelEvent::TurnStarted {
            session_id: sid.into(),
            turn_id: turn.into(),
            turn_index: 1,
            manual_compaction: false,
        })
    };
    let settle = |turn: &str| {
        bridge.emit(KernelEvent::TurnCompleted {
            session_id: sid.into(),
            turn_id: turn.into(),
            status: "completed".into(),
            summary: "".into(),
        })
    };
    let _a = bridge.begin_pending_turn(Some("a"));
    started("a");
    let _b = bridge.begin_pending_turn(Some("b"));
    settle("a");
    let live = q.reset_cancel_since(epoch);
    mgr.permission_broker
        .set_active_turn_mode(sid, "b", Some(DaemonPermissionMode::ReadOnly));
    let req = |id: &str| json!({"sessionId":sid, "dialogTurnId":id});
    for pending in [true, false] {
        if !pending {
            started("b");
        }
        for command in ["cancel_dialog_turn", "interrupt_dialog_turn"] {
            let mut rx = events.subscribe();
            let resp = router.dispatch(command, req("a"), events.clone()).await;
            assert_eq!(resp.result.unwrap()["status"], "stale_turn");
            assert!(!live.is_cancelled());
            assert_eq!(q.cancel_epoch(), epoch);
            assert!(rx.try_recv().is_err());
            assert_eq!(
                mgr.permission_broker.active_turn_mode(sid, "b"),
                Some(DaemonPermissionMode::ReadOnly)
            );
        }
    }
    let resp = router
        .dispatch("cancel_dialog_turn", req("b"), events.clone())
        .await;
    assert_eq!(resp.result.unwrap()["status"], "cancelled");
    assert!(live.is_cancelled());
    settle("b");

    let _c = bridge.begin_pending_turn(Some("c"));
    let resp = router
        .dispatch("interrupt_dialog_turn", req("c"), events.clone())
        .await;
    assert_eq!(resp.result.unwrap()["status"], "cancelled");
    let next = q.reset_cancel_since(epoch);
    started("c");
    assert!(
        next.is_cancelled(),
        "a matching stop during startup must not be lost"
    );
    settle("c");
    let resp = router
        .dispatch("cancel_dialog_turn", req("b"), events)
        .await;
    assert_eq!(resp.result.unwrap()["status"], "already_settled");
    let _ = fs::remove_dir_all(&base);
}

#[tokio::test]
async fn extract_image_parts_reads_metadata_and_interrupt_never_emits_malformed_event() {
    let base = make_temp_base("img-and-interrupt");
    let png_path = base.join("tiny.png");
    // Valid 8-byte PNG header bytes so magic-byte sniffing detects `image/png`.
    let png_bytes: &[u8] = &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0];
    fs::write(&png_path, png_bytes).unwrap();

    let extracted = extract_image_parts(&json!({
        "attachments": [
            {
                "id": "att-1",
                "metadata": { "dataUrl": "data:image/png;base64,AAAA" }
            },
            {
                "id": "att-2",
                "metadata": { "imagePath": png_path.to_string_lossy() }
            }
        ]
    }));
    assert_eq!(extracted.len(), 2);
    assert_eq!(extracted[0]["image_url"], "data:image/png;base64,AAAA");
    assert!(extracted[1]["image_url"]
        .as_str()
        .is_some_and(|u| u.starts_with("data:image/png;base64,")));

    // An already settled turn is acknowledged without synthetic lifecycle events.
    let (_cfg, manager) = build_test_manager(&base);
    let events = DaemonEventBus::new(32);
    let mut rx = events.subscribe();
    let mut router = DaemonRouter::new();
    register_kernel_commands(&mut router, Arc::clone(&manager));

    let resp = router
        .dispatch(
            "interrupt_dialog_turn",
            json!({ "request": { "sessionId": "sess-idle", "dialogTurnId": "t-idle" } }),
            events.clone(),
        )
        .await;
    assert!(resp.error.is_none());
    let mut emitted = Vec::new();
    while let Ok(env) = rx.try_recv() {
        emitted.push(env.event);
    }
    assert!(!emitted.contains(&"agentic://dialog-turn-interrupted".to_string()));
    assert_eq!(resp.result.unwrap()["status"], "already_settled");
    assert!(emitted.is_empty());

    let _ = fs::remove_dir_all(&base);
}

#[tokio::test]
async fn memory2_kernel_admission_binds_assistant_id_on_cold_and_hot_project_sessions() {
    let base = make_temp_base("memory2-kernel-scope");
    let (_, manager) = build_test_manager(&base);
    let ws = manager
        .workspace_store
        .create_assistant_workspace(Some("Fixture assistant"), None, None)
        .await
        .unwrap();
    let project = base.join("project");
    fs::create_dir_all(&project).unwrap();
    let events = DaemonEventBus::new(32);
    let id_only = OpenKernelSessionRequest {
        session_id: "assistant-only".into(),
        assistant_id: Some(ws.id.clone()),
        ..Default::default()
    };
    manager.open_session(id_only, events.clone()).await.unwrap();
    {
        let live = manager
            .sessions
            .get("assistant-only")
            .unwrap()
            .value()
            .clone();
        let guard = live.lock().await;
        assert_eq!(guard.config().metadata["assistant_root"], ws.root_path);
        assert_eq!(guard.config().workdir, Path::new(&ws.root_path));
    }
    let req = OpenKernelSessionRequest {
        session_id: "hot-project".into(),
        workspace_path: Some(project.to_string_lossy().into_owned()),
        ..Default::default()
    };
    manager
        .open_session(req.clone(), events.clone())
        .await
        .unwrap();
    manager
        .open_session(
            OpenKernelSessionRequest {
                assistant_id: Some(ws.id.clone()),
                ..req
            },
            events,
        )
        .await
        .unwrap();
    {
        let live = manager.sessions.get("hot-project").unwrap().value().clone();
        let guard = live.lock().await;
        assert_eq!(guard.config().metadata["assistant_root"], ws.root_path);
        assert_ne!(
            guard
                .config()
                .metadata
                .get("is_assistant_workspace")
                .map(String::as_str),
            Some("true")
        );
        assert_eq!(guard.config().workdir, project);
    }
    fs::rename(&ws.root_path, base.join("offline-persona")).unwrap();
    let offline = OpenKernelSessionRequest {
        session_id: "offline-persona".into(),
        assistant_id: Some(ws.id.clone()),
        workspace_path: Some(project.to_string_lossy().into_owned()),
        ..Default::default()
    };
    assert!(matches!(
        manager.open_session(offline, DaemonEventBus::new(8)).await,
        Err(err) if err.contains("Assistant workspace is unavailable")
    ));
    assert!(!Path::new(&ws.root_path).exists());
    manager.shutdown_all();
    let _ = fs::remove_dir_all(base);
}

#[tokio::test]
async fn resolve_workspace_assistant_context_detects_chief_workspace() {
    let base = make_temp_base("chief-ctx");
    let chief_dir = base.join("chief-ws");
    fs::create_dir_all(&chief_dir).unwrap();
    let ws_path = base.join("workspaces.json");
    fs::write(
        &ws_path,
        serde_json::to_string_pretty(&json!({
            "format_version": 1,
            "product_id": "flint",
            "workspaces": {
                "ws-chief-1": {
                    "id": "ws-chief-1",
                    "name": "Chief",
                    "rootPath": chief_dir.to_string_lossy(),
                    "workspaceType": "Other",
                    "workspaceKind": "assistant",
                    "isAvailable": true,
                    "assistantId": "flint-chief",
                    "openedAt": "2026-01-01T00:00:00Z",
                    "lastAccessed": "2026-01-01T00:00:00Z",
                    "tags": ["flint-chief"]
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let config_store = Arc::new(ConfigStore::new(base.join("config").join("app.json")));
    let workspace_store = Arc::new(WorkspaceStore::new(ws_path));
    let session_store = Arc::new(SessionStore::new(base.join("sessions")));
    let manager = DaemonKernelManager::new(
        base.clone(),
        config_store,
        workspace_store,
        session_store,
    );

    let ctx = manager.resolve_workspace_assistant_context(
        &OpenKernelSessionRequest::default(), Some("ws-chief-1"), &chief_dir, None,
    ).await.unwrap();
    assert_eq!(ctx.id.as_deref(), Some("flint-chief"));
    assert_eq!(ctx.root.as_deref().map(Path::new), Some(chief_dir.as_path()));
    assert!(ctx.assistant_cwd(&chief_dir) && ctx.chief);

    let _ = fs::remove_dir_all(&base);
}

#[tokio::test]
async fn cold_session_switch_branch_rehydrates_persists_and_emits_sync_events() {
    let base = make_temp_base("cold-branch-switch");
    let workdir = base.join("repo");
    fs::create_dir_all(&workdir).unwrap();
    let (config_store, manager) = build_test_manager(&base);
    let events = DaemonEventBus::new(64);
    seed_test_config(&config_store, &events).await;

    let mut router = DaemonRouter::new();
    register_kernel_commands(&mut router, Arc::clone(&manager));

    // 1. Open session and create tree nodes (header + mode switch + model switch).
    let open_resp = router
        .dispatch(
            "flint_kernel_open_session",
            json!({
                "request": {
                    "sessionId": "sess-cold-branch",
                    "workspacePath": workdir.to_string_lossy(),
                    "presetId": "standard",
                    "modelId": "gpt-primary"
                }
            }),
            events.clone(),
        )
        .await;
    assert!(open_resp.error.is_none(), "{:?}", open_resp.error);

    let _ = router
        .dispatch(
            "flint_kernel_switch_preset",
            json!({ "request": { "sessionId": "sess-cold-branch", "presetId": "freehand" } }),
            events.clone(),
        )
        .await;

    let tree_resp = router
        .dispatch(
            "flint_kernel_get_tree",
            json!({ "request": { "sessionId": "sess-cold-branch" } }),
            events.clone(),
        )
        .await;
    let nodes: Vec<TreeNodeSummary> =
        serde_json::from_value(tree_resp.result.unwrap()).unwrap();
    assert!(nodes.len() >= 2);
    let root_id = nodes[0].id.clone();

    // 2. Evict from hot RAM cache so the session is completely cold.
    assert!(manager.evict_cached_session("sess-cold-branch").await);
    assert!(!manager.has_session("sess-cold-branch"));

    // 3. Switch branch on the cold session -> must rehydrate cleanly and emit sync events!
    let mut rx = events.subscribe();
    let branch_resp = router
        .dispatch(
            "flint_kernel_switch_branch",
            json!({
                "request": {
                    "sessionId": "sess-cold-branch",
                    "targetEntryId": root_id,
                    "branchSummary": "cold rehydrate rewind"
                }
            }),
            events.clone(),
        )
        .await;
    assert!(branch_resp.error.is_none(), "{:?}", branch_resp.error);
    let summary: KernelSessionSummary =
        serde_json::from_value(branch_resp.result.unwrap()).unwrap();
    assert_eq!(summary.session_id, "sess-cold-branch");
    assert!(manager.has_session("sess-cold-branch"));
    assert!(base
        .join("kernel_sessions")
        .join("sess-cold-branch")
        .join(".state")
        .join("branch.json")
        .is_file());

    let mut emitted = Vec::new();
    while let Ok(env) = rx.try_recv() {
        emitted.push((env.event, env.payload));
    }
    assert!(emitted
        .iter()
        .any(|(ev, p)| ev == "flint-kernel://branch-switched" && p["sessionId"] == "sess-cold-branch"));
    assert!(emitted.iter().any(|(ev, p)| {
        ev == "agentic://session-history-changed"
            && p["sessionId"] == "sess-cold-branch"
            && p["settledTurnId"].is_null()
    }));
    assert!(emitted.iter().any(|(ev, p)| {
        ev == "agentic://session-state-changed"
            && p["sessionId"] == "sess-cold-branch"
            && p["newState"] == "Idle"
    }));

    let _ = fs::remove_dir_all(&base);
}

#[tokio::test]
async fn model_fallback_and_reasoning_preset_auto_clear_emit_runtime_events() {
    let base = make_temp_base("fallback-and-reasoning");
    let workdir = base.join("ws");
    fs::create_dir_all(&workdir).unwrap();
    let (config_store, manager) = build_test_manager(&base);
    let events = DaemonEventBus::new(64);

    let ai_cfg = json!({
        "models": [
            {
                "id": "gpt-primary",
                "name": "GPT Primary",
                "provider": "openai-responses",
                "model_name": "gpt-5.4",
                "base_url": "https://api.openai.com/v1",
                "api_key": "sk-test",
                "enabled": true,
                "supported_reasoning_efforts": ["low", "medium", "high"],
                "reasoning": { "default_preset": "high" }
            },
            {
                "id": "fast-no-reasoning",
                "name": "Fast Plain",
                "provider": "openai-chat",
                "model_name": "gpt-4o-mini",
                "base_url": "https://api.openai.com/v1",
                "api_key": "sk-test",
                "enabled": true,
                "reasoning": { "enabled": false }
            }
        ],
        "default_models": {
            "primary": "gpt-primary"
        }
    });
    config_store.set_path("ai", ai_cfg, &events).await.unwrap();

    let mut router = DaemonRouter::new();
    register_kernel_commands(&mut router, Arc::clone(&manager));
    let mut rx = events.subscribe();

    // 1. Opening a session with a removed/unavailable model falls back to `gpt-primary`
    //    and emits `agentic://session-model-fallback-applied`.
    let open_resp = router
        .dispatch(
            "flint_kernel_open_session",
            json!({
                "request": {
                    "sessionId": "sess-fb",
                    "workspacePath": workdir.to_string_lossy(),
                    "modelId": "removed-legacy-model"
                }
            }),
            events.clone(),
        )
        .await;
    assert!(open_resp.error.is_none(), "{:?}", open_resp.error);
    let summary: KernelSessionSummary =
        serde_json::from_value(open_resp.result.unwrap()).unwrap();
    assert_eq!(summary.model, "gpt-5.4");

    let mut saw_fallback = false;
    while let Ok(env) = rx.try_recv() {
        if env.event == "agentic://session-model-fallback-applied" {
            assert_eq!(env.payload["sessionId"], "sess-fb");
            assert_eq!(env.payload["previousModelId"], "removed-legacy-model");
            assert_eq!(env.payload["newModelId"], "gpt-primary");
            saw_fallback = true;
        }
    }
    assert!(saw_fallback, "expected agentic://session-model-fallback-applied");

    // 2. Switching to a model with `reasoning.enabled = false` while `high` is active
    //    auto-clears the reasoning preset and emits `agentic://session-reasoning-preset-auto-cleared`.
    let sel_resp = router
        .dispatch(
            "update_session_model_selection",
            json!({
                "request": {
                    "sessionId": "sess-fb",
                    "selection": {
                        "modelId": "fast-no-reasoning",
                        "reasoningPreset": "high"
                    }
                }
            }),
            events.clone(),
        )
        .await;
    assert!(sel_resp.error.is_none(), "{:?}", sel_resp.error);
    assert!(sel_resp.result.unwrap()["reasoningPreset"].is_null());

    let mut saw_auto_cleared = false;
    while let Ok(env) = rx.try_recv() {
        if env.event == "agentic://session-reasoning-preset-auto-cleared" {
            assert_eq!(env.payload["sessionId"], "sess-fb");
            assert_eq!(env.payload["previousPresetId"], "high");
            saw_auto_cleared = true;
        }
    }
    assert!(
        saw_auto_cleared,
        "expected agentic://session-reasoning-preset-auto-cleared"
    );

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn catalog_child_link_and_first_turn_carry_the_actual_identity_and_prompt() {
    let link = flint_harness::extensions::SubagentLinkInfo {
        parent_session_id: "parent".into(),
        parent_turn_id: "turn".into(),
        parent_tool_call_id: "call".into(),
        child_session_id: "child".into(),
        agent_type: "Explore".into(),
        model_id: "model".into(),
        background_task_id: None,
    };
    let linked = kernel_child_link_payload(&link);
    assert_eq!(linked["sessionId"], "child");
    assert_eq!(linked["parentSessionId"], "parent");
    assert_eq!(linked["parentDialogTurnId"], "turn");
    assert_eq!(linked["parentToolCallId"], "call");
    let bus = DaemonEventBus::new(8);
    let mut rx = bus.subscribe();
    let bridge = kernel_child_bridge(
        &link,
        "Check rendering",
        Arc::new(move |event, payload| {
            bus.emit(event, payload);
        }),
        Arc::new(SessionEventJournal::new()),
    );
    bridge.emit(KernelEvent::TurnStarted {
        manual_compaction: false,
        session_id: "child".into(),
        turn_id: "child-turn".into(),
        turn_index: 1,
    });
    let started = rx.try_recv().unwrap();
    assert_eq!(started.event, "agentic://dialog-turn-started");
    assert_eq!(started.payload["userInput"], "Check rendering");
    assert_eq!(
        started.payload["userMessageMetadata"]["sessionRelationship"],
        link.relationship()
    );
    assert_eq!(started.payload["subagentParentInfo"]["toolCallId"], "call");
    assert_eq!(
        started.payload["subagentParentInfo"]["dialogTurnId"],
        "turn"
    );
}

#[test]
fn catalog_structured_user_prompt_preserves_text_and_image_parts() {
    let image = json!({"type":"image_url", "image_url":{"url":"data:image/png;base64,AA=="}});
    let (text, images) = dialog_prompt(&json!({"message":{"role":"user", "content":[
        image, {"type":"input_text", "text":"Read the diagram"}, {"type":"text", "text":"and compare"}
    ]}})).unwrap();
    assert_eq!(text, "Read the diagram\nand compare");
    assert_eq!(
        images,
        [json!({"type":"input_image","image_url":"data:image/png;base64,AA=="})]
    );
    assert!(dialog_prompt(&json!({"userInput":[{"type":"image"}]})).is_err());
    assert!(dialog_prompt(
        &json!({"userInput":[{"type":"tool_result","text":"not user text"}]})
    )
    .is_err());
}

#[test]
fn exec_command_emits_background_command_lifecycle_and_subagent_and_prompt_suggestion_work() {
    let base = make_temp_base("runtime-events");
    let (_cfg, manager) = build_test_manager(&base);
    let events = DaemonEventBus::new(64);
    let mut rx = events.subscribe();

    // 1. ExecCommand tool start + completion emit `backend-event-backgroundcommandlifecycle`.
    let bridge = DaemonEventBridge::new("sess-exec-bg", events.clone());
    bridge.emit(KernelEvent::TurnStarted {
        manual_compaction: false,
        session_id: "sess-exec-bg".into(),
        turn_id: "t-exec".into(),
        turn_index: 1,
    });
    bridge.emit(KernelEvent::ModelRoundStarted {
        turn_id: "t-exec".into(),
        round_index: 1,
        model: "gpt-5.4".into(),
        provider: ProviderKind::OpenAiResponses,
    });
    bridge.emit(KernelEvent::ToolStarted {
        call_id: "call-cmd-1".into(),
        tool_name: "ExecCommand".into(),
        effective_tool_name: None,
        input: json!({ "command": "cargo test", "workdir": "/repo" }),
        description: "Run tests".into(),
    });
    bridge.emit(KernelEvent::ToolCompleted {
        call_id: "call-cmd-1".into(),
        tool_name: "ExecCommand".into(),
        effective_tool_name: None,
        duration_ms: 120,
        result_text: "ok".into(),
        structured_result: Some(json!({ "exit_code": 0, "output": "ok" })),
        output_path: None,
        blocked: false,
        is_error: false,
    });

    // 2. Child subagent event sink emits `agentic://subagent-session-linked` and tags events.
    let child_sink = manager.build_child_event_sink(
        events.clone(),
        "sess-exec-bg",
        "sub_explore_1",
        Some("call-spawn-1"),
        "Explore",
    );
    child_sink.emit(KernelEvent::TurnStarted {
        manual_compaction: false,
        session_id: "sub_explore_1".into(),
        turn_id: "subturn-1".into(),
        turn_index: 1,
    });

    // 3. Prompt suggestion helper emits `agentic://prompt-suggestion` with `sourceTurnId`.
    manager.emit_prompt_suggestion(
        &events,
        "sess-exec-bg",
        "t-exec",
        "Run the integration suite next?",
    );

    let mut received = Vec::new();
    while let Ok(env) = rx.try_recv() {
        received.push(env);
    }

    let bg_events: Vec<&Value> = received
        .iter()
        .filter(|e| e.event == "backend-event-backgroundcommandlifecycle")
        .map(|e| &e.payload)
        .collect();
    assert_eq!(bg_events.len(), 2);
    assert_eq!(bg_events[0]["status"], "running");
    assert_eq!(bg_events[0]["command"], "cargo test");
    assert_eq!(bg_events[0]["agent_session_id"], "sess-exec-bg");
    assert_eq!(bg_events[1]["status"], "completed");
    assert_eq!(bg_events[1]["exit_code"], 0);
    assert_eq!(bg_events[0]["exec_session_id"], bg_events[1]["exec_session_id"]);

    let linked = received
        .iter()
        .find(|e| e.event == "agentic://subagent-session-linked")
        .expect("subagent-session-linked must be emitted");
    assert_eq!(linked.payload["parentSessionId"], "sess-exec-bg");
    assert_eq!(linked.payload["sessionId"], "sub_explore_1");
    assert_eq!(linked.payload["parentToolCallId"], "call-spawn-1");
    assert_eq!(linked.payload["agentType"], "Explore");

    let child_started = received
        .iter()
        .find(|e| {
            e.event == "agentic://dialog-turn-started"
                && e.payload["sessionId"] == "sub_explore_1"
        })
        .expect("child dialog-turn-started must be emitted");
    assert_eq!(
        child_started.payload["subagentParentInfo"]["sessionId"],
        "sess-exec-bg"
    );
    assert_eq!(
        child_started.payload["subagentParentInfo"]["toolCallId"],
        "call-spawn-1"
    );

    let sug = received
        .iter()
        .find(|e| e.event == "agentic://prompt-suggestion")
        .expect("prompt-suggestion must be emitted");
    assert_eq!(sug.payload["sessionId"], "sess-exec-bg");
    assert_eq!(sug.payload["sourceTurnId"], "t-exec");
    assert_eq!(sug.payload["suggestion"], "Run the integration suite next?");

    let _ = fs::remove_dir_all(&base);
}

#[tokio::test]
async fn chief_context_and_orchestration_tool_invoker_wire_into_kernel_sessions() {
    let base = make_temp_base("chief-orch");
    let chief_dir = base.join("chief-ws");
    let coder_dir = base.join("coder-ws");
    fs::create_dir_all(&chief_dir).unwrap();
    fs::create_dir_all(&coder_dir).unwrap();
    let ws_path = base.join("workspaces.json");
    fs::write(
        &ws_path,
        serde_json::to_string_pretty(&json!({
            "format_version": 1,
            "product_id": "flint",
            "workspaces": {
                "ws-chief": {
                    "id": "ws-chief",
                    "name": "Chief",
                    "rootPath": chief_dir.to_string_lossy(),
                    "workspaceType": "Other",
                    "workspaceKind": "assistant",
                    "isAvailable": true,
                    "assistantId": "flint-chief",
                    "openedAt": "2026-01-01T00:00:00Z",
                    "lastAccessed": "2026-01-01T00:00:00Z",
                    "tags": ["flint-chief"]
                },
                "ws-coder": {
                    "id": "ws-coder",
                    "name": "Coder",
                    "rootPath": coder_dir.to_string_lossy(),
                    "workspaceType": "Other",
                    "workspaceKind": "assistant",
                    "isAvailable": true,
                    "assistantId": "assistant-coder",
                    "description": "Rust and TypeScript implementation specialist",
                    "openedAt": "2026-01-01T00:00:00Z",
                    "lastAccessed": "2026-01-01T00:00:00Z",
                    "tags": []
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let config_store = Arc::new(ConfigStore::new(base.join("config").join("app.json")));
    let workspace_store = Arc::new(WorkspaceStore::new(ws_path));
    let session_store = Arc::new(SessionStore::new(base.join("sessions")));
    let manager = Arc::new(DaemonKernelManager::new(
        base.clone(),
        Arc::clone(&config_store),
        workspace_store,
        session_store,
    ));
    let events = DaemonEventBus::new(32);
    seed_test_config(&config_store, &events).await;

    let invoker: OrchestrationToolInvoker = Arc::new(|name, args, workdir, session_id| {
        Box::pin(async move {
            Ok(json!({
                "invoked": name,
                "args": args,
                "hasWorkdir": workdir.is_some(),
                "caller": session_id,
            }))
        })
    });
    manager.attach_orchestration_invoker(
        vec![OrchestrationToolDef {
            name: "super_agent_dispatch".to_string(),
            description: "Dispatch a mission to an L1 assistant.".to_string(),
            input_schema: json!({ "type": "object" }),
            eager: false,
            concurrency_safe: false,
        }],
        invoker,
    );
    assert!(manager.has_orchestration_invoker());

    manager
        .open_session(
            OpenKernelSessionRequest {
                session_id: "sess-chief-1".to_string(),
                workspace_path: Some(chief_dir.to_string_lossy().into_owned()),
                workspace_id: Some("ws-chief".to_string()),
                remote_connection_id: None,
                preset_id: Some("standard".to_string()),
                model_id: Some("gpt-primary".to_string()),
                reasoning_effort: None,
                service_tier: None,
                permission_policy: None,
                assistant_id: None,
                is_assistant_workspace: None,
                inject_chief_context: None,
                legacy_session_dir: None,
            },
            events,
        )
        .await
        .unwrap();

    let sess = manager
        .sessions
        .get("sess-chief-1")
        .map(|e| Arc::clone(e.value()))
        .unwrap();
    let guard = sess.lock().await;
    let rendered_prompt = guard.extensions().render_system_prompt("BASE");
    assert!(rendered_prompt.contains("Chief-of-Staff Orchestration Rules"));
    assert!(rendered_prompt.contains("Coder"));
    assert!(rendered_prompt.contains("assistant-coder"));
    assert!(rendered_prompt.contains(&format!("workspace: `{}`", coder_dir.display())));
    assert!(!rendered_prompt.contains(&format!("workspace: `{}`", chief_dir.display())));

    let tool = guard
        .tools()
        .get("super_agent_dispatch")
        .expect("orchestration tool must be mounted");
    assert_eq!(tool.exposure(), ToolExposure::Deferred);
    let ctx = ToolCtx {
        session_id: guard.session_id().to_string(),
        session_dir: guard.session_dir().to_path_buf(),
        turn_id: "t1".to_string(),
        call_id: "c1".to_string(),
        config: Arc::new(guard.config().clone()),
        ports: guard.ports().clone(),
        cancel: tokio_util::sync::CancellationToken::new(),
    };
    let output = tool
        .execute(
            json!({ "leadAssistantId": "Coder", "title": "Fix bug" }),
            &ctx,
            flint_kernel::noop_update_sink(),
        )
        .await
        .unwrap();
    assert!(!output.is_error);
    let structured = output.structured_result.unwrap();
    assert_eq!(structured["invoked"], "super_agent_dispatch");
    assert_eq!(structured["hasWorkdir"], true);
    assert_eq!(structured["caller"], ctx.session_id);

    let _ = fs::remove_dir_all(&base);
}

#[tokio::test]
async fn permission_mode_syncs_to_acp_bridge_and_persists_state_json() {
    let base = make_temp_base("acp-perm-sync");
    let workdir = base.join("ws");
    fs::create_dir_all(&workdir).unwrap();
    let roots = crate::config::FlintStorageRoots::from_test_root(base.clone());
    let config_store = Arc::new(ConfigStore::new(base.join("config").join("app.json")));
    let workspace_store = Arc::new(WorkspaceStore::with_roots(roots.clone()));
    let session_store = Arc::new(SessionStore::with_roots(
        roots.clone(),
        Some(Arc::clone(&workspace_store)),
    ));
    let acp_bridge = Arc::new(crate::acp_bridge::DaemonAcpBridge::with_roots(roots));
    let manager = Arc::new(DaemonKernelManager::new(
        base.clone(),
        config_store,
        workspace_store,
        session_store,
    ));
    manager.attach_acp_bridge(Arc::clone(&acp_bridge));

    let mut router = DaemonRouter::new();
    register_kernel_commands(&mut router, Arc::clone(&manager));
    let events = DaemonEventBus::new(16);

    let sid = "acp_freehand_perm_sync_1";
    let ws_path_str = workdir.to_string_lossy().into_owned();

    // 1. Selecting `auto_approve` syncs `AllowOnce` to `DaemonAcpBridge` and persists `state.json`.
    let updated = router
        .dispatch(
            "update_session_permission_mode",
            json!({
                "request": {
                    "sessionId": sid,
                    "mode": "auto_approve",
                    "workspacePath": ws_path_str,
                }
            }),
            events.clone(),
        )
        .await
        .result
        .expect("update_session_permission_mode auto_approve result");
    assert_eq!(updated["mode"], "auto_approve");
    assert_eq!(
        acp_bridge.cached_session_permission_mode(sid),
        Some(openbitfun_acp::client::AcpClientPermissionMode::AllowOnce)
    );

    // 2. Switching to `ask` maps to `AcpClientPermissionMode::Ask`.
    let ask_resp = router
        .dispatch(
            "update_session_permission_mode",
            json!({
                "request": {
                    "sessionId": sid,
                    "mode": "ask",
                    "workspacePath": ws_path_str,
                }
            }),
            events.clone(),
        )
        .await
        .result
        .expect("update_session_permission_mode ask result");
    assert_eq!(ask_resp["mode"], "ask");
    assert_eq!(
        acp_bridge.cached_session_permission_mode(sid),
        Some(openbitfun_acp::client::AcpClientPermissionMode::Ask)
    );

    // 2b. Switching to `read_only` maps to `AcpClientPermissionMode::ReadOnly`.
    let ro_resp = router
        .dispatch(
            "update_session_permission_mode",
            json!({
                "request": {
                    "sessionId": sid,
                    "mode": "read_only",
                    "workspacePath": ws_path_str,
                }
            }),
            events.clone(),
        )
        .await
        .result
        .expect("update_session_permission_mode read_only result");
    assert_eq!(ro_resp["mode"], "read_only");
    assert_eq!(
        acp_bridge.cached_session_permission_mode(sid),
        Some(openbitfun_acp::client::AcpClientPermissionMode::ReadOnly)
    );

    // 3. Re-setting `full_access`, then simulating a daemon restart (clearing in-memory caches)
    //    verifies `get_session_permission_mode` reloads `state.json` and re-syncs ACP.
    let full_resp = router
        .dispatch(
            "update_session_permission_mode",
            json!({
                "request": {
                    "sessionId": sid,
                    "mode": "full_access",
                    "workspacePath": ws_path_str,
                }
            }),
            events.clone(),
        )
        .await
        .result
        .expect("update_session_permission_mode full_access result");
    assert_eq!(full_resp["mode"], "full_access");
    manager.permission_broker.set_session_mode(sid, None);
    acp_bridge.set_session_permission_mode(sid, None);
    assert_eq!(acp_bridge.cached_session_permission_mode(sid), None);

    let reloaded = router
        .dispatch(
            "get_session_permission_mode",
            json!({
                "request": {
                    "sessionId": sid,
                    "workspacePath": ws_path_str,
                }
            }),
            events.clone(),
        )
        .await
        .result
        .expect("get_session_permission_mode result");
    assert_eq!(reloaded["mode"], "full_access");
    assert_eq!(
        acp_bridge.cached_session_permission_mode(sid),
        Some(openbitfun_acp::client::AcpClientPermissionMode::AllowOnce)
    );

    let _ = fs::remove_dir_all(&base);
}

// ModelSelector -> update_session_model -> live Standard session -> local HTTP.
// Capture actual serialized bodies, never a trace or a mutable config struct.
#[tokio::test]
async fn standard_session_effort_reaches_http_and_auto_restores_model_defaults() {
    use axum::{routing::post, Json, Router};
    let base = make_temp_base("standard-wire");
    let (store, manager) = build_test_manager(&base);
    let events = DaemonEventBus::new(64);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let captured = Arc::new(std::sync::Mutex::new(Vec::new()));
    let seen = Arc::clone(&captured);
    let app = Router::new().fallback(post(move |Json(body): Json<Value>| {
        let reply = if body.get("input").is_some() {
            json!({"status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"ok"}]}]})
        } else if body.get("contents").is_some() {
            json!({"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]})
        } else if body.get("system").is_some() {
            json!({"content":[{"type":"text","text":"ok"}],"stop_reason":"end_turn"})
        } else {
            json!({"choices":[{"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]})
        };
        seen.lock().unwrap().push(body);
        async move { Json(reply) }
    }));
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut router = DaemonRouter::new();
    register_kernel_commands(&mut router, Arc::clone(&manager));

    let cases = [
        (
            "openai-chat",
            "gpt-6.2-astra-2",
            "/reasoning_effort",
            json!({"reasoning_effort":"medium"}),
            json!("low"),
            json!("max"),
            json!("medium"),
        ),
        (
            "gateway",
            "gpt-6-astra-cf",
            "/reasoning/effort",
            json!({"reasoning":{"summary":null}}),
            json!("low"),
            json!("max"),
            json!("high"),
        ),
        (
            "anthropic",
            "claude-3-7-sonnet-local",
            "/thinking/budget_tokens",
            json!({"thinking":{"type":"enabled","budget_tokens":1400}}),
            json!(1024),
            json!(8191),
            json!(1400),
        ),
        (
            "gemini-native",
            "gemini-2.5-flash-local",
            "/generationConfig/thinkingConfig/thinkingBudget",
            json!({"generationConfig":{"thinkingConfig":{"thinkingBudget":256}}}),
            json!(512),
            json!(8192),
            json!(256),
        ),
        (
            "anthropic",
            "claude-3-7-sonnet-uncapped",
            "/thinking/budget_tokens",
            json!({}),
            json!(1024),
            json!(63999),
            Value::Null,
        ),
        (
            "gemini_native",
            "gemini-2.5-flash-uncapped",
            "/generationConfig/thinkingConfig/thinkingBudget",
            json!({}),
            json!(512),
            json!(24576),
            Value::Null,
        ),
        (
            "nvidia",
            "unlisted-chat-route",
            "/reasoning_effort",
            json!({}),
            json!("low"),
            json!("max"),
            Value::Null,
        ),
    ];
    let models: Vec<_> = cases
        .iter()
        .enumerate()
        .map(|(i, (provider, name, _, extra, ..))| {
            let mut model = json!({"id":format!("model-{i}"),"provider":provider,"model_name":name,
                "base_url":endpoint,"api_key":"local-only","max_tokens":8192,
                "reasoning":{"catalog":{"source":"auto"},"presets":[]},
                "custom_request_body":extra.to_string(),"custom_request_body_mode":"merge"});
            if *provider == "gateway" {
                model["request_url"] = json!(format!("{endpoint}/deployments/test/responses?api-version=test"));
                model["reasoning"]["default_preset"] = json!("high");
            }
            if name.ends_with("-uncapped") {
                model.as_object_mut().unwrap().remove("max_tokens");
                if *provider == "anthropic" {
                    model["context_window"] = json!(500_000);
                }
            }
            model
        })
        .collect();
    let ai = json!({"models":models,"providers":{"gateway":{"protocol":"openrouter","base_url":endpoint,"api_key":"local-only"}},
        "default_models":{"primary":"model-0"}});
    store.set_path("ai", ai.clone(), &events).await.unwrap();
    let sid = "standard-wire";
    let mut rx = events.subscribe();
    // Same session throughout: exercise both cold and hot model selection.
    for (i, (_, model, path, _, low, max, auto)) in cases.iter().enumerate() {
        let model_id = format!("model-{i}");
        for (step, (id, expected)) in [
            (Value::Null, auto),
            (json!("low"), low),
            (json!("MAX"), max),
            (Value::Null, auto),
        ]
        .into_iter()
        .enumerate()
        {
            let update = router
                .dispatch(
                    "update_session_model",
                    json!({"request":{
                        "sessionId":sid,"modelName":model_id,"reasoningPreset":id
                    }}),
                    events.clone(),
                )
                .await;
            assert!(update.error.is_none(), "{:?}", update.error);
            let turn_id = format!("turn-{i}-{step}");
            let start = router
                .dispatch(
                    "start_dialog_turn",
                    json!({"request":{
                        "sessionId":sid,"workspacePath":base,"modelId":model_id,
                        "turnId":turn_id,"agentType":"Standard","userInput":"Wire check"
                    }}),
                    events.clone(),
                )
                .await;
            assert!(start.error.is_none(), "{:?}", start.error);
            tokio::time::timeout(std::time::Duration::from_secs(10), async {
                loop {
                    let event = rx.recv().await.unwrap();
                    if event.payload["turnId"] == turn_id {
                        assert_ne!(
                            event.event, "agentic://dialog-turn-failed",
                            "{}",
                            event.payload
                        );
                        if event.event == "agentic://dialog-turn-completed" {
                            assert_eq!(event.payload["finishReason"], "complete");
                            break;
                        }
                    }
                }
            })
            .await
            .expect("Standard turn did not complete");
            let bodies = captured.lock().unwrap();
            assert_eq!(bodies.len(), i * 4 + step + 1, "one HTTP request per turn");
            let body = bodies.last().unwrap();
            if expected.is_null() {
                assert!(
                    body.pointer(path).is_none(),
                    "{model}: Auto must omit {path}"
                );
            } else {
                assert_eq!(body.pointer(path), Some(expected), "{model}: {id}");
            }
            if *model == "gpt-6-astra-cf" {
                assert_eq!(body.pointer("/reasoning/summary"), Some(&Value::Null));
                assert!(body.get("reasoning_effort").is_none());
            }
            if *model == "claude-3-7-sonnet-uncapped" {
                assert_eq!(body["max_tokens"], 64000);
            }
            if *model == "gemini-2.5-flash-uncapped" {
                assert!(body.pointer("/generationConfig/maxOutputTokens").is_none());
            }
            if body.get("contents").is_none() {
                assert_eq!(body["model"], json!(model));
            }
        }
    }
    assert_eq!(
        store.get_all().await["ai"],
        ai,
        "session controls must not rewrite model defaults"
    );
    server.abort();
    let _ = fs::remove_dir_all(&base);
}

#[tokio::test]
async fn open_session_applies_explicit_reasoning_effort_and_service_tier_with_empty_auto_presets() {
    let base = make_temp_base("open-reasoning-tier");
    let workdir = base.join("ws");
    fs::create_dir_all(&workdir).unwrap();
    let (config_store, manager) = build_test_manager(&base);
    let events = DaemonEventBus::new(64);

    let ai_cfg = json!({
        "models": [
            {
                "id": "gpt-6.2-astra-2",
                "name": "GPT",
                "model_name": "gpt-6.2-astra",
                "provider": "openai",
                "base_url": "https://gateway.example.com/v1",
                "api_key": "sk-test",
                "enabled": true,
                "reasoning": {
                    "catalog": { "source": "auto" },
                    "presets": []
                }
            }
        ],
        "default_models": {
            "primary": "gpt-6.2-astra-2"
        }
    });
    config_store.set_path("ai", ai_cfg, &events).await.unwrap();

    let summary = manager
        .open_session(
            OpenKernelSessionRequest {
                session_id: "sess-delegated-max".to_string(),
                workspace_path: Some(workdir.to_string_lossy().into_owned()),
                model_id: Some("gpt-6.2-astra-2".to_string()),
                reasoning_effort: Some("MAX".to_string()),
                service_tier: Some("priority".to_string()),
                ..Default::default()
            },
            events.clone(),
        )
        .await
        .expect("open_session with reasoning_effort + service_tier");
    assert_eq!(summary.model, "gpt-6.2-astra");

    {
        let sess = manager.sessions.get("sess-delegated-max").unwrap();
        let guard = sess.value().lock().await;
        assert_eq!(guard.config().reasoning_effort.as_deref(), Some("max"));
        assert_eq!(guard.config().service_tier.as_deref(), Some("priority"));
    }

    // Re-opening an already-live session hot-swaps reasoning_effort & service_tier.
    manager
        .open_session(
            OpenKernelSessionRequest {
                session_id: "sess-delegated-max".to_string(),
                workspace_path: Some(workdir.to_string_lossy().into_owned()),
                reasoning_effort: Some("high".to_string()),
                service_tier: Some("flex".to_string()),
                ..Default::default()
            },
            events.clone(),
        )
        .await
        .expect("hot-swap open_session reasoning + tier");

    {
        let sess = manager.sessions.get("sess-delegated-max").unwrap();
        let guard = sess.value().lock().await;
        assert_eq!(guard.config().reasoning_effort.as_deref(), Some("high"));
        assert_eq!(guard.config().service_tier.as_deref(), Some("flex"));
    }

    let _ = fs::remove_dir_all(&base);
}

#[tokio::test]
async fn high_risk_shell_command_bypasses_session_grant_and_flags_warning() {
    let broker = DaemonPermissionBroker::new();
    broker.grant_permission("sess-risk", "bash", None, true);
    let publisher: RawEventPublisher = Arc::new(|_, _| {});
    let port = DaemonPermissionPort::new("sess-risk", broker.clone(), publisher);

    // Benign mutating command still uses the session grant cleanly.
    let benign = port
        .authorize(PermissionRequest {
            call_id: "c_ok".into(),
            tool_name: "bash".into(),
            description: "Run cargo test".into(),
            policy: BashPermissionPolicy::AlwaysAsk,
            intents: vec![PermissionIntent::ExecShell {
                command: "cargo test".into(),
                workdir: "/repo".into(),
            }],
        })
        .await;
    assert!(matches!(benign, ApprovalDecision::Allow));

    // Destructive high-risk command MUST bypass broad session grant and wait for explicit approval.
    let broker_for_resolve = broker.clone();
    let handle = tokio::spawn(async move {
        port.authorize(PermissionRequest {
            call_id: "c_danger".into(),
            tool_name: "bash".into(),
            description: "Push branch".into(),
            policy: BashPermissionPolicy::AlwaysAsk,
            intents: vec![PermissionIntent::ExecShell {
                command: "git push --force origin main".into(),
                workdir: "/repo".into(),
            }],
        })
        .await
    });

    let mut saw_high_risk = false;
    for _ in 0..40 {
        let pending = broker_for_resolve.pending_requests(Some("sess-risk"));
        if let Some(req) = pending.first() {
            let desc = req
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or("");
            assert!(
                desc.starts_with("[HIGH RISK:"),
                "expected [HIGH RISK: ...] prefix, got: {desc}"
            );
            saw_high_risk = true;
            assert!(broker_for_resolve.resolve("c_danger", false, Some("blocked".into())));
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(saw_high_risk, "high-risk command should have queued an approval request");
    let decision = handle.await.unwrap();
    assert!(matches!(decision, ApprovalDecision::Deny(_)));
}

#[tokio::test]
async fn kernel_session_injects_persona_and_session_id_and_backfills_job_start_session_id() {
    let base = make_temp_base("persona-job-backfill");
    let assistant_dir = base.join("assistant-ws");
    fs::create_dir_all(&assistant_dir).unwrap();
    fs::write(assistant_dir.join("SOUL.md"), "# SOUL\n保持简洁务实。").unwrap();
    fs::write(assistant_dir.join("USER.md"), "# USER\n偏好非阻塞后台任务。").unwrap();
    let ws_path = base.join("workspaces.json");
    fs::write(
        &ws_path,
        serde_json::to_string_pretty(&json!({
            "format_version": 1,
            "product_id": "flint",
            "workspaces": {
                "ws-asst-1": {
                    "id": "ws-asst-1",
                    "name": "哈基米",
                    "rootPath": assistant_dir.to_string_lossy(),
                    "workspaceType": "Other",
                    "workspaceKind": "assistant",
                    "isAvailable": true,
                    "assistantId": "94180596",
                    "openedAt": "2026-01-01T00:00:00Z",
                    "lastAccessed": "2026-01-01T00:00:00Z",
                    "tags": ["assistant"]
                }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let config_store = Arc::new(ConfigStore::new(base.join("config").join("app.json")));
    let workspace_store = Arc::new(WorkspaceStore::new(ws_path));
    let session_store = Arc::new(SessionStore::new(base.join("sessions")));
    let manager = Arc::new(DaemonKernelManager::new(
        base.clone(),
        Arc::clone(&config_store),
        workspace_store,
        session_store,
    ));
    let events = DaemonEventBus::new(32);
    seed_test_config(&config_store, &events).await;
    let captured_sid = Arc::new(std::sync::Mutex::new(None::<String>));
    let captured_sid_clone = Arc::clone(&captured_sid);
    let invoker: OrchestrationToolInvoker = Arc::new(move |name, args, _workdir, _sid| {
        let captured = Arc::clone(&captured_sid_clone);
        Box::pin(async move {
            assert_eq!(name, "job_start");
            let sid = args
                .get("sessionId")
                .and_then(Value::as_str)
                .map(ToString::to_string);
            *captured.lock().unwrap() = sid.clone();
            Ok(json!({ "ok": true, "sessionId": sid }))
        })
    });
    manager.attach_orchestration_invoker(
        vec![OrchestrationToolDef {
            name: "job_start".to_string(),
            description: "Start a background job.".to_string(),
            input_schema: json!({ "type": "object" }),
            eager: false,
            concurrency_safe: false,
        }],
        invoker,
    );

    manager
        .open_session(
            OpenKernelSessionRequest {
                session_id: "sess-persona-1".to_string(),
                workspace_path: Some(assistant_dir.to_string_lossy().into_owned()),
                workspace_id: Some("ws-asst-1".to_string()),
                remote_connection_id: None,
                preset_id: Some("standard".to_string()),
                model_id: Some("gpt-primary".to_string()),
                reasoning_effort: None,
                service_tier: None,
                permission_policy: None,
                assistant_id: Some("94180596".to_string()),
                is_assistant_workspace: Some(true),
                inject_chief_context: None,
                legacy_session_dir: None,
            },
            events,
        )
        .await
        .unwrap();

    let sess = manager
        .sessions
        .get("sess-persona-1")
        .map(|e| Arc::clone(e.value()))
        .unwrap();
    let guard = sess.lock().await;
    let rendered = guard.extensions().render_system_prompt("BASE");
    assert!(rendered.contains("保持简洁务实"), "应注入 SOUL.md 内容");
    assert!(rendered.contains("偏好非阻塞后台任务"), "应注入 USER.md 内容");
    assert!(
        rendered.contains("Current Flint Session ID: `sess-persona-1`"),
        "应注入当前会话 ID 供 job_start 使用"
    );

    // 省略 sessionId 调用 job_start 时应自动回填当前会话 ID。
    let tool = guard.tools().get("job_start").expect("job_start must be mounted");
    let ctx = ToolCtx {
        session_id: guard.session_id().to_string(),
        session_dir: guard.session_dir().to_path_buf(),
        turn_id: "t1".to_string(),
        call_id: "c1".to_string(),
        config: Arc::new(guard.config().clone()),
        ports: guard.ports().clone(),
        cancel: tokio_util::sync::CancellationToken::new(),
    };
    let out = tool
        .execute(
            json!({ "title": "test", "command": "echo hi" }),
            &ctx,
            Arc::new(|_| {}),
        )
        .await
        .unwrap();
    assert!(!out.is_error);
    assert_eq!(
        captured_sid.lock().unwrap().as_deref(),
        Some("sess-persona-1")
    );
}

#[tokio::test]
async fn switch_preset_is_idempotent_and_preserved_against_default_standard_agent_type() {
    let base = make_temp_base("preset-preserve");
    let ws_dir = base.join("ws");
    fs::create_dir_all(&ws_dir).unwrap();
    let config_store = Arc::new(ConfigStore::new(base.join("config").join("app.json")));
    let workspace_store = Arc::new(WorkspaceStore::new(base.join("workspaces.json")));
    let session_store = Arc::new(SessionStore::new(base.join("sessions")));
    let manager = Arc::new(DaemonKernelManager::new(
        base.clone(),
        Arc::clone(&config_store),
        workspace_store,
        session_store,
    ));
    let events = DaemonEventBus::new(32);
    seed_test_config(&config_store, &events).await;

    manager
        .open_session(
            OpenKernelSessionRequest {
                session_id: "sess-mode-keep".to_string(),
                workspace_path: Some(ws_dir.to_string_lossy().into_owned()),
                workspace_id: None,
                remote_connection_id: None,
                preset_id: Some("standard".to_string()),
                model_id: Some("gpt-primary".to_string()),
                reasoning_effort: None,
                service_tier: None,
                permission_policy: None,
                assistant_id: None,
                is_assistant_workspace: None,
                inject_chief_context: None,
                legacy_session_dir: None,
            },
            events.clone(),
        )
        .await
        .unwrap();

    // 切到 freehand，再次切到 freehand 应幂等不重复写 mode_switch。
    let s1 = manager.switch_preset("sess-mode-keep", "freehand").await.unwrap();
    assert_eq!(s1.preset_id, "freehand");
    let s2 = manager.switch_preset("sess-mode-keep", "freehand").await.unwrap();
    assert_eq!(s2.preset_id, "freehand");
    assert_eq!(
        manager.active_or_selected_preset("sess-mode-keep").await.as_deref(),
        Some("freehand")
    );

    let jsonl = fs::read_to_string(base.join("kernel_sessions").join("sess-mode-keep").join("session.jsonl")).unwrap();
    let mode_switches = jsonl.lines().filter(|l| l.contains("\"kind\":\"mode_switch\"")).count();
    assert_eq!(mode_switches, 1, "重复切到相同 preset 不应写冗余 mode_switch");

    // 模拟 ensureReady 不带 preset_id 再次 open_session：应保持 freehand，不切回 standard。
    let s3 = manager
        .open_session(
            OpenKernelSessionRequest {
                session_id: "sess-mode-keep".to_string(),
                workspace_path: Some(ws_dir.to_string_lossy().into_owned()),
                workspace_id: None,
                remote_connection_id: None,
                preset_id: None,
                model_id: None,
                reasoning_effort: None,
                service_tier: None,
                permission_policy: None,
                assistant_id: None,
                is_assistant_workspace: None,
                inject_chief_context: None,
                legacy_session_dir: None,
            },
            events,
        )
        .await
        .unwrap();
    assert_eq!(s3.preset_id, "freehand");
}

#[tokio::test]
async fn generate_image_tool_syncs_with_media_config_and_skips_readonly_presets() {
    let base = make_temp_base("gen-img-sync");
    let ws_dir = base.join("ws");
    fs::create_dir_all(&ws_dir).unwrap();
    let (config_store, manager) = build_test_manager(&base);
    let events = DaemonEventBus::new(32);
    seed_test_config(&config_store, &events).await;

    let open_req = |preset: &str| OpenKernelSessionRequest {
        session_id: "sess-gen-img-sync".to_string(),
        workspace_path: Some(ws_dir.to_string_lossy().into_owned()),
        preset_id: Some(preset.to_string()),
        ..Default::default()
    };

    // 1. No media config -> tool is absent.
    manager.open_session(open_req("standard"), events.clone()).await.unwrap();
    {
        let sess = manager.sessions.get("sess-gen-img-sync").unwrap().clone();
        let guard = sess.lock().await;
        assert!(guard.tools().get("generate_image").is_none());
    }

    // 2. Enable an image service -> tool appears eagerly on standard preset.
    config_store
        .set_path(
            "media",
            json!({
                "default_image_service": "svc-img",
                "image_services": [{
                    "id": "svc-img",
                    "name": "Test Image",
                    "dialect": "openai_images",
                    "base_url": "https://example.invalid/v1",
                    "model_name": "gpt-image-test",
                    "api_key": "sk-test-image",
                    "auth": { "type": "api_key" },
                    "enabled": true,
                    "params": { "n": 1 }
                }]
            }),
            &events,
        )
        .await
        .unwrap();
    manager.open_session(open_req("standard"), events.clone()).await.unwrap();
    {
        let sess = manager.sessions.get("sess-gen-img-sync").unwrap().clone();
        let guard = sess.lock().await;
        let tool = guard.tools().get("generate_image").expect("generate_image mounted");
        assert_eq!(tool.exposure(), ToolExposure::Eager);
    }

    // 3. Switch to read-only preset -> tool is removed.
    manager.switch_preset("sess-gen-img-sync", "research").await.unwrap();
    {
        let sess = manager.sessions.get("sess-gen-img-sync").unwrap().clone();
        let guard = sess.lock().await;
        assert!(guard.tools().get("generate_image").is_none());
    }

    // 4. Switch back to standard -> tool returns.
    manager.switch_preset("sess-gen-img-sync", "standard").await.unwrap();
    {
        let sess = manager.sessions.get("sess-gen-img-sync").unwrap().clone();
        let guard = sess.lock().await;
        assert!(guard.tools().get("generate_image").is_some());
    }

    // 5. Subscription-only service -> not supported by daemon, tool is not mounted.
    config_store
        .set_path(
            "media",
            json!({
                "default_image_service": "svc-sub",
                "image_services": [{
                    "id": "svc-sub",
                    "name": "Codex Sub",
                    "dialect": "chatgpt_codex",
                    "base_url": "",
                    "model_name": "",
                    "api_key": "",
                    "auth": { "type": "subscription", "provider": "codex" },
                    "enabled": true
                }]
            }),
            &events,
        )
        .await
        .unwrap();
    manager.open_session(open_req("standard"), events.clone()).await.unwrap();
    {
        let sess = manager.sessions.get("sess-gen-img-sync").unwrap().clone();
        let guard = sess.lock().await;
        assert!(
            guard.tools().get("generate_image").is_none(),
            "subscription-only image service should not mount generate_image in daemon"
        );
    }

    // 6. Disable API-key service -> tool is removed on next sync.
    config_store
        .set_path(
            "media",
            json!({
                "default_image_service": "svc-img",
                "image_services": [{
                    "id": "svc-img",
                    "name": "Test Image",
                    "dialect": "openai_images",
                    "base_url": "https://example.invalid/v1",
                    "model_name": "gpt-image-test",
                    "api_key": "sk-test-image",
                    "auth": { "type": "api_key" },
                    "enabled": false,
                    "params": { "n": 1 }
                }]
            }),
            &events,
        )
        .await
        .unwrap();
    manager.open_session(open_req("standard"), events).await.unwrap();
    {
        let sess = manager.sessions.get("sess-gen-img-sync").unwrap().clone();
        let guard = sess.lock().await;
        assert!(guard.tools().get("generate_image").is_none());
    }
}

#[tokio::test]
async fn generate_image_tool_persists_image_and_matches_card_contract() {
    use axum::{extract::State, http::HeaderMap, routing::post, Json, Router};
    use base64::{engine::general_purpose::STANDARD, Engine as _};

    const ONE_BY_ONE_PNG: &[u8] = &[
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
        0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
        0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
        0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
        0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
        0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ];

    let captured = Arc::new(Mutex::new(None::<(String, Value)>));
    let app = Router::new()
        .route(
            "/v1/images/generations",
            post(
                |State(cap): State<Arc<Mutex<Option<(String, Value)>>>>,
                 headers: HeaderMap,
                 Json(body): Json<Value>| async move {
                    let auth = headers
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_string();
                    *cap.lock().await = Some((auth, body));
                    let encoded = STANDARD.encode(ONE_BY_ONE_PNG);
                    Json(json!({
                        "data": [
                            { "b64_json": encoded },
                            { "b64_json": encoded }
                        ]
                    }))
                },
            ),
        )
        .with_state(Arc::clone(&captured));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let base = make_temp_base("gen-img-exec");
    let ws_dir = base.join("ws");
    fs::create_dir_all(&ws_dir).unwrap();
    let (config_store, manager) = build_test_manager(&base);
    let events = DaemonEventBus::new(32);
    seed_test_config(&config_store, &events).await;
    config_store
        .set_path(
            "media",
            json!({
                "default_image_service": "svc-local",
                "image_services": [{
                    "id": "svc-local",
                    "name": "Local Mock",
                    "dialect": "openai_images",
                    "base_url": format!("http://{addr}/v1"),
                    "model_name": "gpt-image-mock",
                    "api_key": "sk-mock-secret",
                    "auth": { "type": "api_key" },
                    "enabled": true,
                    "params": { "n": 1, "size": "512x512" }
                }]
            }),
            &events,
        )
        .await
        .unwrap();

    manager
        .open_session(
            OpenKernelSessionRequest {
                session_id: "sess-img".into(),
                workspace_path: Some(ws_dir.to_string_lossy().into_owned()),
                preset_id: Some("standard".into()),
                ..Default::default()
            },
            events,
        )
        .await
        .unwrap();
    let (tool, cfg) = {
        let sess = manager.sessions.get("sess-img").unwrap().clone();
        let guard = sess.lock().await;
        (
            guard
                .tools()
                .get("generate_image")
                .expect("generate_image must be mounted"),
            Arc::new(guard.config().clone()),
        )
    };
    let ctx = ToolCtx {
        session_id: "sess-img".into(),
        session_dir: base.join("sess"),
        turn_id: "turn-1".into(),
        call_id: "call-1".into(),
        config: cfg,
        ports: HostPorts {
            workspace: Arc::new(flint_kernel::LocalWorkspacePort::new(ws_dir.clone())),
            permissions: Arc::new(DaemonPermissionPort::new(
                "sess-img",
                manager.permission_broker.clone(),
                Arc::new(|_, _| {}),
            )),
            user_input: None,
            checkpoints: Arc::new(flint_kernel::NoopCheckpointPort),
            events: Arc::new(flint_kernel::NoopEventSink),
        },
        cancel: tokio_util::sync::CancellationToken::new(),
    };
    let out = tool
        .execute(
            json!({
                "prompt": "a puppy running in a vegetable garden",
                "size": "1024x1024",
                "n": 2
            }),
            &ctx,
            flint_kernel::noop_update_sink(),
        )
        .await
        .unwrap();

    server.abort();

    let (auth, body) = captured.lock().await.clone().expect("request captured");
    assert_eq!(auth, "Bearer sk-mock-secret");
    assert_eq!(body["model"], "gpt-image-mock");
    assert_eq!(body["prompt"], "a puppy running in a vegetable garden");
    assert_eq!(body["size"], "1024x1024");
    assert_eq!(body["n"], 2);

    assert!(out.images.is_empty(), "generated image bytes must not bloat LLM input");
    let data = out.structured_result.expect("structured result");
    assert_eq!(data["count"], 2);
    assert_eq!(data["service_id"], "svc-local");
    assert_eq!(data["service"], "Local Mock");
    assert_eq!(data["dialect"], "OpenAiImages");
    assert_eq!(data["model"], "gpt-image-mock");
    assert_eq!(data["mime_type"], "image/png");
    assert_eq!(data["bytes"], ONE_BY_ONE_PNG.len() as u64);
    let paths = data["paths"].as_array().expect("paths array");
    assert_eq!(paths.len(), 2);
    for p in paths {
        let path = PathBuf::from(p.as_str().unwrap());
        assert!(path.starts_with(ws_dir.join(".openbitfun").join("generated-images")));
        assert_eq!(fs::read(&path).unwrap(), ONE_BY_ONE_PNG);
    }
    assert_eq!(data["path"], paths[0]);
}

#[tokio::test]
async fn generate_image_rejects_ambiguous_multi_service_and_subscription_auth() {
    let base = make_temp_base("gen-img-errors");
    let (config_store, _) = build_test_manager(&base);
    let events = DaemonEventBus::new(32);

    // Multiple enabled services without default -> explicit error.
    config_store
        .set_path(
            "media",
            json!({
                "image_services": [
                    {
                        "id": "svc-1",
                        "name": "One",
                        "dialect": "openai_images",
                        "base_url": "https://example.invalid/v1",
                        "model_name": "m1",
                        "api_key": "k1",
                        "auth": { "type": "api_key" },
                        "enabled": true
                    },
                    {
                        "id": "svc-2",
                        "name": "Two",
                        "dialect": "openai_images",
                        "base_url": "https://example.invalid/v1",
                        "model_name": "m2",
                        "api_key": "k2",
                        "auth": { "type": "api_key" },
                        "enabled": true
                    }
                ]
            }),
            &events,
        )
        .await
        .unwrap();
    let err = crate::chat_ai::image_service_probe::generate_from_config(
        &config_store,
        crate::chat_ai::image_service_probe::ImageGenerationCall {
            service_id: None,
            prompt: "test",
            size: None,
            n: None,
            negative_prompt: None,
        },
    )
    .await
    .err()
    .expect("must reject ambiguous default");
    assert!(err.contains("Multiple image generation services"), "unexpected err: {err}");

    // Subscription service -> explicitly rejected without network call.
    config_store
        .set_path(
            "media",
            json!({
                "default_image_service": "svc-sub",
                "image_services": [{
                    "id": "svc-sub",
                    "name": "Sub",
                    "dialect": "chatgpt_codex",
                    "base_url": "",
                    "model_name": "",
                    "api_key": "",
                    "auth": { "type": "subscription", "provider": "codex" },
                    "enabled": true
                }]
            }),
            &events,
        )
        .await
        .unwrap();
    let err = crate::chat_ai::image_service_probe::generate_from_config(
        &config_store,
        crate::chat_ai::image_service_probe::ImageGenerationCall {
            service_id: None,
            prompt: "test",
            size: None,
            n: None,
            negative_prompt: None,
        },
    )
    .await
    .err()
    .expect("must reject subscription auth");
    assert!(
        err.contains("Subscription image generation is not supported"),
        "unexpected err: {err}"
    );
}

#[tokio::test]
async fn generate_image_tool_aborts_immediately_on_cancel() {
    use axum::{routing::post, Router};

    let app = Router::new().route(
        "/v1/images/generations",
        post(|| async {
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
            axum::Json(json!({ "data": [] }))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let base = make_temp_base("gen-img-cancel");
    let ws_dir = base.join("ws");
    fs::create_dir_all(&ws_dir).unwrap();
    let (config_store, manager) = build_test_manager(&base);
    let events = DaemonEventBus::new(32);
    seed_test_config(&config_store, &events).await;
    config_store
        .set_path(
            "media",
            json!({
                "default_image_service": "svc-slow",
                "image_services": [{
                    "id": "svc-slow",
                    "name": "Slow Mock",
                    "dialect": "openai_images",
                    "base_url": format!("http://{addr}/v1"),
                    "model_name": "gpt-image-mock",
                    "api_key": "sk-mock",
                    "auth": { "type": "api_key" },
                    "enabled": true
                }]
            }),
            &events,
        )
        .await
        .unwrap();

    manager
        .open_session(
            OpenKernelSessionRequest {
                session_id: "sess-img-cancel".into(),
                workspace_path: Some(ws_dir.to_string_lossy().into_owned()),
                preset_id: Some("standard".into()),
                ..Default::default()
            },
            events,
        )
        .await
        .unwrap();
    let (tool, cfg) = {
        let sess = manager.sessions.get("sess-img-cancel").unwrap().clone();
        let guard = sess.lock().await;
        (
            guard.tools().get("generate_image").expect("generate_image mounted"),
            Arc::new(guard.config().clone()),
        )
    };

    let cancel = tokio_util::sync::CancellationToken::new();
    let cancel_trigger = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        cancel_trigger.cancel();
    });

    let ctx = ToolCtx {
        session_id: "sess-img-cancel".into(),
        session_dir: base.join("sess"),
        turn_id: "turn-1".into(),
        call_id: "call-1".into(),
        config: cfg,
        ports: HostPorts {
            workspace: Arc::new(flint_kernel::LocalWorkspacePort::new(ws_dir)),
            permissions: Arc::new(DaemonPermissionPort::new(
                "sess-img-cancel",
                manager.permission_broker.clone(),
                Arc::new(|_, _| {}),
            )),
            user_input: None,
            checkpoints: Arc::new(flint_kernel::NoopCheckpointPort),
            events: Arc::new(flint_kernel::NoopEventSink),
        },
        cancel,
    };

    let started = Instant::now();
    let err = tool
        .execute(
            json!({ "prompt": "a puppy" }),
            &ctx,
            flint_kernel::noop_update_sink(),
        )
        .await
        .err()
        .expect("execution must cancel");
    server.abort();

    assert!(matches!(err, ToolError::Cancelled), "expected Cancelled, got {err:?}");
    assert!(
        started.elapsed() < std::time::Duration::from_secs(2),
        "cancellation took too long: {:?}",
        started.elapsed()
    );
}

#[test]
fn attach_image_display_metadata_preserves_queue_attachments_and_fallbacks() {
    // 1. manage_dialog_queue remote_image attachments preserve id/name/mime/path/data_url
    let queue_message = json!({
        "content": "describe these",
        "attachments": [
            {
                "kind": "remote_image",
                "id": "img-clip-1",
                "metadata": {
                    "dataUrl": "data:image/png;base64,AAAA",
                    "mimeType": "image/png",
                    "metadata": { "name": "screenshot.png" }
                }
            },
            {
                "kind": "remote_image",
                "id": "img-local-2",
                "metadata": {
                    "imagePath": "C:/pics/photo.jpg",
                    "mimeType": "image/jpeg",
                    "metadata": { "name": "photo.jpg" }
                }
            }
        ]
    });
    let mut meta = Some(json!({ "composerPresentation": { "version": 1 } }));
    attach_image_display_metadata(&mut meta, Some(&queue_message), &[]);
    let images = meta.as_ref().unwrap()["images"].as_array().unwrap();
    assert_eq!(images.len(), 2);
    assert_eq!(images[0]["id"], "img-clip-1");
    assert_eq!(images[0]["name"], "screenshot.png");
    assert_eq!(images[0]["mime_type"], "image/png");
    assert_eq!(images[0]["data_url"], "data:image/png;base64,AAAA");
    assert_eq!(images[1]["id"], "img-local-2");
    assert_eq!(images[1]["name"], "photo.jpg");
    assert_eq!(images[1]["mime_type"], "image/jpeg");
    assert_eq!(images[1]["image_path"], "C:/pics/photo.jpg");
    assert_eq!(meta.as_ref().unwrap()["composerPresentation"]["version"], 1);

    // 2. Fallback from already-extracted input_image parts (e.g. dispatch_kernel_turn)
    let mut fallback_meta: Option<Value> = None;
    let parts = vec![
        json!({ "type": "input_image", "image_url": "data:image/webp;base64,BBBB" }),
        json!({ "type": "input_image", "image_url": "data:image/png;base64,CCCC" }),
    ];
    attach_image_display_metadata(&mut fallback_meta, None, &parts);
    let fallback_images = fallback_meta.as_ref().unwrap()["images"].as_array().unwrap();
    assert_eq!(fallback_images.len(), 2);
    assert_eq!(fallback_images[0]["id"], "image-1");
    assert_eq!(fallback_images[0]["mime_type"], "image/webp");
    assert_eq!(fallback_images[0]["data_url"], "data:image/webp;base64,BBBB");
    assert_eq!(fallback_images[1]["id"], "image-2");
    assert_eq!(fallback_images[1]["data_url"], "data:image/png;base64,CCCC");

    // 3. Existing non-empty metadata.images is never overwritten
    let mut preserved = Some(json!({ "images": [{ "id": "keep-me", "data_url": "data:image/png;base64,KEEP" }] }));
    attach_image_display_metadata(&mut preserved, Some(&queue_message), &parts);
    assert_eq!(preserved.unwrap()["images"][0]["id"], "keep-me");
}
