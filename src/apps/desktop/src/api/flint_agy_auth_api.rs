//! Tauri projection of host-local Antigravity authentication.

use std::sync::Arc;

use openbitfun_acp::client::{
    antigravity_auth::{
        AccountList, AntigravityAuth, AntigravityUsageSnapshot, SignInFlow, SignInRequest, Snapshot,
    },
    AcpClientConfig,
};
use openbitfun_core_types::WorkspaceKind;
use serde::Deserialize;
use tauri::State;

use super::app_state::AppState;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusRequest {
    // Status is always read live; refresh does not trigger any additional work.
    #[serde(rename = "refresh")]
    _refresh: Option<bool>,
    gemini_dir: Option<String>,
}

#[derive(Deserialize)]
pub struct ListRequest {
    #[serde(rename = "refresh")]
    _refresh: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountRequest {
    account_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiKeyRequest {
    api_key: String,
    gemini_dir: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageRequest {
    #[serde(default)]
    force: bool,
    account_id: Option<String>,
}

async fn auth(state: &AppState) -> Result<(&Arc<AntigravityAuth>, AcpClientConfig), String> {
    if state.is_remote_workspace().await
        || state
            .workspace_service
            .get_current_workspace()
            .await
            .is_some_and(|workspace| workspace.workspace_kind == WorkspaceKind::Remote)
    {
        return Err(
            "antigravity.desktop_only: account management requires a local workspace".into(),
        );
    }
    state
        .acp_client_service
        .as_ref()
        .ok_or_else(|| "antigravity.backend_unavailable".to_owned())?
        .antigravity_auth()
        .await
}

#[tauri::command]
pub async fn flint_agy_auth_status(
    state: State<'_, AppState>,
    request: StatusRequest,
) -> Result<Snapshot, String> {
    let (auth, config) = auth(&state).await?;
    auth.snapshot(&config, request.gemini_dir.as_deref())
        .await
        .map_err(str::to_owned)
}

#[tauri::command]
pub async fn flint_agy_auth_list_accounts(
    state: State<'_, AppState>,
    request: ListRequest,
) -> Result<AccountList, String> {
    let ListRequest { _refresh: _ } = request;
    let (auth, config) = auth(&state).await?;
    auth.list(&config).await.map_err(str::to_owned)
}

#[tauri::command]
pub async fn flint_agy_auth_sign_in(
    state: State<'_, AppState>,
    request: SignInRequest,
) -> Result<SignInFlow, String> {
    let (auth, config) = auth(&state).await?;
    let flow = auth.sign_in(&config, request).await.map_err(str::to_owned)?;
    if flow.is_signed_in() {
        auth.invalidate_usage_cache().await;
        if let (Some(service), Ok(active_id)) = (
            state.acp_client_service.as_ref(),
            auth.active_account_id(&config).await,
        ) {
            service.handle_antigravity_account_switched(&active_id).await;
        }
    }
    Ok(flow)
}

#[tauri::command]
pub async fn flint_agy_auth_switch_account(
    state: State<'_, AppState>,
    request: AccountRequest,
) -> Result<AccountList, String> {
    let (auth, config) = auth(&state).await?;
    let list = auth
        .switch(&config, &request.account_id)
        .await
        .map_err(str::to_owned)?;
    auth.invalidate_usage_cache().await;
    if let Some(service) = state.acp_client_service.as_ref() {
        let target_id = list
            .active_account_id()
            .unwrap_or(request.account_id.as_str());
        service.handle_antigravity_account_switched(target_id).await;
    }
    Ok(list)
}

#[tauri::command]
pub async fn flint_agy_auth_remove_account(
    state: State<'_, AppState>,
    request: AccountRequest,
) -> Result<AccountList, String> {
    let (auth, config) = auth(&state).await?;
    let list = auth
        .remove(&config, &request.account_id)
        .await
        .map_err(str::to_owned)?;
    auth.invalidate_usage_cache().await;
    Ok(list)
}

#[tauri::command]
pub async fn flint_agy_auth_set_api_key(
    state: State<'_, AppState>,
    request: ApiKeyRequest,
) -> Result<AccountList, String> {
    let (auth, config) = auth(&state).await?;
    let list = auth
        .set_api_key(&config, &request.api_key, request.gemini_dir.as_deref())
        .await
        .map_err(str::to_owned)?;
    auth.invalidate_usage_cache().await;
    if let (Some(service), Some(active_id)) = (
        state.acp_client_service.as_ref(),
        list.active_account_id(),
    ) {
        service.handle_antigravity_account_switched(active_id).await;
    }
    Ok(list)
}

#[tauri::command]
pub async fn flint_agy_auth_usage(
    state: State<'_, AppState>,
    request: Option<UsageRequest>,
) -> Result<AntigravityUsageSnapshot, String> {
    let request = request.unwrap_or_default();
    let (auth, config) = auth(&state).await?;
    Ok(auth
        .usage(&config, request.account_id.as_deref(), request.force)
        .await)
}
