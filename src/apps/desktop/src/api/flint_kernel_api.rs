//! Desktop Tauri commands for `flint-kernel` canary / direct-native sessions.
//!
//! Exposes Preset listing, session opening (local or remote SSH), turn submission, mid-turn
//! Steering & Follow-up queues, cancellation, mid-session Preset hot-swapping, cross-provider
//! model switching, SessionTree inspection & branching, and interactive permission resolution.

use std::sync::Arc;

use flint_harness::HarnessPresetInfo;
use flint_kernel::TreeNodeSummary;
use serde::Deserialize;
use tauri::{AppHandle, State};

use crate::api::AppState;
use crate::kernel_host::{DesktopKernelManager, KernelSessionSummary, OpenKernelSessionRequest};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KernelSubmitTurnRequest {
    pub session_id: String,
    pub text: String,
    #[serde(default)]
    pub images: Vec<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KernelSessionIdRequest {
    pub session_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KernelSwitchPresetRequest {
    pub session_id: String,
    pub preset_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KernelSwitchModelRequest {
    pub session_id: String,
    pub model_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KernelSwitchBranchRequest {
    pub session_id: String,
    pub target_entry_id: String,
    #[serde(default)]
    pub branch_summary: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KernelResolvePermissionRequest {
    pub call_id: String,
    pub allow: bool,
    #[serde(default)]
    pub reason: Option<String>,
}

#[tauri::command]
pub async fn flint_kernel_list_presets(
    workspace_path: Option<String>,
    manager: State<'_, Arc<DesktopKernelManager>>,
) -> Result<Vec<HarnessPresetInfo>, String> {
    Ok(manager.list_presets_for_workspace(workspace_path.as_deref()))
}

#[tauri::command]
pub async fn flint_kernel_open_session(
    request: OpenKernelSessionRequest,
    app_handle: AppHandle,
    app_state: State<'_, AppState>,
    manager: State<'_, Arc<DesktopKernelManager>>,
) -> Result<KernelSessionSummary, String> {
    let ssh_manager = app_state.ssh_manager.read().await.clone();
    let remote_file_service = app_state.remote_file_service.read().await.clone();
    manager
        .open_session(request, app_handle, ssh_manager, remote_file_service)
        .await
}

#[tauri::command]
pub async fn flint_kernel_submit_turn(
    request: KernelSubmitTurnRequest,
    manager: State<'_, Arc<DesktopKernelManager>>,
) -> Result<(), String> {
    manager.submit_turn(&request.session_id, request.text, request.images)
}

#[tauri::command]
pub async fn flint_kernel_steer_turn(
    request: KernelSubmitTurnRequest,
    manager: State<'_, Arc<DesktopKernelManager>>,
) -> Result<String, String> {
    manager.steer_turn(&request.session_id, request.text, request.images)
}

#[tauri::command]
pub async fn flint_kernel_queue_follow_up(
    request: KernelSubmitTurnRequest,
    manager: State<'_, Arc<DesktopKernelManager>>,
) -> Result<String, String> {
    manager.queue_follow_up(&request.session_id, request.text, request.images)
}

#[tauri::command]
pub async fn flint_kernel_cancel_turn(
    request: KernelSessionIdRequest,
    manager: State<'_, Arc<DesktopKernelManager>>,
) -> Result<(), String> {
    manager.cancel_turn(&request.session_id)
}

#[tauri::command]
pub async fn flint_kernel_switch_preset(
    request: KernelSwitchPresetRequest,
    manager: State<'_, Arc<DesktopKernelManager>>,
) -> Result<KernelSessionSummary, String> {
    manager
        .switch_preset(&request.session_id, &request.preset_id)
        .await
}

#[tauri::command]
pub async fn flint_kernel_switch_model(
    request: KernelSwitchModelRequest,
    manager: State<'_, Arc<DesktopKernelManager>>,
) -> Result<KernelSessionSummary, String> {
    manager
        .switch_model(&request.session_id, &request.model_id)
        .await
}

#[tauri::command]
pub async fn flint_kernel_get_tree(
    request: KernelSessionIdRequest,
    manager: State<'_, Arc<DesktopKernelManager>>,
) -> Result<Vec<TreeNodeSummary>, String> {
    manager.get_tree(&request.session_id).await
}

#[tauri::command]
pub async fn flint_kernel_switch_branch(
    request: KernelSwitchBranchRequest,
    manager: State<'_, Arc<DesktopKernelManager>>,
) -> Result<KernelSessionSummary, String> {
    manager
        .switch_branch(
            &request.session_id,
            &request.target_entry_id,
            request.branch_summary,
        )
        .await
}

#[tauri::command]
pub async fn flint_kernel_resolve_permission(
    request: KernelResolvePermissionRequest,
    manager: State<'_, Arc<DesktopKernelManager>>,
) -> Result<bool, String> {
    Ok(manager.resolve_permission(&request.call_id, request.allow, request.reason))
}
