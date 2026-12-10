//! Public tool contracts, exercised through the kernel dispatcher in disposable workspaces.

use std::{fs, sync::Arc, time::Duration};

use async_trait::async_trait;
use flint_harness::{EditTool, ExecCommandTool, ReadTool, RunCodeTool};
use flint_kernel::{
    invoke_registered_tool, ApprovalDecision, ExtensionRuntime, HostPorts, KernelConfig,
    KernelTool, PermissionPort, PermissionRequest, ScopeId, ToolOutput, ToolRegistry,
};
use serde_json::{json, Value};
use tempfile::TempDir;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

struct Workspace {
    dir: TempDir,
    config: KernelConfig,
    ports: HostPorts,
}

impl Workspace {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        Self {
            config: KernelConfig {
                workdir: dir.path().into(),
                ..Default::default()
            },
            ports: HostPorts::local_default(dir.path()),
            dir,
        }
    }

    async fn call(&self, tool: impl KernelTool + 'static, input: Value) -> ToolOutput {
        let name = tool.name().to_owned();
        let tools = ToolRegistry::new();
        tools.try_register(ScopeId::new(), Arc::new(tool)).unwrap();
        invoke_registered_tool(
            &name,
            &name,
            "call",
            input,
            &tools,
            &ExtensionRuntime::new(),
            &self.ports,
            &Arc::new(self.config.clone()),
            "session",
            &self.dir.path().join("session"),
            "turn",
            CancellationToken::new(),
        )
        .await
    }

    async fn exec(&mut self, command: &str) -> ToolOutput {
        self.config.shell_executable = Some(
            if cfg!(windows) {
                "powershell.exe"
            } else {
                "/bin/sh"
            }
            .into(),
        );
        let out = self
            .call(
                ExecCommandTool,
                json!({
                    "command": command, "description": "Probe child environment and output"
                }),
            )
            .await;
        assert!(!out.is_error, "{}", out.content_for_llm);
        let data = out.structured_result.as_ref().expect("ExecCommand result");
        assert_eq!(data["exit_code"], 0);
        assert_eq!(data["output"].as_str(), Some(out.content_for_llm.as_str()));
        out
    }
}

#[tokio::test]
async fn edit_lf_patch_preserves_unmatched_bytes_and_crlf_replacements() {
    let ws = Workspace::new();
    let path = ws.dir.path().join("mixed.txt");
    let before = b"keep\none\r\ntwo\r\nmiddle\r\none\r\ntwo";
    fs::write(&path, before).unwrap();
    let mut args = json!({"path":"mixed.txt", "old_string":"one\ntwo", "new_string":"red\nblue"});
    let ambiguous = ws.call(EditTool, args.clone()).await;
    assert!(
        ambiguous.is_error && ambiguous.content_for_llm.contains("matched 2 locations"),
        "{}",
        ambiguous.content_for_llm
    );
    assert_eq!(fs::read(&path).unwrap(), before.as_slice());

    args["replace_all"] = json!(true);
    let out = ws.call(EditTool, args).await;
    assert!(!out.is_error, "{}", out.content_for_llm);
    assert_eq!(
        fs::read(path).unwrap(),
        b"keep\nred\r\nblue\r\nmiddle\r\nred\r\nblue".as_slice()
    );
    let data = out.structured_result.unwrap();
    assert_eq!(data["replacements"], 2);
    let diff = data["diff"].as_str().unwrap();
    assert!(
        diff.lines().any(|l| l == "-one") && diff.lines().any(|l| l == "+red"),
        "{diff}"
    );
}

#[tokio::test]
async fn edit_prefers_exact_lf_match_over_crlf_fallback() {
    let ws = Workspace::new();
    let path = ws.dir.path().join("mixed.txt");
    fs::write(&path, b"x\r\ny\r\nx\ny\n").unwrap();
    let out = ws
        .call(
            EditTool,
            json!({"path":"mixed.txt", "old_string":"x\ny", "new_string":"a\nb"}),
        )
        .await;
    assert!(!out.is_error, "{}", out.content_for_llm);
    assert_eq!(out.structured_result.unwrap()["replacements"], 1);
    assert_eq!(fs::read(path).unwrap(), b"x\r\ny\r\na\nb\n".as_slice());
}

#[tokio::test]
async fn exec_command_roundtrips_child_output() {
    let mut ws = Workspace::new();
    // Only the child emits the markers. A shell command echoed back to the model
    // cannot satisfy these assertions. Neither a Python runtime nor a locale is needed.
    #[cfg(windows)]
    let command = concat!(
        "[Console]::WriteLine(\"env=$env:PYTHONUTF8|$env:PYTHONIOENCODING\"); ",
        "[Console]::OpenStandardOutput().Write([byte[]](0xe4,0xb8,0xad,0xe6,0x96,0x87,10),0,7); ",
        "[Console]::OpenStandardError().Write([byte[]](0xb4,0xed,0xce,0xf3,10),0,5)"
    );
    #[cfg(not(windows))]
    let command = r"printf '\344\270\255\346\226\207\n'; printf '\351\224\231\350\257\257\n' >&2";

    let out = ws.exec(command).await;
    let text = &out.content_for_llm;
    assert!(text.lines().any(|l| l == "中文"), "stdout: {text}");
    assert!(text.lines().any(|l| l == "错误"), "stderr: {text}");
    #[cfg(windows)]
    {
        let utf8 = std::env::var("PYTHONUTF8").unwrap_or_else(|_| "1".into());
        let encoding = std::env::var("PYTHONIOENCODING").unwrap_or_else(|_| "utf-8".into());
        let env_line = format!("env={utf8}|{encoding}");
        assert!(text.lines().any(|l| l == env_line), "child env: {text}");
        let raw = fs::read(out.output_path.expect("raw output archive")).unwrap();
        assert!(
            raw.ends_with(b"\xe4\xb8\xad\xe6\x96\x87\n\xb4\xed\xce\xf3\n"),
            "the display decoder must not transcode the archive"
        );
    }
}

#[cfg(windows)]
#[tokio::test]
async fn windows_exec_defaults_are_exercised_even_on_preconfigured_hosts() {
    // Give an isolated copy of the probe a genuinely clean parent environment.
    // Never mutate libtest's shared environment; go through ExecCommand's policy.
    let mut ws = Workspace::new();
    let exe = std::env::current_exe().unwrap();
    ws.config.shell_environment_policy = Some(flint_kernel::ShellEnvPolicy {
        exclude: vec!["PYTHONUTF8".into(), "PYTHONIOENCODING".into()],
        set: [("MOAT_TEST_EXE".into(), exe.to_str().unwrap().into())].into(),
        ..Default::default()
    });
    let out = ws.exec(concat!(
        "if ((Test-Path Env:PYTHONUTF8) -or (Test-Path Env:PYTHONIOENCODING)) { exit 12 }; ",
        "& $env:MOAT_TEST_EXE --exact exec_command_roundtrips_child_output --color never; exit $LASTEXITCODE"
    )).await;
    assert!(
        out.content_for_llm.contains("test result: ok. 1 passed;"),
        "the isolated probe must actually run: {}",
        out.content_for_llm
    );
}

#[tokio::test]
async fn read_reports_actual_image_metadata_and_a_viewing_action() {
    // Complete two-pixel GIF, intentionally mislabeled: trust the header over the suffix.
    let gif =
        b"GIF89a\x02\0\x01\0\x80\0\0\0\0\0\xff\xff\xff,\0\0\0\0\x02\0\x01\0\0\x02\x02\x44\x0a\0;";
    let ws = Workspace::new();
    fs::write(ws.dir.path().join("preview.PNG"), gif).unwrap();
    let out = ws
        .call(ReadTool, json!({"path":"preview.PNG", "start_line":99}))
        .await;
    assert!(!out.is_error, "{}", out.content_for_llm);
    assert!(out.images.is_empty());
    for hint in ["preview.PNG", "2x1", "no pixels", "view_image"] {
        assert!(
            out.content_for_llm.contains(hint),
            "{}",
            out.content_for_llm
        );
    }
    let data = out.structured_result.unwrap();
    assert_eq!(data["kind"], "image");
    assert_eq!(data["format"], "gif");
    assert_eq!(data["format_source"], "header");
    assert_eq!(data["size_bytes"], gif.len());
    assert_eq!(data["width"], 2);
    assert_eq!(data["height"], 1);
    assert_eq!(data["suggested_tool"], "view_image");
}

#[tokio::test]
async fn read_does_not_invent_metadata_for_a_missing_image() {
    let ws = Workspace::new();
    let out = ws.call(ReadTool, json!({"path":"absent.jpg"})).await;
    assert!(
        out.is_error
            && out.content_for_llm.contains("absent.jpg")
            && out.content_for_llm.contains("does not exist"),
        "{}",
        out.content_for_llm
    );
    assert!(out.images.is_empty() && out.structured_result.is_none());
}

// Hold a nested Edit at the real permission boundary. No CPU loop, shell sleep,
// OS privilege, or multi-minute wait is necessary to exercise RunCode's deadline.
struct PendingApproval {
    entered: Notify,
    release: CancellationToken,
}

#[async_trait]
impl PermissionPort for PendingApproval {
    async fn authorize(&self, request: PermissionRequest) -> ApprovalDecision {
        assert_eq!(request.tool_name, "Edit");
        self.entered.notify_one();
        self.release.cancelled().await;
        ApprovalDecision::Deny("fixture closed".into())
    }
}

async fn check_run_code_deadline(timeout_ms: Option<u64>, expected_ms: u64) {
    let mut ws = Workspace::new();
    let gate = Arc::new(PendingApproval {
        entered: Notify::new(),
        release: CancellationToken::new(),
    });
    let _release_on_drop = gate.release.clone().drop_guard();
    ws.ports.permissions = gate.clone();

    let children = ToolRegistry::new();
    children
        .try_register(ScopeId::new(), Arc::new(EditTool))
        .unwrap();
    let run = RunCodeTool::new(children, ExtensionRuntime::new());
    let schema = run.input_schema();
    let timeout = &schema["properties"]["timeout_ms"];
    assert_eq!(timeout["default"], 60_000);
    assert_eq!(timeout["maximum"], 300_000);

    let mut args =
        json!({"code": "await tools.Edit({path:'note.txt', old_string:'a', new_string:'b'});"});
    if let Some(ms) = timeout_ms {
        args["timeout_ms"] = json!(ms);
    }
    let call = ws.call(run, args);
    tokio::pin!(call);
    tokio::select! {
        out = &mut call => panic!("RunCode finished before approval: {}", out.content_for_llm),
        ready = tokio::time::timeout(Duration::from_secs(5), gate.entered.notified()) =>
            ready.expect("RunCode must reach the nested tool"),
    }

    // Start virtual time only once the sandbox is running. Probe both sides of
    // the deadline: updating the schema alone must not keep this test green.
    tokio::time::pause();
    tokio::time::advance(Duration::from_millis(expected_ms - 10_000)).await;
    assert!(
        futures_util::poll!(call.as_mut()).is_pending(),
        "RunCode expired early"
    );
    tokio::time::advance(Duration::from_secs(11)).await;
    tokio::time::resume();
    let out = tokio::time::timeout(Duration::from_secs(3), call)
        .await
        .expect("RunCode exceeded its budget");
    assert!(out.is_error, "{}", out.content_for_llm);
    assert!(
        out.content_for_llm
            .contains(&format!("timed out after {expected_ms}ms")),
        "{}",
        out.content_for_llm
    );
}

#[tokio::test]
async fn run_code_default_is_a_real_sixty_second_budget() {
    check_run_code_deadline(None, 60_000).await;
}

#[tokio::test]
async fn run_code_honors_an_intermediate_budget_above_the_old_cap() {
    check_run_code_deadline(Some(120_000), 120_000).await;
}

#[tokio::test]
async fn run_code_accepts_a_real_five_minute_budget() {
    check_run_code_deadline(Some(300_000), 300_000).await;
}
