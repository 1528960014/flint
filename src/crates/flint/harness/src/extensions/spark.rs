//! In-process `SparkExtension` connecting `flint-kernel` directly to `flint-spark-runtime`.
//!
//! Registers `ListSparks`, `InitSpark`, `FinalizeSpark`, `ListSparkTools`, and `InvokeSparkTool`
//! as `ToolExposure::Deferred` tools so Spark authoring and bidirectional AI agent control run
//! with zero eager prompt-cache bloat.

use std::sync::Arc;

use async_trait::async_trait;
use flint_kernel::{
    ExtensionMountCtx, KernelExtension, KernelTool, PermissionIntent, ToolCtx, ToolError,
    ToolExposure, ToolOutput, ToolUpdate, ToolUpdateSink,
};
use flint_spark_runtime::{
    try_get_global_spark_manager, try_get_spark_agent_tool_host, SparkAgentToolHost,
    SparkCreateInput, SparkManager, SparkPermissions, SparkSource, SparkSurfaceManifest,
    SparkUpdatePatch,
};
use serde_json::{json, Value};

fn resolve_manager(
    override_mgr: &Option<Arc<SparkManager>>,
) -> Result<Arc<SparkManager>, ToolError> {
    if let Some(m) = override_mgr {
        return Ok(Arc::clone(m));
    }
    try_get_global_spark_manager().ok_or_else(|| {
        ToolError::Execution("SparkManager is not initialized in this runtime".to_string())
    })
}

fn resolve_tool_host(
    override_host: &Option<Arc<dyn SparkAgentToolHost>>,
) -> Option<Arc<dyn SparkAgentToolHost>> {
    override_host
        .as_ref()
        .map(Arc::clone)
        .or_else(try_get_spark_agent_tool_host)
}

fn spark_surfaces_schema() -> Value {
    json!({
        "type": "object",
        "description": "Spark 3.0 multi-surface manifest declaring six-surface capabilities (stage, tile, pip, island, sidebar_widget, command), Global Search commands, bidirectional agent_tools, background audio keep-alive, and controlled media webview domains.",
        "properties": {
            "surfaces": {
                "type": "array",
                "items": {
                    "type": "string",
                    "enum": ["stage", "tile", "pip", "island", "sidebar_widget", "command"]
                },
                "description": "Host surfaces this Spark supports."
            },
            "commands": {
                "type": "array",
                "description": "Declarative commands indexed in Global Search (Ctrl+K).",
                "items": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string" },
                        "title": { "type": "string" },
                        "description": { "type": "string" },
                        "action": { "type": "string" },
                        "surface": {
                            "type": "string",
                            "enum": ["stage", "tile", "pip", "island", "sidebar_widget", "command"]
                        },
                        "keywords": { "type": "array", "items": { "type": "string" } }
                    },
                    "required": ["id", "title", "action"]
                }
            },
            "agent_tools": {
                "type": "array",
                "description": "Bidirectional actions exposed to AI assistants via window.sparkAgentTools.register / app.agent.expose.",
                "items": {
                    "type": "object",
                    "properties": {
                        "name": { "type": "string" },
                        "description": { "type": "string" },
                        "parameters": { "type": "object" }
                    },
                    "required": ["name", "description"]
                }
            },
            "background_audio": {
                "type": "boolean",
                "description": "Allow keeping the Spark alive in SparkKeepAliveHost across scene switches."
            },
            "media_webview": {
                "type": "boolean",
                "description": "Allow opening external media URLs in a controlled native media viewport or PiP."
            },
            "media_domains": {
                "type": "array",
                "items": { "type": "string" },
                "description": "Optional domain allowlist (e.g. ['bilibili.com', '*.youtube.com']) enforced for media_webview and external PiP URLs."
            }
        }
    })
}

fn spark_permissions_schema() -> Value {
    json!({
        "type": "object",
        "description": "Least-privilege capability manifest. Include Flint Bus flags (`flint.items`, `flint.workspace`, `schedule`, `db`) only when the Spark actually uses those capabilities.",
        "properties": {
            "fs": {
                "type": "object",
                "properties": {
                    "read": { "type": "array", "items": { "type": "string" } },
                    "write": { "type": "array", "items": { "type": "string" } }
                }
            },
            "shell": {
                "type": "object",
                "properties": {
                    "allow": { "type": "array", "items": { "type": "string" } }
                }
            },
            "net": {
                "type": "object",
                "properties": {
                    "allow": { "type": "array", "items": { "type": "string" } }
                }
            },
            "node": {
                "type": "object",
                "properties": {
                    "enabled": { "type": "boolean" },
                    "max_memory_mb": { "type": "integer" },
                    "timeout_ms": { "type": "integer" }
                }
            },
            "ai": {
                "type": "object",
                "properties": {
                    "enabled": { "type": "boolean" },
                    "allowed_models": { "type": "array", "items": { "type": "string" } },
                    "max_tokens_per_request": { "type": "integer" },
                    "rate_limit_per_minute": { "type": "integer" }
                }
            },
            "agent": {
                "type": "object",
                "properties": {
                    "enabled": { "type": "boolean" },
                    "rate_limit_per_minute": { "type": "integer" }
                }
            },
            "notifications": {
                "type": "object",
                "properties": {
                    "system": { "type": "boolean" }
                }
            },
            "host": {
                "type": "object",
                "properties": {
                    "dialog": { "type": "boolean" },
                    "clipboard_read": { "type": "boolean" },
                    "clipboard_write": { "type": "boolean" },
                    "open_external": { "type": "boolean" },
                    "reveal_in_folder": { "type": "boolean" },
                    "deck_render": { "type": "boolean" },
                    "chat_composer": { "type": "boolean" },
                    "system_info": { "type": "boolean" }
                }
            },
            "db": { "type": "boolean", "description": "Use this Spark's private SQLite database." },
            "flint.items": { "type": "boolean", "description": "Allow Flint Bus items.read / items.write access." },
            "flint.workspace": { "type": "boolean", "description": "Allow Flint Bus workspace.read / workspace.subscribe access." },
            "schedule": { "type": "boolean", "description": "Allow Flint Bus schedule.run background scheduled jobs." }
        }
    })
}

fn parse_optional_spark_surfaces(input: &Value) -> Result<Option<SparkSurfaceManifest>, ToolError> {
    let Some(raw) = input
        .get("spark_surfaces")
        .or_else(|| input.get("sparkSurfaces"))
    else {
        return Ok(None);
    };
    if raw.is_null() {
        return Ok(None);
    }
    let parsed: SparkSurfaceManifest = serde_json::from_value(raw.clone())
        .map_err(|e| ToolError::InvalidInput(format!("Invalid `spark_surfaces`: {e}")))?;
    parsed
        .validate()
        .map_err(|e| ToolError::InvalidInput(format!("Invalid `spark_surfaces`: {e}")))?;
    Ok(Some(parsed))
}

fn parse_optional_permissions(input: &Value) -> Result<Option<SparkPermissions>, ToolError> {
    let Some(raw) = input.get("permissions") else {
        return Ok(None);
    };
    if raw.is_null() {
        return Ok(None);
    }
    let parsed: SparkPermissions = serde_json::from_value(raw.clone())
        .map_err(|e| ToolError::InvalidInput(format!("Invalid `permissions`: {e}")))?;
    Ok(Some(parsed))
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
        "List installed Sparks (metadata, IDs, versions, categories, and declared spark_surfaces) in Flint Spark runtime.".into()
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
        "Create a new Flint Spark micro-app from HTML/CSS/JS sources with optional Spark 3.0 `spark_surfaces` (six surfaces, commands, agent_tools, background_audio, media_webview, media_domains) and `permissions` (including Flint Bus `flint.items`, `flint.workspace`, `schedule`, `db`).".into()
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
                "worker_js": { "type": "string", "description": "Optional Node/JS worker script." },
                "permissions": spark_permissions_schema(),
                "spark_surfaces": spark_surfaces_schema()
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

        let permissions = parse_optional_permissions(&input)?.unwrap_or_default();
        let spark_surfaces = parse_optional_spark_surfaces(&input)?;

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
                    permissions,
                    ai_context: None,
                    chrome: None,
                    spark_surfaces,
                },
                Some(&ctx.config.workdir),
            )
            .await
            .map_err(|e| ToolError::Execution(format!("InitSpark failed: {e}")))?;

        let summary = json!({
            "spark_id": spark.id,
            "name": spark.name,
            "version": spark.version,
            "spark_surfaces": spark.spark_surfaces,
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
        "Update and compile an existing Flint Spark with finalized HTML/CSS/JS sources, optional `spark_surfaces` manifest, and optional `permissions`.".into()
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
                "worker_js": { "type": "string" },
                "permissions": spark_permissions_schema(),
                "spark_surfaces": spark_surfaces_schema()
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

        let permissions = parse_optional_permissions(&input)?;
        let spark_surfaces = parse_optional_spark_surfaces(&input)?;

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
            permissions,
            spark_surfaces,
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
                "spark_surfaces": updated.spark_surfaces,
            })),
            ..Default::default()
        })
    }
}

struct ListSparkToolsTool {
    manager: Option<Arc<SparkManager>>,
    tool_host: Option<Arc<dyn SparkAgentToolHost>>,
}

#[async_trait]
impl KernelTool for ListSparkToolsTool {
    fn name(&self) -> &str {
        "ListSparkTools"
    }

    fn description(&self) -> String {
        "Discover bidirectional `agent_tools` exposed by installed Sparks (merging declared `spark_surfaces.agent_tools` with live mounted Spark bridge actions). Call this before `InvokeSparkTool`.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "spark_id": {
                    "type": "string",
                    "description": "Optional Spark ID to filter tools for a single Spark."
                }
            },
            "additionalProperties": false
        })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Deferred
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        true
    }

    async fn execute(
        &self,
        input: Value,
        _ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let spark_id = input
            .get("spark_id")
            .or_else(|| input.get("appId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());

        if let Some(host) = resolve_tool_host(&self.tool_host) {
            if let Ok(payload) = host.list_agent_tools(spark_id).await {
                return Ok(ToolOutput {
                    content_for_llm: serde_json::to_string_pretty(&payload).unwrap_or_default(),
                    structured_result: Some(payload),
                    ..Default::default()
                });
            }
        }

        // Fallback to static manifest discovery via SparkManager when no live UI bridge is attached.
        let mgr = resolve_manager(&self.manager)?;
        let list = mgr
            .list()
            .await
            .map_err(|e| ToolError::Execution(format!("ListSparkTools failed: {e}")))?;
        let mut tools = Vec::new();
        for meta in list {
            if let Some(filter) = spark_id {
                if meta.id != filter {
                    continue;
                }
            }
            let app_name = meta
                .display_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&meta.name)
                .to_string();
            if let Some(surfaces) = &meta.spark_surfaces {
                for spec in &surfaces.agent_tools {
                    let mut entry = json!({
                        "appId": meta.id,
                        "appName": app_name,
                        "toolName": spec.name,
                        "description": spec.description,
                        "live": false,
                    });
                    if let Some(params) = &spec.parameters {
                        entry["parameters"] = params.clone();
                    }
                    tools.push(entry);
                }
            }
        }
        let payload = json!({ "tools": tools, "source": "manifest" });
        Ok(ToolOutput {
            content_for_llm: serde_json::to_string_pretty(&payload).unwrap_or_default(),
            structured_result: Some(payload),
            ..Default::default()
        })
    }
}

struct InvokeSparkToolTool {
    tool_host: Option<Arc<dyn SparkAgentToolHost>>,
}

#[async_trait]
impl KernelTool for InvokeSparkToolTool {
    fn name(&self) -> &str {
        "InvokeSparkTool"
    }

    fn description(&self) -> String {
        "Invoke a Spark 3.0 `agent_tool` on an installed Spark (e.g. `wave.next`, `focus.start`, `notes.append`). Automatically wakes an idle Spark in the background keep-alive slot when `auto_wake` is true (default) and returns structured JSON.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "spark_id": {
                    "type": "string",
                    "description": "Target Spark ID (from ListSparks or ListSparkTools)."
                },
                "tool_name": {
                    "type": "string",
                    "description": "Action / tool name declared by the Spark (e.g. `wave.next`)."
                },
                "params": {
                    "type": "object",
                    "description": "Optional JSON arguments object passed to the Spark tool handler."
                },
                "auto_wake": {
                    "type": "boolean",
                    "description": "Wake an unmounted Spark in the background SparkKeepAliveHost slot before invoking (default true)."
                },
                "timeout_ms": {
                    "type": "integer",
                    "description": "Optional execution timeout in milliseconds (100..60000, default 8000)."
                }
            },
            "required": ["spark_id", "tool_name"],
            "additionalProperties": false
        })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Deferred
    }

    fn permission_intents(&self, input: &Value, _ctx: &ToolCtx) -> Vec<PermissionIntent> {
        let spark_id = input
            .get("spark_id")
            .and_then(Value::as_str)
            .unwrap_or("spark");
        let tool_name = input
            .get("tool_name")
            .and_then(Value::as_str)
            .unwrap_or("action");
        vec![PermissionIntent::Custom {
            action: "invoke_spark_tool".into(),
            detail: format!("{spark_id}:{tool_name}"),
        }]
    }

    async fn execute(
        &self,
        input: Value,
        _ctx: &ToolCtx,
        on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let spark_id = input
            .get("spark_id")
            .or_else(|| input.get("appId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ToolError::InvalidInput("InvokeSparkTool requires `spark_id`".into()))?;
        let tool_name = input
            .get("tool_name")
            .or_else(|| input.get("toolName"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                ToolError::InvalidInput("InvokeSparkTool requires `tool_name`".into())
            })?;
        let params = input.get("params").cloned().unwrap_or_else(|| json!({}));
        if !params.is_object() {
            return Err(ToolError::InvalidInput(
                "InvokeSparkTool `params` must be a JSON object".into(),
            ));
        }
        let auto_wake = input
            .get("auto_wake")
            .or_else(|| input.get("autoWake"))
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let timeout_ms = input
            .get("timeout_ms")
            .or_else(|| input.get("timeoutMs"))
            .and_then(Value::as_u64);

        let host = resolve_tool_host(&self.tool_host).ok_or_else(|| {
            ToolError::Execution(
                "SURFACE_UNAVAILABLE: Spark agent tool host bridge is not attached in this runtime"
                    .to_string(),
            )
        })?;

        let result = host
            .invoke_agent_tool(spark_id, tool_name, params, auto_wake, timeout_ms)
            .await
            .map_err(|err| ToolError::Execution(format!("InvokeSparkTool failed: {err}")))?;

        on_update(ToolUpdate::StreamChunk(json!({
            "kind": "spark_tool_invoked",
            "sparkId": spark_id,
            "toolName": tool_name,
        })));

        Ok(ToolOutput {
            content_for_llm: serde_json::to_string_pretty(&result).unwrap_or_default(),
            structured_result: Some(result),
            ..Default::default()
        })
    }
}

pub struct SparkExtension {
    manager: Option<Arc<SparkManager>>,
    tool_host: Option<Arc<dyn SparkAgentToolHost>>,
}

impl SparkExtension {
    pub fn global() -> Self {
        Self {
            manager: None,
            tool_host: None,
        }
    }

    pub fn with_manager(manager: Arc<SparkManager>) -> Self {
        Self {
            manager: Some(manager),
            tool_host: None,
        }
    }

    pub fn with_tool_host(mut self, host: Arc<dyn SparkAgentToolHost>) -> Self {
        self.tool_host = Some(host);
        self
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
        ctx.register_tool(Arc::new(ListSparkToolsTool {
            manager: self.manager.clone(),
            tool_host: self.tool_host.clone(),
        }));
        ctx.register_tool(Arc::new(InvokeSparkToolTool {
            tool_host: self.tool_host.clone(),
        }));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flint_kernel::{noop_update_sink, HostPorts, KernelConfig, KernelSession, ScopeId};
    use flint_spark_runtime::SparkAgentToolFuture;
    use tokio_util::sync::CancellationToken;

    struct MockToolHost;

    impl SparkAgentToolHost for MockToolHost {
        fn list_agent_tools<'a>(
            &'a self,
            app_id: Option<&'a str>,
        ) -> SparkAgentToolFuture<'a, Value> {
            Box::pin(async move {
                Ok(json!({
                    "tools": [{
                        "appId": app_id.unwrap_or("demo-spark"),
                        "appName": "Demo Spark",
                        "toolName": "demo.ping",
                        "description": "Ping demo",
                        "live": true
                    }]
                }))
            })
        }

        fn invoke_agent_tool<'a>(
            &'a self,
            app_id: &'a str,
            tool_name: &'a str,
            params: Value,
            auto_wake: bool,
            _timeout_ms: Option<u64>,
        ) -> SparkAgentToolFuture<'a, Value> {
            Box::pin(async move {
                Ok(json!({
                    "appId": app_id,
                    "toolName": tool_name,
                    "transport": "agent-bridge",
                    "autoWake": auto_wake,
                    "result": { "echo": params }
                }))
            })
        }
    }

    #[tokio::test]
    async fn init_finalize_list_and_invoke_spark_tools_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let manager = Arc::new(SparkManager::new(dir.path().join("sparks")));
        let ext = SparkExtension::with_manager(Arc::clone(&manager))
            .with_tool_host(Arc::new(MockToolHost));

        let mut cfg = KernelConfig::default();
        cfg.workdir = dir.path().to_path_buf();
        let ports = HostPorts::local_default(dir.path());
        let session = KernelSession::open(
            dir.path().join("sess"),
            "none",
            "",
            cfg.clone(),
            ports.clone(),
        )
        .unwrap();
        session
            .extensions()
            .mount(
                ScopeId::new(),
                Arc::new(ext),
                session.tools(),
                session.session_id(),
                &session.session_dir().to_path_buf(),
                session.config(),
                session.ports(),
            )
            .await
            .unwrap();

        assert!(session.tools().get("ListSparkTools").is_some());
        assert!(session.tools().get("InvokeSparkTool").is_some());
        assert_eq!(
            session.tools().get("ListSparkTools").unwrap().exposure(),
            ToolExposure::Deferred
        );
        assert_eq!(
            session.tools().get("InvokeSparkTool").unwrap().exposure(),
            ToolExposure::Deferred
        );

        let ctx = ToolCtx {
            session_id: session.session_id().to_string(),
            session_dir: session.session_dir().to_path_buf(),
            turn_id: "t1".into(),
            call_id: "c1".into(),
            config: Arc::new(cfg),
            ports,
            cancel: CancellationToken::new(),
        };

        // 1. InitSpark with spark_surfaces and Flint Bus schedule permission.
        let init = session.tools().get("InitSpark").unwrap();
        let created = init
            .execute(
                json!({
                    "name": "Power Monitor",
                    "description": "Checks power usage",
                    "html": "<div id='root'>ok</div>",
                    "permissions": {
                        "schedule": true,
                        "flint.items": true
                    },
                    "spark_surfaces": {
                        "surfaces": ["stage", "tile", "island"],
                        "background_audio": true,
                        "agent_tools": [
                            { "name": "power.check", "description": "Check current kWh balance" }
                        ],
                        "commands": [
                            { "id": "check", "title": "Check power", "action": "power.check", "surface": "island" }
                        ]
                    }
                }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        let spark_id = created.structured_result.unwrap()["spark_id"]
            .as_str()
            .unwrap()
            .to_string();

        let stored = manager.get(&spark_id).await.unwrap();
        assert_eq!(stored.permissions.schedule, Some(true));
        assert_eq!(stored.permissions.flint_items, Some(true));
        assert_eq!(
            stored.spark_surfaces.as_ref().unwrap().agent_tools[0].name,
            "power.check"
        );

        // 2. FinalizeSpark updates spark_surfaces.
        let finalize = session.tools().get("FinalizeSpark").unwrap();
        finalize
            .execute(
                json!({
                    "spark_id": spark_id,
                    "spark_surfaces": {
                        "surfaces": ["stage", "tile", "island", "sidebar_widget"],
                        "media_webview": true,
                        "media_domains": ["example.com"],
                        "agent_tools": [
                            { "name": "power.check", "description": "Check current kWh balance" },
                            { "name": "power.reset", "description": "Reset alert threshold" }
                        ]
                    }
                }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        let updated = manager.get(&spark_id).await.unwrap();
        assert_eq!(
            updated.spark_surfaces.as_ref().unwrap().agent_tools.len(),
            2
        );
        assert!(updated.spark_surfaces.as_ref().unwrap().media_webview);

        // 3. ListSparkTools and InvokeSparkTool hit tool_host cleanly.
        let list_tools = session.tools().get("ListSparkTools").unwrap();
        let listed = list_tools
            .execute(json!({ "spark_id": spark_id }), &ctx, noop_update_sink())
            .await
            .unwrap();
        assert_eq!(
            listed.structured_result.unwrap()["tools"][0]["toolName"],
            "demo.ping"
        );

        let invoke_tool = session.tools().get("InvokeSparkTool").unwrap();
        let invoked = invoke_tool
            .execute(
                json!({
                    "spark_id": spark_id,
                    "tool_name": "power.check",
                    "params": { "meter": "dorm-402" }
                }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        let res = invoked.structured_result.unwrap();
        assert_eq!(res["transport"], "agent-bridge");
        assert_eq!(res["autoWake"], true);
        assert_eq!(res["result"]["echo"]["meter"], "dorm-402");
    }
}
