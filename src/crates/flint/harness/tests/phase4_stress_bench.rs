//! Phase 4 Verification Suite: Prompt-Cache Stability, TTFT/Parallelism/Hot-Swap Benchmarks,
//! Mid-Turn Steering/Follow-up/Cancellation Stress, Legacy Lazy Import Continuity, and
//! Emergency Overflow Compaction Recovery.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use serde_json::{json, Value};
use tokio::net::TcpListener;

use flint_harness::{HarnessRegistry, RunCodeTool, RUN_CODE_TOOL_NAME};
use flint_kernel::providers::StreamEvent;
use flint_kernel::transcript::sha256_hex;
use flint_kernel::{
    lazy_import_legacy_session_into_tree, EventSinkPort, HostPorts, KernelConfig, KernelEvent,
    KernelSession, KernelTool, KernelTurnOutcome, LazyImportOutcome, ProviderKind, ScopeId,
    SessionTree, ToolCtx, ToolError, ToolExposure, ToolOutput, ToolUpdateSink,
    CALL_DEFERRED_TOOL_NAME, GET_TOOL_SPEC_NAME,
};

#[derive(Default)]
struct EventRecorder {
    events: Mutex<Vec<KernelEvent>>,
    first_text_at: Mutex<Option<Instant>>,
}

impl EventRecorder {
    fn snapshot(&self) -> Vec<KernelEvent> {
        self.events.lock().unwrap().clone()
    }

    fn first_text_instant(&self) -> Option<Instant> {
        *self.first_text_at.lock().unwrap()
    }
}

impl EventSinkPort for EventRecorder {
    fn emit(&self, event: KernelEvent) {
        if let KernelEvent::Stream(StreamEvent::TextDelta(_)) = &event {
            let mut first = self.first_text_at.lock().unwrap();
            if first.is_none() {
                *first = Some(Instant::now());
            }
        }
        self.events.lock().unwrap().push(event);
    }
}

async fn spawn_mock_sse_server(
    handler: impl Fn(usize, Value) -> (StatusCode, String) + Send + Sync + 'static,
) -> (String, Arc<Mutex<Vec<Value>>>) {
    let requests: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let counter = Arc::new(AtomicUsize::new(0));
    let handler = Arc::new(handler);

    let reqs_clone = Arc::clone(&requests);
    let app = Router::new().route(
        "/v1/responses",
        post(move |Json(body): Json<Value>| {
            let reqs = Arc::clone(&reqs_clone);
            let cnt = Arc::clone(&counter);
            let h = Arc::clone(&handler);
            async move {
                reqs.lock().unwrap().push(body.clone());
                let idx = cnt.fetch_add(1, Ordering::SeqCst);
                let (status, payload) = (h)(idx, body);
                let content_type = if status == StatusCode::OK {
                    "text/event-stream"
                } else {
                    "application/json"
                };
                Response::builder()
                    .status(status)
                    .header(header::CONTENT_TYPE, content_type)
                    .body(axum::body::Body::from(payload))
                    .unwrap()
            }
        }),
    );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}/v1/responses"), requests)
}

fn sse_responses_text(text: &str, input_tokens: u64, cached_tokens: u64) -> String {
    let delta = json!({
        "type": "response.output_text.delta",
        "delta": text,
    });
    let completed = json!({
        "type": "response.completed",
        "response": {
            "id": "resp_text",
            "status": "completed",
            "output": [{
                "type": "message",
                "role": "assistant",
                "status": "completed",
                "content": [{ "type": "output_text", "text": text }]
            }],
            "usage": {
                "input_tokens": input_tokens,
                "output_tokens": 24,
                "input_tokens_details": { "cached_tokens": cached_tokens }
            }
        }
    });
    format!("data: {delta}\n\ndata: {completed}\n\n")
}

fn sse_responses_tool_calls(
    calls: &[(&str, &str, Value)],
    input_tokens: u64,
    cached_tokens: u64,
) -> String {
    let output: Vec<Value> = calls
        .iter()
        .map(|(cid, name, args)| {
            json!({
                "type": "function_call",
                "id": format!("fc_{cid}"),
                "call_id": cid,
                "name": name,
                "arguments": args.to_string(),
            })
        })
        .collect();
    let completed = json!({
        "type": "response.completed",
        "response": {
            "id": "resp_tools",
            "status": "completed",
            "output": output,
            "usage": {
                "input_tokens": input_tokens,
                "output_tokens": 32,
                "input_tokens_details": { "cached_tokens": cached_tokens }
            }
        }
    });
    format!("data: {completed}\n\n")
}

fn test_config(workdir: &std::path::Path, request_url: String) -> KernelConfig {
    let mut cfg = KernelConfig::default();
    cfg.provider = ProviderKind::OpenAiResponses;
    cfg.model = "gpt-5".to_string();
    cfg.request_url = Some(request_url);
    cfg.api_key = Some("test-key".to_string());
    cfg.workdir = workdir.to_path_buf();
    cfg.compaction.enabled = true;
    cfg
}

/// 1. Prompt-Cache Prefix Stability + CacheBreak Telemetry Verification.
#[tokio::test]
async fn bench_prompt_cache_prefix_stability_and_cache_break_detection() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("alpha.txt"), "hello alpha\n").unwrap();

    let (url, recorded_reqs) = spawn_mock_sse_server(|round, _body| {
        let sse = match round {
            // Round 0: call eager Read
            0 => sse_responses_tool_calls(
                &[("c1", "Read", json!({ "path": "alpha.txt" }))],
                5000,
                4096,
            ),
            // Round 1: load deferred tool spec via GetToolSpec (must NOT mutate top-level tools!)
            1 => sse_responses_tool_calls(
                &[(
                    "c2",
                    GET_TOOL_SPEC_NAME,
                    json!({ "names": ["memory_search"] }),
                )],
                5600,
                4800,
            ),
            // Round 2: invoke deferred tool via CallDeferredTool
            2 => sse_responses_tool_calls(
                &[(
                    "c3",
                    CALL_DEFERRED_TOOL_NAME,
                    json!({ "name": "memory_search", "arguments": { "query": "flint" } }),
                )],
                6200,
                5400,
            ),
            // Round 3: steady cache hit -> finish turn 1
            3 => sse_responses_text("Turn 1 done with stable cache.", 6800, 6000),
            // Round 4 (Turn 2): simulate sudden provider cache eviction -> must trigger CacheBreak!
            _ => sse_responses_text("Turn 2 completed after eviction.", 7200, 512),
        };
        (StatusCode::OK, sse)
    })
    .await;

    let recorder = Arc::new(EventRecorder::default());
    let mut ports = HostPorts::local_default(dir.path());
    ports.events = Arc::clone(&recorder) as Arc<dyn EventSinkPort>;

    let mut session = KernelSession::open(
        dir.path().join("sess"),
        "none",
        "",
        test_config(dir.path(), url),
        ports,
    )
    .unwrap();
    HarnessRegistry::with_builtins()
        .apply_to_session(&mut session, "standard")
        .await
        .unwrap();

    let out1 = session.submit_turn("Inspect alpha and check memory", vec![]).await;
    assert!(matches!(out1, KernelTurnOutcome::Completed(_)));

    // Verify top-level instructions & tools array remained 100% byte-for-byte identical across all 4 rounds!
    {
        let reqs = recorded_reqs.lock().unwrap();
        assert_eq!(reqs.len(), 4);
        let base_sys_sha = sha256_hex(reqs[0]["instructions"].as_str().unwrap().as_bytes());
        let base_tools_sha = sha256_hex(reqs[0]["tools"].to_string().as_bytes());
        for (i, req) in reqs.iter().enumerate() {
            assert_eq!(
                sha256_hex(req["instructions"].as_str().unwrap().as_bytes()),
                base_sys_sha,
                "system prompt drifted at round {i}"
            );
            assert_eq!(
                sha256_hex(req["tools"].to_string().as_bytes()),
                base_tools_sha,
                "top-level tools mutated at round {i}"
            );
        }
    }

    // Zero spurious CacheBreak events during Turn 1.
    let breaks_before: usize = recorder
        .snapshot()
        .iter()
        .filter(|e| matches!(e, KernelEvent::CacheBreak { .. }))
        .count();
    assert_eq!(breaks_before, 0);

    // Turn 2 triggers simulated cache eviction (6000 -> 512) and MUST emit CacheBreak.
    let out2 = session.submit_turn("Follow up turn", vec![]).await;
    assert!(matches!(out2, KernelTurnOutcome::Completed(_)));
    let breaks_after: usize = recorder
        .snapshot()
        .iter()
        .filter(|e| matches!(e, KernelEvent::CacheBreak { .. }))
        .count();
    assert_eq!(breaks_after, 1, "expected 1 CacheBreak after simulated eviction");
}

struct SlowReadOnlyTool;

#[async_trait]
impl KernelTool for SlowReadOnlyTool {
    fn name(&self) -> &str {
        "SlowProbe"
    }
    fn description(&self) -> String {
        "Simulated 45ms concurrent read-only probe".into()
    }
    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": { "id": { "type": "integer" } } })
    }
    fn exposure(&self) -> ToolExposure {
        ToolExposure::Eager
    }
    fn concurrency_safe(&self, _input: &Value) -> bool {
        true
    }
    async fn execute(
        &self,
        input: Value,
        _ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        tokio::time::sleep(Duration::from_millis(45)).await;
        Ok(ToolOutput::text(format!("probe-{}", input["id"])))
    }
}

/// 2. TTFT, Parallel Read-Only Wave Speedup, 6-Preset Hot-Swap Latency, and PTC Batching Benchmark.
#[tokio::test]
async fn bench_ttft_parallel_readonly_wave_and_preset_hotswap_latency() {
    let dir = tempfile::tempdir().unwrap();
    for i in 0..8 {
        std::fs::write(dir.path().join(format!("f{i}.txt")), format!("val={i}\n")).unwrap();
    }

    let (url, _reqs) = spawn_mock_sse_server(|round, _body| {
        let sse = match round {
            // Round 0: 6 concurrent SlowProbe calls (45ms each -> 270ms serial vs ~55ms parallel)
            0 => sse_responses_tool_calls(
                &[
                    ("p1", "SlowProbe", json!({ "id": 1 })),
                    ("p2", "SlowProbe", json!({ "id": 2 })),
                    ("p3", "SlowProbe", json!({ "id": 3 })),
                    ("p4", "SlowProbe", json!({ "id": 4 })),
                    ("p5", "SlowProbe", json!({ "id": 5 })),
                    ("p6", "SlowProbe", json!({ "id": 6 })),
                ],
                1000,
                0,
            ),
            1 => sse_responses_text("Parallel wave finished.", 1400, 1000),
            // Round 2 (PTC via RunCode): batch all 8 file reads in ONE RunCode call
            2 => sse_responses_tool_calls(
                &[(
                    "ptc1",
                    RUN_CODE_TOOL_NAME,
                    json!({
                        "code": r#"
                            let sum: number = 0;
                            for (let i = 0; i < 8; i++) {
                              const r = await tools.Read({ path: `f${i}.txt` });
                              const m = r.text.match(/val=(\d+)/);
                              if (m) sum += Number(m[1]);
                            }
                            return { files: 8, sum };
                        "#
                    }),
                )],
                1200,
                0,
            ),
            _ => sse_responses_text("PTC sum=28 verified.", 1500, 1200),
        };
        (StatusCode::OK, sse)
    })
    .await;

    let recorder = Arc::new(EventRecorder::default());
    let mut ports = HostPorts::local_default(dir.path());
    ports.events = Arc::clone(&recorder) as Arc<dyn EventSinkPort>;

    let mut cfg = test_config(dir.path(), url);
    cfg.max_concurrent_tools = 6;
    let mut session = KernelSession::open(dir.path().join("sess"), "none", "", cfg, ports).unwrap();
    let reg = HarnessRegistry::with_builtins();
    reg.apply_to_session(&mut session, "standard").await.unwrap();
    session.tools().register(ScopeId::new(), Arc::new(SlowReadOnlyTool));

    let t0 = Instant::now();
    let out = session.submit_turn("Run 6 probes", vec![]).await;
    let total_wave_ms = t0.elapsed().as_millis();
    assert!(matches!(out, KernelTurnOutcome::Completed(_)));
    let ttft_ms = recorder
        .first_text_instant()
        .map(|t| t.duration_since(t0).as_millis())
        .unwrap_or(u128::MAX);
    // 6 * 45ms = 270ms serial; parallel wave + loopback HTTP must stay well under 230ms.
    assert!(
        total_wave_ms < 230,
        "expected parallel tool wave (<230ms), got {total_wave_ms}ms"
    );
    assert!(ttft_ms < 250, "expected low TTFT (<250ms), got {ttft_ms}ms");

    // Measure 6-preset hot-swap cycle latency (the six full-scenario core modes).
    let swap_t0 = Instant::now();
    for preset in [
        "plan",
        "research",
        "review",
        "autopilot",
        "freehand",
        "standard",
    ] {
        reg.apply_to_session(&mut session, preset).await.unwrap();
    }
    let avg_swap_ms = swap_t0.elapsed().as_secs_f64() * 1000.0 / 6.0;
    assert!(
        avg_swap_ms < 25.0,
        "expected fast preset hot-swap (<25ms avg), got {avg_swap_ms:.2}ms"
    );

    // Execute PTC batch turn: RunCode (mounted on `standard`) batches all 8 file reads
    // into one sandbox call instead of eight separate tool round-trips.
    let ptc_t0 = Instant::now();
    session.tools().register(
        ScopeId::new(),
        Arc::new(RunCodeTool::new(
            session.tools().clone(),
            session.extensions().clone(),
        )),
    );
    let ptc_out = session.submit_turn("Sum f0..f7 in RunCode", vec![]).await;
    let ptc_ms = ptc_t0.elapsed().as_millis();
    assert!(matches!(ptc_out, KernelTurnOutcome::Completed(_)));
    eprintln!(
        "[Phase 4 Bench] wave_6x45ms={total_wave_ms}ms | ttft={ttft_ms}ms | avg_preset_swap={avg_swap_ms:.2}ms | ptc_8_files={ptc_ms}ms"
    );
}

/// 3. Mid-Turn Steering + Post-Settlement Follow-Up Queue Chaining.
#[tokio::test]
async fn stress_mid_turn_steering_and_followup_queue_chaining() {
    let dir = tempfile::tempdir().unwrap();
    let queue_slot: Arc<Mutex<Option<flint_kernel::DualInputQueue>>> = Arc::new(Mutex::new(None));
    let queue_for_server = Arc::clone(&queue_slot);

    let (url, recorded_reqs) = spawn_mock_sse_server(move |round, _body| {
        let sse = match round {
            0 => {
                // Inject both a mid-turn Steering message AND a queued Follow-up while Turn 1 is active!
                if let Some(q) = queue_for_server.lock().unwrap().as_ref() {
                    q.push_steering("STEER_DIRECTIVE: prioritize speed", vec![]);
                    q.push_follow_up("FOLLOWUP_TURN_2: now summarize", vec![]);
                }
                sse_responses_tool_calls(
                    &[("c1", "Ls", json!({ "path": "." }))],
                    1000,
                    0,
                )
            }
            1 => sse_responses_text("Turn 1 settled after steering.", 1300, 1000),
            _ => sse_responses_text("Turn 2 follow-up settled.", 1600, 1300),
        };
        (StatusCode::OK, sse)
    })
    .await;

    let recorder = Arc::new(EventRecorder::default());
    let mut ports = HostPorts::local_default(dir.path());
    ports.events = Arc::clone(&recorder) as Arc<dyn EventSinkPort>;

    let mut session = KernelSession::open(
        dir.path().join("sess"),
        "none",
        "",
        test_config(dir.path(), url),
        ports,
    )
    .unwrap();
    HarnessRegistry::with_builtins()
        .apply_to_session(&mut session, "standard")
        .await
        .unwrap();
    *queue_slot.lock().unwrap() = Some(session.queue());

    let outcome = session.submit_turn("Start turn 1", vec![]).await;
    assert_eq!(
        outcome,
        KernelTurnOutcome::Completed("Turn 2 follow-up settled.".to_string())
    );

    let reqs = recorded_reqs.lock().unwrap();
    assert_eq!(reqs.len(), 3, "expected 2 rounds for Turn 1 + 1 round for Follow-up Turn 2");
    assert!(
        reqs[1].to_string().contains("STEER_DIRECTIVE: prioritize speed"),
        "Round 2 must contain injected steering text"
    );
    assert!(
        reqs[2].to_string().contains("FOLLOWUP_TURN_2: now summarize"),
        "Turn 2 must automatically drain queued follow-up"
    );
    assert!(
        recorder
            .snapshot()
            .iter()
            .any(|e| matches!(e, KernelEvent::SteeringInjected { .. })),
        "expected SteeringInjected event"
    );
}

/// 4. Mid-Stream Cancellation & Clean Subsequent Turn Recovery.
#[tokio::test]
async fn stress_mid_stream_cancellation_and_clean_recovery() {
    let dir = tempfile::tempdir().unwrap();
    let counter = Arc::new(AtomicUsize::new(0));
    let cnt_clone = Arc::clone(&counter);

    let app = Router::new().route(
        "/v1/responses",
        post(move || {
            let cnt = Arc::clone(&cnt_clone);
            async move {
                let idx = cnt.fetch_add(1, Ordering::SeqCst);
                if idx == 0 {
                    // Hang long enough for cancellation to interrupt cleanly.
                    tokio::time::sleep(Duration::from_secs(10)).await;
                }
                (
                    [(header::CONTENT_TYPE, "text/event-stream")],
                    sse_responses_text("Recovered cleanly after cancel!", 500, 0),
                )
                    .into_response()
            }
        }),
    );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let url = format!("http://{addr}/v1/responses");

    let mut session = KernelSession::open(
        dir.path().join("sess"),
        "none",
        "",
        test_config(dir.path(), url),
        HostPorts::local_default(dir.path()),
    )
    .unwrap();
    HarnessRegistry::with_builtins()
        .apply_to_session(&mut session, "standard")
        .await
        .unwrap();

    let q = session.queue();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(80)).await;
        q.cancel();
    });

    let t0 = Instant::now();
    let cancelled = session.submit_turn("Slow turn to cancel", vec![]).await;
    assert_eq!(cancelled, KernelTurnOutcome::Cancelled);
    assert!(
        t0.elapsed() < Duration::from_secs(2),
        "cancel must abort promptly without waiting for 10s server sleep"
    );

    // Session remains healthy and completes the very next turn cleanly.
    let recovered = session.submit_turn("Next turn after cancel", vec![]).await;
    assert_eq!(
        recovered,
        KernelTurnOutcome::Completed("Recovered cleanly after cancel!".to_string())
    );
}

/// 5. Legacy OpenBitFun Lazy Import + Live Continuation + Branching + Cross-Provider Projection.
#[tokio::test]
async fn stress_legacy_openbitfun_lazy_import_branching_and_cross_provider_continuity() {
    let dir = tempfile::tempdir().unwrap();
    let legacy_dir = dir.path().join("legacy-sessions").join("legacy-99");
    let turns_dir = legacy_dir.join("turns");
    std::fs::create_dir_all(&turns_dir).unwrap();
    std::fs::write(
        legacy_dir.join("metadata.json"),
        serde_json::to_string_pretty(&json!({
            "sessionId": "legacy-99",
            "sessionName": "Old Chat",
            "agentType": "Standard",
            "modelName": "claude-sonnet-4",
            "createdAt": 1700000000000u64,
            "lastActiveAt": 1700000010000u64,
            "turnCount": 1,
            "messageCount": 2,
            "toolCallCount": 0
        }))
        .unwrap(),
    )
    .unwrap();
    std::fs::write(
        turns_dir.join("turn-0000.json"),
        serde_json::to_string_pretty(&json!({
            "turnId": "old-t0",
            "turnIndex": 0,
            "sessionId": "legacy-99",
            "timestamp": 1700000001000u64,
            "userMessage": { "id": "u0", "content": "LEGACY_SECRET_FACT=aurora-77", "timestamp": 1700000001000u64 },
            "modelRounds": [{
                "id": "r0",
                "roundIndex": 0,
                "textItems": [{ "id": "a0", "content": "Noted aurora-77." }],
                "toolItems": [],
                "thinkingItems": []
            }]
        }))
        .unwrap(),
    )
    .unwrap();

    let legacy_turn_sha = sha256_hex(&std::fs::read(turns_dir.join("turn-0000.json")).unwrap());

    let kernel_sess_dir = dir.path().join("kernel-sessions").join("legacy-99");
    let target_jsonl = kernel_sess_dir.join("session.jsonl");
    let import_res = lazy_import_legacy_session_into_tree(
        &legacy_dir,
        &target_jsonl,
        &dir.path().to_string_lossy(),
        "standard",
        ProviderKind::OpenAiResponses,
    )
    .unwrap();
    assert!(matches!(
        import_res,
        LazyImportOutcome::Imported {
            turns_imported: 1,
            wire_items_written: 2,
            ..
        }
    ));

    let (url, recorded_reqs) = spawn_mock_sse_server(|_, _| {
        (
            StatusCode::OK,
            sse_responses_text("Continued from aurora-77!", 900, 0),
        )
    })
    .await;

    let mut session = KernelSession::open(
        &kernel_sess_dir,
        "standard",
        "",
        test_config(dir.path(), url),
        HostPorts::local_default(dir.path()),
    )
    .unwrap();
    HarnessRegistry::with_builtins()
        .apply_to_session(&mut session, "standard")
        .await
        .unwrap();

    let out = session.submit_turn("What was the legacy secret?", vec![]).await;
    assert!(matches!(out, KernelTurnOutcome::Completed(_)));

    // Confirm the live model call received the lazily imported legacy history.
    {
        let reqs = recorded_reqs.lock().unwrap();
        assert_eq!(reqs.len(), 1);
        assert!(reqs[0].to_string().contains("LEGACY_SECRET_FACT=aurora-77"));
    }

    // Branch back to an earlier node with a BranchSummary and verify cross-provider projection.
    let nodes = session.tree().tree_summary();
    let fork_target = nodes[2].id.clone();
    session
        .switch_branch(&fork_target, Some("Branch lesson: verified aurora-77".into()))
        .await
        .unwrap();
    session.switch_model(ProviderKind::GeminiNative, "gemini-2.5-pro");

    // Reload from disk and confirm origin metadata, branch summary, and Gemini projection survive.
    let reloaded = SessionTree::load(&target_jsonl).unwrap();
    assert_eq!(reloaded.imported_from_legacy_id(), Some("legacy-99"));
    let gemini_wire = reloaded.active_wire_items(ProviderKind::GeminiNative);
    assert!(gemini_wire
        .iter()
        .any(|v| v.to_string().contains("Branch lesson: verified aurora-77")));

    // Original legacy file remained byte-for-byte untouched!
    assert_eq!(
        legacy_turn_sha,
        sha256_hex(&std::fs::read(turns_dir.join("turn-0000.json")).unwrap())
    );
}

/// 6. Emergency Context-Overflow Compaction Recovery.
#[tokio::test]
async fn stress_emergency_overflow_compaction_rescues_turn() {
    let dir = tempfile::tempdir().unwrap();

    let (url, _reqs) = spawn_mock_sse_server(|round, _body| {
        match round {
            // Turn 1 & Turn 2 build up enough history so compaction has older items to summarize.
            0 => (
                StatusCode::OK,
                sse_responses_text(&"A".repeat(4000), 2000, 0),
            ),
            1 => (
                StatusCode::OK,
                sse_responses_text(&"B".repeat(4000), 4000, 0),
            ),
            // Turn 3 attempt 1: provider rejects with context_length_exceeded!
            2 => (
                StatusCode::BAD_REQUEST,
                json!({
                    "error": {
                        "code": "context_length_exceeded",
                        "message": "Your input exceeds the context window of this model."
                    }
                })
                .to_string(),
            ),
            // Compaction summarizer call
            3 => (
                StatusCode::OK,
                sse_responses_text("Compacted summary of turns 1-2.", 1500, 0),
            ),
            // Turn 3 retry after compaction succeeds!
            _ => (
                StatusCode::OK,
                sse_responses_text("Turn 3 rescued after emergency compaction!", 1800, 0),
            ),
        }
    })
    .await;

    let recorder = Arc::new(EventRecorder::default());
    let mut ports = HostPorts::local_default(dir.path());
    ports.events = Arc::clone(&recorder) as Arc<dyn EventSinkPort>;

    let mut cfg = test_config(dir.path(), url);
    cfg.compaction.enabled = true;
    cfg.compaction.keep_recent_tokens = 200;
    let mut session = KernelSession::open(dir.path().join("sess"), "none", "", cfg, ports).unwrap();
    HarnessRegistry::with_builtins()
        .apply_to_session(&mut session, "standard")
        .await
        .unwrap();

    assert!(matches!(
        session.submit_turn(&"U1 ".repeat(1200), vec![]).await,
        KernelTurnOutcome::Completed(_)
    ));
    assert!(matches!(
        session.submit_turn(&"U2 ".repeat(1200), vec![]).await,
        KernelTurnOutcome::Completed(_)
    ));
    let rescued = session.submit_turn("Final turn triggering overflow", vec![]).await;
    assert_eq!(
        rescued,
        KernelTurnOutcome::Completed("Turn 3 rescued after emergency compaction!".to_string())
    );

    let evs = recorder.snapshot();
    assert!(evs
        .iter()
        .any(|e| matches!(e, KernelEvent::CompactionStarted { reason, .. } if reason == "overflow")));
    assert!(evs
        .iter()
        .any(|e| matches!(e, KernelEvent::CompactionCompleted { .. })));
}
