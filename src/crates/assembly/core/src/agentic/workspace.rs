use crate::agentic::core::SessionConfig;
pub use crate::service::workspace_binding::{
    reject_session_storage_root, WorkspaceBackend, WorkspaceBinding,
};
pub use openbitfun_runtime_ports::{
    WorkspaceCommandOptions, WorkspaceCommandResult, WorkspaceDirEntry, WorkspaceFileSystem,
    WorkspaceServices, WorkspaceShell,
};
pub use openbitfun_services_core::workspace::{
    local_workspace_services, LocalWorkspaceFs, LocalWorkspaceShell,
};
#[cfg(feature = "remote-workspace")]
pub use openbitfun_services_integrations::remote_ssh::{
    remote_workspace_services, RemoteWorkspaceFs, RemoteWorkspaceShell,
};
use std::path::Path;

/// Workspace routing identity. Filesystem projections must never enter this key.
#[cfg(any(test, feature = "external-sources", feature = "mcp-runtime"))]
pub(crate) fn workspace_route_key(workspace_id: Option<&str>) -> String {
    workspace_id
        .map(|id| format!("workspace:{id}"))
        .unwrap_or_else(|| "<global>".to_string())
}

#[cfg(test)]
mod tests {
    use super::{WorkspaceBackend, WorkspaceBinding};
    use crate::service::workspace_runtime::WorkspaceRuntimeService;
    use openbitfun_core_types::{
        SessionExecutionTarget, SessionExecutionTargetKind, WorktreeLifecycle,
    };
    use openbitfun_services_core::workspace_identity::workspace_session_identity;
    use std::path::PathBuf;

    #[test]
    fn remote_workspace_binding_uses_session_identity_storage_dir() {
        let session_identity = workspace_session_identity(
            "/home/devuser/projects/test",
            Some("conn-1"),
            Some("127.0.0.1"),
        )
        .expect("remote identity should resolve");
        let binding = WorkspaceBinding::new_remote(
            Some("workspace-1".to_string()),
            PathBuf::from("/home/devuser/projects/test"),
            "conn-1".to_string(),
            "Localhost".to_string(),
            session_identity,
        );

        assert!(matches!(binding.backend, WorkspaceBackend::Remote { .. }));
        assert_eq!(
            binding.session_storage_dir(),
            WorkspaceRuntimeService::new(crate::infrastructure::get_path_manager_arc())
                .context_for_remote_workspace("127.0.0.1", "/home/devuser/projects/test")
                .sessions_dir
        );
    }

    #[test]
    fn worktree_binding_executes_in_worktree_but_persists_in_project() {
        let project_root = PathBuf::from("/tmp/openbitfun-project");
        let worktree_root = PathBuf::from("/tmp/openbitfun-worktrees/wt-1");
        let execution_target = SessionExecutionTarget {
            kind: SessionExecutionTargetKind::ManagedWorktree,
            worktree_id: Some("wt-1".to_string()),
            root_path: worktree_root.to_string_lossy().to_string(),
            base_ref: Some("HEAD".to_string()),
            base_commit: Some("0123456789abcdef".to_string()),
            branch: None,
            lifecycle: Some(WorktreeLifecycle::Managed),
        };
        let binding = WorkspaceBinding::new(None, worktree_root.clone())
            .with_project_root_path(project_root.clone())
            .with_execution_target(Some(execution_target.clone()));
        let runtime = WorkspaceRuntimeService::new(crate::infrastructure::get_path_manager_arc());

        assert_eq!(binding.root_path(), worktree_root);
        assert_eq!(binding.project_root_path(), project_root);
        assert_eq!(binding.execution_target, Some(execution_target));
        assert_eq!(
            binding.session_storage_dir(),
            runtime
                .context_for_local_workspace(&project_root)
                .sessions_dir
        );
    }
}

// Workspace-level I/O contracts are owned by openbitfun-runtime-ports and the
// concrete providers are re-exported from their service owner crates above.

/// Resolve old and new session configs against the owning host's workspace
/// registry before routing, ownership checks, extension discovery or persistence.
pub(crate) async fn normalize_session_workspace(
    config: &mut SessionConfig,
) -> crate::OpenBitFunResult<()> {
    use crate::service::workspace::{get_global_workspace_service, WorkspaceKind};
    if config.workspace_id.is_none()
        && config.workspace_path.is_none()
        && config.project_workspace_path.is_none()
    {
        return Ok(());
    }
    let service = get_global_workspace_service()
        .ok_or_else(|| crate::OpenBitFunError::service("Workspace service is unavailable"))?;
    if config.workspace_id.is_none() || config.project_workspace_id.is_none() {
        crate::service::workspace::legacy_compat::upgrade_session_workspace_reference(
            config, &service,
        )
        .await?;
    }
    let record = service
        .require_workspace(config.workspace_id.as_deref().expect("workspace resolved"))
        .await?;
    let project_id = record
        .project_workspace_id()
        .map_err(crate::OpenBitFunError::service)?;
    if config
        .project_workspace_id
        .as_deref()
        .is_some_and(|id| id != project_id)
    {
        return Err(crate::OpenBitFunError::service(
            "Session project workspace ID differs from its workspace object",
        ));
    }
    let project = service.require_workspace(project_id).await?;
    if (record.workspace_kind == WorkspaceKind::Remote
        || project.workspace_kind == WorkspaceKind::Remote)
        && record.id != project.id
    {
        return Err(crate::OpenBitFunError::service(
            "Remote workspace cannot be bound to a different project workspace",
        ));
    }
    apply_workspace_record(config, &record)?;
    config.project_workspace_path = Some(project.root_path.to_string_lossy().into_owned());
    if !config.is_remote_workspace() {
        let manager = crate::infrastructure::get_path_manager_arc();
        for path in [
            config.workspace_path.as_deref(),
            config.project_workspace_path.as_deref(),
        ]
        .into_iter()
        .flatten()
        {
            reject_session_storage_root(
                Path::new(path),
                &manager.projects_root(),
                &manager.remote_ssh_mirror_root_dir(),
            )?;
        }
    }
    Ok(())
}

pub(crate) fn apply_workspace_record(
    config: &mut SessionConfig,
    record: &crate::service::workspace::WorkspaceInfo,
) -> crate::OpenBitFunResult<()> {
    use crate::service::workspace::WorkspaceKind;
    let (connection_id, host) = if record.workspace_kind == WorkspaceKind::Remote {
        let id = record
            .remote_ssh_connection_id()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .ok_or_else(|| {
                crate::OpenBitFunError::service(
                    "Remote workspace record is missing its saved SSH connection ID",
                )
            })?;
        let host = record
            .metadata
            .get("sshHost")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|host| !host.is_empty())
            .ok_or_else(|| {
                crate::OpenBitFunError::service("Remote workspace record is missing its SSH host")
            })?;
        (Some(id.to_owned()), Some(host.to_owned()))
    } else {
        (None, None)
    };
    let root = record.root_path.to_string_lossy().into_owned();
    config.project_workspace_id = Some(
        record
            .project_workspace_id()
            .map_err(crate::OpenBitFunError::service)?
            .to_owned(),
    );
    config.project_workspace_path =
        if config.project_workspace_id.as_deref() == Some(record.id.as_str()) {
            Some(root.clone())
        } else {
            None
        };
    config.workspace_path = Some(root.clone());
    if let Some(target) = config.execution_target.as_mut() {
        target.root_path = root;
    }
    config.workspace_kind = Some(record.workspace_kind.clone());
    config.workspace_id = Some(record.id.clone());
    config.remote_connection_id = connection_id;
    config.remote_ssh_host = host;
    Ok(())
}
