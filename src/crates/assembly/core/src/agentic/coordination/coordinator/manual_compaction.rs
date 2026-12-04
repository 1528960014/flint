//! Manual context compaction and its cancel/commit boundary.

use super::runtime_ports::runtime_port_error_preserving_message;
use super::ConversationCoordinator;
use crate::agentic::core::{Message, SessionState};
use crate::agentic::events::{AgenticEvent, EventPriority, EventQueue};
use crate::agentic::execution::{
    prepare_compression_cancellable, ContextCompactionOutcome, ExecutionContext, ExecutionEngine,
    ManualCompactionCommitGate,
};
use crate::agentic::session::SessionManager;
use crate::agentic::tools::ToolRuntimeRestrictions;
use crate::agentic::WorkspaceBinding;
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use dashmap::DashMap;
use openbitfun_runtime_ports::{DelegationPolicy, RemoteExecPort, TerminalPort};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

const MANUAL_COMPACTION_COMMAND: &str = "/compact";

const CONTEXT_COMPRESSION_TOOL_NAME: &str = "ContextCompression";

pub(super) struct ManualCompactionTask {
    pub(super) turn_id: String,
    pub(super) completion: oneshot::Receiver<OpenBitFunResult<()>>,
}

struct ManualCompactionControlGuard {
    execution_engine: Arc<ExecutionEngine>,
    controls: Arc<DashMap<String, Arc<ManualCompactionCommitGate>>>,
    turn_id: String,
}

impl Drop for ManualCompactionControlGuard {
    fn drop(&mut self) {
        self.controls.remove(&self.turn_id);
        let execution_engine = Arc::clone(&self.execution_engine);
        let turn_id = self.turn_id.clone();
        tokio::spawn(async move {
            execution_engine.cleanup_cancel_token(&turn_id).await;
        });
    }
}

impl ConversationCoordinator {
    pub(super) fn manual_compaction_metadata() -> serde_json::Value {
        serde_json::json!({
            "kind": "manual_compaction",
            "command": MANUAL_COMPACTION_COMMAND,
        })
    }

    pub(super) fn build_manual_compaction_round_completed(
        turn_id: &str,
        outcome: &ContextCompactionOutcome,
        context_window: Option<usize>,
    ) -> crate::service::session::ModelRoundData {
        use crate::service::session::{ModelRoundData, ToolCallData, ToolItemData, ToolResultData};

        let completed_at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        let started_at = completed_at.saturating_sub(outcome.duration_ms);

        ModelRoundData {
            id: format!("{}-manual-compaction-round", turn_id),
            turn_id: turn_id.to_string(),
            round_index: 0,
            round_group_id: None,
            timestamp: started_at,
            text_items: Vec::new(),
            tool_items: vec![ToolItemData {
                id: outcome.compression_id.clone(),
                tool_name: CONTEXT_COMPRESSION_TOOL_NAME.to_string(),
                tool_call: ToolCallData {
                    input: serde_json::json!({
                        "trigger": "manual",
                        "tokens_before": outcome.tokens_before,
                        "context_window": context_window,
                    }),
                    id: outcome.compression_id.clone(),
                },
                tool_result: Some(ToolResultData {
                    result: serde_json::json!({
                        "compression_count": outcome.compression_count,
                        "tokens_before": outcome.tokens_before,
                        "tokens_after": outcome.tokens_after,
                        "compression_ratio": outcome.compression_ratio,
                        "duration": outcome.duration_ms,
                        "applied": outcome.applied,
                        "has_summary": outcome.has_summary,
                        "summary_source": outcome.summary_source,
                    }),
                    success: true,
                    result_for_assistant: None,
                    image_attachments: None,
                    error: None,
                    duration_ms: Some(outcome.duration_ms),
                }),
                ai_intent: None,
                start_time: started_at,
                end_time: Some(completed_at),
                duration_ms: Some(outcome.duration_ms),
                order_index: Some(0),
                is_subagent_item: None,
                parent_task_tool_id: None,
                subagent_session_id: None,
                subagent_dialog_turn_id: None,
                attempt_id: None,
                attempt_index: None,
                subagent_model_id: None,
                subagent_model_display_name: None,
                status: Some("completed".to_string()),
                interruption_reason: None,
                queue_wait_ms: None,
                preflight_ms: None,
                confirmation_wait_ms: None,
                execution_ms: Some(outcome.duration_ms),
            }],
            thinking_items: Vec::new(),
            start_time: started_at,
            end_time: Some(completed_at),
            duration_ms: Some(outcome.duration_ms),
            provider_id: None,
            model_config_id: None,
            effective_model_name: None,
            routing: None,
            first_chunk_ms: None,
            first_visible_output_ms: None,
            stream_duration_ms: None,
            ttft_ms: None,
            attempt_count: None,
            attempt_diagnostics: vec![],
            failure_category: None,
            token_details: None,
            status: "completed".to_string(),
        }
    }

    pub(super) fn build_manual_compaction_round_failed(
        turn_id: &str,
        compression_id: String,
        error: &str,
        context_window: Option<usize>,
    ) -> crate::service::session::ModelRoundData {
        use crate::service::session::{ModelRoundData, ToolCallData, ToolItemData, ToolResultData};

        let timestamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;

        ModelRoundData {
            id: format!("{}-manual-compaction-round", turn_id),
            turn_id: turn_id.to_string(),
            round_index: 0,
            round_group_id: None,
            timestamp,
            text_items: Vec::new(),
            tool_items: vec![ToolItemData {
                id: compression_id.clone(),
                tool_name: CONTEXT_COMPRESSION_TOOL_NAME.to_string(),
                tool_call: ToolCallData {
                    input: serde_json::json!({
                        "trigger": "manual",
                        "context_window": context_window,
                        "summary_source": "none",
                    }),
                    id: compression_id,
                },
                tool_result: Some(ToolResultData {
                    result: serde_json::json!({ "error": error }),
                    success: false,
                    result_for_assistant: None,
                    image_attachments: None,
                    error: Some(error.to_string()),
                    duration_ms: None,
                }),
                ai_intent: None,
                start_time: timestamp,
                end_time: Some(timestamp),
                duration_ms: Some(0),
                order_index: Some(0),
                is_subagent_item: None,
                parent_task_tool_id: None,
                subagent_session_id: None,
                subagent_dialog_turn_id: None,
                attempt_id: None,
                attempt_index: None,
                subagent_model_id: None,
                subagent_model_display_name: None,
                status: Some("error".to_string()),
                interruption_reason: None,
                queue_wait_ms: None,
                preflight_ms: None,
                confirmation_wait_ms: None,
                execution_ms: None,
            }],
            thinking_items: Vec::new(),
            start_time: timestamp,
            end_time: Some(timestamp),
            duration_ms: Some(0),
            provider_id: None,
            model_config_id: None,
            effective_model_name: None,
            routing: None,
            first_chunk_ms: None,
            first_visible_output_ms: None,
            stream_duration_ms: None,
            ttft_ms: None,
            attempt_count: None,
            attempt_diagnostics: vec![],
            failure_category: Some("context_compression".to_string()),
            token_details: None,
            status: "error".to_string(),
        }
    }

    pub(super) async fn start_manual_compaction_task(
        &self,
        session_id: String,
        requested_turn_id: Option<String>,
    ) -> OpenBitFunResult<ManualCompactionTask> {
        openbitfun_core_types::validate_session_id(&session_id)
            .map_err(OpenBitFunError::Validation)?;
        if requested_turn_id
            .as_deref()
            .is_some_and(|turn_id| turn_id.trim().is_empty())
        {
            return Err(OpenBitFunError::Validation(
                "Manual compaction turn_id must not be empty".to_string(),
            ));
        }
        let mutation_guard = self
            .session_manager
            .acquire_session_mutation(&session_id)
            .await?;
        let initial_session = self
            .session_manager
            .get_session(&session_id)
            .ok_or_else(|| {
                OpenBitFunError::NotFound(format!("Session not found: {}", session_id))
            })?;
        match &initial_session.state {
            SessionState::Idle => {}
            SessionState::Processing {
                current_turn_id,
                phase,
            } => {
                return Err(OpenBitFunError::Validation(format!(
                    "Session is still processing: current_turn_id={}, phase={:?}",
                    current_turn_id, phase
                )));
            }
            SessionState::Error { error, .. } => {
                return Err(OpenBitFunError::Validation(format!(
                    "Session must be idle before manual compaction: {}",
                    error
                )));
            }
        }

        let context_messages = self
            .session_manager
            .get_context_messages(&session_id)
            .await?;
        if context_messages.is_empty() && !initial_session.dialog_turn_ids.is_empty() {
            return Err(OpenBitFunError::Validation(format!(
                "Session context is not loaded; restore the session before manual compaction: {session_id}"
            )));
        }

        let manual_workspace = Self::build_workspace_binding(&initial_session.config).await;
        let primary_agent_binding = Self::resolve_session_agent_for_turn(
            &initial_session,
            &initial_session.agent_type,
            &manual_workspace,
        )
        .await?;
        let runtime_agent_type = primary_agent_binding.runtime_agent_key;
        let external_agent_generation_lease = primary_agent_binding.lease;

        self.commit_session_revert_before_persisted_turn_locked(&session_id, "Manual compaction")
            .await?;
        let user_message_metadata = Some(Self::manual_compaction_metadata());
        let turn_id = self
            .session_manager
            .start_maintenance_turn_locked(
                &session_id,
                MANUAL_COMPACTION_COMMAND.to_string(),
                requested_turn_id,
                user_message_metadata.clone(),
            )
            .await?;
        drop(mutation_guard);
        // Once the maintenance turn owns Processing, competing dialog turns
        // can no longer mutate context. Capture the authoritative context only
        // after that atomic admission so a just-completed turn cannot be lost.
        let context_messages = self
            .session_manager
            .get_context_messages(&session_id)
            .await?;
        let session = self
            .session_manager
            .get_session(&session_id)
            .ok_or_else(|| {
                OpenBitFunError::NotFound(format!("Session not found: {}", session_id))
            })?;
        let turn_index = session.dialog_turn_ids.len().saturating_sub(1);

        let execution_lease = self.register_session_execution(&session_id);
        let settlement = self
            .turn_settlements
            .register_accepted(session_id.clone(), turn_id.clone());
        let cancellation_token = CancellationToken::new();
        self.execution_engine
            .register_cancel_token(&turn_id, cancellation_token.clone());
        let commit_gate = Arc::new(ManualCompactionCommitGate::planning());
        self.manual_compaction_controls
            .insert(turn_id.clone(), Arc::clone(&commit_gate));
        let control_guard = ManualCompactionControlGuard {
            execution_engine: Arc::clone(&self.execution_engine),
            controls: Arc::clone(&self.manual_compaction_controls),
            turn_id: turn_id.clone(),
        };

        self.emit_event(AgenticEvent::DialogTurnStarted {
            session_id: session_id.clone(),
            turn_id: turn_id.clone(),
            turn_index,
            user_input: MANUAL_COMPACTION_COMMAND.to_string(),
            original_user_input: None,
            user_message_metadata: user_message_metadata.clone(),
            session_binding: self.session_manager.session_workspace_binding(&session_id),
        })
        .await;

        let session_manager = Arc::clone(&self.session_manager);
        let execution_engine = Arc::clone(&self.execution_engine);
        let event_queue = Arc::clone(&self.event_queue);
        let terminal_port = self.terminal_port();
        let remote_exec_port = self.remote_exec_port();
        let session_id_for_task = session_id.clone();
        let turn_id_for_task = turn_id.clone();
        let (completion_tx, completion) = oneshot::channel();

        tokio::spawn(async move {
            let _execution_lease = execution_lease;
            let _external_agent_generation_lease = external_agent_generation_lease;
            let _settlement = settlement;
            let _control_guard = control_guard;
            let result = Self::execute_manual_compaction_task(
                session_manager,
                execution_engine,
                event_queue,
                context_messages,
                session_id_for_task,
                turn_id_for_task,
                turn_index,
                runtime_agent_type,
                manual_workspace,
                terminal_port,
                remote_exec_port,
                cancellation_token,
                commit_gate,
            )
            .await;
            let _ = completion_tx.send(result);
        });

        Ok(ManualCompactionTask {
            turn_id,
            completion,
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn finalize_manual_compaction_success(
        session_manager: &SessionManager,
        event_queue: &EventQueue,
        session_id: &str,
        turn_id: &str,
        outcome: &ContextCompactionOutcome,
        context_window: Option<usize>,
    ) -> OpenBitFunResult<()> {
        let model_round =
            Self::build_manual_compaction_round_completed(turn_id, outcome, context_window);
        let turn_persistence = session_manager
            .complete_maintenance_turn(
                session_id,
                turn_id,
                vec![model_round.clone()],
                outcome.duration_ms,
            )
            .await;
        let idle_persistence = session_manager
            .update_session_state_for_turn_if_processing(session_id, turn_id, SessionState::Idle)
            .await;

        let finalization_error = match (turn_persistence, idle_persistence) {
            (Ok(()), Ok(true)) => None,
            (Ok(()), Ok(false)) => Some(OpenBitFunError::Session(format!(
                "Manual compaction was applied, but turn ownership changed before finalization: session_id={session_id}, turn_id={turn_id}"
            ))),
            (Err(turn_error), Ok(_)) => Some(OpenBitFunError::Session(format!(
                "Manual compaction was applied, but the completed turn could not be persisted: {turn_error}"
            ))),
            (Ok(()), Err(state_error)) => Some(OpenBitFunError::Session(format!(
                "Manual compaction was applied, but the idle session state could not be persisted: {state_error}"
            ))),
            (Err(turn_error), Err(state_error)) => Some(OpenBitFunError::Session(format!(
                "Manual compaction was applied, but turn and idle-state persistence failed: turn_error={turn_error}; state_error={state_error}"
            ))),
        };

        if let Some(error) = finalization_error {
            // Preserve the applied tool payload if a transient storage failure
            // allows this best-effort retry to succeed. The turn itself remains
            // failed because its terminal durability was not guaranteed.
            let _ = session_manager
                .fail_maintenance_turn(session_id, turn_id, error.to_string(), vec![model_round])
                .await;
            let _ = event_queue
                .enqueue(
                    AgenticEvent::DialogTurnFailed {
                        session_id: session_id.to_string(),
                        turn_id: turn_id.to_string(),
                        error: error.to_string(),
                        error_category: Some(error.error_category()),
                        error_detail: Some(error.error_detail()),
                    },
                    Some(EventPriority::High),
                )
                .await;
            return Err(error);
        }

        let _ = event_queue
            .enqueue(
                AgenticEvent::DialogTurnCompleted {
                    session_id: session_id.to_string(),
                    turn_id: turn_id.to_string(),
                    total_rounds: 1,
                    total_tools: 1,
                    duration_ms: outcome.duration_ms,
                    partial_recovery_reason: None,
                    success: Some(true),
                    finish_reason: Some("complete".to_string()),
                    has_final_response: Some(true),
                    background_delivery: None,
                },
                Some(EventPriority::Normal),
            )
            .await;

        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn execute_manual_compaction_task(
        session_manager: Arc<SessionManager>,
        execution_engine: Arc<ExecutionEngine>,
        event_queue: Arc<EventQueue>,
        context_messages: Vec<Message>,
        session_id: String,
        turn_id: String,
        turn_index: usize,
        runtime_agent_type: String,
        manual_workspace: Option<WorkspaceBinding>,
        terminal_port: Option<Arc<dyn TerminalPort>>,
        remote_exec_port: Option<Arc<dyn RemoteExecPort>>,
        cancellation_token: CancellationToken,
        commit_gate: Arc<ManualCompactionCommitGate>,
    ) -> OpenBitFunResult<()> {
        let compression_id = format!("compression_{}", uuid::Uuid::new_v4());
        let mut context_window = None;
        // Preparation and compaction embed the full model/tool-catalog future.
        // Keep that state on the heap instead of duplicating it through this
        // task and its callers: even a pre-cancelled turn must enter the poll
        // stack frame before it can observe cancellation.
        let result = Box::pin(async {
            let manual_execution_context =
                prepare_compression_cancellable(&cancellation_token, async {
                    let manual_workspace_services =
                        Self::build_workspace_services(&manual_workspace).await?;
                    Ok(ExecutionContext {
                        session_id: session_id.clone(),
                        dialog_turn_id: turn_id.clone(),
                        turn_index,
                        agent_type: runtime_agent_type,
                        workspace: manual_workspace,
                        context: HashMap::from([(
                            "cancel_lifecycle_owner".to_string(),
                            "coordinator".to_string(),
                        )]),
                        subagent_parent_info: None,
                        permission_delegation: None,
                        permission_runtime_ceiling: None,
                        delegation_policy: DelegationPolicy::top_level(),
                        runtime_tool_restrictions: ToolRuntimeRestrictions::default(),
                        execution_budget_limits: None,
                        workspace_services: manual_workspace_services,
                        terminal_port,
                        remote_exec_port,
                        round_injection: None,
                        emit_lifecycle_events: false,
                        recover_partial_on_cancel: false,
                    })
                })
                .await?;
            execution_engine
                .compact_session_context(
                    session_id.clone(),
                    turn_id.clone(),
                    compression_id.clone(),
                    manual_execution_context,
                    context_messages,
                    "manual",
                    cancellation_token,
                    commit_gate,
                    &mut context_window,
                )
                .await
        })
        .await;
        match result {
            Ok(outcome) => {
                Self::finalize_manual_compaction_success(
                    session_manager.as_ref(),
                    event_queue.as_ref(),
                    &session_id,
                    &turn_id,
                    &outcome,
                    context_window,
                )
                .await
            }
            Err(err @ OpenBitFunError::Cancelled(_)) => {
                let error_text = err.to_string();
                let model_round = Self::build_manual_compaction_round_failed(
                    &turn_id,
                    compression_id.clone(),
                    &error_text,
                    context_window,
                );
                let _ = session_manager
                    .fail_maintenance_turn(&session_id, &turn_id, error_text, vec![model_round])
                    .await;
                Self::persist_cancelled_dialog_turn(
                    event_queue.as_ref(),
                    session_manager.as_ref(),
                    None,
                    &session_id,
                    &turn_id,
                    true,
                )
                .await;
                Err(err)
            }
            Err(err) => {
                let error_text = err.to_string();
                let model_round = Self::build_manual_compaction_round_failed(
                    &turn_id,
                    compression_id.clone(),
                    &error_text,
                    context_window,
                );
                let _ = session_manager
                    .fail_maintenance_turn(
                        &session_id,
                        &turn_id,
                        error_text.clone(),
                        vec![model_round],
                    )
                    .await;
                let _ = session_manager
                    .update_session_state_for_turn_if_processing(
                        &session_id,
                        &turn_id,
                        SessionState::Idle,
                    )
                    .await;
                let _ = event_queue
                    .enqueue(
                        AgenticEvent::DialogTurnFailed {
                            session_id,
                            turn_id,
                            error: error_text.clone(),
                            error_category: Some(err.error_category()),
                            error_detail: Some(err.error_detail()),
                        },
                        Some(EventPriority::Normal),
                    )
                    .await;
                Err(err)
            }
        }
    }

    /// Compact the active session context through the same owned maintenance
    /// task used by Agent Runtime callers, then await its terminal result for
    /// the existing Desktop compatibility API.
    pub async fn compact_session_manually(&self, session_id: String) -> OpenBitFunResult<()> {
        let task = self.start_manual_compaction_task(session_id, None).await?;
        task.completion.await.map_err(|_| {
            OpenBitFunError::Service(format!(
                "Manual compaction task ended without a terminal result: {}",
                task.turn_id
            ))
        })?
    }

    /// Start a manual compaction bound to a caller-supplied turn id without
    /// awaiting completion. The caller observes the outcome through the
    /// turn's DialogTurn/ContextCompression events.
    pub async fn start_manual_compaction_turn(
        &self,
        session_id: String,
        turn_id: String,
    ) -> OpenBitFunResult<()> {
        self.start_manual_compaction_task(session_id, Some(turn_id))
            .await
            .map(|_task| ())
    }

    /// Start a manual compaction and return once the maintenance turn has been
    /// admitted. The compaction model request and context commit continue in
    /// the detached task; callers observe completion through the normal
    /// DialogTurn/ContextCompression events.
    pub async fn start_manual_compaction_detached(
        &self,
        session_id: String,
        requested_turn_id: Option<String>,
    ) -> OpenBitFunResult<String> {
        let task = self
            .start_manual_compaction_task(session_id, requested_turn_id)
            .await?;
        let turn_id = task.turn_id.clone();
        drop(task.completion);
        Ok(turn_id)
    }
}

#[async_trait::async_trait]
impl openbitfun_runtime_ports::AgentSessionCompactionPort for ConversationCoordinator {
    async fn start_session_compaction(
        &self,
        request: openbitfun_runtime_ports::AgentSessionCompactionRequest,
    ) -> openbitfun_runtime_ports::PortResult<openbitfun_runtime_ports::AgentSessionCompactionResult>
    {
        let session_id = request.session_id;
        let task = self
            .start_manual_compaction_task(session_id.clone(), Some(request.turn_id))
            .await
            .map_err(runtime_port_error_preserving_message)?;
        let turn_id = task.turn_id.clone();
        drop(task.completion);
        Ok(openbitfun_runtime_ports::AgentSessionCompactionResult {
            session_id,
            turn_id,
        })
    }
}
