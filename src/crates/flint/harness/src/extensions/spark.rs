//! In-process `SparkExtension` connecting `flint-kernel` directly to `flint-spark-runtime`.
//!
//! Registers `ListSparks`, `InitSpark`, and `FinalizeSpark` as `ToolExposure::Deferred` tools
//! so Spark creation/publishing runs with zero IPC overhead and zero eager prompt-cache bloat.

use std::sync::Arc;

use async_trait::async_trait;
use flint_kernel::{
    ExtensionMountCtx, KernelExtension, KernelTool, PermissionIntent, ToolCtx, ToolError,
    ToolExposure, ToolOutput, ToolUpdate, ToolUpdateSink,
};
use flint_spark_runtime::{
    try_get_global_spark_manager, SparkCreateInput, SparkManager, SparkPermissions, SparkSource,
    SparkUpdatePatch,
};
use serde_json::{json, Value};

fn resolve_manager(override_mgr: &Option<Arc<SparkManager>>) -> Result<Arc<SparkManager>, ToolError> {
    if let Some(m) = override_mgr {
        return Ok(Arc::clone(m));
    }
    try_get_global_spark_manager().ok_or_else(|| {
        ToolError::Execution("SparkManager is not initialized in this runtime".to_string())
    })
}

struct ListSparksTool {
    manager: Option<Arc<SparkManager>>,
}

#[async_trait]
impl KernelTool for ListSparksTool {
    fn name(&self) -> &str {
        "ListSparks"
    }

    fn description(&self) -> String {
        "List installed Sparks (metadata, IDs, versions, and categories) in Flint Spark runtime.".into()
    }

    fn input_schema(&self) -> Value {
        json!({ "type": "object", "properties": {}, "additionalProperties": false })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Deferred
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        true
    }

    async fn execute(
        &self,
        _input: Value,
        _ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let mgr = resolve_manager(&self.manager)?;
        let list = mgr
            .list()
            .await
            .map_err(|e| ToolError::Execution(format!("ListSparks failed: {e}")))?;
        let payload = serde_json::to_value(&list).unwrap_or_else(|_| json!([]));
        Ok(ToolOutput {
            content_for_llm: serde_json::to_string_pretty(&payload).unwrap_or_default(),
            structured_result: Some(payload),
            ..Default::default()
        })
    }
}

struct InitSparkTool {
    manager: Option<Arc<SparkManager>>,
}

#[async_trait]
impl KernelTool for InitSparkTool {
    fn name(&self) -> &str {
        "InitSpark"
    }

    fn description(&self) -> String {
        "Create a new Flint Spark micro-app from HTML/CSS/JS sources and compile it directly in the native Spark runtime.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "name": { "type": "string", "description": "Display name of the Spark." },
                "description": { "type": "string", "description": "Short description of what the Spark does." },
                "icon": { "type": "string", "description": "Optional emoji or icon identifier." },
                "category": { "type": "string", "description": "Category label (default `utility`)." },
                "tags": { "type": "array", "items": { "type": "string" } },
                "html": { "type": "string", "description": "HTML body markup." },
                "css": { "type": "string", "description": "CSS stylesheet." },
                "ui_js": { "type": "string", "description": "Browser ESM JavaScript code." },
                "worker_js": { "type": "string", "description": "Optional Node/JS worker script." }
            },
            "required": ["name", "html"],
            "additionalProperties": false
        })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Deferred
    }

    fn permission_intents(&self, input: &Value, _ctx: &ToolCtx) -> Vec<PermissionIntent> {
        let name = input
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("spark")
            .to_string();
        vec![PermissionIntent::Custom {
            action: "init_spark".into(),
            detail: name,
        }]
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let mgr = resolve_manager(&self.manager)?;
        let name = input
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ToolError::InvalidInput("InitSpark requires non-empty `name`".into()))?
            .to_string();
        let description = input
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let icon = input
            .get("icon")
            .and_then(Value::as_str)
            .unwrap_or("sparkles")
            .to_string();
        let category = input
            .get("category")
            .and_then(Value::as_str)
            .unwrap_or("utility")
            .to_string();
        let tags: Vec<String> = input
            .get("tags")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(ToString::to_string)
                    .collect()
            })
            .unwrap_or_default();

        let source = SparkSource {
            html: input
                .get("html")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            css: input
                .get("css")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            ui_js: input
                .get("ui_js")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            esm_dependencies: Vec::new(),
            worker_js: input
                .get("worker_js")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            npm_dependencies: Vec::new(),
        };

        let spark = mgr
            .create_with_input(
                SparkCreateInput {
                    name: name.clone(),
                    description,
                    icon,
                    category,
                    tags,
                    source,
                    permissions: SparkPermissions::default(),
                    ai_context: None,
                    chrome: None,
                },
                Some(&ctx.config.workdir),
            )
            .await
            .map_err(|e| ToolError::Execution(format!("InitSpark failed: {e}")))?;

        let summary = json!({
            "spark_id": spark.id,
            "name": spark.name,
            "version": spark.version,
        });
        on_update(ToolUpdate::StreamChunk(json!({
            "kind": "spark_created",
            "sparkId": spark.id,
            "name": spark.name,
        })));

        Ok(ToolOutput {
            content_for_llm: format!(
                "Created Spark `{}` (id: {}, version: {}).",
                spark.name, spark.id, spark.version
            ),
            structured_result: Some(summary),
            ..Default::default()
        })
    }
}

struct FinalizeSparkTool {
    manager: Option<Arc<SparkManager>>,
}

#[async_trait]
impl KernelTool for FinalizeSparkTool {
    fn name(&self) -> &str {
        "FinalizeSpark"
    }

    fn description(&self) -> String {
        "Update and compile an existing Flint Spark with finalized HTML/CSS/JS sources.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "spark_id": { "type": "string", "description": "Existing Spark ID." },
                "name": { "type": "string" },
                "description": { "type": "string" },
                "html": { "type": "string" },
                "css": { "type": "string" },
                "ui_js": { "type": "string" },
                "worker_js": { "type": "string" }
            },
            "required": ["spark_id"],
            "additionalProperties": false
        })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Deferred
    }

    fn permission_intents(&self, input: &Value, _ctx: &ToolCtx) -> Vec<PermissionIntent> {
        let id = input
            .get("spark_id")
            .and_then(Value::as_str)
            .unwrap_or("spark")
            .to_string();
        vec![PermissionIntent::Custom {
            action: "finalize_spark".into(),
            detail: id,
        }]
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let mgr = resolve_manager(&self.manager)?;
        let spark_id = input
            .get("spark_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ToolError::InvalidInput("FinalizeSpark requires `spark_id`".into()))?;

        let existing = mgr
            .get(spark_id)
            .await
            .map_err(|e| ToolError::Execution(format!("FinalizeSpark load failed: {e}")))?;

        let mut next_source = existing.source.clone();
        let mut source_changed = false;
        if let Some(html) = input.get("html").and_then(Value::as_str) {
            next_source.html = html.to_string();
            source_changed = true;
        }
        if let Some(css) = input.get("css").and_then(Value::as_str) {
            next_source.css = css.to_string();
            source_changed = true;
        }
        if let Some(ui_js) = input.get("ui_js").and_then(Value::as_str) {
            next_source.ui_js = ui_js.to_string();
            source_changed = true;
        }
        if let Some(worker_js) = input.get("worker_js").and_then(Value::as_str) {
            next_source.worker_js = worker_js.to_string();
            source_changed = true;
        }

        let patch = SparkUpdatePatch {
            name: input
                .get("name")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            description: input
                .get("description")
                .and_then(Value::as_str)
                .map(ToString::to_string),
            source: source_changed.then_some(next_source),
            ..Default::default()
        };

        let updated = mgr
            .update_with_patch(spark_id, patch, Some(&ctx.config.workdir))
            .await
            .map_err(|e| ToolError::Execution(format!("FinalizeSpark update failed: {e}")))?;

        on_update(ToolUpdate::StreamChunk(json!({
            "kind": "spark_finalized",
            "sparkId": updated.id,
            "version": updated.version,
        })));

        Ok(ToolOutput {
            content_for_llm: format!(
                "Finalized Spark `{}` (id: {}, version: {}).",
                updated.name, updated.id, updated.version
            ),
            structured_result: Some(json!({
                "spark_id": updated.id,
                "name": updated.name,
                "version": updated.version,
            })),
            ..Default::default()
        })
    }
}

pub struct SparkExtension {
    manager: Option<Arc<SparkManager>>,
}

impl SparkExtension {
    pub fn global() -> Self {
        Self { manager: None }
    }

    pub fn with_manager(manager: Arc<SparkManager>) -> Self {
        Self {
            manager: Some(manager),
        }
    }
}

#[async_trait]
impl KernelExtension for SparkExtension {
    fn id(&self) -> &str {
        "flint-spark"
    }

    async fn on_mount(&self, ctx: &ExtensionMountCtx<'_>) -> Result<(), String> {
        ctx.register_tool(Arc::new(ListSparksTool {
            manager: self.manager.clone(),
        }));
        ctx.register_tool(Arc::new(InitSparkTool {
            manager: self.manager.clone(),
        }));
        ctx.register_tool(Arc::new(FinalizeSparkTool {
            manager: self.manager.clone(),
        }));
        Ok(())
    }
}
