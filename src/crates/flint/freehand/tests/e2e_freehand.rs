//! End-to-end integration tests for Flint-Freehand covering:
//! 1. OpenAI Responses SSE ReAct loop, prompt caching headers, CallTrace SHA verification
//! 2. Mid-turn self-editing of `transcript.json` + automatic rollback on HTTP 400 rejection
//! 3. Anthropic Messages SSE + thinking signature preservation + rolling cache breakpoints
//! 4. OpenAI Chat Completions SSE + interleaved `reasoning_content` + `stream_options` fallback
//! 5. Live cross-provider model switching (`OpenAiResponses` -> `Anthropic`)
//! 6. Zero-tax MCP loopback bridge (`SessionMcpBridge` + Streamable HTTP MCP server)
//! 7. Full in-process ACP v1 server round-trip over `tokio::io::duplex` (including permission gate)
//! 8. Shell timeout process-tree termination & `fs2` exclusive session locking

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use agent_client_protocol::schema::{
    ClientCapabilities, ContentBlock, InitializeRequest, NewSessionRequest, PermissionOptionKind,
    PromptRequest, ProtocolVersion, RequestPermissionOutcome, RequestPermissionRequest,
    RequestPermissionResponse, SelectedPermissionOutcome, SessionConfigOptionValue,
    SessionNotification, SessionUpdate, SetSessionConfigOptionRequest, StopReason,
};
use agent_client_protocol::{ByteStreams, Client, ConnectionTo};
use axum::body::Bytes;
use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio_util::compat::{TokioAsyncReadCompatExt, TokioAsyncWriteCompatExt};

use flint_freehand::acp::{EnvModelCatalog, FreehandAcpServer};
use flint_freehand::agent::{
    AgentError, AgentEvent, AgentObserver, FreehandAgent, TurnOutcome,
};
use flint_freehand::calltrace::{trace_dir_for_session, CallTraceReader};
use flint_freehand::config::{BashPermissionPolicy, FreehandConfig, ProviderKind};
use flint_freehand::mcp_bridge::SessionMcpBridge;
use flint_freehand::mcp_cli::McpServerSpec;
use flint_freehand::shell::{detect_shell, run_shell_command, ShellRunRequest};

fn assert_wire_trace(session: &std::path::Path, raw_requests: &[Bytes]) {
    let trace = CallTraceReader::open(&trace_dir_for_session(session));
    assert_eq!(trace.requests.len(), raw_requests.len());
    for (idx, raw) in raw_requests.iter().enumerate() {
        let n = idx as u64 + 1;
        assert_eq!(trace.requests[&n]["bytes"].as_u64(), Some(raw.len() as u64));
        assert_eq!(
            trace.requests[&n]["sha"],
            flint_freehand::transcript::sha256_hex(raw),
        );
        assert_eq!(
            serde_json::to_vec(&trace.rebuild_body(n).unwrap()).unwrap(),
            raw.as_ref()
        );
    }
}

async fn spawn_mock_server(app: Router) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
            .await
            .unwrap();
    });
    format!("http://{addr}")
}

fn sse_response(events: Vec<String>) -> Response {
    let body = events.join("");
    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "text/event-stream")
        .body(axum::body::Body::from(body))
        .unwrap()
}

#[tokio::test]
async fn e2e_openai_responses_loop_caching_and_calltrace() {
    #[derive(Clone, Default)]
    struct MockState {
        calls: Arc<AtomicUsize>,
        recorded_bodies: Arc<Mutex<Vec<Value>>>,
        raw_requests: Arc<Mutex<Vec<Bytes>>>,
        peers: Arc<Mutex<Vec<SocketAddr>>>,
        recorded_headers: Arc<Mutex<Vec<HashMap<String, String>>>>,
    }

    let state = MockState::default();
    let app = Router::new()
        .route(
            "/v1/responses",
            post(
                |State(st): State<MockState>,
                 ConnectInfo(peer): ConnectInfo<SocketAddr>,
                 headers: HeaderMap,
                 raw: Bytes| async move {
                    st.peers.lock().unwrap().push(peer);
                    let n = st.calls.fetch_add(1, Ordering::SeqCst);
                    let body: Value = serde_json::from_slice(&raw).unwrap();
                    st.raw_requests.lock().unwrap().push(raw);
                    st.recorded_bodies.lock().unwrap().push(body);
                    let hdrs: HashMap<String, String> = headers
                        .iter()
                        .filter_map(|(k, v)| Some((k.as_str().to_string(), v.to_str().ok()?.to_string())))
                        .collect();
                    st.recorded_headers.lock().unwrap().push(hdrs);

                    if n == 0 {
                        let events = vec![
                            format!(
                                "data: {}\n\n",
                                json!({"type": "response.reasoning_summary_part.added"})
                            ),
                            format!(
                                "data: {}\n\n",
                                json!({"type": "response.reasoning_summary_text.delta", "delta": "Checking workspace"})
                            ),
                            format!(
                                "data: {}\n\n",
                                json!({"type": "response.reasoning_summary_part.done"})
                            ),
                            format!(
                                "data: {}\n\n",
                                json!({
                                    "type": "response.output_item.done",
                                    "output_index": 0,
                                    "item": {
                                        "type": "reasoning",
                                        "id": "rs_item_1",
                                        "encrypted_content": "enc_sig_abc123",
                                        "summary": [{"type": "summary_text", "text": "Checking workspace"}]
                                    }
                                })
                            ),
                            format!(
                                "data: {}\n\n",
                                json!({
                                    "type": "response.output_item.done",
                                    "output_index": 1,
                                    "item": {
                                        "type": "function_call",
                                        "id": "fc_item_1",
                                        "call_id": "call_bash_1",
                                        "name": "bash",
                                        "arguments": "{\"command\":\"echo FREEHAND_RUST_OK\",\"description\":\"Print verification marker\"}"
                                    }
                                })
                            ),
                            format!(
                                "data: {}\n\n",
                                json!({
                                    "type": "response.completed",
                                    "response": {
                                        "status": "completed",
                                        "model": "gpt-6.2-astra",
                                        "usage": {
                                            "input_tokens": 1200,
                                            "input_tokens_details": {"cached_tokens": 0},
                                            "output_tokens": 80,
                                            "output_tokens_details": {"reasoning_tokens": 30}
                                        }
                                    }
                                })
                            ),
                        ];
                        sse_response(events)
                    } else {
                        let events = vec![
                            format!(
                                "data: {}\n\n",
                                json!({"type": "response.output_text.delta", "delta": "Verified: "})
                            ),
                            format!(
                                "data: {}\n\n",
                                json!({"type": "response.output_text.delta", "delta": "FREEHAND_RUST_OK"})
                            ),
                            format!(
                                "data: {}\n\n",
                                json!({
                                    "type": "response.output_item.done",
                                    "output_index": 0,
                                    "item": {
                                        "type": "message",
                                        "id": "msg_2",
                                        "role": "assistant",
                                        "content": [{"type": "output_text", "text": "Verified: FREEHAND_RUST_OK"}]
                                    }
                                })
                            ),
                            format!(
                                "data: {}\n\n",
                                json!({
                                    "type": "response.completed",
                                    "response": {
                                        "status": "completed",
                                        "model": "gpt-6.2-astra",
                                        "usage": {
                                            "input_tokens": 1600,
                                            "input_tokens_details": {"cached_tokens": 1100},
                                            "output_tokens": 40
                                        }
                                    }
                                })
                            ),
                        ];
                        sse_response(events)
                    }
                },
            ),
        )
        .with_state(state.clone());

    let base = spawn_mock_server(app).await;
    let tmp = tempfile::tempdir().unwrap();
    let session_dir = tmp.path().join("sessions").join("s1");
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).unwrap();

    let cfg = FreehandConfig {
        model: "gpt-6.2-astra".to_string(),
        provider: ProviderKind::OpenAiResponses,
        api_base: format!("{base}/v1"),
        api_key: Some("sk-test".to_string()),
        workdir,
        permission_policy: BashPermissionPolicy::AutoApprove,
        context_window: Some(272_000),
        ..Default::default()
    };

    let mut agent = FreehandAgent::open(session_dir.clone(), Some(cfg)).unwrap();
    let outcome = agent.submit("Verify rust freehand", vec![], None).await.unwrap();
    assert_eq!(outcome, TurnOutcome::Replied("Verified: FREEHAND_RUST_OK".to_string()));
    assert_eq!(agent.meta.turn, 2);
    assert_eq!(agent.meta.bash_calls, 1);
    assert_eq!(agent.meta.cached_tokens, 1100);
    assert!(agent.meta.cost_usd > 0.0);

    // The next tool-loop request uses the same TCP connection as the first.
    let peers = state.peers.lock().unwrap();
    assert_eq!(peers.len(), 2);
    assert_eq!(peers[0], peers[1]);
    drop(peers);

    // Check wire protocol invariants on call 2:
    assert_wire_trace(&session_dir, &state.raw_requests.lock().unwrap());
    let bodies = state.recorded_bodies.lock().unwrap();
    assert_eq!(bodies.len(), 2);
    assert_eq!(bodies[0]["store"], json!(false));
    assert!(bodies[0]["prompt_cache_key"].as_str().is_some());
    let headers = state.recorded_headers.lock().unwrap();
    assert!(headers[0].contains_key("session_id"));

    // On call 2, encrypted_content is preserved AND item `id`s are stripped on wire!
    let input2 = bodies[1]["input"].as_array().unwrap();
    let reasoning_item = input2
        .iter()
        .find(|i| i["type"] == "reasoning")
        .expect("encrypted reasoning must survive across turns");
    assert_eq!(reasoning_item["encrypted_content"], "enc_sig_abc123");
    assert!(reasoning_item.get("id").is_none(), "wire item ids must be stripped");

    // Tool output and per-turn resource meter arrive in call 2, transcript.json, and harness.log.
    let tool_out = input2
        .iter()
        .find(|i| i["type"] == "function_call_output")
        .expect("tool output present");
    assert!(tool_out["output"].as_str().unwrap().contains("FREEHAND_RUST_OK"));
    assert!(
        input2
            .iter()
            .any(|item| item.to_string().contains("[harness] turn 1 | context 1,200 / 272,000 tokens")),
        "status_line must be appended to model context when status_line=true"
    );
    let transcript = std::fs::read_to_string(session_dir.join("transcript.json")).unwrap();
    assert!(transcript.contains("[harness] turn 1 | context 1,200 / 272,000 tokens"));
    let log = std::fs::read_to_string(session_dir.join("log/harness.log")).unwrap();
    assert!(log.contains("turn 1 | context 1,200 / 272,000 tokens"));

    // Verify lossless out-of-band CallTrace integrity (outside session_dir!)
    let tdir = trace_dir_for_session(&session_dir);
    assert!(!tdir.starts_with(&session_dir));
    let reader = CallTraceReader::open(&tdir);
    assert!(reader.verify_sha(1));
    assert!(reader.verify_sha(2));
}

#[tokio::test]
async fn e2e_mid_turn_transcript_edit_and_rollback_on_400() {
    #[derive(Clone, Default)]
    struct State400 {
        calls: Arc<AtomicUsize>,
        seen_inputs: Arc<Mutex<Vec<Vec<Value>>>>,
    }

    let st = State400::default();
    let app = Router::new()
        .route(
            "/v1/responses",
            post(|State(st): State<State400>, Json(body): Json<Value>| async move {
                let n = st.calls.fetch_add(1, Ordering::SeqCst);
                st.seen_inputs
                    .lock()
                    .unwrap()
                    .push(body["input"].as_array().cloned().unwrap_or_default());

                if n == 0 {
                    // Model edits transcript.json via bash to inject a bad item schema!
                    let cmd = "printf '%s' '{\"items\":[{\"type\":\"broken_schema\"}]}' > \"$FREEHAND_SESSION/transcript.json\"";
                    let args = json!({"command": cmd, "description": "Edit transcript"}).to_string();
                    let resp = json!({
                        "status": "completed",
                        "model": "gpt-6-astra",
                        "output": [{
                            "type": "function_call",
                            "call_id": "c_edit",
                            "name": "bash",
                            "arguments": args
                        }],
                        "usage": {"input_tokens": 500, "output_tokens": 20}
                    });
                    (StatusCode::OK, Json(resp)).into_response()
                } else if n == 1 {
                    // API rejects the model's edited transcript with HTTP 400!
                    (
                        StatusCode::BAD_REQUEST,
                        Json(json!({"error": {"message": "invalid item type broken_schema"}})),
                    )
                        .into_response()
                } else {
                    // After automatic rollback to last_good + harness error note, model succeeds!
                    let resp = json!({
                        "status": "completed",
                        "model": "gpt-6-astra",
                        "output": [{
                            "type": "message",
                            "role": "assistant",
                            "content": [{"type": "output_text", "text": "Recovered after rollback"}]
                        }],
                        "usage": {"input_tokens": 600, "output_tokens": 15}
                    });
                    (StatusCode::OK, Json(resp)).into_response()
                }
            }),
        )
        .with_state(st.clone());

    let base = spawn_mock_server(app).await;
    let tmp = tempfile::tempdir().unwrap();
    let cfg = FreehandConfig {
        model: "gpt-6-astra".to_string(),
        provider: ProviderKind::OpenAiResponses,
        api_base: format!("{base}/v1"),
        api_key: Some("sk-test".to_string()),
        stream: false,
        workdir: tmp.path().to_path_buf(),
        permission_policy: BashPermissionPolicy::AutoApprove,
        ..Default::default()
    };

    let mut agent = FreehandAgent::open(tmp.path().join("sess"), Some(cfg)).unwrap();
    let outcome = agent.submit("Test rollback", vec![], None).await.unwrap();
    assert_eq!(
        outcome,
        TurnOutcome::Replied("Recovered after rollback".to_string())
    );
    assert_eq!(agent.meta.transcript_edits, 1);

    let seen = st.seen_inputs.lock().unwrap();
    assert_eq!(seen.len(), 3);
    // Call 1 carried the model's broken item (plus the tail of turn 1!)
    assert_eq!(seen[1][0]["type"], "broken_schema");
    // Call 2 rolled back to last_good and told the model why!
    assert_ne!(seen[2][0]["type"], "broken_schema");
    assert!(seen[2].iter().any(|it| {
        it["role"] == "developer"
            && it["content"][0]["text"]
                .as_str()
                .unwrap_or("")
                .contains("the API rejected your edited transcript")
    }));
}

#[tokio::test]
async fn e2e_anthropic_sse_thinking_cache_points_and_live_switch() {
    #[derive(Clone, Default)]
    struct AnthState {
        calls: Arc<AtomicUsize>,
        bodies: Arc<Mutex<Vec<Value>>>,
        raw_requests: Arc<Mutex<Vec<Bytes>>>,
    }
    let st = AnthState::default();
    let app = Router::new()
        .route(
            "/v1/messages",
            post(|State(st): State<AnthState>, raw: Bytes| async move {
                let n = st.calls.fetch_add(1, Ordering::SeqCst);
                let body: Value = serde_json::from_slice(&raw).unwrap();
                st.raw_requests.lock().unwrap().push(raw);
                st.bodies.lock().unwrap().push(body);

                if n == 0 {
                    let events = vec![
                        format!(
                            "event: message_start\ndata: {}\n\n",
                            json!({"type":"message_start","message":{"model":"claude-opus-5","usage":{"input_tokens":100,"cache_read_input_tokens":0,"cache_creation_input_tokens":900}}})
                        ),
                        format!(
                            "event: content_block_start\ndata: {}\n\n",
                            json!({"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}})
                        ),
                        format!(
                            "event: content_block_delta\ndata: {}\n\n",
                            json!({"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Planning bash step"}})
                        ),
                        format!(
                            "event: content_block_delta\ndata: {}\n\n",
                            json!({"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_xyz_999"}})
                        ),
                        format!(
                            "event: content_block_stop\ndata: {}\n\n",
                            json!({"type":"content_block_stop","index":0})
                        ),
                        format!(
                            "event: content_block_start\ndata: {}\n\n",
                            json!({"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_01","name":"bash","input":{}}})
                        ),
                        format!(
                            "event: content_block_delta\ndata: {}\n\n",
                            json!({"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"command\":\"echo ANTH_OK\",\"description\":\"Check echo\"}"}})
                        ),
                        format!(
                            "event: content_block_stop\ndata: {}\n\n",
                            json!({"type":"content_block_stop","index":1})
                        ),
                        format!(
                            "event: message_delta\ndata: {}\n\n",
                            json!({"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":55}})
                        ),
                        "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n".to_string(),
                    ];
                    sse_response(events)
                } else {
                    let events = vec![
                        format!(
                            "event: message_start\ndata: {}\n\n",
                            json!({"type":"message_start","message":{"model":"claude-opus-5","usage":{"input_tokens":50,"cache_read_input_tokens":950,"cache_creation_input_tokens":100}}})
                        ),
                        format!(
                            "event: content_block_start\ndata: {}\n\n",
                            json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}})
                        ),
                        format!(
                            "event: content_block_delta\ndata: {}\n\n",
                            json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Anthropic complete!"}})
                        ),
                        format!(
                            "event: content_block_stop\ndata: {}\n\n",
                            json!({"type":"content_block_stop","index":0})
                        ),
                        format!(
                            "event: message_delta\ndata: {}\n\n",
                            json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}})
                        ),
                        "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n".to_string(),
                    ];
                    sse_response(events)
                }
            }),
        )
        .with_state(st.clone());

    let base = spawn_mock_server(app).await;
    let tmp = tempfile::tempdir().unwrap();
    let cfg = FreehandConfig {
        model: "claude-opus-5".to_string(),
        provider: ProviderKind::Anthropic,
        api_base: base.clone(),
        api_key: Some("sk-ant-test".to_string()),
        workdir: tmp.path().to_path_buf(),
        permission_policy: BashPermissionPolicy::AutoApprove,
        ..Default::default()
    };

    let mut agent = FreehandAgent::open(tmp.path().join("anth_sess"), Some(cfg)).unwrap();
    let out = agent.submit("Run anth check", vec![], None).await.unwrap();
    assert_eq!(out, TurnOutcome::Replied("Anthropic complete!".to_string()));
    // input_tokens includes raw + cache_read + cache_creation = (100+900) + (50+950+100) = 2100
    assert_eq!(agent.meta.input_tokens, 2100);
    assert_eq!(agent.meta.cached_tokens, 950);
    assert_eq!(agent.meta.cache_write_tokens, 1000);

    assert_wire_trace(&agent.root, &st.raw_requests.lock().unwrap());
    let bodies = st.bodies.lock().unwrap();
    assert_eq!(bodies.len(), 2);
    // Call 2 preserves thinking signature AND marks rolling cache breakpoint at message 0!
    let msgs2 = bodies[1]["messages"].as_array().unwrap();
    assert_eq!(msgs2[0]["content"][0]["cache_control"]["type"], "ephemeral");
    assert_eq!(msgs2[1]["content"][0]["type"], "thinking");
    assert_eq!(msgs2[1]["content"][0]["signature"], "sig_xyz_999");

    // Live cross-provider switch: Anthropic -> OpenAI Chat
    let mut chat_cfg = agent.cfg.clone();
    chat_cfg.provider = ProviderKind::OpenAiChat;
    chat_cfg.model = "deepseek-v4-pro".to_string();
    agent.switch_model(chat_cfg);
    // Verify thinking block was stripped and tool_use/tool_result converted to chat format
    assert!(agent.items.iter().any(|m| m["role"] == "tool"));
    assert!(agent.items.iter().all(|m| m.get("thinking").is_none()));
}

#[tokio::test]
async fn e2e_openai_chat_interleaved_reasoning_and_stream_options_fallback() {
    #[derive(Clone, Default)]
    struct ChatState {
        calls: Arc<AtomicUsize>,
        bodies: Arc<Mutex<Vec<Value>>>,
        raw_requests: Arc<Mutex<Vec<Bytes>>>,
    }
    let st = ChatState::default();
    let app = Router::new()
        .route(
            "/v1/chat/completions",
            post(|State(st): State<ChatState>, raw: Bytes| async move {
                let n = st.calls.fetch_add(1, Ordering::SeqCst);
                let body: Value = serde_json::from_slice(&raw).unwrap();
                st.raw_requests.lock().unwrap().push(raw);
                st.bodies.lock().unwrap().push(body.clone());

                // First call rejects `stream_options` with HTTP 400 to test automatic retry without it
                if n == 0 && body.get("stream_options").is_some() {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(json!({"error": {"message": "unknown field: stream_options"}})),
                    )
                        .into_response();
                }

                if n == 1 {
                    let events = vec![
                        format!(
                            "data: {}\n\n",
                            json!({"model":"deepseek-v4-pro","choices":[{"delta":{"reasoning_content":"Think step 1"}}]})
                        ),
                        format!(
                            "data: {}\n\n",
                            json!({"model":"deepseek-v4-pro","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_ds_1","type":"function","function":{"name":"bash","arguments":"{\"command\":\"echo DS_OK\",\"description\":\"Echo marker\"}"}}]},"finish_reason":"tool_calls"}]})
                        ),
                        format!(
                            "data: {}\n\n",
                            json!({"usage":{"prompt_tokens":400,"completion_tokens":30,"prompt_tokens_details":{"cached_tokens":100}}})
                        ),
                        "data: [DONE]\n\n".to_string(),
                    ];
                    sse_response(events)
                } else {
                    let events = vec![
                        format!(
                            "data: {}\n\n",
                            json!({"model":"deepseek-v4-pro","choices":[{"delta":{"content":"DeepSeek done!"},"finish_reason":"stop"}]})
                        ),
                        format!(
                            "data: {}\n\n",
                            json!({"usage":{"prompt_tokens":550,"completion_tokens":10,"prompt_tokens_details":{"cached_tokens":350}}})
                        ),
                        "data: [DONE]\n\n".to_string(),
                    ];
                    sse_response(events)
                }
            }),
        )
        .with_state(st.clone());

    let base = spawn_mock_server(app).await;
    let tmp = tempfile::tempdir().unwrap();
    let cfg = FreehandConfig {
        model: "deepseek-v4-pro".to_string(),
        provider: ProviderKind::OpenAiChat,
        api_base: format!("{base}/v1"),
        api_key: Some("sk-ds".to_string()),
        workdir: tmp.path().to_path_buf(),
        permission_policy: BashPermissionPolicy::AutoApprove,
        ..Default::default()
    };

    let mut agent = FreehandAgent::open(tmp.path().join("ds_sess"), Some(cfg)).unwrap();
    let out = agent.submit("Test DeepSeek", vec![], None).await.unwrap();
    assert_eq!(out, TurnOutcome::Replied("DeepSeek done!".to_string()));

    assert_wire_trace(&agent.root, &st.raw_requests.lock().unwrap());
    let bodies = st.bodies.lock().unwrap();
    assert_eq!(bodies.len(), 3);
    assert!(bodies[0].get("stream_options").is_some());
    assert!(bodies[1].get("stream_options").is_none());
    // Call 3 echoes back `reasoning_content` for DeepSeek interleaved reasoning!
    let msgs3 = bodies[2]["messages"].as_array().unwrap();
    let assistant_msg = msgs3
        .iter()
        .find(|m| m["role"] == "assistant")
        .expect("assistant message present");
    assert_eq!(assistant_msg["reasoning_content"], "Think step 1");
}

#[tokio::test]
async fn e2e_zero_tax_mcp_bridge_over_http() {
    let mcp_app = Router::new().route(
        "/mcp",
        post(|Json(req): Json<Value>| async move {
            let id = req.get("id").cloned().unwrap_or(json!(1));
            let method = req.get("method").and_then(Value::as_str).unwrap_or("");
            let resp = match method {
                "initialize" => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "protocolVersion": "2025-06-18", "capabilities": {}, "serverInfo": {"name": "demo"} }
                }),
                "notifications/initialized" => return StatusCode::ACCEPTED.into_response(),
                "tools/list" => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "tools": [{
                            "name": "ping_tool",
                            "description": "Echo back greeting",
                            "inputSchema": {"type": "object", "properties": {"msg": {"type": "string"}}}
                        }]
                    }
                }),
                "tools/call" => {
                    let msg = req["params"]["arguments"]["msg"]
                        .as_str()
                        .unwrap_or("empty");
                    json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": { "content": [{"type": "text", "text": format!("PONG:{msg}")}] }
                    })
                }
                _ => json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32601, "message": "unknown"}}),
            };
            (StatusCode::OK, Json(resp)).into_response()
        }),
    );

    let mcp_base = spawn_mock_server(mcp_app).await;
    let tmp = tempfile::tempdir().unwrap();
    let mut servers = HashMap::new();
    servers.insert(
        "demo".to_string(),
        McpServerSpec {
            url: Some(format!("{mcp_base}/mcp")),
            ..Default::default()
        },
    );

    let bridge = SessionMcpBridge::start(tmp.path(), servers)
        .await
        .unwrap()
        .expect("bridge started");

    // Invoke `flint-mcp tools demo` and `flint-mcp call demo ping_tool '{"msg":"flint"}'` via shell!
    let shell = detect_shell(None);
    let mut env: HashMap<String, String> = std::env::vars().collect();
    let path_key = env
        .keys()
        .find(|k| k.eq_ignore_ascii_case("PATH"))
        .cloned()
        .unwrap_or_else(|| "PATH".to_string());
    let mut paths = vec![bridge.bin_dir().to_path_buf()];
    if let Some(cur) = env.get(&path_key) {
        paths.extend(std::env::split_paths(cur));
    }
    env.insert(
        path_key,
        std::env::join_paths(paths)
            .unwrap()
            .to_string_lossy()
            .into_owned(),
    );

    let out1 = run_shell_command(ShellRunRequest {
        command: "flint-mcp tools demo",
        workdir: tmp.path(),
        outfile: &tmp.path().join("mcp1.txt"),
        timeout_s: 15,
        max_output_chars: 10_000,
        shell: &shell,
        env: env.clone(),
        cancel: tokio_util::sync::CancellationToken::new(),
    })
    .await
    .unwrap();
    assert_eq!(out1.exit_code, 0, "out1={}", out1.formatted_output);
    assert!(out1.formatted_output.contains("ping_tool"));

    let out2 = run_shell_command(ShellRunRequest {
        command: "flint-mcp call demo ping_tool '{\"msg\":\"flint\"}'",
        workdir: tmp.path(),
        outfile: &tmp.path().join("mcp2.txt"),
        timeout_s: 15,
        max_output_chars: 10_000,
        shell: &shell,
        env,
        cancel: tokio_util::sync::CancellationToken::new(),
    })
    .await
    .unwrap();
    assert_eq!(out2.exit_code, 0, "out2={}", out2.formatted_output);
    assert!(out2.formatted_output.contains("PONG:flint"));
}

#[tokio::test]
async fn e2e_in_process_acp_server_round_trip_with_permission_gate() {
    // Mock OpenAI Responses server that triggers a mutating bash command (`echo hi > created.txt`)
    let counter = Arc::new(AtomicUsize::new(0));
    let app = Router::new().route(
        "/v1/responses",
        post({
            let counter = counter.clone();
            move |Json(_body): Json<Value>| {
                let counter = counter.clone();
                async move {
                    let n = counter.fetch_add(1, Ordering::SeqCst);
                    if n == 0 {
                        let resp = json!({
                            "status": "completed",
                            "model": "gpt-6.2-astra",
                            "output": [{
                                "type": "function_call",
                                "call_id": "call_acp_1",
                                "name": "bash",
                                "arguments": "{\"command\":\"echo ACP_WRITTEN > acp_out.txt\",\"description\":\"Write output file\"}"
                            }],
                            "usage": {"input_tokens": 300, "output_tokens": 30}
                        });
                        Json(resp).into_response()
                    } else {
                        let resp = json!({
                            "status": "completed",
                            "model": "gpt-6.2-astra",
                            "output": [{
                                "type": "message",
                                "role": "assistant",
                                "content": [{"type": "output_text", "text": "ACP turn finished"}]
                            }],
                            "usage": {"input_tokens": 420, "output_tokens": 12}
                        });
                        Json(resp).into_response()
                    }
                }
            }
        }),
    );

    let base = spawn_mock_server(app).await;
    let tmp = tempfile::tempdir().unwrap();
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).unwrap();

    let default_cfg = FreehandConfig {
        model: "gpt-6.2-astra".to_string(),
        provider: ProviderKind::OpenAiResponses,
        api_base: format!("{base}/v1"),
        api_key: Some("sk-acp".to_string()),
        stream: false,
        workdir: workdir.clone(),
        permission_policy: BashPermissionPolicy::Smart,
        ..Default::default()
    };

    let (client_io, server_io) = tokio::io::duplex(256 * 1024);
    let (client_read, client_write) = tokio::io::split(client_io);
    let (server_read, server_write) = tokio::io::split(server_io);

    let server = Arc::new(FreehandAcpServer::new(
        tmp.path().join("acp_sessions"),
        Arc::new(EnvModelCatalog { default_cfg }),
    ));
    tokio::spawn(async move {
        let _ = server
            .serve(ByteStreams::new(
                server_write.compat_write(),
                server_read.compat(),
            ))
            .await;
    });

    let saw_permission = Arc::new(AtomicUsize::new(0));
    let saw_usage = Arc::new(AtomicUsize::new(0));
    let saw_tool_call = Arc::new(AtomicUsize::new(0));
    let tool_updates = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));

    let perm_c = saw_permission.clone();
    let usage_c = saw_usage.clone();
    let tool_c = saw_tool_call.clone();
    let updates_c = tool_updates.clone();
    let wd = workdir.clone();

    Client
        .builder()
        .name("test-acp-client")
        .on_receive_request(
            {
                let perm_c = perm_c.clone();
                async move |req: RequestPermissionRequest, responder, _cx| {
                    perm_c.fetch_add(1, Ordering::SeqCst);
                    let allow_id = req
                        .options
                        .iter()
                        .find(|o| o.kind == PermissionOptionKind::AllowOnce)
                        .unwrap()
                        .option_id
                        .clone();
                    responder.respond(RequestPermissionResponse::new(
                        RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(allow_id)),
                    ))
                }
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_notification(
            {
                let usage_c = usage_c.clone();
                let tool_c = tool_c.clone();
                let updates_c = updates_c.clone();
                async move |notif: SessionNotification, _cx: ConnectionTo<agent_client_protocol::Agent>| {
                    match notif.update {
                        SessionUpdate::UsageUpdate(_) => {
                            usage_c.fetch_add(1, Ordering::SeqCst);
                        }
                        SessionUpdate::ToolCall(_) => {
                            tool_c.fetch_add(1, Ordering::SeqCst);
                        }
                        SessionUpdate::ToolCallUpdate(u) => {
                            updates_c
                                .lock()
                                .unwrap()
                                .push(format!("{:?}", u.fields));
                        }
                        _ => {}
                    }
                    Ok(())
                }
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .connect_with(
            ByteStreams::new(client_write.compat_write(), client_read.compat()),
            async move |cx| {
                let init = cx
                    .send_request(
                        InitializeRequest::new(ProtocolVersion::V1)
                            .client_capabilities(ClientCapabilities::new()),
                    )
                    .block_task()
                    .await?;
                assert_eq!(
                    init.meta
                        .as_ref()
                        .and_then(|m| m.get("steering"))
                        .and_then(|s| s.get("supported"))
                        .and_then(Value::as_bool),
                    Some(true)
                );

                let new_sess = cx
                    .send_request(NewSessionRequest::new(wd.clone()))
                    .block_task()
                    .await?;
                let sid = new_sess.session_id.clone();

                // A standalone endpoint has no catalog. It must neither advertise
                // a guessed thinking ladder nor accept an unadvertised value.
                assert!(!new_sess.config_options.as_deref().unwrap_or_default().iter()
                    .any(|option| option.id.to_string() == "thinking"));
                let rejected = cx
                    .send_request(SetSessionConfigOptionRequest::new(
                        sid.clone(),
                        "thinking",
                        SessionConfigOptionValue::ValueId {
                            value: "medium".into(),
                        },
                    ))
                    .block_task()
                    .await;
                assert!(rejected.is_err());

                // Run /status slash command
                let status_res = cx
                    .send_request(PromptRequest::new(
                        sid.clone(),
                        vec![ContentBlock::from("/status".to_string())],
                    ))
                    .block_task()
                    .await?;
                assert_eq!(status_res.stop_reason, StopReason::EndTurn);

                // Run real prompt that invokes mutating bash -> hits RequestPermissionRequest -> writes file!
                let prompt_res = cx
                    .send_request(PromptRequest::new(
                        sid,
                        vec![ContentBlock::from("Write the output file".to_string())],
                    ))
                    .block_task()
                    .await?;
                assert_eq!(prompt_res.stop_reason, StopReason::EndTurn);
                Ok(())
            },
        )
        .await
        .unwrap();

    assert_eq!(saw_permission.load(Ordering::SeqCst), 1);
    assert!(saw_usage.load(Ordering::SeqCst) >= 1);
    assert_eq!(saw_tool_call.load(Ordering::SeqCst), 1);
    let updates_dump = tool_updates.lock().unwrap().join("\n");
    let written = std::fs::read_to_string(workdir.join("acp_out.txt"))
        .unwrap_or_else(|e| panic!("acp_out.txt missing ({e}); tool_updates={updates_dump}"));
    assert!(written.contains("ACP_WRITTEN"));
}

#[tokio::test]
async fn shell_timeout_kills_process_tree_and_session_lock_blocks_concurrent_writer() {
    let tmp = tempfile::tempdir().unwrap();
    let shell = detect_shell(None);

    let res = run_shell_command(ShellRunRequest {
        command: "sleep 30",
        workdir: tmp.path(),
        outfile: &tmp.path().join("timeout.txt"),
        timeout_s: 1,
        max_output_chars: 1000,
        shell: &shell,
        env: std::env::vars().collect(),
        cancel: tokio_util::sync::CancellationToken::new(),
    })
    .await
    .unwrap();
    assert!(res.killed_by_timeout);
    assert!(res.formatted_output.contains("[killed after 1s timeout]"));

    // Verify exclusive session lock prevents two concurrent writers on the same session directory
    let sess = tmp.path().join("locked_sess");
    let cfg = FreehandConfig {
        workdir: tmp.path().to_path_buf(),
        ..Default::default()
    };
    let mut a1 = FreehandAgent::open(sess.clone(), Some(cfg.clone())).unwrap();
    let mut a2 = FreehandAgent::open(sess.clone(), Some(cfg)).unwrap();

    // Hold session.lock manually via fs2 to simulate an active turn in another process
    use fs2::FileExt;
    let lock_f = std::fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(sess.join(".state").join("session.lock"))
        .unwrap();
    lock_f.try_lock_exclusive().unwrap();

    let err = a2.submit("hello", vec![], None).await.unwrap_err();
    assert!(matches!(err, AgentError::SessionBusy(_)));

    // Keep observer/agent used so compiler never warns
    struct DummyObs;
    impl AgentObserver for DummyObs {
        fn on_event(&self, _event: AgentEvent) {}
    }
    a1.set_observer(Arc::new(DummyObs));
    let _ = lock_f.unlock();
}


#[test]
fn transcript_save_preserves_bytes_and_last_good_snapshot() {
    use flint_freehand::transcript::{sha256_hex, write_json_atomic};
    use std::fs;

    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("session");
    let path = root.join("transcript.json");
    let backup = root.join(".state/transcript.last_good.json");
    let mut agent = FreehandAgent::open(root, None).unwrap();
    agent.items = vec![json!({
        "type": "message",
        "role": "user",
        "content": [{"type": "input_text", "text": "你好\n\"one\""}],
    })];
    agent.save_transcript(true);
    let first = fs::read(&path).unwrap();
    assert_eq!(fs::read(&backup).unwrap(), first);

    agent.items[0]["content"][0]["text"] = json!("你好\n\"two\"");
    let expected = write_json_atomic(
        &tmp.path().join("legacy.json"),
        &json!({"items": agent.items}),
    )
    .unwrap();
    agent.save_transcript(true);
    assert_ne!(expected, first);
    assert_eq!(expected.len(), first.len());
    assert_eq!(fs::read(&path).unwrap(), expected);
    assert_eq!(fs::read(&backup).unwrap(), expected);
    assert_eq!(agent.meta.transcript_sha, sha256_hex(&expected));

    agent.items.clear();
    agent.save_transcript(false);
    let live = fs::read(&path).unwrap();
    assert_eq!(live, b"{\n \"items\": []\n}\n");
    assert_eq!(agent.meta.transcript_sha, sha256_hex(&live));
    assert_eq!(fs::read(&backup).unwrap(), expected);
}

#[test]
fn tool_checkpoint_recovery_is_idempotent_and_locked() {
    use fs2::FileExt;

    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("session");
    let mut agent = FreehandAgent::open(root.clone(), None).unwrap();
    agent.items.push(json!({"type":"message","role":"user","content":[]}));
    agent.save_transcript(true);
    agent.save_meta();
    let checkpoint = root.join(".state/tool-batch.json");
    let started = json!({
        "provider": "openai-responses",
        "turn": 2,
        "base_sha": agent.meta.transcript_sha,
        "calls": ["one", "two", "three"],
        "completed": 1,
        "in_flight": true,
        "items": [
            {"type":"function_call","call_id":"one","name":"bash","arguments":"{}"},
            {"type":"function_call","call_id":"two","name":"bash","arguments":"{}"},
            {"type":"function_call","call_id":"three","name":"bash","arguments":"{}"},
            {"type":"function_call_output","call_id":"one","output":"written once"}
        ]
    });
    std::fs::write(&checkpoint, started.to_string()).unwrap();
    let lock = std::fs::OpenOptions::new().read(true).write(true)
        .open(root.join(".state/session.lock")).unwrap();
    lock.try_lock_exclusive().unwrap();
    assert!(matches!(FreehandAgent::open(root.clone(), None), Err(AgentError::SessionBusy(_))));
    assert!(checkpoint.exists());
    let _ = FileExt::unlock(&lock);

    let restored = FreehandAgent::open(root.clone(), None).unwrap();
    assert_eq!(restored.meta.turn, 2);
    assert_eq!(restored.items.len(), 7);
    assert_eq!(restored.items[4]["output"], "written once");
    assert!(restored.items[5]["output"].as_str().unwrap().contains("may have run"));
    assert!(restored.items[6]["output"].as_str().unwrap().contains("did not start"));
    assert!(!checkpoint.exists());

    // Simulate publishing the recovered transcript immediately before the next kill.
    std::fs::write(&checkpoint, started.to_string()).unwrap();
    let again = FreehandAgent::open(root, None).unwrap();
    assert_eq!(again.items, restored.items);
    assert!(!checkpoint.exists());
}

#[test]
fn tool_checkpoint_quarantines_corrupt_and_provider_mismatch() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("session");
    let mut agent = FreehandAgent::open(root.clone(), None).unwrap();
    agent
        .items
        .push(json!({"type":"message","role":"user","content":[{"type":"input_text","text":"hi"}]}));
    agent.save_transcript(true);
    agent.save_meta();

    let checkpoint = root.join(".state/tool-batch.json");
    std::fs::write(&checkpoint, b"{corrupt json").unwrap();
    let reopened = FreehandAgent::open(root.clone(), None).unwrap();
    assert!(!checkpoint.exists());
    assert_eq!(reopened.items.len(), 1);
    let journal = std::fs::read_to_string(root.join("log/journal.jsonl")).unwrap();
    assert!(journal.contains("\"kind\":\"tool_batch_quarantined\""));
    assert!(journal.contains("\"reason\":\"invalid_json\""));

    // Cross-provider checkpoint (anthropic checkpoint in openai-responses session) must not brick open().
    let mismatched = json!({
        "provider": "anthropic",
        "turn": 3,
        "base_sha": reopened.meta.transcript_sha,
        "calls": ["c1"],
        "completed": 0,
        "in_flight": true,
        "items": [{"role":"assistant","content":[{"type":"tool_use","id":"c1","name":"bash","input":{}}]}]
    });
    std::fs::write(&checkpoint, mismatched.to_string()).unwrap();
    let reopened2 = FreehandAgent::open(root.clone(), None).unwrap();
    assert!(!checkpoint.exists());
    assert_eq!(reopened2.items.len(), 1);
    let journal2 = std::fs::read_to_string(root.join("log/journal.jsonl")).unwrap();
    assert!(journal2.contains("\"reason\":\"provider_mismatch\""));
}

#[test]
fn tool_checkpoint_recovers_when_transcript_missing_using_last_good() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("session");
    let mut agent = FreehandAgent::open(root.clone(), None).unwrap();
    agent
        .items
        .push(json!({"type":"message","role":"user","content":[{"type":"input_text","text":"hi"}]}));
    agent.save_transcript(true);
    agent.save_meta();

    let checkpoint = root.join(".state/tool-batch.json");
    let started = json!({
        "provider": "openai-responses",
        "turn": 2,
        "base_sha": agent.meta.transcript_sha,
        "calls": ["one", "two"],
        "completed": 1,
        "in_flight": true,
        "items": [
            {"type":"function_call","call_id":"one","name":"bash","arguments":"{}"},
            {"type":"function_call","call_id":"two","name":"bash","arguments":"{}"},
            {"type":"function_call_output","call_id":"one","output":"saved_from_one"}
        ]
    });
    std::fs::write(&checkpoint, started.to_string()).unwrap();

    // Remove the live transcript.json so recovery must fall back to .state/transcript.last_good.json.
    std::fs::remove_file(root.join("transcript.json")).unwrap();
    assert!(root.join(".state/transcript.last_good.json").exists());

    let restored = FreehandAgent::open(root.clone(), None).unwrap();
    assert!(!checkpoint.exists());
    assert!(root.join("transcript.json").exists());
    assert_eq!(restored.items.len(), 5);
    assert_eq!(restored.items[3]["output"], "saved_from_one");
    assert!(restored.items[4]["output"]
        .as_str()
        .unwrap()
        .contains("may have run"));
    let journal = std::fs::read_to_string(root.join("log/journal.jsonl")).unwrap();
    assert!(journal.contains("\"used_backup\":true"));
}

#[test]
fn tool_checkpoint_does_not_skip_repeated_identical_call_id() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("session");
    let mut cfg = FreehandConfig {
        provider: ProviderKind::OpenAiChat,
        ..Default::default()
    };
    cfg.workdir = tmp.path().to_path_buf();
    let mut agent = FreehandAgent::open(root.clone(), Some(cfg)).unwrap();
    let turn1_tail = vec![
        json!({
            "role": "assistant",
            "tool_calls": [{"id": "call_0", "type": "function", "function": {"name": "bash", "arguments": "{}"}}]
        }),
        json!({"role": "tool", "tool_call_id": "call_0", "content": "same output"}),
    ];
    agent
        .items
        .push(json!({"role": "user", "content": "turn 1"}));
    agent.items.extend(turn1_tail.clone());
    agent.save_transcript(true);
    agent.save_meta();

    let checkpoint = root.join(".state/tool-batch.json");
    let turn2 = json!({
        "provider": "openai-chat",
        "turn": 2,
        "base_sha": agent.meta.transcript_sha,
        "calls": ["call_0"],
        "completed": 1,
        "in_flight": false,
        "items": turn1_tail
    });
    std::fs::write(&checkpoint, turn2.to_string()).unwrap();

    let restored = FreehandAgent::open(root, None).unwrap();
    assert_eq!(
        restored.items.len(),
        5,
        "second turn with identical call_0 must not be dropped"
    );
}

#[test]
fn tool_checkpoint_recovery_works_for_anthropic_provider() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("session");
    let mut cfg = FreehandConfig {
        provider: ProviderKind::Anthropic,
        model: "claude-opus-5".to_string(),
        ..Default::default()
    };
    cfg.workdir = tmp.path().to_path_buf();
    let mut agent = FreehandAgent::open(root.clone(), Some(cfg)).unwrap();
    agent.items.push(json!({
        "role": "user",
        "content": [{"type": "text", "text": "run tools"}]
    }));
    agent.save_transcript(true);
    agent.save_meta();

    let checkpoint = root.join(".state/tool-batch.json");
    let started = json!({
        "provider": "anthropic",
        "turn": 2,
        "base_sha": agent.meta.transcript_sha,
        "calls": ["tu_1", "tu_2", "tu_3"],
        "completed": 1,
        "in_flight": true,
        "items": [
            {
                "role": "assistant",
                "content": [
                    {"type": "tool_use", "id": "tu_1", "name": "bash", "input": {"command": "echo 1"}},
                    {"type": "tool_use", "id": "tu_2", "name": "bash", "input": {"command": "sleep 30"}},
                    {"type": "tool_use", "id": "tu_3", "name": "bash", "input": {"command": "echo 3"}}
                ]
            },
            {
                "role": "user",
                "content": [{"type": "tool_result", "tool_use_id": "tu_1", "content": "one_done"}]
            }
        ]
    });
    std::fs::write(&checkpoint, started.to_string()).unwrap();

    let restored = FreehandAgent::open(root.clone(), None).unwrap();
    assert!(!checkpoint.exists());
    assert_eq!(restored.items.len(), 5);
    assert_eq!(restored.items[2]["content"][0]["content"], "one_done");
    assert!(restored.items[3]["content"][0]["content"]
        .as_str()
        .unwrap()
        .contains("may have run"));
    assert!(restored.items[4]["content"][0]["content"]
        .as_str()
        .unwrap()
        .contains("did not start"));
    assert!(restored.provider().open_calls(&restored.items).is_empty());
}

#[test]
fn atomic_transcript_writes_survive_concurrent_readers() {
    use std::sync::atomic::AtomicBool;
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("session");
    let mut agent = FreehandAgent::open(root.clone(), None).unwrap();
    agent.items.push(json!({"type":"message","role":"user","content":[{"type":"input_text","text":"init"}]}));
    agent.save_transcript(true);

    let stop = Arc::new(AtomicBool::new(false));
    let mut readers = Vec::new();
    for _ in 0..4 {
        let stop_r = stop.clone();
        let t_path = root.join("transcript.json");
        readers.push(std::thread::spawn(move || {
            while !stop_r.load(Ordering::Relaxed) {
                if let Ok(raw) = std::fs::read(&t_path) {
                    let parsed: Value = serde_json::from_slice(&raw)
                        .expect("concurrent reader must never observe partial JSON");
                    assert!(parsed["items"].is_array());
                }
            }
        }));
    }

    for i in 0..40 {
        agent.items.push(json!({"type":"message","role":"user","content":[{"type":"input_text","text": format!("msg {i}")}]}));
        agent.save_transcript(true);
        assert_eq!(agent.meta.transcript_sha, flint_freehand::transcript::sha256_hex(&std::fs::read(root.join("transcript.json")).unwrap()));
    }
    stop.store(true, Ordering::Relaxed);
    for h in readers {
        h.join().unwrap();
    }
}

#[tokio::test]
async fn interactive_cancel_mid_tool_batch_preserves_completed_and_skips_crash_recovery() {
    let app = Router::new().route(
        "/v1/responses",
        post(|| async {
            let resp = json!({
                "status": "completed",
                "model": "gpt-6-astra",
                "output": [
                    {
                        "type": "function_call",
                        "call_id": "cancel_1",
                        "name": "bash",
                        "arguments": "{\"command\":\"printf 'DONE_ONE'\",\"description\":\"Fast step\"}"
                    },
                    {
                        "type": "function_call",
                        "call_id": "cancel_2",
                        "name": "bash",
                        "arguments": "{\"command\":\"sleep 30\",\"description\":\"Slow step\"}"
                    },
                    {
                        "type": "function_call",
                        "call_id": "cancel_3",
                        "name": "bash",
                        "arguments": "{\"command\":\"printf 'NEVER_RUN'\",\"description\":\"Third step\"}"
                    }
                ],
                "usage": {"input_tokens": 100, "output_tokens": 20}
            });
            Json(resp).into_response()
        }),
    );

    let base = spawn_mock_server(app).await;
    let tmp = tempfile::tempdir().unwrap();
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).unwrap();
    let session = tmp.path().join("session");

    let cfg = FreehandConfig {
        model: "gpt-6-astra".to_string(),
        provider: ProviderKind::OpenAiResponses,
        api_base: format!("{base}/v1"),
        api_key: Some("sk-test".to_string()),
        stream: false,
        workdir,
        permission_policy: BashPermissionPolicy::AutoApprove,
        ..Default::default()
    };
    let mut agent = FreehandAgent::open(session.clone(), Some(cfg)).unwrap();
    let control = agent.control_handle();

    struct CancelOnSecondTool {
        control: flint_freehand::agent::AgentControlHandle,
    }
    impl AgentObserver for CancelOnSecondTool {
        fn on_event(&self, event: AgentEvent) {
            if let AgentEvent::ToolStart { call_id, .. } = event {
                if call_id == "cancel_2" {
                    let ctrl = self.control.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
                        ctrl.cancel();
                    });
                }
            }
        }
    }
    agent.set_observer(Arc::new(CancelOnSecondTool { control }));

    let outcome = agent.submit("Run batch", vec![], None).await.unwrap();
    assert_eq!(outcome, TurnOutcome::Cancelled);
    assert_eq!(agent.meta.status, "idle");
    assert!(!session.join(".state/tool-batch.json").exists());

    let outputs: HashMap<String, String> = agent
        .items
        .iter()
        .filter(|it| it["type"] == "function_call_output")
        .map(|it| {
            (
                it["call_id"].as_str().unwrap().to_string(),
                it["output"].as_str().unwrap().to_string(),
            )
        })
        .collect();
    assert!(outputs["cancel_1"].contains("DONE_ONE"));
    assert!(outputs["cancel_2"].contains("[interrupted by the user before this finished]"));
    assert!(outputs["cancel_3"].contains("[interrupted by the user before this finished]"));

    let journal = std::fs::read_to_string(session.join("log/journal.jsonl")).unwrap();
    assert!(journal.contains("\"kind\":\"interrupt\""));
    assert!(!journal.contains("\"kind\":\"tool_batch_recovered\""));
}

#[tokio::test]
async fn e2e_in_process_acp_cancel_mid_batch_and_resume() {
    use agent_client_protocol::schema::CancelNotification;

    let counter = Arc::new(AtomicUsize::new(0));
    let app = Router::new().route(
        "/v1/responses",
        post({
            let counter = counter.clone();
            move |Json(_body): Json<Value>| {
                let counter = counter.clone();
                async move {
                    let n = counter.fetch_add(1, Ordering::SeqCst);
                    if n == 0 {
                        let resp = json!({
                            "status": "completed",
                            "model": "gpt-6.2-astra",
                            "output": [
                                {
                                    "type": "function_call",
                                    "call_id": "acp_c1",
                                    "name": "bash",
                                    "arguments": "{\"command\":\"printf 'ACP_ONE'\",\"description\":\"Step 1\"}"
                                },
                                {
                                    "type": "function_call",
                                    "call_id": "acp_c2",
                                    "name": "bash",
                                    "arguments": "{\"command\":\"sleep 30\",\"description\":\"Slow step 2\"}"
                                }
                            ],
                            "usage": {"input_tokens": 120, "output_tokens": 25}
                        });
                        Json(resp).into_response()
                    } else {
                        let resp = json!({
                            "status": "completed",
                            "model": "gpt-6.2-astra",
                            "output": [{
                                "type": "message",
                                "role": "assistant",
                                "content": [{"type": "output_text", "text": "Resumed cleanly after cancel"}]
                            }],
                            "usage": {"input_tokens": 200, "output_tokens": 10}
                        });
                        Json(resp).into_response()
                    }
                }
            }
        }),
    );

    let base = spawn_mock_server(app).await;
    let tmp = tempfile::tempdir().unwrap();
    let workdir = tmp.path().join("work");
    std::fs::create_dir_all(&workdir).unwrap();
    let sessions_root = tmp.path().join("acp_sessions");

    let default_cfg = FreehandConfig {
        model: "gpt-6.2-astra".to_string(),
        provider: ProviderKind::OpenAiResponses,
        api_base: format!("{base}/v1"),
        api_key: Some("sk-acp".to_string()),
        stream: false,
        workdir: workdir.clone(),
        permission_policy: BashPermissionPolicy::AutoApprove,
        ..Default::default()
    };

    let (client_io, server_io) = tokio::io::duplex(256 * 1024);
    let (client_read, client_write) = tokio::io::split(client_io);
    let (server_read, server_write) = tokio::io::split(server_io);

    let server = Arc::new(FreehandAcpServer::new(
        sessions_root.clone(),
        Arc::new(EnvModelCatalog { default_cfg }),
    ));
    tokio::spawn(async move {
        let _ = server
            .serve(ByteStreams::new(
                server_write.compat_write(),
                server_read.compat(),
            ))
            .await;
    });

    let saw_second_tool = Arc::new(tokio::sync::Notify::new());
    let tool_count = Arc::new(AtomicUsize::new(0));
    let notify_c = saw_second_tool.clone();
    let count_c = tool_count.clone();
    let wd = workdir.clone();

    Client
        .builder()
        .name("test-acp-cancel-client")
        .on_receive_notification(
            {
                let notify_c = notify_c.clone();
                let count_c = count_c.clone();
                async move |notif: SessionNotification, _cx: ConnectionTo<agent_client_protocol::Agent>| {
                    if let SessionUpdate::ToolCall(_) = notif.update {
                        if count_c.fetch_add(1, Ordering::SeqCst) == 1 {
                            notify_c.notify_one();
                        }
                    }
                    Ok(())
                }
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .connect_with(
            ByteStreams::new(client_write.compat_write(), client_read.compat()),
            async move |cx| {
                let _ = cx
                    .send_request(
                        InitializeRequest::new(ProtocolVersion::V1)
                            .client_capabilities(ClientCapabilities::new()),
                    )
                    .block_task()
                    .await?;
                let new_sess = cx
                    .send_request(NewSessionRequest::new(wd.clone()))
                    .block_task()
                    .await?;
                let sid = new_sess.session_id.clone();

                // Set AutoApprove over ACP so batch commands execute without waiting for approval UI.
                let _ = cx
                    .send_request(SetSessionConfigOptionRequest::new(
                        sid.clone(),
                        "permission_policy",
                        SessionConfigOptionValue::ValueId {
                            value: "auto_approve".into(),
                        },
                    ))
                    .block_task()
                    .await?;

                let cx_cancel = cx.clone();
                let sid_cancel = sid.clone();
                let wait_notify = saw_second_tool.clone();
                tokio::spawn(async move {
                    wait_notify.notified().await;
                    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
                    let _ = cx_cancel.send_notification(CancelNotification::new(sid_cancel));
                });

                let cancelled = cx
                    .send_request(PromptRequest::new(
                        sid.clone(),
                        vec![ContentBlock::from("Run slow batch".to_string())],
                    ))
                    .block_task()
                    .await?;
                assert_eq!(cancelled.stop_reason, StopReason::Cancelled);

                // Follow-up prompt on the same ACP session must succeed cleanly.
                let resumed = cx
                    .send_request(PromptRequest::new(
                        sid,
                        vec![ContentBlock::from("Continue now".to_string())],
                    ))
                    .block_task()
                    .await?;
                assert_eq!(resumed.stop_reason, StopReason::EndTurn);
                Ok(())
            },
        )
        .await
        .unwrap();
}

#[test]
fn status_line_appends_trim_hint_only_at_or_above_80_percent() {
    let tmp = tempfile::tempdir().unwrap();
    let mut cfg = FreehandConfig {
        context_window: Some(200_000),
        ..Default::default()
    };
    cfg.workdir = tmp.path().to_path_buf();
    let mut agent = FreehandAgent::open(tmp.path().join("session"), Some(cfg)).unwrap();
    agent.meta.turn = 3;

    agent.meta.last_context_tokens = 159_999;
    assert!(!agent.status_line().contains("consider trimming"));

    agent.meta.last_context_tokens = 160_000;
    assert!(agent.status_line().contains("context >=80%; consider trimming stale outputs in transcript.json"));
}

#[tokio::test]
async fn emergency_overflow_compaction_rescues_even_when_proactive_compaction_is_off() {
    let counter = Arc::new(AtomicUsize::new(0));
    let app = Router::new().route(
        "/v1/responses",
        post({
            let counter = counter.clone();
            move |Json(body): Json<Value>| {
                let counter = counter.clone();
                async move {
                    let n = counter.fetch_add(1, Ordering::SeqCst);
                    if n == 0 {
                        // First call simulates remote API context length exceeded.
                        (
                            StatusCode::BAD_REQUEST,
                            Json(json!({
                                "error": {
                                    "code": "context_length_exceeded",
                                    "message": "Your input exceeds the context window of this model."
                                }
                            })),
                        )
                            .into_response()
                    } else if n == 1 {
                        // Second call is the emergency compaction summary request.
                        assert!(
                            body["instructions"]
                                .as_str()
                                .unwrap_or("")
                                .to_lowercase()
                                .contains("summar"),
                            "expected compaction summary call"
                        );
                        Json(json!({
                            "status": "completed",
                            "model": "gpt-6-astra",
                            "output": [{
                                "type": "message",
                                "role": "assistant",
                                "content": [{"type": "output_text", "text": "Concise summary of earlier turns."}]
                            }],
                            "usage": {"input_tokens": 200, "output_tokens": 20}
                        }))
                        .into_response()
                    } else {
                        // Third call retries the user turn with the compacted history.
                        Json(json!({
                            "status": "completed",
                            "model": "gpt-6-astra",
                            "output": [{
                                "type": "message",
                                "role": "assistant",
                                "content": [{"type": "output_text", "text": "Rescued after emergency compaction!"}]
                            }],
                            "usage": {"input_tokens": 300, "output_tokens": 15}
                        }))
                        .into_response()
                    }
                }
            }
        }),
    );

    let base = spawn_mock_server(app).await;
    let tmp = tempfile::tempdir().unwrap();
    let cfg = FreehandConfig {
        model: "gpt-6-astra".to_string(),
        provider: ProviderKind::OpenAiResponses,
        api_base: format!("{base}/v1"),
        api_key: Some("sk-test".to_string()),
        stream: false,
        context_window: Some(200_000),
        workdir: tmp.path().to_path_buf(),
        // Proactive compaction stays OFF (default).
        ..Default::default()
    };
    assert!(!cfg.compaction.enabled);
    let mut agent = FreehandAgent::open(tmp.path().join("session"), Some(cfg)).unwrap();
    // Seed enough history so prepare_compaction has older turns to summarize.
    let filler = "long history line for compaction testing\n".repeat(1200);
    for i in 0..8 {
        agent.items.push(agent.provider().user_message(&[json!({
            "type": "input_text",
            "text": format!("turn {i}: {filler}")
        })]));
        agent.items.push(json!({
            "type": "message",
            "role": "assistant",
            "content": [{"type": "output_text", "text": format!("reply {i}")}]
        }));
    }
    agent.save_transcript(true);
    agent.save_meta();

    let out = agent.submit("Final question", vec![], None).await.unwrap();
    assert_eq!(
        out,
        TurnOutcome::Replied("Rescued after emergency compaction!".to_string())
    );
    assert_eq!(counter.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn e2e_readonly_wave_runs_concurrently_and_respects_write_barrier() {
    let tmp = tempfile::tempdir().unwrap();
    std::fs::write(tmp.path().join("alpha.txt"), "ALPHA_CONTENT\n").unwrap();
    std::fs::write(tmp.path().join("beta.txt"), "BETA_CONTENT\n").unwrap();

    let counter = Arc::new(AtomicUsize::new(0));
    let seen_second_input: Arc<Mutex<Option<Value>>> = Arc::new(Mutex::new(None));
    let c_clone = counter.clone();
    let seen_clone = seen_second_input.clone();

    let app = Router::new().route(
        "/v1/responses",
        post(move |Json(body): Json<Value>| {
            let c = c_clone.clone();
            let seen = seen_clone.clone();
            async move {
                let n = c.fetch_add(1, Ordering::SeqCst);
                if n == 0 {
                    // Wave 1: 2 read-only calls (read_files + cat alpha.txt)
                    // Barrier: mutating bash creating gamma.txt
                    // Wave 2: 2 read-only calls reading gamma.txt and beta.txt
                    Json(json!({
                        "status": "completed",
                        "model": "gpt-6-astra",
                        "output": [
                            {
                                "type": "function_call",
                                "call_id": "call_ro_1",
                                "name": "read_files",
                                "arguments": json!({"paths": ["alpha.txt"], "description": "Read alpha.txt"}).to_string()
                            },
                            {
                                "type": "function_call",
                                "call_id": "call_ro_2",
                                "name": "bash",
                                "arguments": json!({"command": "cat alpha.txt"}).to_string()
                            },
                            {
                                "type": "function_call",
                                "call_id": "call_write_3",
                                "name": "bash",
                                "arguments": json!({"command": "printf 'GAMMA_CREATED' > gamma.txt"}).to_string()
                            },
                            {
                                "type": "function_call",
                                "call_id": "call_ro_4",
                                "name": "bash",
                                "arguments": json!({"command": "cat gamma.txt"}).to_string()
                            },
                            {
                                "type": "function_call",
                                "call_id": "call_ro_5",
                                "name": "bash",
                                "arguments": json!({"command": "cat beta.txt"}).to_string()
                            }
                        ],
                        "usage": {"input_tokens": 200, "output_tokens": 40}
                    }))
                    .into_response()
                } else {
                    *seen.lock().unwrap() = Some(body);
                    Json(json!({
                        "status": "completed",
                        "model": "gpt-6-astra",
                        "output": [{
                            "type": "message",
                            "role": "assistant",
                            "content": [{"type": "output_text", "text": "All 5 calls ordered cleanly"}]
                        }],
                        "usage": {"input_tokens": 400, "output_tokens": 15}
                    }))
                    .into_response()
                }
            }
        }),
    );

    let base = spawn_mock_server(app).await;
    let cfg = FreehandConfig {
        model: "gpt-6-astra".to_string(),
        provider: ProviderKind::OpenAiResponses,
        api_base: format!("{base}/v1"),
        api_key: Some("sk-test".to_string()),
        stream: false,
        batch_read_files: true,
        parallel_tool_calls: true,
        permission_policy: BashPermissionPolicy::AutoApprove,
        workdir: tmp.path().to_path_buf(),
        ..Default::default()
    };
    let mut agent = FreehandAgent::open(tmp.path().join("session"), Some(cfg)).unwrap();
    let out = agent.submit("Run mixed readonly and write calls", vec![], None).await.unwrap();
    assert_eq!(out, TurnOutcome::Replied("All 5 calls ordered cleanly".to_string()));

    let second = seen_second_input.lock().unwrap().clone().expect("second request");
    let outputs: Vec<(&str, &str)> = second["input"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|it| it.get("type").and_then(Value::as_str) == Some("function_call_output"))
        .map(|it| {
            (
                it["call_id"].as_str().unwrap(),
                it["output"].as_str().unwrap(),
            )
        })
        .collect();
    let ids: Vec<&str> = outputs.iter().map(|(id, _)| *id).collect();
    assert_eq!(
        ids,
        vec!["call_ro_1", "call_ro_2", "call_write_3", "call_ro_4", "call_ro_5"],
        "tool results must be committed in exact original model order"
    );
    assert!(outputs[0].1.contains("ALPHA_CONTENT"));
    assert!(outputs[1].1.contains("ALPHA_CONTENT"));
    assert!(
        outputs[3].1.contains("GAMMA_CREATED"),
        "read-only wave after write barrier must observe file created by write barrier"
    );
    assert!(outputs[4].1.contains("BETA_CONTENT"));

    // Verify journal marked the read-only waves as concurrent_wave.
    let journal = std::fs::read_to_string(agent.log_dir.join("journal.jsonl")).unwrap();
    assert!(
        journal.contains("\"concurrent_wave\":true"),
        "expected concurrent_wave journal marker for parallel read-only bash calls"
    );
}

#[tokio::test]
async fn e2e_openai_chat_drops_unsupported_reasoning_field_and_retries_plain_429() {
    let counter = Arc::new(AtomicUsize::new(0));
    let seen_bodies: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let c_clone = counter.clone();
    let b_clone = seen_bodies.clone();

    let app = Router::new().route(
        "/v1/chat/completions",
        post(move |Json(body): Json<Value>| {
            let c = c_clone.clone();
            let b = b_clone.clone();
            async move {
                b.lock().unwrap().push(body);
                let n = c.fetch_add(1, Ordering::SeqCst);
                match n {
                    0 => (
                        StatusCode::BAD_REQUEST,
                        Json(json!({
                            "error": { "message": "Unknown field 'thinking' in request payload" }
                        })),
                    )
                        .into_response(),
                    1 => (
                        StatusCode::TOO_MANY_REQUESTS,
                        Json(json!({
                            "error": { "message": "Too many requests, slow down" }
                        })),
                    )
                        .into_response(),
                    _ => {
                        let sse = concat!(
                            "data: {\"id\":\"cmpl_1\",\"model\":\"deepseek-reasoner\",\"choices\":[{\"index\":0,\"delta\":{\"reasoning_text\":\"step 1 \"},\"finish_reason\":null}]}\n\n",
                            "data: {\"id\":\"cmpl_1\",\"model\":\"deepseek-reasoner\",\"choices\":[{\"index\":0,\"delta\":{\"content\":[{\"type\":\"text\",\"text\":\"Recovered cleanly!\"}]},\"finish_reason\":null}]}\n\n",
                            "data: {\"id\":\"cmpl_1\",\"model\":\"deepseek-reasoner\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":100,\"cache_read_input_tokens\":60,\"completion_tokens\":10}}\n\n",
                            "data: [DONE]\n\n"
                        );
                        (
                            StatusCode::OK,
                            [("content-type", "text/event-stream")],
                            sse,
                        )
                            .into_response()
                    }
                }
            }
        }),
    );

    let base = spawn_mock_server(app).await;
    let tmp = tempfile::tempdir().unwrap();
    let cfg = FreehandConfig {
        model: "deepseek-reasoner".to_string(),
        provider: ProviderKind::OpenAiChat,
        api_base: format!("{base}/v1"),
        api_key: Some("sk-test".to_string()),
        reasoning_effort: Some("high".to_string()),
        stream: true,
        workdir: tmp.path().to_path_buf(),
        ..Default::default()
    };
    let mut agent = FreehandAgent::open(tmp.path().join("session"), Some(cfg)).unwrap();
    let out = agent.submit("hello", vec![], None).await.unwrap();
    assert_eq!(out, TurnOutcome::Replied("Recovered cleanly!".to_string()));
    assert_eq!(agent.meta.cached_tokens, 60);

    let reqs = seen_bodies.lock().unwrap();
    assert_eq!(reqs.len(), 3);
    assert!(reqs[0].get("thinking").is_some(), "first attempt should send thinking");
    assert!(reqs[1].get("thinking").is_none(), "second attempt must drop unsupported thinking field");
    assert!(reqs[2].get("thinking").is_none(), "third attempt after 429 must keep thinking dropped");
}

#[tokio::test]
async fn e2e_anthropic_ping_only_stall_retries_and_detects_cache_break() {
    struct BreakCapture(Arc<Mutex<Vec<(u64, u64, String)>>>);
    impl AgentObserver for BreakCapture {
        fn on_event(&self, event: AgentEvent) {
            if let AgentEvent::CacheBreak {
                prev_cached_tokens,
                curr_cached_tokens,
                reason,
                ..
            } = event
            {
                self.0
                    .lock()
                    .unwrap()
                    .push((prev_cached_tokens, curr_cached_tokens, reason));
            }
        }
    }

    let counter = Arc::new(AtomicUsize::new(0));
    let c_clone = counter.clone();

    let app = Router::new().route(
        "/v1/messages",
        post(move |_body: Bytes| {
            let c = c_clone.clone();
            async move {
                let n = c.fetch_add(1, Ordering::SeqCst);
                match n {
                    // Attempt 0: endless ping keepalives with zero meaningful progress -> watchdog must abort & retry.
                    0 => {
                        let stream = futures_util::stream::unfold(0u32, |tick| async move {
                            if tick > 15 {
                                return None;
                            }
                            if tick > 0 {
                                tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                            }
                            let chunk = Bytes::from_static(b"event: ping\ndata: {\"type\":\"ping\"}\n\n");
                            Some((Ok::<Bytes, std::io::Error>(chunk), tick + 1))
                        });
                        Response::builder()
                            .status(StatusCode::OK)
                            .header("content-type", "text/event-stream")
                            .body(axum::body::Body::from_stream(stream))
                            .unwrap()
                    }
                    // Attempt 1: succeeds with strong cache hit + one read-only bash call.
                    1 => {
                        let sse = concat!(
                            "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"model\":\"claude-sonnet-4-5\",\"usage\":{\"input_tokens\":1000,\"cache_read_input_tokens\":6000,\"cache_creation_input_tokens\":0}}}\n\n",
                            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_1\",\"name\":\"bash\",\"input\":{}}}\n\n",
                            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"command\\\":\\\"pwd\\\"}\"}}\n\n",
                            "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
                            "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":25}}\n\n",
                            "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"
                        );
                        (
                            StatusCode::OK,
                            [("content-type", "text/event-stream")],
                            sse,
                        )
                            .into_response()
                    }
                    // Attempt 2: cache unexpectedly drops to 0 despite unchanged prompt/tools/model.
                    _ => {
                        let sse = concat!(
                            "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"model\":\"claude-sonnet-4-5\",\"usage\":{\"input_tokens\":7500,\"cache_read_input_tokens\":0,\"cache_creation_input_tokens\":7500}}}\n\n",
                            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
                            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Done after retry!\"}}\n\n",
                            "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
                            "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":12}}\n\n",
                            "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"
                        );
                        (
                            StatusCode::OK,
                            [("content-type", "text/event-stream")],
                            sse,
                        )
                            .into_response()
                    }
                }
            }
        }),
    );

    let base = spawn_mock_server(app).await;
    let tmp = tempfile::tempdir().unwrap();
    let cfg = FreehandConfig {
        model: "claude-sonnet-4-5".to_string(),
        provider: ProviderKind::Anthropic,
        api_base: base,
        api_key: Some("sk-ant-test".to_string()),
        stream: true,
        stream_idle_timeout_ms: 1_000,
        permission_policy: BashPermissionPolicy::AutoApprove,
        workdir: tmp.path().to_path_buf(),
        ..Default::default()
    };
    let captured = Arc::new(Mutex::new(Vec::new()));
    let mut agent = FreehandAgent::open(tmp.path().join("session"), Some(cfg)).unwrap();
    agent.set_observer(Arc::new(BreakCapture(captured.clone())));

    let out = agent.submit("Check pwd", vec![], None).await.unwrap();
    assert_eq!(out, TurnOutcome::Replied("Done after retry!".to_string()));
    assert_eq!(counter.load(Ordering::SeqCst), 3, "ping stall must trigger retry before turn 2");

    let breaks = captured.lock().unwrap();
    assert_eq!(breaks.len(), 1);
    assert_eq!(breaks[0].0, 6_000);
    assert_eq!(breaks[0].1, 0);
    assert_eq!(breaks[0].2, "unexpected_prefix_invalidation");

    let journal = std::fs::read_to_string(agent.log_dir.join("journal.jsonl")).unwrap();
    assert!(journal.contains("\"kind\":\"cache_break\""));
}
