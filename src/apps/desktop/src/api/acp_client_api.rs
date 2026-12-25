//! ACP client API

use crate::api::app_state::AppState;
use crate::startup_trace::DesktopStartupTrace;
use openbitfun_acp::client::{
    AcpAvailableCommand, AcpClientInfo, AcpClientPermissionResponse, AcpClientRequirementProbe,
    AcpClientStreamEvent, AcpClientUpdateStatus, AcpFlowSessionBinding, AcpSessionLaunchOverrides,
    AcpSessionOptions, ContentBlock, CreateAcpFlowSessionRecordResponse, ImageContent,
    SetAcpSessionConfigOptionRequest, SetAcpSessionModelRequest,
    SubmitAcpPermissionResponseRequest,
};
use openbitfun_core::service::host_bridges::ImageContextData;
use openbitfun_core::service::workspace::WorkspaceInfo;
use openbitfun_core_types::SessionExecutionTarget;
use openbitfun_runtime_ports::SessionStorePort;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::time::Instant;
use tauri::{AppHandle, State};

/// Workspace facts an ACP session command executes against, derived from the
/// authoritative workspace record rather than from caller-supplied paths.
struct AcpWorkspaceScope {
    workspace_id: String,
    /// Execution root handed to the ACP client as its cwd (IO operand).
    workspace_path: String,
    /// Owning workspace root (preserved even when execution target redirects cwd to a worktree).
    owning_workspace_path: PathBuf,
    workspace_kind: openbitfun_core::service::workspace::WorkspaceKind,
    assistant_id: Option<String>,
    tags: Vec<String>,
    remote_connection_id: Option<String>,
    remote_ssh_host: Option<String>,
    session_storage_path: PathBuf,
    harness_profile_dir: Option<String>,
    harness_model_id: Option<String>,
}

impl AcpWorkspaceScope {
    async fn from_workspace(workspace: WorkspaceInfo) -> Result<Self, String> {
        let session_storage_path =
            openbitfun_core::service::session::CoreSessionStorePort::default()
                .resolve_workspace_storage(&workspace.id)
                .await
                .map(|resolution| resolution.effective_storage_path)
                .map_err(|error| error.to_string())?;
        let remote_ssh_host = workspace
            .metadata
            .get("sshHost")
            .and_then(|host| host.as_str())
            .map(str::to_string);
        let owning_workspace_path = workspace.root_path.clone();
        Ok(Self {
            remote_connection_id: workspace.remote_ssh_connection_id().map(str::to_string),
            remote_ssh_host,
            workspace_path: workspace.root_path.to_string_lossy().into_owned(),
            owning_workspace_path,
            workspace_kind: workspace.workspace_kind,
            assistant_id: workspace.assistant_id,
            tags: workspace.tags,
            workspace_id: workspace.id,
            session_storage_path,
            harness_profile_dir: workspace.harness_profile_dir,
            harness_model_id: workspace.harness_model_id,
        })
    }

    fn launch_overrides(&self) -> Option<AcpSessionLaunchOverrides> {
        let overrides = AcpSessionLaunchOverrides {
            profile_dir: self.harness_profile_dir.clone(),
            model_id: self.harness_model_id.clone(),
            reasoning_preset: None,
            fast_mode: None,
        }
        .normalized();
        (!overrides.is_empty()).then_some(overrides)
    }
}

/// Resolve the workspace an ACP request targets. `workspace_id` is
/// authoritative; the path and SSH fields are consulted only for pre-ID
/// clients and are resolved through the workspace legacy-compat boundary.
async fn resolve_acp_workspace_scope(
    app_state: &AppState,
    workspace_id: Option<&str>,
    workspace_path: Option<&str>,
    remote_connection_id: Option<&str>,
    remote_ssh_host: Option<&str>,
) -> Result<AcpWorkspaceScope, String> {
    let workspace_id = workspace_id.map(str::trim).filter(|id| !id.is_empty());
    let workspace = match workspace_id {
        Some(id) => app_state
            .workspace_service
            .require_workspace(id)
            .await
            .map_err(|error| error.to_string())?,
        None => {
            let path = workspace_path
                .map(str::trim)
                .filter(|path| !path.is_empty())
                .ok_or_else(|| "workspace_id is required for ACP session commands".to_string())?;
            app_state
                .workspace_service
                .resolve_legacy_workspace_reference(
                    None,
                    path,
                    remote_connection_id,
                    remote_ssh_host,
                )
                .await
                .map_err(|error| error.to_string())?
                .ok_or_else(|| "Workspace ID is unavailable".to_string())?
        }
    };
    AcpWorkspaceScope::from_workspace(workspace).await
}

/// Optional variant for session commands whose pre-ID clients may omit every
/// workspace field; those requests keep the ACP service's in-memory session.
async fn resolve_optional_acp_session_scope(
    app_state: &AppState,
    service: &openbitfun_acp::AcpClientService,
    session_id: &str,
    workspace_id: Option<&str>,
    workspace_path: Option<&str>,
    remote_connection_id: Option<&str>,
    remote_ssh_host: Option<&str>,
) -> Result<Option<AcpWorkspaceScope>, String> {
    let has_id = workspace_id.map(str::trim).is_some_and(|id| !id.is_empty());
    let has_path = workspace_path
        .map(str::trim)
        .is_some_and(|path| !path.is_empty());
    if !has_id && !has_path {
        return Ok(None);
    }
    let mut scope = resolve_acp_workspace_scope(
        app_state,
        workspace_id,
        workspace_path,
        remote_connection_id,
        remote_ssh_host,
    )
    .await?;
    // A session target changes cwd, not the owning workspace's storage or transport.
    if let Some(target) = service
        .load_flow_session_execution_target(&scope.session_storage_path, session_id)
        .await
        .map_err(|error| error.to_string())?
    {
        scope.workspace_path = target.root_path;
    }
    Ok(Some(scope))
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CheckAcpClientUpdatesRequest {
    #[serde(default)]
    pub force: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpClientIdRequest {
    pub client_id: String,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateAcpFlowSessionRequest {
    pub client_id: String,
    #[serde(default)]
    pub session_name: Option<String>,
    /// Workspace identity; authoritative when present.
    #[serde(default)]
    pub workspace_id: Option<String>,
    /// Legacy execution root for pre-ID clients; the record's root is used otherwise.
    #[serde(default)]
    pub workspace_path: String,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
}

pub type CreateAcpFlowSessionResponse = CreateAcpFlowSessionRecordResponse;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartAcpDialogTurnRequest {
    pub session_id: String,
    pub client_id: String,
    pub user_input: String,
    #[serde(default)]
    pub original_user_input: Option<String>,
    #[serde(default)]
    pub image_contexts: Option<Vec<ImageContextData>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<ContentBlock>,
    #[serde(default)]
    pub user_message_metadata: Option<serde_json::Value>,
    pub turn_id: String,
    /// Workspace identity; authoritative when present.
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
    #[serde(default)]
    pub timeout_seconds: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelAcpDialogTurnRequest {
    pub session_id: String,
    pub client_id: String,
    #[serde(default)]
    pub turn_id: Option<String>,
    /// Workspace identity; authoritative when present.
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetAcpSessionOptionsRequest {
    #[serde(default)]
    pub observe_only: bool,
    pub session_id: String,
    pub client_id: String,
    /// Workspace identity; authoritative when present.
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub remote_ssh_host: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProbeAcpClientRequirementsRequest {
    #[serde(default)]
    pub remote_connection_id: Option<String>,
    #[serde(default)]
    pub force_refresh: bool,
}

// One ordered delivery task per admitted prompt; disconnecting a WebView
// never cancels it. Both local views and Peer host streams consume this path.
#[derive(Clone)]
struct AcpEventEmitter {
    service: std::sync::Arc<openbitfun_acp::AcpClientService>,
    sender: tokio::sync::mpsc::UnboundedSender<openbitfun_events::AgenticFrontendEvent>,
}

impl AcpEventEmitter {
    fn new(app: AppHandle, service: std::sync::Arc<openbitfun_acp::AcpClientService>) -> Self {
        let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel();
        tokio::spawn(async move {
            let transport = openbitfun_transport::TauriTransportAdapter::new(app);
            while let Some(event) = receiver.recv().await {
                crate::deliver_projected_event(&transport, event).await;
            }
        });
        Self { service, sender }
    }

    fn emit(
        &self,
        name: &str,
        mut payload: serde_json::Value,
    ) -> Result<(), openbitfun_core::util::errors::OpenBitFunError> {
        use openbitfun_core::util::errors::OpenBitFunError;
        self.service
            .record_dialog_event(name, &mut payload)
            .map_err(OpenBitFunError::service)?;
        self.publish(name, payload)
    }

    fn publish(
        &self,
        name: &str,
        payload: serde_json::Value,
    ) -> Result<(), openbitfun_core::util::errors::OpenBitFunError> {
        use openbitfun_core::util::errors::OpenBitFunError;
        self.sender
            .send(openbitfun_events::AgenticFrontendEvent {
                event_name: name.into(),
                payload,
            })
            .map_err(|_| OpenBitFunError::service("ACP event delivery stopped"))
    }
}

fn emit_acp_model_round_completed(
    app_handle: &AcpEventEmitter,
    session_id: &str,
    turn_id: &str,
    round_id: String,
    has_tool_calls: bool,
) -> Result<(), openbitfun_core::util::errors::OpenBitFunError> {
    app_handle
        .emit(
            "agentic://model-round-completed",
            serde_json::json!({
                "sessionId": session_id,
                "turnId": turn_id,
                "roundId": round_id,
                "hasToolCalls": has_tool_calls,
            }),
        )
        .map_err(|e| openbitfun_core::util::errors::OpenBitFunError::service(e.to_string()))
}

#[tauri::command]
pub async fn initialize_acp_clients(
    state: State<'_, AppState>,
    startup_trace: State<'_, DesktopStartupTrace>,
) -> Result<(), String> {
    let trace_started = Instant::now();
    let result = async {
        let service = state
            .acp_client_service
            .as_ref()
            .ok_or_else(|| "ACP client service not initialized".to_string())?;
        service.initialize_all().await.map_err(|e| e.to_string())
    }
    .await;
    startup_trace.record_tauri_command_elapsed("initialize_acp_clients", None, trace_started);
    result
}

#[tauri::command]
pub async fn get_acp_clients(state: State<'_, AppState>) -> Result<Vec<AcpClientInfo>, String> {
    let service = state
        .acp_client_service
        .as_ref()
        .ok_or_else(|| "ACP client service not initialized".to_string())?;
    service.list_clients().await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_acp_client_models(
    state: State<'_, AppState>,
    request: AcpClientIdRequest,
) -> Result<Vec<openbitfun_acp::client::AcpSessionModelOption>, String> {
    if request.remote_connection_id.is_some() {
        return Err("ACP model discovery is not available for SSH workspaces".to_string());
    }
    let service = state
        .acp_client_service
        .as_ref()
        .ok_or_else(|| "ACP client service not initialized".to_string())?;
    service
        .list_client_models(&request.client_id)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn probe_acp_client_requirements(
    state: State<'_, AppState>,
    startup_trace: State<'_, DesktopStartupTrace>,
    request: ProbeAcpClientRequirementsRequest,
) -> Result<Vec<AcpClientRequirementProbe>, String> {
    let trace_started = Instant::now();
    let result = async {
        let service = state
            .acp_client_service
            .as_ref()
            .ok_or_else(|| "ACP client service not initialized".to_string())?;
        service
            .probe_client_requirements(
                request.remote_connection_id.as_deref(),
                request.force_refresh,
            )
            .await
            .map_err(|e| e.to_string())
    }
    .await;
    startup_trace.record_tauri_command_elapsed(
        "probe_acp_client_requirements",
        None,
        trace_started,
    );
    result
}

#[tauri::command]
pub async fn predownload_acp_client_adapter(
    state: State<'_, AppState>,
    request: AcpClientIdRequest,
) -> Result<(), String> {
    let service = state
        .acp_client_service
        .as_ref()
        .ok_or_else(|| "ACP client service not initialized".to_string())?;
    service
        .predownload_client_adapter(&request.client_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn install_acp_client_cli(
    state: State<'_, AppState>,
    request: AcpClientIdRequest,
) -> Result<(), String> {
    let service = state
        .acp_client_service
        .as_ref()
        .ok_or_else(|| "ACP client service not initialized".to_string())?;
    service
        .install_client_cli(&request.client_id, request.remote_connection_id.as_deref())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn check_acp_client_updates(
    state: State<'_, AppState>,
    request: Option<CheckAcpClientUpdatesRequest>,
) -> Result<Vec<AcpClientUpdateStatus>, String> {
    let service = state
        .acp_client_service
        .as_ref()
        .ok_or_else(|| "ACP client service not initialized".to_string())?;
    service
        .check_client_updates(request.map(|r| r.force).unwrap_or(false))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn update_acp_client(
    state: State<'_, AppState>,
    request: AcpClientIdRequest,
) -> Result<AcpClientUpdateStatus, String> {
    if request
        .remote_connection_id
        .as_deref()
        .map(str::trim)
        .is_some_and(|value| !value.is_empty())
    {
        return Err(
            "update_acp_client only supports local ACP clients; remoteConnectionId is not supported"
                .to_string(),
        );
    }
    let client_id = request.client_id.trim();
    if client_id.is_empty() {
        return Err("clientId must not be empty".to_string());
    }
    let service = state
        .acp_client_service
        .as_ref()
        .ok_or_else(|| "ACP client service not initialized".to_string())?;
    service
        .update_client_cli(client_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn create_acp_flow_session(
    state: State<'_, AppState>,
    app_handle: AppHandle,
    request: CreateAcpFlowSessionRequest,
) -> Result<CreateAcpFlowSessionResponse, String> {
    create_acp_flow_session_for_host(&state, app_handle, request, None, None, None).await
}

pub(crate) async fn create_acp_flow_session_for_host(
    state: &AppState,
    app_handle: AppHandle,
    request: CreateAcpFlowSessionRequest,
    project_workspace_id: Option<String>,
    project_workspace_path: Option<String>,
    execution_target: Option<SessionExecutionTarget>,
) -> Result<CreateAcpFlowSessionResponse, String> {
    let service = state
        .acp_client_service
        .as_ref()
        .ok_or_else(|| "ACP client service not initialized".to_string())?;

    let scope = resolve_acp_workspace_scope(
        state,
        request.workspace_id.as_deref(),
        Some(&request.workspace_path),
        request.remote_connection_id.as_deref(),
        request.remote_ssh_host.as_deref(),
    )
    .await?;
    let execution_root = execution_target
        .as_ref()
        .map_or(scope.workspace_path.as_str(), |target| {
            target.root_path.as_str()
        });
    let launch_overrides = scope.launch_overrides();
    let response = service
        .create_bound_flow_session_record(
            &scope.session_storage_path,
            &scope.workspace_id,
            &scope.workspace_path,
            &request.client_id,
            None,
            request.session_name,
            launch_overrides.clone(),
            AcpFlowSessionBinding {
                project_workspace_id: project_workspace_id.clone(),
                project_workspace_path: project_workspace_path.clone(),
                execution_target: execution_target.clone(),
            },
        )
        .await
        .map_err(|e| e.to_string())?;
    if let Err(error) = service
        .start_client_for_session_with_overrides(
            &request.client_id,
            &response.session_id,
            Some(execution_root),
            scope.remote_connection_id.as_deref(),
            launch_overrides,
        )
        .await
    {
        if let Err(cleanup_error) = service
            .delete_flow_session_record(&scope.session_storage_path, &response.session_id)
            .await
        {
            log::warn!(
                "Failed to delete ACP session record after client start failure: session_id={}, error={}",
                response.session_id,
                cleanup_error
            );
        }
        return Err(error.to_string());
    }

    let transport = openbitfun_transport::TauriTransportAdapter::new(app_handle);
    crate::deliver_projected_event(
        &transport,
        openbitfun_events::AgenticFrontendEvent {
            event_name: "agentic://session-created".into(),
            payload: serde_json::json!({
                "sessionId": response.session_id,
                "sessionName": response.session_name,
                "agentType": response.agent_type,
                "workspaceId": scope.workspace_id,
                "workspacePath": scope.workspace_path,
                "projectWorkspaceId": project_workspace_id,
                "projectWorkspacePath": project_workspace_path,
                "executionTarget": execution_target,
                "remoteConnectionId": scope.remote_connection_id,
                "remoteSshHost": scope.remote_ssh_host,
            }),
        },
    )
    .await;

    Ok(response)
}

pub(super) async fn inline_acp_images(
    state: &AppState,
    images: &mut [ImageContextData],
    workspace_id: Option<&str>,
) -> Result<(), String> {
    for image in images {
        if image
            .data_url
            .as_deref()
            .is_none_or(|data| data.trim().is_empty())
        {
            let workspace_id = workspace_id.ok_or(
                "Path-only ACP images require a workspace; reattach the image as inline data",
            )?;
            let path = image
                .image_path
                .as_deref()
                .ok_or("ACP image has no path or inline data")?;
            let data = super::path_target::read_text_file(
                state,
                path,
                Some("base64"),
                None,
                Some(workspace_id),
            )
            .await?;
            image.data_url = Some(format!("data:{};base64,{data}", image.mime_type));
        }
        acp_inline_image_data(image)?;
    }
    Ok(())
}

fn acp_inline_image_data(image: &ImageContextData) -> Result<(&str, &str), String> {
    let data_url = image.data_url.as_deref().ok_or_else(|| {
        "ACP image attachments require inline image data; re-attach the image and try again"
            .to_string()
    })?;
    let (header, data) = data_url
        .split_once(";base64,")
        .filter(|(header, data)| header.starts_with("data:image/") && !data.is_empty())
        .ok_or_else(|| "ACP image attachment is not a base64 image data URL".to_string())?;
    Ok((header.trim_start_matches("data:"), data))
}

pub(crate) fn build_acp_dialog_prompt(
    text: &str,
    attachments: Vec<ContentBlock>,
    images: &[ImageContextData],
) -> Result<Vec<ContentBlock>, String> {
    let has_text = !text.trim().is_empty();
    let mut prompt = Vec::with_capacity(usize::from(has_text) + attachments.len() + images.len());
    if has_text {
        prompt.push(text.to_owned().into());
    }
    prompt.extend(
        attachments.into_iter().filter(
            |block| !matches!(block, ContentBlock::Text(text) if text.text.trim().is_empty()),
        ),
    );
    for image in images {
        let (mime, data) = acp_inline_image_data(image)?;
        prompt.push(ContentBlock::Image(ImageContent::new(data, mime)));
    }
    if prompt.is_empty() {
        return Err("An ACP dialog turn requires text or an attachment".into());
    }
    Ok(prompt)
}

async fn build_acp_first_turn_context(
    scope: &AcpWorkspaceScope,
    session_id: &str,
    user_input: &str,
    is_worker_session: bool,
) -> Option<String> {
    if scope.remote_connection_id.is_some()
        || scope.workspace_kind == openbitfun_core::service::workspace::WorkspaceKind::Remote
    {
        return None;
    }

    let is_assistant =
        scope.workspace_kind == openbitfun_core::service::workspace::WorkspaceKind::Assistant;
    let is_chief = scope
        .tags
        .iter()
        .any(|tag| tag == openbitfun_core::flint_super_agent::DEFAULT_CHIEF_ID);
    let mut sections = Vec::new();

    if is_assistant {
        match openbitfun_core::service::build_workspace_persona_prompt(&scope.owning_workspace_path)
            .await
        {
            Ok(Some(persona)) => {
                sections.push(format!(
                    "{persona}\n\n\
                     IMPORTANT: You are operating as this Flint assistant inside `{}`.\n\
                     Adopt the name, persona, tone, boundaries, and user preferences defined in \
                     `IDENTITY.md`, `SOUL.md`, and `USER.md` above (instead of your generic \
                     underlying engine identity) when interacting with the user.",
                    scope.owning_workspace_path.display()
                ));
            }
            Ok(None) => {}
            Err(error) => {
                log::warn!(
                    "Failed to build ACP assistant persona prompt: path={} error={}",
                    scope.owning_workspace_path.display(),
                    error
                );
            }
        }

        if is_chief && !is_worker_session {
            if let Some(chief_prompt) =
                openbitfun_core::flint_super_agent::build_live_chief_context_prompt()
            {
                sections.push(chief_prompt);
            }
        } else if !is_chief && !is_worker_session {
            let lead_assistant_id = scope
                .assistant_id
                .as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .unwrap_or(scope.workspace_id.as_str());
            sections.push(
                openbitfun_core::flint_super_agent::build_l1_subagent_delegation_prompt(Some(
                    lead_assistant_id,
                )),
            );
        }
    }

    if !session_id.trim().is_empty() {
        sections.push(format!(
            "## Non-Blocking Background Jobs (Flint Host Managed)\n\n\
             Current Flint Session ID: `{session_id}`\n\n\
             When you need to run a long command (builds, remote syncs, test suites, packaging — \
             anything likely to take >15–20 seconds), do NOT block this conversation turn waiting \
             for it. Instead:\n\
             - Call the `job_start` MCP tool with `sessionId=\"{session_id}\"`, a concise `title`, \
             the shell `command`, optional `cwd`, and an optional `onCompletePrompt` describing \
             what to do once it finishes.\n\
             - Immediately finish your turn with a brief confirmation so the user can keep chatting \
             freely without interrupting the job.\n\
             - If the user asks about progress (e.g. \"还没好吗？\"), call `job_status` / `job_list` \
             and answer immediately without cancelling anything.\n\
             - When the job finishes, Flint automatically wakes this session with the exit status \
             and tail output so you can wrap up or report.\n\
             - Only call `job_cancel` when the user explicitly asks to stop that job."
        ));
    }

    match openbitfun_core::flint_memory2::build_memory2_prompt_context(
        Some(&scope.owning_workspace_path),
        is_assistant,
        scope.assistant_id.as_deref(),
        Some(session_id),
        Some(user_input),
        3_200,
        true,
    )
    .await
    {
        Ok(Some(memory_section)) => sections.push(memory_section),
        Ok(None) => {}
        Err(error) => {
            log::warn!(
                "Failed to build ACP Memory 2.0 prompt context: session_id={} error={}",
                session_id,
                error
            );
        }
    }

    if sections.is_empty() {
        return None;
    }

    Some(format!(
        "<flint_session_context>\n{}\n</flint_session_context>\n\n\
         Respond directly to the user's message below using the persona and memory context above. \
         Do not quote or mention the `<flint_session_context>` wrapper itself.",
        sections.join("\n\n")
    ))
}

#[tauri::command]
pub async fn start_acp_dialog_turn(
    state: State<'_, AppState>,
    app_handle: AppHandle,
    request: StartAcpDialogTurnRequest,
) -> Result<(), String> {
    let mut image_contexts = super::agentic_api::resolve_missing_image_payloads(
        request.image_contexts.unwrap_or_default(),
    )?;
    let service = state
        .acp_client_service
        .as_ref()
        .ok_or_else(|| "ACP client service not initialized".to_string())?
        .clone();

    let session_id = request.session_id.clone();
    let turn_id = request.turn_id.clone();
    let user_input = request.user_input.clone();
    let original_user_input = request
        .original_user_input
        .clone()
        .unwrap_or_else(|| request.user_input.clone());
    let scope = resolve_optional_acp_session_scope(
        &state,
        &service,
        &session_id,
        request.workspace_id.as_deref(),
        request.workspace_path.as_deref(),
        request.remote_connection_id.as_deref(),
        request.remote_ssh_host.as_deref(),
    )
    .await?;
    inline_acp_images(
        &state,
        &mut image_contexts,
        scope.as_ref().map(|scope| scope.workspace_id.as_str()),
    )
    .await?;
    if let Some(scope) = scope.as_ref() {
        if let Some(overrides) = scope.launch_overrides() {
            service.register_session_launch_overrides_default(&session_id, overrides);
        }
    }
    let _ = service
        .prepare_antigravity_account_switch_if_needed(
            &request.client_id,
            &session_id,
            scope
                .as_ref()
                .and_then(|scope| scope.remote_connection_id.as_deref()),
            scope
                .as_ref()
                .map(|scope| scope.session_storage_path.as_path()),
        )
        .await
        .map_err(|error| error.to_string())?;
    let is_first_turn = match scope.as_ref() {
        Some(scope) => {
            !service
                .session_has_prior_turns(&scope.session_storage_path, &session_id)
                .await
        }
        None => false,
    };
    let pending_history_seed = match scope.as_ref() {
        Some(scope) => service
            .build_pending_history_seed_context(&scope.session_storage_path, &session_id)
            .await
            .unwrap_or_else(|error| {
                log::warn!(
                    "Failed to build pending ACP history seed context: session_id={} error={}",
                    session_id,
                    error
                );
                None
            }),
        None => None,
    };
    let had_pending_history_seed = pending_history_seed.is_some();
    let mut prompt =
        build_acp_dialog_prompt(&request.user_input, request.attachments, &image_contexts)?;
    let (workspace_id, workspace_path, remote_connection_id, session_storage_path) =
        match scope.as_ref() {
            Some(scope) => (
                Some(scope.workspace_id.clone()),
                Some(scope.workspace_path.clone()),
                scope.remote_connection_id.clone(),
                Some(scope.session_storage_path.clone()),
            ),
            None => (None, None, None, None),
        };

    let mut user_metadata = request.user_message_metadata;
    if prompt
        .iter()
        .any(|block| matches!(block, ContentBlock::Image(_)))
    {
        let mut fields = super::agentic_api::desktop_user_message_metadata(user_metadata);
        fields.entry("images").or_insert_with(|| {
            let context_start = prompt.len() - image_contexts.len();
            let images = prompt.iter().enumerate().filter_map(|(index, block)| {
                let ContentBlock::Image(image) = block else {
                    return None;
                };
                let context = index
                    .checked_sub(context_start)
                    .and_then(|i| image_contexts.get(i));
                let id = context
                    .map(|context| context.id.clone())
                    .unwrap_or_else(|| format!("{turn_id}-image-{index}"));
                let name = context
                    .and_then(|context| context.metadata.as_ref())
                    .and_then(|metadata| metadata.get("name"))
                    .and_then(serde_json::Value::as_str);
                let image_path = context.and_then(|context| context.image_path.as_deref());
                let data_url = (!image.data.is_empty())
                    .then(|| format!("data:{};base64,{}", image.mime_type, image.data));
                Some(serde_json::json!({
                    "id": id,
                    "name": name,
                    "mime_type": &image.mime_type,
                    "image_path": image_path,
                    "data_url": data_url,
                }))
            });
            serde_json::Value::Array(images.collect())
        });
        fields
            .entry("original_text")
            .or_insert_with(|| original_user_input.clone().into());
        user_metadata = Some(fields.into());
    }
    let is_worker_session =
        super::flint_api::workers::is_background_worker_session(&app_handle, &session_id);
    let Some(start) = service
        .admit_dialog_turn(
            &session_id,
            &turn_id,
            &request.client_id,
            &user_input,
            &original_user_input,
            user_metadata,
            session_storage_path.as_deref(),
        )
        .await?
    else {
        return Ok(());
    };
    if pending_history_seed.is_some() {
        if let Some(storage_path) = session_storage_path.as_deref() {
            if let Err(error) = service
                .clear_seed_history_context_pending(storage_path, &session_id)
                .await
            {
                log::warn!(
                    "Failed to clear pending ACP history seed flag: session_id={} error={}",
                    session_id,
                    error
                );
            }
        }
    }
    let app_handle = AcpEventEmitter::new(app_handle, service.clone());
    app_handle
        .publish("agentic://dialog-turn-started", start)
        .map_err(|e| e.to_string())?;
    tokio::spawn(async move {
        // Build persona + Memory 2.0 context after admission so slow/failing
        // embedding calls never delay the start_acp_dialog_turn RPC past the
        // frontend invoke timeout.
        if is_first_turn || pending_history_seed.is_some() {
            let mut prefix_blocks = Vec::new();
            if let Some(scope) = scope.as_ref() {
                if let Some(context_block) = build_acp_first_turn_context(
                    scope,
                    &session_id,
                    &user_input,
                    is_worker_session,
                )
                .await
                {
                    prefix_blocks.push(context_block);
                }
            }
            if let Some(history_seed) = pending_history_seed.as_ref() {
                prefix_blocks.push(history_seed.clone());
            }
            if !prefix_blocks.is_empty() {
                prompt.insert(0, ContentBlock::from(prefix_blocks.join("\n\n")));
            }
        }
        let mut current_round_id: Option<String> = None;
        let mut current_round_has_tool_calls = false;
        let mut last_round_text = String::new();
        let mut terminal = None;
        let result = service
            .prompt_agent_stream(
                &request.client_id,
                prompt,
                workspace_id,
                workspace_path,
                remote_connection_id,
                request.session_id.clone(),
                Some(&turn_id),
                session_storage_path.clone(),
                request.timeout_seconds,
                |event| {
                    match event {
                        AcpClientStreamEvent::ModelRoundStarted {
                            round_id,
                            round_index,
                            disable_explore_grouping,
                        } => {
                            if let Some(previous_round_id) = current_round_id.take() {
                                emit_acp_model_round_completed(
                                    &app_handle,
                                    &request.session_id,
                                    &request.turn_id,
                                    previous_round_id,
                                    current_round_has_tool_calls,
                                )?;
                            }
                            current_round_id = Some(round_id.clone());
                            current_round_has_tool_calls = false;
                            last_round_text.clear();
                            app_handle
                                .emit(
                                    "agentic://model-round-started",
                                    serde_json::json!({
                                        "sessionId": request.session_id,
                                        "turnId": request.turn_id,
                                        "roundId": round_id,
                                        "roundIndex": round_index,
                                        "renderHints": {
                                            "disableExploreGrouping": disable_explore_grouping,
                                        },
                                        "subagentParentInfo": null,
                                    }),
                                )
                                .map_err(|e| {
                                    openbitfun_core::util::errors::OpenBitFunError::service(
                                        e.to_string(),
                                    )
                                })?;
                        }
                        AcpClientStreamEvent::AgentText(text) => {
                            let round_id = current_round_id.clone().ok_or_else(|| {
                                openbitfun_core::util::errors::OpenBitFunError::service(
                                    "ACP text arrived before model round start".to_string(),
                                )
                            })?;
                            if last_round_text.len() < 4096 {
                                let remaining = 4096 - last_round_text.len();
                                if text.len() <= remaining {
                                    last_round_text.push_str(&text);
                                } else {
                                    let mut end = remaining;
                                    while end > 0 && !text.is_char_boundary(end) {
                                        end -= 1;
                                    }
                                    last_round_text.push_str(&text[..end]);
                                }
                            }
                            app_handle
                                .emit(
                                    "agentic://text-chunk",
                                    serde_json::json!({
                                        "sessionId": request.session_id,
                                        "turnId": request.turn_id,
                                        "roundId": round_id,
                                        "text": text,
                                        "subagentParentInfo": null,
                                    }),
                                )
                                .map_err(|e| {
                                    openbitfun_core::util::errors::OpenBitFunError::service(
                                        e.to_string(),
                                    )
                                })?;
                        }
                        AcpClientStreamEvent::AgentThought(text) => {
                            let round_id = current_round_id.clone().ok_or_else(|| {
                                openbitfun_core::util::errors::OpenBitFunError::service(
                                    "ACP thought arrived before model round start".to_string(),
                                )
                            })?;
                            app_handle
                                .emit(
                                    "agentic://text-chunk",
                                    serde_json::json!({
                                        "sessionId": request.session_id,
                                        "turnId": request.turn_id,
                                        "roundId": round_id,
                                        "text": text,
                                        "contentType": "thinking",
                                        "isThinkingEnd": false,
                                        "subagentParentInfo": null,
                                    }),
                                )
                                .map_err(|e| {
                                    openbitfun_core::util::errors::OpenBitFunError::service(
                                        e.to_string(),
                                    )
                                })?;
                        }
                        AcpClientStreamEvent::ToolEvent(tool_event) => {
                            let round_id = current_round_id.clone().ok_or_else(|| {
                                openbitfun_core::util::errors::OpenBitFunError::service(
                                    "ACP tool event arrived before model round start".to_string(),
                                )
                            })?;
                            current_round_has_tool_calls = true;
                            app_handle
                                .emit(
                                    "agentic://tool-event",
                                    serde_json::json!({
                                        "sessionId": request.session_id,
                                        "turnId": request.turn_id,
                                        "roundId": round_id,
                                        "toolEvent": tool_event,
                                        "subagentParentInfo": null,
                                    }),
                                )
                                .map_err(|e| {
                                    openbitfun_core::util::errors::OpenBitFunError::service(
                                        e.to_string(),
                                    )
                                })?;
                        }
                        AcpClientStreamEvent::ContextUsageUpdated(usage) => {
                            app_handle
                                .emit(
                                    "agentic://acp-context-usage-updated",
                                    serde_json::json!({
                                        "sessionId": request.session_id,
                                        "turnId": request.turn_id,
                                        "clientId": request.client_id,
                                        "used": usage.used,
                                        "size": usage.size,
                                        "cost": usage.cost,
                                        "subagentParentInfo": null,
                                    }),
                                )
                                .map_err(|e| {
                                    openbitfun_core::util::errors::OpenBitFunError::service(
                                        e.to_string(),
                                    )
                                })?;
                        }
                        AcpClientStreamEvent::AvailableCommandsUpdated(commands) => {
                            app_handle
                                .emit(
                                    "agentic://acp-available-commands-updated",
                                    serde_json::json!({
                                        "sessionId": request.session_id,
                                        "clientId": request.client_id,
                                        "commands": commands,
                                    }),
                                )
                                .map_err(|e| {
                                    openbitfun_core::util::errors::OpenBitFunError::service(
                                        e.to_string(),
                                    )
                                })?;
                        }
                        AcpClientStreamEvent::PlanUpdated(entries) => {
                            app_handle
                                .emit(
                                    "agentic://acp-plan-updated",
                                    serde_json::json!({
                                        "sessionId": request.session_id,
                                        "turnId": request.turn_id,
                                        "clientId": request.client_id,
                                        "entries": entries,
                                    }),
                                )
                                .map_err(|e| {
                                    openbitfun_core::util::errors::OpenBitFunError::service(
                                        e.to_string(),
                                    )
                                })?;
                        }
                        AcpClientStreamEvent::ConfigOptionsUpdated(_) => {
                            app_handle
                                .emit(
                                    "agentic://acp-session-options-changed",
                                    serde_json::json!({
                                        "sessionId": request.session_id,
                                        "clientId": request.client_id,
                                    }),
                                )
                                .map_err(|e| {
                                    openbitfun_core::util::errors::OpenBitFunError::service(
                                        e.to_string(),
                                    )
                                })?;
                        }
                        AcpClientStreamEvent::Completed | AcpClientStreamEvent::Cancelled => {
                            if let Some(round_id) = current_round_id.take() {
                                emit_acp_model_round_completed(
                                    &app_handle,
                                    &request.session_id,
                                    &request.turn_id,
                                    round_id,
                                    current_round_has_tool_calls,
                                )?;
                            }
                            let name = if matches!(event, AcpClientStreamEvent::Cancelled) {
                                "agentic://dialog-turn-cancelled"
                            } else {
                                "agentic://dialog-turn-completed"
                            };
                            let final_text = (!matches!(event, AcpClientStreamEvent::Cancelled)
                                && !last_round_text.trim().is_empty())
                            .then(|| last_round_text.trim().to_string());
                            terminal = Some((
                                name,
                                serde_json::json!({
                                    "sessionId": request.session_id,
                                    "turnId": request.turn_id,
                                    "subagentParentInfo": null,
                                    "partialRecoveryReason": null,
                                    "finalText": final_text,
                                }),
                            ));
                        }
                    }
                    Ok(())
                },
            )
            .await;

        if had_pending_history_seed && !service.was_prompt_submitted(&session_id) {
            if let Some(storage_path) = session_storage_path.as_deref() {
                if let Err(error) = service
                    .mark_seed_history_context_pending(storage_path, &session_id)
                    .await
                {
                    log::warn!(
                        "Failed to restore pending ACP history seed flag after unsent turn: session_id={} error={}",
                        session_id,
                        error
                    );
                }
            }
        }

        if let Err(error) = result {
            use openbitfun_core::util::errors::OpenBitFunError;
            let mut detail = error.error_detail();
            let detail = match &error {
                OpenBitFunError::OutcomeUnknown(_) => {
                    detail.recovery_constraint = Some("acp_stop_unconfirmed".into());
                    detail.retryable = Some(false);
                    detail.action_hints = vec!["copy_diagnostics".into()];
                    Some(detail)
                }
                OpenBitFunError::Session(reason) => {
                    detail.provider = Some(format!("acp:{}", request.client_id));
                    detail.provider_message = Some(reason.clone());
                    Some(detail)
                }
                OpenBitFunError::AIProvider(_) => Some(detail),
                _ => None,
            };
            terminal = Some((
                "agentic://dialog-turn-failed",
                serde_json::json!({
                    "sessionId": request.session_id,
                    "turnId": request.turn_id,
                    "error": error.to_string(),
                    "errorCategory": detail.as_ref().map(|detail| &detail.category),
                    "errorDetail": detail,
                    "subagentParentInfo": null,
                }),
            ));
        }
        if let Some((name, mut payload)) = terminal {
            match service
                .finish_dialog_turn(
                    &session_id,
                    session_storage_path.as_deref(),
                    name,
                    &mut payload,
                )
                .await
            {
                Ok(()) => {
                    let _ = app_handle.publish(name, payload);
                }
                Err(error) => {
                    log::error!("Failed to commit ACP turn {turn_id}: {error}");
                    // A retired turn belongs to a newer execution and is dropped. A
                    // released session has no execution left, so a view that is still
                    // mounted (for example after a failed delete) would stay running.
                    // Settle it with the outcome the agent confirmed, as an uncursored
                    // event, which live subscribers accept without a snapshot cursor.
                    // Its history was not written, and that turn is recovered on open.
                    if service.execution_snapshot(&session_id).is_none() {
                        let _ = app_handle.publish(name, payload);
                    }
                }
            }
        }
    });

    Ok(())
}

#[tauri::command]
pub async fn cancel_acp_dialog_turn(
    state: State<'_, AppState>,
    request: CancelAcpDialogTurnRequest,
) -> Result<(), String> {
    let service = state
        .acp_client_service
        .as_ref()
        .ok_or_else(|| "ACP client service not initialized".to_string())?;
    let scope = resolve_optional_acp_session_scope(
        &state,
        service,
        &request.session_id,
        request.workspace_id.as_deref(),
        request.workspace_path.as_deref(),
        request.remote_connection_id.as_deref(),
        request.remote_ssh_host.as_deref(),
    )
    .await?;
    service
        .cancel_agent_session(
            &request.client_id,
            scope.map(|scope| scope.workspace_path),
            request.session_id,
            request.turn_id.as_deref(),
        )
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_acp_session_options(
    state: State<'_, AppState>,
    request: GetAcpSessionOptionsRequest,
) -> Result<AcpSessionOptions, String> {
    let service = state
        .acp_client_service
        .as_ref()
        .ok_or_else(|| "ACP client service not initialized".to_string())?;
    let scope = resolve_optional_acp_session_scope(
        &state,
        service,
        &request.session_id,
        request.workspace_id.as_deref(),
        request.workspace_path.as_deref(),
        request.remote_connection_id.as_deref(),
        request.remote_ssh_host.as_deref(),
    )
    .await?;
    let (workspace_path, remote_connection_id, session_storage_path) = match scope {
        Some(scope) => {
            if let Some(overrides) = scope.launch_overrides() {
                service.register_session_launch_overrides_default(&request.session_id, overrides);
            }
            (
                Some(scope.workspace_path),
                scope.remote_connection_id,
                Some(scope.session_storage_path),
            )
        }
        None => (None, None, None),
    };
    if request.observe_only {
        return service
            .observe_session_options(
                &request.client_id,
                &request.session_id,
                workspace_path.as_deref(),
                session_storage_path.as_deref(),
            )
            .await
            .map_err(|e| e.to_string());
    }
    service
        .get_session_options(
            &request.client_id,
            workspace_path,
            remote_connection_id,
            session_storage_path,
            request.session_id,
        )
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_acp_session_commands(
    state: State<'_, AppState>,
    request: GetAcpSessionOptionsRequest,
) -> Result<Vec<AcpAvailableCommand>, String> {
    let service = state
        .acp_client_service
        .as_ref()
        .ok_or_else(|| "ACP client service not initialized".to_string())?;
    let scope = resolve_optional_acp_session_scope(
        &state,
        service,
        &request.session_id,
        request.workspace_id.as_deref(),
        request.workspace_path.as_deref(),
        request.remote_connection_id.as_deref(),
        request.remote_ssh_host.as_deref(),
    )
    .await?;
    let (workspace_path, remote_connection_id, session_storage_path) = match scope {
        Some(scope) => {
            if let Some(overrides) = scope.launch_overrides() {
                service.register_session_launch_overrides_default(&request.session_id, overrides);
            }
            (
                Some(scope.workspace_path),
                scope.remote_connection_id,
                Some(scope.session_storage_path),
            )
        }
        None => (None, None, None),
    };
    if request.observe_only {
        return service
            .observe_session_options(
                &request.client_id,
                &request.session_id,
                workspace_path.as_deref(),
                session_storage_path.as_deref(),
            )
            .await
            .map(|options| options.available_commands.unwrap_or_default())
            .map_err(|e| e.to_string());
    }
    service
        .get_session_commands(
            &request.client_id,
            workspace_path,
            remote_connection_id,
            session_storage_path,
            request.session_id,
        )
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn set_acp_session_model(
    state: State<'_, AppState>,
    request: SetAcpSessionModelRequest,
) -> Result<AcpSessionOptions, String> {
    let service = state
        .acp_client_service
        .as_ref()
        .ok_or_else(|| "ACP client service not initialized".to_string())?;
    let scope = resolve_optional_acp_session_scope(
        &state,
        service,
        &request.session_id,
        request.workspace_id.as_deref(),
        request.workspace_path.as_deref(),
        request.remote_connection_id.as_deref(),
        request.remote_ssh_host.as_deref(),
    )
    .await?;
    let mut request = request;
    let session_storage_path = scope.map(|scope| {
        request.workspace_path = Some(scope.workspace_path);
        request.remote_connection_id = scope.remote_connection_id;
        scope.session_storage_path
    });
    service
        .set_session_model(request, session_storage_path)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn set_acp_session_config_option(
    state: State<'_, AppState>,
    request: SetAcpSessionConfigOptionRequest,
) -> Result<AcpSessionOptions, String> {
    let service = state
        .acp_client_service
        .as_ref()
        .ok_or_else(|| "ACP client service not initialized".to_string())?;
    let scope = resolve_optional_acp_session_scope(
        &state,
        service,
        &request.session_id,
        request.workspace_id.as_deref(),
        request.workspace_path.as_deref(),
        request.remote_connection_id.as_deref(),
        request.remote_ssh_host.as_deref(),
    )
    .await?;
    let mut request = request;
    let session_storage_path = scope.map(|scope| {
        request.workspace_path = Some(scope.workspace_path);
        request.remote_connection_id = scope.remote_connection_id;
        scope.session_storage_path
    });
    service
        .set_session_config_option(request, session_storage_path)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn stop_acp_client(
    state: State<'_, AppState>,
    request: AcpClientIdRequest,
) -> Result<(), String> {
    let service = state
        .acp_client_service
        .as_ref()
        .ok_or_else(|| "ACP client service not initialized".to_string())?;
    service
        .stop_client(&request.client_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn load_acp_json_config(state: State<'_, AppState>) -> Result<String, String> {
    let service = state
        .acp_client_service
        .as_ref()
        .ok_or_else(|| "ACP client service not initialized".to_string())?;
    service.load_json_config().await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn save_acp_json_config(
    state: State<'_, AppState>,
    json_config: String,
) -> Result<(), String> {
    let service = state
        .acp_client_service
        .as_ref()
        .ok_or_else(|| "ACP client service not initialized".to_string())?;
    service
        .save_json_config(&json_config)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn submit_acp_permission_response(
    state: State<'_, AppState>,
    request: SubmitAcpPermissionResponseRequest,
) -> Result<AcpClientPermissionResponse, String> {
    let service = state
        .acp_client_service
        .as_ref()
        .ok_or_else(|| "ACP client service not initialized".to_string())?;
    service
        .submit_permission_response(request)
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::{
        build_acp_dialog_prompt, CancelAcpDialogTurnRequest, ContentBlock, ImageContextData,
    };
    use serde_json::json;

    #[test]
    fn acp_image_only_prompt_has_no_text_blocks() {
        let image = ImageContextData {
            id: "png".into(),
            image_path: None,
            data_url: Some("data:image/png;base64,cG5n".into()),
            mime_type: "image/png".into(),
            metadata: None,
        };
        let prompt = build_acp_dialog_prompt("  ", vec![String::new().into()], &[image]).unwrap();
        assert!(matches!(prompt.as_slice(), [ContentBlock::Image(image)]
            if image.data == "cG5n" && image.mime_type == "image/png"));
        assert!(build_acp_dialog_prompt(" \n", vec![String::new().into()], &[]).is_err());
    }

    #[test]
    fn acp_cancel_request_preserves_legacy_payload_round_trip() {
        let legacy = json!({
            "sessionId": "session-1",
            "clientId": "controlled",
            "workspacePath": "/workspace",
            "remoteConnectionId": "remote-1"
        });
        let request: CancelAcpDialogTurnRequest = serde_json::from_value(legacy.clone()).unwrap();
        assert!(request.turn_id.is_none());
        let encoded = serde_json::to_value(&request).unwrap();
        for (key, value) in legacy.as_object().unwrap() {
            assert_eq!(&encoded[key], value);
        }
        let decoded: CancelAcpDialogTurnRequest = serde_json::from_value(encoded).unwrap();
        assert!(decoded.turn_id.is_none());
        assert_eq!(decoded.remote_connection_id.as_deref(), Some("remote-1"));
    }

    #[test]
    fn acp_cancel_request_round_trips_the_optional_turn_binding() {
        let request: CancelAcpDialogTurnRequest = serde_json::from_value(json!({
            "sessionId": "session-1", "clientId": "controlled", "turnId": "turn-1"
        }))
        .unwrap();
        let decoded: CancelAcpDialogTurnRequest =
            serde_json::from_value(serde_json::to_value(request).unwrap()).unwrap();
        assert_eq!(decoded.turn_id.as_deref(), Some("turn-1"));
    }
}
