//! Tauri commands for managing Flint's on-demand fingerprint Chromium kernel
//! (`adryfish/fingerprint-chromium`) and isolated Agent browser profiles.

use crate::api::app_state::AppState;
use crate::fingerprint_browser_runtime::{self, PreviewTargetInfo};
use crate::slipwing_runtime;
use openbitfun_core::service::fingerprint_browser::{
    BrowserEngineKind, FingerprintBrowserStatus, FingerprintProfile, FingerprintProfileUpsert,
    LaunchMode, RunningBrowserInstance,
};
use serde::Deserialize;
use tauri::{AppHandle, State};

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FingerprintBrowserInstallRequest {
    #[serde(default)]
    pub mirror_prefix: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FingerprintBrowserImportLocalRequest {
    pub path: String,
    #[serde(default)]
    pub engine: Option<BrowserEngineKind>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FingerprintBrowserUninstallRequest {
    #[serde(default)]
    pub clear_custom_path: bool,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FingerprintBrowserUpdateSettingsRequest {
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub use_with_slipwing: Option<bool>,
    #[serde(default)]
    pub download_mirror_prefix: Option<Option<String>>,
    #[serde(default)]
    pub engine: Option<BrowserEngineKind>,
    #[serde(default)]
    pub idle_timeout_secs: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FingerprintBrowserDeleteProfileRequest {
    pub profile_id: String,
    #[serde(default = "default_true")]
    pub remove_data_dir: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FingerprintBrowserSetDefaultProfileRequest {
    pub profile_id: String,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FingerprintBrowserLaunchProfileRequest {
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub mode: LaunchMode,
    #[serde(default)]
    pub headed: bool,
    #[serde(default)]
    pub url: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FingerprintBrowserStopProfileRequest {
    pub profile_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FingerprintBrowserOpenPreviewTargetRequest {
    #[serde(default)]
    pub profile_id: Option<String>,
    pub url: String,
    #[serde(default)]
    pub target_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FingerprintBrowserClosePreviewTargetRequest {
    pub profile_id: String,
    pub target_id: String,
}

fn default_true() -> bool {
    true
}

async fn resync_slipwing_best_effort(state: &AppState) {
    if let Err(err) = slipwing_runtime::sync_slipwing_runtime(
        &state.config_service,
        state.mcp_service.as_ref(),
        state.acp_client_service.as_ref(),
        true,
    )
    .await
    {
        log::warn!(
            "Failed to resync Slipwing runtime after fingerprint browser change: {}",
            err
        );
    }
}

#[tauri::command]
pub async fn fingerprint_browser_get_status(
    state: State<'_, AppState>,
) -> Result<FingerprintBrowserStatus, String> {
    fingerprint_browser_runtime::get_status(&state.config_service).await
}

#[tauri::command]
pub async fn fingerprint_browser_install(
    app: AppHandle,
    state: State<'_, AppState>,
    request: Option<FingerprintBrowserInstallRequest>,
) -> Result<FingerprintBrowserStatus, String> {
    let mirror = request.and_then(|r| r.mirror_prefix);
    fingerprint_browser_runtime::install_latest_kernel(&state.config_service, Some(app), mirror)
        .await?;
    resync_slipwing_best_effort(&state).await;
    fingerprint_browser_runtime::get_status(&state.config_service).await
}

#[tauri::command]
pub async fn fingerprint_browser_import_local(
    state: State<'_, AppState>,
    request: FingerprintBrowserImportLocalRequest,
) -> Result<FingerprintBrowserStatus, String> {
    fingerprint_browser_runtime::import_local_executable(
        &state.config_service,
        &request.path,
        request.engine,
    )
    .await?;
    resync_slipwing_best_effort(&state).await;
    fingerprint_browser_runtime::get_status(&state.config_service).await
}

#[tauri::command]
pub async fn fingerprint_browser_uninstall(
    state: State<'_, AppState>,
    request: Option<FingerprintBrowserUninstallRequest>,
) -> Result<FingerprintBrowserStatus, String> {
    let clear_custom = request.map(|r| r.clear_custom_path).unwrap_or(false);
    fingerprint_browser_runtime::uninstall_kernel(&state.config_service, clear_custom).await?;
    resync_slipwing_best_effort(&state).await;
    fingerprint_browser_runtime::get_status(&state.config_service).await
}

#[tauri::command]
pub async fn fingerprint_browser_update_settings(
    state: State<'_, AppState>,
    request: FingerprintBrowserUpdateSettingsRequest,
) -> Result<FingerprintBrowserStatus, String> {
    fingerprint_browser_runtime::update_settings(
        &state.config_service,
        request.enabled,
        request.use_with_slipwing,
        request.download_mirror_prefix,
        request.engine,
        request.idle_timeout_secs,
    )
    .await?;
    resync_slipwing_best_effort(&state).await;
    fingerprint_browser_runtime::get_status(&state.config_service).await
}

#[tauri::command]
pub async fn fingerprint_browser_upsert_profile(
    state: State<'_, AppState>,
    request: FingerprintProfileUpsert,
) -> Result<FingerprintProfile, String> {
    let saved = fingerprint_browser_runtime::upsert_profile(request).await?;
    let status = fingerprint_browser_runtime::get_status(&state.config_service).await?;
    if status.default_profile_id == saved.id && status.slipwing_injected {
        resync_slipwing_best_effort(&state).await;
    }
    Ok(saved)
}

#[tauri::command]
pub async fn fingerprint_browser_delete_profile(
    state: State<'_, AppState>,
    request: FingerprintBrowserDeleteProfileRequest,
) -> Result<FingerprintBrowserStatus, String> {
    fingerprint_browser_runtime::delete_profile(
        &state.config_service,
        &request.profile_id,
        request.remove_data_dir,
    )
    .await?;
    resync_slipwing_best_effort(&state).await;
    fingerprint_browser_runtime::get_status(&state.config_service).await
}

#[tauri::command]
pub async fn fingerprint_browser_set_default_profile(
    state: State<'_, AppState>,
    request: FingerprintBrowserSetDefaultProfileRequest,
) -> Result<FingerprintBrowserStatus, String> {
    fingerprint_browser_runtime::set_default_profile(&state.config_service, &request.profile_id)
        .await?;
    resync_slipwing_best_effort(&state).await;
    fingerprint_browser_runtime::get_status(&state.config_service).await
}

#[tauri::command]
pub async fn fingerprint_browser_launch_profile(
    state: State<'_, AppState>,
    request: Option<FingerprintBrowserLaunchProfileRequest>,
) -> Result<RunningBrowserInstance, String> {
    let req = request.unwrap_or_default();
    fingerprint_browser_runtime::launch_profile(
        &state.config_service,
        req.profile_id.as_deref(),
        req.mode,
        req.headed,
        req.url.as_deref(),
    )
    .await
}

#[tauri::command]
pub async fn fingerprint_browser_stop_profile(
    request: FingerprintBrowserStopProfileRequest,
) -> Result<bool, String> {
    fingerprint_browser_runtime::global_fingerprint_browser_runtime()
        .stop_profile(&request.profile_id)
}

#[tauri::command]
pub async fn fingerprint_browser_open_runtime_dir() -> Result<String, String> {
    fingerprint_browser_runtime::open_runtime_dir()
}

#[tauri::command]
pub async fn fingerprint_browser_open_preview_target(
    state: State<'_, AppState>,
    request: FingerprintBrowserOpenPreviewTargetRequest,
) -> Result<PreviewTargetInfo, String> {
    fingerprint_browser_runtime::open_preview_target(
        &state.config_service,
        request.profile_id.as_deref(),
        &request.url,
        request.target_id.as_deref(),
    )
    .await
}

#[tauri::command]
pub async fn fingerprint_browser_close_preview_target(
    request: FingerprintBrowserClosePreviewTargetRequest,
) -> Result<bool, String> {
    fingerprint_browser_runtime::close_preview_target(&request.profile_id, &request.target_id).await
}
