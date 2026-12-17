//! Unified `KernelTool` trait and scoped `ToolRegistry` with Eager / Deferred schema loading.
//!
//! Prompt-cache protection invariant:
//! - Only `ToolExposure::Eager` tools (plus synthetic `GetToolSpec` / `CallDeferredTool` when any
//!   `Deferred` tool is registered) appear in the provider's top-level `tools` array.
//! - Calling `GetToolSpec` appends the requested deferred tool's full schema as a normal tool
//!   result at the tail of the conversation without mutating the top-level `tools` array, keeping
//!   prompt-cache prefixes 100% intact.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, OnceLock, RwLock};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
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
    /// Advertised by a short index; full schema is fetched on demand via `GetToolSpec`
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

/// Catalog metadata (name, descriptions, schema and exposure) is a mounted definition.
/// To publish a changed definition, mount a replacement rather than mutating it in place.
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
    /// Whether a transient `ToolError::Execution` failure from this tool is safe to auto-retry
    /// with bounded exponential backoff in the kernel execution pipeline.
    ///
    /// Must ONLY return `true` for strictly read-only, side-effect-free, idempotent tools.
    fn transient_retry_safe(&self, _input: &Value) -> bool {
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

#[derive(PartialEq, Eq)]
enum Registration {
    Builtin,
    Exclusive,
    External {
        owner: String,
        key: (String, String),
    },
}

struct RegisteredTool {
    scope: ScopeId,
    tool: Arc<dyn KernelTool>,
    registration: Registration,
}

#[derive(Default)]
struct RegistryState {
    // Nonempty in mount order: only the first binding is visible, including on the wire.
    tools: HashMap<String, Vec<RegisteredTool>>,
    order: Vec<String>,
    // A cold reader may still be compiling the old cell during a mount. It can
    // finish its snapshot, but can never publish it into the new generation.
    catalog: Arc<OnceLock<Arc<CompiledCatalog>>>,
}

/// Scoped, thread-safe registry of active `KernelTool`s.
#[derive(Default, Clone)]
pub struct ToolRegistry {
    state: Arc<RwLock<RegistryState>>,
}

impl ToolRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// A new preset's built-in waits behind the active built-in until the old scope unmounts.
    /// Same-scope duplicates, exclusive registrations and reserved names are never replaced.
    pub fn register(&self, scope: ScopeId, tool: Arc<dyn KernelTool>) {
        if let Err(err) = self.register_batch(scope, [(Registration::Builtin, tool)]) {
            eprintln!("Tool registration rejected: {err}");
        }
    }

    pub fn try_register(&self, scope: ScopeId, tool: Arc<dyn KernelTool>) -> Result<(), String> {
        self.try_register_batch(scope, [tool])
    }

    /// Register the whole batch or nothing. A failed extension mount can share its
    /// scope with other tools, so rolling back by removing that scope is not safe.
    pub fn try_register_batch(
        &self,
        scope: ScopeId,
        tools: impl IntoIterator<Item = Arc<dyn KernelTool>>,
    ) -> Result<(), String> {
        self.register_batch(
            scope,
            tools
                .into_iter()
                .map(|tool| (Registration::Exclusive, tool)),
        )
    }

    /// Allow handoff only for the same external catalog owner and full, unencoded
    /// (source, tool) pair. The wire name alone may be a truncated digest.
    pub fn try_register_external_batch(
        &self,
        scope: ScopeId,
        owner: &str,
        tools: impl IntoIterator<Item = ((String, String), Arc<dyn KernelTool>)>,
    ) -> Result<(), String> {
        self.register_batch(
            scope,
            tools.into_iter().map(|(key, tool)| {
                (
                    Registration::External {
                        owner: owner.to_owned(),
                        key,
                    },
                    tool,
                )
            }),
        )
    }

    fn register_batch(
        &self,
        scope: ScopeId,
        tools: impl IntoIterator<Item = (Registration, Arc<dyn KernelTool>)>,
    ) -> Result<(), String> {
        let batch: Vec<_> = tools
            .into_iter()
            .map(|(registration, tool)| {
                (
                    tool.name().to_owned(),
                    RegisteredTool {
                        scope,
                        tool,
                        registration,
                    },
                )
            })
            .collect();
        let mut state = self
            .state
            .write()
            .map_err(|_| "tool registry lock poisoned")?;
        let mut seen = HashSet::new();
        for (name, incoming) in &batch {
            if matches!(name.as_str(), GET_TOOL_SPEC_NAME | CALL_DEFERRED_TOOL_NAME) {
                return Err(format!(
                    "tool name {name:?} is reserved for deferred dispatch"
                ));
            }
            if let Some(bindings) = state.tools.get(name) {
                if bindings.iter().any(|b| b.scope == scope) {
                    return Err(format!(
                        "tool {name:?} is already registered in scope {}",
                        scope.raw()
                    ));
                }
                let active = &bindings[0];
                if incoming.registration == Registration::Exclusive
                    || incoming.registration != active.registration
                {
                    return Err(format!(
                        "tool {name:?} conflicts with the registration in scope {}",
                        active.scope.raw()
                    ));
                }
            }
            if !seen.insert(name) {
                return Err(format!(
                    "duplicate tool name {name:?} in registration batch"
                ));
            }
        }
        let RegistryState { tools, order, .. } = &mut *state;
        let mut visible_changed = false;
        for (name, incoming) in batch {
            let bindings = tools.entry(name.clone()).or_default();
            if let Some(active) = bindings.first() {
                tracing::debug!(tool = %name, active_scope = active.scope.raw(), pending_scope = scope.raw(), "Tool handoff deferred until unmount");
            } else {
                order.push(name);
                visible_changed = true;
            }
            bindings.push(incoming);
        }
        if visible_changed {
            state.catalog = Arc::default();
        }
        Ok(())
    }

    /// Atomically remove (and count) this scope's active and waiting bindings. Removing
    /// the active binding promotes the next one; dropping a pending scope leaves the owner intact.
    pub fn unregister_scope(&self, scope: ScopeId) -> usize {
        let Ok(mut state) = self.state.write() else {
            return 0;
        };
        let RegistryState { tools, order, .. } = &mut *state;
        let mut visible_changed = false;
        let mut removed = 0;
        tools.retain(|_, bindings| {
            visible_changed |= bindings[0].scope == scope;
            let before = bindings.len();
            bindings.retain(|b| b.scope != scope);
            removed += before - bindings.len();
            !bindings.is_empty()
        });
        order.retain(|name| tools.contains_key(name));
        if visible_changed {
            state.catalog = Arc::default();
        }
        removed
    }

    pub fn get(&self, name: &str) -> Option<Arc<dyn KernelTool>> {
        self.state.read().ok().and_then(|state| {
            state
                .tools
                .get(name)
                .map(|bindings| bindings[0].tool.clone())
        })
    }

    pub fn list_names(&self) -> Vec<String> {
        self.state
            .read()
            .map(|state| state.order.clone())
            .unwrap_or_default()
    }

    fn catalog(&self) -> Arc<CompiledCatalog> {
        let (cell, visible) = {
            let Ok(state) = self.state.read() else {
                return Arc::new(CompiledCatalog::compile(Vec::new()));
            };
            if let Some(catalog) = state.catalog.get() {
                return catalog.clone();
            }
            let visible: Vec<_> = state
                .order
                .iter()
                .map(|name| {
                    let active = &state.tools[name][0];
                    let identity = match &active.registration {
                        Registration::External { key, .. } => Some(key.clone()),
                        _ => None,
                    };
                    (name.clone(), active.tool.clone(), identity)
                })
                .collect();
            (state.catalog.clone(), visible)
        };

        // Tool implementations may consult the registry. Never run metadata
        // callbacks under the registry lock, including on the first cache fill.
        cell.get_or_init(|| {
            let entries = visible
                .into_iter()
                .map(|(name, tool, identity)| CatalogEntry::new(name, tool.as_ref(), identity))
                .collect();
            Arc::new(CompiledCatalog::compile(entries))
        })
        .clone()
    }

    /// SHA-256 of visible mounted definitions, not a mutation counter or a scope ID.
    /// The legacy small catalog's mount order is part of its wire contract.
    pub fn catalog_fingerprint(&self) -> String {
        self.catalog().fingerprint.clone()
    }

    /// The provider API takes an owned vector; only the copy is per request.
    pub fn wire_tool_specs(&self) -> Vec<Value> {
        self.catalog().wire_specs.clone()
    }

    /// Resolve exact names, or discover deferred definitions by keyword / namespace.
    /// Discovery is a tool result, never a mutation of the top-level tools.
    pub fn handle_get_tool_spec(&self, input: &Value) -> ToolOutput {
        let names: Vec<&str> = input
            .get("names")
            .and_then(Value::as_array)
            .map(|arr| arr.iter().filter_map(Value::as_str).collect())
            .or_else(|| input.get("name").and_then(Value::as_str).map(|s| vec![s]))
            .unwrap_or_default();

        let catalog = self.catalog();
        let mut specs = Vec::new();
        let mut missing = Vec::new();
        if !names.is_empty() {
            // Preserve order, duplicates, missing names, and historical eager lookups.
            for name in names {
                if let Some(&index) = catalog.by_name.get(name) {
                    specs.push(catalog.entries[index].definition());
                } else {
                    missing.push(name);
                }
            }
        } else {
            let selector = |key: &str| -> Result<Option<&str>, ToolOutput> {
                input
                    .get(key)
                    .map(|v| {
                        v.as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .ok_or_else(|| {
                                ToolOutput::error(format!(
                                    "GetToolSpec: {key} must be a nonempty string."
                                ))
                            })
                    })
                    .transpose()
            };
            let (query, namespace) = match (selector("query"), selector("namespace")) {
                (Ok(None), Ok(None)) => {
                    return ToolOutput::error("GetToolSpec requires names, query, or namespace.")
                }
                (Ok(q), Ok(ns)) => (q.unwrap_or_default().to_lowercase(), ns),
                (Err(e), _) | (_, Err(e)) => return e,
            };
            let terms: Vec<_> = query.split_whitespace().collect();
            for entry in &catalog.entries {
                if entry.short.is_some()
                    && namespace.is_none_or(|ns| ns == entry.namespace)
                    && terms.iter().all(|term| entry.search.contains(term))
                {
                    specs.push(entry.definition());
                }
            }
        }
        let payload = json!({ "tools": specs, "missing": missing });
        ToolOutput {
            content_for_llm: serde_json::to_string_pretty(&payload).unwrap_or_default(),
            structured_result: Some(payload),
            ..ToolOutput::default()
        }
    }
}

// Small presets retain their deployed wire array, descriptions, exact-name
// schema and ordering. Switch on deferred count, not on turn/usage history.
const COMPACT_AT: usize = 96;
const MAX_NAMESPACES: usize = 12;
const MAX_ENTRY_POINTS: usize = 6;

// Most mounts provide their original (server, tool) pair. Some host bridges
// use ordinary registrations with qualified names; do not split docs_api in
// mcp__docs_api__search. Never try to reverse an external name digest.
fn inferred_identity(name: &str) -> (&str, &str) {
    name.strip_prefix("mcp__")
        .and_then(|s| s.split_once("__"))
        .or_else(|| name.strip_prefix("mcp_").and_then(|s| s.split_once('_')))
        .or_else(|| {
            ["::", "__", ".", "_"]
                .iter()
                .find_map(|sep| name.split_once(sep))
        })
        .filter(|(ns, op)| !ns.is_empty() && !op.is_empty())
        .unwrap_or(("builtin", name))
}

#[derive(Serialize)]
struct CatalogEntry {
    name: String,
    namespace: String,
    local_name: String,
    description: String,
    parameters: Value,
    // None for eager tools, including those whose description is empty.
    short: Option<String>,
    #[serde(skip)]
    search: String,
}

impl CatalogEntry {
    fn new(name: String, tool: &dyn KernelTool, identity: Option<(String, String)>) -> Self {
        let (namespace, local_name) = identity.unwrap_or_else(|| {
            let (ns, op) = inferred_identity(&name);
            (ns.to_owned(), op.to_owned())
        });
        let description = tool.description();
        let short = (tool.exposure() == ToolExposure::Deferred).then(|| tool.short_description());
        let search = short
            .as_ref()
            .map(|s| {
                format!("{name}\n{namespace}\n{local_name}\n{description}\n{s}").to_lowercase()
            })
            .unwrap_or_default();
        Self {
            name,
            namespace,
            local_name,
            description,
            short,
            search,
            parameters: tool.input_schema(),
        }
    }

    fn definition(&self) -> Value {
        json!({ "name": self.name, "description": self.description, "parameters": self.parameters })
    }
}

struct CompiledCatalog {
    fingerprint: String,
    wire_specs: Vec<Value>,
    by_name: HashMap<String, usize>,
    entries: Vec<CatalogEntry>,
}

impl CompiledCatalog {
    fn compile(mut entries: Vec<CatalogEntry>) -> Self {
        let compact = entries.iter().filter(|e| e.short.is_some()).count() >= COMPACT_AT;
        if compact {
            // MCP enumeration and schema object iteration order are not identities.
            entries.sort_unstable_by(|a, b| a.name.cmp(&b.name));
            for e in &mut entries {
                e.parameters.sort_all_objects();
            }
        }
        let mut hash = Sha256::new();
        serde_json::to_writer(&mut hash, &entries).expect("catalog JSON is serializable");
        let fingerprint = hex::encode(hash.finalize());

        let mut wire_specs = Vec::new();
        let mut deferred = Vec::new();
        for entry in &entries {
            if entry.short.is_some() {
                deferred.push(entry);
            } else {
                wire_specs.push(json!({
                    "type": "function",
                    "name": entry.name,
                    "description": entry.description,
                    "parameters": entry.parameters,
                }));
            }
        }
        if !deferred.is_empty() {
            let description = if compact {
                compact_index(&deferred, &fingerprint)
            } else {
                let catalog = deferred
                    .iter()
                    .map(|e| format!("- {}: {}", e.name, e.short.as_deref().unwrap_or_default()))
                    .collect::<Vec<_>>()
                    .join("\n");
                format!("Load the full JSON input schema for one or more deferred tools before calling them via {CALL_DEFERRED_TOOL_NAME}.\nAvailable deferred tools:\n{catalog}")
            };
            let mut bridge = json!({
                "type": "function",
                "name": GET_TOOL_SPEC_NAME,
                "description": description,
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
            });
            if compact {
                // Responses must not normalize the alternative selectors into
                // three mandatory fields. Other providers project parameters.
                bridge["strict"] = json!(false);
                bridge["parameters"]
                    .as_object_mut()
                    .unwrap()
                    .remove("required");
                let props = &mut bridge["parameters"]["properties"];
                props["query"] = json!({ "type": "string", "description": "Match all keywords in names or descriptions (case-insensitive)." });
                props["namespace"] = json!({ "type": "string", "description": "Exact namespace; optionally narrow with query." });
            }
            wire_specs.push(bridge);
            wire_specs.push(json!({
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
        let by_name = entries
            .iter()
            .enumerate()
            .map(|(i, e)| (e.name.clone(), i))
            .collect();
        Self {
            entries,
            by_name,
            wire_specs,
            fingerprint,
        }
    }
}

fn compact_index(deferred: &[&CatalogEntry], fingerprint: &str) -> String {
    let mut counts = BTreeMap::new();
    for entry in deferred {
        *counts.entry(entry.namespace.as_str()).or_insert(0usize) += 1;
    }
    let mut namespaces: Vec<_> = counts.into_iter().collect();
    namespaces.sort_unstable_by(|(a, an), (b, bn)| bn.cmp(an).then(a.cmp(b)));
    // Bound even a catalog with one long, distinct namespace per tool. Do
    // not truncate an identifier into a name the model cannot actually use.
    let printable = |s: &str| s.len() <= 64 && !s.chars().any(char::is_control);
    let mut index: Vec<_> = namespaces
        .iter()
        .filter(|(ns, _)| printable(ns))
        .take(MAX_NAMESPACES)
        .map(|(ns, count)| format!("{ns} ({count})"))
        .collect();
    if namespaces.len() > index.len() {
        index.push(format!(
            "+{} more; search by query",
            namespaces.len() - index.len()
        ));
    }

    // Static priorities, not invocation counters: looking up a tool must never
    // reorder the next request. Fill unused slots with deterministic examples.
    const COMMON: &[&str] = &[
        "Read",
        "Grep",
        "Glob",
        "Edit",
        "ExecCommand",
        "Write",
        "Ls",
        "WebFetch",
        "memory_search",
        "search",
        "list",
        "get",
    ];
    let mut ranked: Vec<_> = deferred
        .iter()
        .filter(|e| printable(&e.name))
        .map(|e| {
            let rank = COMMON.iter().position(|n| {
                e.name.eq_ignore_ascii_case(n) || e.local_name.eq_ignore_ascii_case(n)
            });
            (rank.unwrap_or(COMMON.len()), e.name.as_str())
        })
        .collect();
    ranked.sort_unstable();
    let common = ranked
        .iter()
        .take(MAX_ENTRY_POINTS)
        .map(|(_, n)| *n)
        .collect::<Vec<_>>()
        .join(", ");
    format!("Inspect deferred tools before using {CALL_DEFERRED_TOOL_NAME}. Supply exact names, or search by query and/or namespace.\nCatalog {fingerprint} ({} deferred).\nNamespaces: {}.\nCommon tools / examples: {common}.",
        deferred.len(), index.join(", "))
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

    fn dummy(name: &'static str, exposure: ToolExposure) -> Arc<dyn KernelTool> {
        Arc::new(DummyTool { name, exposure })
    }

    #[test]
    fn duplicate_registrations_leave_the_original_instance_and_scope_intact() {
        let reg = ToolRegistry::new();
        let owner = ScopeId::new();
        let other = ScopeId::new();
        let first = dummy("Read", ToolExposure::Eager);
        let duplicate = dummy("Read", ToolExposure::Deferred);
        reg.try_register(owner, first.clone()).unwrap();
        for scope in [owner, other] {
            let err = reg.try_register(scope, duplicate.clone()).unwrap_err();
            assert!(err.contains("Read"), "{err}");
        }
        reg.register(other, duplicate.clone()); // The compatibility API also refuses to overwrite.
        assert_eq!(reg.list_names(), ["Read"]);
        assert_eq!(reg.unregister_scope(other), 0);
        assert!(Arc::ptr_eq(&reg.get("Read").unwrap(), &first));
        assert_eq!(reg.wire_tool_specs().len(), 1);
        assert_eq!(reg.unregister_scope(owner), 1);
        assert!(reg.get("Read").is_none());
        reg.try_register(other, duplicate).unwrap();
    }

    #[test]
    fn builtin_handoff_keeps_the_active_instance_until_explicit_unmount() {
        let reg = ToolRegistry::new();
        let owner = ScopeId::new();
        let next = ScopeId::new();
        let first = dummy("Edit", ToolExposure::Eager);
        let replacement = dummy("Edit", ToolExposure::Deferred);
        reg.register(owner, first.clone());
        reg.register(owner, replacement.clone()); // Duplicate, not a handoff.
        assert!(reg.try_register(next, replacement.clone()).is_err());

        reg.register(next, replacement.clone());
        assert!(Arc::ptr_eq(&reg.get("Edit").unwrap(), &first));
        assert_eq!(reg.list_names(), ["Edit"]);
        assert_eq!(reg.wire_tool_specs()[0]["name"], "Edit");
        assert_eq!(reg.unregister_scope(next), 1); // Rollback discards only the waiter.
        assert!(Arc::ptr_eq(&reg.get("Edit").unwrap(), &first));

        reg.register(next, replacement.clone());
        reg.register(next, first.clone()); // The pending scope cannot register twice either.
        assert_eq!(reg.unregister_scope(owner), 1);
        assert!(Arc::ptr_eq(&reg.get("Edit").unwrap(), &replacement));
        assert_eq!(reg.wire_tool_specs()[0]["name"], GET_TOOL_SPEC_NAME);
        assert_eq!(reg.unregister_scope(next), 1);
        assert!(reg.list_names().is_empty());
    }

    #[test]
    fn external_wire_name_collision_rejects_the_entire_batch() {
        let reg = ToolRegistry::new();
        let owner = ScopeId::new();
        let next = ScopeId::new();
        // Force the same wire name without depending on finding a real digest collision.
        let first = dummy("digest", ToolExposure::Deferred);
        let collision = dummy("digest", ToolExposure::Deferred);
        let key = (String::from("a_b"), String::from("c"));
        reg.try_register_external_batch(owner, "mcp", [(key.clone(), first.clone())])
            .unwrap();
        for (catalog, other_key) in [("mcp", ("a".into(), "b_c".into())), ("other", key.clone())] {
            let err = reg
                .try_register_external_batch(
                    next,
                    catalog,
                    [
                        (
                            ("a".into(), "new".into()),
                            dummy("new", ToolExposure::Deferred),
                        ),
                        (other_key, collision.clone()),
                    ],
                )
                .unwrap_err();
            assert!(err.contains("digest"), "{err}");
            assert!(reg.get("new").is_none());
        }
        reg.register(next, collision); // A built-in cannot queue behind a strict external name.
        assert_eq!(reg.unregister_scope(next), 0);
        assert!(Arc::ptr_eq(&reg.get("digest").unwrap(), &first));
    }

    #[test]
    fn synthetic_dispatch_names_cannot_be_claimed_by_registered_tools() {
        let reg = ToolRegistry::new();
        let scope = ScopeId::new();
        for name in [GET_TOOL_SPEC_NAME, CALL_DEFERRED_TOOL_NAME] {
            let err = reg
                .try_register(
                    scope,
                    Arc::new(DummyTool {
                        name,
                        exposure: ToolExposure::Eager,
                    }),
                )
                .unwrap_err();
            assert!(err.contains(name) && err.contains("reserved"), "{err}");
            reg.register(scope, dummy(name, ToolExposure::Eager));
            assert!(reg.get(name).is_none());
        }
        assert!(reg.wire_tool_specs().is_empty());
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
        assert_eq!(
            names,
            vec!["Read", GET_TOOL_SPEC_NAME, CALL_DEFERRED_TOOL_NAME]
        );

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
