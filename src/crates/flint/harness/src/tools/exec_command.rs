//! Standard engineering `ExecCommand` tool backed by `WorkspacePort::exec_command`.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use async_trait::async_trait;
use serde_json::{json, Value};

use flint_kernel::shell::{classify_command_safety, filter_env, CommandSafety};
use flint_kernel::{
    ExecCommandRequest, KernelTool, PermissionIntent, ToolCtx, ToolError, ToolOutput,
    ToolUpdateSink,
};

static EXEC_SEQ: AtomicU64 = AtomicU64::new(1);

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

        let seq = EXEC_SEQ.fetch_add(1, Ordering::Relaxed);
        let output_path = ctx
            .session_dir
            .join("outputs")
            .join(format!("exec_{seq:04}.txt"));

        let base_env: std::collections::HashMap<String, String> = std::env::vars().collect();
        let env = filter_env(&base_env, ctx.config.shell_environment_policy.as_ref());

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
