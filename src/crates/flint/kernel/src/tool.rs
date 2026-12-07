//! Unified `KernelTool` trait and scoped `ToolRegistry` with Eager / Deferred schema loading.
//!
//! Prompt-cache protection invariant:
//! - Only `ToolExposure::Eager` tools (plus synthetic `GetToolSpec` / `CallDeferredTool` when any
//!   `Deferred` tool is registered) appear in the provider's top-level `tools` array.
//! - Calling `GetToolSpec` appends the requested deferred tool's full schema as a normal tool
//!   result at the tail of the conversation without mutating the top-level `tools` array, keeping
//!   prompt-cache prefixes 100% intact.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, RwLock};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use crate::config::KernelConfig;
use crate::extension::ScopeId;
use crate::ports::{HostPorts, KernelEvent, PermissionIntent};

pub const GET_TOOL_SPEC_NAME: &str = "GetToolSpec";
pub const CALL_DEFERRED_TOOL_NAME: &str = "CallDeferredTool";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolExposure {
    /// Full JSON schema is always included in the top-level model `tools` array.
    Eager,
    /// Only advertised by 1-line index; full schema is fetched on demand via `GetToolSpec`
    /// and invoked via `CallDeferredTool` so top-level `tools` never mutates mid-session.
    Deferred,
}

#[derive(Debug, Clone)]
pub enum ToolUpdate {
    Progress {
        message: String,
        percentage: Option<f32>,
    },
    StreamChunk(Value),
}

pub type ToolUpdateSink = Arc<dyn Fn(ToolUpdate) + Send + Sync>;

pub fn noop_update_sink() -> ToolUpdateSink {
    Arc::new(|_| {})
}

#[derive(Debug, Clone, Default)]
pub struct ToolOutput {
    pub content_for_llm: String,
    pub structured_result: Option<Value>,
    pub images: Vec<Value>,
    pub output_path: Option<PathBuf>,
    pub is_error: bool,
}

impl ToolOutput {
    pub fn text(content: impl Into<String>) -> Self {
        Self {
            content_for_llm: content.into(),
            ..Default::default()
        }
    }

    pub fn error(message: impl Into<String>) -> Self {
        Self {
            content_for_llm: message.into(),
            is_error: true,
            ..Default::default()
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ToolError {
    #[error("invalid tool arguments: {0}")]
    InvalidInput(String),
    #[error("permission denied: {0}")]
    PermissionDenied(String),
    #[error("tool execution cancelled")]
    Cancelled,
    #[error("{0}")]
    Execution(String),
}

#[derive(Clone)]
pub struct ToolCtx {
    pub session_id: String,
    pub session_dir: PathBuf,
    pub turn_id: String,
    pub call_id: String,
    pub config: Arc<KernelConfig>,
    pub ports: HostPorts,
    pub cancel: CancellationToken,
}

impl ToolCtx {
    pub fn update_sink(&self, tool_name: String) -> ToolUpdateSink {
        let events = Arc::clone(&self.ports.events);
        let call_id = self.call_id.clone();
        Arc::new(move |update| match update {
            ToolUpdate::Progress {
                message,
                percentage,
            } => events.emit(KernelEvent::ToolProgress {
                call_id: call_id.clone(),
                tool_name: tool_name.clone(),
                message,
                percentage,
            }),
            ToolUpdate::StreamChunk(data) => events.emit(KernelEvent::ToolStreamChunk {
                call_id: call_id.clone(),
                tool_name: tool_name.clone(),
                data,
            }),
        })
    }
}

#[async_trait]
pub trait KernelTool: Send + Sync {
    fn name(&self) -> &str;
    fn description(&self) -> String;
    fn short_description(&self) -> String {
        self.description()
            .lines()
            .next()
            .unwrap_or("")
            .chars()
            .take(140)
            .collect()
    }
    fn input_schema(&self) -> Value;
    fn exposure(&self) -> ToolExposure {
        ToolExposure::Eager
    }
    fn concurrency_safe(&self, _input: &Value) -> bool {
        false
    }
    fn permission_intents(&self, _input: &Value, _ctx: &ToolCtx) -> Vec<PermissionIntent> {
        Vec::new()
    }
    fn display_description(&self, input: &Value) -> String {
        input
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| self.name().to_string())
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError>;
}

struct RegisteredTool {
    scope: ScopeId,
    tool: Arc<dyn KernelTool>,
}

/// Scoped, thread-safe registry of active `KernelTool`s.
#[derive(Default, Clone)]
pub struct ToolRegistry {
    tools: Arc<RwLock<HashMap<String, RegisteredTool>>>,
    order: Arc<RwLock<Vec<String>>>,
}

impl ToolRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Register a tool bound to `scope`. Replacing an existing name updates the entry in place.
    pub fn register(&self, scope: ScopeId, tool: Arc<dyn KernelTool>) {
        let name = tool.name().to_string();
        if let Ok(mut map) = self.tools.write() {
            let is_new = !map.contains_key(&name);
            map.insert(name.clone(), RegisteredTool { scope, tool });
            if is_new {
                if let Ok(mut ord) = self.order.write() {
                    ord.push(name);
                }
            }
        }
    }

    /// Atomically remove every tool registered under `scope` (Cordis reversible unmount).
    pub fn unregister_scope(&self, scope: ScopeId) -> usize {
        let mut removed = Vec::new();
        if let Ok(mut map) = self.tools.write() {
            map.retain(|name, entry| {
                if entry.scope == scope {
                    removed.push(name.clone());
                    false
                } else {
                    true
                }
            });
        }
        if !removed.is_empty() {
            if let Ok(mut ord) = self.order.write() {
                ord.retain(|n| !removed.contains(n));
            }
        }
        removed.len()
    }

    pub fn get(&self, name: &str) -> Option<Arc<dyn KernelTool>> {
        self.tools
            .read()
            .ok()
            .and_then(|map| map.get(name).map(|e| Arc::clone(&e.tool)))
    }

    pub fn list_names(&self) -> Vec<String> {
        self.order
            .read()
            .map(|ord| ord.clone())
            .unwrap_or_default()
    }

    /// Build the cache-stable top-level wire tool array (`Eager` tools + synthetic deferred bridges).
    pub fn wire_tool_specs(&self) -> Vec<Value> {
        let ord = self.list_names();
        let Ok(map) = self.tools.read() else {
            return Vec::new();
        };

        let mut eager_specs = Vec::new();
        let mut deferred_index = Vec::new();

        for name in &ord {
            let Some(reg) = map.get(name) else {
                continue;
            };
            match reg.tool.exposure() {
                ToolExposure::Eager => {
                    eager_specs.push(json!({
                        "type": "function",
                        "name": reg.tool.name(),
                        "description": reg.tool.description(),
                        "parameters": reg.tool.input_schema(),
                    }));
                }
                ToolExposure::Deferred => {
                    deferred_index.push(format!(
                        "- {}: {}",
                        reg.tool.name(),
                        reg.tool.short_description()
                    ));
                }
            }
        }

        if !deferred_index.is_empty() {
            let catalog = deferred_index.join("\n");
            eager_specs.push(json!({
                "type": "function",
                "name": GET_TOOL_SPEC_NAME,
                "description": format!(
                    "Load the full JSON input schema for one or more deferred tools before calling them via {CALL_DEFERRED_TOOL_NAME}.\nAvailable deferred tools:\n{catalog}"
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "names": {
                            "type": "array",
                            "items": { "type": "string" },
                            "description": "Exact deferred tool names to inspect."
                        }
                    },
                    "required": ["names"],
                    "additionalProperties": false
                }
            }));
            eager_specs.push(json!({
                "type": "function",
                "name": CALL_DEFERRED_TOOL_NAME,
                "description": format!(
                    "Invoke a deferred tool by exact name after inspecting its schema with {GET_TOOL_SPEC_NAME}."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {
                        "name": { "type": "string" },
                        "arguments": { "type": "object" }
                    },
                    "required": ["name", "arguments"],
                    "additionalProperties": false
                }
            }));
        }

        eager_specs
    }

    /// Resolve a `GetToolSpec` call into a model-readable JSON payload without mutating top-level tools.
    pub fn handle_get_tool_spec(&self, input: &Value) -> ToolOutput {
        let names: Vec<&str> = input
            .get("names")
            .and_then(Value::as_array)
            .map(|arr| arr.iter().filter_map(Value::as_str).collect())
            .or_else(|| input.get("name").and_then(Value::as_str).map(|s| vec![s]))
            .unwrap_or_default();

        if names.is_empty() {
            return ToolOutput::error("GetToolSpec requires at least one tool name in `names`.");
        }

        let mut specs = Vec::new();
        let mut missing = Vec::new();
        for name in names {
            if let Some(tool) = self.get(name) {
                specs.push(json!({
                    "name": tool.name(),
                    "description": tool.description(),
                    "parameters": tool.input_schema(),
                }));
            } else {
                missing.push(name);
            }
        }
        let payload = json!({
            "tools": specs,
            "missing": missing,
        });
        ToolOutput {
            content_for_llm: serde_json::to_string_pretty(&payload).unwrap_or_default(),
            structured_result: Some(payload),
            images: Vec::new(),
            output_path: None,
            is_error: false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct DummyTool {
        name: &'static str,
        exposure: ToolExposure,
    }

    #[async_trait]
    impl KernelTool for DummyTool {
        fn name(&self) -> &str {
            self.name
        }
        fn description(&self) -> String {
            format!("Tool {}", self.name)
        }
        fn input_schema(&self) -> Value {
            json!({ "type": "object", "properties": {}, "additionalProperties": false })
        }
        fn exposure(&self) -> ToolExposure {
            self.exposure
        }
        async fn execute(
            &self,
            _input: Value,
            _ctx: &ToolCtx,
            _on_update: ToolUpdateSink,
        ) -> Result<ToolOutput, ToolError> {
            Ok(ToolOutput::text("ok"))
        }
    }

    #[test]
    fn deferred_tools_stay_out_of_top_level_schema_and_scope_unmount_cleans_all() {
        let reg = ToolRegistry::new();
        let s1 = ScopeId::new();
        let s2 = ScopeId::new();

        reg.register(
            s1,
            Arc::new(DummyTool {
                name: "Read",
                exposure: ToolExposure::Eager,
            }),
        );
        reg.register(
            s2,
            Arc::new(DummyTool {
                name: "InitSpark",
                exposure: ToolExposure::Deferred,
            }),
        );

        let specs = reg.wire_tool_specs();
        let names: Vec<&str> = specs
            .iter()
            .filter_map(|v| v.get("name").and_then(Value::as_str))
            .collect();
        assert_eq!(names, vec!["Read", GET_TOOL_SPEC_NAME, CALL_DEFERRED_TOOL_NAME]);

        let loaded = reg.handle_get_tool_spec(&json!({ "names": ["InitSpark"] }));
        assert!(loaded.content_for_llm.contains("\"InitSpark\""));

        // Unmounting scope s2 removes InitSpark AND drops the synthetic deferred wrappers cleanly!
        assert_eq!(reg.unregister_scope(s2), 1);
        let specs_after = reg.wire_tool_specs();
        let names_after: Vec<&str> = specs_after
            .iter()
            .filter_map(|v| v.get("name").and_then(Value::as_str))
            .collect();
        assert_eq!(names_after, vec!["Read"]);
    }
}
