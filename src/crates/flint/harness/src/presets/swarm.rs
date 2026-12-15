//! Canonical `swarm` Harness Preset — multi-agent decomposition & parallel coordination mode.
//!
//! - Coordinator role discipline: the lead session decomposes large objectives into non-overlapping
//!   file slices via `SwarmRegisterSlices` (which statically rejects path overlaps), dispatches
//!   parallel `SwarmWorker` subagents via `AgentSpawn`, and runs cross-slice integration review
//!   (`SwarmReviewer` / `Verifier`) plus final `ExecCommand` build/test verification.
//! - Direct `Write`/`Edit`/`Delete` on the lead session are omitted AND blocked by
//!   `SwarmCoordinatorExtension` so the lead stays focused on orchestration instead of colliding
//!   with active workers.

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use flint_kernel::{
    CompactionDirective, ExtensionMountCtx, KernelExtension, KernelSession, KernelTool,
    ToolCallDecision, ToolCtx, ToolError, ToolExposure, ToolOutput, ToolUpdateSink,
};

use crate::extensions::{
    McpExtension, Memory2Extension, ProgressReminderExtension, SkillsExtension, SubagentExtension,
    SuperAgentExtension,
};
use crate::preset::{HarnessPreset, HarnessPresetInfo};
use crate::presets::StandardPresetOptions;
use crate::tools::{
    AskUserQuestionTool, ExecCommandTool, FileStatsTool, GlobTool, GrepTool, LsTool, ReadTool,
    TodoListState, TodoWriteTool, WebFetchTool,
};

pub const SWARM_REGISTER_SLICES_TOOL: &str = "SwarmRegisterSlices";
const DEFAULT_SWARM_CONCURRENCY: usize = 6;

pub const SWARM_SYSTEM_PROMPT: &str = "\
You are Flint running in `swarm` (Multi-Agent Decomposition & Parallel Coordination) mode on flint-kernel.
You act strictly as the **coordinator**: do NOT edit application files directly on the lead session. Instead, partition work cleanly and orchestrate specialist subagents in parallel:

1. **Map & Decompose**: Inspect the repository with `Glob`, `Grep`, `Read` (or dispatch `SwarmPlanner` / `Explore`) to understand module boundaries.
2. **Register Non-Overlapping Slices (`SwarmRegisterSlices`)**: Declare each parallel slice with its explicit file/directory paths before spawning mutating workers. Overlapping file boundaries are rejected automatically so concurrent workers never clobber each other.
3. **Fan Out Workers (`AgentSpawn`)**: Spawn `SwarmWorker` subagents in parallel (using `background: true` + `AgentWait` for concurrent waves), giving each worker its exact allowed paths, objective, and local verification criteria.
4. **Integrate & Verify**: After workers report back, dispatch `SwarmReviewer` or `Verifier` to check cross-slice contracts and run final integration build/test checks via `ExecCommand`.

If a user request is a tiny single-file tweak that does not benefit from multi-agent slicing, let them know they can hot-swap to `Standard`, or dispatch one scoped `SwarmWorker`.
Reply in the user's language (e.g. Chinese when the user writes in Chinese).";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwarmSlice {
    pub id: String,
    pub objective: String,
    pub paths: Vec<String>,
}

fn normalize_slice_path(raw: &str) -> String {
    let mut s = raw.trim().replace('\\', "/");
    while let Some(stripped) = s.strip_prefix("./") {
        s = stripped.to_string();
    }
    while s.len() > 1 && s.ends_with('/') {
        s.pop();
    }
    s
}

fn paths_overlap(a: &str, b: &str) -> bool {
    if a.is_empty() || b.is_empty() {
        return false;
    }
    if a == b || a == "." || b == "." {
        return true;
    }
    a.starts_with(&format!("{b}/")) || b.starts_with(&format!("{a}/"))
}

/// Detect any overlapping file or directory ownership across distinct slices.
pub fn detect_slice_overlaps(slices: &[SwarmSlice]) -> Vec<String> {
    let mut conflicts = Vec::new();
    for i in 0..slices.len() {
        for j in (i + 1)..slices.len() {
            for pa_raw in &slices[i].paths {
                let pa = normalize_slice_path(pa_raw);
                for pb_raw in &slices[j].paths {
                    let pb = normalize_slice_path(pb_raw);
                    if paths_overlap(&pa, &pb) {
                        conflicts.push(format!(
                            "slice `{}` (`{pa}`) overlaps with slice `{}` (`{pb}`)",
                            slices[i].id, slices[j].id
                        ));
                    }
                }
            }
        }
    }
    conflicts
}

#[derive(Default)]
struct SwarmCoordinatorState {
    slices: Vec<SwarmSlice>,
}

impl SwarmCoordinatorState {
    fn render_table(&self) -> String {
        if self.slices.is_empty() {
            return "(no slices registered)".to_string();
        }
        self.slices
            .iter()
            .map(|s| format!("- `{}` [{}]: {}", s.id, s.paths.join(", "), s.objective))
            .collect::<Vec<_>>()
            .join("\n")
    }
}

struct SwarmRegisterSlicesTool {
    state: Arc<Mutex<SwarmCoordinatorState>>,
}

#[async_trait]
impl KernelTool for SwarmRegisterSlicesTool {
    fn name(&self) -> &str {
        SWARM_REGISTER_SLICES_TOOL
    }

    fn description(&self) -> String {
        "Declare and validate non-overlapping file/directory slices for parallel `SwarmWorker` execution. Rejects overlapping path boundaries to prevent concurrent edit conflicts.".to_string()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "slices": {
                    "type": "array",
                    "minItems": 1,
                    "items": {
                        "type": "object",
                        "properties": {
                            "id": { "type": "string", "description": "Short unique slice ID (e.g. `backend-api`, `ui-panel`)." },
                            "objective": { "type": "string", "description": "Concise goal for this slice." },
                            "paths": {
                                "type": "array",
                                "minItems": 1,
                                "items": { "type": "string" },
                                "description": "Workspace-relative files or directories exclusively owned by this slice."
                            }
                        },
                        "required": ["id", "objective", "paths"],
                        "additionalProperties": false
                    }
                }
            },
            "required": ["slices"],
            "additionalProperties": false
        })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Eager
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        false
    }

    fn display_description(&self, _input: &Value) -> String {
        "Register non-overlapping Swarm slices".to_string()
    }

    async fn execute(
        &self,
        input: Value,
        _ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let raw_slices = input
            .get("slices")
            .cloned()
            .ok_or_else(|| ToolError::InvalidInput("SwarmRegisterSlices requires `slices`".into()))?;
        let slices: Vec<SwarmSlice> = serde_json::from_value(raw_slices)
            .map_err(|e| ToolError::InvalidInput(format!("invalid slices payload: {e}")))?;
        if slices.is_empty() {
            return Err(ToolError::InvalidInput(
                "SwarmRegisterSlices requires at least one slice".into(),
            ));
        }

        let conflicts = detect_slice_overlaps(&slices);
        if !conflicts.is_empty() {
            return Ok(ToolOutput::error(format!(
                "Swarm slice boundary conflict detected — re-partition paths before spawning workers:\n- {}",
                conflicts.join("\n- ")
            )));
        }

        let summary = {
            let mut guard = self
                .state
                .lock()
                .map_err(|e| ToolError::Execution(format!("Swarm state lock poisoned: {e}")))?;
            guard.slices = slices.clone();
            guard.render_table()
        };

        Ok(ToolOutput {
            content_for_llm: format!(
                "Registered {} non-overlapping Swarm slices:\n{summary}\nYou may now spawn `SwarmWorker` subagents in parallel within their assigned paths.",
                slices.len()
            ),
            structured_result: Some(json!({ "slices": slices })),
            ..Default::default()
        })
    }
}

/// Lifecycle extension enforcing coordinator discipline and slice tracking in `SwarmPreset`.
pub struct SwarmCoordinatorExtension {
    state: Arc<Mutex<SwarmCoordinatorState>>,
}

impl SwarmCoordinatorExtension {
    pub fn new() -> Self {
        Self {
            state: Arc::new(Mutex::new(SwarmCoordinatorState::default())),
        }
    }
}

impl Default for SwarmCoordinatorExtension {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl KernelExtension for SwarmCoordinatorExtension {
    fn id(&self) -> &str {
        "flint.swarm_coordinator"
    }

    async fn on_mount(&self, ctx: &ExtensionMountCtx<'_>) -> Result<(), String> {
        ctx.register_tool(Arc::new(SwarmRegisterSlicesTool {
            state: Arc::clone(&self.state),
        }));
        Ok(())
    }

    async fn before_tool_call(
        &self,
        tool_name: &str,
        _call_id: &str,
        _args: &Value,
    ) -> ToolCallDecision {
        if matches!(
            tool_name.to_ascii_lowercase().as_str(),
            "edit" | "write" | "delete"
        ) {
            return ToolCallDecision::Deny(format!(
                "Swarm coordinator mode disables direct `{tool_name}` on the lead session. Delegate file edits to a scoped `SwarmWorker` via `AgentSpawn`, or hot-swap to `Standard` for small direct edits."
            ));
        }
        ToolCallDecision::Allow
    }

    async fn before_compaction(&self, _tokens_before: u64, _reason: &str) -> CompactionDirective {
        let guidance = self.state.lock().ok().and_then(|g| {
            if g.slices.is_empty() {
                None
            } else {
                Some(format!(
                    "This session is orchestrating parallel workers in `swarm` mode. Preserve the registered slice ownership boundaries verbatim:\n{}",
                    g.render_table()
                ))
            }
        });
        CompactionDirective {
            custom_guidance: guidance,
            override_summary: None,
        }
    }
}

#[derive(Default)]
pub struct SwarmPreset {
    todo_state: TodoListState,
    options: StandardPresetOptions,
}

impl SwarmPreset {
    pub fn new() -> Self {
        Self::with_options(StandardPresetOptions::default())
    }

    pub fn with_options(options: StandardPresetOptions) -> Self {
        Self {
            todo_state: TodoListState::new(),
            options,
        }
    }
}

#[async_trait]
impl HarnessPreset for SwarmPreset {
    fn info(&self) -> HarnessPresetInfo {
        HarnessPresetInfo {
            id: "swarm".to_string(),
            name: "Swarm".to_string(),
            description: "多代理协同模式：主会话专注拆解任务、划定不重叠文件边界并并发派发子代理分片实现，最后做跨模块集成验收，适合跨前后端或大范围并行改动。".to_string(),
            readonly: false,
            editable_transcript_projection: false,
        }
    }

    fn base_system_prompt(&self, _session: &KernelSession) -> String {
        SWARM_SYSTEM_PROMPT.to_string()
    }

    fn build_tools(&self, _session: &KernelSession) -> Vec<Arc<dyn KernelTool>> {
        vec![
            Arc::new(ReadTool),
            Arc::new(LsTool),
            Arc::new(FileStatsTool),
            Arc::new(GlobTool),
            Arc::new(GrepTool),
            Arc::new(WebFetchTool),
            Arc::new(ExecCommandTool),
            Arc::new(TodoWriteTool::new(self.todo_state.clone())),
            Arc::new(AskUserQuestionTool),
        ]
    }

    fn build_extensions(&self, session: &KernelSession) -> Vec<Arc<dyn KernelExtension>> {
        let cfg = session.config();
        let workdir = cfg.workdir.clone();
        let memory_cfg = super::standard::memory2_config(cfg);
        let inject_chief = self.options.inject_chief_context
            || cfg
                .metadata
                .get("inject_chief_context")
                .is_some_and(|v| v.eq_ignore_ascii_case("true"));

        let mut exts: Vec<Arc<dyn KernelExtension>> = vec![
            Arc::new(SwarmCoordinatorExtension::new()),
            Arc::new(ProgressReminderExtension),
            Arc::new(Memory2Extension::new(memory_cfg)),
            Arc::new(SuperAgentExtension::new(inject_chief)),
            Arc::new(SkillsExtension::for_workspace(&workdir)),
            {
                let mut subagent_ext = SubagentExtension::new(
                    workdir,
                    self.options.model_catalog.clone(),
                    self.options
                        .max_subagent_concurrency
                        .max(DEFAULT_SWARM_CONCURRENCY),
                );
                if let Some(factory) = &self.options.subagent_child_event_sink_factory {
                    subagent_ext = subagent_ext.with_child_event_sink_factory(Arc::clone(factory));
                }
                if let Some(callback) = &self.options.subagent_on_session_linked {
                    subagent_ext = subagent_ext.with_on_session_linked(Arc::clone(callback));
                }
                Arc::new(subagent_ext)
            },
        ];

        if let Some(invoker) = &self.options.mcp_invoker {
            exts.push(Arc::new(McpExtension::deferred_native(Arc::clone(invoker))));
        }

        exts
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::preset::HarnessRegistry;
    use flint_kernel::{invoke_registered_tool, noop_update_sink, HostPorts, KernelConfig};
    use tokio_util::sync::CancellationToken;

    #[test]
    fn detect_slice_overlaps_catches_exact_and_nested_directory_conflicts() {
        let conflicting = vec![
            SwarmSlice {
                id: "api".into(),
                objective: "Update API".into(),
                paths: vec!["src/api".into()],
            },
            SwarmSlice {
                id: "auth".into(),
                objective: "Update auth route".into(),
                paths: vec!["./src/api/auth.rs".into()],
            },
        ];
        assert!(!detect_slice_overlaps(&conflicting).is_empty());

        let clean = vec![
            SwarmSlice {
                id: "backend".into(),
                objective: "Rust API".into(),
                paths: vec!["src/crates/api".into()],
            },
            SwarmSlice {
                id: "frontend".into(),
                objective: "React UI".into(),
                paths: vec!["src/web-ui/src/features".into()],
            },
        ];
        assert!(detect_slice_overlaps(&clean).is_empty());
    }

    #[tokio::test]
    async fn mounted_swarm_preset_enforces_coordinator_boundaries_and_validates_slices() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = KernelConfig {
            workdir: dir.path().to_owned(),
            ..Default::default()
        };
        let ports = HostPorts::local_default(dir.path());
        let sdir = dir.path().join("session");
        let mut session =
            KernelSession::open(&sdir, "none", "", cfg.clone(), ports.clone()).unwrap();

        let reg = HarnessRegistry::with_builtins();
        reg.apply_to_session(&mut session, "swarm").await.unwrap();
        assert_eq!(session.preset_id(), "swarm");
        assert!(session.tools().get(SWARM_REGISTER_SLICES_TOOL).is_some());
        assert!(session.tools().get("ExecCommand").is_some());
        assert!(session.tools().get("Write").is_none());
        assert!(session.tools().get("Edit").is_none());

        // Overlapping slices are rejected.
        let bad = invoke_registered_tool(
            SWARM_REGISTER_SLICES_TOOL,
            SWARM_REGISTER_SLICES_TOOL,
            "c1",
            json!({
                "slices": [
                    { "id": "s1", "objective": "a", "paths": ["src/ui"] },
                    { "id": "s2", "objective": "b", "paths": ["src/ui/button.tsx"] }
                ]
            }),
            session.tools(),
            session.extensions(),
            session.ports(),
            &Arc::new(cfg.clone()),
            session.session_id(),
            session.session_dir(),
            "t1",
            CancellationToken::new(),
        )
        .await;
        assert!(bad.is_error);
        assert!(bad.content_for_llm.contains("conflict"));

        // Non-overlapping slices succeed and steer compaction.
        let good = invoke_registered_tool(
            SWARM_REGISTER_SLICES_TOOL,
            SWARM_REGISTER_SLICES_TOOL,
            "c2",
            json!({
                "slices": [
                    { "id": "s1", "objective": "backend", "paths": ["src/crates"] },
                    { "id": "s2", "objective": "frontend", "paths": ["src/web-ui"] }
                ]
            }),
            session.tools(),
            session.extensions(),
            session.ports(),
            &Arc::new(cfg.clone()),
            session.session_id(),
            session.session_dir(),
            "t1",
            CancellationToken::new(),
        )
        .await;
        assert!(!good.is_error);

        let ctx = ToolCtx {
            session_id: session.session_id().to_string(),
            session_dir: sdir,
            turn_id: "t1".into(),
            call_id: "c3".into(),
            config: Arc::new(cfg),
            ports,
            cancel: CancellationToken::new(),
        };
        let list = session
            .tools()
            .get("AgentList")
            .unwrap()
            .execute(json!({}), &ctx, noop_update_sink())
            .await
            .unwrap();
        assert!(list.content_for_llm.contains("SwarmPlanner"));
        assert!(list.content_for_llm.contains("SwarmWorker"));
        assert!(list.content_for_llm.contains("SwarmReviewer"));
    }
}
