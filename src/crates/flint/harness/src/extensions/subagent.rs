//! In-process `SubagentExtension` (`AgentSpawn`, `AgentList`, `AgentWait`) backed by child `KernelSession`s.
//!
//! Enforces Flint's subagent model resolution order:
//! 1. Explicit `model_id` parameter on `AgentSpawn`
//! 2. Subagent spec's `preferred_model` (`"primary"`, `"fast"`, or fixed model ID)
//! 3. Inherit parent session's active `KernelConfig` (provider, model, keys, proxy)
//!
//! Concurrency is bounded by a shared `tokio::sync::Semaphore` so fan-out waves never exhaust
//! host resources or provider rate limits.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use async_trait::async_trait;
use dashmap::DashMap;
use flint_kernel::{
    ExtensionMountCtx, HostPorts, KernelConfig, KernelExtension, KernelSession, KernelTool,
    KernelTurnOutcome, ModelCatalogPort, NoopCheckpointPort, NoopEventSink, PermissionIntent,
    ScopeId, ToolCtx, ToolError, ToolExposure, ToolOutput, ToolUpdateSink,
};
use serde_json::{json, Value};
use tokio::sync::Semaphore;
use tokio::task::JoinHandle;

use crate::preset::HarnessPreset;
use crate::presets::subagents::{load_subagent_catalog, SubagentPreset, SubagentSpec};

const DEFAULT_MAX_CONCURRENT_SUBAGENTS: usize = 4;
const DEFAULT_SUBAGENT_MAX_TURNS: u64 = 24;

#[derive(Clone)]
struct SubagentRuntimeState {
    catalog: Arc<HashMap<String, SubagentSpec>>,
    model_catalog: Option<Arc<dyn ModelCatalogPort>>,
    limiter: Arc<Semaphore>,
    background_tasks: Arc<DashMap<String, BackgroundTaskEntry>>,
}

struct BackgroundTaskEntry {
    subagent_id: String,
    handle: JoinHandle<SubagentRunResult>,
}

#[derive(Debug, Clone)]
struct SubagentRunResult {
    subagent_id: String,
    status: String,
    summary: String,
    tool_calls: u64,
    model: String,
}

async fn resolve_child_config(
    parent_cfg: &KernelConfig,
    requested_model: Option<&str>,
    spec_model: Option<&str>,
    model_catalog: Option<&Arc<dyn ModelCatalogPort>>,
) -> KernelConfig {
    let mut child = parent_cfg.clone();
    child.max_turns = Some(parent_cfg.max_turns.unwrap_or(DEFAULT_SUBAGENT_MAX_TURNS).min(DEFAULT_SUBAGENT_MAX_TURNS));
    child.compaction.enabled = false;

    let selector = requested_model
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("inherit"))
        .or_else(|| {
            spec_model
                .map(str::trim)
                .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("inherit"))
        });

    if let (Some(sel), Some(cat)) = (selector, model_catalog) {
        if let Some(resolved) = cat.resolve_model(sel).await {
            child.model = resolved.model_name;
            child.provider = resolved.provider;
            child.api_base = resolved.api_base;
            child.request_url = resolved.request_url;
            child.api_key = resolved.api_key;
            child.custom_headers = resolved.custom_headers;
            child.skip_ssl_verify = resolved.skip_ssl_verify;
            child.proxy_url = resolved.proxy_url;
            child.proxy_username = resolved.proxy_username;
            child.proxy_password = resolved.proxy_password;
            child.context_window = resolved.context_window;
            child.max_output_tokens = resolved.max_output_tokens;
            child.reasoning_effort = resolved.default_reasoning_effort;
        }
    }
    child
}

async fn execute_child_subagent(
    spec: SubagentSpec,
    prompt: String,
    parent_ctx: ToolCtx,
    requested_model: Option<String>,
    state: SubagentRuntimeState,
) -> SubagentRunResult {
    let _permit = state.limiter.acquire_owned().await;
    let child_cfg = resolve_child_config(
        &parent_ctx.config,
        requested_model.as_deref(),
        spec.preferred_model.as_deref(),
        state.model_catalog.as_ref(),
    )
    .await;
    let model_used = child_cfg.model.clone();

    let child_id = format!("sub_{}_{}", spec.id.to_lowercase(), &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let child_dir = parent_ctx.session_dir.join("subagents").join(&child_id);
    let child_ports = HostPorts {
        workspace: Arc::clone(&parent_ctx.ports.workspace),
        permissions: Arc::clone(&parent_ctx.ports.permissions),
        user_input: None,
        checkpoints: Arc::new(NoopCheckpointPort),
        events: Arc::new(NoopEventSink),
    };

    let preset = SubagentPreset::new(spec.clone());
    let mut session = match KernelSession::open(
        child_dir,
        &spec.id,
        &spec.system_prompt,
        child_cfg,
        child_ports,
    ) {
        Ok(s) => s,
        Err(err) => {
            return SubagentRunResult {
                subagent_id: spec.id,
                status: "error".into(),
                summary: format!("failed to create subagent session: {err}"),
                tool_calls: 0,
                model: model_used,
            };
        }
    };

    let scope = ScopeId::new();
    for tool in preset.build_tools(&session) {
        session.tools().register(scope, tool);
    }

    let outcome = session.submit_turn(prompt, vec![]).await;
    let status = outcome.status_str().to_string();
    let summary = match outcome {
        KernelTurnOutcome::Completed(s) => s,
        other => other.summary_text().to_string(),
    };

    SubagentRunResult {
        subagent_id: spec.id,
        status,
        summary,
        tool_calls: session.meta().tool_calls,
        model: model_used,
    }
}

// ---------------------------------------------------------------------------------------------
// AgentList / AgentSpawn / AgentWait tools (all Deferred)
// ---------------------------------------------------------------------------------------------

struct AgentListTool {
    state: SubagentRuntimeState,
}

#[async_trait]
impl KernelTool for AgentListTool {
    fn name(&self) -> &str {
        "AgentList"
    }

    fn description(&self) -> String {
        "List available built-in and custom subagents (IDs, read-only status, descriptions) and any active background tasks.".into()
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
        let mut agents: Vec<Value> = self
            .state
            .catalog
            .values()
            .map(|s| {
                json!({
                    "id": s.id,
                    "name": s.name,
                    "readonly": s.readonly,
                    "description": s.description,
                    "preferred_model": s.preferred_model,
                    "source": s.source,
                })
            })
            .collect();
        agents.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));

        let active_bg: Vec<Value> = self
            .state
            .background_tasks
            .iter()
            .map(|e| {
                json!({
                    "task_id": e.key(),
                    "subagent": e.value().subagent_id,
                    "finished": e.value().handle.is_finished(),
                })
            })
            .collect();

        let payload = json!({ "agents": agents, "background_tasks": active_bg });
        Ok(ToolOutput {
            content_for_llm: serde_json::to_string_pretty(&payload).unwrap_or_default(),
            structured_result: Some(payload),
            ..Default::default()
        })
    }
}

struct AgentSpawnTool {
    state: SubagentRuntimeState,
}

#[async_trait]
impl KernelTool for AgentSpawnTool {
    fn name(&self) -> &str {
        "AgentSpawn"
    }

    fn description(&self) -> String {
        "Spawn an isolated in-process subagent (e.g. `Explore`, `GeneralPurpose`, `ResearchSpecialist`, `ReviewWorker`, `Verifier`) for a focused subtask. Set `background: true` to run asynchronously and collect later with `AgentWait`.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "agent": { "type": "string", "description": "Subagent ID (e.g. `Explore`, `GeneralPurpose`, `Verifier`)." },
                "prompt": { "type": "string", "description": "Clear, self-contained task brief for the subagent." },
                "model_id": { "type": "string", "description": "Optional model override (`primary`, `fast`, or model ID)." },
                "background": { "type": "boolean", "description": "If true, return a `task_id` immediately for later `AgentWait`." }
            },
            "required": ["agent", "prompt"],
            "additionalProperties": false
        })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Deferred
    }

    fn concurrency_safe(&self, input: &Value) -> bool {
        input
            .get("agent")
            .and_then(Value::as_str)
            .and_then(|id| self.state.catalog.get(id))
            .is_some_and(|s| s.readonly)
    }

    fn permission_intents(&self, input: &Value, _ctx: &ToolCtx) -> Vec<PermissionIntent> {
        let preset_id = input
            .get("agent")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string();
        if self
            .state
            .catalog
            .get(&preset_id)
            .is_some_and(|s| s.readonly)
        {
            return Vec::new();
        }
        vec![PermissionIntent::Subagent { preset_id }]
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let agent_id = input
            .get("agent")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ToolError::InvalidInput("AgentSpawn requires `agent`".into()))?;
        let prompt = input
            .get("prompt")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ToolError::InvalidInput("AgentSpawn requires non-empty `prompt`".into()))?
            .to_string();
        let model_id = input
            .get("model_id")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let background = input
            .get("background")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let Some(spec) = self.state.catalog.get(agent_id).cloned() else {
            let mut ids: Vec<&str> = self.state.catalog.keys().map(String::as_str).collect();
            ids.sort();
            return Ok(ToolOutput::error(format!(
                "Unknown subagent `{agent_id}`. Available: {}",
                ids.join(", ")
            )));
        };

        if background {
            let task_id = format!("bg_{}", &uuid::Uuid::new_v4().simple().to_string()[..10]);
            let handle = tokio::spawn(execute_child_subagent(
                spec.clone(),
                prompt,
                ctx.clone(),
                model_id,
                self.state.clone(),
            ));
            self.state.background_tasks.insert(
                task_id.clone(),
                BackgroundTaskEntry {
                    subagent_id: spec.id.clone(),
                    handle,
                },
            );
            return Ok(ToolOutput {
                content_for_llm: format!(
                    "Started background subagent `{}` with task_id `{task_id}`. Call `AgentWait` to collect its result.",
                    spec.id
                ),
                structured_result: Some(json!({
                    "task_id": task_id,
                    "subagent": spec.id,
                    "status": "running",
                })),
                ..Default::default()
            });
        }

        let res = execute_child_subagent(spec, prompt, ctx.clone(), model_id, self.state.clone()).await;
        Ok(ToolOutput {
            content_for_llm: format!(
                "[Subagent {} | status={} | model={} | tool_calls={}]\n{}",
                res.subagent_id, res.status, res.model, res.tool_calls, res.summary
            ),
            structured_result: Some(json!({
                "subagent": res.subagent_id,
                "status": res.status,
                "model": res.model,
                "tool_calls": res.tool_calls,
                "summary": res.summary,
            })),
            is_error: res.status == "error",
            ..Default::default()
        })
    }
}

struct AgentWaitTool {
    state: SubagentRuntimeState,
}

#[async_trait]
impl KernelTool for AgentWaitTool {
    fn name(&self) -> &str {
        "AgentWait"
    }

    fn description(&self) -> String {
        "Wait for a background subagent task started with `AgentSpawn(background: true)` and return its final summary.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "task_id": { "type": "string", "description": "Task ID returned by `AgentSpawn`." }
            },
            "required": ["task_id"],
            "additionalProperties": false
        })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Deferred
    }

    async fn execute(
        &self,
        input: Value,
        _ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let task_id = input
            .get("task_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| ToolError::InvalidInput("AgentWait requires `task_id`".into()))?;

        let Some((_, entry)) = self.state.background_tasks.remove(task_id) else {
            return Ok(ToolOutput::error(format!(
                "No background subagent task found for task_id `{task_id}`."
            )));
        };

        match entry.handle.await {
            Ok(res) => Ok(ToolOutput {
                content_for_llm: format!(
                    "[Subagent {} | task_id={} | status={} | tool_calls={}]\n{}",
                    res.subagent_id, task_id, res.status, res.tool_calls, res.summary
                ),
                structured_result: Some(json!({
                    "task_id": task_id,
                    "subagent": res.subagent_id,
                    "status": res.status,
                    "model": res.model,
                    "tool_calls": res.tool_calls,
                    "summary": res.summary,
                })),
                is_error: res.status == "error",
                ..Default::default()
            }),
            Err(err) => Ok(ToolOutput::error(format!(
                "Background subagent `{}` panicked or was aborted: {err}",
                entry.subagent_id
            ))),
        }
    }
}

pub struct SubagentExtension {
    workspace_root: PathBuf,
    model_catalog: Option<Arc<dyn ModelCatalogPort>>,
    max_concurrency: usize,
}

impl SubagentExtension {
    pub fn new(
        workspace_root: PathBuf,
        model_catalog: Option<Arc<dyn ModelCatalogPort>>,
        max_concurrency: usize,
    ) -> Self {
        Self {
            workspace_root,
            model_catalog,
            max_concurrency: max_concurrency.max(1),
        }
    }

    pub fn for_workspace(workspace_root: PathBuf) -> Self {
        Self::new(workspace_root, None, DEFAULT_MAX_CONCURRENT_SUBAGENTS)
    }
}

#[async_trait]
impl KernelExtension for SubagentExtension {
    fn id(&self) -> &str {
        "flint-subagents"
    }

    async fn on_mount(&self, ctx: &ExtensionMountCtx<'_>) -> Result<(), String> {
        let catalog = Arc::new(load_subagent_catalog(&self.workspace_root));
        let state = SubagentRuntimeState {
            catalog,
            model_catalog: self.model_catalog.clone(),
            limiter: Arc::new(Semaphore::new(self.max_concurrency)),
            background_tasks: Arc::new(DashMap::new()),
        };
        ctx.register_tool(Arc::new(AgentListTool {
            state: state.clone(),
        }));
        ctx.register_tool(Arc::new(AgentSpawnTool {
            state: state.clone(),
        }));
        ctx.register_tool(Arc::new(AgentWaitTool { state }));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::post;
    use axum::{Json, Router};
    use flint_kernel::{noop_update_sink, ProviderKind};
    use tokio::net::TcpListener;
    use tokio_util::sync::CancellationToken;

    #[tokio::test]
    async fn subagent_spawn_runs_in_process_child_kernel_session() {
        let app = Router::new().route(
            "/v1/chat/completions",
            post(|| async {
                Json(json!({
                    "id": "sub_1",
                    "model": "mock-fast",
                    "choices": [{
                        "index": 0,
                        "message": { "role": "assistant", "content": "Found 3 matching files." },
                        "finish_reason": "stop"
                    }],
                    "usage": { "prompt_tokens": 50, "completion_tokens": 8 }
                }))
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let dir = tempfile::tempdir().unwrap();
        let mut cfg = KernelConfig::default();
        cfg.provider = ProviderKind::OpenAiChat;
        cfg.model = "mock-fast".into();
        cfg.api_base = format!("http://{addr}/v1");
        cfg.stream = false;
        cfg.workdir = dir.path().to_path_buf();

        let ports = HostPorts::local_default(dir.path());
        let session =
            KernelSession::open(dir.path().join("parent"), "standard", "", cfg.clone(), ports.clone())
                .unwrap();

        let scope = ScopeId::new();
        let ext = Arc::new(SubagentExtension::for_workspace(dir.path().to_path_buf()));
        session
            .extensions()
            .mount(
                scope,
                ext,
                session.tools(),
                session.session_id(),
                &session.session_dir().to_path_buf(),
                &cfg,
                &ports,
            )
            .await
            .unwrap();

        let ctx = ToolCtx {
            session_id: session.session_id().to_string(),
            session_dir: session.session_dir().to_path_buf(),
            turn_id: "t1".into(),
            call_id: "c1".into(),
            config: Arc::new(cfg),
            ports,
            cancel: CancellationToken::new(),
        };

        let spawn = session.tools().get("AgentSpawn").unwrap();
        let out = spawn
            .execute(
                json!({ "agent": "Explore", "prompt": "Find Cargo.toml files" }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        assert!(!out.is_error);
        assert!(out.content_for_llm.contains("Found 3 matching files."));

        // Background spawn + AgentWait round-trip
        let bg = spawn
            .execute(
                json!({ "agent": "Verifier", "prompt": "Verify output", "background": true }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        let task_id = bg.structured_result.unwrap()["task_id"]
            .as_str()
            .unwrap()
            .to_string();
        let wait = session.tools().get("AgentWait").unwrap();
        let waited = wait
            .execute(json!({ "task_id": task_id }), &ctx, noop_update_sink())
            .await
            .unwrap();
        assert!(waited.content_for_llm.contains("Found 3 matching files."));
    }
}
