use super::*;

#[test]
fn repeat_needs_the_same_failure_without_new_evidence_and_is_advisory_once() {
    use BatchObservation::{Evidence as E, Failure as F};
    let mut tracker = TurnBatchTracker::default();
    assert_eq!(
        tracker.feedback(0, &[F(7), F(7)]),
        None,
        "siblings aren't a loop"
    );
    assert_eq!(tracker.feedback(0, &[F(8)]), None, "different diagnostic");
    assert_eq!(
        tracker.feedback(0, &[F(7), E(1)]),
        None,
        "new evidence in mixed batch"
    );
    assert_eq!(
        tracker.feedback(0, &[E(2)]),
        None,
        "new evidence in later batch"
    );
    assert_eq!(
        tracker.feedback(0, &[F(7)]),
        None,
        "first retry after discovery"
    );
    assert!(
        tracker.feedback(0, &[F(7), E(2)]).is_some(),
        "rereading old evidence is not progress"
    );
    assert_eq!(
        tracker.feedback(0, &[F(7)]),
        None,
        "only one nudge for that failure"
    );
}

#[test]
fn a_mutation_in_a_mixed_batch_invalidates_the_old_baseline() {
    use BatchObservation::{Failure as F, PossibleFileChange as Edit};
    let mut tracker = TurnBatchTracker::default();
    for _ in 0..3 {
        assert_eq!(tracker.feedback(0, &[Edit, F(5)]), None);
        assert_eq!(tracker.feedback(0, &[F(5)]), None);
        assert!(tracker.feedback(0, &[F(5)]).is_some());
        assert_eq!(tracker.feedback(0, &[F(5)]), None);
    }
}

#[test]
fn a_change_between_batches_invalidates_a_matching_failure() {
    let mut tracker = TurnBatchTracker::default();
    let failed = &[BatchObservation::Failure(7)];
    assert_eq!(tracker.feedback(4, failed), None);
    assert_eq!(tracker.feedback(5, failed), None);
    assert!(tracker.feedback(5, failed).is_some());
}

#[test]
fn archive_and_duration_noise_do_not_change_the_failure_but_new_diagnostics_do() {
    let observe = |message: &str, archive: &str, seconds: f64| {
        let text = format!("{message} (full output: {archive})\n[exit 1, {seconds:.1}s]\r\n");
        BatchCompletion::new(&json!({"command":"run check"})).observation(
            "shell",
            ToolOutput {
                structured_result: Some(json!({
                    "exit_code": 1, "duration_s": seconds, "wall_time_seconds": seconds,
                    "output": text, "output_path": archive,
                })),
                content_for_llm: text,
                is_error: true,
                output_path: Some(archive.into()),
                ..ToolOutput::default()
            },
        )
    };
    let first = observe("failed at a:7", "outputs/1.txt", 0.1);
    assert_eq!(first, observe("failed at a:7", "outputs/2.txt", 12.3));
    assert_ne!(first, observe("failed at b:9", "outputs/3.txt", 0.1));
}

#[test]
fn readonly_stagnant_evidence_spinning_triggers_nudge_and_resets_on_new_evidence() {
    use BatchObservation::Evidence as E;
    let mut tracker = TurnBatchTracker::default();
    assert_eq!(tracker.feedback(0, &[E(10)]), None, "initial read is fresh");
    assert_eq!(
        tracker.feedback(0, &[E(10)]),
        None,
        "one repeat allowed before nudging"
    );
    let nudge = tracker
        .feedback(0, &[E(10)])
        .expect("second consecutive repeat of identical read-only evidence nudges");
    assert!(nudge.contains("read-only"), "{nudge}");
    assert_eq!(
        tracker.feedback(0, &[E(10)]),
        None,
        "nudge is emitted once per stagnant streak"
    );
    // Fresh evidence resets the stagnant counter cleanly.
    assert_eq!(tracker.feedback(0, &[E(11)]), None);
    assert_eq!(tracker.feedback(0, &[E(11)]), None);
    assert!(tracker.feedback(0, &[E(11)]).is_some());
}

#[test]
fn persistent_ignored_failure_escalates_to_circuit_breaker_warning() {
    use BatchObservation::Failure as F;
    let mut tracker = TurnBatchTracker::default();
    assert_eq!(tracker.feedback(0, &[F(42)]), None, "first failure");
    let first = tracker
        .feedback(0, &[F(42)])
        .expect("first repeat gets mild advisory");
    assert!(first.contains("same tool input"), "{first}");
    assert_eq!(tracker.feedback(0, &[F(42)]), None, "grace round 1");
    assert_eq!(tracker.feedback(0, &[F(42)]), None, "grace round 2");
    let hard = tracker
        .feedback(0, &[F(42)])
        .expect("third ignored repeat escalates to stronger stop-retrying warning");
    assert!(hard.contains("Stop retrying"), "{hard}");
    assert_eq!(
        tracker.feedback(0, &[F(42)]),
        None,
        "escalation emits once per streak"
    );
}

#[test]
fn alternating_batch_oscillation_cycle_is_detected() {
    use BatchObservation::Evidence as E;
    let mut tracker = TurnBatchTracker::default();
    // First see A and B as fresh evidence.
    assert_eq!(tracker.feedback(0, &[E(1)]), None);
    assert_eq!(tracker.feedback(0, &[E(2)]), None);
    // Now alternate back to A (stale round 1) and then B (A -> B -> A -> B).
    assert_eq!(tracker.feedback(0, &[E(1)]), None);
    let cycle = tracker
        .feedback(0, &[E(2)])
        .expect("alternating A -> B -> A -> B without new evidence must warn");
    assert!(cycle.contains("alternating tool cycle"), "{cycle}");
}

#[test]
fn concurrency_safe_unwraps_get_tool_spec_and_call_deferred_tool() {
    use crate::tool::{KernelTool, ToolError, ToolExposure, ToolUpdateSink};
    use async_trait::async_trait;

    struct DeferredProbe {
        name: &'static str,
        safe: bool,
    }

    #[async_trait]
    impl KernelTool for DeferredProbe {
        fn name(&self) -> &str {
            self.name
        }
        fn description(&self) -> String {
            self.name.into()
        }
        fn input_schema(&self) -> Value {
            json!({ "type": "object" })
        }
        fn exposure(&self) -> ToolExposure {
            ToolExposure::Deferred
        }
        fn concurrency_safe(&self, input: &Value) -> bool {
            self.safe && input.get("force_serial").and_then(Value::as_bool) != Some(true)
        }
        async fn execute(
            &self,
            _input: Value,
            _ctx: &ToolCtx,
            _on_update: ToolUpdateSink,
        ) -> Result<ToolOutput, ToolError> {
            Ok(ToolOutput::text("ok"))
        }
    }

    let registry = ToolRegistry::new();
    let scope = ScopeId::new();
    registry.register(
        scope,
        Arc::new(DeferredProbe {
            name: "memory_search",
            safe: true,
        }),
    );
    registry.register(
        scope,
        Arc::new(DeferredProbe {
            name: "memory_remember",
            safe: false,
        }),
    );

    let spec_call = ExtractedToolCall {
        call_id: "c1".into(),
        name: GET_TOOL_SPEC_NAME.into(),
        arguments: r#"{"names":["memory_search"]}"#.into(),
        invalid: None,
    };
    assert!(is_call_concurrency_safe(&registry, &spec_call));

    let deferred_read = ExtractedToolCall {
        call_id: "c2".into(),
        name: CALL_DEFERRED_TOOL_NAME.into(),
        arguments: r#"{"name":"memory_search","arguments":{"query":"rust"}}"#.into(),
        invalid: None,
    };
    assert!(is_call_concurrency_safe(&registry, &deferred_read));

    let deferred_read_forced_serial = ExtractedToolCall {
        call_id: "c3".into(),
        name: CALL_DEFERRED_TOOL_NAME.into(),
        arguments: r#"{"name":"memory_search","arguments":{"force_serial":true}}"#.into(),
        invalid: None,
    };
    assert!(!is_call_concurrency_safe(
        &registry,
        &deferred_read_forced_serial
    ));

    let deferred_write = ExtractedToolCall {
        call_id: "c4".into(),
        name: CALL_DEFERRED_TOOL_NAME.into(),
        arguments: r#"{"name":"memory_remember","arguments":{"text":"hi"}}"#.into(),
        invalid: None,
    };
    assert!(!is_call_concurrency_safe(&registry, &deferred_write));

    let invalid_call = ExtractedToolCall {
        call_id: "c5".into(),
        name: GET_TOOL_SPEC_NAME.into(),
        arguments: "{".into(),
        invalid: Some("truncated".into()),
    };
    assert!(!is_call_concurrency_safe(&registry, &invalid_call));
}

#[test]
fn guard_tool_output_truncates_oversized_payload_archives_to_disk_and_updates_event() {
    let dir = tempfile::tempdir().unwrap();
    let mut raw_lines = Vec::new();
    for i in 0..80 {
        raw_lines.push(format!("record-{i:03}: payload_block_{i:03}_end"));
    }
    let raw = raw_lines.join("\n");
    let mut output = ToolOutput::text(raw.clone());
    let mut completion = BatchCompletion::new(&json!({ "query": "all" }));
    completion.event = Some(KernelEvent::ToolCompleted {
        call_id: "c_big".into(),
        tool_name: "mcp_huge".into(),
        effective_tool_name: None,
        duration_ms: 12,
        result_text: raw.clone(),
        structured_result: None,
        output_path: None,
        blocked: false,
        is_error: false,
    });

    let stats = guard_tool_output_for_context(&mut output, &mut completion, 400, Some(dir.path()))
        .expect("oversized output must be guarded");
    assert_eq!(stats.0, raw.chars().count());
    assert!(stats.1 < stats.0);
    assert!(output.content_for_llm.starts_with("record-000:"));
    assert!(output.content_for_llm.ends_with("record-079: payload_block_079_end"));
    assert!(output.content_for_llm.contains("full output:"));

    let archive = output
        .output_path
        .as_ref()
        .expect("disk session must archive raw payload");
    assert_eq!(std::fs::read_to_string(archive).unwrap(), raw);

    let Some(KernelEvent::ToolCompleted {
        result_text,
        output_path,
        ..
    }) = completion.event
    else {
        panic!("expected ToolCompleted event");
    };
    assert_eq!(result_text, output.content_for_llm);
    assert_eq!(output_path.as_ref(), Some(archive));
}

#[test]
fn runtime_telemetry_computes_cache_hit_ratio_percentiles_and_serde_backward_compat() {
    // Deserializing legacy meta.json without new observability fields must succeed with defaults.
    let legacy_json = json!({
        "turn": 3,
        "input_tokens": 10_000,
        "cached_tokens": 7_500,
        "output_tokens": 500,
        "tool_calls": 4
    });
    let meta: SessionMeta = serde_json::from_value(legacy_json).unwrap();
    assert!((meta.cache_hit_ratio() - 0.75).abs() < 1e-6);
    assert_eq!(meta.tool_output_truncations, 0);
    assert_eq!(meta.loop_interventions, 0);
    assert_eq!(meta.epistemic_decay_folds, 0);
    assert_eq!(meta.tool_latency_ms_total, 0);
    assert_eq!(meta.tool_errors, 0);

    let mut telemetry = RuntimeTelemetry::default();
    for ms in [10u64, 20, 30, 40, 50, 60, 70, 80, 90, 200] {
        telemetry.record_tool("Read", ms, false);
    }
    telemetry.record_tool("WebFetch", 350, true);

    let mut full_meta = meta.clone();
    full_meta.tool_calls = 11;
    full_meta.tool_errors = 1;
    full_meta.tool_output_truncations = 2;
    full_meta.tool_output_chars_saved = 12_345;
    full_meta.epistemic_decay_folds = 3;
    full_meta.loop_interventions = 1;

    let snap = telemetry.snapshot(&full_meta);
    assert!((snap.cache_hit_ratio - 0.75).abs() < 1e-6);
    assert_eq!(snap.tool_calls, 11);
    assert_eq!(snap.tool_errors, 1);
    assert_eq!(snap.tool_output_truncations, 2);
    assert_eq!(snap.tool_output_chars_saved, 12_345);
    assert_eq!(snap.epistemic_decay_folds, 3);
    assert_eq!(snap.loop_interventions, 1);
    assert_eq!(snap.tool_latency_max_ms, 350);
    assert!(snap.tool_latency_p50_ms >= 50 && snap.tool_latency_p50_ms <= 70);
    assert!(snap.tool_latency_p95_ms >= 200);
    let read_stats = snap.per_tool.get("Read").expect("Read bucket");
    assert_eq!(read_stats.calls, 10);
    assert_eq!(read_stats.errors, 0);
    assert_eq!(read_stats.max_ms, 200);
    let wf_stats = snap.per_tool.get("WebFetch").expect("WebFetch bucket");
    assert_eq!(wf_stats.calls, 1);
    assert_eq!(wf_stats.errors, 1);
    assert_eq!(wf_stats.p50_ms, 350);
}

#[tokio::test]
async fn idempotent_readonly_tool_retries_transient_errors_and_never_retries_write_or_4xx() {
    use crate::tool::{noop_update_sink, KernelTool, ToolError, ToolUpdateSink};
    use async_trait::async_trait;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct FlakyReadTool {
        attempts: Arc<AtomicUsize>,
        fail_times: usize,
        err_msg: &'static str,
        retry_safe: bool,
    }

    #[async_trait]
    impl KernelTool for FlakyReadTool {
        fn name(&self) -> &str {
            "FlakyRead"
        }
        fn description(&self) -> String {
            "test tool".into()
        }
        fn input_schema(&self) -> Value {
            json!({"type": "object"})
        }
        fn concurrency_safe(&self, _input: &Value) -> bool {
            self.retry_safe
        }
        fn transient_retry_safe(&self, _input: &Value) -> bool {
            self.retry_safe
        }
        async fn execute(
            &self,
            _input: Value,
            _ctx: &ToolCtx,
            _on_update: ToolUpdateSink,
        ) -> Result<ToolOutput, ToolError> {
            let n = self.attempts.fetch_add(1, Ordering::SeqCst);
            if n < self.fail_times {
                Err(ToolError::Execution(self.err_msg.into()))
            } else {
                Ok(ToolOutput::text("recovered"))
            }
        }
    }

    let dir = tempfile::tempdir().unwrap();
    let make_ctx = |cancel: tokio_util::sync::CancellationToken| ToolCtx {
        session_id: "s1".into(),
        session_dir: dir.path().to_path_buf(),
        turn_id: "t1".into(),
        call_id: "c1".into(),
        config: Arc::new(KernelConfig::default()),
        ports: HostPorts::local_default(dir.path()),
        cancel,
    };

    // 1. Idempotent read tool recovers after 2 transient errors.
    let attempts = Arc::new(AtomicUsize::new(0));
    let tool = FlakyReadTool {
        attempts: Arc::clone(&attempts),
        fail_times: 2,
        err_msg: "HTTP 503 Service Unavailable: connection reset",
        retry_safe: true,
    };
    let out = execute_tool_with_bounded_retry(
        &tool,
        &json!({}),
        &make_ctx(tokio_util::sync::CancellationToken::new()),
        noop_update_sink(),
        true,
    )
    .await;
    assert!(!out.is_error);
    assert_eq!(out.content_for_llm, "recovered");
    assert_eq!(attempts.load(Ordering::SeqCst), 3);

    // 2. Non-transient 404 error fails immediately without retrying.
    let attempts_404 = Arc::new(AtomicUsize::new(0));
    let tool_404 = FlakyReadTool {
        attempts: Arc::clone(&attempts_404),
        fail_times: 5,
        err_msg: "HTTP 404 Not Found",
        retry_safe: true,
    };
    let out_404 = execute_tool_with_bounded_retry(
        &tool_404,
        &json!({}),
        &make_ctx(tokio_util::sync::CancellationToken::new()),
        noop_update_sink(),
        true,
    )
    .await;
    assert!(out_404.is_error);
    assert_eq!(attempts_404.load(Ordering::SeqCst), 1);

    // 3. Non-idempotent / write tool (allow_transient_retry = false) never retries even on 503.
    let attempts_write = Arc::new(AtomicUsize::new(0));
    let tool_write = FlakyReadTool {
        attempts: Arc::clone(&attempts_write),
        fail_times: 5,
        err_msg: "HTTP 503 Service Unavailable",
        retry_safe: false,
    };
    let out_write = execute_tool_with_bounded_retry(
        &tool_write,
        &json!({}),
        &make_ctx(tokio_util::sync::CancellationToken::new()),
        noop_update_sink(),
        false,
    )
    .await;
    assert!(out_write.is_error);
    assert_eq!(attempts_write.load(Ordering::SeqCst), 1);

    // 4. Cancelled token aborts immediately without running the tool.
    let cancel = tokio_util::sync::CancellationToken::new();
    cancel.cancel();
    let attempts_cancel = Arc::new(AtomicUsize::new(0));
    let tool_cancel = FlakyReadTool {
        attempts: Arc::clone(&attempts_cancel),
        fail_times: 2,
        err_msg: "timed out",
        retry_safe: true,
    };
    let out_cancel = execute_tool_with_bounded_retry(
        &tool_cancel,
        &json!({}),
        &make_ctx(cancel),
        noop_update_sink(),
        true,
    )
    .await;
    assert!(out_cancel.is_error);
    assert_eq!(attempts_cancel.load(Ordering::SeqCst), 0);
}

#[test]
fn soft_json_ok_false_and_elapsed_ms_jitter_normalize_to_identical_failure() {
    let make = |elapsed_ms: u64| {
        let body = format!(
            "{{\"ok\":false,\"error\":\"web.wait is not a helper\",\"code\":\"SCRIPT_ERROR\",\"elapsed_ms\":{elapsed_ms}}}"
        );
        BatchCompletion::new(&json!({"name": "mcp__flint-slipwing__workflow_run"})).observation(
            "CallDeferredTool",
            ToolOutput {
                content_for_llm: body,
                structured_result: Some(json!({"ok": false, "elapsed_ms": elapsed_ms})),
                is_error: false,
                ..ToolOutput::default()
            },
        )
    };
    let obs1 = make(3);
    let obs2 = make(19);
    assert!(
        matches!(obs1, BatchObservation::Failure(_)),
        "JSON ok:false 软错误必须识别为 Failure"
    );
    assert_eq!(obs1, obs2, "elapsed_ms 抖动不应破坏重复失败识别");
}

#[test]
fn consecutive_tool_failures_and_round_budget_survive_possible_file_changes() {
    use BatchObservation::PossibleFileChange as Edit;
    let mut tracker = TurnBatchTracker::default();
    let wf = "mcp__flint-slipwing__workflow_run".to_string();

    // 即使每轮都触发 PossibleFileChange（如 ExecCommand / 外部副作用），同工具连败仍应在 3 次和 6 次触发熔断。
    for round in 1..=6 {
        assert_eq!(tracker.feedback(0, &[Edit]), None);
        let nudge = tracker.observe_progress(&[(wf.clone(), true)]);
        match round {
            3 => {
                let msg = nudge.expect("第 3 次连败必须触发软熔断提醒");
                assert!(msg.contains(&wf), "{msg}");
            }
            6 => {
                let msg = nudge.expect("第 6 次连败必须触发强熔断升级");
                assert!(msg.contains("Stop retrying"), "{msg}");
            }
            _ => assert_eq!(nudge, None, "round {round}"),
        }
    }

    // 成功一次后清零该工具连败计数。
    assert_eq!(tracker.observe_progress(&[(wf.clone(), false)]), None);
    assert_eq!(tracker.observe_progress(&[(wf.clone(), true)]), None);

    // 推进至单轮工具预算阈值（25 / 45 轮）必须触发收敛护栏。
    let mut saw_soft_budget = false;
    let mut saw_hard_budget = false;
    for _ in 0..45 {
        if let Some(msg) = tracker.observe_progress(&[("ExecCommand".to_string(), false)]) {
            if msg.contains("25 tool rounds") {
                saw_soft_budget = true;
            } else if msg.contains("45 consecutive tool rounds") {
                saw_hard_budget = true;
            }
        }
    }
    assert!(saw_soft_budget, "第 25 轮必须触发软预算提醒");
    assert!(saw_hard_budget, "第 45 轮必须触发硬预算收敛提醒");
}
