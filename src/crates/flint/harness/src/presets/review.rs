//! Canonical `review` Harness Preset — strictly read-only multi-perspective review & adjudication mode.
//!
//! - Blocks all mutating tools and arbitrary shell commands via `ReadOnlyGuardExtension`.
//! - Provides a dedicated, injection-safe read-only `GitInspect` tool (`status`, `diff`, `log`,
//!   `show`, `branch` listing) backed by `WorkspacePort::exec_command` so it works identically on
//!   local and SSH remote workspaces.
//! - Provides a scoped `SaveReviewVerdict` tool strictly limited to `<workspace>/.flint/reviews/<slug>.md`
//!   so code, plan, spec, or paper reviews persist structured P0/P1/P2 findings, explicit static-vs-tested
//!   scope, and PASS/BLOCKED verdict for both the UI task dock and downstream fix sessions.
//! - Activates Flint's built-in read-only review subagent squad (`ReviewWorker`, `ReviewJudge`,
//!   `Explore`, `Verifier`) to scan diffs/documents in parallel and adjudicate false positives.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use flint_kernel::{
    ExecCommandRequest, KernelExtension, KernelSession, KernelTool, PermissionIntent, ToolCtx,
    ToolError, ToolExposure, ToolOutput, ToolUpdateSink,
};

use crate::extensions::{
    McpExtension, Memory2Extension, ProgressReminderExtension, ReadOnlyGuardExtension,
    SkillsExtension, SubagentExtension, SuperAgentExtension,
};
use crate::preset::{HarnessPreset, HarnessPresetInfo};
use crate::presets::plan::validate_plan_slug;
use crate::presets::StandardPresetOptions;
use crate::tools::{
    AskUserQuestionTool, FileStatsTool, GlobTool, GrepTool, InspectImageTool, LsTool, ReadPdfTool,
    ReadTool, TodoListState, TodoWriteTool,
};

pub const GIT_INSPECT_TOOL: &str = "GitInspect";
pub const SAVE_REVIEW_VERDICT_TOOL: &str = "SaveReviewVerdict";
pub const REVIEWS_REL_DIR: &str = ".flint/reviews";

pub const REVIEW_SYSTEM_PROMPT: &str = "\
You are Flint running in `review` (Read-Only Cold-Eyed Review & Adjudication) mode on flint-kernel.
You are strictly read-only against project source files: NEVER modify application code or run arbitrary shell commands. You may persist structured review reports solely via `SaveReviewVerdict` under `.flint/reviews/<slug>.md`.

Multi-perspective review workflow (Code Diffs, Plans, Specs, and Documents):
1. **Inspect the real evidence first**:
   - For Git repositories / code changes: use `GitInspect` (`status`, `diff`, `log`, `show`) plus `Read`/`Grep` to verify changed files and real callers.
   - For non-Git workspaces, plans (`.flint/plans/`), specs, or PDF papers: inspect files directly with `Read`, `ReadPdf`, `InspectImage`, and `Grep` without failing on missing git metadata.
2. **Parallel specialist review**: For non-trivial diffs or documents, dispatch read-only `ReviewWorker` subagents in parallel (e.g., correctness/edge-cases, concurrency/races, security/input validation, contract/data consistency) and optionally `Explore` to verify callers across the repo.
3. **Eliminate false positives**: Cross-check every candidate finding directly against real source files—or dispatch `ReviewJudge`—to filter out style nitpicks and speculative claims.
4. **Honest scope & structured verdict (`SaveReviewVerdict`)**:
   - Explicitly mark `verificationScope: \"static_only\"` whenever you did not execute tests (never imply tests passed if you only read code).
   - Call `SaveReviewVerdict` to persist the structured `PASS` / `BLOCKED` verdict and `P0` / `P1` / `P2` findings into `.flint/reviews/<slug>.md` with exact file paths, line numbers, failure scenarios, and minimal fixes so the user can switch to `Standard` or `Autopilot` to fix confirmed findings cleanly.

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
        if sub == "status" && (arg == "--stat" || arg == "--shortstat") {
            return Err(format!(
                "GitInspect `status` does not support `{arg}`; use `subcommand: \"diff\"` with `args: [\"{arg}\"]` instead"
            ));
        }
        // Allow balanced outer quotes on `--format="..."` / `--pretty="..."` (no shell
        // metacharacters survived above) and re-quote safely when whitespace is present.
        let normalized_arg = if let Some((flag, val)) = arg.split_once('=') {
            if matches!(flag, "--format" | "--pretty") {
                let unquoted = val
                    .strip_prefix('"')
                    .and_then(|s| s.strip_suffix('"'))
                    .or_else(|| val.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')))
                    .unwrap_or(val);
                if unquoted.contains('\'') || unquoted.contains('"') {
                    return Err(format!("nested quotes are not allowed in GitInspect argument `{arg}`"));
                }
                format!("{flag}={unquoted}")
            } else {
                if arg.contains('\'') || arg.contains('"') {
                    return Err(format!("quotes are not allowed in GitInspect argument `{arg}`"));
                }
                arg.to_string()
            }
        } else {
            if arg.contains('\'') || arg.contains('"') {
                return Err(format!("quotes are not allowed in GitInspect argument `{arg}`"));
            }
            arg.to_string()
        };
        if normalized_arg.chars().any(char::is_whitespace) {
            parts.push(format!("'{normalized_arg}'"));
        } else {
            parts.push(normalized_arg);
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

// ---------------------------------------------------------------------------------------------
// SaveReviewVerdictTool (scoped to `.flint/reviews/<slug>.md`)
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewFindingInput {
    severity: String,
    title: String,
    #[serde(default)]
    file: String,
    #[serde(default)]
    line: Option<u32>,
    #[serde(default)]
    detail: String,
    #[serde(default)]
    fix: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveReviewVerdictInput {
    slug: String,
    title: String,
    verdict: String,
    summary: String,
    #[serde(default)]
    verification_scope: Option<String>,
    #[serde(default)]
    findings: Vec<ReviewFindingInput>,
}

fn normalize_finding_severity(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "p0" | "critical" | "blocker" => "p0",
        "p1" | "high" | "major" => "p1",
        "p2" | "medium" | "moderate" => "p2",
        _ => "nit",
    }
}

fn format_review_markdown(
    slug: &str,
    input: &SaveReviewVerdictInput,
    verdict: &str,
    scope: &str,
    counts: (usize, usize, usize, usize),
) -> String {
    let (p0, p1, p2, nit) = counts;
    let mut md = String::new();
    md.push_str(&format!("# {}\n\n", input.title.trim()));
    md.push_str(&format!("- **Review ID**: `{slug}`\n"));
    md.push_str(&format!(
        "- **Verdict**: `{}` (P0: {p0}, P1: {p1}, P2: {p2}, Nit: {nit})\n",
        verdict.to_ascii_uppercase()
    ));
    md.push_str(&format!("- **Verification Scope**: `{scope}`\n\n"));
    md.push_str("## Summary\n\n");
    md.push_str(input.summary.trim());
    md.push_str("\n\n");
    if input.findings.is_empty() {
        md.push_str("## Findings\n\nNo blocking or material defects found.\n");
    } else {
        md.push_str("## Findings\n\n");
        for (idx, f) in input.findings.iter().enumerate() {
            let sev = normalize_finding_severity(&f.severity).to_ascii_uppercase();
            let loc = match (f.file.trim(), f.line) {
                ("", _) => String::new(),
                (file, Some(line)) => format!(" (`{file}:{line}`)"),
                (file, None) => format!(" (`{file}`)"),
            };
            md.push_str(&format!("{}. **[{}]** {}{}\n", idx + 1, sev, f.title.trim(), loc));
            if !f.detail.trim().is_empty() {
                md.push_str(&format!("   - **Issue**: {}\n", f.detail.trim()));
            }
            if !f.fix.trim().is_empty() {
                md.push_str(&format!("   - **Recommended Fix**: {}\n", f.fix.trim()));
            }
        }
    }
    md
}

pub(crate) struct SaveReviewVerdictTool;

#[async_trait]
impl KernelTool for SaveReviewVerdictTool {
    fn name(&self) -> &str {
        SAVE_REVIEW_VERDICT_TOOL
    }

    fn description(&self) -> String {
        "Persist a structured cold-eyed review verdict (`pass` or `blocked`) and P0/P1/P2 findings strictly under `<workspace>/.flint/reviews/<slug>.md` so both the task dock and follow-up fix sessions can act on it.".to_string()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "slug": {
                    "type": "string",
                    "description": "ASCII filename slug (`1..=64` letters, digits, `-`, `_`). Saved to `.flint/reviews/<slug>.md`."
                },
                "title": { "type": "string", "description": "Short review title." },
                "verdict": {
                    "type": "string",
                    "enum": ["pass", "blocked"],
                    "description": "Overall verdict. Automatically upgraded to `blocked` if any P0/critical finding is present."
                },
                "verificationScope": {
                    "type": "string",
                    "enum": ["static_only", "with_external_test_evidence"],
                    "description": "Whether this review is static inspection only (default) or backed by verified test evidence."
                },
                "summary": { "type": "string", "description": "Concise executive verdict summary." },
                "findings": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "severity": { "type": "string", "enum": ["p0", "p1", "p2", "nit", "critical", "high", "medium", "low"] },
                            "title": { "type": "string" },
                            "file": { "type": "string" },
                            "line": { "type": "integer", "minimum": 1 },
                            "detail": { "type": "string" },
                            "fix": { "type": "string" }
                        },
                        "required": ["severity", "title"],
                        "additionalProperties": false
                    }
                }
            },
            "required": ["slug", "title", "verdict", "summary"],
            "additionalProperties": false
        })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Eager
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        false
    }

    fn permission_intents(&self, input: &Value, _ctx: &ToolCtx) -> Vec<PermissionIntent> {
        let slug = input
            .get("slug")
            .and_then(Value::as_str)
            .and_then(|s| validate_plan_slug(s).ok())
            .unwrap_or_else(|| "review".to_string());
        vec![PermissionIntent::WritePath {
            path: format!("{REVIEWS_REL_DIR}/{slug}.md"),
        }]
    }

    fn display_description(&self, input: &Value) -> String {
        let slug = input
            .get("slug")
            .and_then(Value::as_str)
            .unwrap_or("review");
        format!("Save review verdict {REVIEWS_REL_DIR}/{slug}.md")
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let parsed: SaveReviewVerdictInput = serde_json::from_value(input)
            .map_err(|e| ToolError::InvalidInput(format!("invalid SaveReviewVerdict input: {e}")))?;
        let slug = validate_plan_slug(&parsed.slug).map_err(ToolError::InvalidInput)?;
        if parsed.title.trim().is_empty() || parsed.summary.trim().is_empty() {
            return Err(ToolError::InvalidInput(
                "SaveReviewVerdict requires non-empty `title` and `summary`".into(),
            ));
        }

        let (mut p0, mut p1, mut p2, mut nit) = (0usize, 0usize, 0usize, 0usize);
        let mut issues = Vec::with_capacity(parsed.findings.len());
        for f in &parsed.findings {
            let norm = normalize_finding_severity(&f.severity);
            let mapped = match norm {
                "p0" => {
                    p0 += 1;
                    "critical"
                }
                "p1" => {
                    p1 += 1;
                    "high"
                }
                "p2" => {
                    p2 += 1;
                    "medium"
                }
                _ => {
                    nit += 1;
                    "low"
                }
            };
            issues.push(json!({
                "severity": mapped,
                "level": norm,
                "title": f.title,
                "file": f.file,
                "line": f.line,
            }));
        }

        let requested = parsed.verdict.trim().to_ascii_lowercase();
        let effective_verdict = if p0 > 0 || requested == "blocked" || requested == "fail" {
            "blocked"
        } else {
            "pass"
        };
        let scope = parsed
            .verification_scope
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("static_only");

        let rel_path = format!("{REVIEWS_REL_DIR}/{slug}.md");
        let markdown = format_review_markdown(&slug, &parsed, effective_verdict, scope, (p0, p1, p2, nit));
        ctx.ports
            .workspace
            .write_file(&PathBuf::from(&rel_path), markdown.as_bytes())
            .await
            .map_err(|e| ToolError::Execution(format!("SaveReviewVerdict failed to write {rel_path}: {e}")))?;

        let abs_path = ctx.config.workdir.join(&rel_path);
        Ok(ToolOutput {
            content_for_llm: format!(
                "Saved review verdict `{}` to `{rel_path}` (P0:{p0} P1:{p1} P2:{p2} Nit:{nit}, scope={scope}).",
                effective_verdict.to_ascii_uppercase()
            ),
            structured_result: Some(json!({
                "slug": slug,
                "path": rel_path,
                "verdict": effective_verdict,
                "verificationScope": scope,
                "p0": p0,
                "p1": p1,
                "p2": p2,
                "nit": nit,
                "issues": issues,
            })),
            output_path: Some(abs_path),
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
            description: "冷眼审稿模式：只读审阅代码差异、方案规划或 PDF 文档，并发调用审查与裁决子代理过滤假阳性，输出 P0/P1/P2 分级问题并落盘结构化审稿结论（.flint/reviews/）。".to_string(),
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
            Arc::new(SaveReviewVerdictTool),
            Arc::new(ReadTool),
            Arc::new(LsTool),
            Arc::new(FileStatsTool),
            Arc::new(GlobTool),
            Arc::new(GrepTool),
            Arc::new(ReadPdfTool::deferred()),
            Arc::new(InspectImageTool::deferred()),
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
                if let Some(resolver) = &self.options.subagent_model_override {
                    subagent_ext = subagent_ext.with_model_override_resolver(Arc::clone(resolver));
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
        assert_eq!(
            build_readonly_git_command("log", &["--format=\"%h %ad %s\"".into()]).unwrap(),
            "git --no-pager log '--format=%h %ad %s'"
        );
        let status_hint = build_readonly_git_command("status", &["--shortstat".into()]).unwrap_err();
        assert!(status_hint.contains("diff"), "{status_hint}");
        assert!(build_readonly_git_command("log", &["--format=\"%h\"; rm -rf /".into()]).is_err());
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

        // SaveReviewVerdict writes strictly under .flint/reviews/<slug>.md and forces `blocked` on P0.
        let verdict = session
            .tools()
            .get(SAVE_REVIEW_VERDICT_TOOL)
            .unwrap()
            .execute(
                json!({
                    "slug": "auth-check",
                    "title": "Auth Review",
                    "verdict": "pass",
                    "summary": "Found one critical bypass.",
                    "findings": [
                        { "severity": "p0", "title": "Token bypass", "file": "src/auth.rs", "line": 42, "detail": "Missing verify", "fix": "Verify signature" },
                        { "severity": "p1", "title": "Race condition", "file": "src/auth.rs", "line": 88 }
                    ]
                }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        assert!(!verdict.is_error);
        let res = verdict.structured_result.unwrap();
        assert_eq!(res["verdict"], "blocked", "P0 finding must force blocked verdict");
        assert_eq!(res["p0"], 1);
        assert_eq!(res["p1"], 1);
        let saved = std::fs::read_to_string(dir.path().join(".flint/reviews/auth-check.md")).unwrap();
        assert!(saved.contains("Verdict**: `BLOCKED`"));
        assert!(saved.contains("Token bypass"));
    }
}
