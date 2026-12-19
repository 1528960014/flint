//! Workspace-transparent search `KernelTool`s (`Glob`, `Grep`) over `WorkspacePort`.

use std::borrow::Cow;
use std::collections::HashSet;
use std::fmt::Write as _;
use std::path::PathBuf;

use async_trait::async_trait;
use serde_json::{json, Value};

use flint_kernel::{GrepMatch, KernelTool, PermissionIntent, ToolCtx, ToolError, ToolOutput, ToolUpdateSink};

// ---------------------------------------------------------------------------------------------
// Glob
// ---------------------------------------------------------------------------------------------

#[derive(Default)]
pub struct GlobTool;

fn glob_path(input: &Value) -> Result<Option<&str>, ToolError> {
    match input.get("path") {
        None => Ok(None),
        Some(Value::String(path)) if !path.trim().is_empty() && !path.contains('\0') => {
            Ok(Some(path.trim()))
        }
        _ => Err(ToolError::InvalidInput("Glob `path` must be a non-empty string".into())),
    }
}

#[async_trait]
impl KernelTool for GlobTool {
    fn name(&self) -> &str {
        "Glob"
    }

    fn description(&self) -> String {
        "Find files under optional `path` matching a relative glob pattern (e.g. `**/*.rs`, `src/**/*.tsx`). Respects `.gitignore`.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "pattern": { "type": "string", "description": "Glob relative to `path` (default: workspace root). Never put an absolute path here." },
                "path": { "type": "string", "description": "Optional subdirectory or file path to restrict the search. Results are workspace-relative." },
                "max_results": { "type": "integer", "minimum": 1, "maximum": 1000, "description": "Maximum paths to return (default 200)." }
            },
            "required": ["pattern"],
            "additionalProperties": false
        })
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        true
    }

    fn transient_retry_safe(&self, _input: &Value) -> bool {
        true
    }

    fn display_description(&self, input: &Value) -> String {
        let pat = input.get("pattern").and_then(Value::as_str).unwrap_or("*");
        format!("Find files matching {pat}")
    }

    fn permission_intents(&self, input: &Value, _ctx: &ToolCtx) -> Vec<PermissionIntent> {
        match glob_path(input) {
            Ok(Some(path)) => vec![PermissionIntent::ReadPath { path: path.to_owned() }],
            _ => Vec::new(),
        }
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let pattern = input
            .get("pattern")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ToolError::InvalidInput("Glob requires a non-empty `pattern`".into()))?;
        flint_kernel::ports::validate_glob_pattern(pattern)
            .map_err(|e| ToolError::InvalidInput(e.into()))?;
        let subdir = glob_path(&input)?.map(std::path::Path::new);
        let max_results = input
            .get("max_results")
            .and_then(Value::as_u64)
            .map(|v| (v as usize).clamp(1, 1000))
            .unwrap_or(200);

        let files = ctx
            .ports
            .workspace
            .glob_with_policy(pattern, subdir, max_results, ctx.config.permission_policy, ctx.cancel.clone())
            .await
            .map_err(|e| ToolError::Execution(format!("Glob {pattern}: {e}")))?;

        let summary = if files.is_empty() {
            format!("No files matched `{pattern}`.")
        } else {
            let mut text = files.join("\n");
            if files.len() >= max_results {
                text.push_str(&format!("\n... (capped at {max_results} results)"));
            }
            text
        };

        Ok(ToolOutput {
            content_for_llm: summary,
            structured_result: Some(json!({ "pattern": pattern, "matches": files })),
            ..Default::default()
        })
    }
}

// ---------------------------------------------------------------------------------------------
// Grep
// ---------------------------------------------------------------------------------------------

#[derive(Default)]
pub struct GrepTool;

#[async_trait]
impl KernelTool for GrepTool {
    fn name(&self) -> &str {
        "Grep"
    }

    fn description(&self) -> String {
        "Search text across workspace files using a regular expression. Returns `path:line: content` matches.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "pattern": { "type": "string", "description": "Regular expression to search for." },
                "path": { "type": "string", "description": "Optional subdirectory or file path to restrict the search." },
                "max_matches": { "type": "integer", "minimum": 1, "maximum": 500, "description": "Maximum matches to return (default 100)." }
            },
            "required": ["pattern"],
            "additionalProperties": false
        })
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        true
    }

    fn transient_retry_safe(&self, _input: &Value) -> bool {
        true
    }

    fn display_description(&self, input: &Value) -> String {
        let pat = input.get("pattern").and_then(Value::as_str).unwrap_or("");
        format!("Search for `{}`", bounded_text(pat, LABEL_BYTES))
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let pattern = input
            .get("pattern")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ToolError::InvalidInput("Grep requires a non-empty `pattern`".into()))?;
        let subdir = input
            .get("path")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let max_matches = input
            .get("max_matches")
            .and_then(Value::as_u64)
            .map(|v| (v as usize).clamp(1, 500))
            .unwrap_or(100);

        let (matches, line_truncated) = ctx
            .ports
            .workspace
            // One lookahead distinguishes an exact fit from a capped search.
            .grep_with_truncation(pattern, subdir.as_deref(), max_matches + 1)
            .await
            .map_err(|e| {
                ToolError::Execution(format!(
                    "Grep `{}`: {}",
                    bounded_text(pattern, LABEL_BYTES),
                    bounded_text(&e.to_string(), LABEL_BYTES)
                ))
            })?;

        Ok(grep_output(pattern, matches, max_matches, line_truncated))
    }
}

// Budget the two persisted views together. A JSON match object costs more
// on the wire than the corresponding JSON-escaped "path:line: text\n".
const GREP_OUTPUT_BYTES: usize = 96 * 1024;
const CARD_PREVIEW_BYTES: usize = 1024;
const LABEL_BYTES: usize = 512;

fn bounded_text(text: &str, limit: usize) -> Cow<'_, str> {
    const NOTE: &str = "… [truncated]";
    if text.len() <= limit {
        return Cow::Borrowed(text);
    }
    let mut cut = limit - NOTE.len();
    while !text.is_char_boundary(cut) {
        cut -= 1;
    }
    Cow::Owned(format!("{}{NOTE}", &text[..cut]))
}

fn grep_output(
    pattern: &str,
    mut hits: Vec<GrepMatch>,
    max_matches: usize,
    mut truncated: bool,
) -> ToolOutput {
    let count_capped = hits.len() > max_matches;
    hits.truncate(max_matches);
    let total_matches = hits.len();
    let file_count = hits
        .iter()
        .map(|m| m.path.as_str())
        .collect::<HashSet<_>>()
        .len();
    let label = bounded_text(pattern, LABEL_BYTES);
    truncated |= count_capped || matches!(label, Cow::Owned(_));

    // Reserve metadata, notes, the short card preview, and a no-hit label.
    // A byte of input (e.g. NUL) can expand to six JSON bytes. The fixed
    // allowance covers keys, counters, row/cap notes, and the outer object.
    let mut remaining = GREP_OUTPUT_BYTES - 6 * (2 * LABEL_BYTES + CARD_PREVIEW_BYTES) - 1024;
    let mut rows = Vec::new();
    let mut summary = String::new();
    for mut hit in hits {
        if hit.path.len() > remaining / 2 {
            break; // Don't allocate or return a made-up, shortened file path.
        }
        // Host implementations other than LocalWorkspacePort can return full lines.
        if let Cow::Owned(line) = GrepMatch::preview(&hit.line_text) {
            hit.line_text = line;
            truncated = true;
        }
        let row_bytes = serde_json::to_vec(&hit)
            .expect("GrepMatch has only strings and u64")
            .len()
            + 1;
        if row_bytes > remaining / 2 {
            break;
        }
        remaining -= 2 * row_bytes;
        if !summary.is_empty() {
            summary.push('\n');
        }
        write!(
            summary,
            "{}:{}: {}",
            hit.path, hit.line_number, hit.line_text
        )
        .expect("writing to String cannot fail");
        rows.push(hit);
    }
    let shown = rows.len();
    if total_matches == 0 {
        summary = format!("No matches for `{label}`.");
    } else if shown < total_matches {
        if shown != 0 {
            summary.push('\n');
        }
        summary.push_str(&format!(
            "... (output byte limit; showing {shown} of {total_matches} matches)"
        ));
        truncated = true;
    }
    if count_capped {
        summary.push_str(&format!("\n... (capped at {max_matches} matches)"));
    }

    // Older cards consume result; keep it verbatim for small outputs only.
    let card = bounded_text(&summary, CARD_PREVIEW_BYTES);
    truncated |= matches!(card, Cow::Owned(_));
    let structured = json!({
        "pattern": label,
        "matches": rows,
        "file_count": file_count,
        "total_matches": total_matches,
        "shown_matches": shown,
        "truncated": truncated,
        "result": card,
    });
    ToolOutput {
        content_for_llm: summary,
        structured_result: Some(structured),
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flint_kernel::{HostPorts, KernelConfig};
    use std::sync::Arc;
    use tokio_util::sync::CancellationToken;

    fn test_ctx(root: &std::path::Path) -> ToolCtx {
        let mut cfg = KernelConfig::default();
        cfg.workdir = root.to_owned();
        ToolCtx {
            session_id: "sess-grep-test".into(),
            session_dir: root.join("sess"),
            turn_id: "turn-1".into(),
            call_id: "call-1".into(),
            config: Arc::new(cfg),
            ports: HostPorts::local_default(root),
            cancel: CancellationToken::new(),
        }
    }

    #[tokio::test]
    async fn glob_rejects_absolute_patterns_before_workspace_access() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = test_ctx(&dir.path().join("missing"));
        for pattern in [
            "/tmp/**/*.rs",
            r"C:\repo\*.rs",
            "d:/repo/**/*.rs",
            r"\\server\share\*.rs",
            r"\rooted\*.rs",
            r"\\?\C:\repo\*.rs",
        ] {
            let result = GlobTool
                .execute(json!({"pattern": pattern}), &ctx, flint_kernel::noop_update_sink())
                .await;
            assert!(matches!(result, Err(ToolError::InvalidInput(message))
                if message.contains("`path`") && message.contains("relative")), "{pattern}");
        }
    }

    #[tokio::test]
    async fn glob_path_scopes_matching_and_keeps_workspace_relative_results() {
        let schema = GlobTool.input_schema();
        assert_eq!(schema["properties"]["path"]["type"], "string");
        assert_eq!(schema["required"], json!(["pattern"]));
        let dir = tempfile::tempdir().unwrap();
        let ctx = test_ctx(dir.path());
        for name in [".hidden", "other"] {
            let nested = dir.path().join(name).join("src");
            std::fs::create_dir_all(&nested).unwrap();
            std::fs::write(nested.join("lib.rs"), "needle").unwrap();
        }
        for path in [PathBuf::from(".hidden"), dir.path().join(".hidden")] {
            let out = GlobTool
                .execute(
                    json!({"pattern": "src/*.rs", "path": path}),
                    &ctx,
                    flint_kernel::noop_update_sink(),
                )
                .await
                .unwrap();
            assert_eq!(out.structured_result.unwrap()["matches"], json!([".hidden/src/lib.rs"]));
        }
    }

    #[tokio::test]
    async fn glob_explicit_path_requires_read_authority_and_respects_policy() {
        use flint_kernel::config::BashPermissionPolicy::{AlwaysAsk, AutoApprove, Smart};
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("repo");
        let outside = dir.path().join("repo-other");
        std::fs::create_dir(&root).unwrap();
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(outside.join("outside.rs"), "").unwrap();
        let mut ctx = test_ctx(&root);
        let args = json!({"pattern":"*.rs", "path":outside});
        assert_eq!(GlobTool.permission_intents(&args, &ctx), vec![
            PermissionIntent::ReadPath { path: outside.to_string_lossy().into_owned() }
        ]);
        for policy in [Smart, AlwaysAsk] {
            Arc::make_mut(&mut ctx.config).permission_policy = policy;
            for path in [json!(outside), json!("../repo-other"), json!(""), json!(false), Value::Null] {
                assert!(GlobTool.execute(json!({"pattern":"*.rs", "path":path}), &ctx,
                    flint_kernel::noop_update_sink()).await.is_err());
            }
        }
        Arc::make_mut(&mut ctx.config).permission_policy = AutoApprove;
        let out = GlobTool.execute(args, &ctx, flint_kernel::noop_update_sink()).await.unwrap();
        assert!(out.content_for_llm.contains("outside.rs"));
    }

    fn wire_bytes(out: &ToolOutput) -> usize {
        serde_json::to_vec(&json!({
            "content_for_llm": out.content_for_llm,
            "structured_result": out.structured_result,
        }))
        .unwrap()
        .len()
    }

    #[tokio::test]
    async fn grep_two_minified_200_kib_records_searches_full_lines_and_persists_under_10_kib() {
        let dir = tempfile::tempdir().unwrap();
        let text = format!("{}hit_at_end\r\n", "🦀".repeat(50 * 1024));
        std::fs::write(dir.path().join("big.jsonl"), text.repeat(2)).unwrap();
        let out = GrepTool
            .execute(
                json!({ "pattern":"hit_at_end", "max_matches":2 }),
                &test_ctx(dir.path()),
                flint_kernel::noop_update_sink(),
            )
            .await
            .unwrap();
        let bytes = wire_bytes(&out);
        eprintln!(
            "two 200 KiB Grep hits: {bytes} bytes including escaped LLM and structured output"
        );
        assert!(bytes < 10 * 1024);
        let data = out.structured_result.unwrap();
        assert_eq!(data["truncated"], true);
        assert_eq!(data["total_matches"], 2);
        assert_eq!(data["file_count"], 1);
        let hits = data["matches"].as_array().unwrap();
        assert_eq!(hits.len(), 2);
        for (index, hit) in hits.iter().enumerate() {
            assert_eq!(hit["lineNumber"], index + 1);
            let line = hit["lineText"].as_str().unwrap();
            assert_eq!(line.chars().count(), 500);
            assert!(line.ends_with("… [line truncated]"));
        }
        assert!(data["result"].as_str().unwrap().len() <= CARD_PREVIEW_BYTES);
        assert_ne!(data["result"], out.content_for_llm);
    }

    #[test]
    fn grep_budget_counts_json_escapes_and_bounds_raw_host_results_and_labels() {
        let hits = (0..180)
            .map(|i| GrepMatch {
                path: format!("dir/\\file\"{i}"),
                line_number: i + 1,
                line_text: "\0\\\"\t😀".repeat(500),
            })
            .collect();
        let pattern = "\0".repeat(200 * 1024);
        let out = grep_output(&pattern, hits, 500, false);
        assert!(wire_bytes(&out) <= GREP_OUTPUT_BYTES);
        let data = out.structured_result.unwrap();
        assert_eq!(data["truncated"], true);
        assert_eq!(data["total_matches"], 180);
        let rows = data["matches"].as_array().unwrap();
        assert!(!rows.is_empty() && rows.len() < 180);
        assert_eq!(data["shown_matches"], rows.len());
        assert!(rows
            .iter()
            .all(|m| m["lineText"].as_str().unwrap().chars().count() <= 500));
        assert!(out.content_for_llm.contains("output byte limit"));
        assert!(data["result"].as_str().unwrap().len() <= CARD_PREVIEW_BYTES);
        assert!(data["pattern"].as_str().unwrap().len() <= LABEL_BYTES);

        let oversized = GrepMatch {
            path: "x".repeat(GREP_OUTPUT_BYTES),
            line_text: "hit".into(),
            line_number: 1,
        };
        let out = grep_output(&pattern, vec![oversized], 500, false);
        assert!(wire_bytes(&out) <= GREP_OUTPUT_BYTES);
        assert!(out.content_for_llm.contains("showing 0 of 1 matches"));
        assert_eq!(out.structured_result.unwrap()["truncated"], true);
        let empty = grep_output(&pattern, vec![], 500, false);
        assert!(wire_bytes(&empty) <= GREP_OUTPUT_BYTES);
        assert!(empty.content_for_llm.contains("No matches"));
    }

    #[test]
    fn grep_marks_match_limit_only_when_lookahead_finds_an_extra_row() {
        let hit = GrepMatch {
            path: "a".into(),
            line_number: 1,
            line_text: "needle".into(),
        };
        let exact = grep_output("needle", vec![hit.clone()], 1, false);
        assert_eq!(exact.structured_result.unwrap()["truncated"], false);
        let capped = grep_output("needle", vec![hit.clone(), hit], 1, false);
        assert!(capped.content_for_llm.contains("capped at 1"));
        assert_eq!(capped.structured_result.unwrap()["truncated"], true);
    }

    #[tokio::test]
    async fn grep_tool_structured_result_includes_counts_and_formatted_summary() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "alpha\nneedle one\n").unwrap();
        std::fs::write(dir.path().join("b.txt"), "needle two\nneedle three\n").unwrap();

        let ctx = test_ctx(dir.path());

        let out = GrepTool
            .execute(
                json!({ "pattern": "needle" }),
                &ctx,
                flint_kernel::noop_update_sink(),
            )
            .await
            .unwrap();

        let structured = out.structured_result.expect("structured_result");
        assert_eq!(structured["pattern"], "needle");
        assert_eq!(structured["truncated"], false);
        assert_eq!(structured["result"], out.content_for_llm);
        assert_eq!(structured["file_count"], 2);
        assert_eq!(structured["total_matches"], 3);
        assert!(structured["result"]
            .as_str()
            .is_some_and(|s| s.contains("needle one") && s.contains("needle three")));
        assert_eq!(structured["matches"].as_array().unwrap().len(), 3);
    }
}
