//! In-process `Memory2Extension` bridging `flint-memory2` directly into `flint-kernel`.
//!
//! - Registers `memory_search`, `memory_remember`, and `memory_forget` as `ToolExposure::Deferred`
//!   so persistent memory never bloats top-level prompt-cache tool schemas.
//! - Prepends a startup summary and recall to the first user message. Later turns get only
//!   small, relevant, previously unseen facts; the system prompt is never modified.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;

use async_trait::async_trait;
use dashmap::DashMap;
use flint_kernel::{
    BeforeTurnInput, ExtensionMountCtx, KernelExtension, KernelTool, PermissionIntent, ToolCtx,
    ToolError, ToolExposure, ToolOutput, ToolUpdateSink,
};
use flint_memory2::{
    engine::MemoryReadSnapshot,
    handle_tool_call,
    text::{normalize_whitespace, truncate_bytes, truncate_chars},
    tool_specs, MemoryAccessPolicy, MemoryDurability, MemoryEngine, MemoryError, MemoryResult,
    MemoryRoots, MemoryScope, MemorySearchRequest, MemorySearchResponse, MemoryToolSpec,
};
use serde_json::Value;
use tokio::sync::Mutex;

#[derive(Debug, Clone, Default)]
pub struct Memory2ExtensionConfig {
    pub workspace_root: Option<PathBuf>,
    pub assistant_id: Option<String>,
    /// Host-resolved assistant workspace, independent of the current project cwd.
    pub assistant_root: Option<PathBuf>,
    pub is_assistant_workspace: bool,
    pub prompt_budget_chars: usize,
    /// Access policy enforced at the `flint-memory2` engine and snapshot layer.
    pub access_policy: MemoryAccessPolicy,
    /// Host-supplied explicit memory roots (mandatory when `access_policy` is `RoomIsolated`).
    pub explicit_roots: Option<MemoryRoots>,
    #[cfg(test)]
    sandbox: Option<MemoryRoots>,
}

impl Memory2ExtensionConfig {
    fn roots(&self, session_id: &str) -> flint_memory2::MemoryResult<MemoryRoots> {
        #[cfg(test)]
        if let Some(roots) = &self.sandbox {
            return Ok(roots.clone());
        }
        if let Some(roots) = &self.explicit_roots {
            return Ok(roots.clone());
        }
        if self.access_policy.is_room_isolated() {
            return Err(MemoryError::PolicyDenied(
                "room-isolated memory extension requires explicit room memory roots".into(),
            ));
        }
        // Preserve legacy host-path auto-detection only in the absence of explicit context.
        if !self.is_assistant_workspace && self.assistant_root.is_none() {
            return MemoryEngine::default_roots(
                self.workspace_root.as_deref(),
                self.assistant_id.as_deref(),
                Some(session_id),
            );
        }
        MemoryEngine::roots_for_workspace_with_assistant_root(
            self.workspace_root.as_deref(),
            self.assistant_cwd(),
            self.assistant_id.as_deref(),
            self.assistant_root.as_deref(),
            Some(session_id),
        )
    }

    fn assistant_cwd(&self) -> bool {
        self.is_assistant_workspace
            || self
                .workspace_root
                .as_deref()
                .zip(self.assistant_root.as_deref())
                .is_some_and(|(cwd, root)| {
                    if cwd == root {
                        return true;
                    }
                    match (cwd.canonicalize(), root.canonicalize()) {
                        (Ok(cwd), Ok(root)) => cwd.starts_with(root),
                        _ => cwd.starts_with(root),
                    }
                })
    }

    pub fn for_workspace(workspace_root: PathBuf) -> Self {
        Self {
            workspace_root: Some(workspace_root),
            assistant_id: None,
            assistant_root: None,
            is_assistant_workspace: false,
            prompt_budget_chars: 3200,
            access_policy: MemoryAccessPolicy::Unrestricted,
            explicit_roots: None,
            #[cfg(test)]
            sandbox: None,
        }
    }

    /// Host-constructed room-isolated memory configuration for Collab Room turns.
    /// Hard-blocks Global and Assistant memory scopes and never falls back to default roots.
    pub fn for_collab_room(
        room_id: impl Into<String>,
        room_memory_dir: PathBuf,
        project_workspace_root: Option<PathBuf>,
        allow_project_memory_read: bool,
    ) -> Self {
        let mut explicit_roots = MemoryRoots::for_room(room_memory_dir);
        if allow_project_memory_read {
            if let Some(ws) = project_workspace_root.as_deref() {
                explicit_roots = explicit_roots.with_project(ws.join(".flint").join("memory"), ws);
            }
        }
        Self {
            workspace_root: project_workspace_root,
            assistant_id: None,
            assistant_root: None,
            is_assistant_workspace: false,
            prompt_budget_chars: 2400,
            access_policy: MemoryAccessPolicy::room_isolated(room_id, allow_project_memory_read),
            explicit_roots: Some(explicit_roots),
            #[cfg(test)]
            sandbox: None,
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
    fn search(
        self,
        roots: MemoryRoots,
        policy: MemoryAccessPolicy,
    ) -> Result<MemorySearchResponse, String> {
        if self.query.trim().is_empty() {
            return Err("memory_search requires a non-empty query".into());
        }
        if let Some(scope) = self.scope {
            if !policy.allows_read_scope(scope) {
                return Ok(MemorySearchResponse {
                    query: self.query,
                    hits: Vec::new(),
                    degraded: Some("Requested memory scope is blocked by room isolation policy".into()),
                    candidate_count: 0,
                    embedding_model: None,
                });
            }
        }
        let snapshot = MemoryReadSnapshot::load_with_policy(&roots, self.scope, policy)
            .map_err(|e| e.to_string())?;
        let mut result = snapshot
            .search_keyword(MemorySearchRequest {
                query: self.query,
                scope: self.scope,
                limit: self.limit,
                include_superseded: self.include_superseded,
                durability: self.durability,
                track_access: Some(false),
            })
            .map_err(|e| e.to_string())?;
        result.degraded = Some("Read-only retrieval uses the keyword index in memory".into());
        Ok(result)
    }
}

struct Memory2KernelTool {
    spec: MemoryToolSpec,
    search_only: bool,
    cfg: Memory2ExtensionConfig,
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
        mut input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let roots = self
            .cfg
            .roots(&ctx.session_id)
            .map_err(|e| ToolError::Execution(e.to_string()))?;
        let policy = self.cfg.access_policy.clone();
        if self.search_only {
            if self.spec.name != flint_memory2::TOOL_MEMORY_SEARCH {
                return Err(ToolError::PermissionDenied("Read-only memory view".into()));
            }
            flint_memory2::mcp_tools::normalize_tool_arguments(self.spec.name, &mut input);
            let query: ReadOnlyQuery = serde_json::from_value(input)
                .map_err(|e| ToolError::InvalidInput(e.to_string()))?;
            let result = tokio::task::spawn_blocking(move || query.search(roots, policy))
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
        let engine =
            tokio::task::spawn_blocking(move || MemoryEngine::open_with_policy(roots, policy))
                .await
                .map_err(|e| ToolError::Execution(e.to_string()))?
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

const FOLLOW_UP_ENTRIES: usize = 2;
const FOLLOW_UP_BYTES: usize = 600;
const FOLLOW_UP_HEADER: &str = "### Relevant Recalled Memories";

#[derive(Default)]
struct SessionRecall {
    started: bool,
    injected: HashSet<String>,
    last_terms: Vec<String>,
    last_snapshot: Option<MemoryReadSnapshot>,
}

impl SessionRecall {
    async fn start(
        &mut self,
        cfg: Memory2ExtensionConfig,
        session_id: String,
        search_only: bool,
        query: &str,
    ) -> Option<String> {
        let query = query.trim();
        let keyword_query = query.to_owned();
        let (engine, (summary, ids), snapshot, mut hits) =
            tokio::task::spawn_blocking(move || -> MemoryResult<_> {
                let roots = cfg.roots(&session_id)?;
                let policy = cfg.access_policy.clone();
                let snapshot = MemoryReadSnapshot::load_with_policy(&roots, None, policy.clone())?;
                let budget = if search_only {
                    cfg.prompt_budget_chars.max(800)
                } else {
                    cfg.prompt_budget_chars.clamp(800, 4_000)
                };
                let summary = snapshot.summary_with_ids(budget)?;
                let engine = if search_only {
                    None
                } else {
                    Some(MemoryEngine::open_with_policy(roots, policy)?)
                };
                let hits = if search_only && !keyword_query.is_empty() {
                    snapshot
                        .search_keyword(MemorySearchRequest {
                            query: keyword_query,
                            limit: Some(4),
                            ..Default::default()
                        })
                        .ok()
                        .map(|r| r.hits.into_iter().map(|h| h.entry).collect())
                        .unwrap_or_default()
                } else {
                    Vec::new()
                };
                Ok((engine, summary, snapshot, hits))
            })
            .await
            .ok()?
            .ok()?;
        if let Some(engine) = engine.filter(|_| !query.is_empty()) {
            // Preserve the startup hybrid search and its five-second deadline.
            let request = MemorySearchRequest {
                query: query.to_owned(),
                limit: Some(4),
                track_access: Some(false),
                ..Default::default()
            };
            hits = match tokio::time::timeout(
                std::time::Duration::from_secs(5),
                engine.search_snapshot(snapshot.clone(), request),
            )
            .await
            {
                Ok(Ok(result)) => result.hits.into_iter().map(|h| h.entry).collect(),
                _ => {
                    tracing::warn!("memory: startup recall unavailable; continuing with summary");
                    Vec::new()
                }
            };
        }
        // Commit only after all await points: an interrupted startup didn't inject anything.
        self.last_snapshot = Some(snapshot);
        self.started = true;
        self.last_terms = follow_up_terms(query);
        self.injected.extend(ids);
        let mut recalled = Vec::new();
        for entry in hits {
            if self.injected.insert(entry.id) {
                recalled.push(format!(
                    "- [{}] {}: {}",
                    entry.scope.label(),
                    entry.title,
                    truncate_chars(&normalize_whitespace(&entry.text), 160, "…")
                ));
            }
        }
        let has_summary = !summary.starts_with("# Memory (0 entries");
        if !has_summary && recalled.is_empty() {
            return None;
        }
        let mut note = if search_only {
            "## Flint Persistent Memory (read-only)\nUse memory_search to consult durable facts.\n"
                .to_owned()
        } else {
            flint_memory2::engine::AGENT_MEMORY_GUIDE.to_owned()
        };
        if has_summary {
            note.push('\n');
            note.push_str(summary.trim_end());
            note.push('\n');
        }
        if !recalled.is_empty() {
            note.push_str("\n### Relevant Recalled Memories\n");
            note.push_str(&recalled.join("\n"));
            note.push('\n');
        }
        Some(note)
    }

    async fn follow_up(
        &mut self,
        cfg: &Memory2ExtensionConfig,
        session_id: &str,
        query: &str,
    ) -> Option<String> {
        let terms = follow_up_terms(query);
        if terms.is_empty() {
            return None;
        }
        let same_terms = terms == self.last_terms;
        let query = terms.join(" ");
        let (cfg, session_id) = (cfg.clone(), session_id.to_owned());
        let previous = self.last_snapshot.clone();
        let (snapshot, hits) = tokio::task::spawn_blocking(move || {
            let roots = cfg.roots(&session_id).ok()?;
            let snapshot =
                MemoryReadSnapshot::load_with_policy(&roots, None, cfg.access_policy.clone())
                    .ok()?;
            if same_terms
                && previous
                    .as_ref()
                    .is_some_and(|old| snapshot.same_version(old))
            {
                return Some((snapshot, Vec::new()));
            }
            let hits = snapshot
                .search_keyword(MemorySearchRequest {
                    query,
                    limit: Some(16),
                    ..Default::default()
                })
                .ok()?;
            Some((snapshot, hits.hits.into_iter().map(|h| h.entry).collect()))
        })
        .await
        .ok()??;
        self.last_snapshot = Some(snapshot);
        let mut note = FOLLOW_UP_HEADER.to_owned();
        let mut count = 0;
        // Reserve the final newline even when both UTF-8 lines are truncated.
        let line_budget = (FOLLOW_UP_BYTES - FOLLOW_UP_HEADER.len() - 1) / FOLLOW_UP_ENTRIES;
        for entry in hits {
            if self.injected.contains(&entry.id) {
                continue;
            }
            // The keyword ranker can relax AND to substring OR. Don't inject a
            // weak incidental match just because it ranked first in an empty field.
            let words = flint_memory2::text::token_set(&format!(
                "{} {} {}",
                entry.title,
                entry.text,
                entry.tags.join(" ")
            ));
            let matched: Vec<_> = terms.iter().filter(|t| words.contains(*t)).collect();
            if matched.len() < terms.len().min(2) {
                continue;
            }
            // A long CJK query can share two incidental bigrams with an
            // unrelated entry. Require a third hit unless a full term matched.
            if matched.len() < 3
                && matched.iter().all(|t| is_cjk_bigram(t))
                && terms.iter().filter(|t| is_cjk_bigram(t)).count() >= 3
            {
                continue;
            }
            let line = format!(
                "\n- [{}] {}: {}",
                entry.scope.label(),
                truncate_bytes(&entry.title, 80, "…"),
                normalize_whitespace(&entry.text)
            );
            note.push_str(&truncate_bytes(&line, line_budget, "…"));
            self.injected.insert(entry.id);
            count += 1;
            if count == FOLLOW_UP_ENTRIES {
                break;
            }
        }
        self.last_terms = terms;
        note.push('\n');
        (count != 0).then_some(note)
    }
}

fn is_cjk_bigram(term: &str) -> bool {
    term.chars().count() == 2 && term.chars().all(flint_memory2::text::is_cjk)
}

/// Bounded local keywords (including CJK bigrams), not an embedding of every utterance.
/// Ignore conversational glue so acknowledgements don't recall unrelated entries.
fn follow_up_terms(query: &str) -> Vec<String> {
    const GLUE: &[&str] = &[
        "about", "ahead", "and", "are", "can", "continue", "could", "did", "does", "for", "from",
        "good", "got", "how", "it", "know", "now", "okay", "our", "please", "proceed", "remind",
        "sounds", "sure", "tell", "thank", "thanks", "that", "the", "then", "this", "was", "what",
        "which", "with", "would", "yes", "you", "your", "好的", "可以", "谢谢", "继续", "收到",
        "明白", "这个", "那个", "我们", "你们", "现在", "一下", "什么", "怎么", "如何", "帮我",
        "看看", "请问", "需要", "相关", "问题", "处理", "之前", "上次", "还是", "然后",
    ];
    flint_memory2::tokenize(&query.chars().take(512).collect::<String>())
        .into_iter()
        .filter(|term| {
            let min_len = if term.chars().any(flint_memory2::text::is_cjk) {
                2
            } else {
                3
            };
            term.chars().filter(|c| c.is_alphanumeric()).count() >= min_len
                && !GLUE.contains(&term.as_str())
        })
        .take(16)
        .collect()
}

pub struct Memory2Extension {
    cfg: Memory2ExtensionConfig,
    sessions: DashMap<String, Arc<Mutex<SessionRecall>>>,
    search_only: bool,
}

impl Memory2Extension {
    pub fn new(cfg: Memory2ExtensionConfig) -> Self {
        Self {
            cfg,
            sessions: DashMap::new(),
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
            }));
        }
        Ok(())
    }

    async fn on_unmount(&self) {
        self.sessions.clear();
    }

    async fn before_turn(&self, input: &mut BeforeTurnInput) {
        if self.cfg.access_policy.is_room_isolated() {
            if let Err(err) = self.cfg.roots(&input.session_id) {
                input.abort_reason = Some(format!(
                    "fail-closed: room-isolated memory context unavailable: {err}"
                ));
                return;
            }
        }
        // Daemon wakeups share the user wire role. Never use log tails or
        // delegation reports as queries, or consume the session's recall IDs.
        if matches!(
            input.user_text.trim_start().lines().next(),
            Some(
                "[Flint Background Job Completed]"
                    | "[Flint Background Job Failed]"
                    | "[Flint Background Job Cancelled]"
                    | "[Flint Background Job Update]"
                    | "[Flint Super-Agent Delegation Delivery]"
            )
        ) {
            return;
        }
        let session = self
            .sessions
            .entry(input.session_id.clone())
            .or_default()
            .clone();
        let mut session = session.lock().await;
        // 避免会话在热切换 preset 或重建扩展后（turn_index > 1）重复灌入全量 Memory 2.0 启动指南与摘要；
        // 仅在首轮（turn_index <= 1）执行完整 startup 注入，后续轮次统一走轻量增量 follow_up。
        let note = if !session.started && input.turn_index <= 1 {
            session
                .start(
                    self.cfg.clone(),
                    input.session_id.clone(),
                    self.search_only,
                    &input.user_text,
                )
                .await
        } else {
            if !session.started {
                session.started = true;
            }
            session
                .follow_up(&self.cfg, &input.session_id, &input.user_text)
                .await
        };
        if let Some(note) = note {
            input.prepended_notes.push(note);
        }
    }
}

#[cfg(test)]
#[path = "memory2_read_tests.rs"]
mod memory2_read_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use flint_kernel::{
        invoke_registered_tool, ApprovalDecision, ExtensionRuntime, HostPorts, KernelConfig,
        PermissionPort, PermissionRequest, ScopeId, ToolRegistry,
    };
    use flint_memory2::{
        MarkdownStore, MemoryEngine, MemoryRoots, TOOL_MEMORY_FORGET, TOOL_MEMORY_REMEMBER,
        TOOL_MEMORY_SEARCH,
    };
    use serde_json::json;

    fn snapshot(dir: &std::path::Path) -> std::collections::BTreeMap<PathBuf, Vec<u8>> {
        let mut files = std::collections::BTreeMap::new();
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                files.insert(path.clone(), Vec::new());
                files.extend(snapshot(&path));
            } else {
                files.insert(path.clone(), std::fs::read(path).unwrap());
            }
        }
        files
    }

    fn sandbox_config(roots: &MemoryRoots) -> Memory2ExtensionConfig {
        Memory2ExtensionConfig {
            sandbox: Some(roots.clone()),
            prompt_budget_chars: 800,
            ..Default::default()
        }
    }

    async fn turn(ext: &Memory2Extension, session: &str, index: u64, text: &str) -> Option<String> {
        let mut input = BeforeTurnInput {
            session_id: session.into(),
            turn_id: format!("turn-{index}"),
            turn_index: index,
            user_text: text.into(),
            prepended_notes: vec!["existing note".into()],
            abort_reason: None,
        };
        ext.before_turn(&mut input).await;
        assert_eq!(input.user_text, text);
        assert!(input.abort_reason.is_none());
        assert_eq!(input.prepended_notes.remove(0), "existing note");
        assert!(input.prepended_notes.len() <= 1);
        input.prepended_notes.pop()
    }

    #[test]
    fn explicit_assistant_cwd_is_not_an_independent_project() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("assistant");
        let mut cfg = Memory2ExtensionConfig::for_workspace(root.clone());
        cfg.assistant_root = Some(root.clone());
        assert!(cfg.assistant_cwd());
        cfg.workspace_root = Some(root.join("nested"));
        assert!(cfg.assistant_cwd());
        cfg.workspace_root = Some(dir.path().join("assistant-project"));
        assert!(!cfg.assistant_cwd());
        std::fs::create_dir(&root).unwrap();
        std::fs::create_dir(dir.path().join("project")).unwrap();
        cfg.workspace_root = Some(root.join("..").join("project"));
        assert!(!cfg.assistant_cwd());
        cfg.is_assistant_workspace = true;
        assert!(cfg.assistant_cwd());
    }

    #[tokio::test]
    async fn follow_up_rejects_incidental_bigrams_but_keeps_specific_topic() {
        let dir = tempfile::tempdir().unwrap();
        let roots = MemoryRoots::sandbox(dir.path());
        let store = MarkdownStore::new(roots.clone());
        store
            .remember(&flint_memory2::MemoryRememberRequest {
                text: "数据库备份在周日执行。".into(),
                ..Default::default()
            })
            .unwrap();
        let ext = Memory2Extension::search_only(sandbox_config(&roots));
        assert!(follow_up_terms("好的，继续，处理，这个，问题").is_empty());
        // Only 数据 and 执行 overlap, not the requested topic.
        assert!(turn(&ext, "s", 2, "数据清洗执行报告").await.is_none());
        let note = turn(&ext, "s", 3, "数据库备份").await.unwrap();
        assert!(note.starts_with("### Relevant Recalled Memories\n- ["));
        assert!(note.ends_with("周日执行。\n"), "{note}");
        assert!(turn(&ext, "s", 4, "备份").await.is_none());
    }

    #[tokio::test]
    async fn daemon_callbacks_do_not_start_or_consume_recall() {
        let dir = tempfile::tempdir().unwrap();
        let roots = MemoryRoots::sandbox(dir.path());
        MarkdownStore::new(roots.clone())
            .remember(&flint_memory2::MemoryRememberRequest {
                text: "vector rebuild uses checkpoint seven".into(),
                ..Default::default()
            })
            .unwrap();
        let ext = Memory2Extension::new(sandbox_config(&roots));
        for header in [
            "[Flint Background Job Completed]",
            "[Flint Background Job Failed]",
            "[Flint Background Job Cancelled]",
            "[Flint Background Job Update]",
            "[Flint Super-Agent Delegation Delivery]",
        ] {
            let callback = format!("  {header}\r\nvector rebuild");
            for index in [1, 2] {
                assert!(turn(&ext, "s", index, &callback).await.is_none());
            }
        }
        assert!(ext.sessions.is_empty());
        let note = turn(&ext, "s", 3, "vector rebuild").await.unwrap();
        assert!(note.contains("checkpoint seven"));
    }

    #[tokio::test]
    async fn mounted_chinese_topic_shift_changes_only_the_new_user_notes() {
        let dir = tempfile::tempdir().unwrap();
        let roots = MemoryRoots::sandbox(dir.path());
        let store = MarkdownStore::new(roots.clone());
        let add = |text: &str| {
            store
                .remember(&flint_memory2::MemoryRememberRequest {
                    text: text.into(),
                    ..Default::default()
                })
                .unwrap()
        };
        add("会议记录按日期归档。");
        let runtime = ExtensionRuntime::new();
        let registry = ToolRegistry::new();
        let session_dir = dir.path().join("fixture-session");
        let cfg = KernelConfig::default();
        let ports = HostPorts::local_default(dir.path());
        runtime
            .mount(
                ScopeId::new(),
                Arc::new(Memory2Extension::search_only(sandbox_config(&roots))),
                &registry,
                "mounted",
                &session_dir,
                &cfg,
                &ports,
            )
            .await
            .unwrap();

        let system = "Unchanged system.
保持原样。
";
        let prompt = runtime.render_system_prompt(system);
        assert_eq!(prompt.as_bytes(), system.as_bytes());
        for (index, query, expected) in [
            (0, "会议记录", Some("按日期归档")),
            (1, "好的", None),
            (2, "继续", None),
            (3, "ok", None),
            (4, "数据库备份", Some("周日执行")),
            (5, "数据库备份", None),
        ] {
            if index == 1 {
                add("数据库备份在每周日执行。");
            }
            let mut input = BeforeTurnInput {
                session_id: "mounted".into(),
                turn_id: format!("t{index}"),
                turn_index: index,
                user_text: query.into(),
                prepended_notes: Vec::new(),
                abort_reason: None,
            };
            runtime.run_before_turn(&mut input).await;
            assert_eq!(input.user_text, query);
            match expected {
                None => assert!(input.prepended_notes.is_empty(), "{query}"),
                Some(snippet) => {
                    assert_eq!(input.prepended_notes.len(), 1);
                    assert!(input.prepended_notes[0].contains(snippet));
                }
            }
            assert_eq!(
                runtime.render_system_prompt(system).as_bytes(),
                prompt.as_bytes()
            );
        }
    }

    #[tokio::test]
    async fn research_empty_turns_do_not_initialize_any_layout() {
        let dir = tempfile::tempdir().unwrap();
        let ext = Memory2Extension::search_only(sandbox_config(&MemoryRoots::sandbox(dir.path())));
        for (i, query) in ["launch procedure", "database schema"]
            .into_iter()
            .enumerate()
        {
            assert!(turn(&ext, "empty", i as u64 + 1, query).await.is_none());
            assert!(snapshot(dir.path()).is_empty());
        }
    }

    #[tokio::test]
    async fn read_write_turns_keep_startup_recall_then_inject_only_new_relevant_facts() {
        multi_turn(false).await;
    }

    #[tokio::test]
    async fn research_turns_recall_without_changing_any_files() {
        multi_turn(true).await;
    }

    #[tokio::test]
    async fn follow_ups_observe_external_markdown_changes_in_a_live_session() {
        for search_only in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let roots = MemoryRoots::sandbox(dir.path());
            let cfg = sandbox_config(&roots);
            let ext = if search_only {
                Memory2Extension::search_only(cfg)
            } else {
                Memory2Extension::new(cfg)
            };
            let store = MarkdownStore::new(roots.clone());
            let remember = |scope, topic: Option<&str>, text: &str| {
                store
                    .remember(&flint_memory2::MemoryRememberRequest {
                        scope: Some(scope),
                        topic: topic.map(str::to_owned),
                        text: text.into(),
                        ..Default::default()
                    })
                    .unwrap()
            };

            assert!(turn(&ext, "live", 1, "launch checklist").await.is_none());
            // External writes bypass the engine (and its persistent keyword DB).
            remember(
                MemoryScope::Global,
                None,
                "launch checklist uses the green binder",
            );
            assert!(turn(&ext, "live", 2, "launch checklist")
                .await
                .unwrap()
                .contains("green binder"));

            let retired = remember(
                MemoryScope::Project,
                Some("hardware"),
                "coolant circuit uses copper",
            );
            assert!(turn(&ext, "live", 3, "orbit telemetry").await.is_none());

            // The RAM index now includes this never-injected row. ID dedup must
            // not mask a stale hit when only the existing topic file changes.
            assert!(store.forget(&retired.id).unwrap());
            assert!(turn(&ext, "live", 4, "coolant circuit").await.is_none());
            remember(
                MemoryScope::Project,
                Some("hardware"),
                "coolant circuit uses ceramic",
            );
            let before = snapshot(dir.path());
            let delta = turn(&ext, "live", 5, "coolant circuit").await.unwrap();
            assert!(
                delta.contains("ceramic") && !delta.contains("copper"),
                "{delta}"
            );
            assert!(turn(&ext, "live", 6, "coolant circuit").await.is_none());
            assert_eq!(snapshot(dir.path()), before);
            assert!(
                !roots.index_db.exists(),
                "neither recall mode initializes the disk index"
            );
        }
    }

    async fn multi_turn(search_only: bool) {
        let dir = tempfile::tempdir().unwrap();
        let roots = MemoryRoots::sandbox(dir.path());
        let store = MarkdownStore::new(roots.clone());
        let remember = |title: &str, text: String, pinned: bool| {
            store
                .remember(&flint_memory2::MemoryRememberRequest {
                    title: Some(title.into()),
                    text,
                    pinned,
                    ..Default::default()
                })
                .unwrap()
        };
        // Two of the three pinned lines fit in the startup summary. Use the
        // rendered text to discover which ones, independent of timestamp/UUID order.
        let long = "界".repeat(100);
        for n in 0..3 {
            remember(&format!("anchor{n}"), long.clone(), true);
        }
        remember(
            "Runbook",
            "kestrel launch uses the blue checklist".into(),
            false,
        );
        for n in 0..3 {
            remember(
                "Runbook",
                format!("vector rebuild checkpoint{n} {long}"),
                false,
            );
        }
        remember("Receipt", "thanks for confirming receipt".into(), false);
        let before = snapshot(dir.path());
        assert!(!roots.index_db.exists());
        let cfg = sandbox_config(&roots);
        let ext = if search_only {
            Memory2Extension::search_only(cfg)
        } else {
            Memory2Extension::new(cfg)
        };

        let first = turn(&ext, "s", 1, "kestrel launch").await.unwrap();
        assert!(
            first.contains("# Memory (") && first.contains("blue checklist"),
            "{first}"
        );
        assert_eq!(first.contains("memory_remember"), !search_only);
        assert!(!first.contains("checkpoint"));
        let anchors: Vec<_> = (0..3).map(|n| format!("anchor{n}")).collect();
        let (visible, omitted): (Vec<_>, Vec<_>) =
            anchors.iter().partition(|k| first.contains(k.as_str()));
        assert_eq!((visible.len(), omitted.len()), (2, 1));
        assert!(turn(&ext, "s", 2, visible[0]).await.is_none()); // summary ID
        assert!(turn(&ext, "s", 3, "kestrel").await.is_none()); // extra recall ID
        assert!(turn(&ext, "s", 4, "Thanks!").await.is_none()); // matches an unseen entry, but not substantive
        assert!(turn(&ext, "s", 5, "vector telescope").await.is_none());
        let delta = turn(&ext, "s", 6, "vector rebuild").await.unwrap();
        assert!(!delta.contains("# Memory (") && !delta.contains("blue checklist"));
        assert_eq!(delta.matches("checkpoint").count(), 2, "{delta}");
        assert!(delta.len() <= 600 && delta.contains('…'), "{delta}");
        assert_eq!(delta.matches("\n- [").count(), 2);
        assert!(delta.ends_with("…\n"), "{delta}");
        assert!(turn(&ext, "s", 7, "vector rebuild").await.is_none());
        // Same title is not an identity, and omitted summary rows weren't injected.
        assert!(turn(&ext, "s", 8, omitted[0])
            .await
            .unwrap()
            .contains(omitted[0].as_str()));
        let remaining = turn(&ext, "s", 9, "vector").await.unwrap();
        assert_eq!(remaining.matches("checkpoint").count(), 1);
        for n in 0..3 {
            let marker = format!("checkpoint{n}");
            assert_ne!(delta.contains(&marker), remaining.contains(&marker));
        }
        assert!(turn(&ext, "s", 10, "vector rebuild").await.is_none());
        assert!(turn(&ext, "another", 1, "kestrel launch")
            .await
            .unwrap()
            .contains("blue checklist"));
        if search_only {
            assert_eq!(snapshot(dir.path()), before);
        }
    }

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
        let before = snapshot(dir.path());
        assert!(before.contains_key(&roots.index_db));

        let mut ports = HostPorts::local_default(dir.path());
        let cfg = Arc::new(KernelConfig::default());
        let memory_cfg = sandbox_config(&roots);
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
                }),
            );
        }
        let out = invoke_registered_tool(
            "CallDeferredTool",
            TOOL_MEMORY_SEARCH,
            "s",
            json!({"query":"durable","topK":1}),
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

    #[tokio::test]
    async fn remounted_extension_on_later_turn_does_not_reinjection_full_startup_guide() {
        let dir = tempfile::tempdir().unwrap();
        let roots = MemoryRoots::sandbox(dir.path());
        let store = MarkdownStore::new(roots.clone());
        store
            .remember(&flint_memory2::MemoryRememberRequest {
                text: "长时间编译任务统一走远程构建机。".into(),
                ..Default::default()
            })
            .unwrap();

        // 模拟会话第 1 轮后因热切换 preset 重建了一个全新的 Memory2Extension 实例（started == false）。
        let remounted = Memory2Extension::new(sandbox_config(&roots));
        let later_note = turn(&remounted, "sess-remount", 2, "好的，继续").await;
        assert!(
            later_note
                .as_deref()
                .is_none_or(|n| !n.contains("## Flint Persistent Memory")),
            "第 2 轮及以上重挂载不应重复注入全量 Memory 2.0 启动指南，实际={later_note:?}"
        );
    }
}
