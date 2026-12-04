//! Workspace bindings, runtime ownership, and scoped services.

use super::ConversationCoordinator;
use crate::agentic::core::SessionConfig;
use crate::agentic::WorkspaceBinding;
use crate::service::workspace::{
    get_global_workspace_service, RemoteConnectionRebind, WorkspaceActivityMode, WorkspaceInfo,
    WorkspaceKind, WorkspaceService,
};
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use log::{debug, error, warn};
use openbitfun_runtime_ports::SessionStorePort;
use std::path::{Path, PathBuf};

impl ConversationCoordinator {
    pub(crate) async fn resolve_workspace_id_for_config(config: &SessionConfig) -> Option<String> {
        let mut resolved = config.clone();
        crate::agentic::workspace::normalize_session_workspace(&mut resolved)
            .await
            .ok()?;
        resolved.workspace_id
    }

    /// Refresh the recent/access state of the workspace a session belongs to.
    /// The session names its workspace by ID; a path upsert would re-key the
    /// catalog from the session's projection and could rewrite the record's
    /// kind or SSH facts, so a session without an ID is not tracked.
    pub(super) async fn track_session_workspace_activity_best_effort(
        config: &SessionConfig,
        mode: WorkspaceActivityMode,
        reason: &str,
    ) {
        let Some(workspace_id) = config
            .workspace_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            debug!(
                "Skipping session workspace activity: reason={}, workspace_path={:?}, error=session has no workspace ID",
                reason, config.workspace_path
            );
            return;
        };

        let Some(workspace_service) = get_global_workspace_service() else {
            return;
        };

        if let Err(error) = workspace_service
            .track_workspace_activity_by_id(workspace_id, mode)
            .await
        {
            warn!(
                "Failed to track session workspace activity: reason={}, workspace_id={}, error={}",
                reason, workspace_id, error
            );
        }
    }

    /// Build a workspace binding that is remote-aware.
    /// If the global remote workspace is active and matches the session path,
    /// returns a `WorkspaceBinding` with remote metadata and correct local
    /// session storage path.
    ///
    /// When the session's `remote_connection_id` does not match any active
    /// SSH connection (e.g. the user changed the port and the old ID is now
    /// stale), this method attempts to remap to the current workspace
    /// registration so that historical sessions continue to work.
    pub(crate) async fn build_workspace_binding(
        config: &SessionConfig,
    ) -> Option<WorkspaceBinding> {
        let mut config = config.clone();
        if let Err(error) =
            crate::agentic::workspace::normalize_session_workspace(&mut config).await
        {
            warn!("Workspace identity resolution failed: {}", error);
            return None;
        }
        let path = PathBuf::from(config.workspace_path.as_ref()?);
        if config.is_remote_workspace() {
            let connection_id = config.remote_connection_id.clone()?;
            let host = config.remote_ssh_host.clone()?;
            let identity = openbitfun_services_core::workspace_identity::WorkspaceSessionIdentity {
                workspace_kind: openbitfun_core_types::WorkspaceKind::Remote,
                hostname: host.clone(),
                logical_workspace_path: crate::service::remote_ssh::normalize_remote_workspace_path(
                    &path.to_string_lossy(),
                ),
                remote_connection_id: Some(connection_id.clone()),
            };
            return Some(WorkspaceBinding::new_remote(
                config.workspace_id,
                path,
                connection_id,
                host,
                identity,
            ));
        }
        let mut binding = WorkspaceBinding::new(config.workspace_id, path);
        binding.project_workspace_id = config.project_workspace_id;
        binding.session_identity.workspace_kind = config.workspace_kind.unwrap_or_default();
        if let Some(project) = config.project_workspace_path {
            binding = binding.with_project_root_path(PathBuf::from(project));
        }
        Some(binding.with_execution_target(config.execution_target))
    }

    pub(super) async fn build_session_config_for_workspace(
        workspace_id: String,
        model_id: Option<String>,
    ) -> OpenBitFunResult<SessionConfig> {
        let mut config = SessionConfig {
            tool_presentation_mode: Default::default(),
            workspace_id: Some(workspace_id),
            model_id,
            ..Default::default()
        };
        crate::agentic::workspace::normalize_session_workspace(&mut config).await?;
        Ok(config)
    }

    /// Build `WorkspaceServices` from a resolved `WorkspaceBinding`.
    /// For remote bindings, wires up SSH-backed FS/shell; for local ones,
    /// returns local implementations. `Ok(None)` only means "no workspace
    /// bound": a remote binding whose provider cannot be built is an error,
    /// because a context without workspace services would otherwise fall back
    /// to the controller filesystem for a remote session.
    pub(crate) async fn build_workspace_services(
        binding: &Option<WorkspaceBinding>,
    ) -> OpenBitFunResult<Option<crate::agentic::workspace::WorkspaceServices>> {
        let Some(binding) = binding.as_ref() else {
            return Ok(None);
        };

        if !binding.is_remote() {
            return Ok(Some(crate::agentic::workspace::local_workspace_services(
                binding.root_path_string(),
            )));
        }

        let connection_id = binding.connection_id().ok_or_else(|| {
            OpenBitFunError::service(format!(
                "Remote workspace services are unavailable for {}: the workspace binding has no connection id; no local fallback was attempted",
                binding.root_path_string()
            ))
        })?;

        #[cfg(not(feature = "remote-workspace"))]
        {
            Err(OpenBitFunError::NotImplemented(format!(
                "Remote workspace services are unavailable for connection {connection_id}: remote workspaces are not compiled into this OpenBitFun host (feature `remote-workspace`); no local fallback was attempted"
            )))
        }

        #[cfg(feature = "remote-workspace")]
        {
            let unavailable = |reason: &str| {
                OpenBitFunError::service(format!(
                    "Remote workspace services are unavailable for connection {connection_id}: {reason}; no local fallback was attempted"
                ))
            };
            let manager =
                crate::service::remote_ssh::workspace_state::get_remote_workspace_manager()
                    .ok_or_else(|| unavailable("remote workspace state is not initialized"))?;
            let ssh_manager = manager
                .get_ssh_manager()
                .await
                .ok_or_else(|| unavailable("the SSH connection manager is not available"))?;
            let file_service = manager
                .get_file_service()
                .await
                .ok_or_else(|| unavailable("the remote file service is not available"))?;
            log::info!(
                "build_workspace_services: Built remote services for connection_id={}",
                connection_id
            );
            Ok(Some(crate::agentic::workspace::remote_workspace_services(
                connection_id.to_string(),
                file_service,
                ssh_manager,
                binding.root_path_string(),
            )))
        }
    }

    pub(super) fn normalize_agent_type(agent_type: &str) -> String {
        if agent_type.trim().is_empty() {
            "Standard".to_string()
        } else {
            openbitfun_core_types::agent_identity::canonical_agent_id(agent_type.trim()).to_string()
        }
    }

    pub(crate) fn ensure_runtime_ownership(
        &self,
        workspace_path: &Path,
        remote_connection_id: Option<&str>,
        remote_ssh_host: Option<&str>,
    ) -> OpenBitFunResult<()> {
        self.runtime_ownership
            .ensure_workspace_scope(workspace_path, remote_connection_id, remote_ssh_host)
            .map_err(|error| OpenBitFunError::Service(self.runtime_ownership.error_message(&error)))
    }

    /// Ensures that this process may attach or mutate one workspace Runtime.
    pub fn ensure_workspace_runtime_ownership(
        &self,
        workspace_path: &Path,
        remote_connection_id: Option<&str>,
        remote_ssh_host: Option<&str>,
    ) -> OpenBitFunResult<()> {
        self.ensure_runtime_ownership(workspace_path, remote_connection_id, remote_ssh_host)
    }

    /// Accepts a Remote scope only after the Workspace owner has matched its
    /// path and connection identity against persisted Workspace facts.
    pub fn ensure_verified_remote_workspace_runtime_ownership(
        &self,
        workspace_path: &Path,
        remote_connection_id: &str,
        remote_ssh_host: Option<&str>,
    ) -> OpenBitFunResult<()> {
        self.runtime_ownership
            .register_verified_remote_scope(workspace_path, remote_connection_id, remote_ssh_host)
            .map_err(|error| {
                OpenBitFunError::Service(self.runtime_ownership.error_message(&error))
            })?;
        self.ensure_runtime_ownership(workspace_path, Some(remote_connection_id), remote_ssh_host)
    }

    /// Resolve the session storage root for a workspace reference and take
    /// runtime ownership of that workspace. The ID is authoritative; the path
    /// and SSH fields are an upgrade-only projection consulted only without it.
    pub async fn session_storage_for_reference(
        &self,
        workspace_id: Option<&str>,
        legacy_path: &str,
        legacy_connection_id: Option<&str>,
        legacy_ssh_host: Option<&str>,
    ) -> OpenBitFunResult<PathBuf> {
        let workspace = self
            .ensure_workspace_runtime_ownership_for_reference(
                workspace_id,
                legacy_path,
                legacy_connection_id,
                legacy_ssh_host,
            )
            .await?;
        crate::agentic::session::CoreSessionStorePort::default()
            .resolve_workspace_storage(&workspace.id)
            .await
            .map(|resolution| resolution.effective_storage_path)
            .map_err(|error| OpenBitFunError::service(error.to_string()))
    }

    /// Take runtime ownership of the workspace a request names. The ID selects
    /// the record and its kind decides the local or verified-remote scope; the
    /// legacy `(path, connection, ssh)` selector only serves pre-ID references.
    pub async fn ensure_workspace_runtime_ownership_for_reference(
        &self,
        workspace_id: Option<&str>,
        legacy_path: &str,
        legacy_connection_id: Option<&str>,
        legacy_ssh_host: Option<&str>,
    ) -> OpenBitFunResult<WorkspaceInfo> {
        let service = crate::service::workspace::get_global_workspace_service()
            .ok_or_else(|| OpenBitFunError::service("Workspace service is unavailable"))?;
        self.ensure_workspace_runtime_ownership_for_reference_with_service(
            service.as_ref(),
            workspace_id,
            legacy_path,
            legacy_connection_id,
            legacy_ssh_host,
        )
        .await
    }

    /// Same as [`Self::ensure_workspace_runtime_ownership_for_reference`] against
    /// an explicit Workspace owner. Rebuilds process-local ownership from the
    /// owner's saved identity after a host restart without opening or selecting
    /// the workspace; a legacy remote reference must match the saved connection
    /// and host exactly, so a shared path cannot authorize another target.
    pub(crate) async fn ensure_workspace_runtime_ownership_for_reference_with_service(
        &self,
        workspace_service: &WorkspaceService,
        workspace_id: Option<&str>,
        legacy_path: &str,
        legacy_connection_id: Option<&str>,
        legacy_ssh_host: Option<&str>,
    ) -> OpenBitFunResult<WorkspaceInfo> {
        let workspace = match workspace_id.map(str::trim).filter(|id| !id.is_empty()) {
            Some(id) => workspace_service.require_workspace(id).await?,
            None => {
                let resolved = workspace_service
                    .resolve_legacy_workspace_reference(
                        None,
                        legacy_path,
                        legacy_connection_id,
                        legacy_ssh_host,
                    )
                    .await?;
                match legacy_connection_id.map(str::trim).filter(|id| !id.is_empty()) {
                    Some(connection_id) => resolved
                        .filter(|workspace| {
                            workspace.remote_ssh_connection_id() == Some(connection_id)
                                && legacy_ssh_host.is_none_or(|requested_host| {
                                    workspace
                                        .metadata
                                        .get("sshHost")
                                        .and_then(|value| value.as_str())
                                        == Some(requested_host)
                                })
                        })
                        .ok_or_else(|| {
                            OpenBitFunError::service(format!(
                                "Remote workspace ownership is unavailable: the saved workspace does not match connection '{connection_id}' at {legacy_path}"
                            ))
                        })?,
                    None => resolved.ok_or_else(|| {
                        OpenBitFunError::service("Legacy workspace reference is unavailable")
                    })?,
                }
            }
        };
        if workspace.workspace_kind == WorkspaceKind::Remote {
            let connection = workspace.remote_ssh_connection_id().ok_or_else(|| {
                OpenBitFunError::service("Remote workspace is missing its saved SSH connection ID")
            })?;
            self.ensure_verified_remote_workspace_runtime_ownership(
                &workspace.root_path,
                connection,
                workspace
                    .metadata
                    .get("sshHost")
                    .and_then(|host| host.as_str()),
            )?;
        } else {
            self.ensure_runtime_ownership(&workspace.root_path, None, None)?;
        }
        Ok(workspace)
    }

    /// Attach a workspace selected by its owning-host ID. Caller paths and SSH
    /// fields never participate in identity or execution-domain selection.
    pub async fn select_workspace_with_runtime_ownership(
        &self,
        workspace_service: &WorkspaceService,
        workspace_id: &str,
    ) -> OpenBitFunResult<WorkspaceInfo> {
        let workspace = workspace_service.require_workspace(workspace_id).await?;
        if workspace.workspace_kind == WorkspaceKind::Remote {
            let connection_id = workspace.remote_ssh_connection_id().ok_or_else(|| {
                OpenBitFunError::service(
                    "Remote workspace record is missing its saved SSH connection ID",
                )
            })?;
            let host = workspace
                .metadata
                .get("sshHost")
                .and_then(|value| value.as_str());
            self.ensure_verified_remote_workspace_runtime_ownership(
                &workspace.root_path,
                connection_id,
                host,
            )?;
        } else {
            self.ensure_runtime_ownership(&workspace.root_path, None, None)?;
        }
        let workspace = workspace_service.open_workspace_by_id(workspace_id).await?;
        #[cfg(feature = "external-sources")]
        for warning in
            crate::external_session_import::auto_discovery::discover_workspace(&workspace, true)
                .await
                .warnings
        {
            log::warn!("External session discovery: {warning}");
        }
        if workspace.workspace_kind != WorkspaceKind::Remote {
            if let Err(error) = crate::service::snapshot::initialize_snapshot_manager_for_workspace(
                &workspace.id,
                None,
            )
            .await
            {
                error!("Failed to initialize snapshot after workspace selection: {error}");
            }
        }
        Ok(workspace)
    }

    /// Register a user-selected local folder, then select its authoritative ID.
    /// This is a creation boundary; existing-workspace selection accepts only IDs.
    pub async fn create_local_workspace_with_runtime_ownership(
        &self,
        workspace_service: &WorkspaceService,
        path: PathBuf,
    ) -> OpenBitFunResult<WorkspaceInfo> {
        self.ensure_runtime_ownership(&path, None, None)?;
        let workspace = workspace_service.open_workspace(path).await?;
        self.select_workspace_with_runtime_ownership(workspace_service, &workspace.id)
            .await
    }

    /// Create a remote workspace using a saved connection, then retain its ID.
    pub async fn create_remote_workspace_with_runtime_ownership(
        &self,
        workspace_service: &WorkspaceService,
        path: &str,
        connection_id: &str,
        ssh_host: Option<&str>,
        remote_connection_rebind: RemoteConnectionRebind,
        promote_if_opened: bool,
    ) -> OpenBitFunResult<WorkspaceInfo> {
        let workspace = workspace_service
            .prepare_remote_workspace(path, connection_id, ssh_host)
            .await?;
        self.ensure_verified_remote_workspace_runtime_ownership(
            &workspace.root_path,
            connection_id,
            workspace
                .metadata
                .get("sshHost")
                .and_then(|host| host.as_str()),
        )?;
        workspace_service
            .open_known_remote_workspace_with_rebind(
                &workspace,
                remote_connection_rebind,
                promote_if_opened,
            )
            .await
    }

    /// Ensures ownership from the loaded session binding, or from a local
    /// fallback workspace before a session is restored.
    pub fn ensure_session_runtime_ownership(
        &self,
        session_id: &str,
        fallback_workspace: Option<&Path>,
    ) -> OpenBitFunResult<()> {
        if let Some(session) = self.session_manager.get_session(session_id) {
            let workspace_path = session.config.workspace_path.as_deref().ok_or_else(|| {
                OpenBitFunError::Validation(format!(
                    "Session workspace_path is missing: {session_id}"
                ))
            })?;
            return self.ensure_runtime_ownership(
                Path::new(workspace_path),
                session.config.remote_connection_id.as_deref(),
                session.config.remote_ssh_host.as_deref(),
            );
        }
        match fallback_workspace {
            Some(workspace_path) => self.ensure_runtime_ownership(workspace_path, None, None),
            None => Err(OpenBitFunError::NotFound(format!(
                "Session not found: {session_id}"
            ))),
        }
    }
}
