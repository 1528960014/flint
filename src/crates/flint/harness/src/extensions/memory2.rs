//! In-process `Memory2Extension` bridging `flint-memory2` directly into `flint-kernel`.
//!
//! - Registers `memory_search`, `memory_remember`, and `memory_forget` as `ToolExposure::Deferred`
//!   so persistent memory never bloats top-level prompt-cache tool schemas.
//! - On turn 1 (`before_turn`), recalls relevant durable facts via `build_memory2_prompt_context`
//!   and prepends them to the first user message (keeping the system prompt byte-immutable).

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use async_trait::async_trait;
use flint_kernel::{
    BeforeTurnInput, ExtensionMountCtx, KernelExtension, KernelTool, PermissionIntent, ToolCtx,
    ToolError, ToolExposure, ToolOutput, ToolUpdateSink,
};
use flint_memory2::{
    build_memory2_prompt_context, handle_tool_call, tool_specs, MarkdownStore, MemoryDurability,
    MemoryEngine, MemoryRoots, MemoryScope, MemorySearchResponse, MemoryToolSpec, SqliteIndex,
};
use serde_json::Value;

#[derive(Debug, Clone, Default)]
pub struct Memory2ExtensionConfig {
    pub workspace_root: Option<PathBuf>,
    pub assistant_id: Option<String>,
    pub is_assistant_workspace: bool,
    pub prompt_budget_chars: usize,
}

impl Memory2ExtensionConfig {
    fn roots(&self, session_id: &str) -> flint_memory2::MemoryResult<MemoryRoots> {
        if !self.is_assistant_workspace {
            return MemoryEngine::default_roots(
                self.workspace_root.as_deref(),
                self.assistant_id.as_deref(),
                Some(session_id),
            );
        }
        MemoryEngine::roots_for_workspace(
            self.workspace_root.as_deref(),
            self.is_assistant_workspace,
            self.assistant_id.as_deref(),
            Some(session_id),
        )
    }

    pub fn for_workspace(workspace_root: PathBuf) -> Self {
        Self {
            workspace_root: Some(workspace_root),
            assistant_id: None,
            is_assistant_workspace: false,
            prompt_budget_chars: 3200,
        }
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadOnlyQuery {
    query: String,
    scope: Option<MemoryScope>,
    limit: Option<usize>,
    include_superseded: Option<bool>,
    durability: Option<MemoryDurability>,
}

impl ReadOnlyQuery {
    // The ordinary search path reconciles the persistent index, tracks access
    // and can refresh stored embeddings. Use the same keyword ranker on a
    // transient SQLite index; never initialize layouts, touch stats or open
    // credentials in a read-only preset.
    fn search(self, roots: MemoryRoots) -> Result<MemorySearchResponse, String> {
        let query = self.query.trim().to_owned();
        if query.is_empty() {
            return Err("memory_search requires a non-empty query".into());
        }
        let scopes = match self.scope {
            Some(scope) if roots.root_for(scope).is_some() => vec![scope],
            Some(_) => return Err("Requested memory scope is unavailable".into()),
            None => roots.configured_scopes(),
        };
        let limit = self.limit.unwrap_or(8).clamp(1, 50);
        let scan = MarkdownStore::new(roots)
            .scan(&scopes)
            .map_err(|e| e.to_string())?;
        let mut index =
            SqliteIndex::open(std::path::Path::new(":memory:")).map_err(|e| e.to_string())?;
        index.sync(&scan).map_err(|e| e.to_string())?;
        let keyword = index
            .search_keyword(
                &query,
                &scan.scope_keys,
                self.include_superseded.unwrap_or(false),
                self.durability,
                (limit * 4).max(20),
            )
            .map_err(|e| e.to_string())?;
        let candidate_count = keyword.len();
        let hits = flint_memory2::fuse(
            keyword,
            vec![],
            &Default::default(),
            &flint_memory2::HybridOptions {
                limit,
                ..Default::default()
            },
        );
        Ok(MemorySearchResponse {
            query,
            hits,
            candidate_count,
            embedding_model: None,
            degraded: Some("Read-only retrieval uses the keyword index in memory".into()),
        })
    }
}

struct Memory2KernelTool {
    spec: MemoryToolSpec,
    search_only: bool,
    cfg: Memory2ExtensionConfig,
    #[cfg(test)]
    sandbox: Option<flint_memory2::MemoryRoots>,
}

#[async_trait]
impl KernelTool for Memory2KernelTool {
    fn name(&self) -> &str {
        self.spec.name
    }

    fn description(&self) -> String {
        self.spec.description.to_string()
    }

    fn input_schema(&self) -> Value {
        self.spec.input_schema.clone()
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Deferred
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        self.spec.name == flint_memory2::TOOL_MEMORY_SEARCH
    }

    fn permission_intents(&self, input: &Value, _ctx: &ToolCtx) -> Vec<PermissionIntent> {
        Memory2Extension::mutation_intent(self.spec.name, input)
            .into_iter()
            .collect()
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let roots = || self.cfg.roots(&ctx.session_id);
        #[cfg(test)]
        let roots = || self.sandbox.clone().map_or_else(roots, Ok);
        let roots = roots().map_err(|e| ToolError::Execution(e.to_string()))?;
        if self.search_only {
            if self.spec.name != flint_memory2::TOOL_MEMORY_SEARCH {
                return Err(ToolError::PermissionDenied("Read-only memory view".into()));
            }
            let query: ReadOnlyQuery = serde_json::from_value(input)
                .map_err(|e| ToolError::InvalidInput(e.to_string()))?;
            let result = tokio::task::spawn_blocking(move || query.search(roots))
                .await
                .map_err(|e| ToolError::Execution(e.to_string()))?
                .map_err(ToolError::Execution)?;
            let result =
                serde_json::to_value(result).map_err(|e| ToolError::Execution(e.to_string()))?;
            return Ok(ToolOutput {
                content_for_llm: result.to_string(),
                structured_result: Some(result),
                ..Default::default()
            });
        }
        let engine = MemoryEngine::open(roots)
            .map_err(|e| ToolError::Execution(format!("memory2 open failed: {e}")))?;

        let result = handle_tool_call(&engine, self.spec.name, &input)
            .await
            .map_err(|e| ToolError::Execution(format!("memory2 {} failed: {e}", self.spec.name)))?;

        Ok(ToolOutput {
            content_for_llm: serde_json::to_string_pretty(&result).unwrap_or_default(),
            structured_result: Some(result),
            ..Default::default()
        })
    }
}

pub struct Memory2Extension {
    cfg: Memory2ExtensionConfig,
    injected_first_turn: AtomicBool,
    search_only: bool,
}

impl Memory2Extension {
    pub fn new(cfg: Memory2ExtensionConfig) -> Self {
        Self {
            cfg,
            injected_first_turn: AtomicBool::new(false),
            search_only: false,
        }
    }

    /// The two host MCP adapters qualify tool names differently. Keep the
    /// canonical Memory 2.0 operation as the policy identity for both.
    pub fn canonical_tool(name: &str) -> Option<&'static str> {
        let lower = name.to_ascii_lowercase();
        [
            flint_memory2::TOOL_MEMORY_SEARCH,
            flint_memory2::TOOL_MEMORY_REMEMBER,
            flint_memory2::TOOL_MEMORY_FORGET,
        ]
        .into_iter()
        .find(|raw| {
            lower == *raw
                || (lower.starts_with("mcp_")
                    && lower
                        .strip_suffix(*raw)
                        .is_some_and(|prefix| prefix.ends_with('_')))
        })
    }

    pub fn mutation_intent(name: &str, input: &Value) -> Option<PermissionIntent> {
        use flint_memory2::{TOOL_MEMORY_FORGET, TOOL_MEMORY_REMEMBER, TOOL_MEMORY_SEARCH};
        // Logical resources: memory scopes span more than the current workspace.
        // Do not resolve or open the store until the host has authorized the operation.
        match Self::canonical_tool(name)? {
            TOOL_MEMORY_SEARCH => None,
            TOOL_MEMORY_REMEMBER => Some(PermissionIntent::WritePath {
                path: format!("memory2:{}", input["scope"].as_str().unwrap_or("default")),
            }),
            TOOL_MEMORY_FORGET => Some(PermissionIntent::DeletePath {
                path: format!(
                    "memory2:entry:{}",
                    input["id"].as_str().unwrap_or("unknown")
                ),
            }),
            _ => None,
        }
    }

    pub fn search_only(cfg: Memory2ExtensionConfig) -> Self {
        Self {
            search_only: true,
            ..Self::new(cfg)
        }
    }
}

#[async_trait]
impl KernelExtension for Memory2Extension {
    fn id(&self) -> &str {
        "flint-memory2"
    }

    async fn on_mount(&self, ctx: &ExtensionMountCtx<'_>) -> Result<(), String> {
        for spec in tool_specs() {
            if self.search_only && spec.name != flint_memory2::TOOL_MEMORY_SEARCH {
                continue;
            }
            ctx.register_tool(Arc::new(Memory2KernelTool {
                spec,
                search_only: self.search_only,
                cfg: self.cfg.clone(),
                #[cfg(test)]
                sandbox: None,
            }));
        }
        Ok(())
    }

    async fn before_turn(&self, input: &mut BeforeTurnInput) {
        if self.injected_first_turn.swap(true, Ordering::SeqCst) {
            return;
        }
        let budget = self.cfg.prompt_budget_chars.max(800);
        if self.search_only {
            if let Ok(roots) = self.cfg.roots(&input.session_id) {
                let query = input.user_text.clone();
                let note = tokio::task::spawn_blocking(move || {
                    let mut summary = MarkdownStore::new(roots.clone()).summary(budget).ok()?;
                    if summary.starts_with("# Memory (0 entries") { return None; }
                    let recall = ReadOnlyQuery { query, scope: None, limit: Some(4), include_superseded: None, durability: None };
                    if let Ok(result) = recall.search(roots) {
                        for hit in result.hits {
                            if !summary.contains(&hit.entry.title) {
                                summary.push_str(&format!("\n- {}: {}", hit.entry.title,
                                    hit.entry.text.chars().take(160).collect::<String>()));
                            }
                        }
                    }
                    Some(format!("## Flint Persistent Memory (read-only)\nUse memory_search to consult durable facts.\n{summary}"))
                }).await;
                if let Ok(Some(note)) = note {
                    input.prepended_notes.push(note);
                }
            }
            return;
        }
        if let Ok(Some(ctx_block)) = build_memory2_prompt_context(
            self.cfg.workspace_root.as_deref(),
            self.cfg.is_assistant_workspace,
            self.cfg.assistant_id.as_deref(),
            Some(&input.session_id),
            Some(&input.user_text),
            budget,
            false,
        )
        .await
        {
            if !ctx_block.trim().is_empty() {
                input.prepended_notes.push(ctx_block);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flint_kernel::{
        invoke_registered_tool, ApprovalDecision, ExtensionRuntime, HostPorts, KernelConfig,
        PermissionPort, PermissionRequest, ScopeId, ToolRegistry,
    };
    use flint_memory2::{
        MemoryEngine, MemoryRoots, TOOL_MEMORY_FORGET, TOOL_MEMORY_REMEMBER, TOOL_MEMORY_SEARCH,
    };
    use serde_json::json;

    struct ReadOnly;
    #[async_trait]
    impl PermissionPort for ReadOnly {
        async fn authorize(&self, req: PermissionRequest) -> ApprovalDecision {
            match (&*req.tool_name, req.intents.as_slice()) {
                (TOOL_MEMORY_REMEMBER, [PermissionIntent::WritePath { .. }])
                | (TOOL_MEMORY_FORGET, [PermissionIntent::DeletePath { .. }]) => {
                    ApprovalDecision::Deny("read only".into())
                }
                _ => panic!("unexpected memory permission request: {:?}", req.intents),
            }
        }
    }

    #[tokio::test]
    async fn research_exposes_only_search_and_denials_preserve_markdown_and_index() {
        let dir = tempfile::tempdir().unwrap();
        let roots = MemoryRoots::sandbox(dir.path());
        let engine = MemoryEngine::open(roots.clone()).unwrap();
        let entry = handle_tool_call(
            &engine,
            TOOL_MEMORY_REMEMBER,
            &json!({"scope":"global","text":"durable sentinel","topic":"fixture"}),
        )
        .await
        .unwrap();
        let path = roots
            .topics_dir_for(flint_memory2::MemoryScope::Global)
            .unwrap()
            .join("fixture.md");
        let markdown = std::fs::read(&path).unwrap();
        drop(engine);
        fn snapshot(dir: &std::path::Path) -> std::collections::BTreeMap<PathBuf, Vec<u8>> {
            let mut files = std::collections::BTreeMap::new();
            for entry in std::fs::read_dir(dir).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    files.extend(snapshot(&path));
                } else {
                    files.insert(path.clone(), std::fs::read(path).unwrap());
                }
            }
            files
        }
        let before = snapshot(dir.path());
        assert!(before.contains_key(&roots.index_db));

        let mut ports = HostPorts::local_default(dir.path());
        let cfg = Arc::new(KernelConfig::default());
        let memory_cfg = Memory2ExtensionConfig::for_workspace(dir.path().to_owned());
        let ext = ExtensionRuntime::new();
        let tools = ToolRegistry::new();
        let scope = ScopeId::new();
        ext.mount(
            scope,
            Arc::new(Memory2Extension::search_only(memory_cfg.clone())),
            &tools,
            "test",
            &dir.path().to_owned(),
            &cfg,
            &ports,
        )
        .await
        .unwrap();
        assert_eq!(tools.list_names(), [TOOL_MEMORY_SEARCH]);

        // Deliberately inject the mutators as another adapter could. Exercise both
        // the host policy (no guard) and the preset hook (permissive host).
        for spec in tool_specs()
            .into_iter()
            .filter(|s| s.name != TOOL_MEMORY_SEARCH)
        {
            tools.register(
                scope,
                Arc::new(Memory2KernelTool {
                    spec,
                    search_only: false,
                    cfg: memory_cfg.clone(),
                    sandbox: Some(roots.clone()),
                }),
            );
        }
        let search = tool_specs()
            .into_iter()
            .find(|s| s.name == TOOL_MEMORY_SEARCH)
            .unwrap();
        tools.register(
            scope,
            Arc::new(Memory2KernelTool {
                spec: search,
                search_only: true,
                cfg: memory_cfg.clone(),
                sandbox: Some(roots.clone()),
            }),
        );
        let out = invoke_registered_tool(
            "CallDeferredTool",
            TOOL_MEMORY_SEARCH,
            "s",
            json!({"query":"durable"}),
            &tools,
            &ext,
            &ports,
            &cfg,
            "test",
            dir.path(),
            "turn",
            Default::default(),
        )
        .await;
        assert!(
            !out.is_error && out.content_for_llm.contains("durable sentinel"),
            "{}",
            out.content_for_llm
        );
        assert_eq!(snapshot(dir.path()), before);
        let allow = ports.permissions.clone();
        ports.permissions = Arc::new(ReadOnly);
        for guarded in [false, true] {
            if guarded {
                ports.permissions = allow.clone();
                ext.mount(
                    scope,
                    Arc::new(crate::extensions::ReadOnlyGuardExtension::new("research")),
                    &tools,
                    "test",
                    &dir.path().to_owned(),
                    &cfg,
                    &ports,
                )
                .await
                .unwrap();
            }
            for (name, args) in [
                (
                    TOOL_MEMORY_REMEMBER,
                    json!({"scope":"global","topic":"fixture","text":"durable forbidden"}),
                ),
                (TOOL_MEMORY_FORGET, json!({"id":entry["entry"]["id"]})),
            ] {
                let out = invoke_registered_tool(
                    "CallDeferredTool",
                    name,
                    "c",
                    args,
                    &tools,
                    &ext,
                    &ports,
                    &cfg,
                    "test",
                    dir.path(),
                    "turn",
                    Default::default(),
                )
                .await;
                assert!(out.is_error, "{}", out.content_for_llm);
                assert!(out.content_for_llm.contains(if guarded {
                    "blocked by hook"
                } else {
                    "permission denied"
                }));
                assert_eq!(std::fs::read(&path).unwrap(), markdown);
                assert_eq!(snapshot(dir.path()), before);
            }
        }
    }
}
