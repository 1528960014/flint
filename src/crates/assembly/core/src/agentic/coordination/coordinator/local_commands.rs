//! Local command turns and user shell execution through the tool pipeline.

use super::runtime_ports::runtime_port_error_preserving_message;
use super::ConversationCoordinator;
use crate::agentic::core::{Message, Session, SessionState, ToolCall, TurnStats};
use crate::agentic::events::{AgenticEvent, EventPriority, EventQueue};
use crate::agentic::execution::ExecutionEngine;
use crate::agentic::permission_policy::resolve_effective_permission_policy;
use crate::agentic::session::SessionManager;
use crate::agentic::tools::pipeline::{
    PrimaryModelFacts, ToolExecutionContext, ToolExecutionOptions, ToolPipeline,
};
use crate::agentic::tools::ToolRuntimeRestrictions;
use crate::agentic::workspace::WorkspaceServices;
use crate::agentic::WorkspaceBinding;
use crate::service::config::global::GlobalConfigManager;
use crate::service::config::project_permission_store::{
    load_project_permission_config_local, load_project_permission_config_remote,
};
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use openbitfun_runtime_ports::{DelegationPolicy, RemoteExecPort, TerminalPort};
use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;
use tokio::sync::oneshot;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

const USER_SHELL_COMMAND_MAX_BYTES: usize = 64 * 1024;

const USER_SHELL_TOOL_NAME: &str = "ExecCommand";

#[async_trait::async_trait]
impl openbitfun_runtime_ports::AgentLocalCommandTurnPort for ConversationCoordinator {
    async fn record_completed_local_command_turn(
        &self,
        request: openbitfun_runtime_ports::AgentLocalCommandTurnRecordRequest,
    ) -> openbitfun_runtime_ports::PortResult<
        openbitfun_runtime_ports::AgentLocalCommandTurnRecordResult,
    > {
        self.ensure_session_runtime_ownership(&request.session_id, None)
            .map_err(runtime_port_error_preserving_message)?;
        let mutation_guard = self
            .session_manager
            .acquire_session_mutation(&request.session_id)
            .await
            .map_err(runtime_port_error_preserving_message)?;
        self.session_manager
            .get_session(&request.session_id)
            .ok_or_else(|| {
                runtime_port_error_preserving_message(OpenBitFunError::NotFound(format!(
                    "Session not found: {}",
                    request.session_id
                )))
            })?;
        self.commit_session_revert_before_persisted_turn_locked(
            &request.session_id,
            "Local command Turn",
        )
        .await
        .map_err(runtime_port_error_preserving_message)?;
        let metadata = if request.metadata.is_empty() {
            None
        } else {
            Some(serde_json::Value::Object(request.metadata))
        };
        let result = self
            .session_manager
            .append_completed_local_command_turn_locked(
                &request.session_id,
                request.content,
                request.turn_id,
                request.timestamp_ms,
                metadata,
            )
            .await;
        drop(mutation_guard);
        result
            .map(
                |turn| openbitfun_runtime_ports::AgentLocalCommandTurnRecordResult {
                    turn_id: turn.turn_id,
                    storage_turn_index: turn.turn_index,
                },
            )
            .map_err(runtime_port_error_preserving_message)
    }
}

fn validate_user_shell_command_request(
    request: &openbitfun_runtime_ports::AgentUserShellCommandRequest,
) -> OpenBitFunResult<()> {
    openbitfun_core_types::validate_session_id(&request.session_id)
        .map_err(OpenBitFunError::Validation)?;
    openbitfun_core_types::validate_session_id(&request.turn_id)
        .map_err(|message| OpenBitFunError::Validation(format!("Invalid turn_id: {message}")))?;
    if request.command.trim().is_empty() {
        return Err(OpenBitFunError::Validation(
            "Shell command must not be empty".to_string(),
        ));
    }
    if request.command.contains('\0') {
        return Err(OpenBitFunError::Validation(
            "Shell command must not contain NUL characters".to_string(),
        ));
    }
    if request.command.len() > USER_SHELL_COMMAND_MAX_BYTES {
        return Err(OpenBitFunError::Validation(format!(
            "Shell command exceeds the {USER_SHELL_COMMAND_MAX_BYTES}-byte limit"
        )));
    }
    Ok(())
}

fn user_shell_tool_result_succeeded(
    result: &crate::agentic::tools::pipeline::ToolExecutionResult,
) -> bool {
    if result.result.is_error {
        return false;
    }

    if matches!(
        result
            .result
            .result
            .get("category")
            .and_then(serde_json::Value::as_str),
        Some("permission_denied" | "user_rejected" | "cancelled")
    ) {
        return false;
    }

    result
        .result
        .result
        .get("exit_code")
        .and_then(serde_json::Value::as_i64)
        .is_none_or(|exit_code| exit_code == 0)
}

impl ConversationCoordinator {
    async fn user_shell_tool_options(
        agent_type: &str,
        workspace: &Option<WorkspaceBinding>,
        workspace_services: &Option<WorkspaceServices>,
    ) -> OpenBitFunResult<ToolExecutionOptions> {
        let global_config: crate::service::config::types::GlobalConfig =
            match GlobalConfigManager::get_service().await {
                Ok(service) => service.get_config(None).await.unwrap_or_default(),
                Err(_) => Default::default(),
            };
        let project_rules = match workspace.as_ref() {
            Some(workspace) if workspace.is_remote() => {
                let services = workspace_services.as_ref().ok_or_else(|| {
                    OpenBitFunError::service(
                        "Remote workspace services are unavailable for a shell command".to_string(),
                    )
                })?;
                load_project_permission_config_remote(
                    services.fs.as_ref(),
                    &workspace.root_path_string(),
                )
                .await?
                .rules
            }
            Some(workspace) => {
                load_project_permission_config_local(workspace.root_path())
                    .await?
                    .rules
            }
            None => Vec::new(),
        };
        let profile_id = crate::agentic::agents::resolve_mode_config_profile_id(agent_type);
        let agent_profile = global_config.ai.agent_profiles.get(profile_id.as_ref());
        // An explicit user-authored command keeps the stored global preset; the
        // session mode belongs to agent turns, not to a command the user typed.
        let permission_policy = resolve_effective_permission_policy(
            &global_config,
            None,
            &project_rules,
            agent_profile,
            None,
            None,
            &[],
        );

        Ok(ToolExecutionOptions {
            allow_parallel: false,
            timeout_secs: global_config.ai.tool_execution_timeout_secs,
            permission_policy,
            // This is an explicit user-authored command. Automatically answer
            // only interactive `ask`; ToolPipeline still enforces every deny.
            auto_approve_ask: true,
            ..ToolExecutionOptions::default()
        })
    }

    async fn execute_user_shell_pipeline(
        tool_pipeline: &ToolPipeline,
        tool_call: ToolCall,
        context: ToolExecutionContext,
        options: ToolExecutionOptions,
    ) -> OpenBitFunResult<Vec<crate::agentic::tools::pipeline::ToolExecutionResult>> {
        tool_pipeline
            .execute_tools(vec![tool_call], context, options)
            .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn execute_user_shell_command_task(
        session_manager: Arc<SessionManager>,
        execution_engine: Arc<ExecutionEngine>,
        tool_pipeline: Arc<ToolPipeline>,
        event_queue: Arc<EventQueue>,
        session: Session,
        workspace: Option<WorkspaceBinding>,
        workspace_services: Option<WorkspaceServices>,
        terminal_port: Option<Arc<dyn TerminalPort>>,
        remote_exec_port: Option<Arc<dyn RemoteExecPort>>,
        options: ToolExecutionOptions,
        session_id: String,
        turn_id: String,
        command: String,
        cancellation_token: CancellationToken,
    ) {
        let started_at = Instant::now();
        let round_id = format!("{turn_id}-shell-round");
        let tool_id = format!("{turn_id}-shell-command");
        let tool_call = ToolCall {
            tool_id: tool_id.clone(),
            tool_name: USER_SHELL_TOOL_NAME.to_string(),
            arguments: serde_json::json!({
                "cmd": command,
                "tty": false,
            }),
            ..ToolCall::default()
        };
        let assistant_message =
            Message::assistant_with_tools(String::new(), vec![tool_call.clone()])
                .with_turn_id(turn_id.clone())
                .with_round_id(round_id.clone());
        let context = ToolExecutionContext {
            session_id: session_id.clone(),
            dialog_turn_id: turn_id.clone(),
            round_id,
            attempt_id: None,
            attempt_index: None,
            agent_type: session.agent_type,
            workspace,
            model_client: None,
            primary_model_facts: PrimaryModelFacts::default(),
            context_vars: HashMap::new(),
            subagent_parent_info: None,
            permission_delegation: None,
            delegation_policy: DelegationPolicy::top_level(),
            deferred_tools: Vec::new(),
            loaded_deferred_tool_specs: Vec::new(),
            allowed_tools: vec![USER_SHELL_TOOL_NAME.to_string()],
            runtime_tool_restrictions: ToolRuntimeRestrictions {
                allowed_tool_names: BTreeSet::from([USER_SHELL_TOOL_NAME.to_string()]),
                ..ToolRuntimeRestrictions::default()
            },
            steering_interrupt: None,
            workspace_services,
            terminal_port,
            remote_exec_port,
        };

        let results = match Self::execute_user_shell_pipeline(
            tool_pipeline.as_ref(),
            tool_call,
            context,
            options,
        )
        .await
        {
            Ok(results) => results,
            Err(_) if cancellation_token.is_cancelled() => {
                Self::persist_cancelled_dialog_turn(
                    event_queue.as_ref(),
                    session_manager.as_ref(),
                    None,
                    &session_id,
                    &turn_id,
                    true,
                )
                .await;
                execution_engine.cleanup_cancel_token(&turn_id).await;
                return;
            }
            Err(error) => {
                Self::persist_failed_dialog_turn(
                    event_queue.as_ref(),
                    session_manager.as_ref(),
                    None,
                    &session_id,
                    &turn_id,
                    &error,
                    true,
                )
                .await;
                execution_engine.cleanup_cancel_token(&turn_id).await;
                return;
            }
        };

        let mut new_messages = Vec::with_capacity(results.len() + 1);
        new_messages.push(assistant_message);
        new_messages.extend(results.iter().map(|result| {
            Message::tool_result(result.result.clone())
                .with_turn_id(turn_id.clone())
                .with_round_id(format!("{turn_id}-shell-round"))
        }));
        for message in &new_messages {
            if let Err(error) = session_manager
                .add_message(&session_id, message.clone())
                .await
            {
                Self::persist_failed_dialog_turn(
                    event_queue.as_ref(),
                    session_manager.as_ref(),
                    None,
                    &session_id,
                    &turn_id,
                    &error,
                    true,
                )
                .await;
                execution_engine.cleanup_cancel_token(&turn_id).await;
                return;
            }
        }

        let duration_ms = started_at.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;
        let cancelled = cancellation_token.is_cancelled()
            || results.iter().any(|result| {
                result
                    .result
                    .result
                    .get("category")
                    .and_then(serde_json::Value::as_str)
                    == Some("cancelled")
            });
        let success = results.iter().all(user_shell_tool_result_succeeded);
        let finish_reason = if cancelled {
            "cancelled"
        } else if success {
            "complete"
        } else {
            "tool_error"
        };
        if let Err(error) = session_manager
            .complete_dialog_turn(
                &session_id,
                &turn_id,
                String::new(),
                &new_messages,
                TurnStats {
                    total_rounds: 1,
                    total_tools: results.len(),
                    total_tokens: 0,
                    duration_ms,
                },
                Some(finish_reason.to_string()),
                Some(false),
            )
            .await
        {
            Self::persist_failed_dialog_turn(
                event_queue.as_ref(),
                session_manager.as_ref(),
                None,
                &session_id,
                &turn_id,
                &error,
                true,
            )
            .await;
            execution_engine.cleanup_cancel_token(&turn_id).await;
            return;
        }

        if cancelled {
            Self::persist_cancelled_dialog_turn(
                event_queue.as_ref(),
                session_manager.as_ref(),
                None,
                &session_id,
                &turn_id,
                true,
            )
            .await;
        } else {
            let _ = session_manager
                .update_session_state_for_turn_if_processing(
                    &session_id,
                    &turn_id,
                    SessionState::Idle,
                )
                .await;
            let _ = event_queue
                .enqueue(
                    AgenticEvent::DialogTurnCompleted {
                        session_id: session_id.clone(),
                        turn_id: turn_id.clone(),
                        total_rounds: 1,
                        total_tools: results.len(),
                        duration_ms,
                        partial_recovery_reason: None,
                        success: Some(success),
                        finish_reason: Some(if success {
                            "complete".to_string()
                        } else {
                            "tool_error".to_string()
                        }),
                        has_final_response: Some(false),
                        background_delivery: None,
                    },
                    Some(EventPriority::Normal),
                )
                .await;
        }
        execution_engine.cleanup_cancel_token(&turn_id).await;
    }
}

#[async_trait::async_trait]
impl openbitfun_runtime_ports::AgentUserShellCommandPort for ConversationCoordinator {
    async fn run_user_shell_command(
        &self,
        request: openbitfun_runtime_ports::AgentUserShellCommandRequest,
    ) -> openbitfun_runtime_ports::PortResult<openbitfun_runtime_ports::AgentUserShellCommandResult>
    {
        validate_user_shell_command_request(&request)
            .map_err(runtime_port_error_preserving_message)?;
        self.ensure_session_runtime_ownership(&request.session_id, None)
            .map_err(runtime_port_error_preserving_message)?;
        let mutation_guard = self
            .session_manager
            .acquire_session_mutation(&request.session_id)
            .await
            .map_err(runtime_port_error_preserving_message)?;
        let session = self
            .session_manager
            .get_session(&request.session_id)
            .ok_or_else(|| {
                runtime_port_error_preserving_message(OpenBitFunError::NotFound(format!(
                    "Session not found: {}",
                    request.session_id
                )))
            })?;
        let workspace = Self::build_workspace_binding(&session.config).await;
        let workspace_services = Self::build_workspace_services(&workspace)
            .await
            .map_err(runtime_port_error_preserving_message)?;
        let terminal_port = self.terminal_port();
        let remote_exec_port = self.remote_exec_port();
        let mut options =
            Self::user_shell_tool_options(&session.agent_type, &workspace, &workspace_services)
                .await
                .map_err(runtime_port_error_preserving_message)?;
        self.commit_session_revert_before_persisted_turn_locked(
            &request.session_id,
            "User shell Turn",
        )
        .await
        .map_err(runtime_port_error_preserving_message)?;
        let turn_index = self.session_manager.get_turn_count(&request.session_id);
        let turn_id = self
            .session_manager
            .start_dialog_turn_locked(
                &request.session_id,
                session.agent_type.clone(),
                format!("!{}", request.command),
                Some(request.turn_id.clone()),
                None,
            )
            .await
            .map_err(runtime_port_error_preserving_message)?;
        let execution_lease = self.register_session_execution(&request.session_id);
        let settlement = self
            .turn_settlements
            .register_accepted(request.session_id.clone(), turn_id.clone());
        let cancellation_token = CancellationToken::new();
        options.parent_cancellation_token = Some(cancellation_token.clone());
        self.execution_engine
            .register_cancel_token(&turn_id, cancellation_token.clone());
        drop(mutation_guard);

        let started_event = AgenticEvent::DialogTurnStarted {
            session_id: request.session_id.clone(),
            turn_id: turn_id.clone(),
            turn_index,
            user_input: format!("!{}", request.command),
            original_user_input: None,
            user_message_metadata: None,
            session_binding: self
                .session_manager
                .session_workspace_binding(&request.session_id),
        };

        let session_manager = Arc::clone(&self.session_manager);
        let execution_engine = Arc::clone(&self.execution_engine);
        let tool_pipeline = Arc::clone(&self.tool_pipeline);
        let event_queue = Arc::clone(&self.event_queue);
        let session_id_for_task = request.session_id.clone();
        let turn_id_for_task = turn_id.clone();
        let (started_tx, started_rx) = oneshot::channel();
        tokio::spawn(async move {
            let _execution_lease = execution_lease;
            let _settlement = settlement;
            let _ = event_queue
                .enqueue(started_event, Some(EventPriority::Normal))
                .await;
            let _ = started_tx.send(());
            Self::execute_user_shell_command_task(
                session_manager,
                execution_engine,
                tool_pipeline,
                event_queue,
                session,
                workspace,
                workspace_services,
                terminal_port,
                remote_exec_port,
                options,
                session_id_for_task,
                turn_id_for_task,
                request.command,
                cancellation_token,
            )
            .await;
        });
        // The detached task owns completion once the turn is persisted. Waiting
        // only for its started-event barrier preserves event ordering for the
        // normal caller while remaining cancellation-safe for IPC timeouts.
        let _ = started_rx.await;

        Ok(openbitfun_runtime_ports::AgentUserShellCommandResult {
            session_id: request.session_id,
            turn_id,
        })
    }
}
