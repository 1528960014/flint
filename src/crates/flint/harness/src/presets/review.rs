//! Canonical `review` Harness Preset — strictly read-only multi-perspective code review mode.
//!
//! - Blocks all mutating tools and arbitrary shell commands via `ReadOnlyGuardExtension`.
//! - Provides a dedicated, injection-safe read-only `GitInspect` tool (`status`, `diff`, `log`,
//!   `show`, `branch` listing) backed by `WorkspacePort::exec_command` so it works identically on
//!   local and SSH remote workspaces.
//! - Activates Flint's built-in read-only review subagent squad (`ReviewWorker`, `ReviewJudge`,
//!   `Explore`, `Verifier`) to scan diffs in parallel and adjudicate false positives.

use std::collections::HashMap;
use std::sync::Arc;

use async_trait::async_trait;
use serde_json::{json, Value};

use flint_kernel::{
    ExecCommandRequest, KernelExtension, KernelSession, KernelTool, ToolCtx, ToolError,
    ToolExposure, ToolOutput, ToolUpdateSink,
};

use crate::extensions::{
    McpExtension, Memory2Extension, ProgressReminderExtension, ReadOnlyGuardExtension,
    SkillsExtension, SubagentExtension, SuperAgentExtension,
};
use crate::preset::{HarnessPreset, HarnessPresetInfo};
use crate::presets::StandardPresetOptions;
use crate::tools::{
    AskUserQuestionTool, FileStatsTool, GlobTool, GrepTool, LsTool, ReadTool, TodoListState,
    TodoWriteTool,
};

pub const GIT_INSPECT_TOOL: &str = "GitInspect";

pub const REVIEW_SYSTEM_PROMPT: &str = "\
You are Flint running in `review` (Read-Only Code Review & Adjudication) mode on flint-kernel.
You are strictly read-only: NEVER modify workspace files or run arbitrary shell commands.

Multi-perspective code review workflow:
1. **Inspect the diff first**: Use `GitInspect` (`status`, `diff`, `log`, `show`) and `Read`/`Grep` to understand the exact changed files and surrounding context.
2. **Parallel specialist review**: For non-trivial diffs, dispatch read-only `ReviewWorker` subagents in parallel (e.g., correctness/edge-cases, concurrency/races, security/input validation, API/regression contracts) and optionally `Explore` to verify callers across the repo.
3. **Eliminate false positives**: Cross-check every candidate finding directly against real source files—or dispatch `ReviewJudge`—to filter out style nitpicks and speculative claims.
4. **High-signal verdict**: Report only verified, high-confidence findings ranked by severity (`Critical` / `High` / `Medium` / `Low`) with exact file paths, line numbers, concrete failure scenario, and minimal recommended fix. If no real issues remain, state clearly that the change looks solid and note any residual test gaps.

Reply in the user's language (e.g. Chinese when the user writes in Chinese).";

const ALLOWED_GIT_SUBCOMMANDS: &[&str] = &["status", "diff", "log", "show", "branch"];
const FORBIDDEN_SHELL_CHARS: &[char] = &[';', '|', '&', '`', '$', '(', ')', '<', '>', '\n', '\r'];
const FORBIDDEN_GIT_FLAGS: &[&str] = &[
    "-d",
    "-D",
    "--delete",
    "-m",
    "-M",
    "--move",
    "-c",
    "-C",
    "--copy",
    "-f",
    "--force",
    "--ext-diff",
    "--textconv",
    "--output",
    "-o",
    "--exec",
    "--upload-pack",
];

/// Validate and build a safe read-only `git` command string for `GitInspect`.
pub fn build_readonly_git_command(subcommand: &str, args: &[String]) -> Result<String, String> {
    let sub = subcommand.trim().to_ascii_lowercase();
    if !ALLOWED_GIT_SUBCOMMANDS.contains(&sub.as_str()) {
        return Err(format!(
            "unsupported GitInspect subcommand `{subcommand}`; allowed: {}",
            ALLOWED_GIT_SUBCOMMANDS.join(", ")
        ));
    }

    let mut parts: Vec<String> = vec!["git".into(), "--no-pager".into(), sub.clone()];
    for raw_arg in args {
        let arg = raw_arg.trim();
        if arg.is_empty() {
            continue;
        }
        if arg.chars().any(|c| FORBIDDEN_SHELL_CHARS.contains(&c)) {
            return Err(format!(
                "disallowed shell metacharacter in GitInspect argument `{arg}`"
            ));
        }
        let lower = arg.to_ascii_lowercase();
        if FORBIDDEN_GIT_FLAGS.iter().any(|f| {
            let fl = f.to_ascii_lowercase();
            lower == fl || lower.starts_with(&format!("{fl}="))
        }) {
            return Err(format!(
                "mutating or unsafe flag `{arg}` is not permitted in read-only GitInspect"
            ));
        }
        if sub == "branch" && !arg.starts_with('-') {
            return Err(
                "GitInspect `branch` only permits read-only listing flags (e.g. `--list`, `-a`, `-v`), not creating branches"
                    .into(),
            );
        }
        // Single-quote arguments with spaces safely (no single quotes allowed inside).
        if arg.contains('\'') || arg.contains('"') {
            return Err(format!("quotes are not allowed in GitInspect argument `{arg}`"));
        }
        if arg.chars().any(char::is_whitespace) {
            parts.push(format!("'{arg}'"));
        } else {
            parts.push(arg.to_string());
        }
    }

    Ok(parts.join(" "))
}

pub(crate) struct GitInspectTool;

#[async_trait]
impl KernelTool for GitInspectTool {
    fn name(&self) -> &str {
        GIT_INSPECT_TOOL
    }

    fn description(&self) -> String {
        "Run a strictly read-only git inspection command (`status`, `diff`, `log`, `show`, or `branch` listing) in the workspace.".to_string()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "subcommand": {
                    "type": "string",
                    "enum": ["status", "diff", "log", "show", "branch"],
                    "description": "Read-only git subcommand to execute."
                },
                "args": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Optional safe read-only flags or refs (e.g. [\"--stat\"], [\"HEAD~1..HEAD\"], [\"-n\", \"10\", \"--oneline\"])."
                }
            },
            "required": ["subcommand"],
            "additionalProperties": false
        })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Eager
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        true
    }

    fn display_description(&self, input: &Value) -> String {
        let sub = input
            .get("subcommand")
            .and_then(Value::as_str)
            .unwrap_or("diff");
        format!("Inspect git {sub}")
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let subcommand = input
            .get("subcommand")
            .and_then(Value::as_str)
            .ok_or_else(|| ToolError::InvalidInput("GitInspect requires `subcommand`".into()))?;
        let args: Vec<String> = input
            .get("args")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(ToString::to_string))
                    .collect()
            })
            .unwrap_or_default();

        let command =
            build_readonly_git_command(subcommand, &args).map_err(ToolError::InvalidInput)?;

        let res = ctx
            .ports
            .workspace
            .exec_command(
                ExecCommandRequest {
                    command: command.clone(),
                    workdir: ctx.config.workdir.clone(),
                    timeout_s: 30,
                    env: HashMap::new(),
                    output_path: None,
                    output_max_chars: ctx.config.tool_output_max_chars.min(48_000),
                    shell_override: ctx.config.shell_executable.clone(),
                },
                ctx.cancel.clone(),
            )
            .await
            .map_err(|e| ToolError::Execution(format!("GitInspect `{command}` failed: {e}")))?;

        let body = if res.formatted_output.trim().is_empty() {
            format!("(no output; exit_code={})", res.exit_code)
        } else {
            res.formatted_output.clone()
        };

        Ok(ToolOutput {
            content_for_llm: body,
            structured_result: Some(json!({
                "command": command,
                "exit_code": res.exit_code,
                "total_chars": res.total_chars,
                "truncated": res.total_chars > res.formatted_output.len(),
            })),
            is_error: res.exit_code != 0,
            ..Default::default()
        })
    }
}

// Keep native read-only memory as the sole source of memory tools in `review` mode.
struct ReviewMcp(Arc<dyn crate::extensions::McpToolInvoker>);

#[async_trait]
impl crate::extensions::McpToolInvoker for ReviewMcp {
    async fn list_tools(&self) -> Vec<crate::extensions::McpToolDescriptor> {
        let mut tools = self.0.list_tools().await;
        tools.retain(|t| Memory2Extension::canonical_tool(&t.tool_name).is_none());
        tools
    }

    async fn call_tool(&self, server: &str, tool: &str, args: Value) -> Result<Value, String> {
        if Memory2Extension::canonical_tool(tool).is_some() {
            return Err("Use the native read-only memory view".into());
        }
        self.0.call_tool(server, tool, args).await
    }
}

#[derive(Default)]
pub struct ReviewPreset {
    todo_state: TodoListState,
    options: StandardPresetOptions,
}

impl ReviewPreset {
    pub fn new() -> Self {
        Self::with_options(StandardPresetOptions::default())
    }

    pub fn with_options(options: StandardPresetOptions) -> Self {
        Self {
            todo_state: TodoListState::new(),
            options,
        }
    }
}

#[async_trait]
impl HarnessPreset for ReviewPreset {
    fn info(&self) -> HarnessPresetInfo {
        HarnessPresetInfo {
            id: "review".to_string(),
            name: "Review".to_string(),
            description: "代码审查模式：只读审阅工作区或提交差异，并发调用多视角审查与裁决子代理过滤假阳性，只报高置信度 Bug、竞态与安全隐患并给出最小修复建议。".to_string(),
            readonly: true,
            editable_transcript_projection: false,
        }
    }

    fn base_system_prompt(&self, _session: &KernelSession) -> String {
        REVIEW_SYSTEM_PROMPT.to_string()
    }

    fn build_tools(&self, _session: &KernelSession) -> Vec<Arc<dyn KernelTool>> {
        vec![
            Arc::new(GitInspectTool),
            Arc::new(ReadTool),
            Arc::new(LsTool),
            Arc::new(FileStatsTool),
            Arc::new(GlobTool),
            Arc::new(GrepTool),
            Arc::new(TodoWriteTool::new(self.todo_state.clone())),
            Arc::new(AskUserQuestionTool),
        ]
    }

    fn build_extensions(&self, session: &KernelSession) -> Vec<Arc<dyn KernelExtension>> {
        let cfg = session.config();
        let workdir = cfg.workdir.clone();
        let memory_cfg = super::standard::memory2_config(cfg);
        let inject_chief = self.options.inject_chief_context
            || cfg
                .metadata
                .get("inject_chief_context")
                .is_some_and(|v| v.eq_ignore_ascii_case("true"));

        let mut exts: Vec<Arc<dyn KernelExtension>> = vec![
            Arc::new(ReadOnlyGuardExtension::new("review")),
            Arc::new(ProgressReminderExtension),
            Arc::new(Memory2Extension::search_only(memory_cfg)),
            Arc::new(SuperAgentExtension::new(inject_chief)),
            Arc::new(SkillsExtension::for_workspace(&workdir)),
            {
                let mut subagent_ext = SubagentExtension::new(
                    workdir,
                    self.options.model_catalog.clone(),
                    self.options.max_subagent_concurrency.max(4),
                )
                .with_readonly_only(true)
                .with_allowed_agents(["ReviewWorker", "ReviewJudge", "Explore", "Verifier"]);
                if let Some(factory) = &self.options.subagent_child_event_sink_factory {
                    subagent_ext = subagent_ext.with_child_event_sink_factory(Arc::clone(factory));
                }
                if let Some(callback) = &self.options.subagent_on_session_linked {
                    subagent_ext = subagent_ext.with_on_session_linked(Arc::clone(callback));
                }
                Arc::new(subagent_ext)
            },
        ];

        if let Some(invoker) = &self.options.mcp_invoker {
            exts.push(Arc::new(McpExtension::deferred_native(Arc::new(
                ReviewMcp(Arc::clone(invoker)),
            ))));
        }

        exts
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::preset::HarnessRegistry;
    use flint_kernel::{noop_update_sink, HostPorts, KernelConfig};
    use tokio_util::sync::CancellationToken;

    #[test]
    fn git_inspect_blocks_injection_and_mutating_flags() {
        assert_eq!(
            build_readonly_git_command("diff", &["--stat".into(), "HEAD~1".into()]).unwrap(),
            "git --no-pager diff --stat HEAD~1"
        );
        assert!(build_readonly_git_command("push", &[]).is_err());
        assert!(build_readonly_git_command("diff", &["--stat; rm -rf /".into()]).is_err());
        assert!(build_readonly_git_command("diff", &["--output=out.txt".into()]).is_err());
        assert!(build_readonly_git_command("branch", &["-D".into(), "main".into()]).is_err());
        assert!(build_readonly_git_command("branch", &["new-branch".into()]).is_err());
        assert!(build_readonly_git_command("branch", &["-a".into()]).is_ok());
    }

    #[tokio::test]
    async fn mounted_review_preset_is_readonly_and_exposes_review_squad() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = KernelConfig {
            workdir: dir.path().to_owned(),
            ..Default::default()
        };
        let ports = HostPorts::local_default(dir.path());
        let sdir = dir.path().join("session");
        let mut session =
            KernelSession::open(&sdir, "none", "", cfg.clone(), ports.clone()).unwrap();

        let reg = HarnessRegistry::with_builtins();
        reg.apply_to_session(&mut session, "review").await.unwrap();
        assert_eq!(session.preset_id(), "review");
        assert!(session.tools().get(GIT_INSPECT_TOOL).is_some());
        assert!(session.tools().get("Read").is_some());
        assert!(session.tools().get("Write").is_none());
        assert!(session.tools().get("Edit").is_none());
        assert!(session.tools().get("ExecCommand").is_none());

        let ctx = ToolCtx {
            session_id: session.session_id().to_string(),
            session_dir: sdir,
            turn_id: "t1".into(),
            call_id: "c1".into(),
            config: Arc::new(cfg),
            ports,
            cancel: CancellationToken::new(),
        };
        let out = session
            .tools()
            .get("AgentList")
            .unwrap()
            .execute(json!({}), &ctx, noop_update_sink())
            .await
            .unwrap();
        assert!(out.content_for_llm.contains("ReviewWorker"));
        assert!(out.content_for_llm.contains("ReviewJudge"));
        assert!(out.content_for_llm.contains("Explore"));
        assert!(!out.content_for_llm.contains("ReviewFixer"));
        assert!(!out.content_for_llm.contains("GeneralPurpose"));
    }
}
