use super::*;
use crate::client::prompt::tests::Harness;
use openbitfun_core::service::config::ConfigManagerSettings;
use serde_json::Value;

async fn service() -> (tempfile::TempDir, Arc<AcpClientService>) {
    let root = tempfile::tempdir().unwrap();
    let paths = Arc::new(PathManager::with_user_root_for_tests(
        root.path().join("user"),
    ));
    let config = ConfigService::with_settings(ConfigManagerSettings {
        path_manager: Some(paths.clone()),
        ..Default::default()
    })
    .await
    .unwrap();
    let service = AcpClientService::new(Arc::new(config), paths).unwrap();
    // Drive the very same sweep explicitly, including across virtual time.
    service
        .idle_reaper_shutdown
        .lock()
        .unwrap()
        .take()
        .unwrap()
        .send(())
        .unwrap();
    (root, service)
}

async fn resident(
    service: &AcpClientService,
    session: &str,
    age: Duration,
) -> Arc<AcpClientConnection> {
    let id = session_client_connection_id("antigravity", session);
    let client = Arc::new(AcpClientConnection::new(
        id.clone(),
        "antigravity".into(),
        default_config_for_builtin_client("antigravity").unwrap(),
        None,
    ));
    client
        .last_used_epoch_ms
        .store(now_epoch_ms() - age.as_millis() as u64, Ordering::Release);
    *client.status.write().await = AcpClientStatus::Running;
    service.clients.insert(id, client.clone());
    client
}

fn update(sid: &str, fields: Value) -> Value {
    json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":sid,"update":fields}})
}

async fn count(client: &AcpClientConnection, expected: usize) {
    tokio::time::timeout(Duration::from_secs(3), async {
        while client.activity.active_count() != expected {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("transport forwards activity even without a foreground reader");
}

#[tokio::test]
async fn late_acp_task_updates_protect_the_original_from_both_ttl_and_lru() {
    for ttl in [IDLE_SESSION_CONNECTION_TTL, Duration::ZERO] {
        let (_root, service) = service().await;
        let chief = resident(&service, "chief", Duration::ZERO).await;
        let mut wire = Harness::with_activity(chief.activity.clone()).await;
        let sid = wire.active.session_id().to_string();
        let _attachment = chief.activity.attach(&sid);
        let (_stop, stop) = watch::channel(());
        let mut prompt = AcpPrompt::start(&wire.active, vec!["test".into()], None, None, stop);
        let req = wire.request().await;
        assert_eq!(req["method"], "session/prompt");
        wire.send(update(
            &sid,
            json!({"sessionUpdate":"tool_call","toolCallId":"timer",
            "title":"Run schedule","rawInput":{"DurationSeconds":1800},"status":"in_progress"}),
        ))
        .await;
        wire.send(json!({"jsonrpc":"2.0","id":req["id"],"result":{"stopReason":"end_turn"}}))
            .await;
        loop {
            if let SessionMessage::StopReason(reason) =
                prompt.read_update(&mut wire.active).await.unwrap()
            {
                assert_eq!(reason, StopReason::EndTurn);
                break;
            }
        }
        count(&chief, 1).await;
        // Task stays live across the real ten-minute policy in monotonic
        // time. Mirror that passage on the wall-clock stamp (no real sleep).
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(660)).await;
        tokio::time::resume();
        let before = now_epoch_ms() - 660_000;
        chief.last_used_epoch_ms.store(before, Ordering::Release);
        for (id, age) in [("other1", 120), ("other2", 60), ("new", 0)] {
            resident(&service, id, Duration::from_secs(age)).await;
        }
        // Exactly the production cap. TTL is also exceeded; ttl=0 exercises
        // LRU independently so that a TTL-only fix cannot pass.
        assert_eq!(
            service.reap_idle_session_connections(None, 3, ttl).await,
            ["other1"]
        );
        assert!(Arc::ptr_eq(
            &chief,
            &service.clients.get(&chief.id).unwrap()
        ));
        // No prompt, no metadata read and no consumer of ActiveSession.
        wire.send(update(
            &sid,
            json!({"sessionUpdate":"tool_call_update","toolCallId":"timer","status":"completed"}),
        ))
        .await;
        count(&chief, 0).await;
        assert_eq!(chief.last_used_epoch_ms(), before);
        resident(&service, "fourth", Duration::ZERO).await;
        assert_eq!(
            service.reap_idle_session_connections(None, 3, ttl).await,
            ["chief"]
        );
    }
}

#[tokio::test]
async fn completed_agy_launcher_is_not_a_completed_subagent() {
    let (_root, service) = service().await;
    let chief = resident(&service, "chief", Duration::from_secs(720)).await;
    let mut wire = Harness::with_activity(chief.activity.clone()).await;
    let sid = wire.active.session_id().to_string();
    let _attached = chief.activity.attach(&sid);
    let agent = uuid::Uuid::new_v4();
    let receipt = format!("Created the following subagent:\n{}\nThe subagent will send you a message when it has completed its task or requires guidance. There is no need to poll for its response.",
        json!({"conversationId": agent}));
    wire.send(update(
        &sid,
        json!({"sessionUpdate":"tool_call","toolCallId":"launch",
        "title":"Run invoke_subagent","status":"in_progress"}),
    ))
    .await;
    wire.send(update(&sid, json!({"sessionUpdate":"tool_call_update","toolCallId":"launch",
        "status":"completed","content":[{"type":"content","content":{"type":"text","text":receipt}}]}))).await;

    // A second, distinct AGY evidence source. Its list call has *also*
    // completed; neither launcher is what's pinning this transport.
    let task = format!("{sid}/task-4");
    wire.send(update(&sid, json!({"sessionUpdate":"tool_call","toolCallId":"tasks",
        "title":"Run manage_task","rawInput":{"Action":"list"},"status":"completed",
        "rawOutput":format!("You have 1 background task(s) currently running:\n{}", json!([{"taskId":task}]))}))).await;
    count(&chief, 2).await;
    for (id, age) in [("lru", 20), ("other", 10), ("fourth", 0)] {
        resident(&service, id, Duration::from_secs(age)).await;
    }
    assert_eq!(
        service
            .reap_idle_session_connections(None, 3, IDLE_SESSION_CONNECTION_TTL)
            .await,
        ["lru"]
    );
    wire.send(update(&sid, json!({"sessionUpdate":"tool_call","toolCallId":"agents",
        "title":"Run manage_subagents","status":"completed","rawInput":{"Action":"list"},
        "rawOutput":format!("You have 1 active subagent(s):\n{}",json!([{"conversationId":agent,"state":"idle"}]))}))).await;
    count(&chief, 1).await;
    assert!(service
        .reap_idle_session_connections(None, 3, IDLE_SESSION_CONNECTION_TTL)
        .await
        .is_empty());
    wire.send(update(
        &sid,
        json!({"sessionUpdate":"tool_call","toolCallId":"kill",
        "title":"Run manage_task","rawInput":{"Action":"kill","TaskId":task},"status":"completed",
        "rawOutput":format!("Task \"{task}\" cancelled.")}),
    ))
    .await;
    count(&chief, 0).await;
    assert_eq!(
        service
            .reap_idle_session_connections(None, 3, IDLE_SESSION_CONNECTION_TTL)
            .await,
        ["chief"]
    );
}

#[test]
fn detached_timer_ack_requires_its_native_source_and_a_matching_terminal_report() {
    let activity = Arc::new(activity::ConnectionActivity::new(true));
    let _scope = activity.attach("wire");
    let observe =
        |fields| activity.observe(&serde_json::from_value(update("wire", fields)).unwrap());
    let ack = "Tool is running as a background task with task id: wire/task-7";
    observe(json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":ack}}));
    observe(
        json!({"sessionUpdate":"tool_call","toolCallId":"cmd","title":"Run shell","status":"completed","rawOutput":ack}),
    );
    assert_eq!(activity.active_count(), 0);
    observe(
        json!({"sessionUpdate":"tool_call","toolCallId":"timer","title":"Run schedule","status":"completed","rawOutput":ack}),
    );
    assert_eq!(activity.active_count(), 1);
    for (job, expected) in [("alien/task-7", 1), ("wire/task-7", 0)] {
        observe(
            json!({"sessionUpdate":"tool_call","toolCallId":"check","title":"Run manage_task",
            "status":"completed","rawInput":{"Action":"status","TaskId":job},"rawOutput":format!("Task: {job}\nStatus: DONE\n")}),
        );
        assert_eq!(activity.active_count(), expected);
    }
}

#[tokio::test]
async fn live_update_after_idle_selection_vetoes_the_final_stop() {
    let (_root, service) = service().await;
    let chief = resident(&service, "chief", IDLE_SESSION_CONNECTION_TTL).await;
    let _attachment = chief.activity.attach("wire");
    let child_gate = chief.child.lock().await;
    let stop =
        service.stop_connection_instance(&chief, RetireReason::IdleTtl(chief.last_used_epoch_ms()));
    tokio::pin!(stop);
    assert!(stop.as_mut().now_or_never().is_none());
    chief.activity.observe(
        &serde_json::from_value(update(
            "wire",
            json!({"sessionUpdate":"tool_call",
        "toolCallId":"race","title":"Run schedule","status":"in_progress"}),
        ))
        .unwrap(),
    );
    drop(child_gate);
    assert!(!stop.await);
    assert!(service.clients.contains_key(&chief.id));
}

#[tokio::test(start_paused = true)]
async fn only_live_matching_updates_protect_and_orphan_evidence_expires() {
    let activity = Arc::new(activity::ConnectionActivity::default());
    let other = Arc::new(activity::ConnectionActivity::default());
    let observe = |target: &activity::ConnectionActivity, sid: &str, fields: Value| {
        target.observe(&serde_json::from_value(update(sid, fields)).unwrap());
    };
    let start = json!({"sessionUpdate":"tool_call","toolCallId":"same","title":"Run schedule","status":"in_progress"});
    let end = json!({"sessionUpdate":"tool_call_update","toolCallId":"same","status":"failed"});
    observe(&activity, "sid", start.clone()); // replay before attachment
    let attachment = activity.attach("sid");
    let other_attachment = other.attach("sid");
    assert_eq!(activity.active_count(), 0);
    observe(&activity, "sid", start.clone());
    observe(&activity, "sid", start.clone());
    observe(&activity, "alien", end.clone());
    observe(&other, "sid", end.clone());
    assert_eq!(other.active_count(), 0);
    assert_eq!(activity.active_count(), 1);
    assert_eq!(activity.claim_stop(true), None);
    tokio::time::advance(Duration::from_secs(25 * 3600)).await;
    assert_eq!(activity.active_count(), 0);
    observe(&activity, "sid", start.clone());
    observe(&activity, "sid", end);
    assert_eq!(activity.active_count(), 0);
    observe(&activity, "sid", start.clone());
    drop(attachment);
    assert_eq!(activity.active_count(), 0);
    observe(&other, "sid", start.clone());
    assert_eq!(other.claim_stop(false), Some(1));
    observe(&other, "sid", start);
    assert_eq!(other.active_count(), 0);
    drop(other_attachment);
}

#[tokio::test]
async fn host_shutdown_signals_the_protected_instance() {
    let (_root, service) = service().await;
    let chief = resident(&service, "chief", IDLE_SESSION_CONNECTION_TTL).await;
    let _attachment = chief.activity.attach("wire");
    chief.activity.observe(&serde_json::from_value(update("wire",json!({
        "sessionUpdate":"tool_call","toolCallId":"job","title":"Run schedule","status":"in_progress"
    }))).unwrap());
    use openbitfun_services_core::process_manager::create_tokio_command;
    use tokio::io::{AsyncBufReadExt, BufReader};
    #[cfg(windows)]
    let mut command = {
        let mut c = create_tokio_command("cmd.exe");
        c.args(["/D", "/Q", "/C", "echo ready&set /p held="]);
        c
    };
    #[cfg(unix)]
    let mut command = {
        let mut c = create_tokio_command("/bin/sh");
        c.args(["-c", "echo ready; read -r held"]);
        c
    };
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = ProcessTreeChild::spawn(&mut command).await.unwrap();
    let mut stdout = BufReader::new(child.take_stdout().unwrap()).lines();
    let _keep_stdin_open = child.take_stdin().unwrap();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(5), stdout.next_line())
            .await
            .unwrap()
            .unwrap()
            .as_deref(),
        Some("ready")
    );
    assert!(child.try_wait().unwrap().is_none());
    chief.diagnostics.capture_front_pid(&child);
    *chief.child.lock().await = Some(child);
    let (tx, rx) = oneshot::channel();
    *chief.shutdown_tx.lock().await = Some(tx);
    assert_eq!(chief.activity.active_count(), 1);
    service.stop_client("antigravity").await.unwrap();
    rx.await
        .expect("shutdown delivered with an active background task");
    assert!(
        tokio::time::timeout(Duration::from_secs(5), stdout.next_line())
            .await
            .unwrap()
            .unwrap()
            .is_none(),
        "live process exited without closing fixture stdin"
    );
    assert_eq!(chief.activity.active_count(), 0);
    assert!(!service.clients.contains_key(&chief.id));
}

#[tokio::test]
async fn records_actual_status_even_if_the_process_already_exited() {
    use openbitfun_services_core::process_manager::create_tokio_command;
    #[cfg(windows)]
    let mut cmd = {
        let mut c = create_tokio_command("cmd.exe");
        c.args(["/D", "/C", "exit 17"]);
        c
    };
    #[cfg(unix)]
    let mut cmd = {
        let mut c = create_tokio_command("/bin/sh");
        c.args(["-c", "exit 17"]);
        c
    };
    let mut child = ProcessTreeChild::spawn(&mut cmd).await.unwrap();
    let instance = retirement::Instance::new(Some("private-session-key"));
    instance.capture_front_pid(&child);
    let label = instance.to_string();
    assert!(!label.contains("private-session-key"));
    assert!(label
        .split_whitespace()
        .find_map(|field| field.strip_prefix("front_pid="))
        .and_then(|pid| pid.parse::<u32>().ok())
        .is_some_and(|pid| pid != 0));
    assert_eq!(child.wait().await.unwrap().code(), Some(17));
    let result = retirement::terminate(child).await;
    assert_eq!(result.outcome, "already_exited");
    assert_eq!(result.status.unwrap().code(), Some(17));
}
