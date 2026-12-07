//! Desktop Tauri commands for Flint Memory 2.0 Workbench.

use std::path::PathBuf;

use openbitfun_core::flint_memory2::{
    CloudEmbeddingConfigView, CloudEmbeddingConfigWrite, CloudEmbeddingTestRequest,
    CloudEmbeddingTestResult, MemoryConsolidationDiff, MemoryEngine, MemoryEntry, MemoryEntryPatch,
    MemoryListOptions, MemoryRememberRequest, MemoryRollbackResult, MemoryScope,
    MemorySearchRequest, MemorySearchResponse, MemoryWorkbenchSnapshot,
};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::api::AppState;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryEmptyRequest {}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryUpdateEntryRequest {
    pub id: String,
    pub patch: MemoryEntryPatch,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryForgetEntryRequest {
    pub id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryConsolidateRequest {
    pub scope: MemoryScope,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryConsolidateResponse {
    pub changed: bool,
    pub summary: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryRollbackRequest {
    pub commit_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemorySetEmbeddingConfigRequest {
    pub config: CloudEmbeddingConfigWrite,
}

async fn open_local_memory_engine(state: &AppState) -> Result<MemoryEngine, String> {
    if state.is_remote_workspace().await {
        return Err("Flint Memory 2.0 workbench is unsupported for remote workspaces".to_string());
    }
    let local_workspace = state
        .workspace_service
        .get_current_workspace()
        .await
        .filter(|ws| {
            ws.workspace_kind != openbitfun_core::service::workspace::WorkspaceKind::Remote
        });
    let (workspace_root, is_assistant, assistant_id): (Option<PathBuf>, bool, Option<String>) =
        match local_workspace {
            Some(ws) => (
                Some(ws.root_path),
                ws.workspace_kind == openbitfun_core::service::workspace::WorkspaceKind::Assistant,
                ws.assistant_id,
            ),
            None => (None, false, None),
        };
    tokio::task::spawn_blocking(move || {
        let roots = MemoryEngine::roots_for_workspace(
            workspace_root.as_deref(),
            is_assistant,
            assistant_id.as_deref(),
            None,
        )?;
        MemoryEngine::open_cached(roots)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn memory_workbench_list(
    state: State<'_, AppState>,
    request: MemoryListOptions,
) -> Result<MemoryWorkbenchSnapshot, String> {
    let engine = open_local_memory_engine(state.inner()).await?;
    engine
        .list(request)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn memory_workbench_search(
    state: State<'_, AppState>,
    request: MemorySearchRequest,
) -> Result<MemorySearchResponse, String> {
    let engine = open_local_memory_engine(state.inner()).await?;
    engine
        .search(request)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn memory_workbench_remember(
    state: State<'_, AppState>,
    request: MemoryRememberRequest,
) -> Result<MemoryEntry, String> {
    let engine = open_local_memory_engine(state.inner()).await?;
    engine
        .remember(request)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn memory_workbench_update_entry(
    state: State<'_, AppState>,
    request: MemoryUpdateEntryRequest,
) -> Result<MemoryEntry, String> {
    let engine = open_local_memory_engine(state.inner()).await?;
    engine
        .update_entry(&request.id, request.patch)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn memory_workbench_forget_entry(
    state: State<'_, AppState>,
    request: MemoryForgetEntryRequest,
) -> Result<bool, String> {
    let engine = open_local_memory_engine(state.inner()).await?;
    engine
        .forget(&request.id)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn memory_workbench_consolidate(
    state: State<'_, AppState>,
    request: MemoryConsolidateRequest,
) -> Result<MemoryConsolidateResponse, String> {
    let engine = open_local_memory_engine(state.inner()).await?;
    let plan = engine
        .consolidate(request.scope)
        .await
        .map_err(|error| error.to_string())?;
    Ok(MemoryConsolidateResponse {
        changed: plan.changed(),
        summary: plan.summary(),
    })
}

#[tauri::command]
pub async fn memory_workbench_consolidation_diff(
    state: State<'_, AppState>,
    _request: MemoryEmptyRequest,
) -> Result<Option<MemoryConsolidationDiff>, String> {
    let engine = open_local_memory_engine(state.inner()).await?;
    engine
        .consolidation_diff(None)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn memory_workbench_rollback_consolidation(
    state: State<'_, AppState>,
    request: MemoryRollbackRequest,
) -> Result<MemoryRollbackResult, String> {
    let engine = open_local_memory_engine(state.inner()).await?;
    engine
        .rollback_consolidation(&request.commit_id)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn memory_cloud_embedding_get_config(
    state: State<'_, AppState>,
    _request: MemoryEmptyRequest,
) -> Result<CloudEmbeddingConfigView, String> {
    let engine = open_local_memory_engine(state.inner()).await?;
    engine
        .cloud_embedding_config()
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn memory_cloud_embedding_set_config(
    state: State<'_, AppState>,
    request: MemorySetEmbeddingConfigRequest,
) -> Result<CloudEmbeddingConfigView, String> {
    let engine = open_local_memory_engine(state.inner()).await?;
    engine
        .set_cloud_embedding_config(request.config)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn memory_cloud_embedding_test(
    state: State<'_, AppState>,
    request: CloudEmbeddingTestRequest,
) -> Result<CloudEmbeddingTestResult, String> {
    let engine = open_local_memory_engine(state.inner()).await?;
    engine
        .test_cloud_embedding(request)
        .await
        .map_err(|error| error.to_string())
}
