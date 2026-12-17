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
