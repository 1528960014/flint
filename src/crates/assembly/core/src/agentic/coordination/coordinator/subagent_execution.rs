//! Run hidden child turns and release their runtime resources.

use super::super::scheduler::get_global_scheduler;
use super::subagent_limits::{SubagentConcurrencyPermitGuard, SubagentTimeoutHandle};
use super::subagent_requests::build_subagent_session_relationship;
use super::subagent_requests::default_subagent_execution_budget;
use super::turn_execution::CancelTokenGuard;
use super::{
    ConversationCoordinator, HiddenSubagentExecutionRequest, InternalAgentExecutionRequest,
    SubagentExecutionRequest, SubagentResult,
};
use crate::agentic::core::{
    InternalReminderKind, Message, MessageSemanticKind, ProcessingPhase, SessionContinuationPolicy,
    SessionKind, SessionState,
};
use crate::agentic::events::AgenticEvent;
use crate::agentic::execution::{ExecutionContext, ExecutionEngine};
use crate::agentic::goal_mode::effective_subagent_timeout_seconds;
use crate::agentic::session::SessionManager;
use crate::agentic::tools::pipeline::ToolPipeline;
use crate::native_hooks::{self, NativeHookSessionFacts};
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use dashmap::DashMap;
use log::{debug, error, info, warn};
use openbitfun_agent_runtime::deep_review::FocusedReviewAssignment;
use std::path::Path;
use std::sync::Arc;
use tokio::sync::watch;
use tokio::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

pub(super) const SUBAGENT_TIMEOUT_GRACE_PERIOD: Duration = Duration::from_secs(10);

#[derive(Clone)]
pub(super) struct ActiveSubagentExecution {
    pub(super) parent_session_id: String,
    pub(super) parent_dialog_turn_id: String,
    pub(super) subagent_session_id: String,
    pub(super) subagent_dialog_turn_id: String,
    pub(super) cancel_token: CancellationToken,
}

/// Ensures orphaned subagent work is stopped when the parent tool await is dropped.
struct SubagentExecutionScope {
    execution_engine: Arc<ExecutionEngine>,
    tool_pipeline: Arc<ToolPipeline>,
    session_manager: Arc<SessionManager>,
    active_subagent_executions: Arc<DashMap<String, ActiveSubagentExecution>>,
    subagent_session_id: String,
    subagent_dialog_turn_id: String,
    subagent_cancel_token: CancellationToken,
    abort_handle: tokio::task::AbortHandle,
    disarmed: bool,
}

impl SubagentExecutionScope {
    fn disarm(&mut self) {
        self.disarmed = true;
        self.active_subagent_executions
            .remove(&self.subagent_session_id);
    }
}

impl Drop for SubagentExecutionScope {
    fn drop(&mut self) {
        if self.disarmed {
            return;
        }

        warn!(
            "Subagent execution scope dropped without normal completion; stopping orphaned subagent: session_id={}, dialog_turn_id={}",
            self.subagent_session_id, self.subagent_dialog_turn_id
        );

        self.subagent_cancel_token.cancel();
        self.abort_handle.abort();
        self.active_subagent_executions
            .remove(&self.subagent_session_id);

        let execution_engine = self.execution_engine.clone();
        let tool_pipeline = self.tool_pipeline.clone();
        let session_manager = self.session_manager.clone();
        let subagent_session_id = self.subagent_session_id.clone();
        let subagent_dialog_turn_id = self.subagent_dialog_turn_id.clone();

        tokio::spawn(async move {
            if let Err(error) = execution_engine
                .cancel_dialog_turn(&subagent_dialog_turn_id)
                .await
            {
                warn!(
                    "Failed to cancel orphaned subagent dialog turn: session_id={}, dialog_turn_id={}, error={}",
                    subagent_session_id, subagent_dialog_turn_id, error
                );
            }

            if let Err(error) = tool_pipeline
                .cancel_dialog_turn_tools(&subagent_dialog_turn_id)
                .await
            {
                warn!(
                    "Failed to cancel orphaned subagent tools: session_id={}, dialog_turn_id={}, error={}",
                    subagent_session_id, subagent_dialog_turn_id, error
                );
            }

            session_manager
                .reset_session_state_if_processing(&subagent_session_id, &subagent_dialog_turn_id);
        });
    }
}

impl ConversationCoordinator {
    pub(super) fn cancel_active_subagents_for_parent_turn(
        &self,
        parent_session_id: &str,
        parent_dialog_turn_id: &str,
    ) {
        let active_subagents: Vec<ActiveSubagentExecution> = self
            .active_subagent_executions
            .iter()
            .filter(|entry| {
                entry.parent_session_id == parent_session_id
                    && entry.parent_dialog_turn_id == parent_dialog_turn_id
            })
            .map(|entry| entry.value().clone())
            .collect();

        if active_subagents.is_empty() {
            return;
        }

        info!(
            "Cancelling {} active subagent execution(s) for parent turn: parent_session_id={}, parent_dialog_turn_id={}",
            active_subagents.len(),
            parent_session_id,
            parent_dialog_turn_id
        );

        for active in active_subagents {
            self.signal_active_subagent_cancellation(&active, "Parent dialog turn cancelled");
        }
    }

    fn signal_active_subagent_cancellation(&self, active: &ActiveSubagentExecution, reason: &str) {
        debug!(
            "Signalling active subagent cancellation: subagent_session_id={}, subagent_dialog_turn_id={}, parent_session_id={}, parent_dialog_turn_id={}, reason={}",
            active.subagent_session_id,
            active.subagent_dialog_turn_id,
            active.parent_session_id,
            active.parent_dialog_turn_id,
            reason
        );

        // The outer subagent execution task is the sole terminal persistence
        // owner. It observes this token, cancels the engine/tools, waits for
        // the inner task, and writes exactly one Cancelled outcome. Aborting
        // and persisting here races that owner and can turn cancellation into
        // a JoinError/Failed outcome or emit duplicate terminal events.
        active.cancel_token.cancel();
    }

    pub(super) async fn execute_hidden_subagent_internal(
        &self,
        request: HiddenSubagentExecutionRequest,
        cancel_token: Option<&CancellationToken>,
        timeout_seconds: Option<u64>,
    ) -> OpenBitFunResult<SubagentResult> {
        let HiddenSubagentExecutionRequest {
            requested_agent_id: _,
            target_session_id,
            dialog_turn_id,
            session_name,
            agent_type,
            logical_agent_type,
            session_config,
            initial_messages,
            user_input_text,
            created_by,
            subagent_parent_info,
            mut context,
            permission_runtime_ceiling,
            delegation_policy,
            runtime_tool_restrictions,
            prompt_cache_source_session_id,
            session_kind,
            transient,
            emit_lifecycle_events,
            prepared_session_created,
            execution_lease,
            external_generation_lease: _external_generation_lease,
            execution_budget_limits,
        } = request;
        context.insert(
            "cancel_lifecycle_owner".to_string(),
            "coordinator".to_string(),
        );
        let prepared_target_session_id = target_session_id.clone();
        let deep_review_run_manifest = context
            .get("deep_review_run_manifest")
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok());
        let focused_review_display_label = deep_review_run_manifest
            .as_ref()
            .and_then(|manifest| {
                FocusedReviewAssignment::from_manifest(manifest)
                    .ok()
                    .flatten()
            })
            .and_then(|assignment| assignment.display_label().map(str::to_string));
        let continuation_policy = session_config.continuation_policy;

        let requested_timeout_seconds = timeout_seconds.filter(|seconds| *seconds > 0);
        let parent_thread_goal_active = if let Some(parent_info) = subagent_parent_info.as_ref() {
            matches!(
                self.load_active_thread_goal(&parent_info.session_id).await,
                Ok(Some(_))
            )
        } else {
            false
        };
        if parent_thread_goal_active {
            let parent_session_id = subagent_parent_info
                .as_ref()
                .map(|info| info.session_id.as_str())
                .unwrap_or("-");
            debug!(
                "Subagent timeout disabled by default for active goal mode: agent_type={}, parent_session_id={}",
                agent_type, parent_session_id
            );
        }
        let timeout_seconds = effective_subagent_timeout_seconds(
            requested_timeout_seconds,
            parent_thread_goal_active,
        );
        let timeout_error_message = match timeout_seconds.or(requested_timeout_seconds) {
            Some(seconds) => format!(
                "Subagent '{}' timed out after {} seconds",
                agent_type, seconds
            ),
            None => format!("Subagent '{}' timed out", agent_type),
        };

        // Create dynamic deadline via watch channel so it can be adjusted at runtime.
        let initial_deadline =
            timeout_seconds.map(|seconds| Instant::now() + Duration::from_secs(seconds));
        let (deadline_tx, mut deadline_rx) = watch::channel(initial_deadline);
        let subagent_started_at = Instant::now();
        let parent_session_id = subagent_parent_info
            .as_ref()
            .map(|info| info.session_id.as_str())
            .unwrap_or("-");
        let parent_dialog_turn_id = subagent_parent_info
            .as_ref()
            .map(|info| info.dialog_turn_id.as_str())
            .unwrap_or("-");
        let parent_tool_call_id = subagent_parent_info
            .as_ref()
            .map(|info| info.tool_call_id.as_str())
            .unwrap_or("-");

        // Check cancel token (before creating session)
        if let Some(token) = cancel_token {
            if token.is_cancelled() {
                debug!("Subagent task cancelled before execution");
                self.cleanup_prepared_hidden_subagent_session_id_if_unsubmitted(
                    prepared_target_session_id.clone(),
                    prepared_session_created,
                )
                .await;
                return Err(OpenBitFunError::Cancelled(
                    "Subagent task has been cancelled".to_string(),
                ));
            }
        }

        // Acquire execution capacity before starting the subagent turn. The
        // target hidden session may have been created by the scheduler before
        // this point so per-session queueing can use its real session_id.
        let (permits, wait_ms) = match self
            .acquire_subagent_concurrency_permit(&agent_type, cancel_token, initial_deadline)
            .await
        {
            Ok(value) => value,
            Err(error) => {
                self.cleanup_prepared_hidden_subagent_session_id_if_unsubmitted(
                    prepared_target_session_id.clone(),
                    prepared_session_created,
                )
                .await;
                return Err(error);
            }
        };
        let _permit_guard = SubagentConcurrencyPermitGuard::new(permits, agent_type.clone());

        if let Some(token) = cancel_token {
            if token.is_cancelled() {
                debug!(
                    "Subagent task cancelled after waiting for concurrency slot: agent_type={}",
                    agent_type
                );
                self.cleanup_prepared_hidden_subagent_session_id_if_unsubmitted(
                    prepared_target_session_id.clone(),
                    prepared_session_created,
                )
                .await;
                return Err(OpenBitFunError::Cancelled(
                    "Subagent task has been cancelled".to_string(),
                ));
            }
        }
        if initial_deadline.is_some_and(|expires_at| Instant::now() >= expires_at) {
            warn!(
                "Subagent timed out before session creation after waiting for concurrency slot: agent_type={}, wait_ms={}",
                agent_type, wait_ms
            );
            self.cleanup_prepared_hidden_subagent_session_id_if_unsubmitted(
                prepared_target_session_id.clone(),
                prepared_session_created,
            )
            .await;
            return Err(OpenBitFunError::Timeout(timeout_error_message.clone()));
        }

        let session = match target_session_id {
            Some(target_session_id) => match self.session_manager.get_session(&target_session_id) {
                Some(session) => {
                    if session.kind != session_kind {
                        let error = if session_kind == SessionKind::Subagent {
                            OpenBitFunError::Validation(format!(
                                "Subagent execution target must be a subagent session: {}",
                                target_session_id
                            ))
                        } else {
                            OpenBitFunError::Validation(format!(
                                "Hidden agent execution target has unexpected kind: {}",
                                target_session_id
                            ))
                        };
                        self.cleanup_prepared_hidden_subagent_session_id_if_unsubmitted(
                            prepared_target_session_id.clone(),
                            prepared_session_created,
                        )
                        .await;
                        return Err(error);
                    }
                    session
                }
                None => {
                    let error = OpenBitFunError::NotFound(format!(
                        "Subagent session not found: {}",
                        target_session_id
                    ));
                    self.cleanup_prepared_hidden_subagent_session_id_if_unsubmitted(
                        prepared_target_session_id.clone(),
                        prepared_session_created,
                    )
                    .await;
                    return Err(error);
                }
            },
            None => {
                let session = self
                    .create_hidden_agent_session_with_durability(
                        None,
                        session_name.clone(),
                        logical_agent_type.clone(),
                        session_config.clone(),
                        created_by.clone(),
                        session_kind,
                        transient,
                    )
                    .await?;
                let session_id = session.session_id.clone();
                if let Some(source_session_id) = prompt_cache_source_session_id.as_deref() {
                    let copied = self
                        .session_manager
                        .clone_prompt_cache(source_session_id, &session_id)
                        .await;
                    debug!(
                        "Forked prompt cache into hidden agent session: source_session_id={}, session_id={}, copied={}",
                        source_session_id, session_id, copied
                    );
                    self.session_manager
                        .seed_forked_skill_agent_listing_baselines(source_session_id, &session_id)
                        .await;
                }
                self.session_manager
                    .replace_context_messages(&session_id, initial_messages.clone())
                    .await;
                session
            }
        };
        let session_id = session.session_id.clone();
        let _execution_lease =
            execution_lease.unwrap_or_else(|| self.register_session_execution(&session_id));
        // Keep the legacy session window snapshot aligned with the subagent model.
        if let Err(error) = self
            .session_manager
            .refresh_session_context_window(&session_id)
            .await
        {
            self.cleanup_prepared_hidden_subagent_session_id_if_unsubmitted(
                Some(session_id.clone()),
                prepared_session_created,
            )
            .await;
            return Err(error);
        }
        if let Some(manifest) = deep_review_run_manifest.as_ref() {
            if let Err(error) = self
                .session_manager
                .set_session_deep_review_run_manifest(&session_id, Some(manifest.clone()))
                .await
            {
                warn!(
                    "Failed to persist Review manifest for linked subagent session: session_id={}, error={}",
                    session_id, error
                );
            }
        }
        if let Some(source_session_id) = prompt_cache_source_session_id.as_deref() {
            self.session_manager
                .seed_forked_edit_constraints(source_session_id, &session_id)
                .await;
        }
        drop(session_name);
        drop(session_config);
        drop(created_by);
        drop(prompt_cache_source_session_id);
        if let Err(error) = self
            .session_manager
            .persist_session_lineage(
                &session_id,
                build_subagent_session_relationship(
                    subagent_parent_info.as_ref(),
                    &logical_agent_type,
                    continuation_policy,
                ),
            )
            .await
        {
            self.cleanup_prepared_hidden_subagent_session_id_if_unsubmitted(
                Some(session_id.clone()),
                prepared_session_created,
            )
            .await;
            return Err(error);
        }

        // Register timeout handle so it can be adjusted at runtime.
        let timeout_handle = Arc::new(SubagentTimeoutHandle {
            deadline_tx: deadline_tx.clone(),
            session_id: session_id.clone(),
            original_timeout_seconds: requested_timeout_seconds,
            remaining_at_pause: std::sync::Mutex::new(None),
        });
        {
            let mut registry = self.subagent_timeout_registry.write().await;
            registry.insert(session_id.clone(), timeout_handle);
        }

        // Check cancel token (after creating session, before execution)
        if let Some(token) = cancel_token {
            if token.is_cancelled() {
                debug!("Subagent task cancelled before AI call, cleaning up resources");
                let _ = self.cleanup_subagent_resources(&session_id).await;
                self.cleanup_prepared_hidden_subagent_session_id_if_unsubmitted(
                    Some(session_id.clone()),
                    prepared_session_created,
                )
                .await;
                let mut registry = self.subagent_timeout_registry.write().await;
                registry.remove(&session_id);
                return Err(OpenBitFunError::Cancelled(
                    "Subagent task has been cancelled".to_string(),
                ));
            }
        }
        if initial_deadline.is_some_and(|expires_at| Instant::now() >= expires_at) {
            warn!(
                "Subagent timed out before AI call after session creation: agent_type={}, session={}, wait_ms={}",
                agent_type, session_id, wait_ms
            );
            let _ = self.cleanup_subagent_resources(&session_id).await;
            self.cleanup_prepared_hidden_subagent_session_id_if_unsubmitted(
                Some(session_id.clone()),
                prepared_session_created,
            )
            .await;
            let mut registry = self.subagent_timeout_registry.write().await;
            registry.remove(&session_id);
            return Err(OpenBitFunError::Timeout(timeout_error_message.clone()));
        }

        let turn_index = self.session_manager.get_turn_count(&session_id);
        let requested_dialog_turn_id =
            dialog_turn_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let dialog_turn_id = self
            .session_manager
            .start_dialog_turn_with_existing_context(
                &session_id,
                logical_agent_type.clone(),
                user_input_text.clone(),
                Some(requested_dialog_turn_id.clone()),
                None,
            )
            .await?;
        debug!(
            "Generated unique dialog_turn_id for subagent: {}",
            dialog_turn_id
        );
        self.persist_reused_subagent_user_input_context_if_needed(
            prepared_target_session_id.as_deref(),
            prepared_session_created,
            &session_id,
            &dialog_turn_id,
            &user_input_text,
        )
        .await?;
        if let Some(parent_info) = subagent_parent_info.as_ref() {
            if emit_lifecycle_events {
                self.emit_event(AgenticEvent::SubagentSessionLinked {
                    session_id: session_id.clone(),
                    subagent_dialog_turn_id: dialog_turn_id.clone(),
                    parent_session_id: parent_info.session_id.clone(),
                    parent_dialog_turn_id: parent_info.dialog_turn_id.clone(),
                    parent_tool_call_id: parent_info.tool_call_id.clone(),
                    agent_type: Some(logical_agent_type.clone()),
                    model_id: self
                        .session_manager
                        .get_session(&session_id)
                        .and_then(|session| session.config.model_id.clone()),
                    focused_review_display_label: focused_review_display_label.clone(),
                    continuation_policy: Some(continuation_policy),
                })
                .await;
            }
        }

        // Register a dedicated subagent token so both external cancellation and
        // coordinator-enforced timeouts can stop the same dialog turn.
        let subagent_cancel_token = cancel_token
            .map(CancellationToken::child_token)
            .unwrap_or_default();
        self.execution_engine
            .register_cancel_token(&dialog_turn_id, subagent_cancel_token.clone());

        debug!(
            "Registered cancel token to RoundExecutor: dialog_turn_id={}",
            dialog_turn_id
        );

        let _cleanup_guard = CancelTokenGuard {
            execution_engine: self.execution_engine.clone(),
            dialog_turn_id: dialog_turn_id.clone(),
        };

        self.session_manager
            .update_session_state_for_turn_if_processing(
                &session_id,
                &dialog_turn_id,
                SessionState::Processing {
                    current_turn_id: dialog_turn_id.clone(),
                    phase: ProcessingPhase::Thinking,
                },
            )
            .await?;

        if emit_lifecycle_events {
            // Emit DialogTurnStarted after the dedicated linking event.
            self.emit_event(AgenticEvent::DialogTurnStarted {
                session_id: session_id.clone(),
                turn_id: dialog_turn_id.clone(),
                turn_index,
                user_input: user_input_text.clone(),
                original_user_input: None,
                user_message_metadata: None,
                session_binding: self.session_manager.session_workspace_binding(&session_id),
            })
            .await;
        }

        let subagent_workspace = Self::build_workspace_binding(&session.config).await;
        let subagent_services = Self::build_workspace_services(&subagent_workspace).await?;
        let subagent_hook_services = subagent_services.clone();
        let subagent_workspace_path = subagent_workspace
            .as_ref()
            .map(|workspace| workspace.root_path_string());
        let subagent_session_storage_path = subagent_workspace
            .as_ref()
            .map(|workspace| workspace.session_storage_dir().to_path_buf());
        if subagent_cancel_token.is_cancelled() {
            debug!(
                "Subagent task cancelled after dialog turn registration: agent_type={}, session_id={}, dialog_turn_id={}",
                agent_type, session_id, dialog_turn_id
            );
            Self::persist_cancelled_dialog_turn(
                &self.event_queue,
                &self.session_manager,
                None,
                &session_id,
                &dialog_turn_id,
                emit_lifecycle_events,
            )
            .await;
            let _ = self.cleanup_subagent_resources(&session_id).await;
            let mut registry = self.subagent_timeout_registry.write().await;
            registry.remove(&session_id);
            return Err(OpenBitFunError::Cancelled(
                "Subagent task has been cancelled".to_string(),
            ));
        }
        // SubagentStart hooks observe the subagent before its first round;
        // plain stdout becomes model-visible context for the subagent.
        // Owned copies survive `subagent_workspace` moving into the context.
        let mut initial_messages = initial_messages;
        let subagent_hook_workspace_root = subagent_workspace
            .as_ref()
            .map(|workspace| workspace.root_path().to_path_buf());
        let subagent_hook_is_remote = subagent_workspace
            .as_ref()
            .is_some_and(|workspace| workspace.is_remote());
        let subagent_hook_model = session.config.model_id.clone().unwrap_or_default();
        let subagent_hook_workspace_id = subagent_workspace
            .as_ref()
            .and_then(|workspace| workspace.workspace_id.clone());
        let subagent_hook_facts = NativeHookSessionFacts {
            workspace_id: subagent_hook_workspace_id.as_deref(),
            session_id: &session_id,
            turn_id: Some(&dialog_turn_id),
            workspace_root: subagent_hook_workspace_root.as_deref(),
            is_remote_workspace: subagent_hook_is_remote,
            model: &subagent_hook_model,
            bypass_permissions: false,
            workspace_services: subagent_hook_services.as_ref(),
        };
        for section in
            native_hooks::dispatch_subagent_start(subagent_hook_facts, &session_id, &agent_type)
                .await
        {
            initial_messages.push(Message::internal_reminder(
                InternalReminderKind::HookContext,
                format!("<hook_context>\n{section}\n</hook_context>"),
            ));
        }

        context.remove(crate::agentic::execution::model_pool::POOL_CONTEXT_KEY);
        context.remove(crate::agentic::execution::model_pool::POOL_REVISION_KEY);
        if let Some(pool_id) = &session.config.model_pool_id {
            context.insert(
                crate::agentic::execution::model_pool::POOL_CONTEXT_KEY.into(),
                pool_id.clone(),
            );
            context.insert(
                crate::agentic::execution::model_pool::POOL_REVISION_KEY.into(),
                session.config.model_pool_selection_revision.to_string(),
            );
        }
        let execution_context = ExecutionContext {
            session_id: session_id.clone(),
            dialog_turn_id: dialog_turn_id.clone(),
            turn_index,
            agent_type: agent_type.clone(),
            workspace: subagent_workspace,
            context,
            subagent_parent_info: subagent_parent_info.clone(),
            permission_delegation: subagent_parent_info
                .as_ref()
                .map(|parent| parent.permission_delegation_context(&agent_type)),
            permission_runtime_ceiling,
            delegation_policy,
            runtime_tool_restrictions,
            execution_budget_limits,
            workspace_services: subagent_services,
            terminal_port: self.terminal_port(),
            remote_exec_port: self.remote_exec_port(),
            // Subagents are autonomous; user steering is targeted at top-level
            // dialog turns only. Leave None so we don't intercept buffer entries
            // that belong to a different (parent) session/turn.
            round_injection: None,
            emit_lifecycle_events,
            recover_partial_on_cancel: true,
        };

        let execution_engine = self.execution_engine.clone();
        let tool_pipeline = self.tool_pipeline.clone();
        let agent_type_for_execution = agent_type.clone();
        debug!(
            "Subagent execution task starting: agent_type={}, session_id={}, dialog_turn_id={}, parent_session_id={}, parent_dialog_turn_id={}, parent_tool_call_id={}, timeout_seconds={:?}, wait_ms={}",
            agent_type,
            session_id,
            dialog_turn_id,
            parent_session_id,
            parent_dialog_turn_id,
            parent_tool_call_id,
            timeout_seconds,
            wait_ms
        );
        let mut execution_task = tokio::spawn(async move {
            execution_engine
                .execute_dialog_turn(
                    agent_type_for_execution,
                    initial_messages,
                    execution_context,
                )
                .await
        });
        let abort_handle = execution_task.abort_handle();

        if subagent_parent_info.is_some() {
            self.active_subagent_executions.insert(
                session_id.clone(),
                ActiveSubagentExecution {
                    parent_session_id: parent_session_id.to_string(),
                    parent_dialog_turn_id: parent_dialog_turn_id.to_string(),
                    subagent_session_id: session_id.clone(),
                    subagent_dialog_turn_id: dialog_turn_id.clone(),
                    cancel_token: subagent_cancel_token.clone(),
                },
            );
        }

        let mut execution_scope = SubagentExecutionScope {
            execution_engine: self.execution_engine.clone(),
            tool_pipeline: self.tool_pipeline.clone(),
            session_manager: self.session_manager.clone(),
            active_subagent_executions: self.active_subagent_executions.clone(),
            subagent_session_id: session_id.clone(),
            subagent_dialog_turn_id: dialog_turn_id.clone(),
            subagent_cancel_token: subagent_cancel_token.clone(),
            abort_handle,
            disarmed: false,
        };

        enum SubagentExecutionOutcome<T> {
            Completed(T),
            Cancelled,
            TimedOut,
        }

        // Dynamic timeout loop: deadline can be adjusted via watch channel.
        let execution_outcome = loop {
            let current_deadline = *deadline_rx.borrow_and_update();
            match current_deadline {
                Some(expires_at) if Instant::now() >= expires_at => {
                    break SubagentExecutionOutcome::TimedOut;
                }
                Some(expires_at) => {
                    let sleep = tokio::time::sleep_until(expires_at);
                    tokio::pin!(sleep);
                    tokio::select! {
                        join_result = &mut execution_task => {
                            break SubagentExecutionOutcome::Completed(join_result);
                        }
                        _ = subagent_cancel_token.cancelled() => {
                            break SubagentExecutionOutcome::Cancelled;
                        }
                        _ = &mut sleep => {
                            // Sleep expired; check if deadline was updated.
                            continue;
                        }
                        _ = deadline_rx.changed() => {
                            // Deadline changed externally; re-evaluate.
                            // If sender was dropped, treat as no timeout and
                            // let execution_task/cancel_token branches handle it.
                            continue;
                        }
                    }
                }
                None => {
                    // No timeout (disabled).
                    tokio::select! {
                        join_result = &mut execution_task => {
                            break SubagentExecutionOutcome::Completed(join_result);
                        }
                        _ = subagent_cancel_token.cancelled() => {
                            break SubagentExecutionOutcome::Cancelled;
                        }
                        _ = deadline_rx.changed() => {
                            // Deadline was set; re-evaluate.
                            // If sender was dropped, remain in no-timeout mode
                            // and let execution_task/cancel_token branches handle it.
                            continue;
                        }
                    }
                }
            }
        };

        let execution_outcome_label = match &execution_outcome {
            SubagentExecutionOutcome::Completed(_) => "completed",
            SubagentExecutionOutcome::Cancelled => "cancelled",
            SubagentExecutionOutcome::TimedOut => "timed_out",
        };
        debug!(
            "Subagent execution outcome resolved: agent_type={}, session_id={}, dialog_turn_id={}, parent_session_id={}, parent_dialog_turn_id={}, parent_tool_call_id={}, outcome={}, duration_ms={}",
            agent_type,
            session_id,
            dialog_turn_id,
            parent_session_id,
            parent_dialog_turn_id,
            parent_tool_call_id,
            execution_outcome_label,
            subagent_started_at.elapsed().as_millis()
        );

        let result = match execution_outcome {
            SubagentExecutionOutcome::Completed(join_result) => match join_result {
                Ok(result) => result,
                Err(error) => {
                    let _ = self
                        .execution_engine
                        .take_generation_messages(&session_id, &dialog_turn_id);
                    let join_error = OpenBitFunError::tool(format!(
                        "Subagent '{}' failed to join: {}",
                        agent_type, error
                    ));
                    Self::persist_failed_dialog_turn(
                        self.event_queue.as_ref(),
                        self.session_manager.as_ref(),
                        None,
                        &session_id,
                        &dialog_turn_id,
                        &join_error,
                        emit_lifecycle_events,
                    )
                    .await;
                    Self::finalize_persisted_turn_in_workspace_if_needed(
                        self.session_manager.as_ref(),
                        &session_id,
                        &dialog_turn_id,
                        turn_index,
                        &logical_agent_type,
                        &user_input_text,
                        subagent_workspace_path.as_deref(),
                        subagent_session_storage_path.as_deref(),
                        Some(crate::service::session::TurnStatus::Error),
                        None,
                    )
                    .await;
                    error!(
                        "Subagent execution failed to join: agent_type={}, session={}, error={}",
                        agent_type, session_id, error
                    );

                    if let Err(cleanup_err) = self.cleanup_subagent_resources(&session_id).await {
                        warn!(
                            "Failed to cleanup subagent resources after join failure: session={}, error={}",
                            session_id, cleanup_err
                        );
                    }
                    let mut registry = self.subagent_timeout_registry.write().await;
                    registry.remove(&session_id);

                    execution_scope.disarm();
                    return Err(join_error);
                }
            },
            SubagentExecutionOutcome::Cancelled => {
                warn!(
                    "Stopping subagent execution after cancellation: agent_type={}, session={}, dialog_turn_id={}",
                    agent_type, session_id, dialog_turn_id
                );
                subagent_cancel_token.cancel();

                if let Err(error) = self
                    .execution_engine
                    .cancel_dialog_turn(&dialog_turn_id)
                    .await
                {
                    warn!(
                        "Failed to cancel subagent dialog turn after cancellation: dialog_turn_id={}, error={}",
                        dialog_turn_id, error
                    );
                }

                if let Err(error) = tool_pipeline
                    .cancel_dialog_turn_tools(&dialog_turn_id)
                    .await
                {
                    warn!(
                        "Failed to cancel subagent tools after cancellation: dialog_turn_id={}, error={}",
                        dialog_turn_id, error
                    );
                }

                match tokio::time::timeout(SUBAGENT_TIMEOUT_GRACE_PERIOD, &mut execution_task).await
                {
                    Ok(Ok(Ok(_))) | Ok(Ok(Err(_))) => {}
                    Ok(Err(error)) => {
                        warn!(
                            "Subagent join failed during cancellation grace period: agent_type={}, session={}, error={}",
                            agent_type, session_id, error
                        );
                        execution_task.abort();
                    }
                    Err(_) => {
                        warn!(
                            "Subagent did not stop within cancellation grace period, aborting task: agent_type={}, session={}",
                            agent_type, session_id
                        );
                        execution_task.abort();
                    }
                }

                let _ = self
                    .execution_engine
                    .take_generation_messages(&session_id, &dialog_turn_id);

                Self::persist_cancelled_dialog_turn(
                    self.event_queue.as_ref(),
                    self.session_manager.as_ref(),
                    None,
                    &session_id,
                    &dialog_turn_id,
                    emit_lifecycle_events,
                )
                .await;
                Self::finalize_persisted_turn_in_workspace_if_needed(
                    self.session_manager.as_ref(),
                    &session_id,
                    &dialog_turn_id,
                    turn_index,
                    &logical_agent_type,
                    &user_input_text,
                    subagent_workspace_path.as_deref(),
                    subagent_session_storage_path.as_deref(),
                    Some(crate::service::session::TurnStatus::Cancelled),
                    None,
                )
                .await;

                if let Err(cleanup_err) = self.cleanup_subagent_resources(&session_id).await {
                    warn!(
                        "Failed to cleanup subagent resources after cancellation: session={}, error={}",
                        session_id, cleanup_err
                    );
                }
                let mut registry = self.subagent_timeout_registry.write().await;
                registry.remove(&session_id);

                execution_scope.disarm();
                return Err(OpenBitFunError::Cancelled(
                    "Subagent task has been cancelled".to_string(),
                ));
            }
            SubagentExecutionOutcome::TimedOut => {
                warn!(
                    "Stopping subagent execution after timeout: agent_type={}, session={}, dialog_turn_id={}",
                    agent_type, session_id, dialog_turn_id
                );
                subagent_cancel_token.cancel();

                if let Err(error) = self
                    .execution_engine
                    .cancel_dialog_turn(&dialog_turn_id)
                    .await
                {
                    warn!(
                        "Failed to cancel subagent dialog turn after timeout: dialog_turn_id={}, error={}",
                        dialog_turn_id, error
                    );
                }

                if let Err(error) = tool_pipeline
                    .cancel_dialog_turn_tools(&dialog_turn_id)
                    .await
                {
                    warn!(
                        "Failed to cancel subagent tools after timeout: dialog_turn_id={}, error={}",
                        dialog_turn_id, error
                    );
                }

                let partial_timeout_result = match tokio::time::timeout(
                    SUBAGENT_TIMEOUT_GRACE_PERIOD,
                    &mut execution_task,
                )
                .await
                {
                    Ok(Ok(Ok(exec_result))) => {
                        let (_status, response_text) = Self::persist_completed_dialog_turn(
                            self.event_queue.as_ref(),
                            self.session_manager.as_ref(),
                            None,
                            &session_id,
                            &dialog_turn_id,
                            &exec_result,
                            None,
                        )
                        .await;
                        Self::finalize_persisted_turn_in_workspace_if_needed(
                            self.session_manager.as_ref(),
                            &session_id,
                            &dialog_turn_id,
                            turn_index,
                            &logical_agent_type,
                            &user_input_text,
                            subagent_workspace_path.as_deref(),
                            subagent_session_storage_path.as_deref(),
                            Some(crate::service::session::TurnStatus::Completed),
                            None,
                        )
                        .await;
                        if response_text.trim().is_empty() {
                            None
                        } else {
                            Some(SubagentResult::partial_timeout(
                                response_text,
                                timeout_error_message.clone(),
                            ))
                            .map(|result| result.with_session_id(session_id.clone()))
                        }
                    }
                    Ok(Ok(Err(error))) => {
                        debug!(
                            "Subagent returned error during timeout grace period: agent_type={}, session={}, error={}",
                            agent_type, session_id, error
                        );
                        None
                    }
                    Ok(Err(error)) => {
                        warn!(
                            "Subagent join failed during timeout grace period: agent_type={}, session={}, error={}",
                            agent_type, session_id, error
                        );
                        execution_task.abort();
                        None
                    }
                    Err(_) => {
                        warn!(
                            "Subagent did not stop within timeout grace period, aborting task: agent_type={}, session={}",
                            agent_type, session_id
                        );
                        execution_task.abort();
                        None
                    }
                };
                let _ = self
                    .execution_engine
                    .take_generation_messages(&session_id, &dialog_turn_id);

                if let Some(mut partial_result) = partial_timeout_result {
                    warn!(
                        "Subagent timed out with partial output: agent_type={}, session={}, text_len={}",
                        agent_type,
                        session_id,
                        partial_result.text.len()
                    );
                    if let Some(parent_info) = subagent_parent_info.as_ref() {
                        match self
                            .session_manager
                            .record_subagent_partial_timeout(
                                &parent_info.session_id,
                                &parent_info.dialog_turn_id,
                                &logical_agent_type,
                                &partial_result.text,
                                Some("timeout"),
                            )
                            .await
                        {
                            Ok(event) => {
                                partial_result =
                                    partial_result.with_ledger_event_id(event.event_id);
                            }
                            Err(error) => {
                                warn!(
                                    "Failed to persist partial subagent evidence: parent_session_id={}, parent_turn_id={}, agent_type={}, error={}",
                                    parent_info.session_id,
                                    parent_info.dialog_turn_id,
                                    logical_agent_type,
                                    error
                                );
                            }
                        }
                    }
                    if let Err(cleanup_err) = self.cleanup_subagent_resources(&session_id).await {
                        warn!(
                            "Failed to cleanup subagent resources after partial timeout: session={}, error={}",
                            session_id, cleanup_err
                        );
                    }
                    let mut registry = self.subagent_timeout_registry.write().await;
                    registry.remove(&session_id);

                    execution_scope.disarm();
                    return Ok(partial_result);
                }

                let timeout_error = OpenBitFunError::Timeout(timeout_error_message.clone());
                Self::persist_failed_dialog_turn(
                    self.event_queue.as_ref(),
                    self.session_manager.as_ref(),
                    None,
                    &session_id,
                    &dialog_turn_id,
                    &timeout_error,
                    emit_lifecycle_events,
                )
                .await;
                Self::finalize_persisted_turn_in_workspace_if_needed(
                    self.session_manager.as_ref(),
                    &session_id,
                    &dialog_turn_id,
                    turn_index,
                    &logical_agent_type,
                    &user_input_text,
                    subagent_workspace_path.as_deref(),
                    subagent_session_storage_path.as_deref(),
                    Some(crate::service::session::TurnStatus::Error),
                    None,
                )
                .await;

                if let Err(cleanup_err) = self.cleanup_subagent_resources(&session_id).await {
                    warn!(
                        "Failed to cleanup subagent resources after timeout: session={}, error={}",
                        session_id, cleanup_err
                    );
                }
                let mut registry = self.subagent_timeout_registry.write().await;
                registry.remove(&session_id);

                execution_scope.disarm();
                return Err(OpenBitFunError::Timeout(timeout_error_message.clone()));
            }
        };

        // cleanup_guard automatically cleans up token on scope exit (via Drop trait)

        // Persist turn lifecycle before cleaning up the hidden subagent runtime.
        let budget_stop = result.as_ref().ok().and_then(|result| result.budget_stop);
        let (workspace_turn_status, response_text) = match result {
            Ok(exec_result) => {
                Self::persist_completed_dialog_turn(
                    self.event_queue.as_ref(),
                    self.session_manager.as_ref(),
                    None,
                    &session_id,
                    &dialog_turn_id,
                    &exec_result,
                    None,
                )
                .await
            }
            Err(e) => {
                let _ = self
                    .execution_engine
                    .take_generation_messages(&session_id, &dialog_turn_id);
                let turn_status = if matches!(&e, OpenBitFunError::Cancelled(_)) {
                    Self::persist_cancelled_dialog_turn(
                        self.event_queue.as_ref(),
                        self.session_manager.as_ref(),
                        None,
                        &session_id,
                        &dialog_turn_id,
                        emit_lifecycle_events,
                    )
                    .await
                } else {
                    Self::persist_failed_dialog_turn(
                        self.event_queue.as_ref(),
                        self.session_manager.as_ref(),
                        None,
                        &session_id,
                        &dialog_turn_id,
                        &e,
                        emit_lifecycle_events,
                    )
                    .await
                };
                Self::finalize_persisted_turn_in_workspace_if_needed(
                    self.session_manager.as_ref(),
                    &session_id,
                    &dialog_turn_id,
                    turn_index,
                    &logical_agent_type,
                    &user_input_text,
                    subagent_workspace_path.as_deref(),
                    subagent_session_storage_path.as_deref(),
                    Some(turn_status),
                    None,
                )
                .await;
                error!(
                    "Subagent execution failed: session={}, error={}",
                    session_id, e
                );

                if let Err(cleanup_err) = self.cleanup_subagent_resources(&session_id).await {
                    warn!(
                        "Failed to cleanup subagent resources: session={}, error={}",
                        session_id, cleanup_err
                    );
                }
                let mut registry = self.subagent_timeout_registry.write().await;
                registry.remove(&session_id);

                execution_scope.disarm();
                return Err(e);
            }
        };
        Self::finalize_persisted_turn_in_workspace_if_needed(
            self.session_manager.as_ref(),
            &session_id,
            &dialog_turn_id,
            turn_index,
            &logical_agent_type,
            &user_input_text,
            subagent_workspace_path.as_deref(),
            subagent_session_storage_path.as_deref(),
            Some(workspace_turn_status),
            None,
        )
        .await;

        // SubagentStop hooks observe the settled subagent turn. A blocking
        // decision is recorded for the operator; it does not restart the
        // subagent, because its result has already been persisted.
        if let Some(reason) = native_hooks::dispatch_subagent_stop(
            subagent_hook_facts,
            &session_id,
            &agent_type,
            Some(response_text.as_str()).filter(|text| !text.trim().is_empty()),
        )
        .await
        {
            warn!(
                "SubagentStop hook reported a blocking decision after the subagent settled: agent_type={}, session_id={}, reason={}",
                agent_type, session_id, reason
            );
        }

        // Clean up subagent session resources after successful execution
        debug!(
            "Subagent successful execution produced final text: agent_type={}, session_id={}, dialog_turn_id={}, parent_session_id={}, parent_dialog_turn_id={}, parent_tool_call_id={}, text_len={}, duration_ms={}",
            agent_type,
            session_id,
            dialog_turn_id,
            parent_session_id,
            parent_dialog_turn_id,
            parent_tool_call_id,
            response_text.len(),
            subagent_started_at.elapsed().as_millis()
        );
        let cleanup_started_at = Instant::now();
        debug!(
            "Subagent cleanup starting after successful execution: agent_type={}, session_id={}, dialog_turn_id={}, parent_session_id={}, parent_dialog_turn_id={}, parent_tool_call_id={}",
            agent_type,
            session_id,
            dialog_turn_id,
            parent_session_id,
            parent_dialog_turn_id,
            parent_tool_call_id
        );
        if let Err(e) = self.cleanup_subagent_resources(&session_id).await {
            warn!(
                "Failed to cleanup subagent resources: session={}, error={}",
                session_id, e
            );
        } else {
            debug!(
                "Subagent cleanup completed after successful execution: agent_type={}, session_id={}, dialog_turn_id={}, parent_session_id={}, parent_dialog_turn_id={}, parent_tool_call_id={}, cleanup_duration_ms={}",
                agent_type,
                session_id,
                dialog_turn_id,
                parent_session_id,
                parent_dialog_turn_id,
                parent_tool_call_id,
                cleanup_started_at.elapsed().as_millis()
            );
        }
        debug!(
            "Subagent timeout registry removal starting: agent_type={}, session_id={}, dialog_turn_id={}",
            agent_type, session_id, dialog_turn_id
        );
        let mut registry = self.subagent_timeout_registry.write().await;
        registry.remove(&session_id);
        debug!(
            "Subagent timeout registry removal completed: agent_type={}, session_id={}, dialog_turn_id={}, total_duration_ms={}",
            agent_type,
            session_id,
            dialog_turn_id,
            subagent_started_at.elapsed().as_millis()
        );

        debug!(
            "Subagent result returning to caller: agent_type={}, session_id={}, dialog_turn_id={}, parent_session_id={}, parent_dialog_turn_id={}, parent_tool_call_id={}, status=completed, text_len={}, total_duration_ms={}",
            agent_type,
            session_id,
            dialog_turn_id,
            parent_session_id,
            parent_dialog_turn_id,
            parent_tool_call_id,
            response_text.len(),
            subagent_started_at.elapsed().as_millis()
        );
        execution_scope.disarm();
        if let Some(stop) = budget_stop {
            return Ok(
                SubagentResult::partial_budget_exhausted(response_text, stop)
                    .with_session_id(session_id),
            );
        }
        Ok(SubagentResult::completed(response_text).with_session_id(session_id))
    }

    /// Execute subagent task directly
    /// DialogTurnStarted event not needed for now
    ///
    /// Returns SubagentResult with the final text response
    pub(in crate::agentic::coordination) async fn execute_prepared_hidden_subagent(
        &self,
        request: HiddenSubagentExecutionRequest,
        cancel_token: Option<&CancellationToken>,
        timeout_seconds: Option<u64>,
    ) -> OpenBitFunResult<SubagentResult> {
        self.execute_hidden_subagent_internal(request, cancel_token, timeout_seconds)
            .await
    }

    pub(super) async fn await_hidden_subagent_receiver(
        receiver: tokio::sync::oneshot::Receiver<OpenBitFunResult<SubagentResult>>,
    ) -> OpenBitFunResult<SubagentResult> {
        receiver
            .await
            .map_err(|_| OpenBitFunError::tool("Subagent result channel closed".to_string()))?
    }

    pub(super) async fn await_hidden_subagent_cancellation(
        receiver: impl std::future::Future<Output = OpenBitFunResult<SubagentResult>>,
        wait_timeout: Duration,
    ) -> OpenBitFunResult<SubagentResult> {
        match tokio::time::timeout(wait_timeout, receiver).await {
            Ok(result) => result,
            Err(_) => Err(OpenBitFunError::Cancelled(
                "Subagent task has been cancelled".to_string(),
            )),
        }
    }

    pub(crate) async fn execute_subagent(
        &self,
        request: SubagentExecutionRequest,
        cancel_token: Option<&CancellationToken>,
        timeout_seconds: Option<u64>,
    ) -> OpenBitFunResult<SubagentResult> {
        let request = self.prepare_subagent_execution_request(request).await?;
        let Some(scheduler) = get_global_scheduler() else {
            return self
                .execute_prepared_hidden_subagent(request, cancel_token, timeout_seconds)
                .await;
        };
        let submit_result = match scheduler
            .submit_hidden_subagent(request.clone(), timeout_seconds)
            .await
        {
            Ok(submit_result) => submit_result,
            Err(error) => {
                self.cleanup_prepared_hidden_subagent_session_if_unsubmitted(&request)
                    .await;
                return Err(OpenBitFunError::tool(error));
            }
        };
        let receiver = submit_result.receiver;
        let result = if let Some(token) = cancel_token {
            let received = Self::await_hidden_subagent_receiver(receiver);
            tokio::pin!(received);
            tokio::select! {
                _ = token.cancelled() => {
                    scheduler
                        .request_hidden_subagent_cancellation(&submit_result.cancel_handle)
                        .await;
                    Self::await_hidden_subagent_cancellation(
                        &mut received,
                        SUBAGENT_TIMEOUT_GRACE_PERIOD,
                    ).await
                },
                result = &mut received => result,
            }
        } else {
            Self::await_hidden_subagent_receiver(receiver).await
        };
        result
    }

    /// Execute a hidden internal agent without requiring a parent Task/session.
    ///
    /// This is used by background product workers such as memory consolidation,
    /// where the agent must run through the normal tool/model loop but must not
    /// appear as a user-facing session or require a parent subagent relationship.
    pub(crate) async fn execute_internal_agent(
        &self,
        request: InternalAgentExecutionRequest,
        cancel_token: Option<&CancellationToken>,
        timeout_seconds: Option<u64>,
    ) -> OpenBitFunResult<SubagentResult> {
        let task_description = request.task_description.trim().to_string();
        if task_description.is_empty() {
            return Err(OpenBitFunError::Validation(
                "task_description is required when creating an internal agent session".to_string(),
            ));
        }
        let logical_agent_type = request.agent_type.clone();

        let hidden_request = HiddenSubagentExecutionRequest {
            requested_agent_id: None,
            target_session_id: None,
            dialog_turn_id: None,
            session_name: request.session_name,
            agent_type: request.agent_type,
            logical_agent_type: logical_agent_type.clone(),
            session_config: Self::build_session_config_for_workspace(
                request.workspace_id,
                request.model_id,
            )
            .await?,
            initial_messages: vec![Message::user(task_description.clone())],
            user_input_text: task_description.clone(),
            created_by: request.created_by,
            subagent_parent_info: None,
            context: request.context,
            permission_runtime_ceiling: None,
            delegation_policy: request.delegation_policy,
            runtime_tool_restrictions: request.runtime_tool_restrictions,
            prompt_cache_source_session_id: None,
            execution_budget_limits: Some(default_subagent_execution_budget(
                &logical_agent_type,
                &task_description,
            )),
            session_kind: request.session_kind,
            transient: false,
            emit_lifecycle_events: request.emit_lifecycle_events,
            prepared_session_created: false,
            execution_lease: None,
            external_generation_lease: None,
        };

        self.execute_hidden_subagent_internal(hidden_request, cancel_token, timeout_seconds)
            .await
    }

    /// Clean up runtime-only subagent resources.
    ///
    /// Durable and reusable Subagent sessions remain available for follow-up.
    /// A transient fresh-only child has no supported continuation path, so its
    /// existing lifecycle owner releases the Session after terminal cleanup.
    pub(super) async fn cleanup_subagent_resources(
        &self,
        session_id: &str,
    ) -> OpenBitFunResult<()> {
        let cleanup_started_at = Instant::now();
        debug!(
            "Starting subagent resource cleanup: session_id={}",
            session_id
        );

        // Clean up snapshot system resources
        let session = self.session_manager.get_session(session_id);
        if let Some(workspace_id) = session
            .as_ref()
            .and_then(|session| session.config.workspace_id.as_deref())
        {
            debug!(
                "Subagent cleanup stage starting: session_id={}, stage=snapshot_cleanup, workspace_id={}",
                session_id,
                workspace_id
            );
            let stage_started_at = Instant::now();
            if let Ok(snapshot_manager) =
                crate::service::snapshot::ensure_snapshot_manager_for_workspace(workspace_id)
            {
                let snapshot_service = snapshot_manager.get_snapshot_service();
                let snapshot_service = snapshot_service.read().await;
                if let Err(e) = snapshot_service.accept_session(session_id).await {
                    warn!(
                        "Failed to cleanup snapshot system resources: session={}, error={}",
                        session_id, e
                    );
                } else {
                    debug!(
                        "Snapshot system resources cleaned up: session={}",
                        session_id
                    );
                }
            }
            debug!(
                "Subagent cleanup stage completed: session_id={}, stage=snapshot_cleanup, duration_ms={}",
                session_id,
                stage_started_at.elapsed().as_millis()
            );
        }

        if let Some(session) = session.filter(|session| {
            self.session_manager.is_transient_session(session_id)
                && session.config.continuation_policy == SessionContinuationPolicy::FreshOnly
        }) {
            let workspace_path = session
                .config
                .workspace_path
                .as_deref()
                .map(Path::new)
                .ok_or_else(|| {
                    OpenBitFunError::Validation(format!(
                        "Transient subagent workspace binding is missing: {session_id}"
                    ))
                })?;
            self.session_manager
                .discard_transient_session(
                    workspace_path,
                    session.config.remote_connection_id.as_deref(),
                    session.config.remote_ssh_host.as_deref(),
                    session_id,
                )
                .await?;
        }

        debug!(
            "Subagent resource cleanup completed: session_id={}, duration_ms={}",
            session_id,
            cleanup_started_at.elapsed().as_millis()
        );
        Ok(())
    }

    fn should_persist_reused_subagent_user_input_context(
        prepared_target_session_id: Option<&str>,
        prepared_session_created: bool,
        session_id: &str,
    ) -> bool {
        !prepared_session_created && prepared_target_session_id == Some(session_id)
    }

    pub(super) async fn persist_reused_subagent_user_input_context_if_needed(
        &self,
        prepared_target_session_id: Option<&str>,
        prepared_session_created: bool,
        session_id: &str,
        dialog_turn_id: &str,
        user_input_text: &str,
    ) -> OpenBitFunResult<()> {
        if !Self::should_persist_reused_subagent_user_input_context(
            prepared_target_session_id,
            prepared_session_created,
            session_id,
        ) {
            return Ok(());
        }

        let is_computer_use = self
            .session_manager
            .get_session(session_id)
            .is_some_and(|session| session.agent_type == "ComputerUse");
        let user_message = if is_computer_use {
            Message::internal_reminder(InternalReminderKind::Generic, user_input_text)
        } else {
            Message::user(user_input_text.to_string())
                .with_semantic_kind(MessageSemanticKind::ActualUserInput)
        }
        .with_turn_id(dialog_turn_id.to_string());
        self.session_manager
            .add_message(session_id, user_message)
            .await
    }
}
