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
