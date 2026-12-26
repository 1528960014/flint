//! Exercise the production queue and both engines. Only the upstream endpoints
//! are fixtures. No global ACP configuration, account, or existing session is used.
use super::*;
use crate::chief_delivery::ORIGIN;
use crate::config::ConfigStore;
use crate::sessions::SessionStore;
use axum::{routing::post, Json, Router};
use openbitfun_core::service::config::{ConfigManagerSettings, ConfigService};
use std::fs;
use tokio::time::{sleep, timeout, Duration};

const QUEUE: &str = "flint_turn_enqueue_or_steer";
const NOTICE: &str = "「协作交付」测试";

// A stdio ACP agent that holds the first prompt until the test has queued a second.
const PEER: &str = r#"
import json, pathlib, sys, time
root = pathlib.Path(sys.argv[1])
for line in sys.stdin:
    req = json.loads(line)
    if 'id' not in req: continue
    method = req['method']
    result = {}
    if method == 'initialize':
        result = {'protocolVersion': 1, 'agentCapabilities': {}}
    elif method == 'session/new':
        result = {'sessionId': 'agent-thread'}
    elif method == 'session/prompt':
        assert req['params']['sessionId'] == 'agent-thread'
        with (root/'wire').open('a') as wire:
            print(json.dumps(req['params']['prompt']), file=wire)
        while not (root/'release').exists(): time.sleep(.01)
        update = {'sessionUpdate':'agent_message_chunk', 'content':{'type':'text','text':'OK'}}
        print(json.dumps({'jsonrpc':'2.0','method':'session/update','params':{'sessionId':'agent-thread','update':update}}), flush=True)
        result = {'stopReason':'end_turn'}
    print(json.dumps({'jsonrpc':'2.0','id':req['id'],'result':result}), flush=True)
"#;

async fn rpc(router: &DaemonRouter, bus: &DaemonEventBus, method: &str, args: Value) -> Value {
    let frame = router.dispatch(method, args, bus.clone()).await;
    assert_eq!(frame.error, None, "{method}");
    frame.result.unwrap()
}

async fn run_delivery(acp: bool) {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let paths = Arc::new(PathManager::with_user_root_for_tests(dir.join("user")));
    let roots = FlintStorageRoots::new(
        paths.user_root_dir().into(),
        paths.user_data_dir(),
        paths.product_home_dir(),
    );
    let config = Arc::new(ConfigStore::new(dir.join("config/app.json")));
    let bus = DaemonEventBus::new(256);
    let workspaces = Arc::new(WorkspaceStore::with_roots(roots.clone()));
    let ws = workspaces
        .create_assistant_workspace(Some("Chief".into()), None, None)
        .await
        .unwrap();
    workspaces
        .update_workspace_info(&json!({"workspaceId":ws.id,"tags":["flint-chief"]}))
        .await
        .unwrap();
    let sessions = Arc::new(SessionStore::with_roots(
        roots.clone(),
        Some(workspaces.clone()),
    ));
    let bridge = Arc::new(DaemonAcpBridge::with_roots(roots.clone()));
    let sid = "chief-delivery-test";
    let mut server = None;
    if acp {
        let settings = ConfigManagerSettings {
            path_manager: Some(paths.clone()),
            ..Default::default()
        };
        let cfg = ConfigService::with_settings(settings).await.unwrap();
        let service = AcpClientService::new(Arc::new(cfg), paths).unwrap();
        service
            .configure_execution_journal(Arc::new(DaemonAcpJournalAdapter(
                bridge.event_journal.clone(),
            )))
            .unwrap();
        let python = if cfg!(windows) { "python" } else { "python3" };
        service
            .save_json_config(
                &json!({"fixture":{"command":python,"args":["-I","-c",PEER,dir]}}).to_string(),
            )
            .await
            .unwrap();
        service
            .create_flow_session_record_with_overrides(
                Path::new(&ws.root_path),
                &ws.id,
                &ws.root_path,
                "fixture",
                Some(sid),
                None,
                None,
            )
            .await
            .unwrap();
        assert!(bridge.service.set(service).is_ok());
        bridge.emitter_installed.set(()).unwrap();
        sessions.attach_acp_bridge(bridge.clone());
    } else {
        let base = dir.to_owned();
        let app = Router::new().route("/v1/chat/completions", post(move |Json(body): Json<Value>| {
            let base = base.clone();
            async move {
                use std::io::Write;
                let mut log = fs::OpenOptions::new().create(true).append(true).open(base.join("wire")).unwrap();
                writeln!(log, "{}", body["messages"].as_array().unwrap().last().unwrap()).unwrap();
                while !base.join("release").exists() { sleep(Duration::from_millis(10)).await; }
                ([("content-type", "text/event-stream")], concat!(
                    "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"OK\"},\"finish_reason\":null}]}\n\n",
                    "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
                    "data: [DONE]\n\n"))
            }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/v1", listener.local_addr().unwrap());
        server = Some(tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap()
        }));
        config.set_path("ai", json!({"models":[{"id":"fixture","provider":"openai-chat","model_name":"fixture","base_url":url,"api_key":"offline","enabled":true}],"default_models":{"primary":"fixture"}}), &bus).await.unwrap();
        crate::flint_native::persist_new_session_record(
            &sessions,
            &bus,
            sid,
            "Chief",
            "Standard",
            None,
            None,
            None,
            Some(&ws.id),
            Some(&ws.root_path),
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap();
    }
    let kernel = Arc::new(crate::kernel::DaemonKernelManager::new(
        dir.into(),
        config.clone(),
        workspaces.clone(),
        sessions.clone(),
    ));
    let native = Arc::new(crate::flint_native::FlintNativeStore::with_roots(
        roots.clone(),
    ));
    native.attach_runtime(
        kernel.clone(),
        workspaces.clone(),
        sessions.clone(),
        bridge.clone(),
        bus.clone(),
    );
    let mcp = crate::mcp_orchestration::DaemonMcpOrchestrationServer::new(
        roots,
        native.clone(),
        workspaces.clone(),
        sessions.clone(),
        config.clone(),
    );
    let mut router = DaemonRouter::new();
    crate::sessions::register_session_commands_with_kernel(
        &mut router,
        sessions.clone(),
        Some(kernel.clone()),
    );
    crate::chat_ai::register_chat_ai_commands_with_runtime(
        &mut router,
        config,
        sessions.clone(),
        None,
        Some(kernel),
    );
    let router = Arc::new(router);
    native.attach_delivery_router(&router);
    let mut events = bus.subscribe();
    let scope = json!({"sessionId":sid,"workspaceId":ws.id});
    let request = |n| json!({"sessionId":sid,"workspaceId":ws.id,"content":format!("private-report-{n}"),"mode":"queue","origin":ORIGIN,"composerDraft":{"value":NOTICE}});
    let first = rpc(&router, &bus, QUEUE, request(1)).await;
    assert_eq!(first["status"], "dispatched");
    let mut steer = request(3);
    steer["mode"] = json!("steer");
    assert!(router
        .dispatch(QUEUE, steer, bus.clone())
        .await
        .error
        .is_some());
    let second = rpc(&router, &bus, QUEUE, request(2)).await;
    assert_eq!(second["status"], "pending");
    for receipt in [&first, &second] {
        assert_eq!(receipt["content"], NOTICE);
        assert_eq!(receipt["origin"], ORIGIN);
        assert!(!receipt.to_string().contains("private-report"));
    }
    let list = rpc(&router, &bus, "flint_turn_queue_list", scope.clone()).await;
    assert!(!list.to_string().contains("private-report"));
    let mut started = Vec::new();
    let mut completed = Vec::new();
    timeout(Duration::from_secs(20), async {
        while completed.len() != 2 {
            if fs::read_to_string(dir.join("wire"))
                .unwrap_or_default()
                .contains("private-report-1")
            {
                fs::write(dir.join("release"), "go").unwrap();
            }
            let Ok(event) = timeout(Duration::from_millis(20), events.recv()).await else {
                continue;
            };
            let event = event.unwrap();
            let p = event.payload;
            assert!(
                !p.to_string().contains("private-report"),
                "{} leaked the private prompt",
                event.event
            );
            match event.event.as_str() {
                "agentic://dialog-turn-started" => {
                    assert_eq!(started.len(), completed.len());
                    assert_eq!(p["sessionId"], sid);
                    assert_eq!(p["userInput"], NOTICE);
                    assert_eq!(p["originalUserInput"], NOTICE);
                    assert_eq!(p["userMessageMetadata"]["origin"], ORIGIN);
                    started.push(p["turnId"].clone());
                }
                "agentic://dialog-turn-completed" => completed.push(p["turnId"].clone()),
                "agentic://dialog-turn-failed" | "agentic://dialog-turn-cancelled" => panic!("{p}"),
                _ => {}
            }
        }
    })
    .await
    .expect("delivery stalled");
    assert_eq!(started, vec![first["id"].clone(), second["id"].clone()]);
    assert_eq!(completed, started);
    let wire = fs::read_to_string(dir.join("wire")).unwrap();
    let requests: Vec<_> = wire.lines().collect();
    assert_eq!(requests.len(), 2);
    assert!(requests[0].contains("private-report-1"));
    assert!(requests[1].contains("private-report-2"));
    // Use the real MCP backend and L1 launch hook. Strict reuse of a missing L1
    // session fails before binding. It must wake the *original* Chief anyway.
    let lead = workspaces
        .create_assistant_workspace(Some("Lead".into()), None, None)
        .await
        .unwrap();
    let args = json!({
        "callerTier":"chief", "leadAssistantId":lead.assistant_id, "title":"test failure",
        "sessionPolicy":"reuse", "targetSessionId":"missing-child-session"
    });
    let dispatch = |args| {
        mcp.call_from_session(
            "super_agent_dispatch",
            args,
            Some(Path::new(&ws.root_path)),
            Some(sid.to_owned()),
        )
    };
    let mut forged = args.clone();
    forged["chiefDelivery"] = json!({"sessionId":"forged","workspaceId":"forged"});
    assert!(dispatch(forged)
        .await
        .unwrap_err()
        .contains("unexpected property chiefDelivery"));
    let result = dispatch(args).await.unwrap();
    let id = result["delegation"]["delegationId"].as_str().unwrap();
    timeout(Duration::from_secs(20), async {
        let mut starts = 0;
        loop {
            let event = events.recv().await.unwrap();
            let p = event.payload;
            if event.event == "flint://turn-queue-updated" {
                assert!(!p.to_string().contains("missing-child-session"));
            }
            if p["sessionId"] != sid {
                continue;
            }
            match event.event.as_str() {
                "agentic://dialog-turn-started" => {
                    starts += 1;
                    assert_eq!(p["userInput"], "「协作异常」test failure");
                    assert_eq!(p["userMessageMetadata"]["origin"], ORIGIN);
                }
                "agentic://dialog-turn-completed" => {
                    assert_eq!(starts, 1);
                    break;
                }
                "agentic://dialog-turn-failed" | "agentic://dialog-turn-cancelled" => panic!("{p}"),
                _ => {}
            }
        }
    })
    .await
    .expect("early failure did not reach the Chief");
    let wire = fs::read_to_string(dir.join("wire")).unwrap();
    assert_eq!(wire.lines().count(), 3);
    let delivery = wire.lines().last().unwrap();
    assert!(delivery.contains(id) && delivery.contains("missing-child-session"));
    assert!(native
        .super_agent_store()
        .claim_chief_delivery(id)
        .unwrap()
        .is_none());
    if acp {
        let history = rpc(&router, &bus, "load_session_turns", scope).await;
        assert_eq!(history.as_array().unwrap().len(), 3);
        assert!(!history.to_string().contains("missing-child-session"));
        assert!(history.to_string().contains(NOTICE));
        assert!(!history.to_string().contains("private-report"));
        bridge.shutdown().await;
    }
    if let Some(server) = server {
        server.abort();
    }
    let bucket = sessions
        .resolve_storage_directory(Some(&ws.id), Some(&ws.root_path), None)
        .await
        .unwrap();
    fs::remove_dir_all(bucket.join(sid)).unwrap();
    assert!(router
        .dispatch(QUEUE, request(3), bus.clone())
        .await
        .error
        .is_some());
    assert!(!bucket.join(sid).exists());
}

#[tokio::test]
async fn chief_delivery_runs_standard_queue_without_exposing_prompt() {
    run_delivery(false).await;
}

#[tokio::test]
async fn chief_delivery_runs_acp_stdio_queue_without_exposing_prompt() {
    run_delivery(true).await;
}

// A minimal stdio ACP agent supporting repeated session/new calls with unique remote ids.
const PEER_MULTI_SESSION: &str = r#"
import json, sys
counter = 0
for line in sys.stdin:
    req = json.loads(line)
    if 'id' not in req: continue
    method = req['method']
    result = {}
    if method == 'initialize':
        result = {'protocolVersion': 1, 'agentCapabilities': {}}
    elif method == 'session/new':
        counter += 1
        result = {'sessionId': f'agent-thread-{counter}'}
    elif method == 'session/prompt':
        result = {'stopReason': 'end_turn'}
    print(json.dumps({'jsonrpc': '2.0', 'id': req['id'], 'result': result}), flush=True)
"#;

#[tokio::test]
async fn acp_create_session_created_new_guard_and_auto_follow() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let paths = Arc::new(PathManager::with_user_root_for_tests(dir.join("user")));
    let roots = FlintStorageRoots::new(
        paths.user_root_dir().into(),
        paths.user_data_dir(),
        paths.product_home_dir(),
    );
    let bus = DaemonEventBus::new(64);
    let workspaces = Arc::new(WorkspaceStore::with_roots(roots.clone()));
    let sessions = Arc::new(SessionStore::with_roots(
        roots.clone(),
        Some(Arc::clone(&workspaces)),
    ));

    // Attach a real DaemonAcpBridge backed by a fixture stdio ACP agent so
    // `create_session` actually executes the `create_session_if_acp` branch.
    let bridge = Arc::new(DaemonAcpBridge::with_roots(roots.clone()));
    let settings = ConfigManagerSettings {
        path_manager: Some(Arc::clone(&paths)),
        ..Default::default()
    };
    let cfg = ConfigService::with_settings(settings).await.unwrap();
    let service = AcpClientService::new(Arc::new(cfg), paths).unwrap();
    service
        .configure_execution_journal(Arc::new(DaemonAcpJournalAdapter(
            bridge.event_journal.clone(),
        )))
        .unwrap();
    let python = if cfg!(windows) { "python" } else { "python3" };
    service
        .save_json_config(
            &json!({"fixture": {"command": python, "args": ["-I", "-c", PEER_MULTI_SESSION]}})
                .to_string(),
        )
        .await
        .unwrap();
    assert!(bridge.service.set(service).is_ok());
    bridge.emitter_installed.set(()).unwrap();
    sessions.attach_acp_bridge(Arc::clone(&bridge));

    let wx = Arc::new(crate::weixin_bridge::DaemonWeixinBridge::with_roots(
        &roots,
        Arc::clone(&workspaces),
        Arc::clone(&sessions),
    ));
    sessions.attach_weixin_bridge(Arc::downgrade(&wx));
    wx.attach_event_bus(bus.clone()).await;

    let assistant_ws = workspaces
        .create_assistant_workspace(Some("ACP 测试助理".into()), None, None)
        .await
        .unwrap();
    let mut router = DaemonRouter::new();
    crate::workspace::register_workspace_commands(&mut router, Arc::clone(&workspaces));
    crate::sessions::register_session_commands(&mut router, Arc::clone(&sessions));
    crate::weixin_bridge::register_weixin_bridge_commands(&mut router, Arc::clone(&wx));

    rpc(
        &router,
        &bus,
        "update_workspace_info",
        json!({
            "request": {
                "workspaceId": assistant_ws.id,
                "harnessType": "fixture"
            }
        }),
    )
    .await;

    let assistant_selector = assistant_ws
        .assistant_id
        .clone()
        .unwrap_or_else(|| assistant_ws.id.clone());
    wx.seed_enabled_for_test(Some(assistant_selector), true)
        .await;

    // 1. Explicit `agentType: "acp:fixture"` goes through `create_session_if_acp` and auto-follows.
    let old_acp_sid = "acp_fixture_old_session";
    let resp_1 = rpc(
        &router,
        &bus,
        "create_session",
        json!({
            "request": {
                "sessionId": old_acp_sid,
                "sessionName": "旧 ACP 会话",
                "agentType": "acp:fixture",
                "source": "desktop",
                "workspaceId": assistant_ws.id,
                "workspacePath": assistant_ws.root_path
            }
        }),
    )
    .await;
    assert_eq!(resp_1["agentType"], "acp:fixture");
    assert_eq!(resp_1["projectWorkspaceId"], assistant_ws.id);
    assert_eq!(
        wx.status().await.active_session_id.as_deref(),
        Some(old_acp_sid)
    );

    // 2. Omitting `agentType` resolves via workspace `harnessType = "fixture"` through ACP branch.
    let new_acp_sid = "acp_fixture_new_session";
    let resp_2 = rpc(
        &router,
        &bus,
        "create_session",
        json!({
            "request": {
                "sessionId": new_acp_sid,
                "sessionName": "新 ACP 会话",
                "source": "desktop",
                "workspaceId": assistant_ws.id,
                "workspacePath": assistant_ws.root_path
            }
        }),
    )
    .await;
    assert_eq!(resp_2["agentType"], "acp:fixture");
    assert_eq!(resp_2["projectWorkspaceId"], assistant_ws.id);
    assert_eq!(
        wx.status().await.active_session_id.as_deref(),
        Some(new_acp_sid)
    );

    // 3. Cross-scope reuse of an already-persisted sessionId MUST be blocked by
    //    `acp_session_created_new` (deleting the guard makes this assertion fail).
    let other_dir = dir.join("other-project");
    fs::create_dir_all(&other_dir).unwrap();
    let other_ws = workspaces
        .open_path(other_dir.to_string_lossy().as_ref())
        .await
        .unwrap();
    let reused_sid = "acp_reused_cross_scope_id";
    let seed_resp = rpc(
        &router,
        &bus,
        "create_session",
        json!({
            "request": {
                "sessionId": reused_sid,
                "sessionName": "其他工作区已有会话",
                "agentType": "agentic",
                "workspaceId": other_ws.id,
                "workspacePath": other_ws.root_path
            }
        }),
    )
    .await;
    assert_eq!(seed_resp["sessionId"], reused_sid);
    assert!(matches!(
        sessions.find_session_metadata_by_id(reused_sid).await,
        Ok(Some(_))
    ));
    let reused_resp = rpc(
        &router,
        &bus,
        "create_session",
        json!({
            "request": {
                "sessionId": reused_sid,
                "sessionName": "复用同 ID 的 ACP 会话",
                "agentType": "acp:fixture",
                "source": "desktop",
                "workspaceId": assistant_ws.id,
                "workspacePath": assistant_ws.root_path
            }
        }),
    )
    .await;
    assert_eq!(reused_resp["agentType"], "acp:fixture");
    assert_eq!(reused_resp["projectWorkspaceId"], assistant_ws.id);
    assert_eq!(
        wx.status().await.active_session_id.as_deref(),
        Some(new_acp_sid),
        "acp_session_created_new guard must prevent existing sessionId from hijacking WeChat binding"
    );

    // 4. Same-workspace retry with the old ACP sessionId fails and does not pull binding back.
    let retry_frame = router
        .dispatch(
            "create_session",
            json!({
                "request": {
                    "sessionId": old_acp_sid,
                    "sessionName": "重试旧 ACP 会话",
                    "agentType": "acp:fixture",
                    "source": "desktop",
                    "workspaceId": assistant_ws.id,
                    "workspacePath": assistant_ws.root_path
                }
            }),
            bus.clone(),
        )
        .await;
    assert!(retry_frame.error.is_some());
    assert_eq!(
        wx.status().await.active_session_id.as_deref(),
        Some(new_acp_sid)
    );

    bridge.shutdown().await;
}
