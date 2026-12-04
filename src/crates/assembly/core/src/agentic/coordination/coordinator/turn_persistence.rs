//! Turn settlement, terminal persistence, and workspace finalization.

use super::super::turn_outcome::TurnOutcome;
use super::session_lifecycle::new_session_memory_mode_from_global_config;
use super::turn_cancellation::{
    commit_interrupted_turn_intent, turn_stop_key, InterruptedTurnIntentState,
};
use super::{get_global_coordinator, ConversationCoordinator};
use crate::agentic::core::{Message, MessageContent, SessionKind, SessionState, TurnStats};
use crate::agentic::events::{AgenticEvent, EventPriority, EventQueue};
use crate::agentic::execution::ExecutionResult;
use crate::agentic::session::SessionManager;
use crate::util::errors::OpenBitFunError;
use dashmap::DashMap;
use log::{debug, error, info, warn};
use openbitfun_runtime_ports::{AgentTurnSettlementResult, AgentTurnSettlementStatus};
use tokio::sync::mpsc;

impl ConversationCoordinator {
    /// Safety-net persistence for a Turn that has no record at all. Rich native
    /// completion is committed separately from the Runtime generation journal;
    /// streaming frontend checkpoints may add display metadata but are not the
    /// authority for terminal text. This fallback therefore never overwrites
    /// an existing record, which could be either a projected checkpoint or the
    /// completed Runtime record.
    async fn finalize_turn_in_workspace(
        session_id: &str,
        turn_id: &str,
        turn_index: usize,
        agent_type: &str,
        user_input: &str,
        workspace_path: &str,
        // Pre-resolved on-disk session storage path (mirror dir for remote workspaces).
        // When present we use it directly so we never re-resolve without remote SSH info
        // (which would slugify a raw remote POSIX path under `~/.openbitfun/projects/`).
        resolved_session_storage_path: Option<&std::path::Path>,
        status: crate::service::session::TurnStatus,
        user_message_metadata: Option<serde_json::Value>,
    ) {
        use crate::agentic::persistence::PersistenceManager;
        use crate::infrastructure::PathManager;
        use crate::service::session::{
            DialogTurnData, SessionMetadata, SessionStatus, UserMessageData,
        };

        let path_manager = match PathManager::new() {
            Ok(pm) => std::sync::Arc::new(pm),
            Err(_) => return,
        };

        let workspace_path_buf = match resolved_session_storage_path {
            Some(p) => p.to_path_buf(),
            None => std::path::PathBuf::from(workspace_path),
        };
        let persistence_manager = match PersistenceManager::new(path_manager) {
            Ok(manager) => manager,
            Err(_) => return,
        };

        if let Ok(Some(_existing)) = persistence_manager
            .load_dialog_turn(&workspace_path_buf, session_id, turn_index)
            .await
        {
            return;
        }

        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;

        if let Ok(None) = persistence_manager
            .load_session_metadata(&workspace_path_buf, session_id)
            .await
        {
            let memory_mode = new_session_memory_mode_from_global_config().await;
            let metadata = SessionMetadata {
                workspace_id: None,
                project_workspace_id: None,
                session_id: session_id.to_string(),
                session_name: "Recovered Session".to_string(),
                agent_type: "Standard".to_string(),
                last_user_dialog_agent_type: None,
                last_submitted_agent_type: None,
                created_by: None,
                session_kind: SessionKind::Standard,
                memory_mode,
                model_name: "default".to_string(),
                created_at: now_ms,
                last_active_at: now_ms,
                last_finished_at: None,
                turn_count: 0,
                message_count: 0,
                tool_call_count: 0,
                status: SessionStatus::Active,
                terminal_session_id: None,
                snapshot_session_id: None,
                tags: Vec::new(),
                custom_metadata: None,
                current_context_usage: None,
                relationship: None,
                todos: None,
                review_action_state: None,
                deep_review_run_manifest: None,
                review_target_evidence: None,
                deep_review_cache: None,
                workspace_path: Some(workspace_path.to_string()),
                project_workspace_path: Some(workspace_path.to_string()),
                execution_target: None,
                workspace_hostname: None,
                unread_completion: None,
                needs_user_attention: None,
                last_turn: None,
            };
            if let Err(e) = persistence_manager
                .create_session_metadata_if_absent(&workspace_path_buf, &metadata)
                .await
            {
                warn!(
                    "Failed to create fallback session metadata during turn finalization: session_id={}, error={}",
                    session_id, e
                );
                // Do not return: on read-only or transient IO errors we still try to persist the
                // minimal dialog turn so local/remote UI history is not silently empty.
            }
        }

        let mut turn_data = DialogTurnData::new(
            turn_id.to_string(),
            turn_index,
            session_id.to_string(),
            UserMessageData {
                id: format!("{}-user", turn_id),
                content: user_input.to_string(),
                timestamp: now_ms,
                metadata: user_message_metadata,
            },
        );
        turn_data.agent_type = Some(agent_type.to_string());
        turn_data.status = status;
        turn_data.end_time = Some(now_ms);
        turn_data.duration_ms = Some(now_ms.saturating_sub(turn_data.start_time));

        if let Err(e) = persistence_manager
            .save_dialog_turn(&workspace_path_buf, &turn_data)
            .await
        {
            warn!(
                "Failed to finalize turn in workspace: session_id={}, turn_index={}, error={}",
                session_id, turn_index, e
            );
        }
    }

    pub(super) async fn persist_completed_dialog_turn(
        event_queue: &EventQueue,
        session_manager: &SessionManager,
        scheduler_notify_tx: Option<&mpsc::UnboundedSender<(String, TurnOutcome)>>,
        session_id: &str,
        turn_id: &str,
        execution_result: &ExecutionResult,
        recovery_generation: Option<u32>,
    ) -> (crate::service::session::TurnStatus, String) {
        let final_response = match &execution_result.final_message.content {
            MessageContent::Text(text) => text.clone(),
            MessageContent::Mixed { text, .. } => text.clone(),
            _ => String::new(),
        };

        info!(
            "Dialog turn completed: session={}, turn={}, rounds={}",
            session_id, turn_id, execution_result.total_rounds
        );

        let stats = TurnStats {
            total_rounds: execution_result.total_rounds,
            total_tools: execution_result.total_tools,
            total_tokens: 0,
            duration_ms: execution_result.duration_ms,
        };
        let persistence_result = match recovery_generation {
            Some(execution_generation) => {
                session_manager
                    .complete_recovered_dialog_turn(
                        session_id,
                        turn_id,
                        execution_generation,
                        final_response.clone(),
                        &execution_result.new_messages,
                        stats,
                        Some(execution_result.effective_finish_reason.clone()),
                        Some(execution_result.has_final_response),
                    )
                    .await
            }
            None => {
                session_manager
                    .complete_dialog_turn(
                        session_id,
                        turn_id,
                        final_response.clone(),
                        &execution_result.new_messages,
                        stats,
                        Some(execution_result.effective_finish_reason.clone()),
                        Some(execution_result.has_final_response),
                    )
                    .await
            }
        };
        let persistence_succeeded = persistence_result.is_ok();
        if let Err(error) = persistence_result {
            error!(
                "Failed to complete dialog turn: session_id={}, turn_id={}, error={}",
                session_id, turn_id, error
            );
            if recovery_generation.is_some() {
                // A recovered generation is Runtime-owned. Never acknowledge
                // completion when its authoritative Turn payload was not made
                // durable; put the same generation back behind the recovery
                // gate so the user can retry without losing its prior rounds.
                let status = Self::persist_interrupted_dialog_turn(
                    event_queue,
                    session_manager,
                    scheduler_notify_tx,
                    session_id,
                    turn_id,
                    &execution_result.new_messages,
                    None,
                )
                .await;
                return (status, String::new());
            }
        }

        if persistence_succeeded {
            let quiet_completion = execution_result.effective_finish_reason == "background_quiet"
                && session_manager
                    .background_delivery_for_turn(session_id, turn_id)
                    .await
                    .ok()
                    .flatten()
                    .is_some();
            let status = if execution_result.success
                && (execution_result.has_final_response
                    || execution_result.effective_finish_reason == "user_steering"
                    || quiet_completion)
            {
                AgentTurnSettlementStatus::Completed
            } else {
                AgentTurnSettlementStatus::Failed
            };
            session_manager.record_turn_settlement_result(
                session_id,
                turn_id,
                AgentTurnSettlementResult {
                    status,
                    final_response: (status == AgentTurnSettlementStatus::Completed
                        && execution_result.has_final_response)
                        .then_some(final_response.clone()),
                    finish_reason: Some(execution_result.effective_finish_reason.clone()),
                },
            );
        }

        if recovery_generation.is_some() {
            if let Some(budget) = execution_result.budget_stop {
                let _ = event_queue
                    .enqueue(
                        AgenticEvent::TurnBudgetStopped {
                            session_id: session_id.to_string(),
                            turn_id: turn_id.to_string(),
                            budget,
                        },
                        Some(EventPriority::High),
                    )
                    .await;
            }
            if let Err(error) = event_queue
                .enqueue(
                    AgenticEvent::DialogTurnCompleted {
                        session_id: session_id.to_string(),
                        turn_id: turn_id.to_string(),
                        total_rounds: execution_result.total_rounds,
                        total_tools: execution_result.total_tools,
                        duration_ms: execution_result.duration_ms,
                        partial_recovery_reason: execution_result.partial_recovery_reason.clone(),
                        success: Some(execution_result.success),
                        finish_reason: Some(execution_result.effective_finish_reason.clone()),
                        has_final_response: Some(execution_result.has_final_response),
                        background_delivery: session_manager
                            .background_delivery_for_turn(session_id, turn_id)
                            .await
                            .ok()
                            .flatten(),
                    },
                    None,
                )
                .await
            {
                error!(
                    "Failed to emit recovered DialogTurnCompleted event: session_id={}, turn_id={}, error={}",
                    session_id, turn_id, error
                );
            }
        }

        if persistence_succeeded && session_manager.should_persist_session_id(session_id) {
            // Terminal chunks are a low-latency projection; this later event
            // is the durable fence. Remote controllers use it to replace an
            // equal-count partial assistant message with the completed
            // persisted transcript instead of assuming message count is a
            // content revision.
            if let Err(error) = event_queue
                .enqueue(
                    AgenticEvent::SessionHistoryChanged {
                        session_id: session_id.to_string(),
                        settled_turn_id: Some(turn_id.to_string()),
                    },
                    Some(EventPriority::Normal),
                )
                .await
            {
                error!(
                    "Failed to emit completed session history change: session_id={}, turn_id={}, error={}",
                    session_id, turn_id, error
                );
            }
        }

        match session_manager
            .update_session_state_for_turn_if_processing(session_id, turn_id, SessionState::Idle)
            .await
        {
            Ok(true) => {}
            Ok(false) => {
                debug!(
                    "Skipped setting session Idle after completion for stale turn: session_id={}, turn_id={}",
                    session_id, turn_id
                );
            }
            Err(error) => {
                error!(
                    "Failed to set session state to Idle after completion: session_id={}, turn_id={}, error={}",
                    session_id, turn_id, error
                );
            }
        }

        if let Some(tx) = scheduler_notify_tx {
            let outcome = if let Some(stop) = execution_result.budget_stop {
                TurnOutcome::Failed {
                    turn_id: turn_id.to_string(),
                    error: format!("{}: {final_response}", stop.reason()),
                }
            } else {
                TurnOutcome::Completed {
                    turn_id: turn_id.to_string(),
                    final_response: final_response.clone(),
                }
            };
            if let Err(error) = tx.send((session_id.to_string(), outcome)) {
                error!(
                    "Failed to notify scheduler of turn completion: session_id={}, turn_id={}, error={}",
                    session_id, turn_id, error
                );
            }
        }

        (
            crate::service::session::TurnStatus::Completed,
            final_response,
        )
    }

    pub(super) async fn persist_cancelled_dialog_turn(
        event_queue: &EventQueue,
        session_manager: &SessionManager,
        scheduler_notify_tx: Option<&mpsc::UnboundedSender<(String, TurnOutcome)>>,
        session_id: &str,
        turn_id: &str,
        emit_lifecycle_events: bool,
    ) -> crate::service::session::TurnStatus {
        Self::persist_cancelled_dialog_turn_with_messages(
            event_queue,
            session_manager,
            scheduler_notify_tx,
            session_id,
            turn_id,
            emit_lifecycle_events,
            &[],
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn report_terminal_persistence_failure(
        event_queue: &EventQueue,
        session_manager: &SessionManager,
        scheduler_notify_tx: Option<&mpsc::UnboundedSender<(String, TurnOutcome)>>,
        session_id: &str,
        turn_id: &str,
        terminal_kind: &str,
        persistence_error: &OpenBitFunError,
        emit_lifecycle_events: bool,
    ) -> crate::service::session::TurnStatus {
        let error = OpenBitFunError::OutcomeUnknown(format!(
            "Failed to persist authoritative {terminal_kind} outcome: session_id={session_id}, turn_id={turn_id}; {persistence_error}"
        ));
        let error_text = error.to_string();
        error!("{error_text}");

        if emit_lifecycle_events {
            if let Err(queue_error) = event_queue
                .enqueue(
                    AgenticEvent::DialogTurnFailed {
                        session_id: session_id.to_string(),
                        turn_id: turn_id.to_string(),
                        error: error_text.clone(),
                        error_category: Some(error.error_category()),
                        error_detail: Some(error.error_detail()),
                    },
                    Some(EventPriority::Critical),
                )
                .await
            {
                error!(
                    "Failed to emit terminal persistence failure: session_id={}, turn_id={}, error={}",
                    session_id, turn_id, queue_error
                );
            }
        }

        if let Err(state_error) = session_manager
            .update_session_state_for_turn_if_processing(
                session_id,
                turn_id,
                SessionState::Error {
                    error: error_text.clone(),
                    recoverable: true,
                },
            )
            .await
        {
            error!(
                "Failed to set Session Error after terminal persistence failure: session_id={}, turn_id={}, error={}",
                session_id, turn_id, state_error
            );
        }

        if let Some(tx) = scheduler_notify_tx {
            if let Err(notify_error) = tx.send((
                session_id.to_string(),
                TurnOutcome::Failed {
                    turn_id: turn_id.to_string(),
                    error: error_text,
                },
            )) {
                error!(
                    "Failed to notify scheduler of terminal persistence failure: session_id={}, turn_id={}, error={}",
                    session_id, turn_id, notify_error
                );
            }
        }

        crate::service::session::TurnStatus::Error
    }

    pub(super) async fn persist_cancelled_dialog_turn_with_messages(
        event_queue: &EventQueue,
        session_manager: &SessionManager,
        scheduler_notify_tx: Option<&mpsc::UnboundedSender<(String, TurnOutcome)>>,
        session_id: &str,
        turn_id: &str,
        emit_lifecycle_events: bool,
        generation_messages: &[Message],
    ) -> crate::service::session::TurnStatus {
        Self::persist_cancelled_dialog_turn_with_messages_and_policy(
            event_queue,
            session_manager,
            scheduler_notify_tx,
            session_id,
            turn_id,
            emit_lifecycle_events,
            generation_messages,
            false,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn persist_cancelled_dialog_turn_with_messages_and_policy(
        event_queue: &EventQueue,
        session_manager: &SessionManager,
        scheduler_notify_tx: Option<&mpsc::UnboundedSender<(String, TurnOutcome)>>,
        session_id: &str,
        turn_id: &str,
        emit_lifecycle_events: bool,
        generation_messages: &[Message],
        preserve_recovery_on_persist_failure: bool,
    ) -> crate::service::session::TurnStatus {
        info!(
            "Dialog turn cancelled: session={}, turn={}",
            session_id, turn_id
        );

        if let Err(error) = session_manager
            .cancel_dialog_turn_with_messages(session_id, turn_id, generation_messages)
            .await
        {
            error!(
                "Failed to cancel dialog turn in persistence: session_id={}, turn_id={}, error={}",
                session_id, turn_id, error
            );
            if preserve_recovery_on_persist_failure {
                return Box::pin(Self::persist_interrupted_dialog_turn(
                    event_queue,
                    session_manager,
                    scheduler_notify_tx,
                    session_id,
                    turn_id,
                    generation_messages,
                    None,
                ))
                .await;
            }
            return Self::report_terminal_persistence_failure(
                event_queue,
                session_manager,
                scheduler_notify_tx,
                session_id,
                turn_id,
                "cancelled",
                &error,
                emit_lifecycle_events,
            )
            .await;
        }

        if emit_lifecycle_events {
            if let Err(error) = event_queue
                .enqueue(
                    AgenticEvent::DialogTurnCancelled {
                        session_id: session_id.to_string(),
                        turn_id: turn_id.to_string(),
                    },
                    Some(EventPriority::Critical),
                )
                .await
            {
                error!(
                    "Failed to emit DialogTurnCancelled event: session_id={}, turn_id={}, error={}",
                    session_id, turn_id, error
                );
            }
        }

        session_manager.record_turn_settlement_result(
            session_id,
            turn_id,
            AgentTurnSettlementResult {
                status: AgentTurnSettlementStatus::Cancelled,
                final_response: None,
                finish_reason: Some("cancelled".to_string()),
            },
        );

        match session_manager
            .update_session_state_for_turn_if_processing(session_id, turn_id, SessionState::Idle)
            .await
        {
            Ok(true) => {}
            Ok(false) => {
                debug!(
                    "Skipped setting session Idle after cancellation for stale turn: session_id={}, turn_id={}",
                    session_id, turn_id
                );
            }
            Err(error) => {
                error!(
                    "Failed to set session state to Idle after cancellation: session_id={}, turn_id={}, error={}",
                    session_id, turn_id, error
                );
            }
        }

        if let Some(tx) = scheduler_notify_tx {
            if let Err(error) = tx.send((
                session_id.to_string(),
                TurnOutcome::Cancelled {
                    turn_id: turn_id.to_string(),
                },
            )) {
                error!(
                    "Failed to notify scheduler of turn cancellation: session_id={}, turn_id={}, error={}",
                    session_id, turn_id, error
                );
            }
        }

        crate::service::session::TurnStatus::Cancelled
    }

    pub(super) async fn persist_interrupted_dialog_turn(
        event_queue: &EventQueue,
        session_manager: &SessionManager,
        scheduler_notify_tx: Option<&mpsc::UnboundedSender<(String, TurnOutcome)>>,
        session_id: &str,
        turn_id: &str,
        generation_messages: &[Message],
        interruption_intents: Option<&DashMap<String, InterruptedTurnIntentState>>,
    ) -> crate::service::session::TurnStatus {
        info!(
            "Dialog turn interrupted: session={}, turn={}",
            session_id, turn_id
        );
        let recovery = match session_manager
            .mark_dialog_turn_interrupted_with_messages(session_id, turn_id, generation_messages)
            .await
        {
            Ok(recovery) => recovery,
            Err(error) => {
                error!(
                    "Failed to persist recoverable interruption; falling back to cancellation: session_id={}, turn_id={}, error={}",
                    session_id, turn_id, error
                );
                return Self::persist_cancelled_dialog_turn_with_messages(
                    event_queue,
                    session_manager,
                    scheduler_notify_tx,
                    session_id,
                    turn_id,
                    true,
                    generation_messages,
                )
                .await;
            }
        };

        session_manager.record_turn_settlement_result(
            session_id,
            turn_id,
            AgentTurnSettlementResult {
                status: AgentTurnSettlementStatus::Cancelled,
                final_response: None,
                finish_reason: Some("interrupted".to_string()),
            },
        );

        match session_manager
            .update_session_state_for_turn_if_processing(session_id, turn_id, SessionState::Idle)
            .await
        {
            Ok(true) => {}
            Ok(false) => debug!(
                "Interrupted turn no longer owns Processing state: session_id={}, turn_id={}",
                session_id, turn_id
            ),
            Err(error) => error!(
                "Failed to settle interrupted Session as Idle: session_id={}, turn_id={}, error={}",
                session_id, turn_id, error
            ),
        }

        if let Some(interruption_intents) = interruption_intents {
            let key = turn_stop_key(session_id, turn_id);
            if !commit_interrupted_turn_intent(interruption_intents, &key) {
                interruption_intents.remove(&key);
                info!(
                    "Interrupted turn was superseded by hard cancellation before settlement: session_id={}, turn_id={}",
                    session_id, turn_id
                );
                return Self::persist_cancelled_dialog_turn_with_messages_and_policy(
                    event_queue,
                    session_manager,
                    scheduler_notify_tx,
                    session_id,
                    turn_id,
                    true,
                    generation_messages,
                    true,
                )
                .await;
            }
        }

        if let Some(tx) = scheduler_notify_tx {
            if let Err(error) = tx.send((
                session_id.to_string(),
                TurnOutcome::Interrupted {
                    turn_id: turn_id.to_string(),
                    execution_generation: recovery.execution_generation,
                },
            )) {
                error!(
                    "Failed to notify scheduler of turn interruption: session_id={}, turn_id={}, error={}",
                    session_id, turn_id, error
                );
            }
        }

        if let Err(error) = event_queue
            .enqueue_with_guaranteed_legacy_storage(
                AgenticEvent::DialogTurnInterrupted {
                    session_id: session_id.to_string(),
                    turn_id: turn_id.to_string(),
                    execution_generation: recovery.execution_generation,
                    model_id: recovery.model_id.clone(),
                },
                Some(EventPriority::Critical),
            )
            .await
        {
            error!(
                "Failed to emit DialogTurnInterrupted event: session_id={}, turn_id={}, error={}",
                session_id, turn_id, error
            );
        }

        crate::service::session::TurnStatus::Cancelled
    }

    pub(super) async fn persist_failed_dialog_turn(
        event_queue: &EventQueue,
        session_manager: &SessionManager,
        scheduler_notify_tx: Option<&mpsc::UnboundedSender<(String, TurnOutcome)>>,
        session_id: &str,
        turn_id: &str,
        error: &OpenBitFunError,
        emit_lifecycle_events: bool,
    ) -> crate::service::session::TurnStatus {
        Self::persist_failed_dialog_turn_with_messages(
            event_queue,
            session_manager,
            scheduler_notify_tx,
            session_id,
            turn_id,
            error,
            emit_lifecycle_events,
            &[],
            false,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn persist_failed_dialog_turn_with_messages(
        event_queue: &EventQueue,
        session_manager: &SessionManager,
        scheduler_notify_tx: Option<&mpsc::UnboundedSender<(String, TurnOutcome)>>,
        session_id: &str,
        turn_id: &str,
        error: &OpenBitFunError,
        emit_lifecycle_events: bool,
        generation_messages: &[Message],
        preserve_recovery_on_persist_failure: bool,
    ) -> crate::service::session::TurnStatus {
        let error_text = error.to_string();
        let recoverable = !matches!(
            error,
            OpenBitFunError::AIClient(_) | OpenBitFunError::Timeout(_)
        );

        error!("Dialog turn execution failed: {}", error_text);

        if let Err(persist_error) = session_manager
            .fail_dialog_turn_with_messages(
                session_id,
                turn_id,
                error_text.clone(),
                generation_messages,
            )
            .await
        {
            error!(
                "Failed to mark dialog turn as failed: session_id={}, turn_id={}, error={}",
                session_id, turn_id, persist_error
            );
            if preserve_recovery_on_persist_failure {
                return Self::persist_interrupted_dialog_turn(
                    event_queue,
                    session_manager,
                    scheduler_notify_tx,
                    session_id,
                    turn_id,
                    generation_messages,
                    None,
                )
                .await;
            }
            return Self::report_terminal_persistence_failure(
                event_queue,
                session_manager,
                scheduler_notify_tx,
                session_id,
                turn_id,
                "failed",
                &persist_error,
                emit_lifecycle_events,
            )
            .await;
        }

        if emit_lifecycle_events {
            if let Err(queue_error) = event_queue
                .enqueue(
                    AgenticEvent::DialogTurnFailed {
                        session_id: session_id.to_string(),
                        turn_id: turn_id.to_string(),
                        error: error_text.clone(),
                        error_category: Some(error.error_category()),
                        error_detail: Some(error.error_detail()),
                    },
                    Some(EventPriority::Critical),
                )
                .await
            {
                error!(
                    "Failed to emit DialogTurnFailed event: session_id={}, turn_id={}, error={}",
                    session_id, turn_id, queue_error
                );
            }
        }

        session_manager.record_turn_settlement_result(
            session_id,
            turn_id,
            AgentTurnSettlementResult {
                status: AgentTurnSettlementStatus::Failed,
                final_response: None,
                finish_reason: Some("failed".to_string()),
            },
        );

        match session_manager
            .update_session_state_for_turn_if_processing(
                session_id,
                turn_id,
                SessionState::Error {
                    error: error_text.clone(),
                    recoverable,
                },
            )
            .await
        {
            Ok(true) => {}
            Ok(false) => {
                debug!(
                    "Skipped setting session Error after failure for stale turn: session_id={}, turn_id={}",
                    session_id, turn_id
                );
            }
            Err(state_error) => {
                error!(
                    "Failed to set session state to Error: session_id={}, turn_id={}, error={}",
                    session_id, turn_id, state_error
                );
            }
        }

        if let Some(tx) = scheduler_notify_tx {
            if let Err(notify_error) = tx.send((
                session_id.to_string(),
                TurnOutcome::Failed {
                    turn_id: turn_id.to_string(),
                    error: error_text.clone(),
                },
            )) {
                error!(
                    "Failed to notify scheduler of turn failure: session_id={}, turn_id={}, error={}",
                    session_id, turn_id, notify_error
                );
            }
        }

        if let Some(coordinator) = get_global_coordinator() {
            coordinator
                .maybe_mark_thread_goal_usage_limited(session_id, error)
                .await;
        }

        crate::service::session::TurnStatus::Error
    }

    pub(super) async fn finalize_persisted_turn_in_workspace_if_needed(
        session_manager: &SessionManager,
        session_id: &str,
        turn_id: &str,
        turn_index: usize,
        agent_type: &str,
        user_input: &str,
        workspace_path: Option<&str>,
        resolved_session_storage_path: Option<&std::path::Path>,
        status: Option<crate::service::session::TurnStatus>,
        user_message_metadata: Option<serde_json::Value>,
    ) {
        if !session_manager.should_persist_session_id(session_id) {
            return;
        }

        if let (Some(workspace_path), Some(status)) = (workspace_path, status) {
            Self::finalize_turn_in_workspace(
                session_id,
                turn_id,
                turn_index,
                agent_type,
                user_input,
                workspace_path,
                resolved_session_storage_path,
                status,
                user_message_metadata,
            )
            .await;
        }
    }
}
