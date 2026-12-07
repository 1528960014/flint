//! Desktop Tauri commands for Multi-ACP Channel Sync.

use std::collections::HashSet;
use std::sync::Arc;

use openbitfun_core::flint_channel_sync::{
    ApplyRequest, ApplyResponse, ChannelSyncService, ConnectionTestResult, FetchModelsRequest,
    FetchModelsResponse, FlintModelConfigPatch, ListTargetsRequest, ListTargetsResponse,
    PreviewRequest, PreviewResponse,
};
use openbitfun_core::service::config::types::{AIModelConfig, ModelCapability, ModelCategory};
use tauri::State;

use crate::api::AppState;

fn into_ai_model_config(patch: FlintModelConfigPatch, api_key: String) -> AIModelConfig {
    let category = serde_json::from_value(serde_json::Value::String(patch.category))
        .unwrap_or(ModelCategory::GeneralChat);
    let capabilities: Vec<ModelCapability> = patch
        .capabilities
        .into_iter()
        .filter_map(|cap| serde_json::from_value(serde_json::Value::String(cap)).ok())
        .collect();
    AIModelConfig {
        id: patch.id,
        name: patch.name,
        provider: patch.provider,
        model_name: patch.model_name,
        base_url: patch.base_url,
        api_key,
        context_window: patch.context_window,
        enabled: patch.enabled,
        category,
        capabilities: if capabilities.is_empty() {
            vec![ModelCapability::TextChat]
        } else {
            capabilities
        },
        metadata: patch.metadata,
        ..AIModelConfig::default()
    }
}

#[tauri::command]
pub async fn flint_channel_sync_list_targets(
    service: State<'_, Arc<ChannelSyncService>>,
    request: ListTargetsRequest,
) -> Result<ListTargetsResponse, String> {
    Ok(ListTargetsResponse {
        targets: service.list_targets(request.channel.as_ref()),
    })
}

#[tauri::command]
pub async fn flint_channel_sync_fetch_models(
    service: State<'_, Arc<ChannelSyncService>>,
    request: FetchModelsRequest,
) -> Result<FetchModelsResponse, String> {
    let models = service
        .fetch_models(request)
        .await
        .map_err(|error| error.to_string())?;
    Ok(FetchModelsResponse { models })
}

#[tauri::command]
pub async fn flint_channel_sync_test_connection(
    service: State<'_, Arc<ChannelSyncService>>,
    request: openbitfun_core::flint_channel_sync::TestConnectionRequest,
) -> Result<ConnectionTestResult, String> {
    Ok(service.test_connection(request).await)
}

#[tauri::command]
pub async fn flint_channel_sync_preview(
    service: State<'_, Arc<ChannelSyncService>>,
    request: PreviewRequest,
) -> Result<PreviewResponse, String> {
    service
        .preview(request)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn flint_channel_sync_apply(
    state: State<'_, AppState>,
    service: State<'_, Arc<ChannelSyncService>>,
    request: ApplyRequest,
) -> Result<ApplyResponse, String> {
    let secret = request.channel.api_key.expose().to_string();
    let mut response = service
        .apply(request)
        .await
        .map_err(|error| error.to_string())?;

    if let Some(patch) = response.flint_patch.take() {
        let existing_models = state
            .config_service
            .get_ai_models()
            .await
            .map_err(|error| error.to_string())?;
        let registered: HashSet<String> = existing_models
            .into_iter()
            .filter(|model| {
                model
                    .metadata
                    .as_ref()
                    .and_then(|meta| meta.get("flint_provider_id"))
                    .and_then(|value| value.as_str())
                    == Some(patch.provider_id.as_str())
            })
            .map(|model| model.id)
            .collect();

        for model_patch in patch.models {
            let model = into_ai_model_config(model_patch, secret.clone());
            let model_id = model.id.clone();
            if registered.contains(&model_id) {
                state
                    .config_service
                    .update_ai_model(&model_id, model)
                    .await
                    .map_err(|error| error.to_string())?;
            } else {
                state
                    .config_service
                    .add_ai_model(model)
                    .await
                    .map_err(|error| error.to_string())?;
            }
        }
    }

    Ok(response)
}
