//! Workspace-transparent filesystem `KernelTool`s (`Read`, `Edit`, `Write`, `Delete`, `Ls`, `FileStats`).
//!
//! Every tool routes exclusively through `ctx.ports.workspace` (`WorkspacePort`), so local
//! workspaces and remote SSH workspaces work identically with zero remote binary installation.

use std::path::PathBuf;

use async_trait::async_trait;
use serde_json::{json, Value};
use similar::TextDiff;

use flint_kernel::transcript::{sha256_hex, truncate_middle};
use flint_kernel::{
    KernelTool, PermissionIntent, ToolCtx, ToolError, ToolOutput, ToolUpdateSink,
};

const DEFAULT_READ_LIMIT_LINES: usize = 800;
const MAX_READ_CHARS: usize = 48_000;

fn required_path(input: &Value, tool_name: &str) -> Result<String, ToolError> {
    input
        .get("path")
        .or_else(|| input.get("file_path"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .ok_or_else(|| ToolError::InvalidInput(format!("{tool_name} requires a non-empty `path`")))
}

// ---------------------------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------------------------

#[derive(Default)]
pub struct ReadTool;

#[async_trait]
impl KernelTool for ReadTool {
    fn name(&self) -> &str {
        "Read"
    }

    fn description(&self) -> String {
        "Read a UTF-8 text file from the workspace with optional 1-based line range (`start_line`, `end_line` or `offset`/`limit`). Returns line-numbered content.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "Workspace-relative or absolute file path." },
                "start_line": { "type": "integer", "minimum": 1, "description": "Optional 1-based start line (inclusive)." },
                "end_line": { "type": "integer", "minimum": 1, "description": "Optional 1-based end line (inclusive)." },
                "limit": { "type": "integer", "minimum": 1, "description": "Optional max lines to read (default 800)." }
            },
            "required": ["path"],
            "additionalProperties": false
        })
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        true
    }

    fn display_description(&self, input: &Value) -> String {
        let p = input
            .get("path")
            .or_else(|| input.get("file_path"))
            .and_then(Value::as_str)
            .unwrap_or("file");
        format!("Read {p}")
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let path_str = required_path(&input, "Read")?;
        let bytes = ctx
            .ports
            .workspace
            .read_file(&PathBuf::from(&path_str))
            .await
            .map_err(|e| ToolError::Execution(format!("Read {path_str}: {e}")))?;

        let text = String::from_utf8(bytes)
            .map_err(|_| ToolError::Execution(format!("Read {path_str}: file is not valid UTF-8")))?;
        let lines: Vec<&str> = text.lines().collect();
        let total_lines = lines.len();

        let start_1 = input
            .get("start_line")
            .or_else(|| input.get("offset"))
            .and_then(Value::as_u64)
            .map(|v| (v as usize).max(1))
            .unwrap_or(1);
        let limit = input
            .get("limit")
            .and_then(Value::as_u64)
            .map(|v| (v as usize).clamp(1, 2000))
            .unwrap_or(DEFAULT_READ_LIMIT_LINES);
        let end_1 = input
            .get("end_line")
            .and_then(Value::as_u64)
            .map(|v| (v as usize).max(start_1))
            .unwrap_or_else(|| start_1.saturating_add(limit).saturating_sub(1))
            .min(total_lines.max(1));

        if total_lines == 0 {
            return Ok(ToolOutput {
                content_for_llm: format!("File {path_str} is empty (0 lines)."),
                structured_result: Some(json!({
                    "path": path_str,
                    "total_lines": 0,
                    "start_line": 0,
                    "end_line": 0
                })),
                ..Default::default()
            });
        }

        if start_1 > total_lines {
            return Ok(ToolOutput::error(format!(
                "Read {path_str}: start_line {start_1} exceeds total lines ({total_lines})."
            )));
        }

        let mut body = String::new();
        body.push_str(&format!(
            "Showing lines {start_1}-{end_1} of {total_lines} ({path_str}):\n"
        ));
        for (idx, line) in lines[start_1 - 1..end_1].iter().enumerate() {
            body.push_str(&format!("{}: {}\n", start_1 + idx, line));
        }
        let truncated = truncate_middle(&body, MAX_READ_CHARS, None);

        Ok(ToolOutput {
            content_for_llm: truncated,
            structured_result: Some(json!({
                "path": path_str,
                "total_lines": total_lines,
                "start_line": start_1,
                "end_line": end_1,
            })),
            ..Default::default()
        })
    }
}

// ---------------------------------------------------------------------------------------------
// Edit
// ---------------------------------------------------------------------------------------------

#[derive(Default)]
pub struct EditTool;

#[async_trait]
impl KernelTool for EditTool {
    fn name(&self) -> &str {
        "Edit"
    }

    fn description(&self) -> String {
        "Apply an exact string replacement (`old_string` -> `new_string`) to an existing workspace file. Fails if `old_string` is not found, or if it matches multiple times unless `replace_all: true` is specified. Returns a unified diff.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "Workspace-relative or absolute file path." },
                "old_string": { "type": "string", "description": "Exact existing text to replace." },
                "new_string": { "type": "string", "description": "Replacement text." },
                "replace_all": { "type": "boolean", "description": "Replace every occurrence instead of requiring a unique match (default false)." }
            },
            "required": ["path", "old_string", "new_string"],
            "additionalProperties": false
        })
    }

    fn permission_intents(&self, input: &Value, _ctx: &ToolCtx) -> Vec<PermissionIntent> {
        let path = input
            .get("path")
            .or_else(|| input.get("file_path"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        vec![PermissionIntent::WritePath { path }]
    }

    fn display_description(&self, input: &Value) -> String {
        let p = input
            .get("path")
            .or_else(|| input.get("file_path"))
            .and_then(Value::as_str)
            .unwrap_or("file");
        format!("Edit {p}")
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let path_str = required_path(&input, "Edit")?;
        let old_str = input
            .get("old_string")
            .and_then(Value::as_str)
            .ok_or_else(|| ToolError::InvalidInput("Edit requires `old_string`".into()))?;
        let new_str = input
            .get("new_string")
            .and_then(Value::as_str)
            .ok_or_else(|| ToolError::InvalidInput("Edit requires `new_string`".into()))?;
        let replace_all = input
            .get("replace_all")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        if old_str.is_empty() {
            return Err(ToolError::InvalidInput(
                "Edit `old_string` must not be empty (use Write to create/overwrite files)".into(),
            ));
        }

        let path = PathBuf::from(&path_str);
        let raw_before = ctx
            .ports
            .workspace
            .read_file(&path)
            .await
            .map_err(|e| ToolError::Execution(format!("Edit {path_str}: {e}")))?;
        let before_sha = sha256_hex(&raw_before);
        let before = String::from_utf8(raw_before)
            .map_err(|_| ToolError::Execution(format!("Edit {path_str}: file is not valid UTF-8")))?;

        let occurrences = before.matches(old_str).count();
        if occurrences == 0 {
            return Ok(ToolOutput::error(format!(
                "Edit {path_str}: `old_string` not found in file."
            )));
        }
        if occurrences > 1 && !replace_all {
            return Ok(ToolOutput::error(format!(
                "Edit {path_str}: `old_string` matched {occurrences} locations; provide more surrounding context or set `replace_all: true`."
            )));
        }

        let after = if replace_all {
            before.replace(old_str, new_str)
        } else {
            before.replacen(old_str, new_str, 1)
        };
        let after_bytes = after.as_bytes();
        let after_sha = sha256_hex(after_bytes);

        ctx.ports
            .workspace
            .write_file(&path, after_bytes)
            .await
            .map_err(|e| ToolError::Execution(format!("Edit {path_str}: {e}")))?;

        ctx.ports
            .checkpoints
            .record_file_mutation(
                &ctx.session_id,
                &ctx.turn_id,
                &path,
                Some(&before_sha),
                Some(&after_sha),
            )
            .await;

        let diff = TextDiff::from_lines(&before, &after)
            .unified_diff()
            .context_radius(2)
            .header(&format!("a/{path_str}"), &format!("b/{path_str}"))
            .to_string();

        let (mut added, mut removed) = (0usize, 0usize);
        for line in diff.lines() {
            if line.starts_with('+') && !line.starts_with("+++") {
                added += 1;
            } else if line.starts_with('-') && !line.starts_with("---") {
                removed += 1;
            }
        }

        let summary = format!(
            "Updated {path_str} ({occurrences} replacement(s), +{added}/-{removed} lines).\n{}",
            truncate_middle(&diff, 12_000, None)
        );

        Ok(ToolOutput {
            content_for_llm: summary,
            structured_result: Some(json!({
                "path": path_str,
                "replacements": occurrences,
                "lines_added": added,
                "lines_removed": removed,
                "diff": diff,
            })),
            ..Default::default()
        })
    }
}

// ---------------------------------------------------------------------------------------------
// Write
// ---------------------------------------------------------------------------------------------

#[derive(Default)]
pub struct WriteTool;

#[async_trait]
impl KernelTool for WriteTool {
    fn name(&self) -> &str {
        "Write"
    }

    fn description(&self) -> String {
        "Create a new file or overwrite an existing file in the workspace with UTF-8 content. Parent directories are created automatically.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "Workspace-relative or absolute file path." },
                "content": { "type": "string", "description": "Full UTF-8 file contents to write." }
            },
            "required": ["path", "content"],
            "additionalProperties": false
        })
    }

    fn permission_intents(&self, input: &Value, _ctx: &ToolCtx) -> Vec<PermissionIntent> {
        let path = input
            .get("path")
            .or_else(|| input.get("file_path"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        vec![PermissionIntent::WritePath { path }]
    }

    fn display_description(&self, input: &Value) -> String {
        let p = input
            .get("path")
            .or_else(|| input.get("file_path"))
            .and_then(Value::as_str)
            .unwrap_or("file");
        format!("Write {p}")
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let path_str = required_path(&input, "Write")?;
        let content = input
            .get("content")
            .and_then(Value::as_str)
            .ok_or_else(|| ToolError::InvalidInput("Write requires `content`".into()))?;

        let path = PathBuf::from(&path_str);
        let before_sha = ctx
            .ports
            .workspace
            .read_file(&path)
            .await
            .ok()
            .map(|b| sha256_hex(&b));

        let bytes = content.as_bytes();
        let after_sha = sha256_hex(bytes);
        ctx.ports
            .workspace
            .write_file(&path, bytes)
            .await
            .map_err(|e| ToolError::Execution(format!("Write {path_str}: {e}")))?;

        ctx.ports
            .checkpoints
            .record_file_mutation(
                &ctx.session_id,
                &ctx.turn_id,
                &path,
                before_sha.as_deref(),
                Some(&after_sha),
            )
            .await;

        let line_count = content.lines().count();
        let action = if before_sha.is_some() {
            "Overwrote"
        } else {
            "Created"
        };
        Ok(ToolOutput {
            content_for_llm: format!("{action} {path_str} ({line_count} lines, {} bytes).", bytes.len()),
            structured_result: Some(json!({
                "path": path_str,
                "created": before_sha.is_none(),
                "lines": line_count,
                "bytes": bytes.len(),
            })),
            ..Default::default()
        })
    }
}

// ---------------------------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------------------------

#[derive(Default)]
pub struct DeleteTool;

#[async_trait]
impl KernelTool for DeleteTool {
    fn name(&self) -> &str {
        "Delete"
    }

    fn description(&self) -> String {
        "Delete a file from the workspace.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "Workspace-relative or absolute file path to delete." }
            },
            "required": ["path"],
            "additionalProperties": false
        })
    }

    fn permission_intents(&self, input: &Value, _ctx: &ToolCtx) -> Vec<PermissionIntent> {
        let path = input
            .get("path")
            .or_else(|| input.get("file_path"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        vec![PermissionIntent::DeletePath { path }]
    }

    fn display_description(&self, input: &Value) -> String {
        let p = input
            .get("path")
            .or_else(|| input.get("file_path"))
            .and_then(Value::as_str)
            .unwrap_or("file");
        format!("Delete {p}")
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let path_str = required_path(&input, "Delete")?;
        let path = PathBuf::from(&path_str);
        let before_sha = ctx
            .ports
            .workspace
            .read_file(&path)
            .await
            .ok()
            .map(|b| sha256_hex(&b));

        ctx.ports
            .workspace
            .remove_file(&path)
            .await
            .map_err(|e| ToolError::Execution(format!("Delete {path_str}: {e}")))?;

        ctx.ports
            .checkpoints
            .record_file_mutation(
                &ctx.session_id,
                &ctx.turn_id,
                &path,
                before_sha.as_deref(),
                None,
            )
            .await;

        Ok(ToolOutput {
            content_for_llm: format!("Deleted {path_str}."),
            structured_result: Some(json!({ "path": path_str, "deleted": true })),
            ..Default::default()
        })
    }
}

// ---------------------------------------------------------------------------------------------
// Ls & FileStats
// ---------------------------------------------------------------------------------------------

#[derive(Default)]
pub struct LsTool;

#[async_trait]
impl KernelTool for LsTool {
    fn name(&self) -> &str {
        "Ls"
    }

    fn description(&self) -> String {
        "List files and subdirectories inside a workspace directory.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "Directory path (defaults to workspace root `.`)." }
            },
            "additionalProperties": false
        })
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        true
    }

    fn display_description(&self, input: &Value) -> String {
        let p = input.get("path").and_then(Value::as_str).unwrap_or(".");
        format!("List {p}")
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let path_str = input
            .get("path")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(".");
        let entries = ctx
            .ports
            .workspace
            .read_dir(&PathBuf::from(path_str))
            .await
            .map_err(|e| ToolError::Execution(format!("Ls {path_str}: {e}")))?;

        let mut lines = Vec::with_capacity(entries.len());
        for ent in &entries {
            if ent.is_dir {
                lines.push(format!("{}/", ent.name));
            } else {
                lines.push(format!("{} ({} B)", ent.name, ent.size_bytes));
            }
        }
        Ok(ToolOutput {
            content_for_llm: if lines.is_empty() {
                format!("{path_str} is empty.")
            } else {
                lines.join("\n")
            },
            structured_result: Some(json!({ "path": path_str, "entries": entries })),
            ..Default::default()
        })
    }
}

#[derive(Default)]
pub struct FileStatsTool;

#[async_trait]
impl KernelTool for FileStatsTool {
    fn name(&self) -> &str {
        "FileStats"
    }

    fn description(&self) -> String {
        "Inspect file or directory metadata (existence, kind, byte size).".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "Workspace-relative or absolute path." }
            },
            "required": ["path"],
            "additionalProperties": false
        })
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        true
    }

    fn display_description(&self, input: &Value) -> String {
        let p = input.get("path").and_then(Value::as_str).unwrap_or("path");
        format!("Stat {p}")
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let path_str = required_path(&input, "FileStats")?;
        let st = ctx
            .ports
            .workspace
            .stat(&PathBuf::from(&path_str))
            .await
            .map_err(|e| ToolError::Execution(format!("FileStats {path_str}: {e}")))?;

        let summary = if !st.exists {
            format!("{path_str}: does not exist")
        } else if st.is_dir {
            format!("{path_str}: directory")
        } else {
            format!("{path_str}: file ({} bytes)", st.size_bytes)
        };
        Ok(ToolOutput {
            content_for_llm: summary,
            structured_result: Some(json!({ "path": path_str, "stat": st })),
            ..Default::default()
        })
    }
}
