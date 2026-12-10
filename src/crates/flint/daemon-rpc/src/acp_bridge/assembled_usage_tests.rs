//! Offline composition test. Only the upstream model HTTP responses and the ACP client's
//! terminal usage report are fixtures. Sessions, tool execution, stores, bus and RPCs are real.
use super::*;
use crate::{register_all_commands_with_roots, DaemonRouter};
use axum::{routing::post, Json, Router};
use chrono::{DateTime, Utc};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::sync::broadcast;
use tokio::time::{timeout, Duration};

async fn rpc(router: &DaemonRouter, bus: &DaemonEventBus, name: &str, args: Value) -> Value {
    let result = router.dispatch(name, args, bus.clone()).await;
    assert_eq!(result.error, None, "{name}");
    result.result.unwrap()
}

async fn terminal(
    rx: &mut broadcast::Receiver<crate::HostEventEnvelope>,
    session: &str,
) -> Vec<Value> {
    timeout(Duration::from_secs(30), async {
        let mut receipts = Vec::new();
        loop {
            let event = rx.recv().await.unwrap();
            let p = event.payload;
            if event.event == "token_usage://recorded" {
                receipts.push(p);
            } else if p["sessionId"] == session {
                match event.event.as_str() {
                    "agentic://dialog-turn-completed" => return receipts,
                    "agentic://dialog-turn-failed" | "agentic://dialog-turn-cancelled" => {
                        panic!("unexpected terminal: {p}")
                    }
                    _ => {}
                }
            }
        }
    })
    .await
    .expect("timed out waiting for native turn")
}

async fn model_provider() -> (String, tokio::task::JoinHandle<()>) {
    let calls = Arc::new(AtomicUsize::new(0));
    let app = Router::new()
        .route("/chat", post(move |Json(body): Json<Value>| {
            let n = calls.fetch_add(1, Ordering::SeqCst);
            async move {
                assert_eq!(body["model"], "shared-wire");
                let answer = json!({"role":"assistant","content":"done"});
                let (message, reason, usage) = match n {
                    0 => {
                        let args = json!({"name":"AgentSpawn","arguments":{
                            "agent":"Explore","model_id":"fast","prompt":"Read the fixture."
                        }});
                        (json!({"role":"assistant","content":null,"tool_calls":[{
                            "id":"child-call","type":"function","function":{
                                "name":"CallDeferredTool","arguments":args.to_string()
                            }
                        }]}), "tool_calls", json!({"prompt_tokens":100,"completion_tokens":10,
                            "prompt_tokens_details":{"cached_tokens":25,"cache_write_tokens":5}}))
                    }
                    1 => (answer, "stop", json!({"prompt_tokens":200,"completion_tokens":14})),
                    _ => (answer, "stop", json!({"prompt_tokens":30,"completion_tokens":7,
                        "prompt_tokens_details":{"cached_tokens":0}})),
                };
                Json(json!({"id":format!("reply-{n}"),"model":"served-main",
                    "choices":[{"index":0,"message":message,"finish_reason":reason}],"usage":usage}))
            }
        }))
        .route("/child", post(|Json(body): Json<Value>| async move {
            assert_eq!(body["model"], "shared-wire");
            Json(json!({"id":"child-reply","type":"message","role":"assistant","model":"served-child",
                "content":[{"type":"text","text":"child done"}],"stop_reason":"end_turn",
                "usage":{"input_tokens":16,"cache_read_input_tokens":20,
                    "cache_creation_input_tokens":4,"output_tokens":8}}))
        }));
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (base, server)
}

fn by_name(stats: &Value, dimension: &str) -> BTreeMap<String, u64> {
    stats[dimension]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| {
            (
                entry["name"].as_str().unwrap().into(),
                entry["tokens"].as_u64().unwrap(),
            )
        })
        .collect()
}

// Independent fixed-offset oracle. Nepal's :45 offset catches UTC-hour truncation;
// the historical receipt crosses local midnight while still on the previous UTC day.
fn check_trend(stats: &Value, rows: &[Value], seconds: i64) {
    let offset = 5 * 3600 + 45 * 60;
    let mut expected = BTreeMap::<i64, u64>::new();
    for row in rows {
        let timestamp = row["timestamp"]
            .as_str()
            .unwrap()
            .parse::<DateTime<Utc>>()
            .unwrap()
            .timestamp();
        let bucket = (timestamp + offset).div_euclid(seconds) * seconds - offset;
        *expected.entry(bucket).or_default() += row["totalTokens"].as_u64().unwrap();
    }
    let actual: BTreeMap<_, _> = stats["trend"]
        .as_array()
        .unwrap()
        .iter()
        .map(|point| {
            let bucket = point["bucket"]
                .as_str()
                .unwrap()
                .parse::<DateTime<Utc>>()
                .unwrap()
                .timestamp();
            (bucket, point["totalTokens"].as_u64().unwrap())
        })
        .collect();
    assert_eq!(actual, expected);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn assembled_native_acp_and_history_share_one_usage_ledger() {
    let root = std::env::temp_dir().join(format!("flint-assembled-usage-{}", uuid::Uuid::new_v4()));
    let roots = FlintStorageRoots::from_test_root(root.clone());
    let (base, server) = model_provider().await;
    let config_path = roots.user_root.join("config/app.json");
    crate::config::atomic_write_json(&config_path, &json!({"ai":{
        "models":[
            {"id":"cfg-main","name":"Route M","model_name":"shared-wire","provider":"openai",
                "metadata":{"providerName":"Supplier M","group":"Group N","provider_instance_id":"fleet"},
                "api_key":"offline","base_url":base,"request_url":format!("{base}/chat?key=fixture")},
            {"id":"cfg-child","name":"Route C","model_name":"shared-wire","provider":"anthropic",
                "metadata":{"providerName":"Supplier C","group":"Group N","provider_instance_id":"fleet"},
                "api_key":"offline","base_url":base,"request_url":format!("{base}/child")}
        ],
        "default_models":{"primary":"cfg-main","fast":"cfg-child"}
    }})).unwrap();
    let config = Arc::new(crate::config::ConfigStore::new(config_path));
    let workspaces = Arc::new(WorkspaceStore::with_roots(roots.clone()));
    let owner = workspaces
        .create_assistant_workspace(Some("Owner A"), None, None)
        .await
        .unwrap();
    let delegate = workspaces
        .create_assistant_workspace(Some("Owner B"), None, None)
        .await
        .unwrap();
    let aid = owner
        .assistant_id
        .clone()
        .unwrap_or_else(|| owner.id.clone());
    let bid = delegate
        .assistant_id
        .clone()
        .unwrap_or_else(|| delegate.id.clone());
    let sessions = Arc::new(crate::sessions::SessionStore::with_roots(
        roots.clone(),
        Some(workspaces.clone()),
    ));
    let mut router = DaemonRouter::new();
    register_all_commands_with_roots(
        &mut router,
        "test",
        roots.clone(),
        config,
        workspaces,
        sessions.clone(),
        Arc::new(crate::system::AccountIdentityStore::new(
            root.join("account.json"),
        )),
    );
    let router = Arc::new(router);
    let bus = DaemonEventBus::new(1024);
    for init in &router.before_ready_hooks {
        init(&router, bus.clone()).await.unwrap();
    }

    let history = json!({"id":"history-row","timestamp":"2019-06-30T18:43:00Z",
        "sessionId":"main","turnId":"old","workspaceId":owner.id,"assistantId":aid,
        "modelConfigId":"old","effectiveModelName":"legacy","providerName":"Legacy Group",
        "channelName":"Legacy Route","inputTokens":20,"outputTokens":3,"totalTokens":23,
        "cachedTokensAvailable":true,"cachedTokens":10,"cacheWriteTokens":1});
    crate::config::atomic_write_json(
        &roots
            .user_root
            .join("data/token_usage/records/2019-06-30.json"),
        &json!({"records":[history]}),
    )
    .unwrap();
    let bucket = roots.local_workspace_sessions_dir(std::path::Path::new(&owner.root_path));
    let metadata = |id: &str| {
        json!({"sessionId":id,"sessionName":"Published fixture",
        "workspaceId":owner.id,"workspacePath":owner.root_path,"sessionKind":"standard",
        "agentType":"Standard","turnCount":1,"modelName":"obsolete selection","createdAt":1,"lastActiveAt":2})
    };
    crate::config::atomic_write_json(&bucket.join("main/metadata.json"), &metadata("main"))
        .unwrap();
    let mut rx = bus.subscribe();
    rpc(
        &router,
        &bus,
        "start_dialog_turn",
        json!({"sessionId":"main","turnId":"native-turn",
        "workspaceId":owner.id,"userInput":"Inspect the fixture.","modelId":"primary"}),
    )
    .await;
    let mut live = terminal(&mut rx, "main").await;
    assert_eq!(live.len(), 3, "{live:?}");
    let totals: Vec<_> = live
        .iter()
        .map(|r| r["totalTokens"].as_u64().unwrap())
        .collect();
    assert_eq!(totals, [110, 48, 214]); // model, actual AgentSpawn (another binding), model
    for r in &live {
        assert_eq!(r["workspaceId"], owner.id);
        assert_eq!(r["assistantId"], aid);
        assert_eq!(r["effectiveModelName"], "shared-wire");
    }
    let child = &live[1];
    let child_id = child["sessionId"].as_str().unwrap();
    assert_ne!(child_id, "main");
    assert_eq!(child["isSubagent"], true);
    assert_eq!(child["modelConfigId"], "cfg-child");
    assert_eq!(child["responseModel"], "served-child");
    assert_eq!(child["providerName"], "Supplier C");
    assert_eq!(child["endpoint"], format!("{base}/child"));
    assert_eq!(child["inputTokens"], 40);
    assert_eq!(child["cachedTokens"], 20);
    assert_eq!(child["cacheWriteTokens"], 4);
    let mut hidden = metadata(child_id);
    hidden["sessionRelationship"] = json!({"kind":"subagent","parentSessionId":"main"});
    crate::config::atomic_write_json(&bucket.join(child_id).join("metadata.json"), &hidden)
        .unwrap();
    for r in [&live[0], &live[2]] {
        assert_eq!(r["isSubagent"], false);
        assert_eq!(r["turnId"], "native-turn");
        assert_eq!(r["modelConfigId"], "cfg-main");
        assert_eq!(r["responseModel"], "served-main");
        assert_eq!(r["providerName"], "Supplier M");
        assert_eq!(r["group"], "Group N");
        assert_eq!(r["providerInstanceId"], "fleet");
        assert_eq!(r["endpoint"], format!("{base}/chat")); // no credential query
    }
    assert_eq!(live[0]["cacheReportedInputTokens"], 100);
    assert_eq!(live[2]["cachedTokensAvailable"], false);
    assert_eq!(live[2]["cacheReportedInputTokens"], Value::Null);

    let dispatch = rpc(
        &router,
        &bus,
        "flint_super_agent_dispatch_mission",
        json!({"request":{
            "callerTier":"chief","leadAssistantId":bid,"title":"A fresh delegated session",
            "summary":"Report on the fixture","presetId":"standard","sessionPolicy":"new"
        }}),
    )
    .await;
    let did = dispatch["delegation"]["delegationId"]
        .as_str()
        .expect("top-level delegation");
    let delegated_sid = format!("flint-delegation-{did}");
    let delegated = terminal(&mut rx, &delegated_sid).await;
    assert_eq!(delegated.len(), 1);
    assert_eq!(delegated[0]["isSubagent"], false);
    assert_eq!(delegated[0]["workspaceId"], delegate.id);
    assert_eq!(delegated[0]["assistantId"], bid);
    assert_eq!(delegated[0]["cachedTokensAvailable"], true);
    assert_eq!(delegated[0]["cacheReportedInputTokens"], 30);
    live.extend(delegated);

    // Use the actual ACP bridge obtained from the composition root. Replay the external
    // terminal fixture at its receipt boundary; no installed ACP binary or login required.
    let acp = sessions.get_acp_bridge().unwrap();
    let scope = AcpWorkspaceScope::from_workspace(&roots, owner.clone(), None, None, None);
    let mut acp_events = bus.subscribe();
    for _ in 0..2 {
        let report = openbitfun_acp::client::AcpPromptUsage {
            model: Some("external-model".into()),
            usage: serde_json::from_value(
                json!({"inputTokens":60,"outputTokens":6,"totalTokens":66,
                "cachedReadTokens":12,"cachedWriteTokens":2}),
            )
            .unwrap(),
        };
        let receipt = acp_usage_record(
            report,
            "codex",
            "acp-fixture",
            "acp-turn",
            Some(owner.id.clone()),
            false,
        )
        .unwrap();
        acp.usage_target(Some(&scope), false, "acp-fixture")
            .unwrap()
            .persist(receipt, bus.clone())
            .await;
    }
    let mut external = Vec::new();
    while let Ok(e) = acp_events.try_recv() {
        if e.event == "token_usage://recorded" {
            external.push(e.payload);
        }
    }
    assert_eq!(external.len(), 1);
    live.extend(external);
    live.push(history);

    let query = |include: bool, granularity: &str| {
        json!({"request":{
            "timeRange":"all","timeZone":"Asia/Kathmandu","includeSubagent":include,"granularity":granularity
        }})
    };
    let day = rpc(
        &router,
        &bus,
        "get_token_usage_statistics",
        query(true, "day"),
    )
    .await;
    assert_eq!(day["totalRequests"], 6);
    assert_eq!(day["totalTokens"], 498);
    assert_eq!(day["mainTokens"], 450);
    assert_eq!(day["totalInputTokens"], 450);
    assert_eq!(day["totalOutputTokens"], 48);
    assert_eq!(day["totalCachedTokens"], 67);
    assert_eq!(day["totalCacheWriteTokens"], 12);
    assert_eq!(day["totalCacheReportedInputTokens"], 250);
    assert_eq!(day["cacheHitRate"].as_f64(), Some(67.0 / 250.0));
    let expected = |pairs: &[(&str, u64)]| {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), *v))
            .collect::<BTreeMap<_, _>>()
    };
    assert_eq!(
        by_name(&day, "byModel"),
        expected(&[
            ("served-main", 361),
            ("served-child", 48),
            ("legacy", 23),
            ("external-model", 66)
        ])
    );
    assert_eq!(
        by_name(&day, "byGroup"),
        expected(&[("Group N", 409), ("Legacy Group", 23), ("Codex", 66)])
    );
    assert_eq!(
        by_name(&day, "byChannel"),
        expected(&[
            ("Route M", 361),
            ("Route C", 48),
            ("Legacy Route", 23),
            ("Codex", 66)
        ])
    );
    assert_eq!(
        by_name(&day, "byAssistant"),
        expected(&[(&aid, 461), (&bid, 37)])
    );
    assert!(day["byGroup"].as_array().unwrap().iter().any(|group|
        group["key"] == "provider:fleet" && group["tokens"] == 409));
    let channels = day["byChannel"].as_array().unwrap();
    let routes: BTreeMap<_, _> = day["byAssistantChannel"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| {
            let ch = channels
                .iter()
                .find(|c| c["key"] == r["channelKey"])
                .unwrap();
            (
                (
                    r["assistantKey"].as_str().unwrap(),
                    ch["name"].as_str().unwrap(),
                ),
                r["tokens"].as_u64().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        routes,
        BTreeMap::from([
            ((aid.as_str(), "Route M"), 324),
            ((aid.as_str(), "Route C"), 48),
            ((aid.as_str(), "Legacy Route"), 23),
            ((aid.as_str(), "Codex"), 66),
            ((bid.as_str(), "Route M"), 37)
        ])
    );
    check_trend(&day, &live, 86400);
    let hour = rpc(
        &router,
        &bus,
        "get_token_usage_statistics",
        query(true, "hour"),
    )
    .await;
    check_trend(&hour, &live, 3600);
    let main = rpc(
        &router,
        &bus,
        "get_token_usage_statistics",
        query(false, "day"),
    )
    .await;
    assert_eq!(main["totalRequests"], 5);
    assert_eq!(main["totalTokens"], 450);
    assert_eq!(main["mainTokens"], 450);
    assert_eq!(main["cacheHitRate"].as_f64(), Some(47.0 / 210.0));
    assert!(!by_name(&main, "byChannel").contains_key("Route C"));
    let listed = rpc(
        &router,
        &bus,
        "list_sessions",
        json!({"workspaceId":owner.id}),
    )
    .await;
    let rows = listed.as_array().unwrap();
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert_eq!(rows[0]["sessionId"], "main");
    assert_eq!(rows[0]["totalTokens"], 347);
    assert_eq!(rows[0]["modelName"], "served-main");

    // An unwritable ledger does not turn a successful model call into an error.
    let pages = roots.user_root.join("data/token_usage/daemon-records");
    std::fs::rename(&pages, pages.with_file_name("saved-pages")).unwrap();
    std::fs::write(pages, "not a directory").unwrap();
    rpc(
        &router,
        &bus,
        "start_dialog_turn",
        json!({"sessionId":"main","turnId":"disk-error",
        "workspaceId":owner.id,"userInput":"One more turn."}),
    )
    .await;
    let mut failed_writes = terminal(&mut rx, "main").await;
    failed_writes.retain(|r| r["turnId"] == "disk-error");
    assert!(failed_writes.is_empty());
    router.run_shutdown_hooks(bus).await;
    server.abort();
    drop(router);
    let _ = std::fs::remove_dir_all(root);
}
