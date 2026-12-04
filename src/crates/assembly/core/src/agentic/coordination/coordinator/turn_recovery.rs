//! Recovery of interrupted dialog turns.

use super::turn_cancellation::{interrupted_turn_intent_is_pending, turn_stop_key};
use super::turn_context::{
    copy_turn_control_context, runtime_tool_restrictions_for_session_lifetime,
};
use super::ConversationCoordinator;
use crate::agentic::core::{ProcessingPhase, SessionAgentRouteOwner, SessionKind, SessionState};
use crate::agentic::events::{AgenticEvent, EventPriority};
use crate::agentic::execution::{ExecutionContext, ExecutionEngine};
use crate::agentic::session::{
    SessionManager, INTERRUPTED_TURN_MODEL_BINDING_FINGERPRINT_METADATA_KEY,
    INTERRUPTED_TURN_PERMISSION_MODE_METADATA_KEY,
    INTERRUPTED_TURN_REASONING_FINGERPRINT_METADATA_KEY,
    INTERRUPTED_TURN_REASONING_PRESET_METADATA_KEY,
    INTERRUPTED_TURN_REASONING_SELECTION_METADATA_KEY,
    INTERRUPTED_TURN_RESOLVED_MODEL_ID_METADATA_KEY,
};
use crate::agentic::tools::miniapp_agent_run_tool_restrictions;
use crate::agentic::WorkspaceBinding;
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use log::{error, info, warn};
use openbitfun_agent_tools::{
    PTC_LANGUAGE_CONTEXT_KEY, PTC_TOOL_PRESENTATION_CONTEXT_KEY, PTC_TOOL_PRESENTATION_MODE,
};
use openbitfun_runtime_ports::{DelegationPolicy, ThreadGoalStatus};
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::time::Duration;
use tokio_util::sync::CancellationToken;

impl ConversationCoordinator {
    /// Recover the latest settled interrupted user turn in place.
    ///
    /// This is intentionally separate from `start_dialog_turn_internal`: a
    /// recovery must not rerun prompt-submit hooks, rematerialize references,
    /// append another user message, or allocate another dialog turn.
    pub async fn recover_interrupted_dialog_turn(
        &self,
        request: &openbitfun_runtime_ports::AgentDialogTurnRecoveryRequest,
    ) -> OpenBitFunResult<openbitfun_runtime_ports::AgentDialogTurnRecoveryOutcome> {
        openbitfun_core_types::validate_session_id(&request.session_id)
            .map_err(OpenBitFunError::Validation)?;
        openbitfun_core_types::validate_session_id(&request.turn_id).map_err(|message| {
            OpenBitFunError::Validation(format!("Invalid turn_id: {message}"))
        })?;
        self.ensure_session_runtime_ownership(&request.session_id, None)?;

        let session = self
            .session_manager
            .get_session(&request.session_id)
            .ok_or_else(|| {
                OpenBitFunError::NotFound(format!("Session not found: {}", request.session_id))
            })?;
        if session.kind != SessionKind::Standard {
            return Err(OpenBitFunError::Validation(
                "Interrupted turn recovery is supported only for standard user sessions"
                    .to_string(),
            ));
        }
        if session.config.is_remote_workspace() {
            return Err(OpenBitFunError::Validation(
                "Interrupted turn recovery is unavailable for remote workspaces".to_string(),
            ));
        }
        if let Some(requested_workspace_id) = request
            .workspace_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        {
            let matches_session_workspace = session.config.workspace_id.as_deref()
                == Some(requested_workspace_id)
                || session.config.project_workspace_id.as_deref() == Some(requested_workspace_id);
            if !matches_session_workspace {
                return Err(OpenBitFunError::Validation(
                    "Interrupted turn recovery workspace does not match the session".to_string(),
                ));
            }
        } else if let Some(requested_workspace) = request.workspace_path.as_deref() {
            // Upgrade-only comparison for pre-ID clients.
            let matches_session_workspace = session.config.workspace_path.as_deref()
                == Some(requested_workspace)
                || session.config.project_workspace_path.as_deref() == Some(requested_workspace);
            if !matches_session_workspace {
                return Err(OpenBitFunError::Validation(
                    "Interrupted turn recovery workspace does not match the session".to_string(),
                ));
            }
        }
        if !matches!(session.state, SessionState::Idle) {
            return Err(OpenBitFunError::Validation(format!(
                "Session must be idle before recovering an interrupted turn: {:?}",
                session.state
            )));
        }
        let goal_storage_path = self
            .require_main_session_storage_path(&request.session_id)
            .await?;
        if self
            .thread_goal_store()
            .get_thread_goal(&request.session_id, goal_storage_path.as_path())
            .await?
            .is_some_and(|goal| {
                matches!(
                    goal.status,
                    ThreadGoalStatus::Active | ThreadGoalStatus::Paused
                )
            })
        {
            return Err(OpenBitFunError::Validation(
                "Use the Thread Goal controls to resume goal work".to_string(),
            ));
        }

        // The interruption event may reach the UI just before the old spawn
        // drops its tail-write guards. Recovery is strict: never overlap those
        // writes with a new execution generation.
        self.ensure_session_execution_drained(&request.session_id, Duration::from_secs(30))
            .await?;

        let session_workspace = Self::build_workspace_binding(&session.config).await;
        if session_workspace
            .as_ref()
            .is_some_and(WorkspaceBinding::is_remote)
        {
            return Err(OpenBitFunError::Validation(
                "Interrupted turn recovery is unavailable for remote workspaces".to_string(),
            ));
        }
        let primary_agent_binding =
            Self::resolve_session_agent_for_turn(&session, &session.agent_type, &session_workspace)
                .await?;
        if primary_agent_binding.route_owner != SessionAgentRouteOwner::Local {
            return Err(OpenBitFunError::Validation(
                "Interrupted turn recovery is unavailable for externally owned agent routes"
                    .to_string(),
            ));
        }
        let runtime_agent_type = primary_agent_binding.runtime_agent_key;
        let external_agent_generation_lease = primary_agent_binding.lease;
        let workspace_services = Self::build_workspace_services(&session_workspace).await?;
        let persisted_subagent_context = self
            .load_persisted_subagent_continuation_context(&session)
            .await;
        let session_workspace_path = session_workspace
            .as_ref()
            .map(|workspace| workspace.root_path_string());
        let session_storage_path = session_workspace
            .as_ref()
            .map(|workspace| workspace.session_storage_dir().to_path_buf());
        // This is the compare-and-set boundary. After it succeeds, no fallible
        // preparation remains before the execution is registered and spawned.
        let plan = self
            .session_manager
            .reopen_interrupted_dialog_turn(
                &request.session_id,
                &request.turn_id,
                request.execution_generation,
            )
            .await?;
        info!(
            "Recovering interrupted dialog turn: session_id={}, turn_id={}, execution_generation={}, resume_count={}",
            plan.session_id, plan.turn_id, plan.execution_generation, plan.resume_count
        );
        // Recovery admission is serialized by the scheduler, but settings may
        // have changed while the previous generation drained. Re-read the
        // authoritative Session after the CAS before deriving permission and
        // execution facts.
        let session = self
            .session_manager
            .get_session(&request.session_id)
            .unwrap_or(session);

        let original_user_input = plan
            .user_message_metadata
            .as_ref()
            .and_then(|metadata| metadata.get("original_text"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or(&plan.user_input)
            .to_string();
        let runtime_tool_restrictions = runtime_tool_restrictions_for_session_lifetime(
            miniapp_agent_run_tool_restrictions(
                plan.user_message_metadata.as_ref(),
                session.created_by.as_deref(),
            ),
            self.session_manager
                .is_transient_session(&request.session_id),
        );
        let mut context_vars = HashMap::new();
        context_vars.insert(
            "enable_tools".to_string(),
            session.config.enable_tools.to_string(),
        );
        context_vars.insert("original_user_input".to_string(), original_user_input);
        context_vars.insert("turn_index".to_string(), plan.turn_index.to_string());
        context_vars.insert(
            "initial_round_index".to_string(),
            plan.initial_round_index.to_string(),
        );
        context_vars.insert(
            "edit_constraint_revocation_authorized".to_string(),
            "false".to_string(),
        );
        context_vars.insert(
            "cancel_lifecycle_owner".to_string(),
            "coordinator".to_string(),
        );
        context_vars.insert(
            INTERRUPTED_TURN_PERMISSION_MODE_METADATA_KEY.to_string(),
            plan.resolved_permission_mode.as_str().to_string(),
        );
        if let Some(model_id) = &session.config.model_id {
            context_vars.insert("model_name".to_string(), model_id.clone());
        }
        context_vars.remove(crate::agentic::execution::model_pool::POOL_CONTEXT_KEY);
        if let Some(pool_id) = plan
            .user_message_metadata
            .as_ref()
            .and_then(|metadata| {
                metadata.get(crate::agentic::execution::model_pool::POOL_CONTEXT_KEY)
            })
            .and_then(serde_json::Value::as_str)
        {
            if let Some(revision) = plan
                .user_message_metadata
                .as_ref()
                .and_then(|metadata| {
                    metadata.get(crate::agentic::execution::model_pool::POOL_REVISION_KEY)
                })
                .and_then(serde_json::Value::as_str)
            {
                context_vars.insert(
                    crate::agentic::execution::model_pool::POOL_REVISION_KEY.into(),
                    revision.into(),
                );
            }
            context_vars.insert(
                crate::agentic::execution::model_pool::POOL_CONTEXT_KEY.into(),
                pool_id.into(),
            );
        }
        context_vars.insert(
            INTERRUPTED_TURN_RESOLVED_MODEL_ID_METADATA_KEY.to_string(),
            plan.resolved_model_id.clone(),
        );
        context_vars.insert(
            INTERRUPTED_TURN_MODEL_BINDING_FINGERPRINT_METADATA_KEY.to_string(),
            plan.model_binding_fingerprint.clone(),
        );
        if let Some(reasoning_value) = plan
            .user_message_metadata
            .as_ref()
            .and_then(|metadata| metadata.get(INTERRUPTED_TURN_REASONING_PRESET_METADATA_KEY))
        {
            context_vars.insert(
                INTERRUPTED_TURN_REASONING_PRESET_METADATA_KEY.to_string(),
                reasoning_value.to_string(),
            );
        }
        if let Some(reasoning_selection) = plan
            .user_message_metadata
            .as_ref()
            .and_then(|metadata| metadata.get(INTERRUPTED_TURN_REASONING_SELECTION_METADATA_KEY))
        {
            context_vars.insert(
                INTERRUPTED_TURN_REASONING_SELECTION_METADATA_KEY.to_string(),
                reasoning_selection.to_string(),
            );
        }
        if let Some(reasoning_fingerprint) = plan
            .user_message_metadata
            .as_ref()
            .and_then(|metadata| metadata.get(INTERRUPTED_TURN_REASONING_FINGERPRINT_METADATA_KEY))
            .and_then(serde_json::Value::as_str)
        {
            context_vars.insert(
                INTERRUPTED_TURN_REASONING_FINGERPRINT_METADATA_KEY.to_string(),
                reasoning_fingerprint.to_string(),
            );
        }
        if let Some(snapshot_id) = &session.snapshot_session_id {
            context_vars.insert("snapshot_session_id".to_string(), snapshot_id.clone());
        }
        if session.config.tool_presentation_mode.is_ptc() {
            context_vars.insert(
                PTC_TOOL_PRESENTATION_CONTEXT_KEY.to_string(),
                PTC_TOOL_PRESENTATION_MODE.to_string(),
            );
            context_vars.insert(
                PTC_LANGUAGE_CONTEXT_KEY.to_string(),
                session
                    .config
                    .tool_presentation_mode
                    .language()
                    .as_str()
                    .to_string(),
            );
        }
        copy_turn_control_context(&mut context_vars, plan.user_message_metadata.as_ref());
        Self::copy_output_schema_context(&mut context_vars, plan.user_message_metadata.as_ref());

        let execution_context = ExecutionContext {
            session_id: plan.session_id.clone(),
            dialog_turn_id: plan.turn_id.clone(),
            turn_index: plan.turn_index,
            agent_type: plan.agent_type.clone(),
            workspace: session_workspace,
            context: context_vars,
            subagent_parent_info: persisted_subagent_context.subagent_parent_info,
            permission_delegation: persisted_subagent_context.permission_delegation,
            permission_runtime_ceiling: None,
            delegation_policy: DelegationPolicy::top_level(),
            runtime_tool_restrictions,
            execution_budget_limits: None,
            workspace_services,
            terminal_port: self.terminal_port(),
            remote_exec_port: self.remote_exec_port(),
            round_injection: self.round_injection_source.get().cloned(),
            // Recovered terminal lifecycle is published only after the Runtime-owned
            // Turn payload is durably committed by the coordinator.
            emit_lifecycle_events: false,
            recover_partial_on_cancel: false,
        };

        let active_counter = self
            .active_turns_per_session
            .entry(plan.session_id.clone())
            .or_insert_with(|| Arc::new(AtomicUsize::new(0)))
            .clone();
        active_counter.fetch_add(1, Ordering::SeqCst);
        let turn_settlement_registration = self
            .turn_settlements
            .register_accepted(plan.session_id.clone(), plan.turn_id.clone());
        let cancellation_token = CancellationToken::new();
        self.execution_engine
            .register_cancel_token(&plan.turn_id, cancellation_token);

        let session_manager = self.session_manager.clone();
        let execution_engine = self.execution_engine.clone();
        let event_queue = self.event_queue.clone();
        let scheduler_notify_tx = self.scheduler_notify_tx.get().cloned();
        let interrupted_turn_intents = Arc::clone(&self.interrupted_turn_intents);
        let interrupted_turn_key = turn_stop_key(&plan.session_id, &plan.turn_id);
        let session_id = plan.session_id.clone();
        let turn_id = plan.turn_id.clone();
        let turn_index = plan.turn_index;
        let effective_agent_type = plan.agent_type.clone();
        let user_input = plan.user_input.clone();
        let user_message_metadata = plan.user_message_metadata.clone();
        let execution_generation = plan.execution_generation;
        let messages = plan.messages;

        tokio::spawn(async move {
            let _external_agent_generation_lease = external_agent_generation_lease;
            let _turn_settlement_registration = turn_settlement_registration;
            struct RecoveredExecutionGuard {
                session_manager: Arc<SessionManager>,
                session_id: String,
                turn_id: String,
                active_counter: Arc<AtomicUsize>,
            }
            impl Drop for RecoveredExecutionGuard {
                fn drop(&mut self) {
                    self.active_counter.fetch_sub(1, Ordering::SeqCst);
                    self.session_manager
                        .reset_session_state_if_processing(&self.session_id, &self.turn_id);
                    self.session_manager
                        .clear_active_turn_permission_mode(&self.session_id, &self.turn_id);
                }
            }
            let _guard = RecoveredExecutionGuard {
                session_manager: session_manager.clone(),
                session_id: session_id.clone(),
                turn_id: turn_id.clone(),
                active_counter,
            };

            let recovered_dequeue_ack = match event_queue
                .enqueue_with_legacy_dequeue_ack(
                    AgenticEvent::DialogTurnRecovered {
                        session_id: session_id.clone(),
                        turn_id: turn_id.clone(),
                        execution_generation,
                    },
                    // Preserve FIFO with any normal-priority data already
                    // queued by the interrupted generation. The frontend keeps
                    // the Turn quarantined until this fence arrives, so stale
                    // text/tool events cannot cross into the recovered one.
                    Some(EventPriority::Normal),
                )
                .await
            {
                Ok((_, acknowledgement)) => acknowledgement,
                Err(error) => {
                    error!(
                        "Failed to enqueue DialogTurnRecovered fence: session_id={}, turn_id={}, error={}",
                        session_id, turn_id, error
                    );
                    Self::persist_interrupted_dialog_turn(
                        event_queue.as_ref(),
                        session_manager.as_ref(),
                        scheduler_notify_tx.as_ref(),
                        &session_id,
                        &turn_id,
                        &[],
                        None,
                    )
                    .await;
                    return;
                }
            };
            let fence_failure =
                match tokio::time::timeout(Duration::from_secs(5), recovered_dequeue_ack.wait())
                    .await
                {
                    Ok(Ok(())) => None,
                    Ok(Err(error)) => Some(error.to_string()),
                    Err(_) => Some("timed out waiting for legacy dequeue".to_string()),
                };
            if let Some(error) = fence_failure {
                error!(
                    "DialogTurnRecovered fence failed before dequeue: session_id={}, turn_id={}, error={}",
                    session_id, turn_id, error
                );
                Self::persist_interrupted_dialog_turn(
                    event_queue.as_ref(),
                    session_manager.as_ref(),
                    scheduler_notify_tx.as_ref(),
                    &session_id,
                    &turn_id,
                    &[],
                    None,
                )
                .await;
                return;
            }
            if let Err(error) = event_queue
                .enqueue(
                    AgenticEvent::SessionStateChanged {
                        session_id: session_id.clone(),
                        new_state: "processing".to_string(),
                    },
                    Some(EventPriority::Normal),
                )
                .await
            {
                error!(
                    "Failed to emit recovered SessionStateChanged event: session_id={}, turn_id={}, error={}",
                    session_id, turn_id, error
                );
            }

            let _ = session_manager
                .update_session_state_for_turn_if_processing(
                    &session_id,
                    &turn_id,
                    SessionState::Processing {
                        current_turn_id: turn_id.clone(),
                        phase: ProcessingPhase::Thinking,
                    },
                )
                .await;

            let workspace_turn_status = match execution_engine
                .execute_dialog_turn(runtime_agent_type, messages, execution_context)
                .await
            {
                Ok(execution_result) => Some(
                    Self::persist_completed_dialog_turn(
                        event_queue.as_ref(),
                        session_manager.as_ref(),
                        scheduler_notify_tx.as_ref(),
                        &session_id,
                        &turn_id,
                        &execution_result,
                        Some(execution_generation),
                    )
                    .await
                    .0,
                ),
                Err(error) if matches!(&error, OpenBitFunError::Cancelled(_)) => {
                    let generation_messages =
                        execution_engine.take_generation_messages(&session_id, &turn_id);
                    if interrupted_turn_intent_is_pending(
                        interrupted_turn_intents.as_ref(),
                        &interrupted_turn_key,
                    ) {
                        Some(
                            Self::persist_interrupted_dialog_turn(
                                event_queue.as_ref(),
                                session_manager.as_ref(),
                                scheduler_notify_tx.as_ref(),
                                &session_id,
                                &turn_id,
                                &generation_messages,
                                Some(interrupted_turn_intents.as_ref()),
                            )
                            .await,
                        )
                    } else {
                        Some(
                            Self::persist_cancelled_dialog_turn_with_messages_and_policy(
                                event_queue.as_ref(),
                                session_manager.as_ref(),
                                scheduler_notify_tx.as_ref(),
                                &session_id,
                                &turn_id,
                                true,
                                &generation_messages,
                                true,
                            )
                            .await,
                        )
                    }
                }
                Err(error)
                    if ExecutionEngine::is_frozen_reasoning_contract_error(&error)
                        || ExecutionEngine::is_frozen_model_contract_error(&error) =>
                {
                    let generation_messages =
                        execution_engine.take_generation_messages(&session_id, &turn_id);
                    warn!(
                        "Recovered dialog turn execution contract changed before execution; preserving recovery eligibility: session_id={}, turn_id={}, error={}",
                        session_id, turn_id, error
                    );
                    Some(
                        Self::persist_interrupted_dialog_turn(
                            event_queue.as_ref(),
                            session_manager.as_ref(),
                            scheduler_notify_tx.as_ref(),
                            &session_id,
                            &turn_id,
                            &generation_messages,
                            None,
                        )
                        .await,
                    )
                }
                Err(error) => {
                    let generation_messages =
                        execution_engine.take_generation_messages(&session_id, &turn_id);
                    Some(
                        Self::persist_failed_dialog_turn_with_messages(
                            event_queue.as_ref(),
                            session_manager.as_ref(),
                            scheduler_notify_tx.as_ref(),
                            &session_id,
                            &turn_id,
                            &error,
                            true,
                            &generation_messages,
                            true,
                        )
                        .await,
                    )
                }
            };

            Self::finalize_persisted_turn_in_workspace_if_needed(
                session_manager.as_ref(),
                &session_id,
                &turn_id,
                turn_index,
                &effective_agent_type,
                &user_input,
                session_workspace_path.as_deref(),
                session_storage_path.as_deref(),
                workspace_turn_status,
                user_message_metadata,
            )
            .await;
        });

        Ok(openbitfun_runtime_ports::AgentDialogTurnRecoveryOutcome {
            session_id: plan.session_id,
            turn_id: plan.turn_id,
            execution_generation: plan.execution_generation,
        })
    }
}
