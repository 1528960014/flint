//! Bounded parallel UTF-8 file prefix reader exposed both as a `KernelTool` and as direct helpers.

use async_trait::async_trait;
use serde_json::Value;

use flint_kernel::{KernelTool, ToolCtx, ToolError, ToolOutput, ToolUpdateSink};

pub use super::read_files_core::{parse, run, spec, NAME};

/// Bounded parallel read-only file prefix `KernelTool` (up to 8 files, 4 concurrent, 4 KiB each).
#[derive(Default)]
pub struct ReadFilesTool;

impl ReadFilesTool {
    pub fn new() -> Self {
        Self
    }
}

#[async_trait]
impl KernelTool for ReadFilesTool {
    fn name(&self) -> &str {
        NAME
    }

    fn description(&self) -> String {
        spec()
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or("Read independent UTF-8 file prefixes in parallel.")
            .to_string()
    }

    fn input_schema(&self) -> Value {
        spec()
            .get("parameters")
            .cloned()
            .unwrap_or_else(|| serde_json::json!({ "type": "object" }))
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        true
    }

    fn transient_retry_safe(&self, _input: &Value) -> bool {
        true
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let paths = parse(&input).map_err(|msg| ToolError::InvalidInput(msg.to_string()))?;
        let Some(result) = run(ctx.config.workdir.clone(), paths, &ctx.cancel).await else {
            return Err(ToolError::Cancelled);
        };
        Ok(ToolOutput {
            content_for_llm: serde_json::to_string(&result).unwrap_or_default(),
            structured_result: Some(result),
            images: Vec::new(),
            output_path: None,
            is_error: false,
        })
    }
}
