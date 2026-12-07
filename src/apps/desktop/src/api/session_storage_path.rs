//! Upgrade-only adapter for session commands from pre-ID clients.
//! Normal callers use SessionStorePort::resolve_workspace_storage(workspace_id).
//! Remove with the pre-ID protocol; never use execution paths as storage fallbacks.
use crate::api::app_state::AppState;
use openbitfun_core::service::session::CoreSessionStorePort;
use openbitfun_runtime_ports::{SessionStoragePathRequest, SessionStorePort};

/// ID-first session storage resolution. `workspace_path` and the SSH fields
/// are consulted only when the caller is a pre-ID client that sent no
/// `workspace_id`.
pub async fn desktop_session_storage_root(
    workspace_id: Option<&str>,
    workspace_path: Option<&str>,
    remote_connection_id: Option<&str>,
    remote_ssh_host: Option<&str>,
) -> Result<std::path::PathBuf, String> {
    let workspace_id = workspace_id.map(str::trim).filter(|id| !id.is_empty());
    let workspace_path = workspace_path
        .map(str::trim)
        .filter(|path| !path.is_empty());
    let port = CoreSessionStorePort::default();
    if let Some(id) = workspace_id {
        return port
            .resolve_workspace_storage(id)
            .await
            .map(|resolution| resolution.effective_storage_path)
            .map_err(|error| error.to_string());
    }
    let Some(path) = workspace_path else {
        return Err("workspace_id is required when the session is not loaded".to_string());
    };
    port.resolve_session_storage_path(SessionStoragePathRequest {
        workspace_path: std::path::PathBuf::from(path),
        remote_connection_id: remote_connection_id.map(ToOwned::to_owned),
        remote_ssh_host: remote_ssh_host.map(ToOwned::to_owned),
    })
    .await
    .map(|resolution| resolution.effective_storage_path)
    .map_err(|error| error.to_string())
}

pub async fn desktop_effective_session_storage_path(
    app_state: &AppState,
    workspace_path: &str,
    remote_connection_id: Option<&str>,
    remote_ssh_host: Option<&str>,
) -> Result<std::path::PathBuf, String> {
    let workspace = app_state
        .workspace_service
        .resolve_legacy_workspace_reference(
            None,
            workspace_path,
            remote_connection_id,
            remote_ssh_host,
        )
        .await
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "Workspace ID is unavailable".to_string())?;
    CoreSessionStorePort::default()
        .resolve_workspace_storage(&workspace.id)
        .await
        .map(|resolution| resolution.effective_storage_path)
        .map_err(|error| error.to_string())
}
