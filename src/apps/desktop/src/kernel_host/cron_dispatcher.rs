//! Desktop `CronTurnDispatcher` backed by `DesktopKernelManager` and zero-`agent-runtime`
//! `SessionMetadataStore` / `WorkspaceService`.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use openbitfun_core::service::cron::{
    CronCreateSessionRequest, CronCreatedSession, CronTurnDispatchRequest, CronTurnDispatcher,
    CronWorkspaceRef,
};
use openbitfun_core::service::session::{SessionMetadata, SessionMetadataStore};
use openbitfun_core::service::workspace::WorkspaceService;
use openbitfun_core::service::workspace_binding::WorkspaceBinding;

use crate::kernel_host::{DesktopKernelManager, OpenKernelSessionRequest, SessionEngineRouter};
use crate::runtime::get_desktop_app_handle;

pub struct DesktopCronTurnDispatcher {
    kernel_manager: Arc<DesktopKernelManager>,
    workspace_service: Arc<WorkspaceService>,
}

impl DesktopCronTurnDispatcher {
    pub fn new(
        kernel_manager: Arc<DesktopKernelManager>,
        workspace_service: Arc<WorkspaceService>,
    ) -> Self {
        Self {
            kernel_manager,
            workspace_service,
        }
    }

    async fn resolve_storage_dir(&self, workspace: &CronWorkspaceRef) -> Result<PathBuf, String> {
        let workspace_id = if let Some(id) = workspace.workspace_id.as_deref() {
            id.to_string()
        } else {
            let record = self
                .workspace_service
                .resolve_legacy_workspace_reference(
                    None,
                    &workspace.workspace_path,
                    workspace.remote_connection_id.as_deref(),
                    workspace.remote_ssh_host.as_deref(),
                )
                .await
                .map_err(|error| error.to_string())?
                .ok_or_else(|| {
                    format!(
                        "Unable to resolve workspace for scheduled job: {}",
                        workspace.workspace_path
                    )
                })?;
            record.id
        };
        let binding = WorkspaceBinding::resolve(&workspace_id)
            .await
            .map_err(|error| error.to_string())?;
        Ok(binding.session_storage_dir())
    }
}

#[async_trait]
impl CronTurnDispatcher for DesktopCronTurnDispatcher {
    async fn resolve_session_workspace(&self, session_id: &str) -> Option<WorkspaceBinding> {
        let workspaces = self.workspace_service.list_workspaces().await;
        for ws in workspaces {
            if let Ok(binding) = WorkspaceBinding::resolve(&ws.id).await {
                let store = SessionMetadataStore::new(binding.session_storage_dir());
                if store.load_metadata(session_id).await.ok().flatten().is_some() {
                    return Some(binding);
                }
            }
        }
        None
    }

    async fn resolve_session_agent_type(
        &self,
        session_id: &str,
        workspace: &CronWorkspaceRef,
    ) -> Option<String> {
        let storage_dir = self.resolve_storage_dir(workspace).await.ok()?;
        SessionMetadataStore::new(storage_dir)
            .load_metadata(session_id)
            .await
            .ok()
            .flatten()
            .map(|meta| meta.agent_type)
    }

    async fn create_workspace_session(
        &self,
        request: CronCreateSessionRequest,
    ) -> Result<CronCreatedSession, String> {
        let storage_dir = self.resolve_storage_dir(&request.workspace).await?;
        let session_id = uuid::Uuid::new_v4().to_string();
        let agent_type = if request.agent_type.trim().is_empty() {
            "Standard".to_string()
        } else {
            request.agent_type
        };
        let model_name = request
            .model_id
            .clone()
            .unwrap_or_else(|| "primary".to_string());
        let mut metadata = SessionMetadata::new(
            session_id.clone(),
            request.title,
            agent_type.clone(),
            model_name,
        );
        metadata.workspace_id = request.workspace.workspace_id.clone();
        metadata.workspace_path = Some(request.workspace.workspace_path.clone());
        metadata.project_workspace_path = request.workspace.project_workspace_path.clone();
        metadata.execution_target = request.workspace.execution_target.clone();
        metadata.workspace_hostname = request.workspace.remote_ssh_host.clone();
        metadata.last_active_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);

        SessionMetadataStore::new(&storage_dir)
            .save_metadata(&metadata)
            .await
            .map_err(|error| {
                format!(
                    "Failed to create session for scheduled job {}: {}",
                    request.job_id, error
                )
            })?;

        Ok(CronCreatedSession {
            session_id,
            agent_type,
        })
    }

    async fn submit_turn(&self, request: CronTurnDispatchRequest) -> Result<(), String> {
        let storage_dir = self.resolve_storage_dir(&request.workspace).await?;
        let Some(metadata) = SessionMetadataStore::new(&storage_dir)
            .load_metadata(&request.session_id)
            .await
            .map_err(|error| error.to_string())?
        else {
            return Err(format!("Session metadata not found: {}", request.session_id));
        };

        let app_handle = get_desktop_app_handle()
            .ok_or_else(|| "Desktop app handle is not initialized yet".to_string())?;

        let preset_id = SessionEngineRouter::map_agent_type_to_preset(&request.agent_type)
            .or_else(|| SessionEngineRouter::map_agent_type_to_preset(&metadata.agent_type))
            .unwrap_or_else(|| "standard".to_string());

        let mut prompt = String::new();
        for reminder in &request.prepended_reminders {
            if !reminder.text.trim().is_empty() {
                prompt.push_str(&reminder.text);
                prompt.push_str("\n\n");
            }
        }
        prompt.push_str(&request.user_input);

        let _ = self
            .kernel_manager
            .open_session(
                OpenKernelSessionRequest {
                    session_id: request.session_id.clone(),
                    workspace_path: request.workspace.workspace_path.clone(),
                    workspace_id: request.workspace.workspace_id.clone(),
                    remote_connection_id: request.workspace.remote_connection_id.clone(),
                    preset_id: Some(preset_id),
                    model_id: Some(metadata.model_name).filter(|m| !m.trim().is_empty()),
                    permission_policy: None,
                    assistant_id: None,
                    is_assistant_workspace: None,
                    inject_chief_context: None,
                    legacy_session_dir: None,
                },
                app_handle,
                None,
                None,
            )
            .await?;

        self.kernel_manager
            .submit_turn(&request.session_id, prompt, Vec::new())
    }
}
