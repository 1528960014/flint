//! Workspace-transparent search `KernelTool`s (`Glob`, `Grep`) over `WorkspacePort`.

use std::collections::HashSet;
use std::path::PathBuf;

use async_trait::async_trait;
use serde_json::{json, Value};

use flint_kernel::{KernelTool, ToolCtx, ToolError, ToolOutput, ToolUpdateSink};

// ---------------------------------------------------------------------------------------------
// Glob
// ---------------------------------------------------------------------------------------------

#[derive(Default)]
pub struct GlobTool;

#[async_trait]
impl KernelTool for GlobTool {
    fn name(&self) -> &str {
        "Glob"
    }

    fn description(&self) -> String {
        "Find files in the workspace matching a glob pattern (e.g. `**/*.rs`, `src/**/*.tsx`). Respects `.gitignore`.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "pattern": { "type": "string", "description": "Glob pattern relative to workspace root." },
                "max_results": { "type": "integer", "minimum": 1, "maximum": 1000, "description": "Maximum paths to return (default 200)." }
            },
            "required": ["pattern"],
            "additionalProperties": false
        })
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        true
    }

    fn display_description(&self, input: &Value) -> String {
        let pat = input.get("pattern").and_then(Value::as_str).unwrap_or("*");
        format!("Find files matching {pat}")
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
        let max_results = input
            .get("max_results")
            .and_then(Value::as_u64)
            .map(|v| (v as usize).clamp(1, 1000))
            .unwrap_or(200);

        let files = ctx
            .ports
            .workspace
            .glob(pattern, max_results)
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

    fn display_description(&self, input: &Value) -> String {
        let pat = input.get("pattern").and_then(Value::as_str).unwrap_or("");
        format!("Search for `{pat}`")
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

        let matches = ctx
            .ports
            .workspace
            .grep(pattern, subdir.as_deref(), max_matches)
            .await
            .map_err(|e| ToolError::Execution(format!("Grep `{pattern}`: {e}")))?;

        let file_count = matches
            .iter()
            .map(|m| m.path.as_str())
            .collect::<HashSet<_>>()
            .len();
        let total_matches = matches.len();
        let summary = if matches.is_empty() {
            format!("No matches for `{pattern}`.")
        } else {
            let mut lines: Vec<String> = matches
                .iter()
                .map(|m| format!("{}:{}: {}", m.path, m.line_number, m.line_text))
                .collect();
            if matches.len() >= max_matches {
                lines.push(format!("... (capped at {max_matches} matches)"));
            }
            lines.join("\n")
        };

        Ok(ToolOutput {
            content_for_llm: summary.clone(),
            structured_result: Some(json!({
                "pattern": pattern,
                "matches": matches,
                "file_count": file_count,
                "total_matches": total_matches,
                "result": summary,
            })),
            ..Default::default()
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
    async fn grep_tool_structured_result_includes_counts_and_formatted_summary() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.txt"), "alpha\nneedle one\n").unwrap();
        std::fs::write(dir.path().join("b.txt"), "needle two\nneedle three\n").unwrap();

        let mut cfg = KernelConfig::default();
        cfg.workdir = dir.path().to_path_buf();
        let ctx = ToolCtx {
            session_id: "sess-grep-test".into(),
            session_dir: dir.path().join("sess"),
            turn_id: "turn-1".into(),
            call_id: "call-1".into(),
            config: Arc::new(cfg),
            ports: HostPorts::local_default(dir.path()),
            cancel: CancellationToken::new(),
        };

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
        assert_eq!(structured["file_count"], 2);
        assert_eq!(structured["total_matches"], 3);
        assert!(structured["result"]
            .as_str()
            .is_some_and(|s| s.contains("needle one") && s.contains("needle three")));
        assert_eq!(structured["matches"].as_array().unwrap().len(), 3);
    }
}
