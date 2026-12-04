//! Bridge connecting `flint_super_agent` into `flint_mcp_orchestration::SuperAgentBackend`
//! so every ACP harness (Antigravity, Claude Code, Codex, Oh My Pi, OpenCode) and the
//! built-in Flint runtime share one local MCP server for 3-tier orchestration and Chief memory.

use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;

use serde::Deserialize;
use serde_json::{json, Value};

use crate::primitives::SuperAgentBackend;
use crate::protocol::McpToolError;
use flint_super_agent::{
    DispatchMissionRequest, DistillCooldownRequest, ReinforceSquadRequest, SuperAgentCoordinator,
    WorkerHandoff, WorkerLaunchHook, CHIEF_ALERT_EVENT, SUPER_AGENT_UPDATED_EVENT,
};

type CoordinatorFactory = Arc<dyn Fn() -> Result<SuperAgentCoordinator, String> + Send + Sync>;
pub type AssistantWorkspaceResolver = Arc<dyn Fn(&str) -> Option<PathBuf> + Send + Sync>;
pub type StateChangedHook = Arc<dyn Fn(&'static str, Value) + Send + Sync>;

enum SuperAgentCoordinatorSource {
    Static(SuperAgentCoordinator),
    Host(CoordinatorFactory),
}

pub struct SuperAgentMcpBackend {
    source: SuperAgentCoordinatorSource,
    on_workers_launched: Option<WorkerLaunchHook>,
    resolve_assistant_workspace: Option<AssistantWorkspaceResolver>,
    on_state_changed: Option<StateChangedHook>,
}

impl SuperAgentMcpBackend {
    pub fn from_coordinator(coordinator: SuperAgentCoordinator) -> Self {
        Self {
            source: SuperAgentCoordinatorSource::Static(coordinator),
            on_workers_launched: None,
            resolve_assistant_workspace: None,
            on_state_changed: None,
        }
    }

    pub fn from_host(coordinator: CoordinatorFactory) -> Self {
        Self {
            source: SuperAgentCoordinatorSource::Host(coordinator),
            on_workers_launched: None,
            resolve_assistant_workspace: None,
            on_state_changed: None,
        }
    }

    pub fn with_worker_launch_hook(mut self, hook: WorkerLaunchHook) -> Self {
        self.on_workers_launched = Some(hook);
        self
    }

    pub fn with_assistant_workspace_resolver(
        mut self,
        resolver: AssistantWorkspaceResolver,
    ) -> Self {
        self.resolve_assistant_workspace = Some(resolver);
        self
    }

    pub fn with_state_changed_hook(mut self, hook: StateChangedHook) -> Self {
        self.on_state_changed = Some(hook);
        self
    }

    fn emit_state(&self, event: &'static str, payload: Value) {
        if let Some(hook) = &self.on_state_changed {
            hook(event, payload);
        }
    }

    fn coordinator(&self) -> Result<SuperAgentCoordinator, McpToolError> {
        let coord = match &self.source {
            SuperAgentCoordinatorSource::Static(coord) => coord.clone(),
            SuperAgentCoordinatorSource::Host(open) => open().map_err(McpToolError::internal)?,
        };
        Ok(if let Some(hook) = &self.on_workers_launched {
            coord.with_worker_launch_hook(Arc::clone(hook))
        } else {
            coord
        })
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChiefSearchArgs {
    query: String,
    #[serde(default)]
    include_superseded: bool,
    #[serde(default)]
    limit: Option<usize>,
}

fn run_async<F, T>(future: F) -> Result<T, McpToolError>
where
    F: Future<Output = T> + Send + 'static,
    T: Send + 'static,
{
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        Ok(tokio::task::block_in_place(|| handle.block_on(future)))
    } else {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| McpToolError::internal(format!("build tokio runtime: {e}")))?;
        Ok(rt.block_on(future))
    }
}

fn to_json<T: serde::Serialize>(val: &T) -> Result<Value, McpToolError> {
    serde_json::to_value(val)
        .map_err(|e| McpToolError::internal(format!("serialize super-agent payload: {e}")))
}

impl SuperAgentBackend for SuperAgentMcpBackend {
    fn super_agent_overview(&self) -> Result<Value, McpToolError> {
        let coord = self.coordinator()?;
        let overview = run_async(async move { coord.overview().await })?
            .map_err(|e| McpToolError::internal(e.to_string()))?;
        to_json(&overview)
    }

    fn super_agent_dispatch(&self, arguments: Value) -> Result<Value, McpToolError> {
        let request: DispatchMissionRequest = serde_json::from_value(arguments).map_err(|e| {
            McpToolError::invalid_params(format!("Invalid dispatch arguments: {e}"))
        })?;
        let coord = self.coordinator()?;
        let result = coord.dispatch_mission(request).map_err(|e| {
            let msg = e.to_string();
            if msg.contains("forbidden") || msg.contains("leaf executors") {
                McpToolError::forbidden(msg)
            } else {
                McpToolError::internal(msg)
            }
        })?;
        let val = to_json(&result)?;
        self.emit_state(SUPER_AGENT_UPDATED_EVENT, val.clone());
        Ok(val)
    }

    fn super_agent_reinforce(&self, arguments: Value) -> Result<Value, McpToolError> {
        let request: ReinforceSquadRequest = serde_json::from_value(arguments).map_err(|e| {
            McpToolError::invalid_params(format!("Invalid reinforce arguments: {e}"))
        })?;
        let coord = self.coordinator()?;
        let worker = coord.reinforce_squad(request).map_err(|e| {
            let msg = e.to_string();
            if msg.contains("not found") {
                McpToolError::not_found(msg)
            } else {
                McpToolError::internal(msg)
            }
        })?;
        let val = to_json(&worker)?;
        self.emit_state(SUPER_AGENT_UPDATED_EVENT, val.clone());
        Ok(val)
    }

    fn super_agent_handoff(&self, arguments: Value) -> Result<Value, McpToolError> {
        let handoff: WorkerHandoff = serde_json::from_value(arguments)
            .map_err(|e| McpToolError::invalid_params(format!("Invalid handoff arguments: {e}")))?;
        let coord = self.coordinator()?;
        let worker = coord
            .store()
            .get_worker(&handoff.worker_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .ok_or_else(|| {
                McpToolError::not_found(format!("Worker not found: {}", handoff.worker_id))
            })?;
        let ws = self
            .resolve_assistant_workspace
            .as_ref()
            .and_then(|resolver| resolver(&worker.lead_assistant_id));
        let approval =
            run_async(async move { coord.record_worker_handoff(handoff, ws.as_deref()).await })?
                .map_err(|e| {
                    let msg = e.to_string();
                    if msg.contains("not found") {
                        McpToolError::not_found(msg)
                    } else {
                        McpToolError::internal(msg)
                    }
                })?;
        let val = to_json(&approval)?;
        self.emit_state(SUPER_AGENT_UPDATED_EVENT, val.clone());
        Ok(val)
    }

    fn super_agent_chief_search(&self, arguments: Value) -> Result<Value, McpToolError> {
        let args: ChiefSearchArgs = serde_json::from_value(arguments)
            .map_err(|e| McpToolError::invalid_params(format!("Invalid search arguments: {e}")))?;
        let coord = self.coordinator()?;
        let limit = args.limit.unwrap_or(12);
        let response = run_async(async move {
            coord
                .memory()
                .search_chief_memory(&args.query, args.include_superseded, limit)
                .await
        })?
        .map_err(|e| McpToolError::internal(e.to_string()))?;
        to_json(&response)
    }

    fn super_agent_distill_cooldown(&self, arguments: Value) -> Result<Value, McpToolError> {
        let request: DistillCooldownRequest = serde_json::from_value(arguments)
            .map_err(|e| McpToolError::invalid_params(format!("Invalid distill arguments: {e}")))?;
        let coord = self.coordinator()?;
        let result = coord
            .memory()
            .distill_session_cooldown(request)
            .map_err(|e| McpToolError::internal(e.to_string()))?;
        let val = to_json(&result)?;
        if !result.skipped_noop {
            self.emit_state(SUPER_AGENT_UPDATED_EVENT, val.clone());
        }
        Ok(val)
    }

    fn super_agent_patrol(&self) -> Result<Value, McpToolError> {
        let coord = self.coordinator()?;
        let alerts = coord
            .run_chief_patrol()
            .map_err(|e| McpToolError::internal(e.to_string()))?;
        let val = json!({ "surfacedAlerts": alerts });
        if !alerts.is_empty() {
            self.emit_state(CHIEF_ALERT_EVENT, val.clone());
        }
        Ok(val)
    }
}
