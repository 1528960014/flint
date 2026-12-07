//! Canonical workspace execution/storage binding lifted out of `agentic::workspace` (Phase 5B-4b)
//! so desktop services (`latex_api`, `snapshot_service`, etc.) do not depend on `agent-runtime`.

use std::path::{Path, PathBuf};

use openbitfun_core_types::SessionExecutionTarget;
use openbitfun_services_core::workspace_identity::{
    WorkspaceSessionIdentity, LOCAL_WORKSPACE_SSH_HOST,
};

use crate::service::workspace::{get_global_workspace_service, WorkspaceKind};
use crate::service::workspace_runtime::WorkspaceRuntimeService;

/// Describes whether the workspace is local or remote via SSH.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum WorkspaceBackend {
    Local,
    Remote {
        connection_id: String,
        connection_name: String,
    },
}

/// Session-bound workspace information used during execution and storage resolution.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct WorkspaceBinding {
    pub project_workspace_id: Option<String>,
    pub workspace_id: Option<String>,
    /// For local workspaces this is a local path; for remote workspaces it is
    /// the path on the remote server (e.g. `/root/project`).
    pub root_path: PathBuf,
    /// Main project root used for persistence and product-level orchestration.
    pub project_root_path: PathBuf,
    /// Resolved execution target persisted with the session.
    pub execution_target: Option<SessionExecutionTarget>,
    pub backend: WorkspaceBackend,
    /// Resolved persistence projection.
    pub session_identity: WorkspaceSessionIdentity,
}

impl WorkspaceBinding {
    /// Construct a binding directly from the owning host's authoritative `WorkspaceService` record
    /// without going through legacy `SessionConfig`.
    pub async fn resolve(workspace_id: &str) -> crate::OpenBitFunResult<Self> {
        let service = get_global_workspace_service()
            .ok_or_else(|| crate::OpenBitFunError::service("Workspace service is unavailable"))?;
        let record = service.require_workspace(workspace_id).await?;
        let project_id = record
            .project_workspace_id()
            .map_err(crate::OpenBitFunError::service)?
            .to_owned();
        let project = service.require_workspace(&project_id).await?;

        if (record.workspace_kind == WorkspaceKind::Remote
            || project.workspace_kind == WorkspaceKind::Remote)
            && record.id != project.id
        {
            return Err(crate::OpenBitFunError::service(
                "Remote workspace cannot be bound to a different project workspace",
            ));
        }

        if record.workspace_kind == WorkspaceKind::Remote {
            let connection_id = record
                .remote_ssh_connection_id()
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .ok_or_else(|| {
                    crate::OpenBitFunError::service(
                        "Remote workspace record is missing its saved SSH connection ID",
                    )
                })?
                .to_owned();
            let host = record
                .metadata
                .get("sshHost")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|h| !h.is_empty())
                .ok_or_else(|| {
                    crate::OpenBitFunError::service(
                        "Remote workspace record is missing its SSH host",
                    )
                })?
                .to_owned();
            let identity = WorkspaceSessionIdentity {
                workspace_kind: record.workspace_kind,
                hostname: host.clone(),
                logical_workspace_path: record.root_path.to_string_lossy().into_owned(),
                remote_connection_id: Some(connection_id.clone()),
            };
            Ok(Self::new_remote(
                Some(record.id),
                record.root_path,
                connection_id,
                host,
                identity,
            ))
        } else {
            let manager = crate::infrastructure::get_path_manager_arc();
            for path in [&record.root_path, &project.root_path] {
                reject_session_storage_root(
                    path,
                    &manager.projects_root(),
                    &manager.remote_ssh_mirror_root_dir(),
                )?;
            }
            let mut binding = Self::new(Some(record.id), record.root_path)
                .with_project_root_path(project.root_path);
            binding.project_workspace_id = Some(project_id);
            binding.session_identity.workspace_kind = record.workspace_kind;
            Ok(binding)
        }
    }

    pub fn new(workspace_id: Option<String>, root_path: PathBuf) -> Self {
        let logical_workspace_path = root_path.to_string_lossy().to_string();
        let session_identity = WorkspaceSessionIdentity {
            workspace_kind: openbitfun_core_types::WorkspaceKind::Normal,
            hostname: LOCAL_WORKSPACE_SSH_HOST.to_string(),
            logical_workspace_path,
            remote_connection_id: None,
        };
        Self {
            project_workspace_id: workspace_id.clone(),
            workspace_id,
            project_root_path: root_path.clone(),
            execution_target: None,
            root_path,
            backend: WorkspaceBackend::Local,
            session_identity,
        }
    }

    pub fn new_remote(
        workspace_id: Option<String>,
        root_path: PathBuf,
        connection_id: String,
        connection_name: String,
        session_identity: WorkspaceSessionIdentity,
    ) -> Self {
        Self {
            project_workspace_id: workspace_id.clone(),
            workspace_id,
            project_root_path: root_path.clone(),
            execution_target: None,
            root_path,
            backend: WorkspaceBackend::Remote {
                connection_id,
                connection_name,
            },
            session_identity,
        }
    }

    pub fn root_path(&self) -> &Path {
        &self.root_path
    }

    pub fn root_path_string(&self) -> String {
        self.root_path.to_string_lossy().to_string()
    }

    pub fn project_root_path(&self) -> &Path {
        &self.project_root_path
    }

    pub fn project_root_path_string(&self) -> String {
        self.project_root_path.to_string_lossy().to_string()
    }

    pub fn with_project_root_path(mut self, project_root_path: PathBuf) -> Self {
        if !self.is_remote() {
            self.project_root_path = project_root_path;
        }
        self
    }

    pub fn with_execution_target(
        mut self,
        execution_target: Option<SessionExecutionTarget>,
    ) -> Self {
        self.execution_target = execution_target;
        self
    }

    pub fn logical_workspace_path(&self) -> &Path {
        &self.root_path
    }

    pub fn logical_workspace_path_string(&self) -> String {
        self.logical_workspace_path().to_string_lossy().to_string()
    }

    pub fn is_remote(&self) -> bool {
        matches!(self.backend, WorkspaceBackend::Remote { .. })
    }

    pub fn connection_id(&self) -> Option<&str> {
        match &self.backend {
            WorkspaceBackend::Remote { connection_id, .. } => Some(connection_id),
            WorkspaceBackend::Local => None,
        }
    }

    pub fn session_storage_dir(&self) -> PathBuf {
        let runtime_service =
            WorkspaceRuntimeService::new(crate::infrastructure::get_path_manager_arc());
        if self.is_remote() {
            if self.session_identity.hostname == "_unresolved" {
                if let Some(connection_id) = self.session_identity.remote_connection_id.as_deref() {
                    return openbitfun_services_core::workspace_identity::unresolved_remote_session_storage_dir(
                        crate::infrastructure::get_path_manager_arc().remote_ssh_mirror_root_dir(),
                        connection_id,
                        self.session_identity.logical_workspace_path(),
                    );
                }
            }
            return runtime_service
                .context_for_remote_workspace(
                    &self.session_identity.identity_host(),
                    self.session_identity.logical_workspace_path(),
                )
                .sessions_dir;
        }

        runtime_service
            .context_for_local_workspace(self.project_root_path())
            .sessions_dir
    }
}

/// Persistence roots never become execution roots, even if they exist locally.
pub fn reject_session_storage_root(
    path: &Path,
    projects_root: &Path,
    ssh_mirror_root: &Path,
) -> crate::OpenBitFunResult<()> {
    if [projects_root, ssh_mirror_root].iter().any(|root| {
        path.starts_with(root) || dunce::canonicalize(path).is_ok_and(|path| path.starts_with(root))
    }) {
        return Err(crate::OpenBitFunError::service(
            "Session storage directories cannot be used as workspace execution roots",
        ));
    }
    Ok(())
}
