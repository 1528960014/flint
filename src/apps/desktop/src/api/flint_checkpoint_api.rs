//! Desktop Tauri commands for M12 Turn Checkpoint & Scoped Rewind.

use std::path::Path;
use std::sync::Arc;

use async_trait::async_trait;
use openbitfun_core::flint_checkpoint::{
    CheckpointError, CreateCheckpointRequest, ListTurnCheckpointsRequest,
    ListTurnCheckpointsResult, RewindMaintenancePermit, RewindSessionToTurnRequest,
    RewindSessionToTurnResult, SessionRewindHost, TurnCheckpointBoundary, TurnCheckpointRecord,
    TurnCheckpointService, TurnCheckpointSummary,
};
use openbitfun_core::service::workspace::WorkspaceKind;
use serde::Deserialize;
use tauri::State;

use crate::api::AppState;
use crate::kernel_host::DesktopKernelManager;

struct DesktopKernelRewindHost {
    kernel_manager: Arc<DesktopKernelManager>,
    app_handle: tauri::AppHandle,
}

#[async_trait]
impl SessionRewindHost for DesktopKernelRewindHost {
    async fn begin_idle_rewind(
        &self,
        session_id: &str,
        _storage_path: &Path,
    ) -> Result<RewindMaintenancePermit, CheckpointError> {
        if self.kernel_manager.is_session_busy(session_id) {
            return Err(CheckpointError::InvalidRequest(
                "Session rollback requires an idle session with an empty queue".to_string(),
            ));
        }
        Ok(RewindMaintenancePermit::default())
    }

    async fn on_history_truncated(
        &self,
        session_id: &str,
        _storage_path: &Path,
        _boundary_turn: usize,
        _retired_turn_ids: &[String],
    ) -> Result<(), CheckpointError> {
        let _ = crate::host_events::emit_host_event_or_tauri(
            &self.app_handle,
            "agentic://session-history-changed",
            &serde_json::json!({
                "sessionId": session_id,
                "settledTurnId": serde_json::Value::Null,
            }),
        );
        Ok(())
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTurnCheckpointCommandRequest {
    pub session_id: String,
    pub turn_id: String,
    pub turn_index: u32,
    pub boundary: TurnCheckpointBoundary,
    #[serde(default)]
    pub workspace_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TruncateTurnCheckpointsRequest {
    pub session_id: String,
    pub turn_index: u32,
}

async fn reject_remote_workspace(state: &AppState) -> Result<(), String> {
    if state.is_remote_workspace().await {
        return Err(
            "Turn checkpoints and workspace rewind are unsupported for remote workspaces"
                .to_string(),
        );
    }
    Ok(())
}

#[tauri::command]
pub async fn get_turn_checkpoints(
    state: State<'_, AppState>,
    service: State<'_, Arc<TurnCheckpointService>>,
    request: ListTurnCheckpointsRequest,
) -> Result<ListTurnCheckpointsResult, String> {
    reject_remote_workspace(state.inner()).await?;
    let service = Arc::clone(service.inner());
    tokio::task::spawn_blocking(move || service.list_checkpoints(&request))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn create_turn_checkpoint(
    state: State<'_, AppState>,
    service: State<'_, Arc<TurnCheckpointService>>,
    request: CreateTurnCheckpointCommandRequest,
) -> Result<TurnCheckpointRecord, String> {
    reject_remote_workspace(state.inner()).await?;
    let workspace = if let Some(workspace_id) = request.workspace_id.as_deref() {
        state
            .workspace_service
            .require_workspace(workspace_id)
            .await
            .map_err(|error| error.to_string())?
    } else {
        state
            .workspace_service
            .get_current_workspace()
            .await
            .ok_or_else(|| {
                "A registered local workspace is required for turn checkpoints".to_string()
            })?
    };
    if workspace.workspace_kind == WorkspaceKind::Remote {
        return Err(
            "Turn checkpoints and workspace rewind are unsupported for remote workspaces"
                .to_string(),
        );
    }
    let core_request = CreateCheckpointRequest {
        session_id: request.session_id,
        turn_id: request.turn_id,
        turn_index: request.turn_index,
        boundary: request.boundary,
        workspace_id: workspace.id,
        workspace_path: workspace.root_path,
    };
    let service = Arc::clone(service.inner());
    tokio::task::spawn_blocking(move || service.create_checkpoint(&core_request))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn rewind_session_to_turn(
    app_handle: tauri::AppHandle,
    state: State<'_, AppState>,
    service: State<'_, Arc<TurnCheckpointService>>,
    kernel_manager: State<'_, Arc<DesktopKernelManager>>,
    request: RewindSessionToTurnRequest,
) -> Result<RewindSessionToTurnResult, String> {
    reject_remote_workspace(state.inner()).await?;
    let host = DesktopKernelRewindHost {
        kernel_manager: Arc::clone(kernel_manager.inner()),
        app_handle,
    };
    service
        .inner()
        .rewind_session_to_turn_with_host(&host, &request)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn truncate_turn_checkpoints(
    state: State<'_, AppState>,
    service: State<'_, Arc<TurnCheckpointService>>,
    request: TruncateTurnCheckpointsRequest,
) -> Result<Vec<TurnCheckpointSummary>, String> {
    reject_remote_workspace(state.inner()).await?;
    let service = Arc::clone(service.inner());
    tokio::task::spawn_blocking(move || {
        service.truncate_after_turn(&request.session_id, request.turn_index)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}
