//! Runtime submission, session management, and interaction adapters.

use super::super::scheduler::DialogSubmissionPolicy;
use super::{ConversationCoordinator, DialogTriggerSource};
use crate::agentic::core::{SessionConfig, SessionState, SessionSummary};
use crate::agentic::events::EventSubscriber;
use crate::agentic::WorkspaceBinding;
use crate::service::session::SessionStatus;
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use log::warn;
use openbitfun_agent_runtime::sdk::PermissionReply;
use openbitfun_runtime_ports::{AgentSessionWorkspaceBinding, SessionStoragePathRequest};
use std::path::PathBuf;
use std::sync::Arc;

impl ConversationCoordinator {
    /// Subscribe to internal events
    ///
    /// For internal systems to subscribe to events (e.g., logging, monitoring)
    pub fn subscribe_internal<H>(&self, subscriber_id: String, handler: H)
    where
        H: EventSubscriber + 'static,
    {
        self.event_router
            .subscribe_internal(subscriber_id, Arc::new(handler));
    }

    /// Unsubscribe from internal events
    ///
    /// Remove subscriber previously added via subscribe_internal
    pub fn unsubscribe_internal(&self, subscriber_id: &str) {
        self.event_router.unsubscribe_internal(subscriber_id);
    }

    /// Cancel tool execution
    pub async fn cancel_tool(&self, tool_id: &str, reason: String) -> OpenBitFunResult<()> {
        self.tool_pipeline.cancel_tool(tool_id, reason).await
    }

    pub async fn reply_to_tool(
        &self,
        tool_id: &str,
        reply: PermissionReply,
    ) -> OpenBitFunResult<()> {
        self.tool_pipeline.reply_to_tool(tool_id, reply).await
    }
}

pub(super) fn resolve_agent_submission_turn_id(
    request: &openbitfun_runtime_ports::AgentSubmissionRequest,
) -> String {
    request
        .turn_id
        .as_deref()
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| {
            request
                .metadata
                .get("turnId")
                .and_then(|value| value.as_str())
                .filter(|value| !value.is_empty())
                .map(ToOwned::to_owned)
        })
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string())
}

pub(super) fn resolve_agent_session_create_created_by(
    metadata: &serde_json::Map<String, serde_json::Value>,
) -> Option<String> {
    metadata
        .get("createdBy")
        .or_else(|| metadata.get("created_by"))
        .and_then(|value| value.as_str())
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

fn runtime_port_backend_error(error: OpenBitFunError) -> openbitfun_runtime_ports::PortError {
    openbitfun_runtime_ports::PortError::new(
        openbitfun_runtime_ports::PortErrorKind::Backend,
        error.to_string(),
    )
}

async fn create_agent_session_from_runtime_request(
    coordinator: &ConversationCoordinator,
    session_id: Option<String>,
    request: openbitfun_runtime_ports::AgentSessionCreateRequest,
    transient: bool,
    map_core_error: fn(OpenBitFunError) -> openbitfun_runtime_ports::PortError,
) -> openbitfun_runtime_ports::PortResult<openbitfun_runtime_ports::AgentSessionCreateResult> {
    let workspace_path = request.workspace_path.clone().ok_or_else(|| {
        openbitfun_runtime_ports::PortError::new(
            openbitfun_runtime_ports::PortErrorKind::InvalidRequest,
            "workspace_path is required to create an agent session",
        )
    })?;
    let created_by = resolve_agent_session_create_created_by(&request.metadata);
    let uses_default_title = request.session_name.trim().is_empty()
        || (request.metadata.get("titleSource").and_then(|v| v.as_str()) == Some("i18n")
            && request.metadata.get("titleKey").and_then(|v| v.as_str())
                == Some("flow-chat:session.new")
            && request
                .metadata
                .get("titleParams")
                .and_then(|v| v.get("defaultTitleText"))
                .and_then(|v| v.as_str())
                == Some(request.session_name.as_str()));
    let explicit_remote_title = matches!(
        request.metadata.get("source").and_then(|v| v.as_str()),
        Some("remote_relay" | "bot")
    );
    let session_name = if uses_default_title {
        crate::service::i18n::generated_locale_contract::generated_shared_term(
            crate::service::config::app_language::get_app_language().await,
            "sessions.new",
        )
        .unwrap_or("New Session")
        .to_string()
    } else {
        request.session_name
    };
    let session = coordinator
        .create_session_with_workspace_and_creator_internal(
            session_id,
            session_name,
            request.agent_type,
            SessionConfig {
                tool_presentation_mode: Default::default(),
                agent_route_key: request.agent_route_key,
                workspace_path: Some(workspace_path.clone()),
                project_workspace_path: request.project_workspace_path,
                execution_target: request.execution_target,
                workspace_id: request.workspace_id,
                remote_connection_id: request.remote_connection_id,
                remote_ssh_host: request.remote_ssh_host,
                model_id: request.model_id,
                ..Default::default()
            },
            workspace_path,
            created_by,
            transient,
        )
        .await
        .map_err(map_core_error)?;

    if !transient && (uses_default_title || explicit_remote_title) {
        let title_metadata = if uses_default_title {
            serde_json::json!({
                "titleSource": "i18n", "titleKey": "flow-chat:session.new",
                "titleParams": { "defaultTitleText": session.session_name }
            })
        } else {
            // Explicit remote titles are user input. Desktop defaults use
            // their explicit title descriptor through the existing creation API.
            serde_json::json!({ "titleSource": "text", "titleUserEdited": true })
        };
        if let Err(error) = coordinator
            .session_manager
            .merge_session_custom_metadata(&session.session_id, title_metadata)
            .await
        {
            // Session creation has committed; a projection failure must not
            // report a failed create and encourage a duplicate retry.
            warn!(
                "Failed to persist created session title provenance: session_id={} error={}",
                session.session_id, error
            );
        }
    }
    Ok(session.into())
}

#[async_trait::async_trait]
impl openbitfun_runtime_ports::AgentSubmissionPort for ConversationCoordinator {
    async fn create_session(
        &self,
        request: openbitfun_runtime_ports::AgentSessionCreateRequest,
    ) -> openbitfun_runtime_ports::PortResult<openbitfun_runtime_ports::AgentSessionCreateResult>
    {
        create_agent_session_from_runtime_request(
            self,
            None,
            request,
            false,
            runtime_port_backend_error,
        )
        .await
    }

    async fn create_session_with_id(
        &self,
        session_id: String,
        request: openbitfun_runtime_ports::AgentSessionCreateRequest,
    ) -> openbitfun_runtime_ports::PortResult<openbitfun_runtime_ports::AgentSessionCreateResult>
    {
        openbitfun_core_types::validate_session_id(&session_id).map_err(|message| {
            runtime_port_error_preserving_message(OpenBitFunError::Validation(message))
        })?;
        create_agent_session_from_runtime_request(
            self,
            Some(session_id),
            request,
            false,
            runtime_port_error_preserving_message,
        )
        .await
    }

    async fn create_transient_session_with_id(
        &self,
        session_id: String,
        request: openbitfun_runtime_ports::AgentSessionCreateRequest,
    ) -> openbitfun_runtime_ports::PortResult<openbitfun_runtime_ports::AgentSessionCreateResult>
    {
        openbitfun_core_types::validate_session_id(&session_id).map_err(|message| {
            runtime_port_error_preserving_message(OpenBitFunError::Validation(message))
        })?;
        create_agent_session_from_runtime_request(
            self,
            Some(session_id),
            request,
            true,
            runtime_port_error_preserving_message,
        )
        .await
    }

    async fn submit_message(
        &self,
        request: openbitfun_runtime_ports::AgentSubmissionRequest,
    ) -> openbitfun_runtime_ports::PortResult<openbitfun_runtime_ports::AgentSubmissionResult> {
        if !request.attachments.is_empty() {
            return Err(openbitfun_runtime_ports::PortError::new(
                openbitfun_runtime_ports::PortErrorKind::InvalidRequest,
                "agent submission port does not yet accept generic attachments",
            ));
        }

        let session = self
            .get_session_manager()
            .get_session(&request.session_id)
            .ok_or_else(|| {
                openbitfun_runtime_ports::PortError::new(
                    openbitfun_runtime_ports::PortErrorKind::NotFound,
                    format!("session not found: {}", request.session_id),
                )
            })?;

        let turn_id = resolve_agent_submission_turn_id(&request);

        let trigger_source = request.source.unwrap_or(DialogTriggerSource::Bot);
        let user_message_metadata = if request.metadata.is_empty() {
            None
        } else {
            Some(serde_json::Value::Object(request.metadata.clone()))
        };

        self.start_dialog_turn(
            request.session_id,
            request.message.clone(),
            Some(request.message),
            Some(turn_id.clone()),
            session.agent_type.clone(),
            session.config.workspace_path.clone(),
            session.config.remote_connection_id.clone(),
            session.config.remote_ssh_host.clone(),
            DialogSubmissionPolicy::for_source(trigger_source),
            user_message_metadata,
        )
        .await
        .map_err(|error| {
            openbitfun_runtime_ports::PortError::new(
                openbitfun_runtime_ports::PortErrorKind::Backend,
                error.to_string(),
            )
        })?;

        Ok(openbitfun_runtime_ports::AgentSubmissionResult {
            turn_id,
            accepted: true,
        })
    }

    async fn resolve_session_agent_type(
        &self,
        session_id: &str,
    ) -> openbitfun_runtime_ports::PortResult<Option<String>> {
        if let Some(session) = self.get_session_manager().get_session(session_id) {
            return Ok(Some(session.agent_type.clone()));
        }

        let Some(binding) = self
            .get_session_manager()
            .resolve_session_workspace_binding(session_id)
            .await
        else {
            return Ok(None);
        };

        let restore_request = SessionStoragePathRequest {
            workspace_path: PathBuf::from(binding.root_path_string()),
            remote_connection_id: binding.connection_id().map(ToOwned::to_owned),
            remote_ssh_host: if binding.is_remote() {
                Some(binding.session_identity.hostname.clone())
                    .filter(|value| !value.trim().is_empty())
            } else {
                None
            },
        };
        self.restore_session_for_workspace(restore_request, session_id)
            .await
            .map(|session| Some(session.agent_type))
            .map_err(|error| {
                openbitfun_runtime_ports::PortError::new(
                    openbitfun_runtime_ports::PortErrorKind::Backend,
                    error.to_string(),
                )
            })
    }
}

pub(super) fn runtime_session_time_ms(time: std::time::SystemTime) -> u64 {
    time.duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis().min(u128::from(u64::MAX)) as u64)
        .unwrap_or_default()
}

pub(super) fn runtime_session_summary(
    session: SessionSummary,
) -> openbitfun_runtime_ports::AgentSessionSummary {
    openbitfun_runtime_ports::AgentSessionSummary {
        session_id: session.session_id,
        session_name: session.session_name,
        agent_type: session.agent_type,
        model_id: session.model_id,
        reasoning_preset: session.reasoning_preset,
        last_user_dialog_agent_type: session.last_user_dialog_agent_type,
        last_submitted_agent_type: session.last_submitted_agent_type,
        turn_count: session.turn_count,
        created_at_ms: runtime_session_time_ms(session.created_at),
        last_active_at_ms: runtime_session_time_ms(session.last_activity_at),
    }
}

fn runtime_session_workspace_binding(binding: WorkspaceBinding) -> AgentSessionWorkspaceBinding {
    AgentSessionWorkspaceBinding {
        workspace_kind: Some(binding.session_identity.workspace_kind.clone()),
        project_workspace_id: binding.project_workspace_id.clone(),
        workspace_id: binding.workspace_id.clone(),
        workspace_path: binding.root_path_string(),
        project_workspace_path: Some(binding.project_root_path_string()),
        execution_target: binding.execution_target.clone(),
        remote_connection_id: binding.connection_id().map(ToOwned::to_owned),
        remote_ssh_host: if binding.is_remote() {
            Some(binding.session_identity.hostname.clone()).filter(|value| !value.trim().is_empty())
        } else {
            None
        },
    }
}

pub(super) fn runtime_port_error_from_openbitfun(
    error: OpenBitFunError,
) -> openbitfun_runtime_ports::PortError {
    let (kind, message) = match error {
        OpenBitFunError::Validation(message) => (
            openbitfun_runtime_ports::PortErrorKind::InvalidRequest,
            message,
        ),
        OpenBitFunError::NotFound(message) => {
            (openbitfun_runtime_ports::PortErrorKind::NotFound, message)
        }
        OpenBitFunError::Cancelled(message) => {
            (openbitfun_runtime_ports::PortErrorKind::Cancelled, message)
        }
        OpenBitFunError::Timeout(message) => {
            (openbitfun_runtime_ports::PortErrorKind::Timeout, message)
        }
        OpenBitFunError::SessionInUse { session_id } => (
            openbitfun_runtime_ports::PortErrorKind::SessionInUse,
            format!("Session is already open for writing: {session_id}"),
        ),
        OpenBitFunError::OutcomeUnknown(message) => (
            openbitfun_runtime_ports::PortErrorKind::OutcomeUnknown,
            message,
        ),
        OpenBitFunError::NotImplemented(message) => (
            openbitfun_runtime_ports::PortErrorKind::NotAvailable,
            message,
        ),
        other => (
            openbitfun_runtime_ports::PortErrorKind::Backend,
            other.to_string(),
        ),
    };
    openbitfun_runtime_ports::PortError::new(kind, message)
}

pub(super) fn runtime_port_error_preserving_message(
    error: OpenBitFunError,
) -> openbitfun_runtime_ports::PortError {
    let message = error.to_string();
    let mut port_error = runtime_port_error_from_openbitfun(error);
    port_error.message = message;
    port_error
}

fn user_input_port_error(
    error: openbitfun_agent_runtime::user_questions::UserInputSendError,
) -> openbitfun_runtime_ports::PortError {
    let kind = match &error {
        openbitfun_agent_runtime::user_questions::UserInputSendError::MissingChannel { .. } => {
            openbitfun_runtime_ports::PortErrorKind::NotFound
        }
        openbitfun_agent_runtime::user_questions::UserInputSendError::ChannelClosed { .. } => {
            openbitfun_runtime_ports::PortErrorKind::Cancelled
        }
    };
    openbitfun_runtime_ports::PortError::new(kind, format!("Tool error: {error}"))
}

#[async_trait::async_trait]
impl openbitfun_runtime_ports::AgentSessionManagementPort for ConversationCoordinator {
    async fn list_sessions(
        &self,
        request: openbitfun_runtime_ports::AgentSessionListRequest,
    ) -> openbitfun_runtime_ports::PortResult<Vec<openbitfun_runtime_ports::AgentSessionSummary>>
    {
        let effective_storage_path = self
            .session_storage_for_reference(
                request.workspace_id.as_deref(),
                &request.workspace_path,
                request.remote_connection_id.as_deref(),
                request.remote_ssh_host.as_deref(),
            )
            .await
            .map_err(|error| {
                openbitfun_runtime_ports::PortError::new(
                    openbitfun_runtime_ports::PortErrorKind::Backend,
                    error.to_string(),
                )
            })?;

        self.list_sessions(&effective_storage_path)
            .await
            .map(|sessions| {
                sessions
                    .into_iter()
                    .map(runtime_session_summary)
                    .collect::<Vec<_>>()
            })
            .map_err(|error| {
                openbitfun_runtime_ports::PortError::new(
                    openbitfun_runtime_ports::PortErrorKind::Backend,
                    error.to_string(),
                )
            })
    }

    async fn delete_session(
        &self,
        request: openbitfun_runtime_ports::AgentSessionDeleteRequest,
    ) -> openbitfun_runtime_ports::PortResult<()> {
        openbitfun_core_types::validate_session_id(&request.session_id).map_err(|message| {
            openbitfun_runtime_ports::PortError::new(
                openbitfun_runtime_ports::PortErrorKind::InvalidRequest,
                message,
            )
        })?;
        let effective_storage_path = self
            .session_storage_for_reference(
                request.workspace_id.as_deref(),
                &request.workspace_path,
                request.remote_connection_id.as_deref(),
                request.remote_ssh_host.as_deref(),
            )
            .await
            .map_err(|error| {
                openbitfun_runtime_ports::PortError::new(
                    openbitfun_runtime_ports::PortErrorKind::Backend,
                    error.to_string(),
                )
            })?;

        self.delete_session(&effective_storage_path, &request.session_id)
            .await
            .map_err(|error| {
                openbitfun_runtime_ports::PortError::new(
                    openbitfun_runtime_ports::PortErrorKind::Backend,
                    error.to_string(),
                )
            })
    }

    async fn rename_session(
        &self,
        request: openbitfun_runtime_ports::AgentSessionRenameRequest,
    ) -> openbitfun_runtime_ports::PortResult<()> {
        openbitfun_core_types::validate_session_id(&request.session_id).map_err(|message| {
            openbitfun_runtime_ports::PortError::new(
                openbitfun_runtime_ports::PortErrorKind::InvalidRequest,
                message,
            )
        })?;
        let effective_storage_path = self
            .session_storage_for_reference(
                request.workspace_id.as_deref(),
                &request.workspace_path,
                request.remote_connection_id.as_deref(),
                request.remote_ssh_host.as_deref(),
            )
            .await
            .map_err(runtime_port_error_preserving_message)?;

        let session_manager = self.get_session_manager();
        if !session_manager
            .is_session_loaded_from_storage_path(&effective_storage_path, &request.session_id)
            .map_err(runtime_port_error_preserving_message)?
        {
            if self
                .is_externally_projected_session(&effective_storage_path, &request.session_id)
                .await
                .map_err(runtime_port_error_preserving_message)?
            {
                self.update_persisted_session_title(
                    &effective_storage_path,
                    &request.session_id,
                    &request.session_name,
                    true,
                    true,
                )
                .await
                .map(|_| ())
                .map_err(runtime_port_error_preserving_message)?;
                return Ok(());
            }
            self.restore_session_from_storage_path(&effective_storage_path, &request.session_id)
                .await
                .map_err(runtime_port_error_preserving_message)?;
        }
        self.update_session_title(&request.session_id, &request.session_name)
            .await
            .map(|_| ())
            .map_err(runtime_port_error_preserving_message)
    }

    async fn archive_session(
        &self,
        request: openbitfun_runtime_ports::AgentSessionArchiveRequest,
    ) -> openbitfun_runtime_ports::PortResult<()> {
        openbitfun_runtime_ports::AgentSessionManagementPort::set_session_archived(
            self,
            openbitfun_runtime_ports::AgentSessionArchiveStateRequest {
                workspace_id: request.workspace_id,
                workspace_path: request.workspace_path,
                session_id: request.session_id,
                archived: true,
                remote_connection_id: request.remote_connection_id,
                remote_ssh_host: request.remote_ssh_host,
            },
        )
        .await
    }

    async fn set_session_archived(
        &self,
        request: openbitfun_runtime_ports::AgentSessionArchiveStateRequest,
    ) -> openbitfun_runtime_ports::PortResult<()> {
        openbitfun_core_types::validate_session_id(&request.session_id).map_err(|message| {
            openbitfun_runtime_ports::PortError::new(
                openbitfun_runtime_ports::PortErrorKind::InvalidRequest,
                message,
            )
        })?;
        let effective_storage_path = self
            .session_storage_for_reference(
                request.workspace_id.as_deref(),
                &request.workspace_path,
                request.remote_connection_id.as_deref(),
                request.remote_ssh_host.as_deref(),
            )
            .await
            .map_err(runtime_port_error_preserving_message)?;

        let session_manager = self.get_session_manager();
        let _mutation = session_manager
            .acquire_session_mutation(&request.session_id)
            .await
            .map_err(runtime_port_error_preserving_message)?;
        session_manager
            .validate_session_storage_path_binding(&request.session_id, &effective_storage_path)
            .map_err(runtime_port_error_preserving_message)?;
        session_manager
            .persistence_manager()
            .update_session_metadata(&effective_storage_path, &request.session_id, |metadata| {
                metadata.status = if request.archived {
                    SessionStatus::Archived
                } else {
                    SessionStatus::Active
                }
            })
            .await
            .map_err(runtime_port_error_preserving_message)
    }

    async fn resolve_session_workspace_binding(
        &self,
        request: openbitfun_runtime_ports::AgentSessionWorkspaceRequest,
    ) -> openbitfun_runtime_ports::PortResult<
        Option<openbitfun_runtime_ports::AgentSessionWorkspaceBinding>,
    > {
        Ok(self
            .get_session_manager()
            .resolve_session_workspace_binding(&request.session_id)
            .await
            .map(runtime_session_workspace_binding))
    }
}

#[async_trait::async_trait]
impl openbitfun_runtime_ports::AgentSessionModePort for ConversationCoordinator {
    async fn update_session_mode(
        &self,
        request: openbitfun_runtime_ports::AgentSessionModeUpdateRequest,
    ) -> openbitfun_runtime_ports::PortResult<()> {
        self.update_session_mode_with_route(
            &request.session_id,
            &request.mode_id,
            request.agent_route_key.as_deref(),
        )
        .await
        .map_err(runtime_port_error_preserving_message)
    }
}

#[async_trait::async_trait]
#[async_trait::async_trait]
impl openbitfun_agent_runtime::sdk::AgentSessionRestorePort for ConversationCoordinator {
    async fn restore_session(
        &self,
        request: openbitfun_agent_runtime::sdk::AgentSessionRestoreRequest,
    ) -> openbitfun_runtime_ports::PortResult<
        openbitfun_agent_runtime::sdk::AgentSessionRestoreResult,
    > {
        openbitfun_core_types::validate_session_id(&request.session_id).map_err(|message| {
            openbitfun_runtime_ports::PortError::new(
                openbitfun_runtime_ports::PortErrorKind::InvalidRequest,
                message,
            )
        })?;
        let storage_path = self
            .session_storage_for_reference(
                request.workspace_id.as_deref(),
                &request.workspace_path,
                request.remote_connection_id.as_deref(),
                request.remote_ssh_host.as_deref(),
            )
            .await
            .map_err(runtime_port_error_preserving_message)?;
        let session = if request.include_internal {
            self.restore_internal_session_from_storage_path(&storage_path, &request.session_id)
                .await
        } else {
            self.restore_session_from_storage_path(&storage_path, &request.session_id)
                .await
        }
        .map_err(runtime_port_error_preserving_message)?;

        Ok(openbitfun_agent_runtime::sdk::AgentSessionRestoreResult {
            session: openbitfun_runtime_ports::AgentSessionSummary {
                session_id: session.session_id,
                session_name: session.session_name,
                agent_type: session.agent_type,
                model_id: session.config.model_id,
                reasoning_preset: session.config.reasoning_preset,
                last_user_dialog_agent_type: session.last_user_dialog_agent_type,
                last_submitted_agent_type: session.last_submitted_agent_type,
                turn_count: session.dialog_turn_ids.len(),
                created_at_ms: runtime_session_time_ms(session.created_at),
                last_active_at_ms: runtime_session_time_ms(session.last_activity_at),
            },
            state: session.state,
        })
    }
}

#[async_trait::async_trait]
impl openbitfun_agent_runtime::sdk::AgentInteractionResponsePort for ConversationCoordinator {
    async fn submit_user_answers(
        &self,
        request: openbitfun_agent_runtime::sdk::AgentUserAnswersRequest,
    ) -> openbitfun_runtime_ports::PortResult<()> {
        crate::agentic::tools::user_input_manager::get_user_input_manager()
            .send_answer(&request.tool_id, request.answers)
            .map_err(user_input_port_error)
    }
}

#[async_trait::async_trait]
impl openbitfun_runtime_ports::RemoteControlStatePort for ConversationCoordinator {
    async fn read_remote_control_state(
        &self,
        request: openbitfun_runtime_ports::RemoteControlStateRequest,
    ) -> openbitfun_runtime_ports::PortResult<
        Option<openbitfun_runtime_ports::RemoteControlStateSnapshot>,
    > {
        let Some(session) = self.get_session_manager().get_session(&request.session_id) else {
            return Ok(None);
        };

        let mut metadata = serde_json::Map::new();
        let (state, active_turn_id) = match session.state {
            SessionState::Idle => (
                openbitfun_runtime_ports::RemoteControlSessionState::Idle,
                None,
            ),
            SessionState::Processing {
                current_turn_id,
                phase,
            } => {
                metadata.insert(
                    "phase".to_string(),
                    serde_json::Value::String(format!("{:?}", phase)),
                );
                (
                    openbitfun_runtime_ports::RemoteControlSessionState::Processing,
                    Some(current_turn_id),
                )
            }
            SessionState::Error { error, recoverable } => {
                metadata.insert("error".to_string(), serde_json::Value::String(error));
                metadata.insert(
                    "recoverable".to_string(),
                    serde_json::Value::Bool(recoverable),
                );
                (
                    openbitfun_runtime_ports::RemoteControlSessionState::Error,
                    None,
                )
            }
        };

        Ok(Some(openbitfun_runtime_ports::RemoteControlStateSnapshot {
            session_id: request.session_id,
            state,
            active_turn_id,
            queue_depth: 0,
            metadata,
        }))
    }
}
