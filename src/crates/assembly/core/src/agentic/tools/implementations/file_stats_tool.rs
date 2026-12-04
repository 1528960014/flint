//! FileStats tool implementation
//!
//! Aggregates directory/file counts, byte totals, and top-N largest files without
//! reading regular file contents. Includes hidden files (e.g. `.github`, `.env`)
//! by default so exploration does not miss hidden workspace configuration or
//! resort to ad-hoc shell scripts.

use crate::agentic::tools::framework::{
    Tool, ToolRenderOptions, ToolResult, ToolUseContext, ValidationResult,
};
use crate::agentic::tools::workspace_paths::is_openbitfun_tool_uri;
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use async_trait::async_trait;
use serde_json::{json, Value};
use std::path::Path;
use tool_runtime::fs::file_stats::{
    collect_workspace_file_stats, FileStatsOptions, DEFAULT_DEADLINE, DEFAULT_SCAN_LIMIT,
    MAX_TOP_N,
};
use tool_runtime::fs::listing::WalkPolicy;

/// FileStats tool - read-only directory & file inventory statistics
pub struct FileStatsTool;

impl Default for FileStatsTool {
    fn default() -> Self {
        Self::new()
    }
}

impl FileStatsTool {
    pub fn new() -> Self {
        Self
    }

    fn parse_options<'a>(&self, input: &'a Value) -> Result<FileStatsOptions<'a>, &'static str> {
        let hidden = match input.get("hidden") {
            None => true,
            Some(value) => value.as_bool().ok_or("hidden must be a boolean")?,
        };
        let no_ignore = match input.get("no_ignore") {
            None => false,
            Some(value) => value.as_bool().ok_or("no_ignore must be a boolean")?,
        };
        let max_depth = match input.get("max_depth") {
            None => None,
            Some(value) => Some(
                value
                    .as_u64()
                    .and_then(|depth| usize::try_from(depth).ok())
                    .filter(|depth| *depth <= 4096)
                    .ok_or("max_depth must be an integer between 0 and 4096")?,
            ),
        };
        let glob = match input.get("glob") {
            None => None,
            Some(value) => Some(value.as_str().ok_or("glob must be a string")?),
        };
        let top_n = match input.get("top_n") {
            None => 20,
            Some(value) => value
                .as_u64()
                .and_then(|n| usize::try_from(n).ok())
                .filter(|n| *n <= MAX_TOP_N)
                .ok_or("top_n must be an integer between 0 and 100")?,
        };
        Ok(FileStatsOptions {
            policy: WalkPolicy {
                hidden,
                no_ignore,
                max_depth,
            },
            glob,
            top_n,
            scan_limit: DEFAULT_SCAN_LIMIT,
            deadline: DEFAULT_DEADLINE,
        })
    }
}

#[async_trait]
impl Tool for FileStatsTool {
    fn name(&self) -> &str {
        "FileStats"
    }

    async fn description(&self) -> OpenBitFunResult<String> {
        Ok(r#"Computes read-only directory and file inventory statistics (file/directory/symlink counts, total byte size, and top largest files) without reading file contents.

Usage:
- Includes hidden dotfiles and directories (such as `.github`, `.env`, `.vscode`) by default (`hidden: true`)
- Honors `.gitignore` by default; pass `no_ignore: true` to count ignored paths as well
- Use this tool instead of writing shell scripts or calling `LS` repeatedly when answering workspace composition, file count, or size ranking questions
- Bounded by scan limit and deadline with explicit coverage completeness reporting"#
            .to_string())
    }

    fn short_description(&self) -> String {
        "Count files, directories, total bytes, and top largest files in a workspace path."
            .to_string()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "path": {
                    "type": "string",
                    "description": "Directory or file path inside the workspace (relative or absolute). Defaults to workspace root when set to '.'."
                },
                "hidden": {
                    "type": "boolean",
                    "description": "Include hidden dotfiles and hidden directories (e.g. .github, .env). Defaults to true."
                },
                "no_ignore": {
                    "type": "boolean",
                    "description": "Include gitignored directories and files. Defaults to false."
                },
                "max_depth": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": 4096,
                    "description": "Maximum traversal depth."
                },
                "glob": {
                    "type": "string",
                    "description": "Optional glob filter applied to relative file paths."
                },
                "top_n": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": 100,
                    "description": "Number of largest files to return (0-100). Defaults to 20."
                }
            },
            "required": ["path"],
            "additionalProperties": false
        })
    }

    fn output_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "path": {"type": "string"},
                "file_count": {"type": "integer"},
                "directory_count": {"type": "integer"},
                "symlink_count": {"type": "integer"},
                "other_count": {"type": "integer"},
                "known_size_files": {"type": "integer"},
                "total_size_bytes": {"type": ["string", "null"]},
                "omitted_files": {"type": ["integer", "null"]},
                "ranking_complete": {"type": "boolean"},
                "top_files": {"type": "array"},
                "coverage": {"type": "object"}
            },
            "required": [
                "path",
                "file_count",
                "directory_count",
                "symlink_count",
                "other_count",
                "known_size_files",
                "ranking_complete",
                "top_files",
                "coverage"
            ],
            "additionalProperties": false
        })
    }

    fn is_readonly(&self) -> bool {
        true
    }

    fn is_concurrency_safe(&self, _input: Option<&Value>) -> bool {
        true
    }

    async fn validate_input(
        &self,
        input: &Value,
        context: Option<&ToolUseContext>,
    ) -> ValidationResult {
        if let Err(message) = self.parse_options(input) {
            return ValidationResult {
                result: false,
                message: Some(message.to_string()),
                error_code: Some(400),
                meta: None,
            };
        }
        let Some(path) = input.get("path").and_then(|v| v.as_str()) else {
            return ValidationResult {
                result: false,
                message: Some("path is required".to_string()),
                error_code: Some(400),
                meta: None,
            };
        };
        if path.is_empty() {
            return ValidationResult {
                result: false,
                message: Some("path cannot be empty".to_string()),
                error_code: Some(400),
                meta: None,
            };
        }

        let resolved = match context.map(|ctx| ctx.resolve_tool_path(path)) {
            Some(Ok(value)) => value,
            Some(Err(err)) => {
                return ValidationResult {
                    result: false,
                    message: Some(err.to_string()),
                    error_code: Some(400),
                    meta: None,
                };
            }
            None => {
                if is_openbitfun_tool_uri(path) {
                    return ValidationResult {
                        result: false,
                        message: Some(
                            "Tool context is required to resolve Flint URIs".to_string(),
                        ),
                        error_code: Some(400),
                        meta: None,
                    };
                }
                let local_path = Path::new(path);
                if !local_path.is_absolute() {
                    return ValidationResult {
                        result: false,
                        message: Some(format!("path must be an absolute path, got: {path}")),
                        error_code: Some(400),
                        meta: None,
                    };
                }
                if !local_path.exists() {
                    return ValidationResult {
                        result: false,
                        message: Some(format!("Path does not exist: {path}")),
                        error_code: Some(404),
                        meta: None,
                    };
                }
                return ValidationResult {
                    result: true,
                    message: None,
                    error_code: None,
                    meta: None,
                };
            }
        };

        if let Some(context) = context {
            let validation = match context.file_system_for_path(&resolved) {
                Ok(fs) => fs.path_kind_no_follow(&resolved.resolved_path).await,
                Err(error) => {
                    return ValidationResult {
                        result: false,
                        message: Some(error.to_string()),
                        error_code: Some(400),
                        meta: None,
                    };
                }
            };
            if !matches!(validation, Ok(Some(_))) {
                return ValidationResult {
                    result: false,
                    message: Some(match validation {
                        Err(error) => error.to_string(),
                        Ok(None) => format!("Path does not exist: {}", resolved.logical_path),
                        Ok(Some(_)) => unreachable!(),
                    }),
                    error_code: Some(400),
                    meta: None,
                };
            }
        }

        ValidationResult {
            result: true,
            message: None,
            error_code: None,
            meta: None,
        }
    }

    fn render_tool_use_message(&self, input: &Value, options: &ToolRenderOptions) -> String {
        if let Some(path) = input.get("path").and_then(|v| v.as_str()) {
            if options.verbose {
                format!("Collecting file statistics for: {path}")
            } else {
                format!("FileStats {path}")
            }
        } else {
            "Collecting file statistics".to_string()
        }
    }

    async fn call_impl(
        &self,
        input: &Value,
        context: &ToolUseContext,
    ) -> OpenBitFunResult<Vec<ToolResult>> {
        let path = input
            .get("path")
            .and_then(|v| v.as_str())
            .ok_or_else(|| OpenBitFunError::tool("path is required".to_string()))?;
        let options = self.parse_options(input).map_err(OpenBitFunError::tool)?;
        let resolved = context.resolve_tool_path(path)?;
        let fs = context.file_system_for_path(&resolved)?;
        let report = collect_workspace_file_stats(fs.as_ref(), &resolved.resolved_path, options)
            .await
            .map_err(OpenBitFunError::tool)?;

        let mut summary = format!(
            "Path: {}\nFiles: {} | Directories: {} | Symlinks: {} | Scanned: {} | Complete: {}",
            resolved.logical_path,
            report.file_count,
            report.directory_count,
            report.symlink_count,
            report.coverage.scanned_entries,
            report.coverage.complete
        );
        if let Some(total_bytes) = &report.total_size_bytes {
            summary.push_str(&format!("\nTotal size: {total_bytes} bytes"));
        }
        if !report.top_files.is_empty() {
            summary.push_str("\nTop files:");
            for entry in &report.top_files {
                let size_label = entry
                    .size_bytes
                    .map(|size| format!("{size} bytes"))
                    .unwrap_or_else(|| "unknown size".to_string());
                summary.push_str(&format!("\n- {} ({size_label})", entry.path));
            }
        }
        if let Some(omitted) = report.omitted_files {
            if omitted > 0 {
                summary.push_str(&format!("\n({omitted} additional files not listed)"));
            }
        }

        let data = json!({
            "path": resolved.logical_path,
            "file_count": report.file_count,
            "directory_count": report.directory_count,
            "symlink_count": report.symlink_count,
            "other_count": report.other_count,
            "known_size_files": report.known_size_files,
            "total_size_bytes": report.total_size_bytes,
            "omitted_files": report.omitted_files,
            "ranking_complete": report.ranking_complete,
            "top_files": report.top_files,
            "coverage": report.coverage,
        });

        Ok(vec![ToolResult::Result {
            data,
            result_for_assistant: Some(summary),
            image_attachments: None,
        }])
    }
}
