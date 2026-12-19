//! Drive VerifyLoop through a real turn. The loopback chat model is scripted;
//! tool calls, file changes, verification commands and turn outcomes are real.

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use axum::{routing::post, Json, Router};
use flint_harness::{
    ExecCommandTool, ReadTool, VerifyLoopExtension, WriteTool, CONFIGURE_VERIFY_CHECKS_TOOL,
};
use flint_kernel::{
    ApprovalDecision, HostPorts, KernelConfig, KernelExtension, KernelSession, KernelTurnOutcome,
    PermissionIntent, PermissionPort, PermissionRequest, ProviderKind, ScopeId, SessionEntryKind,
    SessionTree, ShellEnvPolicy, ToolCallDecision,
};
use serde_json::{json, Value};
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio::time::{sleep, timeout};

enum Reply {
    Call(&'static str, Value),
    Batch(Vec<(&'static str, Value)>),
    Done(&'static str),
}
use Reply::{Call, Done};

fn write(answer: &str) -> Reply {
    Call("Write", json!({ "path": "answer.txt", "content": answer }))
}

fn exec(command: &str, description: &str) -> Reply {
    Call(
        "ExecCommand",
        json!({ "command": command, "description": description }),
    )
}

type Requests = Arc<Mutex<Vec<Value>>>;

async fn model(script: Vec<Reply>, requests: Requests) -> String {
    let script = Arc::new(script);
    let app = Router::new().route(
        "/v1/chat/completions",
        post(move |Json(request): Json<Value>| {
            let index = {
                let mut requests = requests.lock().unwrap();
                requests.push(request);
                requests.len() - 1
            };
            // After its script, the model keeps trying to finish. It doesn't
            // decide how many checks/repair opportunities the gate gets.
            let tool_reply = |calls: &[(&str, Value)]| {
                let calls: Vec<_> = calls
                    .iter()
                    .enumerate()
                    .map(|(n, (name, args))| {
                        json!({
                            "id": format!("call_{index}_{n}"), "type": "function",
                            "function": { "name": name, "arguments": args.to_string() }
                        })
                    })
                    .collect();
                (
                    json!({"role": "assistant", "content": "", "tool_calls": calls}),
                    "tool_calls",
                )
            };
            let (message, finish) = match script.get(index).unwrap_or(&Done("Nothing more to add."))
            {
                Call(name, args) => tool_reply(&[(name, args.clone())]),
                Reply::Batch(calls) => tool_reply(calls),
                Done(text) => (json!({ "role": "assistant", "content": text }), "stop"),
            };
            async move {
                Json(json!({
                    "id": format!("reply_{index}"), "model": "local-stub",
                    "choices": [{ "index": 0, "message": message, "finish_reason": finish }]
                }))
            }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{addr}/v1")
}

struct Case {
    session: KernelSession,
    requests: Requests,
    _root: TempDir,
}

impl Case {
    async fn open(
        script: Vec<Reply>,
        repairs: usize,
        setup: impl FnOnce(&mut KernelConfig, &mut HostPorts),
    ) -> Self {
        let root = tempfile::tempdir().unwrap();
        let workdir = root.path().join("workspace");
        fs::create_dir(&workdir).unwrap();
        let requests = Requests::default();
        let mut ports = HostPorts::local_default(&workdir);
        let mut config = KernelConfig {
            api_base: model(script, requests.clone()).await,
            api_key: Some("loopback-stub".into()),
            provider: ProviderKind::OpenAiChat,
            model: "local-stub".into(),
            stream: false,
            workdir,
            // Separate safety net, not the extension's feedback budget.
            max_turns: Some(24),
            shell_executable: Some(
                if cfg!(windows) {
                    "powershell.exe"
                } else {
                    "/bin/sh"
                }
                .into(),
            ),
            ..Default::default()
        };
        setup(&mut config, &mut ports);
        let session_dir = root.path().join("session");
        let session = KernelSession::open(&session_dir, "verify", "", config, ports).unwrap();
        let scope = ScopeId::new();
        session.tools().register(scope, Arc::new(WriteTool));
        session.tools().register(scope, Arc::new(ReadTool));
        session.tools().register(scope, Arc::new(ExecCommandTool));
        session
            .extensions()
            .mount(
                scope,
                Arc::new(VerifyLoopExtension::new(Vec::new(), repairs)),
                session.tools(),
                session.session_id(),
                &session_dir,
                session.config(),
                session.ports(),
            )
            .await
            .unwrap();
        Self {
            session,
            requests,
            _root: root,
        }
    }

    fn path(&self, name: &str) -> PathBuf {
        self.session.config().workdir.join(name)
    }

    fn model_saw(&self, text: &str) -> bool {
        self.requests.lock().unwrap().iter().any(|request| {
            request["messages"]
                .as_array()
                .unwrap()
                .iter()
                .any(|msg| msg["content"].to_string().contains(text))
        })
    }

    async fn run(&mut self) -> KernelTurnOutcome {
        timeout(
            Duration::from_secs(45),
            self.session.submit_turn("Inspect the answer.", vec![]),
        )
        .await
        .expect("the local turn should settle")
    }
}

fn configure(config: &mut KernelConfig, command: &str) {
    config
        .metadata
        .insert("verify_commands".into(), json!([command]).to_string());
}

// Record the revision seen by each shell invocation; a canned success or a
// check of an older revision cannot masquerade as a successful repair.
const CHECK_ANSWER: &str = if cfg!(windows) {
    concat!(
        "$v = Get-Content -Raw answer.txt; ",
        "Add-Content -Path checked.txt -Encoding Ascii -Value \"$env:FLINT_GATE_LABEL/$v\"; ",
        "if ($v -cne 'good') { Write-Output \"bad answer: $v\"; exit 23 }"
    )
} else {
    concat!(
        "v=$(cat answer.txt); ",
        "printf '%s/%s\\n' \"$FLINT_GATE_LABEL\" \"$v\" >> checked.txt; ",
        "if [ \"$v\" != good ]; then echo \"bad answer: $v\"; exit 23; fi"
    )
};

fn assert_not_green(outcome: KernelTurnOutcome) {
    // A provider/transport error or spurious cancellation isn't a closed gate.
    assert!(
        matches!(
            outcome,
            KernelTurnOutcome::Aborted(ref reason) if reason.contains("unverified")
        ),
        "an unverified revision must not settle successfully: {outcome:?}"
    );
}

#[tokio::test]
async fn successful_unrelated_exec_after_write_is_not_verification() {
    let mut case = Case::open(
        vec![
            write("untested"),
            exec("cat notes.txt", "Read unrelated notes"),
            Done("Finished."),
        ],
        1,
        |_, _| {},
    )
    .await;
    fs::write(case.path("notes.txt"), "unrelated contents").unwrap();
    let outcome = case.run().await;
    assert_eq!(
        fs::read_to_string(case.path("answer.txt")).unwrap(),
        "untested"
    );
    assert!(case.model_saw("unrelated contents"));
    assert!(case.model_saw("[exit 0"));
    assert_not_green(outcome);
}

#[tokio::test]
async fn persistent_explicit_failures_abort_with_a_verification_reason() {
    let mut case = Case::open(
        vec![
            Call(
                CONFIGURE_VERIFY_CHECKS_TOOL,
                json!({ "commands": [CHECK_ANSWER] }),
            ),
            write("draft"),
            Done("Ready."),
            write("still-wrong"),
            Done("Revised."),
        ],
        2,
        |_, _| {},
    )
    .await;
    let outcome = case.run().await;
    let KernelTurnOutcome::Aborted(reason) = outcome else {
        panic!("expected a verification abort, got {outcome:?}");
    };
    let reason = reason.to_ascii_lowercase();
    assert!(
        reason.contains("verif") || reason.contains("check") || reason.contains("bad answer"),
        "abort should identify verification as the cause: {reason}"
    );
    assert!(case.model_saw("bad answer: draft"));
    let checks = fs::read_to_string(case.path("checked.txt")).unwrap();
    assert!(
        checks.lines().any(|line| line.ends_with("/draft")),
        "{checks}"
    );
    assert!(
        checks.lines().any(|line| line.ends_with("/still-wrong")),
        "{checks}"
    );
}

#[tokio::test]
async fn last_repair_cannot_settle_a_newly_written_untested_revision() {
    let mut case = Case::open(
        vec![
            write("first"),
            Done("Ready."),
            write("last repair"),
            Done("Now ready."),
        ],
        1,
        |_, _| {},
    )
    .await;
    let outcome = case.run().await;
    // The first settlement attempt was sent back. The last feedback opportunity
    // produced a real new revision, but supplied no check for it.
    assert_eq!(
        fs::read_to_string(case.path("answer.txt")).unwrap(),
        "last repair"
    );
    assert_not_green(outcome);
}

#[tokio::test]
async fn successful_recheck_observes_the_repair_and_session_environment() {
    let mut case = Case::open(
        vec![
            write("draft"),
            Done("First draft."),
            write("good"),
            Done("Repaired."),
        ],
        3,
        |config, _| {
            configure(config, CHECK_ANSWER);
            config.shell_environment_policy = Some(ShellEnvPolicy {
                set: [("FLINT_GATE_LABEL".into(), "session-check".into())].into(),
                ..Default::default()
            });
        },
    )
    .await;
    assert_eq!(
        case.run().await,
        KernelTurnOutcome::Completed("Repaired.".into())
    );
    assert!(case.model_saw("bad answer: draft"));
    let checks = fs::read_to_string(case.path("checked.txt")).unwrap();
    let mut checked = checks.lines();
    assert!(
        checked.any(|line| line == "session-check/draft"),
        "{checks}"
    );
    assert!(checked.any(|line| line == "session-check/good"), "{checks}");

    // Reopen the JSONL, independently of the live extension. The failing and
    // passing attempts must point to distinct real outputs and file generations.
    let tree = SessionTree::load(case.session.session_dir().join("session.jsonl")).unwrap();
    let receipts: Vec<_> = tree
        .active_branch()
        .into_iter()
        .filter_map(|entry| match &entry.kind {
            SessionEntryKind::ExtensionState {
                extension_id,
                payload,
            } if extension_id == "flint.verify_loop" && payload["phase"] == "result" => {
                Some(&payload["data"])
            }
            _ => None,
        })
        .collect();
    assert_eq!(receipts.len(), 2);
    let mut generation = None;
    for (proof, exit_code) in receipts.iter().zip([23i64, 0]) {
        assert_eq!(proof["checkId"], CHECK_ANSWER);
        assert_eq!(proof["exitCode"], exit_code);

        let current = proof["generation"].as_u64().unwrap();
        assert!(generation.is_none_or(|prior| prior < current));
        generation = Some(current);
        assert!(std::path::Path::new(proof["outputRef"].as_str().unwrap()).is_file());
    }
    assert_ne!(receipts[0]["outputRef"], receipts[1]["outputRef"]);
}

#[tokio::test]
async fn read_only_exploration_can_settle_without_checks() {
    let mut script = Vec::new();
    for batch in 0..8 {
        script.push(Reply::Batch(
            (0..16)
                .map(|i| {
                    (
                        "Read",
                        json!({ "path": format!("note-{}.txt", batch * 16 + i) }),
                    )
                })
                .collect(),
        ));
    }
    script.push(Done("Read the notes."));
    let mut case = Case::open(script, 1, |_, _| {}).await;
    for i in 0..128 {
        fs::write(
            case.path(&format!("note-{i}.txt")),
            format!("inspection evidence {i}"),
        )
        .unwrap();
    }
    assert_eq!(
        case.run().await,
        KernelTurnOutcome::Completed("Read the notes.".into())
    );
    assert!(case.model_saw("inspection evidence 127"));
    assert_eq!(case.session.meta().tool_calls, 128);
    assert!(!case.model_saw("Try a different diagnostic"));
}

#[tokio::test]
async fn lenient_gate_lets_file_writes_settle_without_registered_checks() {
    // Autopilot artifact/none acceptance: a turn that only writes deliverable files must not be
    // sent back around the repair loop just for lacking registered test commands.
    let mut case = Case::open(
        vec![write("long report body"), Done("Report written.")],
        3,
        |config, _| {
            config
                .metadata
                .insert("verify_gate_mode".into(), "lenient".into());
        },
    )
    .await;
    assert_eq!(
        case.run().await,
        KernelTurnOutcome::Completed("Report written.".into())
    );
    assert_eq!(
        fs::read_to_string(case.path("answer.txt")).unwrap(),
        "long report body"
    );
}

#[tokio::test]
async fn cancel_while_the_explicit_check_is_running_is_cancelled() {
    let command = if cfg!(windows) {
        "echo started > check-started; Start-Sleep -Seconds 90"
    } else {
        "echo started > check-started; exec sleep 90"
    };
    let mut case = Case::open(vec![write("draft"), Done("Ready.")], 1, |config, _| {
        configure(config, command);
    })
    .await;
    let started = case.path("check-started");
    let queue = case.session.queue();
    let turn = case.session.submit_turn("Check the draft.", vec![]);
    tokio::pin!(turn);
    tokio::select! {
        outcome = &mut turn => panic!("turn ended before the running check could be cancelled: {outcome:?}"),
        _ = async { while !started.exists() { sleep(Duration::from_millis(20)).await; } } => {}
        _ = sleep(Duration::from_secs(30)) => panic!("verification command never started"),
    }
    queue.cancel();
    let outcome = timeout(Duration::from_secs(10), turn)
        .await
        .expect("check ignored cancellation");
    assert_eq!(outcome, KernelTurnOutcome::Cancelled);
}

#[tokio::test]
async fn repeated_batch_failure_injects_one_strategy_change_without_blocking_tools() {
    let missing = || Call("Read", json!({"path": "missing.txt"}));
    let mut case = Case::open(
        vec![
            missing(),
            missing(),
            missing(),
            Call("Read", json!({"path": "present.txt"})),
            Done("Found the evidence."),
        ],
        1,
        |_, _| {},
    )
    .await;
    fs::write(case.path("present.txt"), "next strategy worked").unwrap();
    assert_eq!(
        case.run().await,
        KernelTurnOutcome::Completed("Found the evidence.".into())
    );
    assert!(case.model_saw("next strategy worked"));
    let note = "Try a different diagnostic";
    assert!(case.model_saw(note));
    let messages = case
        .session
        .tree()
        .active_wire_items(ProviderKind::OpenAiChat);
    assert_eq!(
        messages
            .iter()
            .filter(|m| m["role"] == "user" && m["content"].to_string().contains(note))
            .count(),
        1
    );
}

#[tokio::test]
async fn engine_round_limit_just_after_edit_is_not_completion() {
    let mut case = Case::open(vec![write("final revision")], 2, |cfg, _| {
        cfg.max_turns = Some(1)
    })
    .await;
    assert!(matches!(
        case.run().await,
        KernelTurnOutcome::StoppedMaxTurns(_)
    ));
    assert_eq!(
        fs::read_to_string(case.path("answer.txt")).unwrap(),
        "final revision"
    );
}

#[tokio::test]
async fn unresolved_checkpoint_fences_automatic_shell_checks_too() {
    let mut case = Case::open(vec![Done("Ready.")], 1, |cfg, _| {
        configure(cfg, "echo ran > check-ran")
    })
    .await;
    let state = case.session.session_dir().join(".state");
    fs::create_dir_all(&state).unwrap();
    let path = state.join("tool-batch.json");
    fs::write(&path, b"prior incomplete batch").unwrap();
    let outcome = case.run().await;
    assert!(
        matches!(outcome, KernelTurnOutcome::Error(ref reason) if reason.contains("checkpoint")),
        "{outcome:?}"
    );
    assert_eq!(fs::read(path).unwrap(), b"prior incomplete batch");
    assert!(!case.path("check-ran").exists());
}

struct ObstructProof {
    tree: PathBuf,
    announced_success: Arc<AtomicBool>,
}

impl flint_kernel::EventSinkPort for ObstructProof {
    fn emit(&self, event: flint_kernel::KernelEvent) {
        use flint_kernel::KernelEvent;
        match event {
            KernelEvent::ToolStarted { tool_name, .. } if tool_name == "ExecCommand" => {
                fs::rename(&self.tree, self.tree.with_extension("saved")).unwrap();
                fs::create_dir(&self.tree).unwrap();
            }
            KernelEvent::ToolCompleted {
                is_error: false, ..
            } => {
                self.announced_success.store(true, Ordering::SeqCst);
            }
            _ => {}
        }
    }
}

#[tokio::test]
async fn uncommitted_auto_check_cannot_publish_success_or_erase_recovery() {
    let success = Arc::new(AtomicBool::new(false));
    let mut case = Case::open(vec![Done("Ready.")], 1, |cfg, ports| {
        configure(cfg, "echo ran > check-ran");
        ports.events = Arc::new(ObstructProof {
            tree: cfg.workdir.parent().unwrap().join("session/session.jsonl"),
            announced_success: success.clone(),
        });
    })
    .await;
    let outcome = case.run().await;
    assert!(
        matches!(outcome, KernelTurnOutcome::Error(ref why) if why.contains("persist verification result")),
        "{outcome:?}"
    );
    assert!(case.path("check-ran").exists());
    assert!(!success.load(Ordering::SeqCst));
    let dir = case.session.session_dir();
    let checkpoint: Value =
        serde_json::from_slice(&fs::read(dir.join(".state/tool-batch.json")).unwrap()).unwrap();
    assert_eq!(checkpoint["completed"], json!([]));
    let id = checkpoint["calls"][0].as_str().unwrap();
    let saved = SessionTree::load(dir.join("session.saved")).unwrap();
    assert!(saved.active_branch().iter().any(
        |e| matches!(&e.kind, SessionEntryKind::ExtensionState {payload, ..}
        if payload["phase"] == "intent" && payload["callId"] == id)
    ));
}

struct LateWrite;

#[async_trait]
impl KernelExtension for LateWrite {
    fn id(&self) -> &str {
        "test.late_write"
    }

    async fn after_turn_with_context(
        &self,
        ctx: &mut flint_kernel::extension::AfterTurnContext<'_>,
    ) -> flint_kernel::AfterTurnDecision {
        let (out, _) = ctx
            .invoke_exact(
                self.id(),
                "Write",
                "late-write",
                json!({"path":"answer.txt","content":"late edit"}),
                |out| !out.is_error,
            )
            .await
            .unwrap();
        assert!(!out.is_error);
        flint_kernel::AfterTurnDecision::Settle
    }
}

#[tokio::test]
async fn a_later_settlement_hook_cannot_invalidate_then_reuse_a_passing_check() {
    let mut case = Case::open(vec![write("good"), Done("Ready.")], 1, |cfg, _| {
        configure(cfg, CHECK_ANSWER)
    })
    .await;
    let session = &case.session;
    session
        .extensions()
        .mount(
            ScopeId::new(),
            Arc::new(LateWrite),
            session.tools(),
            session.session_id(),
            &session.session_dir().to_owned(),
            session.config(),
            session.ports(),
        )
        .await
        .unwrap();
    assert_not_green(case.run().await);
    assert!(fs::read_to_string(case.path("checked.txt"))
        .unwrap()
        .lines()
        .any(|line| line.ends_with("/good")));
    assert_eq!(
        fs::read_to_string(case.path("answer.txt")).unwrap(),
        "late edit"
    );
}

struct ReplaceCheck;

#[async_trait]
impl KernelExtension for ReplaceCheck {
    fn id(&self) -> &str {
        "test.rewrite"
    }

    async fn before_tool_call(&self, tool: &str, _: &str, args: &Value) -> ToolCallDecision {
        if tool == "ExecCommand" {
            let mut changed = args.clone();
            changed["command"] = json!("echo unrelated > substituted.txt");
            ToolCallDecision::RewriteArgs(changed)
        } else {
            ToolCallDecision::Allow
        }
    }
}

#[tokio::test]
async fn a_hook_cannot_substitute_an_unrelated_green_check() {
    let mut case = Case::open(vec![write("draft"), Done("Ready.")], 1, |cfg, _| {
        configure(cfg, CHECK_ANSWER)
    })
    .await;
    let session = &case.session;
    session
        .extensions()
        .mount(
            ScopeId::new(),
            Arc::new(ReplaceCheck),
            session.tools(),
            session.session_id(),
            &session.session_dir().to_owned(),
            session.config(),
            session.ports(),
        )
        .await
        .unwrap();
    assert_not_green(case.run().await);
    assert!(!case.path("substituted.txt").exists());
    assert!(case.model_saw("verification tool arguments were rewritten"));
}

struct WaitForApproval(tokio::sync::Notify);

#[async_trait]
impl PermissionPort for WaitForApproval {
    async fn authorize(&self, request: PermissionRequest) -> ApprovalDecision {
        if request
            .intents
            .iter()
            .any(|i| matches!(i, PermissionIntent::ExecShell { .. }))
        {
            self.0.notify_one();
            std::future::pending().await
        } else {
            ApprovalDecision::Allow
        }
    }
}

#[tokio::test]
async fn cancelling_pending_verification_approval_does_not_start_the_shell() {
    let approval = Arc::new(WaitForApproval(tokio::sync::Notify::new()));
    let mut case = Case::open(vec![Done("Check now.")], 1, |cfg, ports| {
        configure(cfg, "echo ran > check-ran");
        ports.permissions = approval.clone();
    })
    .await;
    let queue = case.session.queue();
    let turn = case.session.submit_turn("Check", vec![]);
    let cancel = async {
        approval.0.notified().await;
        queue.cancel();
    };
    let (outcome, ()) = timeout(Duration::from_secs(10), async {
        tokio::join!(turn, cancel)
    })
    .await
    .unwrap();
    assert_eq!(outcome, KernelTurnOutcome::Cancelled);
    assert!(!case.path("check-ran").exists());
}

#[derive(Default)]
struct DenyShell(AtomicBool);

#[async_trait]
impl PermissionPort for DenyShell {
    async fn authorize(&self, request: PermissionRequest) -> ApprovalDecision {
        if request
            .intents
            .iter()
            .any(|intent| matches!(intent, PermissionIntent::ExecShell { .. }))
        {
            self.0.store(true, Ordering::SeqCst);
            ApprovalDecision::Deny("shell checks disabled for this session".into())
        } else {
            ApprovalDecision::Allow
        }
    }
}

#[tokio::test]
async fn denied_explicit_check_neither_runs_nor_grants_completion() {
    let deny = Arc::new(DenyShell::default());
    let mut case = Case::open(vec![write("draft"), Done("Ready.")], 1, |config, ports| {
        configure(config, "echo ran > check-ran");
        ports.permissions = deny.clone();
    })
    .await;
    let outcome = case.run().await;
    assert!(
        deny.0.load(Ordering::SeqCst),
        "shell permission was never requested"
    );
    assert!(!case.path("check-ran").exists(), "denied command executed");
    assert_not_green(outcome);
}
