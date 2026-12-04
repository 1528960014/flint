//! In-flight execution, cancellation, and interruption ownership.

use super::super::scheduler::abort_thread_goal_continuation_for_session;
use super::ConversationCoordinator;
use crate::agentic::core::{SessionAgentRouteOwner, SessionKind, SessionState};
use crate::agentic::events::AgenticEvent;
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use dashmap::DashMap;
use log::{debug, info, warn};
use openbitfun_runtime_ports::ThreadGoalStatus;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::time::{sleep, Duration, Instant};

#[derive(Debug)]
pub(super) struct SessionExecutionLease {
    active_counter: Arc<AtomicUsize>,
}

impl Drop for SessionExecutionLease {
    fn drop(&mut self) {
        self.active_counter.fetch_sub(1, Ordering::SeqCst);
    }
}

pub(super) fn lineage_post_admission_cancellation_error(
    error: OpenBitFunError,
    session_id: &str,
    turn_id: &str,
) -> OpenBitFunError {
    OpenBitFunError::OutcomeUnknown(format!(
        "Subagent cancellation was admitted, but its final outcome was not confirmed: session_id={session_id}, turn_id={turn_id}; {error}"
    ))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DialogTurnStopDisposition {
    Cancelled,
    Interrupted,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum InterruptedTurnIntentState {
    Pending,
    Committed,
    Revoked,
}

pub(super) fn interrupted_turn_intent_is_pending(
    intents: &DashMap<String, InterruptedTurnIntentState>,
    key: &str,
) -> bool {
    intents
        .get(key)
        .is_some_and(|state| *state == InterruptedTurnIntentState::Pending)
}

pub(super) fn commit_interrupted_turn_intent(
    intents: &DashMap<String, InterruptedTurnIntentState>,
    key: &str,
) -> bool {
    let Some(mut state) = intents.get_mut(key) else {
        return false;
    };
    match *state {
        InterruptedTurnIntentState::Pending => {
            *state = InterruptedTurnIntentState::Committed;
            true
        }
        InterruptedTurnIntentState::Committed => true,
        InterruptedTurnIntentState::Revoked => false,
    }
}

pub(super) fn revoke_interrupted_turn_intent_or_observe_commit(
    intents: &DashMap<String, InterruptedTurnIntentState>,
    key: &str,
) -> bool {
    let Some(mut state) = intents.get_mut(key) else {
        return false;
    };
    match *state {
        InterruptedTurnIntentState::Pending => {
            *state = InterruptedTurnIntentState::Revoked;
            false
        }
        InterruptedTurnIntentState::Committed => true,
        InterruptedTurnIntentState::Revoked => false,
    }
}

pub(super) fn turn_stop_key(session_id: &str, turn_id: &str) -> String {
    format!("{session_id}\u{1f}{turn_id}")
}

impl ConversationCoordinator {
    /// P0-8: Wait until all in-flight spawn tasks for this session have
    /// drained, or until `deadline` is reached. Returns the number of
    /// in-flight turns still running (0 means fully drained). This is used to
    /// serialize cancel→start so a new turn does not start mutating the
    /// in-memory context cache while a cancelled turn's spawn task is still
    /// finishing its tail.
    pub(super) async fn wait_session_drained(&self, session_id: &str, max_wait: Duration) -> usize {
        let counter = match self.active_turns_per_session.get(session_id) {
            Some(entry) => entry.value().clone(),
            None => return 0,
        };
        let deadline = Instant::now() + max_wait;
        loop {
            let pending = counter.load(Ordering::SeqCst);
            if pending == 0 {
                self.active_turns_per_session
                    .remove_if(session_id, |_, current| {
                        Arc::ptr_eq(current, &counter) && current.load(Ordering::SeqCst) == 0
                    });
                return 0;
            }
            if Instant::now() >= deadline {
                return pending;
            }
            sleep(Duration::from_millis(20)).await;
        }
    }

    pub(super) fn register_session_execution(
        &self,
        session_id: &str,
    ) -> Arc<SessionExecutionLease> {
        let active_counter = self
            .active_turns_per_session
            .entry(session_id.to_string())
            .or_insert_with(|| Arc::new(AtomicUsize::new(0)))
            .clone();
        active_counter.fetch_add(1, Ordering::SeqCst);
        Arc::new(SessionExecutionLease { active_counter })
    }

    pub(crate) async fn wait_for_turn_settlement(
        &self,
        session_id: &str,
        turn_id: &str,
        max_wait: Duration,
    ) -> OpenBitFunResult<()> {
        match self
            .turn_settlements
            .wait(session_id, turn_id, max_wait)
            .await
        {
            super::super::turn_settlement::TurnSettlementWait::Settled => return Ok(()),
            super::super::turn_settlement::TurnSettlementWait::TimedOut => {}
            super::super::turn_settlement::TurnSettlementWait::Unknown => {
                let session = self
                    .session_manager
                    .get_session(session_id)
                    .ok_or_else(|| {
                        OpenBitFunError::NotFound(format!("Session not found: {session_id}"))
                    })?;
                if !session.dialog_turn_ids.iter().any(|known| known == turn_id) {
                    return Err(OpenBitFunError::NotFound(format!(
                        "Dialog turn not found: {turn_id}"
                    )));
                }
                return Err(OpenBitFunError::OutcomeUnknown(format!(
                    "Turn settlement evidence is unavailable: session_id={session_id}, turn_id={turn_id}"
                )));
            }
        }
        Err(OpenBitFunError::Timeout(format!(
            "Turn did not settle before timeout: session_id={session_id}, turn_id={turn_id}, timeout_ms={}",
            max_wait.as_millis()
        )))
    }

    #[cfg(test)]
    pub(in crate::agentic::coordination) fn register_turn_settlement(
        &self,
        session_id: &str,
        turn_id: &str,
    ) -> super::super::turn_settlement::TurnSettlementRegistration {
        self.turn_settlements
            .register_accepted(session_id.to_string(), turn_id.to_string())
    }

    pub(in crate::agentic::coordination) fn try_register_turn_settlement(
        &self,
        session_id: &str,
        turn_id: &str,
    ) -> Option<super::super::turn_settlement::TurnSettlementRegistration> {
        self.turn_settlements
            .try_register_pending(session_id.to_string(), turn_id.to_string())
    }

    #[cfg(test)]
    pub(crate) fn set_active_turn_count_for_test(&self, session_id: &str, count: usize) {
        self.active_turns_per_session
            .insert(session_id.to_string(), Arc::new(AtomicUsize::new(count)));
    }

    /// Strict maintenance barrier for callers that must not overlap an older
    /// turn's tail writes. Unlike normal interactive cancellation, timeout is
    /// returned as an error instead of being treated as best effort.
    pub(crate) async fn ensure_session_execution_drained(
        &self,
        session_id: &str,
        max_wait: Duration,
    ) -> OpenBitFunResult<()> {
        let pending = self.wait_session_drained(session_id, max_wait).await;
        if pending == 0 {
            return Ok(());
        }
        Err(OpenBitFunError::Timeout(format!(
            "Session execution did not drain before maintenance: session_id={session_id}, pending={pending}, timeout_ms={}",
            max_wait.as_millis()
        )))
    }

    /// Cancel dialog turn execution
    /// Immediately set state to Idle to allow new dialog, old turn ends naturally via cancel token
    pub async fn cancel_dialog_turn(
        &self,
        session_id: &str,
        dialog_turn_id: &str,
    ) -> OpenBitFunResult<()> {
        self.cancel_dialog_turn_with_descendant_policy(
            session_id,
            dialog_turn_id,
            true,
            Duration::from_millis(1500),
            DialogTurnStopDisposition::Cancelled,
        )
        .await
    }

    pub async fn interrupt_dialog_turn(
        &self,
        session_id: &str,
        dialog_turn_id: &str,
        drain_timeout: Duration,
    ) -> OpenBitFunResult<()> {
        self.cancel_dialog_turn_with_descendant_policy(
            session_id,
            dialog_turn_id,
            true,
            drain_timeout,
            DialogTurnStopDisposition::Interrupted,
        )
        .await
    }

    pub(crate) async fn cancel_dialog_turn_with_descendant_policy(
        &self,
        session_id: &str,
        dialog_turn_id: &str,
        cancel_descendants: bool,
        drain_timeout: Duration,
        disposition: DialogTurnStopDisposition,
    ) -> OpenBitFunResult<()> {
        info!(
            "Received stop request: dialog_turn_id={}, session_id={}, cancel_descendants={}, disposition={:?}",
            dialog_turn_id, session_id, cancel_descendants, disposition
        );

        if disposition == DialogTurnStopDisposition::Interrupted {
            let session = self
                .session_manager
                .get_session(session_id)
                .ok_or_else(|| {
                    OpenBitFunError::NotFound(format!("Session not found: {session_id}"))
                })?;
            if session.kind != SessionKind::Standard {
                return Err(OpenBitFunError::Validation(
                    "Recoverable interruption is supported only for standard user sessions"
                        .to_string(),
                ));
            }
            if session.config.is_remote_workspace() {
                return Err(OpenBitFunError::Validation(
                    "Recoverable interruption is not available for remote workspaces".to_string(),
                ));
            }
            if session.config.agent_route_owner != SessionAgentRouteOwner::Local {
                return Err(OpenBitFunError::Validation(
                    "Recoverable interruption is unavailable for externally owned agent routes"
                        .to_string(),
                ));
            }
            if !matches!(
                session.state,
                SessionState::Processing { ref current_turn_id, .. }
                    if current_turn_id == dialog_turn_id
            ) {
                if session.dialog_turn_ids.last().map(String::as_str) == Some(dialog_turn_id)
                    && self
                        .session_manager
                        .latest_dialog_turn_holds_dispatch(session_id)
                        .await?
                {
                    debug!(
                        "Ignoring duplicate interruption for an already interrupted turn: session_id={}, turn_id={}",
                        session_id, dialog_turn_id
                    );
                    return Ok(());
                }
                return Err(OpenBitFunError::Validation(format!(
                    "Dialog turn is not the active turn: {dialog_turn_id}"
                )));
            }
            let goal_storage_path = self.require_main_session_storage_path(session_id).await?;
            if self
                .thread_goal_store()
                .get_thread_goal(session_id, goal_storage_path.as_path())
                .await?
                .is_some_and(|goal| {
                    matches!(
                        goal.status,
                        ThreadGoalStatus::Active | ThreadGoalStatus::Paused
                    )
                })
            {
                return Err(OpenBitFunError::Validation(
                    "Use the Thread Goal controls to pause or resume goal work".to_string(),
                ));
            }
            self.interrupted_turn_intents.insert(
                turn_stop_key(session_id, dialog_turn_id),
                InterruptedTurnIntentState::Pending,
            );
        } else {
            self.interrupted_turn_intents
                .remove(&turn_stop_key(session_id, dialog_turn_id));
        }

        if let Some(control) = self.manual_compaction_controls.get(dialog_turn_id) {
            if !control.try_cancel() && control.commit_started() {
                info!(
                    "Ignoring late manual compaction cancellation after commit began: session_id={}, dialog_turn_id={}",
                    session_id, dialog_turn_id
                );
                return Ok(());
            }
        }

        abort_thread_goal_continuation_for_session(session_id);

        let old_state = self
            .session_manager
            .get_session(session_id)
            .map(|s| format!("{:?}", s.state))
            .unwrap_or_else(|| "Unknown".to_string());
        debug!("Current state: {}", old_state);

        // Step 1: Immediately update session state to Idle only if this
        // cancellation still targets the currently processing turn. A delayed
        // cancel request for an older turn must not clear a newer turn.
        debug!("Conditionally updating session state to Idle for cancelled turn");
        let state_update_result = if disposition == DialogTurnStopDisposition::Cancelled {
            self.session_manager
                .update_session_state_for_turn_if_processing(
                    session_id,
                    dialog_turn_id,
                    SessionState::Idle,
                )
                .await
        } else {
            Ok(false)
        };

        // A persistence failure can occur after SessionManager has already
        // changed the in-memory state. Cancellation has been admitted at that
        // point, so it must still reach the engine, tools, and descendants.
        // Preserve the error for the caller, but never return before sending
        // those signals.
        let (state_updated, state_update_error) = match state_update_result {
            Ok(state_updated) => (state_updated, None),
            Err(error) => {
                let updated_in_memory = self
                    .session_manager
                    .get_session(session_id)
                    .map(|session| matches!(session.state, SessionState::Idle))
                    .unwrap_or(false);
                warn!(
                    "Failed to persist cancelled Session state; cancellation signals will still be delivered: session_id={}, dialog_turn_id={}, error={}",
                    session_id, dialog_turn_id, error
                );
                (updated_in_memory, Some(error))
            }
        };

        let new_state = self
            .session_manager
            .get_session(session_id)
            .map(|s| format!("{:?}", s.state))
            .unwrap_or_else(|| "Unknown".to_string());
        debug!("State updated: {} -> {}", old_state, new_state);

        // Step 2: Immediately send state change event only when this cancel
        // actually changed the active turn state.
        if state_updated {
            self.emit_event(AgenticEvent::SessionStateChanged {
                session_id: session_id.to_string(),
                new_state: "idle".to_string(),
            })
            .await;
            debug!("Session state change event sent");
            self.pause_thread_goal_after_user_cancel(session_id).await;
        } else {
            debug!(
                "Skipped idle event for stale cancellation: session_id={}, dialog_turn_id={}",
                session_id, dialog_turn_id
            );
        }

        // Step 3: Trigger cancellation tokens so the running turn unwinds. We
        // do this synchronously (not spawn) because the calls themselves are
        // cheap (just signalling tokens); the actual long-running work
        // (waiting for the spawn task to drain) is handled via
        // `wait_session_drained` below.
        if let Err(e) = self
            .execution_engine
            .cancel_dialog_turn(dialog_turn_id)
            .await
        {
            warn!("Failed to cancel execution engine: {}", e);
        }
        if let Err(e) = self
            .tool_pipeline
            .cancel_dialog_turn_tools(dialog_turn_id)
            .await
        {
            warn!("Failed to cancel tool execution: {}", e);
        }

        if cancel_descendants {
            self.cancel_active_subagents_for_parent_turn(session_id, dialog_turn_id);
        }

        // Step 4: Wait briefly for the spawn task that owns this turn to drain
        // its in-memory message writes before returning. Capped so the RPC
        // never blocks longer than ~1.5s — beyond that we let the new turn
        // proceed and rely on the cancellation token already being signalled.
        let pending = self.wait_session_drained(session_id, drain_timeout).await;
        if pending > 0 {
            warn!(
                "Cancelled turn did not fully drain within {}ms: session_id={}, dialog_turn_id={}, pending={}",
                drain_timeout.as_millis(),
                session_id, dialog_turn_id, pending
            );
            if disposition == DialogTurnStopDisposition::Interrupted {
                let key = turn_stop_key(session_id, dialog_turn_id);
                // Atomically revoke a still-pending interrupt, or observe that
                // the execution owner already committed the durable recovery
                // fact. A separate persistence read leaves a read-to-revoke
                // race where hard cancellation can overwrite a committed
                // Interrupted turn while its terminal event is still in flight.
                if revoke_interrupted_turn_intent_or_observe_commit(
                    self.interrupted_turn_intents.as_ref(),
                    &key,
                ) {
                    self.interrupted_turn_intents.remove(&key);
                    info!(
                        "Interrupted turn committed before execution tail drained: session_id={}, turn_id={}",
                        session_id, dialog_turn_id
                    );
                    return Ok(());
                }
                return Err(OpenBitFunError::Timeout(format!(
                    "Interrupted turn did not settle within {}ms: session_id={}, turn_id={}",
                    drain_timeout.as_millis(),
                    session_id,
                    dialog_turn_id
                )));
            }
        } else {
            debug!(
                "Cancelled turn fully drained: session_id={}, dialog_turn_id={}",
                session_id, dialog_turn_id
            );
        }

        if disposition == DialogTurnStopDisposition::Interrupted {
            self.interrupted_turn_intents
                .remove(&turn_stop_key(session_id, dialog_turn_id));
        }

        if let Some(error) = state_update_error {
            return Err(error);
        }

        Ok(())
    }

    pub async fn cancel_active_turn_for_session(
        &self,
        session_id: &str,
        wait_timeout: Duration,
    ) -> OpenBitFunResult<Option<String>> {
        self.cancel_active_turn_for_session_with_descendant_policy(session_id, wait_timeout, true)
            .await
    }

    /// Cancel only the target session when `cancel_descendants` is false.
    pub async fn cancel_active_turn_for_session_with_descendant_policy(
        &self,
        session_id: &str,
        wait_timeout: Duration,
        cancel_descendants: bool,
    ) -> OpenBitFunResult<Option<String>> {
        abort_thread_goal_continuation_for_session(session_id);

        let Some(session) = self.session_manager.get_session(session_id) else {
            return Ok(None);
        };

        let SessionState::Processing {
            current_turn_id, ..
        } = session.state
        else {
            return Ok(None);
        };

        let deadline = Instant::now() + wait_timeout;
        let drain_timeout = std::cmp::min(
            Duration::from_millis(1500),
            deadline.saturating_duration_since(Instant::now()),
        );
        self.cancel_dialog_turn_with_descendant_policy(
            session_id,
            &current_turn_id,
            cancel_descendants,
            drain_timeout,
            DialogTurnStopDisposition::Cancelled,
        )
        .await?;

        while self.execution_engine.has_active_turn(&current_turn_id) {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                warn!(
                    "Timed out waiting for active turn cancellation: session_id={}, dialog_turn_id={}, timeout_ms={}",
                    session_id,
                    current_turn_id,
                    wait_timeout.as_millis()
                );
                return Err(OpenBitFunError::Timeout(format!(
                    "Active turn cancellation did not drain before timeout: session_id={session_id}, dialog_turn_id={current_turn_id}, timeout_ms={}",
                    wait_timeout.as_millis()
                )));
            }
            sleep(std::cmp::min(Duration::from_millis(50), remaining)).await;
        }

        Ok(Some(current_turn_id))
    }

    pub(crate) async fn cancel_loaded_lineage_session_in_storage(
        &self,
        storage_path: &Path,
        session_id: &str,
        expected_active_turn_id: Option<&str>,
        wait_timeout: Duration,
    ) -> OpenBitFunResult<Option<String>> {
        let deadline = Instant::now() + wait_timeout;
        let _mutation_guard = tokio::time::timeout(
            wait_timeout,
            self.session_manager.acquire_session_mutation(session_id),
        )
        .await
        .map_err(|_| {
            OpenBitFunError::Timeout(format!(
                "Timed out acquiring the Session lifecycle lease before lineage cancellation: session_id={session_id}"
            ))
        })??;
        if !self
            .session_manager
            .is_session_loaded_from_storage_path(storage_path, session_id)?
        {
            return Ok(None);
        }
        let active_turn_id = self
            .session_manager
            .get_session(session_id)
            .and_then(|session| match session.state {
                SessionState::Processing {
                    current_turn_id, ..
                } => Some(current_turn_id),
                _ => None,
            });
        if active_turn_id.as_deref() != expected_active_turn_id {
            return Err(OpenBitFunError::OutcomeUnknown(format!(
                "Subagent Session active Turn changed before cancellation: session_id={session_id}, expected_turn_id={}, active_turn_id={}",
                expected_active_turn_id.unwrap_or("none"),
                active_turn_id.as_deref().unwrap_or("none")
            )));
        }
        if active_turn_id.is_none() {
            return Ok(None);
        }
        // Match the Session abort semantics used by OpenCode: interrupting an
        // inspected subagent stops the execution subtree rooted at that Session.
        // A running Task is part of the selected Turn, so preserving its child
        // while cancelling the owning Tool would leave the parent Turn unsettled.
        self.cancel_active_turn_for_session_with_descendant_policy(
            session_id,
            deadline.saturating_duration_since(Instant::now()),
            true,
        )
        .await
        .map_err(|error| {
            lineage_post_admission_cancellation_error(
                error,
                session_id,
                active_turn_id
                    .as_deref()
                    .expect("active turn was checked before cancellation"),
            )
        })
    }
}

#[async_trait::async_trait]
impl openbitfun_runtime_ports::AgentTurnCancellationPort for ConversationCoordinator {
    async fn cancel_turn(
        &self,
        request: openbitfun_runtime_ports::AgentTurnCancellationRequest,
    ) -> openbitfun_runtime_ports::PortResult<openbitfun_runtime_ports::AgentTurnCancellationResult>
    {
        let session_id = request.session_id;
        if let Some(turn_id) = request.turn_id {
            self.cancel_dialog_turn(&session_id, &turn_id)
                .await
                .map_err(|error| {
                    openbitfun_runtime_ports::PortError::new(
                        openbitfun_runtime_ports::PortErrorKind::Backend,
                        error.to_string(),
                    )
                })?;

            return Ok(openbitfun_runtime_ports::AgentTurnCancellationResult {
                session_id,
                turn_id: Some(turn_id),
                requested: true,
            });
        }

        let wait_timeout = Duration::from_millis(request.wait_timeout_ms.unwrap_or(1500));
        let cancelled_turn_id = self
            .cancel_active_turn_for_session_with_descendant_policy(
                &session_id,
                wait_timeout,
                request.cancel_descendants,
            )
            .await
            .map_err(|error| {
                openbitfun_runtime_ports::PortError::new(
                    openbitfun_runtime_ports::PortErrorKind::Backend,
                    error.to_string(),
                )
            })?;
        let requested = cancelled_turn_id.is_some();

        Ok(openbitfun_runtime_ports::AgentTurnCancellationResult {
            session_id,
            turn_id: cancelled_turn_id,
            requested,
        })
    }

    async fn interrupt_turn(
        &self,
        request: openbitfun_runtime_ports::AgentTurnInterruptionRequest,
    ) -> openbitfun_runtime_ports::PortResult<openbitfun_runtime_ports::AgentTurnInterruptionResult>
    {
        let wait_timeout = Duration::from_millis(request.wait_timeout_ms.unwrap_or(30_000));
        self.interrupt_dialog_turn(&request.session_id, &request.turn_id, wait_timeout)
            .await
            .map_err(|error| {
                openbitfun_runtime_ports::PortError::new(
                    match error {
                        OpenBitFunError::Validation(_) => {
                            openbitfun_runtime_ports::PortErrorKind::InvalidRequest
                        }
                        OpenBitFunError::NotFound(_) => {
                            openbitfun_runtime_ports::PortErrorKind::NotFound
                        }
                        _ => openbitfun_runtime_ports::PortErrorKind::Backend,
                    },
                    error.to_string(),
                )
            })?;
        Ok(openbitfun_runtime_ports::AgentTurnInterruptionResult {
            session_id: request.session_id,
            turn_id: request.turn_id,
            requested: true,
        })
    }
}
