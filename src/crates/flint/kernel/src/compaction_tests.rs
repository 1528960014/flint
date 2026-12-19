use super::*;
use crate::ports::EventSinkPort;
use axum::{extract::State, routing::post, Json, Router};
use std::sync::Mutex;

#[derive(Default)]
struct Events(Mutex<Vec<KernelEvent>>);
impl EventSinkPort for Events {
    fn emit(&self, e: KernelEvent) {
        self.0.lock().unwrap().push(e);
    }
}

type Requests = Arc<Mutex<Vec<Value>>>;

fn chat_response(reply: &str, prompt_tokens: u64) -> Value {
    json!({ "id":"chat-1","choices":[{"index":0,"finish_reason":"stop","message":{"role":"assistant","content":reply}}],
        "usage":{"prompt_tokens":prompt_tokens,"completion_tokens":12} })
}

async fn session(reply: &str) -> (tempfile::TempDir, KernelSession, Arc<Events>, Requests) {
    let reply = reply.to_owned();
    responding_session(move |_| (Duration::ZERO, chat_response(&reply, 123))).await
}

async fn responding_session<F>(
    respond: F,
) -> (tempfile::TempDir, KernelSession, Arc<Events>, Requests)
where
    F: Fn(&Value) -> (Duration, Value) + Send + Sync + 'static,
{
    let requests = Requests::default();
    let app = Router::new().route("/", post(|State((log, f)): State<(Requests, Arc<F>)>, Json(body): Json<Value>| async move {
        let (delay, reply) = f(&body);
        log.lock().unwrap().push(body);
        if !delay.is_zero() { tokio::time::sleep(delay).await; }
        Json(reply)
    })).with_state((requests.clone(), Arc::new(respond)));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    let dir = tempfile::tempdir().unwrap();
    let events = Arc::new(Events::default());
    let mut ports = HostPorts::local_default(dir.path());
    ports.events = events.clone();
    let cfg = KernelConfig {
        request_url: Some(url),
        api_key: Some("test".into()),
        provider: ProviderKind::OpenAiChat,
        stream: false,
        workdir: dir.path().into(),
        ..Default::default()
    };
    let mut s =
        KernelSession::open(dir.path().join("session"), "standard", "", cfg, ports).unwrap();
    s.config.compaction.keep_recent_tokens = 1;
    (dir, s, events, requests)
}

fn append(s: &mut KernelSession, role: &str, text: &str) {
    s.tree
        .append_wire_item(
            Some("dialog".into()),
            ProviderKind::OpenAiChat,
            json!({"role":role, "content":text}),
            None,
        )
        .unwrap();
}
fn seed(s: &mut KernelSession) {
    append(s, "user", &format!("TASK-BEFORE-CUT {}", "a".repeat(4000)));
    append(s, "assistant", "verbatim retained reply");
}

#[tokio::test]
async fn split_and_repeated_manual_cuts_roundtrip_with_real_summary_request() {
    let (_dir, mut s, events, requests) = session("short checkpoint").await;
    seed(&mut s);
    s.meta.last_context_tokens = 9000;
    s.meta.compaction_usage = Some(make_usage_checkpoint(
        &s.config,
        "",
        &[],
        &s.tree.active_wire_items(s.config.provider),
        9000,
    ));
    assert!(
        s.compact_now(Some("maintenance-1".into()), "manual")
            .await
            .unwrap()
            .1
    );
    assert!(requests.lock().unwrap()[0]
        .to_string()
        .contains("TASK-BEFORE-CUT"));
    let active = s.tree.active_wire_items(s.config.provider);
    assert_eq!(active.len(), 2);
    assert_eq!(active[1]["content"], "verbatim retained reply");
    assert!(s.meta.compaction_usage.is_none());
    assert_eq!(s.meta.last_context_tokens, s.context_size(&active));
    assert!(s.meta.last_context_tokens < 9000);
    assert_eq!(s.meta.model_calls, 1);
    append(&mut s, "user", &format!("SECOND-TASK {}", "b".repeat(2000)));
    append(&mut s, "assistant", "last reply");
    assert!(
        s.compact_now(Some("maintenance-2".into()), "manual")
            .await
            .unwrap()
            .1
    );
    let req = &requests.lock().unwrap()[1];
    assert!(req.to_string().contains("short checkpoint"));
    assert!(req.to_string().contains("SECOND-TASK"));
    let disk = SessionTree::load(s.tree.path().unwrap())
        .unwrap()
        .active_wire_items(s.config.provider);
    assert_eq!(disk.len(), 2);
    assert_eq!(disk[1]["content"], "last reply");
    let ev = events.0.lock().unwrap();
    assert!(ev.iter().any(|e| matches!(e, KernelEvent::CompactionCompleted { count:2, receipt, .. } if receipt.turn_index == 1)));
    assert!(!ev
        .iter()
        .any(|e| matches!(e, KernelEvent::Stream(_) | KernelEvent::UsageUpdated { .. })));
}

#[tokio::test]
async fn empty_noop_cancel_and_write_failure_never_publish_success() {
    let (_dir, mut s, events, _) = session("   ").await;
    assert!(
        !s.compact_now(Some("empty".into()), "manual")
            .await
            .unwrap()
            .1
    );
    seed(&mut s);
    let leaf = s.tree.active_leaf_id().unwrap().to_owned();
    assert!(s.compact_now(None, "manual").await.is_err());
    let epoch = s.queue.cancel_epoch();
    s.queue.cancel();
    assert!(s
        .compact_with_epoch("cancel".into(), "manual", epoch)
        .await
        .is_err());
    assert_eq!(s.tree.active_leaf_id(), Some(leaf.as_str()));
    assert_eq!(
        events
            .0
            .lock()
            .unwrap()
            .iter()
            .filter(|e| matches!(e, KernelEvent::CompactionFailed { .. }))
            .count(),
        3
    );

    let (_dir, mut s, events, _) = session("valid summary").await;
    seed(&mut s);
    let active = s.tree.active_wire_items(s.config.provider);
    // Simulate a failed append without relying on filesystem permissions/root.
    let path = s.tree.path().unwrap().to_owned();
    std::fs::rename(&path, path.with_extension("backup")).unwrap();
    std::fs::create_dir(path).unwrap();
    assert!(s.compact_now(None, "manual").await.is_err());
    assert_eq!(active, s.tree.active_wire_items(s.config.provider));
    assert!(!events
        .0
        .lock()
        .unwrap()
        .iter()
        .any(|e| matches!(e, KernelEvent::CompactionCompleted { .. })));
}

#[test]
fn model_budget_fallback_and_calibrated_prefix_delta() {
    use crate::compaction::*;
    let mut cfg = KernelConfig::default();
    assert!(effective_threshold(&cfg, &resolve_settings(&cfg)).unwrap() > 1000);
    cfg.context_window = Some(8192);
    cfg.compaction.model_overrides.insert(
        format!("{}/{}", cfg.provider.as_str(), cfg.model),
        crate::config::CompactionBudgetOverride {
            threshold_tokens: Some(900),
            ..Default::default()
        },
    );
    assert_eq!(
        effective_threshold(&cfg, &resolve_settings(&cfg)),
        Some(900)
    );
    let mut items = vec![json!({"role":"user", "content":"one"})];
    let cp = make_usage_checkpoint(&cfg, "system", &[], &items, 6100);
    items.push(json!({"type":"function_call_output","output":"工具".repeat(500)}));
    assert!(estimate_context_tokens(&cfg, "system", &[], &items, Some(&cp)) >= 6850);
    items[0]["content"] = json!("edited");
    assert_eq!(
        estimate_context_tokens(&cfg, "system", &[], &items, Some(&cp)),
        estimate_context_tokens(&cfg, "system", &[], &items, None)
    );
    assert!(!is_context_overflow(&ModelError::new(
        429,
        "too many tokens per minute"
    )));
}

#[tokio::test]
async fn catalog_without_low_compacts_with_default_and_keeps_foreground_override() {
    let (_dir, mut s, _, requests) = session("short checkpoint").await;
    s.config.catalog_request = Some(crate::config::CatalogRequestPolicy::new(|body, id| {
        body["reasoning_effort"] = match id {
            None => json!("medium"),
            Some("deep") => json!("high"),
            Some(id) => return Err(format!("Unsupported reasoning preset: {id}")),
        };
        Ok(())
    }));
    s.config.reasoning_effort = Some("deep".into());
    seed(&mut s);
    assert!(s.compact_now(None, "manual").await.unwrap().1);
    assert!(matches!(
        s.submit_turn("continue", vec![]).await,
        KernelTurnOutcome::Completed(_)
    ));
    s.config.reasoning_effort = None;
    assert!(matches!(
        s.submit_turn("auto", vec![]).await,
        KernelTurnOutcome::Completed(_)
    ));
    let calls = requests.lock().unwrap();
    assert_eq!(
        calls
            .iter()
            .map(|body| &body["reasoning_effort"])
            .collect::<Vec<_>>(),
        [&json!("medium"), &json!("high"), &json!("medium")]
    );
}

#[tokio::test]
async fn automatic_triggers_before_foreground_and_manual_summary_chunks_fit() {
    let (_dir, mut s, events, requests) = session("short checkpoint").await;
    s.config.context_window = Some(2400);
    s.config.reasoning_effort = Some("max".into());
    s.config.compaction.enabled = true;
    s.config.compaction.threshold_tokens = Some(100);
    append(
        &mut s,
        "user",
        &("历史".repeat(3000) + " LAST-CRITICAL-CONSTRAINT"),
    );
    append(&mut s, "assistant", "old reply");
    let outcome = s.submit_turn("current user request", vec![]).await;
    assert!(
        matches!(outcome, KernelTurnOutcome::Completed(_)),
        "{outcome:?}"
    );
    let calls = requests.lock().unwrap();
    assert!(calls.len() > 2);
    assert!(calls[..calls.len() - 1]
        .iter()
        .all(|b| b["reasoning_effort"] == "low"));
    assert_eq!(calls.last().unwrap()["reasoning_effort"], "max");
    assert!(!calls
        .last()
        .unwrap()
        .to_string()
        .contains("LAST-CRITICAL-CONSTRAINT"));
    assert!(calls[..calls.len() - 1]
        .iter()
        .any(|b| b.to_string().contains("LAST-CRITICAL-CONSTRAINT")));
    assert!(calls
        .last()
        .unwrap()
        .to_string()
        .contains("current user request"));
    let ev = events.0.lock().unwrap();
    let compressed = ev
        .iter()
        .position(|e| matches!(e, KernelEvent::CompactionCompleted { .. }))
        .unwrap();
    assert!(
        compressed
            < ev.iter()
                .position(|e| matches!(e, KernelEvent::ModelRoundStarted { .. }))
                .unwrap()
    );
    assert_eq!(s.meta.last_context_tokens, 123);
}

#[tokio::test]
async fn preset_global_and_session_gates_compose_and_manual_still_works() {
    let (_dir, mut s, _, _) = session("short summary").await;
    let budget = json!({"enabled":false, "threshold_tokens":9000, "keep_recent_tokens":3000});
    s.apply_desktop_compaction(Some(&budget), Some(true))
        .unwrap();
    s.set_preset_auto_compaction(true);
    assert!(!s.config.compaction.enabled);
    assert_eq!(s.config.compaction.threshold_tokens, Some(9000));
    s.apply_desktop_compaction(None, Some(false)).unwrap();
    assert!(!s.config.compaction.enabled);
    s.set_preset_auto_compaction(false);
    s.apply_desktop_compaction(None, Some(true)).unwrap();
    assert!(!s.config.compaction.enabled);
    seed(&mut s);
    assert!(s.compact_now(None, "manual").await.unwrap().1);
    s.set_preset_auto_compaction(true);
    assert!(s.config.compaction.enabled);
}

#[test]
fn cut_anchor_is_a_verified_native_suffix_after_cross_provider_merge_and_branch_note() {
    let mut tree = SessionTree::in_memory("workspace", "standard");
    let src = ProviderKind::OpenAiResponses;
    let dst = ProviderKind::OpenAiChat;
    tree.append_wire_item(None, src, json!({"type":"reasoning","summary":[]}), None)
        .unwrap();
    tree.append_wire_item(None, src, json!({"role":"user","content":"history"}), None)
        .unwrap();
    tree.append_wire_item(
        None,
        src,
        json!({"role":"assistant","content":"doing it"}),
        None,
    )
    .unwrap();
    tree.append_wire_item(
        None,
        src,
        json!({"type":"function_call","name":"read","call_id":"a","arguments":"{}"}),
        None,
    )
    .unwrap();
    tree.append_wire_item(
        None,
        src,
        json!({"type":"function_call_output","call_id":"a","output":"okay"}),
        None,
    )
    .unwrap();
    let kept = tree
        .append(
            None,
            SessionEntryKind::BranchSummary {
                from_leaf_id: "other".into(),
                summary: "retain note".into(),
            },
        )
        .unwrap();
    tree.append_wire_item(
        None,
        dst,
        json!({"role":"user","content":"new question"}),
        None,
    )
    .unwrap();
    let projected = tree.active_wire_items(dst);
    let tail = &projected[projected.len() - 2..];
    assert_eq!(tree.retained_tail_anchor(dst, tail), Some(kept.clone()));
    tree.append(
        None,
        SessionEntryKind::Compaction {
            summary: "prior".into(),
            kept_from_entry_id: Some(kept),
            tokens_before: 99,
            archive_ref: None,
            receipt: None,
        },
    )
    .unwrap();
    assert_eq!(&tree.active_wire_items(dst)[1..], tail);
}

#[test]
fn provider_image_estimates_and_downgraded_checkpoint_use_same_wire_prefix() {
    let cfg = KernelConfig {
        provider: ProviderKind::GeminiNative,
        ..Default::default()
    };
    let img = json!({"inlineData":{"mimeType":"image/png","data":"x".repeat(20000)}});
    let mut raw = vec![
        json!({"role":"user","parts":[img.clone()]}),
        json!({"role":"model","parts":[{"text":"seen"}]}),
    ];
    let mut actual = raw.clone();
    crate::image_budget::downgrade_historical_images(&mut actual, cfg.provider);
    let cp = make_usage_checkpoint(&cfg, "prompt", &[], &actual, 1000);
    raw.push(json!({"role":"user","parts":[img]}));
    let cost = estimate_context_tokens(&cfg, "prompt", &[], &raw, Some(&cp)) - 1000;
    assert!(
        cost >= crate::image_budget::estimate_image_part_tokens(&raw[2]["parts"][0], cfg.provider)
    );
    assert!(cost < 5000);
}

#[tokio::test]
async fn overflow_after_tool_batch_can_fold_the_complete_oversized_tail() {
    let (_dir, mut s, _, requests) = session("resume the work; the operation failed").await;
    append(&mut s, "user", "investigate");
    for wire in [
        json!({"role":"assistant","tool_calls":[{"id":"call","type":"function","function":{"name":"probe","arguments":"{}"}}]}),
        json!({"role":"tool","tool_call_id":"call","content":"o".repeat(5000)+"CRITICAL-AT-END"}),
    ] {
        s.tree
            .append_wire_item(Some("dialog".into()), s.config.provider, wire, None)
            .unwrap();
    }
    let items = s.tree.active_wire_items(s.config.provider);
    let size = s.context_size(&items);
    assert!(s
        .run_compaction("dialog", "overflow", &items, size, s.queue.current_token())
        .await
        .unwrap());
    assert!(requests.lock().unwrap()[0]
        .to_string()
        .contains("CRITICAL-AT-END"));
    assert_eq!(s.tree.active_wire_items(s.config.provider).len(), 1);
}

#[test]
fn gemini_parallel_same_name_results_never_orphan_a_pending_call() {
    use crate::compaction::prepare_for_request;
    let mut items = vec![
        json!({"role":"user","parts":[{"text":"task"}]}),
        json!({"role":"model","parts":[{"text":"checking"},{"functionCall":{"name":"read"}},{"functionCall":{"name":"read"}}]}),
        json!({"role":"user","parts":[{"functionResponse":{"name":"read"}}]}),
    ];
    assert!(prepare_for_request(&items, 1, ProviderKind::GeminiNative, true).is_none());
    items.push(json!({"role":"user","parts":[{"functionResponse":{"name":"read"}}]}));
    assert_eq!(
        prepare_for_request(&items, 1, ProviderKind::GeminiNative, true)
            .unwrap()
            .cut,
        4
    );
}

#[tokio::test]
async fn torn_log_and_stale_meta_cannot_discard_the_next_commit_on_reopen() {
    use std::io::Write;
    let (_dir, mut s, _, _) = session("checkpoint").await;
    seed(&mut s);
    let dir = s.session_dir.clone();
    let cfg = s.config.clone();
    drop(s);
    std::fs::OpenOptions::new()
        .append(true)
        .open(dir.join("session.jsonl"))
        .unwrap()
        .write_all(br#"{"id":"torn"#)
        .unwrap();
    let open = || {
        KernelSession::open(
            &dir,
            "standard",
            "",
            cfg.clone(),
            HostPorts::local_default(&dir),
        )
        .unwrap()
    };
    let mut s = open();
    assert!(
        s.compact_now(Some("request".into()), "manual")
            .await
            .unwrap()
            .1
    );
    let expected_turn = s.meta.turn;
    let expected_tokens = s.meta.last_context_tokens;
    std::fs::write(
        dir.join(".state/meta.json"),
        br#"{"turn":0,"last_context_tokens":99999}"#,
    )
    .unwrap();
    let reopened = open();
    assert_eq!(reopened.meta.turn, expected_turn);
    assert_eq!(reopened.meta.last_context_tokens, expected_tokens);
    assert!(reopened.tree.active_wire_items(cfg.provider)[0]
        .to_string()
        .contains("checkpoint"));
}

#[test]
fn summary_backoff_expires_and_is_bounded() {
    let now = Instant::now();
    let mut backoff = CompactionBackoff::default();
    for delay in [5, 10, 20, 40, 80, 160, 300, 300] {
        backoff.failed(now);
        assert!(!backoff.ready(now + Duration::from_secs(delay - 1)));
        assert!(backoff.ready(now + Duration::from_secs(delay)));
    }
}

#[tokio::test]
async fn threshold_cut_cannot_resume_parked_tool_thread_on_wire_or_after_reload() {
    fn budget(request: &Value) -> u64 {
        let messages = request["messages"].as_array().unwrap();
        if messages.iter().any(|m| m.get("tool_call_id").is_some()) {
            282_017
        } else {
            (request.to_string().len() as u64).div_ceil(4)
        }
    }
    let (_dir, mut s, events, requests) =
        responding_session(|body| (Duration::ZERO, chat_response("checkpoint", budget(body))))
            .await;
    s.config.compaction.enabled = true;
    s.config.compaction.threshold_tokens = Some(1000);
    append(&mut s, "user", &("ARCHIVED-PREFIX ".repeat(3000)));
    // Approximate a gateway that resumes a parked thread by trailing tool_call_id,
    // even if a later user/steering note was appended. Replaying *either* id would
    // make a physically small request continue in the old 278K context.
    let calls = ["parked-1", "parked-2"].map(|id| {
        json!({
            "id":id, "type":"function", "function":{"name":"Read","arguments":"{}"}
        })
    });
    s.tree
        .append_wire_item(
            None,
            s.config.provider,
            json!({"role":"assistant","tool_calls":calls}),
            None,
        )
        .unwrap();
    for id in ["parked-1", "parked-2"] {
        s.tree
            .append_wire_item(
                None,
                s.config.provider,
                json!({"role":"tool","tool_call_id":id,"content":"TOOL-RESULT-TO-SUMMARIZE"}),
                None,
            )
            .unwrap();
    }
    let cfg = s.config.clone();
    let path = s.session_dir.clone();
    assert!(matches!(
        s.submit_turn("retain steering", vec![]).await,
        KernelTurnOutcome::Completed(_)
    ));
    let log = requests.lock().unwrap().clone();
    assert_eq!(log.len(), 2);
    assert!(log[0].to_string().contains("TOOL-RESULT-TO-SUMMARIZE"));
    assert_eq!(s.meta.last_context_tokens, budget(&log[1]));
    assert!(s.meta.last_context_tokens < 1000);
    assert!(!log[1].to_string().contains("ARCHIVED-PREFIX"));
    assert!(log[1].to_string().contains("retain steering"));
    assert!(events
        .0
        .lock()
        .unwrap()
        .iter()
        .any(|e| matches!(e, KernelEvent::CompactionCompleted { .. })));
    drop(s);
    let mut reopened =
        KernelSession::open(&path, "standard", "", cfg, HostPorts::local_default(&path)).unwrap();
    assert!(matches!(
        reopened.submit_turn("next", vec![]).await,
        KernelTurnOutcome::Completed(_)
    ));
    let log = requests.lock().unwrap();
    assert_eq!(log.len(), 3, "unexpected second maintenance request");
    assert_eq!(reopened.meta.last_context_tokens, budget(&log[2]));
    assert!(reopened.meta.last_context_tokens < 1000);
    assert!(log[2].to_string().contains("retain steering"));
}

#[tokio::test]
async fn several_healthy_summary_chunks_can_outlive_one_stream_idle_window() {
    let (_dir, mut s, _, requests) = responding_session(|_| {
        (
            Duration::from_millis(180),
            chat_response("short summary", 40),
        )
    })
    .await;
    s.config.stream_idle_timeout_ms = 1000;
    s.config.context_window = Some(2400);
    append(&mut s, "user", &"long history ".repeat(4_000));
    append(&mut s, "assistant", "keep");
    let start = Instant::now();
    assert!(s.compact_now(None, "manual").await.unwrap().1);
    assert!(requests.lock().unwrap().len() > 5);
    assert!(start.elapsed() > Duration::from_secs(1));
}

#[tokio::test]
async fn transient_summary_failure_retries_in_same_turn_after_cooldown() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    struct Feedback;
    #[async_trait::async_trait]
    impl crate::KernelExtension for Feedback {
        fn id(&self) -> &str {
            "test.feedback"
        }
        async fn after_turn(&self, _: &str, _: &str, round: u64) -> AfterTurnDecision {
            if round < 3 {
                AfterTurnDecision::ContinueWithFeedback("continue".into())
            } else {
                AfterTurnDecision::Settle
            }
        }
    }
    let summaries = AtomicUsize::new(0);
    let foreground = AtomicUsize::new(0);
    let (_dir, mut s, events, _) = responding_session(move |body| {
        if body["messages"][0]["content"] == SUMMARY_SYSTEM {
            let reply = if summaries.fetch_add(1, Ordering::Relaxed) == 0 {
                ""
            } else {
                "checkpoint"
            };
            (Duration::ZERO, chat_response(reply, 40))
        } else {
            let round = foreground.fetch_add(1, Ordering::Relaxed);
            let delay = if round == 1 {
                Duration::from_millis(5200)
            } else {
                Duration::ZERO
            };
            (
                delay,
                chat_response("response", if round < 2 { 5000 } else { 80 }),
            )
        }
    })
    .await;
    s.config.compaction.enabled = true;
    s.config.compaction.threshold_tokens = Some(800);
    s.extensions
        .mount(
            ScopeId::new(),
            Arc::new(Feedback),
            &s.tools,
            &s.session_id,
            &s.session_dir,
            &s.config,
            &s.ports,
        )
        .await
        .unwrap();
    seed(&mut s);
    assert!(matches!(
        s.submit_turn("continue", vec![]).await,
        KernelTurnOutcome::Completed(_)
    ));
    let ev = events.0.lock().unwrap();
    assert_eq!(
        ev.iter()
            .filter(|e| matches!(e, KernelEvent::CompactionFailed { .. }))
            .count(),
        1
    );
    assert_eq!(
        ev.iter()
            .filter(|e| matches!(e, KernelEvent::CompactionCompleted { .. }))
            .count(),
        1
    );
    let second = ev
        .iter()
        .position(|e| matches!(e, KernelEvent::ModelRoundStarted { round_index: 2, .. }))
        .unwrap();
    let success = ev
        .iter()
        .position(|e| matches!(e, KernelEvent::CompactionCompleted { .. }))
        .unwrap();
    assert!(success > second, "no retry before cooldown");
}

#[test]
fn calibrated_token_estimator_weights_cjk_code_and_whitespace_accurately() {
    use crate::compaction::{estimate_text_tokens, estimate_tokens};
    // 1. Plain ASCII prose (~4 bytes/token).
    let prose = "The quick brown fox jumps over the lazy dog ".repeat(10); // 440 bytes
    let prose_toks = estimate_text_tokens(&prose);
    assert!((105..=120).contains(&prose_toks), "prose_toks={prose_toks}");

    // 2. CJK text: 330 CJK chars (11 chars * 30 = 990 UTF-8 bytes) => ~495 tokens (~1.5 tokens/char),
    // strictly higher than naive bytes/4 (=248).
    let cjk = "系统上下文预算校准测试".repeat(30); // 330 chars, 990 bytes
    let cjk_toks = estimate_text_tokens(&cjk);
    assert_eq!(cjk_toks, 495, "cjk_toks={cjk_toks}");
    assert!(cjk_toks > (cjk.len() as u64).div_ceil(4));

    // 3. Punctuation/operator-dense code tokenizes denser than same-length alphanumeric prose.
    let code = "fn(a,b)=>{x[i]+=y.z(k:v);}!?;:".repeat(10); // 300 bytes
    let alpha = "abcdefghijabcdefghijabcdefghij".repeat(10); // 300 bytes
    assert!(estimate_text_tokens(&code) > estimate_text_tokens(&alpha));

    // 4. Long repeated horizontal whitespace runs compress dramatically vs raw bytes/4.
    let padded = format!("{}end", " ".repeat(400));
    let padded_toks = estimate_text_tokens(&padded);
    assert!(padded_toks < 40, "repeated whitespace should compress: {padded_toks}");

    // 5. Structured Value estimation respects CJK calibration inside message strings.
    let val = json!({"role": "user", "content": cjk});
    assert!(estimate_tokens(&val) >= 450);
}

#[test]
fn fold_aged_tool_outputs_folds_old_oversized_results_and_preserves_recent_across_providers() {
    use crate::compaction::{fold_aged_tool_outputs, EpistemicDecayPolicy};
    let huge: String = (0..120)
        .map(|i| format!("line-{i:03}: detailed build log output entry payload"))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(huge.chars().count() > 4_000);

    let policy = EpistemicDecayPolicy {
        protect_recent_items: 2,
        min_fold_chars: 1_000,
        folded_max_chars: 300,
    };

    // OpenAI Chat
    let mut chat_items = vec![
        json!({"role": "user", "content": "start"}),
        json!({"role": "tool", "tool_call_id": "old_1", "content": huge}),
        json!({"role": "assistant", "content": "working"}),
        json!({"role": "tool", "tool_call_id": "recent_1", "content": huge}),
    ];
    let stats = fold_aged_tool_outputs(&mut chat_items, ProviderKind::OpenAiChat, policy);
    assert_eq!(stats.folded_outputs, 1);
    assert!(stats.chars_reclaimed > 3_000);
    let old_out = chat_items[1]["content"].as_str().unwrap();
    assert!(old_out.starts_with("[epistemic-decay:"));
    assert!(old_out.contains("line-000:"));
    assert!(old_out.contains("line-119:"));
    // Trailing protected items stay verbatim.
    assert_eq!(chat_items[3]["content"].as_str().unwrap(), huge);
    // Idempotent if called again.
    let stats2 = fold_aged_tool_outputs(&mut chat_items, ProviderKind::OpenAiChat, policy);
    assert_eq!(stats2.folded_outputs, 0);

    // Anthropic
    let mut anth_items = vec![
        json!({"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t1", "content": huge}]}),
        json!({"role": "assistant", "content": [{"type": "text", "text": "ok"}]}),
        json!({"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t2", "content": huge}]}),
    ];
    let anth_stats = fold_aged_tool_outputs(&mut anth_items, ProviderKind::Anthropic, policy);
    assert_eq!(anth_stats.folded_outputs, 1);
    assert!(anth_items[0]["content"][0]["content"]
        .as_str()
        .unwrap()
        .starts_with("[epistemic-decay:"));
    assert_eq!(anth_items[2]["content"][0]["content"].as_str().unwrap(), huge);

    // OpenAI Responses
    let mut resp_items = vec![
        json!({"type": "function_call_output", "call_id": "c1", "output": huge}),
        json!({"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "ok"}]}),
        json!({"type": "function_call_output", "call_id": "c2", "output": huge}),
    ];
    let resp_stats = fold_aged_tool_outputs(&mut resp_items, ProviderKind::OpenAiResponses, policy);
    assert_eq!(resp_stats.folded_outputs, 1);
    assert!(resp_items[0]["output"]
        .as_str()
        .unwrap()
        .starts_with("[epistemic-decay:"));
    assert_eq!(resp_items[2]["output"].as_str().unwrap(), huge);

    // Gemini Native
    let mut gem_items = vec![
        json!({"role": "user", "parts": [{"functionResponse": {"name": "Read", "response": {"output": huge}}}]}),
        json!({"role": "model", "parts": [{"text": "ok"}]}),
        json!({"role": "user", "parts": [{"functionResponse": {"name": "Read", "response": {"output": huge}}}]}),
    ];
    let gem_stats = fold_aged_tool_outputs(&mut gem_items, ProviderKind::GeminiNative, policy);
    assert_eq!(gem_stats.folded_outputs, 1);
    assert!(gem_items[0]["parts"][0]["functionResponse"]["response"]["output"]
        .as_str()
        .unwrap()
        .starts_with("[epistemic-decay:"));
    assert_eq!(
        gem_items[2]["parts"][0]["functionResponse"]["response"]["output"]
            .as_str()
            .unwrap(),
        huge
    );
}

#[test]
fn sticky_epistemic_decay_cutoff_preserves_usage_checkpoint_and_prevents_flip_flop() {
    use crate::compaction::{
        estimate_context_tokens, fold_aged_tool_outputs_up_to, make_usage_checkpoint,
        EpistemicDecayPolicy,
    };
    let mut cfg = crate::FreehandConfig::default();
    cfg.provider = ProviderKind::OpenAiChat;
    cfg.model = "Qwen3.8-Flash-Next-Uncensored".into();
    let policy = EpistemicDecayPolicy {
        protect_recent_items: 2,
        min_fold_chars: 1_000,
        folded_max_chars: 300,
    };
    let huge: String = (0..120)
        .map(|i| format!("line-{i:03}: 中文日志输出内容用于验证粘性折叠前缀稳定性"))
        .collect::<Vec<_>>()
        .join("\n");

    // 第 N 轮：触发粘性折叠，锁定 cutoff = 2，并用折叠后的 wire_items 生成 usage checkpoint。
    let raw_round_n = vec![
        json!({"role": "user", "content": "开始任务"}),
        json!({"role": "tool", "tool_call_id": "t1", "content": huge}),
        json!({"role": "assistant", "content": "继续"}),
        json!({"role": "tool", "tool_call_id": "t2", "content": "ok"}),
    ];
    let mut wire_n = raw_round_n.clone();
    let cutoff = wire_n.len() - policy.protect_recent_items;
    let first_decay = fold_aged_tool_outputs_up_to(&mut wire_n, cfg.provider, policy, cutoff);
    assert_eq!(first_decay.folded_outputs, 1);
    let measured_tokens = 140_000u64;
    let cp = make_usage_checkpoint(&cfg, "sys", &[], &wire_n, measured_tokens);

    // 第 N+1 轮：新增一条 assistant + tool 消息，先按粘性 cutoff 重放折叠再估算上下文。
    let mut wire_n1 = raw_round_n;
    wire_n1.push(json!({"role": "assistant", "content": "下一步"}));
    wire_n1.push(json!({"role": "tool", "tool_call_id": "t3", "content": huge}));
    let replay = fold_aged_tool_outputs_up_to(&mut wire_n1, cfg.provider, policy, cutoff);
    assert_eq!(replay.folded_outputs, 1);

    // 前缀必须与上一轮 checkpoint 100% 字节一致，从而命中精确 token 而非回退到粗略估算。
    assert_eq!(&wire_n1[..wire_n.len()], &wire_n[..]);
    let est = estimate_context_tokens(&cfg, "sys", &[], &wire_n1, Some(&cp));
    assert!(
        est > measured_tokens,
        "粘性折叠后前缀应命中 checkpoint 精确基准 ({measured_tokens}) 并叠加增量，实际={est}"
    );
    // 后续新增的旧工具输出在 cutoff 未推进前保持原样，不破坏后缀缓存。
    assert_eq!(wire_n1[5]["content"].as_str().unwrap(), huge);
}

#[path = "compaction_manifest_tests.rs"]
mod manifest;
