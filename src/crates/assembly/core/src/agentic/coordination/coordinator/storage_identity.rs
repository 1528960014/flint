//! Resolve loaded sessions against their authoritative storage locations.

use crate::agentic::core::SessionConfig;
use crate::agentic::session::session_store_port::CoreSessionStorePort;
use log::warn;
use openbitfun_runtime_ports::{SessionStoragePathResolution, SessionStorePort};
use std::path::{Path, PathBuf};

fn comparable_workspace_path(path: &str) -> String {
    let path = path.trim();
    let mut normalized = dunce::canonicalize(Path::new(path))
        .unwrap_or_else(|_| PathBuf::from(path))
        .to_string_lossy()
        .replace('\\', "/");
    while normalized.len() > 1 && normalized.ends_with('/') {
        normalized.pop();
    }
    #[cfg(windows)]
    {
        normalized.make_ascii_lowercase();
    }
    normalized
}

/// Turn submission APIs historically carried a single `workspacePath`, even
/// though a worktree session has two roots. Accept the persisted execution
/// root as a legacy alias, but normalize it to the owning project root before
/// any session-storage lookup. An unrelated requested workspace is preserved
/// so the existing cross-workspace identity check still rejects it.
pub(in crate::agentic::coordination) fn session_storage_workspace_locator(
    requested_workspace_path: Option<&str>,
    execution_workspace_path: Option<&str>,
    project_workspace_path: Option<&str>,
) -> Option<String> {
    let requested_workspace_path = requested_workspace_path
        .map(str::trim)
        .filter(|path| !path.is_empty());
    let execution_workspace_path = execution_workspace_path
        .map(str::trim)
        .filter(|path| !path.is_empty());
    let project_workspace_path = project_workspace_path
        .map(str::trim)
        .filter(|path| !path.is_empty());

    match requested_workspace_path {
        Some(requested)
            if execution_workspace_path.is_some_and(|execution| {
                comparable_workspace_path(requested) == comparable_workspace_path(execution)
            }) =>
        {
            Some(project_workspace_path.unwrap_or(requested).to_string())
        }
        Some(requested) => Some(requested.to_string()),
        // An omitted locator means "use the already loaded session binding".
        // Its indexed storage path stays authoritative even if ambient host
        // storage settings have changed since the session was loaded.
        None => None,
    }
}

/// The workspace ID of a loaded session when `requested_workspace_path` only
/// re-states that session's own execution or project root and the request does
/// not select a different SSH connection. Returns `None` when the request must
/// still go through legacy path resolution.
pub(super) fn loaded_session_workspace_id_for_locator<'a>(
    config: &'a SessionConfig,
    requested_workspace_path: &str,
    requested_connection_id: Option<&str>,
    requested_ssh_host: Option<&str>,
) -> Option<&'a str> {
    let workspace_id = config
        .workspace_id
        .as_deref()
        .or(config.project_workspace_id.as_deref())
        .map(str::trim)
        .filter(|id| !id.is_empty())?;
    let requested_connection_id = requested_connection_id
        .map(str::trim)
        .filter(|id| !id.is_empty());
    let session_connection_id = config
        .remote_connection_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty());
    if requested_connection_id.is_some() && requested_connection_id != session_connection_id {
        return None;
    }
    // A non-loopback host selector names a specific SSH owner; only adopt the
    // session's ID when it is that same owner. "localhost" without a connection
    // is the historical local-session marker and carries no remote selection.
    let requested_ssh_host = requested_ssh_host
        .map(str::trim)
        .filter(|host| !host.is_empty() && *host != "localhost");
    if requested_ssh_host.is_some()
        && requested_connection_id.is_none()
        && requested_ssh_host
            != config
                .remote_ssh_host
                .as_deref()
                .map(str::trim)
                .filter(|host| !host.is_empty())
    {
        return None;
    }
    let requested = requested_workspace_path.trim();
    if requested.is_empty() {
        return None;
    }
    // Remote roots are POSIX paths on the SSH host: never canonicalize or
    // case-fold them with controller (for example Windows) path semantics.
    let is_remote = config.is_remote_workspace();
    let comparable = |path: &str| {
        if is_remote {
            openbitfun_services_core::workspace_identity::normalize_remote_workspace_path(path)
        } else {
            comparable_workspace_path(path)
        }
    };
    let requested = comparable(requested);
    let names_session_root = [
        config.workspace_path.as_deref(),
        config.project_workspace_path.as_deref(),
    ]
    .into_iter()
    .flatten()
    .map(str::trim)
    .filter(|path| !path.is_empty())
    .any(|path| comparable(path) == requested);
    names_session_root.then_some(workspace_id)
}

/// ID-first storage resolution for a request that targets a loaded session.
///
/// Returns `None` when the request locator does not merely re-state the
/// session's own root (see [`loaded_session_workspace_id_for_locator`]); the
/// caller must then keep its legacy path resolution and binding checks.
///
/// When a local worktree session's own workspace record is gone, storage is
/// retried through the session's `project_workspace_id`. This is safe because
/// local worktree history is always stored under the project workspace, and
/// the retry is by ID only: it never falls back to a path, never applies to
/// remote sessions (whose workspace and project IDs are the same record), and
/// only accepts a local storage owner.
pub(in crate::agentic::coordination) async fn resolve_loaded_session_storage_by_id(
    port: &CoreSessionStorePort,
    config: &SessionConfig,
    requested_workspace_path: &str,
    requested_connection_id: Option<&str>,
    requested_ssh_host: Option<&str>,
) -> Option<openbitfun_runtime_ports::PortResult<SessionStoragePathResolution>> {
    let workspace_id = loaded_session_workspace_id_for_locator(
        config,
        requested_workspace_path,
        requested_connection_id,
        requested_ssh_host,
    )?;
    let resolved = match port.resolve_workspace_storage(workspace_id).await {
        Ok(resolution) => Ok(resolution),
        Err(error) => {
            let project_id = config
                .project_workspace_id
                .as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty() && *id != workspace_id);
            match project_id {
                Some(project_id) if !config.is_remote_workspace() => {
                    match port.resolve_workspace_storage(project_id).await {
                        Ok(resolution)
                            if resolution.storage_kind
                                == openbitfun_runtime_ports::SessionStorageKind::Local =>
                        {
                            warn!(
                                "Session workspace record is unavailable; using its project workspace storage: workspace_id={}, project_workspace_id={}",
                                workspace_id, project_id
                            );
                            Ok(resolution)
                        }
                        _ => Err(error),
                    }
                }
                _ => Err(error),
            }
        }
    };
    Some(resolved.map(|mut resolution| {
        resolution.requested_workspace_path = PathBuf::from(requested_workspace_path);
        resolution
    }))
}
