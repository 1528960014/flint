//! Tauri commands for Slipwing desktop automation & status.

use crate::api::app_state::AppState;
use crate::slipwing_runtime::{self, SlipwingStatusPayload};
use openbitfun_core::service::config::types::AIConfig;
use serde::{Deserialize, Serialize};
use tauri::State;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerUseStatusResponse {
    pub computer_use_enabled: bool,
    pub accessibility_granted: bool,
    pub screen_capture_granted: bool,
    pub platform_note: Option<String>,
    pub slipwing: Option<SlipwingStatusPayload>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SlipwingSyncRequest {
    #[serde(default)]
    pub restart: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlipwingSetDefaultModeRequest {
    pub mode: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlipwingSetDefaultBrowserRequest {
    pub browser: String,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SlipwingBrowserConnectRequest {
    #[serde(default)]
    pub cdp_url: Option<String>,
    #[serde(default)]
    pub browser: Option<String>,
    #[serde(default)]
    pub set_as_default: bool,
}

#[tauri::command]
pub async fn computer_use_get_status(
    state: State<'_, AppState>,
) -> Result<ComputerUseStatusResponse, String> {
    let ai: AIConfig = state
        .config_service
        .get_config(Some("ai"))
        .await
        .map_err(|e| e.to_string())?;

    let slipwing = slipwing_runtime::get_slipwing_status(
        &state.config_service,
        state.mcp_service.as_ref(),
    )
    .await
    .ok();

    Ok(ComputerUseStatusResponse {
        computer_use_enabled: ai.computer_use_enabled,
        accessibility_granted: false,
        screen_capture_granted: false,
        platform_note: None,
        slipwing,
    })
}

#[tauri::command]
pub async fn slipwing_sync_runtime(
    state: State<'_, AppState>,
    request: Option<SlipwingSyncRequest>,
) -> Result<SlipwingStatusPayload, String> {
    let restart = request.map(|r| r.restart).unwrap_or(false);
    slipwing_runtime::sync_slipwing_runtime(
        &state.config_service,
        state.mcp_service.as_ref(),
        state.acp_client_service.as_ref(),
        restart,
    )
    .await
}

#[tauri::command]
pub async fn slipwing_set_default_mode(
    state: State<'_, AppState>,
    request: SlipwingSetDefaultModeRequest,
) -> Result<SlipwingStatusPayload, String> {
    slipwing_runtime::set_slipwing_default_mode(&state.config_service, &request.mode).await?;
    slipwing_runtime::get_slipwing_status(&state.config_service, state.mcp_service.as_ref()).await
}

#[tauri::command]
pub async fn slipwing_open_data_dir() -> Result<String, String> {
    slipwing_runtime::open_slipwing_data_dir()
}

#[tauri::command]
pub async fn slipwing_set_default_browser(
    state: State<'_, AppState>,
    request: SlipwingSetDefaultBrowserRequest,
) -> Result<SlipwingStatusPayload, String> {
    slipwing_runtime::set_slipwing_default_browser(&state.config_service, &request.browser).await?;
    slipwing_runtime::get_slipwing_status(&state.config_service, state.mcp_service.as_ref()).await
}

#[tauri::command]
pub async fn slipwing_browser_connect(
    state: State<'_, AppState>,
    request: Option<SlipwingBrowserConnectRequest>,
) -> Result<SlipwingStatusPayload, String> {
    let req = request.unwrap_or_default();
    slipwing_runtime::connect_slipwing_browser(
        &state.config_service,
        state.mcp_service.as_ref(),
        req.cdp_url.as_deref(),
        req.browser.as_deref(),
        req.set_as_default,
    )
    .await
}

#[tauri::command]
pub async fn slipwing_browser_disconnect(
    state: State<'_, AppState>,
) -> Result<SlipwingStatusPayload, String> {
    slipwing_runtime::disconnect_slipwing_browser(
        &state.config_service,
        state.mcp_service.as_ref(),
    )
    .await
}
