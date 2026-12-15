//! Universal `bash` `KernelTool` backed by `WorkspacePort::exec_command`.
//!
//! Preserves Freehand's exact tool schema (required human-readable `description` + optional
//! model-controlled `timeout_s`), output archival to `<session>/outputs/`, middle truncation,
//! and `PermissionIntent::ExecShell` classification.

use async_trait::async_trait;
use serde_json::{json, Value};

use super::exec_command::{command_env, output_archive_path};
use flint_kernel::shell::{classify_command_safety, CommandSafety};
use flint_kernel::{
    ExecCommandRequest, KernelTool, PermissionIntent, ToolCtx, ToolError, ToolOutput,
    ToolUpdateSink,
};

pub struct BashTool {
    user_label: String,
    shell_label: String,
}

impl BashTool {
    pub fn new(user_label: impl Into<String>, shell_label: impl Into<String>) -> Self {
        Self {
            user_label: user_label.into(),
            shell_label: shell_label.into(),
        }
    }
}

#[async_trait]
impl KernelTool for BashTool {
    fn name(&self) -> &str {
        "bash"
    }

    fn description(&self) -> String {
        format!(
            "Run a shell command ({}) as {} in the workdir. Returns combined stdout+stderr and the exit code; the process tree is killed after timeout_s seconds (default from config). For a job that should keep running, start it detached and log to a file, then read the log later.",
            self.shell_label, self.user_label
        )
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "command": { "type": "string" },
                "timeout_s": {
                    "type": "integer",
                    "description": "seconds before the command is killed"
                },
                "description": {
                    "type": "string",
                    "description": "Required: a clear, concise description of what this command does, in active voice and in the person's language."
                }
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
        vec![PermissionIntent::ExecShell {
            command,
            workdir: ctx.config.workdir.to_string_lossy().into_owned(),
        }]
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
            .ok_or_else(|| ToolError::InvalidInput("bash requires a non-empty `command`".into()))?
            .to_string();

        let timeout_s = input
            .get("timeout_s")
            .and_then(Value::as_u64)
            .filter(|&t| t > 0)
            .unwrap_or(ctx.config.bash_timeout_s)
            .min(3600);

        let output_path = output_archive_path(&ctx.session_dir, "cmd");

        let env = command_env(ctx);
        let res = ctx
            .ports
            .workspace
            .exec_command(
                ExecCommandRequest {
                    command,
                    workdir: ctx.config.workdir.clone(),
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

        let combined = if res.cancelled
            && !res
                .formatted_output
                .contains("[interrupted by the user before this finished]")
        {
            if res.formatted_output.trim().is_empty() || res.formatted_output.trim() == "[cancelled]"
            {
                "[interrupted by the user before this finished]".to_string()
            } else {
                format!(
                    "{}\n[interrupted by the user before this finished]",
                    res.formatted_output
                )
            }
        } else {
            res.formatted_output.clone()
        };

        Ok(ToolOutput {
            content_for_llm: combined,
            structured_result: Some(json!({
                "exit_code": res.exit_code,
                "duration_s": res.duration_s,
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
