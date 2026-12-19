//! Standard engineering `ExecCommand` tool backed by `WorkspacePort::exec_command`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use async_trait::async_trait;
use serde_json::{json, Value};

use flint_kernel::config::ShellEnvPolicy;
use flint_kernel::shell::{classify_command_safety, filter_env, CommandSafety};
use flint_kernel::{
    ExecCommandRequest, KernelTool, PermissionIntent, ToolCtx, ToolError, ToolOutput,
    ToolUpdateSink,
};

/// A session directory can outlive the process or be shared by multiple tool hosts.
pub(super) fn output_archive_path(session_dir: &Path, prefix: &str) -> PathBuf {
    session_dir
        .join("outputs")
        .join(format!("{prefix}_{}.txt", uuid::Uuid::new_v4().simple()))
}

/// Metadata key for prepending extra directories to `PATH` in shell tool invocations
/// (newline-separated list of directories, used e.g. by the zero-tax `flint-mcp` bridge).
pub const PREPEND_PATH_DIRS_META_KEY: &str = "_flint_prepend_path_dirs";

/// Build the child environment before dispatch. An explicitly restricted policy
/// still gets the last word (including excluding the Python defaults entirely).
pub(super) fn command_env(ctx: &ToolCtx) -> HashMap<String, String> {
    let mut base: HashMap<String, String> = std::env::vars().collect();
    let policy = ctx.config.shell_environment_policy.as_ref();
    if !ctx.ports.workspace.is_remote() {
        let session_dir_str = ctx.session_dir.to_string_lossy().into_owned();
        if !policy.is_some_and(|p| {
            p.set
                .keys()
                .any(|k| k.eq_ignore_ascii_case("FREEHAND_SESSION"))
        }) {
            base.retain(|k, _| !k.eq_ignore_ascii_case("FREEHAND_SESSION"));
            base.insert("FREEHAND_SESSION".into(), session_dir_str);
        }
        if cfg!(windows) {
            add_windows_python_defaults(&mut base, policy);
            let shell = flint_kernel::shell::detect_shell(ctx.config.shell_executable.as_deref());
            flint_kernel::shell::add_msys_defaults(&mut base, policy, shell.flavor);
        }
    }
    let mut env = filter_env(&base, policy);
    if !ctx.ports.workspace.is_remote() {
        if let Some(raw_dirs) = ctx.config.metadata.get(PREPEND_PATH_DIRS_META_KEY) {
            let extra_dirs: Vec<PathBuf> = raw_dirs
                .lines()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .collect();
            if !extra_dirs.is_empty() {
                let path_key = env
                    .keys()
                    .find(|k| k.eq_ignore_ascii_case("PATH"))
                    .cloned()
                    .unwrap_or_else(|| "PATH".to_string());
                let mut paths = extra_dirs;
                if let Some(existing) = env.get(&path_key) {
                    paths.extend(std::env::split_paths(existing));
                }
                if let Ok(joined) = std::env::join_paths(paths) {
                    env.insert(path_key, joined.to_string_lossy().into_owned());
                }
            }
        }
    }
    env
}

fn add_windows_python_defaults(
    base: &mut HashMap<String, String>,
    policy: Option<&ShellEnvPolicy>,
) {
    for (name, default) in [("PYTHONUTF8", "1"), ("PYTHONIOENCODING", "utf-8")] {
        if policy.is_some_and(|p| p.set.keys().any(|k| k.eq_ignore_ascii_case(name))) {
            // Windows env names are case-insensitive, Rust HashMap keys aren't.
            // Avoid passing a differently cased inherited key alongside policy.set.
            base.retain(|k, _| !k.eq_ignore_ascii_case(name));
        } else if !base.keys().any(|k| k.eq_ignore_ascii_case(name)) {
            base.insert(name.into(), default.into());
        }
    }
}

#[derive(Default)]
pub struct ExecCommandTool;

#[async_trait]
impl KernelTool for ExecCommandTool {
    fn name(&self) -> &str {
        "ExecCommand"
    }

    fn description(&self) -> String {
        "Execute a shell command in the workspace (local or remote SSH). Returns combined stdout+stderr and exit code; kills the process tree if `timeout_s` elapses.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "command": { "type": "string", "description": "Shell command to execute." },
                "description": { "type": "string", "description": "Concise human-readable summary of what the command does." },
                "workdir": { "type": "string", "description": "Optional working directory (defaults to workspace root)." },
                "timeout_s": { "type": "integer", "minimum": 1, "maximum": 3600, "description": "Timeout in seconds (default from session config)." }
            },
            "required": ["command", "description"],
            "additionalProperties": false
        })
    }

    fn concurrency_safe(&self, input: &Value) -> bool {
        let Some(cmd) = input.get("command").and_then(Value::as_str) else {
            return false;
        };
        matches!(classify_command_safety(cmd), CommandSafety::SafeReadOnly)
    }

    fn permission_intents(&self, input: &Value, ctx: &ToolCtx) -> Vec<PermissionIntent> {
        let command = input
            .get("command")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if command.trim().is_empty() {
            return Vec::new();
        }
        let workdir = input
            .get("workdir")
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .unwrap_or_else(|| ctx.config.workdir.to_string_lossy().into_owned());
        vec![PermissionIntent::ExecShell { command, workdir }]
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let command = input
            .get("command")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ToolError::InvalidInput("ExecCommand requires a non-empty `command`".into()))?
            .to_string();

        let workdir = input
            .get("workdir")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| ctx.config.workdir.clone());

        let timeout_s = input
            .get("timeout_s")
            .and_then(Value::as_u64)
            .filter(|&t| t > 0)
            .unwrap_or(ctx.config.bash_timeout_s)
            .min(3600);

        let output_path = output_archive_path(&ctx.session_dir, "exec");

        let env = command_env(ctx);

        let workdir_display = workdir.to_string_lossy().into_owned();
        let res = ctx
            .ports
            .workspace
            .exec_command(
                ExecCommandRequest {
                    command,
                    workdir,
                    timeout_s,
                    env,
                    output_path: Some(output_path.clone()),
                    output_max_chars: ctx.config.tool_output_max_chars,
                    shell_override: ctx.config.shell_executable.clone(),
                },
                ctx.cancel.clone(),
            )
            .await
            .map_err(|e| ToolError::Execution(e.to_string()))?;

        let output_text = res.formatted_output;
        Ok(ToolOutput {
            content_for_llm: output_text.clone(),
            structured_result: Some(json!({
                "output": output_text,
                "exit_code": res.exit_code,
                "duration_s": res.duration_s,
                "wall_time_seconds": res.duration_s,
                "workdir": workdir_display,
                "timed_out": res.killed_by_timeout,
                "cancelled": res.cancelled,
                "output_path": output_path,
            })),
            images: Vec::new(),
            output_path: Some(output_path),
            is_error: res.killed_by_timeout || res.cancelled || res.exit_code != 0,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use flint_kernel::{HostPorts, KernelConfig};
    use tokio_util::sync::CancellationToken;

    #[test]
    fn archive_names_are_independent_of_host_lifetime_and_call_id() {
        let session = Path::new("reopened-session");
        let mut paths = std::collections::HashSet::new();
        for prefix in ["cmd", "exec"] {
            for _ in 0..32 {
                let path = output_archive_path(session, prefix);
                assert_eq!(path.parent().unwrap(), session.join("outputs"));
                let name = path.file_stem().unwrap().to_str().unwrap();
                let id = name.strip_prefix(&format!("{prefix}_")).unwrap();
                assert_eq!(uuid::Uuid::parse_str(id).unwrap().get_version_num(), 4);
                assert!(paths.insert(path));
            }
        }
    }

    #[test]
    fn windows_python_defaults_respect_host_overrides_and_env_policy() {
        let mut env = HashMap::new();
        add_windows_python_defaults(&mut env, None);
        assert_eq!(env["PYTHONUTF8"], "1");
        assert_eq!(env["PYTHONIOENCODING"], "utf-8");

        let mut host = HashMap::from([
            ("PythonUtf8".into(), "0".into()),
            ("PYTHONIOENCODING".into(), "gbk".into()),
        ]);
        let inherited = host.clone();
        add_windows_python_defaults(&mut host, None);
        assert_eq!(host, inherited);

        let policy = ShellEnvPolicy {
            exclude: vec!["PYTHONUTF8".into()],
            set: HashMap::from([("pythonioencoding".into(), "ascii".into())]),
            ..Default::default()
        };
        add_windows_python_defaults(&mut host, Some(&policy));
        assert_eq!(filter_env(&host, Some(&policy)), policy.set);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn exec_command_and_bash_pass_python_env_and_decode_both_output_streams() {
        use crate::tools::BashTool;

        let dir = tempfile::tempdir().unwrap();
        let mut cfg = KernelConfig::default();
        cfg.workdir = dir.path().to_owned();
        cfg.shell_executable = Some("powershell.exe".into());
        let ctx = ToolCtx {
            session_id: "encoding-test".into(),
            session_dir: dir.path().join("sess"),
            turn_id: "turn".into(),
            call_id: "call".into(),
            config: Arc::new(cfg),
            ports: HostPorts::local_default(dir.path()),
            cancel: CancellationToken::new(),
        };
        // Write known bytes to the real child handles, without requiring
        // Python, changing the process environment or relying on the OEM CP.
        let input = json!({
            "command": concat!(
                "[Console]::WriteLine(\"env=$env:PYTHONUTF8|$env:PYTHONIOENCODING\"); ",
                "[Console]::OpenStandardOutput().Write([byte[]](0xd6,0xd0,10),0,3); ",
                "[Console]::OpenStandardError().Write([byte[]](0xce,0xc4,10),0,3); # 中文"
            ),
            "description": "Probe child environment and byte encoding"
        });
        let expected_env = format!(
            "env={}|{}",
            std::env::var("PYTHONUTF8").unwrap_or_else(|_| "1".into()),
            std::env::var("PYTHONIOENCODING").unwrap_or_else(|_| "utf-8".into()),
        );
        let bash = BashTool::new("user", "shell");
        for tool in [&ExecCommandTool as &dyn KernelTool, &bash] {
            let out = tool
                .execute(input.clone(), &ctx, flint_kernel::noop_update_sink())
                .await
                .unwrap();
            assert!(!out.is_error, "{}", out.content_for_llm);
            assert!(out.content_for_llm.lines().any(|line| line == expected_env));
            assert!(out.content_for_llm.contains("中\n文\n[exit 0,"));
            assert!(!out.content_for_llm.contains("$ "), "command header leaked");
            let archived = std::fs::read(out.output_path.unwrap()).unwrap();
            assert!(
                archived.ends_with(b"\xd6\xd0\n\xce\xc4\n"),
                "raw archive changed"
            );
        }
    }

    // The shell starts this test executable as its child. An OS lock lets the
    // caller distinguish actual process exit from a tool merely reporting cancel.
    #[test]
    #[ignore = "launched by the cancellation and timeout tests"]
    fn lock_holder_fixture() {
        if !std::path::Path::new(".flint-lock-holder-fixture").is_file() {
            return;
        }
        let lock = std::fs::File::create("child.lock").unwrap();
        lock.lock().unwrap();
        std::fs::write("child.ready", []).unwrap();
        std::thread::sleep(std::time::Duration::from_secs(45));
        drop(lock);
    }

    #[tokio::test]
    async fn cancelling_either_tool_releases_descendant_lock() {
        assert_managed_descendant_exits(true).await;
    }

    #[tokio::test]
    async fn timing_out_either_tool_releases_descendant_lock() {
        assert_managed_descendant_exits(false).await;
    }

    async fn assert_managed_descendant_exits(cancel_explicitly: bool) {
        use std::time::Duration;

        let bash = crate::tools::BashTool::new("user", "shell");
        for tool in [&ExecCommandTool as &dyn KernelTool, &bash] {
            let dir = tempfile::tempdir().unwrap();
            std::fs::write(dir.path().join(".flint-lock-holder-fixture"), []).unwrap();
            let mut cfg = KernelConfig::default();
            cfg.workdir = dir.path().to_owned();
            cfg.shell_executable = Some(if cfg!(windows) { "powershell.exe" } else { "/bin/bash" }.into());
            let ctx = ToolCtx {
                session_id: "tree-test".into(),
                session_dir: dir.path().join("sess"),
                turn_id: "turn".into(),
                call_id: "call".into(),
                config: Arc::new(cfg),
                ports: HostPorts::local_default(dir.path()),
                cancel: CancellationToken::new(),
            };
            let exe = std::env::current_exe().unwrap();
            let exe = exe.to_str().unwrap();
            let quoted = if cfg!(windows) {
                format!("& '{}'", exe.replace('\'', "''"))
            } else {
                format!("'{}'", exe.replace('\'', "'\\''"))
            };
            let command = format!("{quoted} --ignored --exact tools::exec_command::tests::lock_holder_fixture; echo done");
            let timeout_s = if cancel_explicitly { 30 } else { 5 };
            let execute = tool.execute(
                json!({"command": command, "description": "Verify descendant cleanup", "timeout_s": timeout_s}),
                &ctx,
                flint_kernel::noop_update_sink(),
            );
            let cancel = async {
                tokio::time::timeout(Duration::from_secs(20), async {
                    while !dir.path().join("child.ready").is_file() {
                        tokio::time::sleep(Duration::from_millis(25)).await;
                    }
                }).await.expect("descendant must acquire the lock before cleanup");
                if cancel_explicitly {
                    ctx.cancel.cancel();
                }
            };
            let (result, ()) = tokio::join!(execute, cancel);
            let output = result.unwrap();
            assert!(output.is_error);
            let receipt = output.structured_result.expect("cleanup receipt");
            assert_eq!(receipt["cancelled"], cancel_explicitly);
            assert_eq!(receipt["timed_out"], !cancel_explicitly);
            let probe = std::fs::OpenOptions::new().read(true).write(true)
                .open(dir.path().join("child.lock")).unwrap();
            tokio::time::timeout(Duration::from_secs(5), async {
                while probe.try_lock().is_err() {
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            }).await.expect("tool left its descendant alive after cleanup");
        }
    }

    #[tokio::test]
    async fn exec_command_structured_result_includes_output_and_wall_time_seconds() {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = KernelConfig::default();
        cfg.workdir = dir.path().to_path_buf();
        let ctx = ToolCtx {
            session_id: "sess-exec-test".into(),
            session_dir: dir.path().join("sess"),
            turn_id: "turn-1".into(),
            call_id: "call-1".into(),
            config: Arc::new(cfg),
            ports: HostPorts::local_default(dir.path()),
            cancel: CancellationToken::new(),
        };

        let out = ExecCommandTool
            .execute(
                json!({
                    "command": "echo hello-exec",
                    "description": "Echo greeting"
                }),
                &ctx,
                flint_kernel::noop_update_sink(),
            )
            .await
            .unwrap();

        let structured = out.structured_result.expect("structured_result");
        assert!(structured
            .get("output")
            .and_then(Value::as_str)
            .is_some_and(|s| s.contains("hello-exec")));
        assert!(structured
            .get("wall_time_seconds")
            .and_then(Value::as_f64)
            .is_some());
        assert_eq!(structured.get("exit_code").and_then(Value::as_i64), Some(0));
    }
}
