//! Desktop Tauri API commands for user-imported scene-graph character packs.

use openbitfun_services_core::character_packs::{self, CharacterPack};
use serde::Deserialize;
use std::path::PathBuf;
use tauri::State;

use super::AppState;

fn managed_character_packs_root(state: &AppState) -> PathBuf {
    state
        .workspace_service
        .path_manager()
        .user_data_dir()
        .join("character-packs")
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportCharacterPackRequest {
    pub path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteCharacterPackRequest {
    pub package_path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadCharacterPackAssetRequest {
    pub package_path: String,
    pub relative_path: String,
}

#[tauri::command]
pub async fn list_character_packs(state: State<'_, AppState>) -> Result<Vec<CharacterPack>, String> {
    let root = managed_character_packs_root(&state);
    tokio::task::spawn_blocking(move || character_packs::list(&root))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn import_character_pack(
    state: State<'_, AppState>,
    request: ImportCharacterPackRequest,
) -> Result<CharacterPack, String> {
    let root = managed_character_packs_root(&state);
    let source = PathBuf::from(request.path);
    tokio::task::spawn_blocking(move || character_packs::import(&root, &source))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn delete_character_pack(
    state: State<'_, AppState>,
    request: DeleteCharacterPackRequest,
) -> Result<(), String> {
    let root = managed_character_packs_root(&state);
    let pkg = PathBuf::from(request.package_path);
    tokio::task::spawn_blocking(move || character_packs::delete(&root, &pkg))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn load_character_pack_asset(
    state: State<'_, AppState>,
    request: LoadCharacterPackAssetRequest,
) -> Result<tauri::ipc::Response, String> {
    let root = managed_character_packs_root(&state);
    let pkg = PathBuf::from(request.package_path);
    let rel = request.relative_path;
    let bytes =
        tokio::task::spawn_blocking(move || character_packs::read_asset(&root, &pkg, &rel))
            .await
            .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}
