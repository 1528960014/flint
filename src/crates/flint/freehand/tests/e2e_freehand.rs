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
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use agent_client_protocol::schema::{
    ClientCapabilities, ContentBlock, InitializeRequest, NewSessionRequest, PermissionOptionKind,
    PromptRequest, ProtocolVersion, RequestPermissionOutcome, RequestPermissionRequest,
    RequestPermissionResponse, SelectedPermissionOutcome, SessionConfigOptionValue,
    SessionNotification, SessionUpdate, SetSessionConfigOptionRequest, StopReason,
};
use agent_client_protocol::{ByteStreams, Client, ConnectionTo};
use axum::extract::State;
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

async fn spawn_mock_server(app: Router) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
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
        recorded_headers: Arc<Mutex<Vec<HashMap<String, String>>>>,
    }

    let state = MockState::default();
    let app = Router::new()
        .route(
            "/v1/responses",
            post(
                |State(st): State<MockState>, headers: HeaderMap, Json(body): Json<Value>| async move {
                    let n = st.calls.fetch_add(1, Ordering::SeqCst);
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

    // Check wire protocol invariants on call 2:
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

    // Verify tool output arrived on call 2 and status meter was appended
    let tool_out = input2
        .iter()
        .find(|i| i["type"] == "function_call_output")
        .expect("tool output present");
    assert!(tool_out["output"].as_str().unwrap().contains("FREEHAND_RUST_OK"));
    assert!(input2.iter().any(|i| {
        i["role"] == "developer"
            && i["content"][0]["text"]
                .as_str()
                .unwrap_or("")
                .contains("[harness] turn 1")
    }));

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
    }
    let st = AnthState::default();
    let app = Router::new()
        .route(
            "/v1/messages",
            post(|State(st): State<AnthState>, Json(body): Json<Value>| async move {
                let n = st.calls.fetch_add(1, Ordering::SeqCst);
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
    }
    let st = ChatState::default();
    let app = Router::new()
        .route(
            "/v1/chat/completions",
            post(|State(st): State<ChatState>, Json(body): Json<Value>| async move {
                let n = st.calls.fetch_add(1, Ordering::SeqCst);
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

                // Toggle thinking config option over ACP
                let _ = cx
                    .send_request(SetSessionConfigOptionRequest::new(
                        sid.clone(),
                        "thinking",
                        SessionConfigOptionValue::ValueId {
                            value: "medium".into(),
                        },
                    ))
                    .block_task()
                    .await?;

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
