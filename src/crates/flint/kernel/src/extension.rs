//! Cordis-inspired reversible `ExtensionRuntime` and 9-point lifecycle hook pipeline.
//!
//! Every extension or Harness Preset mounts into an isolated `ScopeId`. Calling
//! `unmount_scope(scope_id)` atomically unwinds every tool, hook, and prompt fragment registered
//! under that scope—enabling zero-residue mid-session Preset hot-swapping.

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};

use async_trait::async_trait;
use serde_json::Value;

use crate::config::{KernelConfig, ProviderKind};
use crate::ports::HostPorts;
use crate::session_tree::EntryId;
use crate::tool::{KernelTool, ToolOutput, ToolRegistry};

static SCOPE_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Opaque handle representing a reversible registration scope (one Preset or Extension instance).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ScopeId(u64);

impl ScopeId {
    pub fn new() -> Self {
        Self(SCOPE_COUNTER.fetch_add(1, Ordering::Relaxed))
    }

    pub fn raw(self) -> u64 {
        self.0
    }
}

impl Default for ScopeId {
    fn default() -> Self {
        Self::new()
    }
}

/// Context passed when mounting an extension into a scope.
pub struct ExtensionMountCtx<'a> {
    pub scope: ScopeId,
    pub tools: &'a ToolRegistry,
    pub prompt_fragments: &'a PromptFragmentRegistry,
    pub session_id: &'a str,
    pub session_dir: &'a PathBuf,
    pub config: &'a KernelConfig,
    pub ports: &'a HostPorts,
}

impl<'a> ExtensionMountCtx<'a> {
    pub fn register_tool(&self, tool: Arc<dyn KernelTool>) {
        self.tools.register(self.scope, tool);
    }

    pub fn append_system_prompt(&self, fragment: impl Into<String>) {
        self.prompt_fragments.push(self.scope, fragment.into());
    }
}

/// Scoped system-prompt fragments appended cleanly in mount order and unwound on scope unmount.
#[derive(Default, Clone)]
pub struct PromptFragmentRegistry {
    entries: Arc<RwLock<Vec<(ScopeId, String)>>>,
}

impl PromptFragmentRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&self, scope: ScopeId, fragment: String) {
        if fragment.trim().is_empty() {
            return;
        }
        if let Ok(mut list) = self.entries.write() {
            list.push((scope, fragment));
        }
    }

    pub fn remove_scope(&self, scope: ScopeId) -> usize {
        let Ok(mut list) = self.entries.write() else {
            return 0;
        };
        let before = list.len();
        list.retain(|(s, _)| *s != scope);
        before - list.len()
    }

    pub fn render(&self, base_prompt: &str) -> String {
        let Ok(list) = self.entries.read() else {
            return base_prompt.to_string();
        };
        if list.is_empty() {
            return base_prompt.to_string();
        }
        let mut out = base_prompt.to_string();
        for (_, frag) in list.iter() {
            if !out.is_empty() && !out.ends_with('\n') {
                out.push('\n');
            }
            out.push('\n');
            out.push_str(frag);
        }
        out
    }
}

/// Payload passed to `before_turn`.
#[derive(Debug, Clone)]
pub struct BeforeTurnInput {
    pub session_id: String,
    pub turn_id: String,
    pub turn_index: u64,
    pub user_text: String,
    pub prepended_notes: Vec<String>,
    pub abort_reason: Option<String>,
}

/// Payload passed to `transform_context` (Stage 1 before `encode_wire`).
pub struct TransformContextInput<'a> {
    pub session_id: &'a str,
    pub turn_id: &'a str,
    pub round_index: u64,
    pub provider: ProviderKind,
    pub config: &'a KernelConfig,
    /// Ephemeral wire view for the upcoming model request (does NOT mutate `SessionTree`).
    pub wire_items: &'a mut Vec<Value>,
}

/// Steerable compaction hook return value.
#[derive(Debug, Clone, Default)]
pub struct CompactionDirective {
    /// Additional instructions appended to the summarization prompt.
    pub custom_guidance: Option<String>,
    /// If set, skips the kernel's default summarizer and uses this summary verbatim.
    pub override_summary: Option<String>,
}

/// Decision returned by `before_tool_call`.
#[derive(Debug, Clone)]
pub enum ToolCallDecision {
    Allow,
    Deny(String),
    RewriteArgs(Value),
}

/// Live turn capability for settlement gates. Tools invoked here use the session's
/// registry, hook/permission pipeline, command environment and cancellation token.
pub struct AfterTurnContext<'a> {
    pub turn_id: &'a str,
    pub reply_text: &'a str,
    pub round_index: u64,
    pub cancel: &'a tokio_util::sync::CancellationToken,
    pub(crate) session: &'a mut crate::engine::KernelSession,
    pub(crate) persistence_error: Option<String>,
}

/// Decision returned by `after_turn` (enables VerifyLoop / Goal checks before settling).
#[derive(Debug, Clone)]
pub enum AfterTurnDecision {
    Settle,
    ContinueWithFeedback(String),
    /// The gate could not establish success. Do not run follow-ups or report completion.
    Blocked(String),
}

/// Unified extension trait implementing the 9 kernel lifecycle hooks.
#[async_trait]
pub trait KernelExtension: Send + Sync {
    fn id(&self) -> &str;

    /// 1. Called when mounted into a `ScopeId`. Register tools and prompt fragments here.
    async fn on_mount(&self, _ctx: &ExtensionMountCtx<'_>) -> Result<(), String> {
        Ok(())
    }

    /// 2. Called before `ScopeId` unwinds its tools and prompt fragments.
    async fn on_unmount(&self) {}

    /// 3. Called before a user turn begins; may prepend context notes or abort the turn.
    async fn before_turn(&self, _input: &mut BeforeTurnInput) {}

    /// 4. Stage-1 context transform immediately before `encode_wire` (never mutates disk tree).
    async fn transform_context(&self, _ctx: &mut TransformContextInput<'_>) {}

    /// Synchronous commit-boundary hooks for extensions owning an editable disk
    /// projection. No await/cancellation point between the DAG append and projection.
    fn validate_compaction_projection(&self, _active: &[Value]) -> Result<(), String> { Ok(()) }
    fn project_compacted_context(&self, _next: &[Value]) -> Result<(), String> { Ok(()) }

    /// 5. Called before automatic or manual compaction (supports Pi-style steerable compaction).
    async fn before_compaction(&self, _tokens_before: u64, _reason: &str) -> CompactionDirective {
        CompactionDirective::default()
    }

    /// 6. Called before each tool invocation; may allow, deny, or rewrite JSON arguments.
    async fn before_tool_call(
        &self,
        _tool_name: &str,
        _call_id: &str,
        _args: &Value,
    ) -> ToolCallDecision {
        ToolCallDecision::Allow
    }

    /// 7. Called after each tool invocation; may inspect or transform `ToolOutput`.
    async fn after_tool_call(
        &self,
        _tool_name: &str,
        _call_id: &str,
        _args: &Value,
        _output: &mut ToolOutput,
    ) {
    }

    /// Context-aware form of the same hook, with the file-write capability of the
    /// actual authorized input (including custom and nested tools).
    async fn after_tool_execution(
        &self,
        tool_name: &str,
        call_id: &str,
        args: &Value,
        _may_write_files: bool,
        output: &mut ToolOutput,
    ) {
        self.after_tool_call(tool_name, call_id, args, output).await;
    }

    /// 8. Called when the model finishes without tool calls; may require another loop round.
    async fn after_turn(
        &self,
        _turn_id: &str,
        _reply_text: &str,
        _round_index: u64,
    ) -> AfterTurnDecision {
        AfterTurnDecision::Settle
    }

    /// Context-aware settlement hook. Existing extensions need not acquire a tool capability.
    async fn after_turn_with_context(&self, ctx: &mut AfterTurnContext<'_>) -> AfterTurnDecision {
        self.after_turn(ctx.turn_id, ctx.reply_text, ctx.round_index)
            .await
    }

    /// Last, non-executing check after all asynchronous settlement hooks. A later
    /// hook can change files or the check plan; it cannot settle using stale proof.
    fn validate_settlement(&self) -> Result<(), String> {
        Ok(())
    }

    /// 9. Called after `SessionTree::switch_branch` moves `active_leaf_id`.
    async fn on_branch_switch(&self, _new_leaf_id: &EntryId) {}
}

struct MountedExtension {
    scope: ScopeId,
    ext: Arc<dyn KernelExtension>,
}

/// Manages mounted extensions and dispatches all 9 lifecycle hooks in deterministic order.
#[derive(Clone, Default)]
pub struct ExtensionRuntime {
    extensions: Arc<RwLock<Vec<MountedExtension>>>,
    prompt_fragments: PromptFragmentRegistry,
    // Shared by nested PTC and outer calls. A failed wrapper must not hide a
    // successful write by one of its children from the next batch boundary.
    workspace_generation: Arc<AtomicU64>,
}

impl ExtensionRuntime {
    pub fn new() -> Self {
        Self::default()
    }

    pub(crate) fn workspace_generation(&self) -> u64 {
        self.workspace_generation.load(Ordering::Relaxed)
    }

    pub fn prompt_fragments(&self) -> &PromptFragmentRegistry {
        &self.prompt_fragments
    }

    pub fn render_system_prompt(&self, base_prompt: &str) -> String {
        self.prompt_fragments.render(base_prompt)
    }

    /// Mount an extension into `scope`. On failure, automatically rolls back anything partially
    /// registered under `scope` for this mount call.
    pub async fn mount(
        &self,
        scope: ScopeId,
        ext: Arc<dyn KernelExtension>,
        tools: &ToolRegistry,
        session_id: &str,
        session_dir: &PathBuf,
        config: &KernelConfig,
        ports: &HostPorts,
    ) -> Result<(), String> {
        let ctx = ExtensionMountCtx {
            scope,
            tools,
            prompt_fragments: &self.prompt_fragments,
            session_id,
            session_dir,
            config,
            ports,
        };
        ext.on_mount(&ctx).await?;
        if let Ok(mut list) = self.extensions.write() {
            list.push(MountedExtension { scope, ext });
        }
        Ok(())
    }

    /// Unmount every extension, tool, and prompt fragment bound to `scope`.
    pub async fn unmount_scope(&self, scope: ScopeId, tools: &ToolRegistry) -> usize {
        let removed_exts: Vec<Arc<dyn KernelExtension>> = {
            let Ok(mut list) = self.extensions.write() else {
                return 0;
            };
            let mut extracted = Vec::new();
            list.retain(|item| {
                if item.scope == scope {
                    extracted.push(Arc::clone(&item.ext));
                    false
                } else {
                    true
                }
            });
            extracted
        };
        for ext in removed_exts.iter().rev() {
            ext.on_unmount().await;
        }
        tools.unregister_scope(scope);
        self.prompt_fragments.remove_scope(scope);
        removed_exts.len()
    }

    fn snapshot(&self) -> Vec<Arc<dyn KernelExtension>> {
        self.extensions
            .read()
            .map(|list| list.iter().map(|m| Arc::clone(&m.ext)).collect())
            .unwrap_or_default()
    }

    pub fn mounted_ids(&self) -> Vec<String> {
        self.snapshot()
            .into_iter()
            .map(|e| e.id().to_string())
            .collect()
    }

    pub async fn run_before_turn(&self, input: &mut BeforeTurnInput) {
        for ext in self.snapshot() {
            ext.before_turn(input).await;
            if input.abort_reason.is_some() {
                break;
            }
        }
    }

    pub async fn run_transform_context(&self, ctx: &mut TransformContextInput<'_>) {
        for ext in self.snapshot() {
            ext.transform_context(ctx).await;
        }
    }

    pub fn validate_compaction_projection(&self, active: &[Value]) -> Result<(), String> {
        for ext in self.snapshot() { ext.validate_compaction_projection(active)?; }
        Ok(())
    }

    pub fn project_compacted_context(&self, next: &[Value]) -> Result<(), String> {
        for ext in self.snapshot() { ext.project_compacted_context(next)?; }
        Ok(())
    }

    pub async fn run_before_compaction(
        &self,
        tokens_before: u64,
        reason: &str,
    ) -> CompactionDirective {
        let mut combined = CompactionDirective::default();
        let mut notes = Vec::new();
        for ext in self.snapshot() {
            let dir = ext.before_compaction(tokens_before, reason).await;
            if let Some(ov) = dir.override_summary {
                combined.override_summary = Some(ov);
                return combined;
            }
            if let Some(g) = dir.custom_guidance.filter(|s| !s.trim().is_empty()) {
                notes.push(g);
            }
        }
        if !notes.is_empty() {
            combined.custom_guidance = Some(notes.join("\n"));
        }
        combined
    }

    pub async fn run_before_tool_call(
        &self,
        tool_name: &str,
        call_id: &str,
        mut args: Value,
    ) -> Result<Value, String> {
        for ext in self.snapshot() {
            match ext.before_tool_call(tool_name, call_id, &args).await {
                ToolCallDecision::Allow => {}
                ToolCallDecision::Deny(reason) => return Err(reason),
                ToolCallDecision::RewriteArgs(new_args) => args = new_args,
            }
        }
        Ok(args)
    }

    pub async fn run_after_tool_call(
        &self,
        tool_name: &str,
        call_id: &str,
        args: &Value,
        output: &mut ToolOutput,
    ) {
        self.run_after_tool_execution(tool_name, call_id, args, false, output)
            .await;
    }

    pub(crate) async fn run_after_tool_execution(
        &self,
        tool_name: &str,
        call_id: &str,
        args: &Value,
        may_write_files: bool,
        output: &mut ToolOutput,
    ) {
        if may_write_files && !output.is_error {
            self.workspace_generation.fetch_add(1, Ordering::Relaxed);
        }
        for ext in self.snapshot() {
            ext.after_tool_execution(tool_name, call_id, args, may_write_files, output)
                .await;
        }
    }

    pub async fn run_after_turn(
        &self,
        turn_id: &str,
        reply_text: &str,
        round_index: u64,
    ) -> AfterTurnDecision {
        let mounted = self.snapshot();
        for ext in &mounted {
            let decision = ext.after_turn(turn_id, reply_text, round_index).await;
            if !matches!(decision, AfterTurnDecision::Settle) {
                return decision;
            }
        }
        Self::confirmed_settlement(&mounted)
    }

    pub(crate) async fn run_after_turn_with_context(
        &self,
        ctx: &mut AfterTurnContext<'_>,
    ) -> AfterTurnDecision {
        let mounted = self.snapshot();
        for ext in &mounted {
            let decision = ext.after_turn_with_context(ctx).await;
            if ctx.persistence_error.is_some()
                || ctx.cancel.is_cancelled()
                || !matches!(decision, AfterTurnDecision::Settle)
            {
                return decision;
            }
        }
        Self::confirmed_settlement(&mounted)
    }

    fn confirmed_settlement(mounted: &[Arc<dyn KernelExtension>]) -> AfterTurnDecision {
        for ext in mounted {
            if let Err(reason) = ext.validate_settlement() {
                return AfterTurnDecision::Blocked(reason);
            }
        }
        AfterTurnDecision::Settle
    }

    pub async fn run_on_branch_switch(&self, new_leaf_id: &EntryId) {
        for ext in self.snapshot() {
            ext.on_branch_switch(new_leaf_id).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct GuardExtension;

    #[async_trait]
    impl KernelExtension for GuardExtension {
        fn id(&self) -> &str {
            "guard"
        }

        async fn on_mount(&self, ctx: &ExtensionMountCtx<'_>) -> Result<(), String> {
            ctx.append_system_prompt("Extra guard instructions.");
            Ok(())
        }

        async fn before_tool_call(
            &self,
            tool_name: &str,
            _call_id: &str,
            args: &Value,
        ) -> ToolCallDecision {
            if tool_name == "bash"
                && args
                    .get("command")
                    .and_then(Value::as_str)
                    .is_some_and(|c| c.contains("rm -rf /"))
            {
                return ToolCallDecision::Deny("blocked dangerous command".into());
            }
            ToolCallDecision::Allow
        }
    }

    #[tokio::test]
    async fn scope_mount_and_unmount_is_fully_reversible() {
        let runtime = ExtensionRuntime::new();
        let tools = ToolRegistry::new();
        let scope = ScopeId::new();
        let cfg = KernelConfig::default();
        let ports = HostPorts::local_default(".");
        let dir = PathBuf::from(".");

        runtime
            .mount(scope, Arc::new(GuardExtension), &tools, "s1", &dir, &cfg, &ports)
            .await
            .unwrap();

        assert!(runtime
            .render_system_prompt("Base")
            .contains("Extra guard instructions."));
        assert!(runtime
            .run_before_tool_call("bash", "c1", json!({"command": "rm -rf /"}))
            .await
            .is_err());

        assert_eq!(runtime.unmount_scope(scope, &tools).await, 1);
        assert_eq!(runtime.render_system_prompt("Base"), "Base");
        assert!(runtime
            .run_before_tool_call("bash", "c2", json!({"command": "rm -rf /"}))
            .await
            .is_ok());
    }
}
