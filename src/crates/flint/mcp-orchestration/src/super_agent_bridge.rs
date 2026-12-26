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
    DispatchMissionRequest, DistillCooldownRequest, ListAssistantSessionsRequest,
    ListAssistantSessionsResponse, MissionStatus, ProactiveAlertKind, ProactiveAlertStatus,
    ReinforceSquadRequest, SuperAgentCoordinator, UpsertWorkflowDraftRequest, WorkerHandoff,
    WorkerLaunchHook, CHIEF_ALERT_EVENT, SUPER_AGENT_UPDATED_EVENT,
};

tokio::task_local! {
    static DELIVERY_SOURCE: Option<flint_super_agent::ChiefDeliveryTarget>;
}

/// Scope the authenticated host identity to one synchronous MCP dispatch, not
/// the provider (which is shared by every session in the same workspace).
pub fn with_delivery_source<R>(
    source: Option<flint_super_agent::ChiefDeliveryTarget>,
    call: impl FnOnce() -> R,
) -> R {
    DELIVERY_SOURCE.sync_scope(source, call)
}

fn delivery_source() -> Option<flint_super_agent::ChiefDeliveryTarget> {
    DELIVERY_SOURCE.try_with(Clone::clone).ok().flatten()
}

type CoordinatorFactory = Arc<dyn Fn() -> Result<SuperAgentCoordinator, String> + Send + Sync>;
pub type AssistantWorkspaceResolver = Arc<dyn Fn(&str) -> Option<PathBuf> + Send + Sync>;
pub type AssistantSessionLister =
    Arc<dyn Fn(ListAssistantSessionsRequest) -> Result<ListAssistantSessionsResponse, String> + Send + Sync>;
pub type AssistantSessionArchiver =
    Arc<dyn Fn(Value) -> Result<Value, String> + Send + Sync>;
pub type DispatchRequestNormalizer =
    Arc<dyn Fn(DispatchMissionRequest) -> Result<DispatchMissionRequest, String> + Send + Sync>;
pub type StateChangedHook = Arc<dyn Fn(&'static str, Value) + Send + Sync>;
pub type WorkerStopHook = Arc<dyn Fn(Vec<String>) + Send + Sync>;
pub type VerifyJobStopHook = Arc<dyn Fn(Vec<String>) + Send + Sync>;

enum SuperAgentCoordinatorSource {
    Static(SuperAgentCoordinator),
    Host(CoordinatorFactory),
}

pub struct SuperAgentMcpBackend {
    source: SuperAgentCoordinatorSource,
    on_workers_launched: Option<WorkerLaunchHook>,
    on_workers_stopped: Option<WorkerStopHook>,
    on_verify_jobs_stopped: Option<VerifyJobStopHook>,
    resolve_assistant_workspace: Option<AssistantWorkspaceResolver>,
    list_assistant_sessions: Option<AssistantSessionLister>,
    archive_assistant_sessions: Option<AssistantSessionArchiver>,
    normalize_dispatch_request: Option<DispatchRequestNormalizer>,
    on_state_changed: Option<StateChangedHook>,
}

impl SuperAgentMcpBackend {
    pub fn from_coordinator(coordinator: SuperAgentCoordinator) -> Self {
        Self {
            source: SuperAgentCoordinatorSource::Static(coordinator),
            on_workers_launched: None,
            on_workers_stopped: None,
            on_verify_jobs_stopped: None,
            resolve_assistant_workspace: None,
            list_assistant_sessions: None,
            archive_assistant_sessions: None,
            normalize_dispatch_request: None,
            on_state_changed: None,
        }
    }

    pub fn from_host(coordinator: CoordinatorFactory) -> Self {
        Self {
            source: SuperAgentCoordinatorSource::Host(coordinator),
            on_workers_launched: None,
            on_workers_stopped: None,
            on_verify_jobs_stopped: None,
            resolve_assistant_workspace: None,
            list_assistant_sessions: None,
            archive_assistant_sessions: None,
            normalize_dispatch_request: None,
            on_state_changed: None,
        }
    }

    pub fn with_worker_launch_hook(mut self, hook: WorkerLaunchHook) -> Self {
        self.on_workers_launched = Some(hook);
        self
    }

    pub fn with_worker_stop_hook(mut self, hook: WorkerStopHook) -> Self {
        self.on_workers_stopped = Some(hook);
        self
    }

    pub fn with_verify_job_stop_hook(mut self, hook: VerifyJobStopHook) -> Self {
        self.on_verify_jobs_stopped = Some(hook);
        self
    }

    pub fn with_assistant_workspace_resolver(
        mut self,
        resolver: AssistantWorkspaceResolver,
    ) -> Self {
        self.resolve_assistant_workspace = Some(resolver);
        self
    }

    pub fn with_assistant_session_lister(mut self, lister: AssistantSessionLister) -> Self {
        self.list_assistant_sessions = Some(lister);
        self
    }

    pub fn with_assistant_session_archiver(mut self, archiver: AssistantSessionArchiver) -> Self {
        self.archive_assistant_sessions = Some(archiver);
        self
    }

    pub fn with_dispatch_request_normalizer(
        mut self,
        normalizer: DispatchRequestNormalizer,
    ) -> Self {
        self.normalize_dispatch_request = Some(normalizer);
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

    fn stop_verify_jobs(&self, job_ids: Vec<String>) {
        if job_ids.is_empty() {
            return;
        }
        if let Some(hook) = &self.on_verify_jobs_stopped {
            hook(job_ids);
        }
    }

    fn stop_workers(&self, worker_ids: Vec<String>) {
        if worker_ids.is_empty() {
            return;
        }
        if let Some(hook) = &self.on_workers_stopped {
            hook(worker_ids);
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

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DismissAlertArgs {
    #[serde(default)]
    alert_id: Option<String>,
    #[serde(default)]
    dismiss_all: Option<bool>,
    #[serde(default)]
    kind: Option<ProactiveAlertKind>,
    #[serde(default)]
    snooze_secs: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CancelMissionArgs {
    #[serde(default)]
    mission_id: Option<String>,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    clear_interrupted: Option<bool>,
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

const DISPATCH_SUMMARY_PREVIEW_LIMIT: usize = 240;

fn bounded_summary(value: Option<&Value>) -> Option<Value> {
    value.and_then(Value::as_str).map(|summary| {
        let mut preview = summary.chars().take(DISPATCH_SUMMARY_PREVIEW_LIMIT).collect::<String>();
        if summary.chars().count() > DISPATCH_SUMMARY_PREVIEW_LIMIT { preview.push('…'); }
        Value::String(preview)
    })
}

fn compact_dispatch_result(value: Value) -> Value {
    let Some(object) = value.as_object() else { return value; };
    let compact = |record: Option<&Value>, keys: &[&str]| {
        let Some(record) = record.and_then(Value::as_object) else { return serde_json::Map::new(); };
        keys.iter().filter_map(|key| record.get(*key).map(|value| ((*key).to_string(), value.clone()))).collect()
    };
    let mut output = serde_json::Map::new();
    let mut mission = compact(
        object.get("mission"),
        &[
            "id",
            "title",
            "status",
            "kind",
            "leadAssistantId",
            "workspacePath",
            "projectWorkspaceId",
            "workflowId",
            "dependsOnMissionIds",
            "createdAt",
            "updatedAt",
        ],
    );
    if let Some(summary) = bounded_summary(object.get("mission").and_then(|m| m.get("summary"))) { mission.insert("summary".into(), summary); }
    output.insert("mission".into(), Value::Object(mission));
    if let Some(delegation) = object.get("delegation") {
        let mut d = compact(
            Some(delegation),
            &[
                "delegationId",
                "missionId",
                "status",
                "title",
                "targetAssistantId",
                "targetWorkspaceId",
                "sessionId",
                "engine",
                "reusedSession",
                "createdAt",
                "updatedAt",
            ],
        );
        if let Some(summary) = bounded_summary(delegation.get("summary")) { d.insert("summary".into(), summary); }
        output.insert("delegation".into(), Value::Object(d));
    }
    output.insert("workers".into(), object.get("workers").cloned().unwrap_or_else(|| Value::Array(Vec::new())));
    output.insert("summaryPreview".into(), bounded_summary(object.get("summary")).unwrap_or(Value::Null));
    Value::Object(output)
}

#[cfg(test)]
mod compact_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn dispatch_payload_is_bounded_and_keeps_identity() {
        let value = compact_dispatch_result(json!({
            "mission": {"id":"m1", "title":"t", "status":"queued", "summary":"x".repeat(1000)},
            "delegation": {"delegationId":"d1", "missionId":"m1", "targetAssistantId":"a1", "status":"queued", "summary":"y".repeat(1000), "sessionId":"s1", "secret":"drop"},
            "workers": []
        }));
        assert_eq!(value["mission"]["id"], "m1");
        assert_eq!(value["delegation"]["delegationId"], "d1");
        assert!(value["mission"]["summary"].as_str().unwrap().chars().count() <= DISPATCH_SUMMARY_PREVIEW_LIMIT + 1);
        assert!(value["delegation"].get("secret").is_none());
        assert!(serde_json::to_vec(&value).unwrap().len() < 2_000);
    }
}

impl SuperAgentBackend for SuperAgentMcpBackend {
    fn super_agent_overview(&self, mission_id: Option<&str>) -> Result<Value, McpToolError> {
        let coord = self.coordinator()?;
        let mission_id = mission_id.map(str::to_owned);
        let overview = run_async(async move { coord.overview_for(mission_id).await })?
            .map_err(|e| McpToolError::internal(e.to_string()))?;
        to_json(&overview)
    }

    fn super_agent_dispatch(&self, arguments: Value) -> Result<Value, McpToolError> {
        let mut request: DispatchMissionRequest = serde_json::from_value(arguments).map_err(|e| {
            McpToolError::invalid_params(format!("Invalid dispatch arguments: {e}"))
        })?;
        if let Some(normalize) = &self.normalize_dispatch_request {
            request = normalize(request).map_err(McpToolError::invalid_params)?;
        }
        request.chief_delivery = delivery_source();
        let coord = self.coordinator()?;
        let result = coord.dispatch_mission(request).map_err(|e| {
            let msg = e.to_string();
            if msg.contains("forbidden") || msg.contains("leaf executors") {
                McpToolError::forbidden(msg)
            } else {
                McpToolError::internal(msg)
            }
        })?;
        let val = compact_dispatch_result(to_json(&result)?);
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
        let (alerts, auto_resolved) = coord
            .run_chief_patrol_with_cleanup()
            .map_err(|e| McpToolError::internal(e.to_string()))?;
        let active_alerts = coord
            .store()
            .list_alerts(Some(ProactiveAlertStatus::Active))
            .map_err(|e| McpToolError::internal(e.to_string()))?;
        let val = json!({
            "surfacedAlerts": alerts,
            "autoResolvedCount": auto_resolved,
            "activeAlertCount": active_alerts.len(),
        });
        if !alerts.is_empty() {
            self.emit_state(CHIEF_ALERT_EVENT, val.clone());
        }
        if auto_resolved > 0 || !alerts.is_empty() {
            self.emit_state(SUPER_AGENT_UPDATED_EVENT, val.clone());
        }
        Ok(val)
    }

    fn super_agent_dismiss_alert(&self, arguments: Value) -> Result<Value, McpToolError> {
        let args: DismissAlertArgs = serde_json::from_value(arguments).map_err(|e| {
            McpToolError::invalid_params(format!("Invalid dismiss alert arguments: {e}"))
        })?;
        let alert_id = args
            .alert_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        if args.alert_id.is_some() && alert_id.is_none() {
            return Err(McpToolError::invalid_params("alertId must not be empty"));
        }
        let dismiss_all = args.dismiss_all.unwrap_or(false);
        if alert_id.is_some() && dismiss_all {
            return Err(McpToolError::invalid_params(
                "Provide either alertId or dismissAll=true, not both",
            ));
        }
        if alert_id.is_some() && args.kind.is_some() {
            return Err(McpToolError::invalid_params(
                "kind filter can only be used with dismissAll=true",
            ));
        }
        if alert_id.is_none() && !dismiss_all {
            return Err(McpToolError::invalid_params(
                "Either alertId or dismissAll=true is required",
            ));
        }
        if let Some(secs) = args.snooze_secs {
            if secs < 60 {
                return Err(McpToolError::invalid_params(
                    "snoozeSecs must be at least 60 seconds",
                ));
            }
        }

        let coord = self.coordinator()?;
        let result = if let Some(id) = alert_id {
            let existing = coord
                .store()
                .get_alert(&id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .ok_or_else(|| McpToolError::not_found(format!("Alert not found: {id}")))?;
            let (updated, resolved_conflict_threads) = coord
                .dismiss_alert_with_cleanup(&existing.id, args.snooze_secs)
                .map_err(|e| McpToolError::internal(e.to_string()))?;
            let remaining = coord
                .store()
                .list_alerts(Some(ProactiveAlertStatus::Active))
                .map_err(|e| McpToolError::internal(e.to_string()))?;
            let dismissed_alert_ids = if updated {
                vec![existing.id]
            } else {
                Vec::new()
            };
            flint_super_agent::DismissAlertsResult {
                dismissed_count: dismissed_alert_ids.len(),
                dismissed_alert_ids,
                resolved_conflict_threads,
                active_alert_count: remaining.len(),
                active_alerts: remaining,
            }
        } else {
            coord
                .dismiss_active_alerts(args.kind, args.snooze_secs)
                .map_err(|e| McpToolError::internal(e.to_string()))?
        };

        let val = to_json(&result)?;
        if result.dismissed_count > 0 || result.resolved_conflict_threads > 0 {
            self.emit_state(SUPER_AGENT_UPDATED_EVENT, val.clone());
        }
        Ok(val)
    }

    fn super_agent_cancel_mission(&self, arguments: Value) -> Result<Value, McpToolError> {
        let args: CancelMissionArgs = serde_json::from_value(arguments).map_err(|e| {
            McpToolError::invalid_params(format!("Invalid cancel mission arguments: {e}"))
        })?;
        let mission_id = args
            .mission_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        if args.mission_id.is_some() && mission_id.is_none() {
            return Err(McpToolError::invalid_params("missionId must not be empty"));
        }
        let clear_interrupted = args.clear_interrupted.unwrap_or(false);
        if mission_id.is_some() && clear_interrupted {
            return Err(McpToolError::invalid_params(
                "Provide either missionId or clearInterrupted=true, not both",
            ));
        }
        if mission_id.is_none() && !clear_interrupted {
            return Err(McpToolError::invalid_params(
                "Either missionId or clearInterrupted=true is required",
            ));
        }
        let reason = args
            .reason
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let coord = self.coordinator()?;
        let mut cancelled_mission_ids = Vec::new();
        let mut cascaded_downstream_mission_ids = Vec::new();
        let mut cancelled_worker_ids = Vec::new();
        let mut cancelled_verify_job_ids = Vec::new();
        let mut skipped_missions: Vec<Value> = Vec::new();

        if let Some(id) = mission_id {
            let mission = coord
                .store()
                .get_mission(&id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .ok_or_else(|| McpToolError::not_found(format!("Mission not found: {id}")))?;
            if !matches!(
                mission.status,
                MissionStatus::Planned | MissionStatus::Running | MissionStatus::Interrupted
            ) {
                return Err(McpToolError::invalid_params(format!(
                    "Mission {} is already {} and cannot be cancelled",
                    mission.id,
                    mission.status.as_str()
                )));
            }
            let detail = coord
                .cancel_mission_detailed(&mission.id, reason)
                .map_err(|e| McpToolError::internal(e.to_string()))?;
            cancelled_mission_ids = detail.cancelled_mission_ids;
            cascaded_downstream_mission_ids = detail.cascaded_downstream_mission_ids;
            cancelled_worker_ids = detail.cancelled_worker_ids;
            cancelled_verify_job_ids = detail.cancelled_verify_job_ids;
        } else {
            let interrupted_ids: Vec<String> = coord
                .store()
                .list_missions(false)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .into_iter()
                .filter(|m| m.status == MissionStatus::Interrupted)
                .map(|m| m.id)
                .collect();
            let batch_reason = reason.or(Some("Cleared interrupted mission"));
            for id in interrupted_ids {
                // Re-check current status in case an earlier cancellation already cascaded it.
                let Some(current) = coord
                    .store()
                    .get_mission(&id)
                    .map_err(|e| McpToolError::internal(e.to_string()))?
                else {
                    continue;
                };
                if current.status != MissionStatus::Interrupted {
                    continue;
                }
                match coord.cancel_mission_detailed(&id, batch_reason) {
                    Ok(detail) => {
                        for mid in detail.cancelled_mission_ids {
                            if !cancelled_mission_ids.contains(&mid) {
                                cancelled_mission_ids.push(mid);
                            }
                        }
                        for mid in detail.cascaded_downstream_mission_ids {
                            if !cascaded_downstream_mission_ids.contains(&mid) {
                                cascaded_downstream_mission_ids.push(mid);
                            }
                        }
                        for wid in detail.cancelled_worker_ids {
                            if !cancelled_worker_ids.contains(&wid) {
                                cancelled_worker_ids.push(wid);
                            }
                        }
                        for jid in detail.cancelled_verify_job_ids {
                            if !cancelled_verify_job_ids.contains(&jid) {
                                cancelled_verify_job_ids.push(jid);
                            }
                        }
                    }
                    Err(error) => {
                        skipped_missions.push(json!({
                            "missionId": id,
                            "error": error.to_string(),
                        }));
                    }
                }
            }
        }

        // P1-10: Stop exact verify-gate job IDs (including wake_on_complete=false)
        // returned atomically by the cancel transaction before clearing DB ownership.
        self.stop_verify_jobs(cancelled_verify_job_ids.clone());
        self.stop_workers(cancelled_worker_ids.clone());

        let remaining_active = coord
            .store()
            .list_missions(false)
            .map_err(|e| McpToolError::internal(e.to_string()))?;
        let remaining_interrupted = remaining_active
            .iter()
            .filter(|m| m.status == MissionStatus::Interrupted)
            .count();

        let mut payload = json!({
            "cancelledCount": cancelled_mission_ids.len(),
            "cancelledMissionIds": cancelled_mission_ids,
            "cascadedDownstreamMissionIds": cascaded_downstream_mission_ids,
            "cancelledWorkerIds": cancelled_worker_ids,
            "cancelledVerifyJobIds": cancelled_verify_job_ids,
            "remainingActiveMissions": remaining_active.len(),
            "remainingInterruptedMissions": remaining_interrupted,
        });
        if !skipped_missions.is_empty() {
            payload["skippedMissions"] = Value::Array(skipped_missions);
        }
        if !cancelled_mission_ids.is_empty() {
            self.emit_state(SUPER_AGENT_UPDATED_EVENT, payload.clone());
        }
        Ok(payload)
    }

    fn super_agent_propose_workflow(&self, arguments: Value) -> Result<Value, McpToolError> {
        let mut request: UpsertWorkflowDraftRequest =
            serde_json::from_value(arguments).map_err(|e| {
                McpToolError::invalid_params(format!("Invalid workflow draft arguments: {e}"))
            })?;
        request.source = Some("chief".to_string());
        request.chief_delivery = delivery_source();
        let coord = self.coordinator()?;
        let draft = coord.upsert_workflow_draft(request).map_err(|e| {
            let msg = e.to_string();
            if msg.contains("required")
                || msg.contains("cycle")
                || msg.contains("unknown step")
                || msg.contains("Duplicate")
                || msg.contains("at least one step")
            {
                McpToolError::invalid_params(msg)
            } else {
                McpToolError::internal(msg)
            }
        })?;
        let val = to_json(&draft)?;
        self.emit_state(SUPER_AGENT_UPDATED_EVENT, val.clone());
        Ok(val)
    }

    fn super_agent_list_sessions(&self, arguments: Value) -> Result<Value, McpToolError> {
        let mut request: ListAssistantSessionsRequest =
            serde_json::from_value(arguments).map_err(|e| {
                McpToolError::invalid_params(format!("Invalid list sessions arguments: {e}"))
            })?;
        request.assistant_id = request.assistant_id.trim().to_string();
        if request.assistant_id.is_empty() {
            return Err(McpToolError::invalid_params(
                "assistantId must not be empty",
            ));
        }
        let lister = self.list_assistant_sessions.as_ref().ok_or_else(|| {
            McpToolError::unavailable(
                "super_agent_list_sessions is not wired on this host",
            )
        })?;
        let response = lister(request).map_err(|msg| {
            if msg.contains("unavailable") || msg.contains("not found") {
                McpToolError::not_found(msg)
            } else {
                McpToolError::internal(msg)
            }
        })?;
        to_json(&response)
    }

    fn super_agent_archive_sessions(&self, arguments: Value) -> Result<Value, McpToolError> {
        let assistant_id = arguments
            .get("assistantId")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if assistant_id.is_empty() {
            return Err(McpToolError::invalid_params(
                "assistantId must not be empty",
            ));
        }
        let has_session_ids = arguments.get("sessionIds").is_some_and(|v| !v.is_null());
        let has_preset = arguments.get("preset").is_some_and(|v| !v.is_null());
        if has_session_ids && has_preset {
            return Err(McpToolError::invalid_params(
                "sessionIds and preset are mutually exclusive; specify only one",
            ));
        }
        if !has_session_ids && !has_preset {
            return Err(McpToolError::invalid_params(
                "Either sessionIds or preset='completed_delegations' is required",
            ));
        }
        if let Some(raw_ids) = arguments.get("sessionIds").filter(|v| !v.is_null()) {
            let Some(arr) = raw_ids.as_array() else {
                return Err(McpToolError::invalid_params("sessionIds must be an array"));
            };
            if arr.is_empty() {
                return Err(McpToolError::invalid_params(
                    "sessionIds must not be empty",
                ));
            }
            if arr.len() > 100 {
                return Err(McpToolError::invalid_params(
                    "sessionIds exceeds maximum batch size of 100",
                ));
            }
            if arr
                .iter()
                .any(|item| item.as_str().map(str::trim).is_none_or(str::is_empty))
            {
                return Err(McpToolError::invalid_params(
                    "sessionIds must not contain blank entries",
                ));
            }
        }
        let archiver = self.archive_assistant_sessions.as_ref().ok_or_else(|| {
            McpToolError::unavailable(
                "super_agent_archive_sessions is not wired on this host",
            )
        })?;
        archiver(arguments).map_err(|msg| {
            if msg.contains("must not be empty")
                || msg.contains("must not contain")
                || msg.contains("must be an array")
                || msg.contains("mutually exclusive")
                || msg.contains("exceeds maximum")
                || msg.contains("Ambiguous")
                || msg.contains("Invalid")
                || msg.contains("required")
                || msg.contains("Unsupported")
            {
                McpToolError::invalid_params(msg)
            } else if msg.contains("not found") || msg.contains("unavailable") {
                McpToolError::not_found(msg)
            } else {
                McpToolError::internal(msg)
            }
        })
    }
}
