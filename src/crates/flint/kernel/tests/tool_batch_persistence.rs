//! Exercise the real turn loop, registry, JSONL append and atomic checkpoint writer.
//! Obstruct paths at deterministic model/tool boundaries (no sleeps or chmod).
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use axum::{routing::post, Json, Router};
use flint_kernel::{
    EventSinkPort, HostPorts, KernelConfig, KernelEvent, KernelSession, KernelTool,
    KernelTurnOutcome, ProviderKind, ScopeId, SessionTree, ToolCtx, ToolError, ToolOutput,
    ToolUpdateSink,
};
use serde_json::{json, Value};

const CHECKPOINT: &str = ".state/tool-batch.json";
const IDS: [&str; 3] = ["call_a", "call_b", "call_c"];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Fault {
    None,
    ModelIntent,
    InitialCheckpoint,
    ExistingCheckpoint,
    Result,
    CheckpointUpdate,
    CancelledResult,
    CheckpointRemoval,
}

// Keep the last real file available for cold reads while making the next
// append/rename/unlink fail on both Windows and Unix, even as a privileged user.
fn obstruct(path: &Path) {
    fs::rename(path, path.with_extension("saved")).unwrap();
    fs::create_dir(path).unwrap();
}

struct Events {
    dir: PathBuf,
    fault: Fault,
    log: Mutex<Vec<KernelEvent>>,
}

impl EventSinkPort for Events {
    fn emit(&self, event: KernelEvent) {
        match (&event, self.fault) {
            (KernelEvent::ModelRoundStarted { round_index: 1, .. }, Fault::ModelIntent) => {
                obstruct(&self.dir.join("session.jsonl"));
            }
            (
                KernelEvent::ToolCompleted { call_id, .. },
                Fault::Result | Fault::CancelledResult,
            ) if call_id == IDS[0] => {
                obstruct(&self.dir.join("session.jsonl"));
            }
            (KernelEvent::ToolCompleted { call_id, .. }, Fault::CheckpointRemoval)
                if call_id == IDS[2] =>
            {
                obstruct(&self.dir.join(CHECKPOINT));
            }
            _ => {}
        }
        self.log.lock().unwrap().push(event);
    }
}

struct Probe {
    fault: Fault,
    ran: Mutex<Vec<String>>,
}

#[async_trait]
impl KernelTool for Probe {
    fn name(&self) -> &str {
        "probe"
    }

    fn description(&self) -> String {
        "Record execution".into()
    }

    fn input_schema(&self) -> Value {
        json!({"type":"object", "properties":{"parallel":{"type":"boolean"}}})
    }

    fn concurrency_safe(&self, input: &Value) -> bool {
        input["parallel"] == true
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _updates: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        self.ran.lock().unwrap().push(ctx.call_id.clone());
        if input["parallel"] != true {
            // The serial tool has an actual workspace side effect, not just a mock return.
            fs::write(ctx.config.workdir.join("probe-wrote"), &ctx.call_id).unwrap();
        }
        if ctx.call_id == IDS[1] && self.fault == Fault::CheckpointUpdate {
            obstruct(&ctx.session_dir.join(CHECKPOINT));
        }
        if ctx.call_id == IDS[0] && self.fault == Fault::CancelledResult {
            ctx.cancel.cancel();
        }
        Ok(ToolOutput::text(format!("ran {}", ctx.call_id)))
    }
}

struct Run {
    _temp: tempfile::TempDir,
    dir: PathBuf,
    outcome: KernelTurnOutcome,
    requests: usize,
    ran: Vec<String>,
    events: Vec<KernelEvent>,
}

impl Run {
    fn wire(&self) -> Vec<Value> {
        let path = self.dir.join("session.jsonl");
        let path = if path.is_dir() {
            path.with_extension("saved")
        } else {
            path
        };
        SessionTree::load(path)
            .unwrap()
            .active_wire_items(ProviderKind::OpenAiChat)
    }

    fn assert_checkpoint(&self, completed: &[&str]) {
        let path = self.dir.join(CHECKPOINT);
        let path = if path.is_dir() {
            path.with_extension("saved")
        } else {
            path
        };
        let cp: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        assert_eq!(cp["turn_id"], "test-turn");
        assert_eq!(cp["calls"], json!(IDS));
        assert_eq!(cp["completed"], json!(completed));
    }

    fn assert_results(&self, ids: &[&str]) {
        let items = self.wire();
        let results: Vec<_> = items
            .iter()
            .filter(|item| item["role"] == "tool")
            .map(|item| item["tool_call_id"].as_str().unwrap())
            .collect();
        assert_eq!(results, ids);
    }

    fn assert_failed(&self, reason: &str, ran: &[&str], acknowledged: &[&str]) {
        let KernelTurnOutcome::Error(message) = &self.outcome else {
            panic!("expected persistence error, got {:?}", self.outcome);
        };
        assert!(message.contains(reason), "{message}");
        assert_eq!(
            self.requests, 1,
            "no model continuation after a persistence failure"
        );
        assert_eq!(self.ran, ran);
        let mut starts = Vec::new();
        let mut successes = Vec::new();
        let mut terminals = Vec::new();
        for event in &self.events {
            match event {
                KernelEvent::ToolStarted { call_id, .. } => starts.push(call_id.as_str()),
                KernelEvent::ToolCompleted {
                    call_id,
                    is_error: false,
                    ..
                } => successes.push(call_id.as_str()),
                KernelEvent::TurnCompleted {
                    status, summary, ..
                } => terminals.push((status.as_str(), summary.as_str())),
                _ => {}
            }
        }
        starts.sort_unstable();
        assert_eq!(starts, ran);
        assert_eq!(successes, acknowledged);
        assert_eq!(terminals, [("error", message.as_str())]);
    }
}

async fn run(fault: Fault, parallel: bool) -> Run {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path().join("session");
    let requests = Arc::new(AtomicUsize::new(0));
    let count = requests.clone();
    let app =
        Router::new().route(
            "/v1/chat/completions",
            post(move || {
                let n = count.fetch_add(1, Ordering::SeqCst);
                async move {
                    let (message, finish) =
                        if n == 0 {
                            // Two calls may share a parallel wave. The third is always a serial barrier.
                            let calls: Vec<_> = IDS.iter().map(|id| json!({
                    "id": id, "type": "function",
                    "function": {"name": "probe", "arguments":
                        json!({"parallel": parallel && *id != IDS[2]}).to_string()}
                })).collect();
                            (
                                json!({"role":"assistant", "content":"", "tool_calls":calls}),
                                "tool_calls",
                            )
                        } else {
                            (json!({"role":"assistant", "content":"done"}), "stop")
                        };
                    Json(json!({
                        "id":"response", "model":"test-model",
                        "choices":[{"index":0, "message":message, "finish_reason":finish}],
                        "usage":{"prompt_tokens":10, "completion_tokens":3}
                    }))
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let mut cfg = KernelConfig::default();
    cfg.provider = ProviderKind::OpenAiChat;
    cfg.model = "test-model".into();
    cfg.api_base = format!("http://{addr}/v1");
    cfg.workdir = temp.path().to_owned();
    cfg.stream = false;
    cfg.compaction.enabled = false;
    cfg.max_turns = Some(2);
    let mut ports = HostPorts::local_default(temp.path());
    let events = Arc::new(Events {
        dir: dir.clone(),
        fault,
        log: Mutex::default(),
    });
    ports.events = events.clone();
    let mut session = KernelSession::open(&dir, "test", "Test", cfg, ports).unwrap();
    let probe = Arc::new(Probe {
        fault,
        ran: Mutex::default(),
    });
    session.tools().register(ScopeId::new(), probe.clone());

    if fault == Fault::InitialCheckpoint {
        fs::write(dir.join(".state"), b"not a directory").unwrap();
    } else if fault == Fault::ExistingCheckpoint {
        fs::create_dir_all(dir.join(".state")).unwrap();
        fs::write(dir.join(CHECKPOINT), b"previous recovery evidence").unwrap();
    }

    let outcome = session
        .submit_turn_with_id(Some("test-turn".into()), "run probe", vec![])
        .await;
    assert_eq!(session.meta().status, outcome.status_str());
    server.abort();
    let mut ran = probe.ran.lock().unwrap().clone();
    ran.sort_unstable();
    let events = events.log.lock().unwrap().clone();
    Run {
        _temp: temp,
        dir,
        outcome,
        requests: requests.load(Ordering::SeqCst),
        ran,
        events,
    }
}

#[tokio::test]
async fn model_intent_append_failure_never_starts_a_tool() {
    let run = run(Fault::ModelIntent, false).await;
    run.assert_failed("model response", &[], &[]);
    let items = run.wire();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["role"], "user");
    assert!(!run.dir.join(CHECKPOINT).exists());
    assert!(!run._temp.path().join("probe-wrote").exists());
}

#[tokio::test]
async fn checkpoint_is_required_before_any_tool_starts() {
    for fault in [Fault::InitialCheckpoint, Fault::ExistingCheckpoint] {
        let run = run(fault, true).await;
        run.assert_failed("tool batch checkpoint", &[], &[]);
        let items = run.wire();
        assert_eq!(items[1]["tool_calls"].as_array().unwrap().len(), IDS.len());
        run.assert_results(&[]);
        assert!(!run._temp.path().join("probe-wrote").exists());
        if fault == Fault::ExistingCheckpoint {
            assert_eq!(
                fs::read(run.dir.join(CHECKPOINT)).unwrap(),
                b"previous recovery evidence"
            );
        }
    }
}

#[tokio::test]
async fn failed_result_append_preserves_only_committed_prefix_in_both_execution_modes() {
    for parallel in [false, true] {
        let run = run(Fault::Result, parallel).await;
        run.assert_failed("tool result for call_b", &IDS[..2], &IDS[..1]);
        run.assert_checkpoint(&IDS[..1]);
        run.assert_results(&IDS[..1]);
    }
}

#[tokio::test]
async fn failed_checkpoint_update_does_not_acknowledge_or_rerun_a_landed_result() {
    let run = run(Fault::CheckpointUpdate, false).await;
    run.assert_failed("write tool batch checkpoint", &IDS[..2], &IDS[..1]);
    run.assert_checkpoint(&IDS[..1]);
    run.assert_results(&IDS[..2]);
}

#[tokio::test]
async fn cancelled_call_pairing_must_also_land_before_checkpoint_removal() {
    let run = run(Fault::CancelledResult, false).await;
    run.assert_failed("tool result for call_b", &IDS[..1], &IDS[..1]);
    run.assert_checkpoint(&IDS[..1]);
    run.assert_results(&IDS[..1]);
}

#[tokio::test]
async fn failure_to_clear_a_fully_recorded_checkpoint_stops_the_turn() {
    let run = run(Fault::CheckpointRemoval, true).await;
    run.assert_failed("clear tool batch checkpoint", &IDS, &IDS);
    run.assert_checkpoint(&IDS);
    run.assert_results(&IDS);
}

#[tokio::test]
async fn healthy_batch_continues_only_after_publishing_all_results() {
    let run = run(Fault::None, true).await;
    assert_eq!(run.outcome, KernelTurnOutcome::Completed("done".into()));
    assert_eq!(run.requests, 2);
    assert_eq!(run.ran, IDS);
    run.assert_results(&IDS);
    assert_eq!(
        fs::read_to_string(run._temp.path().join("probe-wrote")).unwrap(),
        IDS[2]
    );
    assert!(!run.dir.join(CHECKPOINT).exists());
}
