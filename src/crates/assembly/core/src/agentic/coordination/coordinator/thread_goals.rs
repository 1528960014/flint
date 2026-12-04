//! Thread-goal mutations, steering, and turn continuation.

use super::super::scheduler::clear_thread_goal_continuation_abort;
use super::runtime_ports::{
    runtime_port_error_from_openbitfun, runtime_port_error_preserving_message,
};
use super::turn_context::metadata_bool;
use super::ConversationCoordinator;
use crate::agentic::core::SessionState;
use crate::agentic::events::AgenticEvent;
use crate::agentic::goal_mode::{
    is_usage_limit_error, maybe_build_continuation_after_turn,
    should_skip_goal_continuation_after_turn, thread_goal_status_is_resumable,
    user_facing_thread_goal_error, ThreadGoalRuntime, ThreadGoalStore,
};
use crate::service_agent_runtime::CoreServiceAgentRuntime;
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use log::{debug, info, warn};
use openbitfun_agent_runtime::remote_file_delivery::TOOL_CONTEXT_PEER_DEVICE_CONTROL_KEY;
use openbitfun_runtime_ports::{
    AgentThreadGoalDeliveryKind, AgentThreadGoalDeliveryRequest, ThreadGoal,
    ThreadGoalContinuationPlan, ThreadGoalStatus,
};
use std::path::{Path, PathBuf};
use std::sync::Arc;

impl ConversationCoordinator {
    pub fn thread_goal_runtime(&self, session_id: &str) -> Arc<ThreadGoalRuntime> {
        Arc::clone(
            self.thread_goal_runtimes
                .entry(session_id.to_string())
                .or_insert_with(|| Arc::new(ThreadGoalRuntime::new()))
                .value(),
        )
    }

    async fn lock_thread_goal_operation(
        &self,
        session_id: &str,
    ) -> crate::agentic::keyed_lock::KeyedAsyncLockGuard {
        self.thread_goal_operations.lock(session_id).await
    }

    fn mark_session_goal_active(&self, session_id: &str, goal: &ThreadGoal) {
        let turn_id = self
            .session_manager
            .get_session(session_id)
            .and_then(|session| match session.state {
                SessionState::Processing {
                    current_turn_id, ..
                } => Some(current_turn_id),
                _ => None,
            })
            .unwrap_or_default();
        self.thread_goal_runtime(session_id)
            .mark_turn_started(&turn_id, Some(goal));
    }

    pub(super) fn thread_goal_store(&self) -> ThreadGoalStore<'_> {
        ThreadGoalStore::new(self.session_manager.as_ref())
    }

    async fn resolve_thread_goal_storage_path(
        &self,
        session_id: &str,
        workspace_path: &Path,
    ) -> OpenBitFunResult<PathBuf> {
        if self.session_manager.get_session(session_id).is_some() {
            self.require_main_session_storage_path(session_id).await
        } else {
            Ok(workspace_path.to_path_buf())
        }
    }

    async fn settle_thread_goal_usage(
        &self,
        session_id: &str,
        storage_path: &Path,
    ) -> OpenBitFunResult<Option<ThreadGoal>> {
        let Some(mut goal) = self
            .thread_goal_store()
            .get_thread_goal(session_id, storage_path)
            .await?
        else {
            return Ok(None);
        };
        let Some(runtime) = self
            .thread_goal_runtimes
            .get(session_id)
            .map(|entry| Arc::clone(entry.value()))
        else {
            return Ok(Some(goal));
        };
        if let Some((turn_id, tokens)) = runtime.current_turn_usage() {
            let previous = goal.clone();
            runtime.account_turn_tokens(
                &turn_id,
                tokens,
                &mut goal,
                crate::agentic::goal_mode::now_epoch_seconds(),
            );
            if previous != goal {
                self.thread_goal_store()
                    .persist_thread_goal(session_id, storage_path, Some(goal.clone()))
                    .await?;
                if previous.status != goal.status {
                    self.emit_thread_goal_updated(session_id, Some(goal.clone()))
                        .await;
                }
            }
        }
        Ok(Some(goal))
    }

    pub async fn get_thread_goal(
        &self,
        session_id: &str,
        workspace_path: &Path,
    ) -> OpenBitFunResult<Option<ThreadGoal>> {
        let _goal_guard = self.lock_thread_goal_operation(session_id).await;
        let storage_path = self
            .resolve_thread_goal_storage_path(session_id, workspace_path)
            .await?;
        self.settle_thread_goal_usage(session_id, storage_path.as_path())
            .await
    }

    pub async fn clear_thread_goal(
        &self,
        session_id: &str,
        workspace_path: &Path,
    ) -> OpenBitFunResult<()> {
        let goal_guard = self.lock_thread_goal_operation(session_id).await;
        let storage_path = self
            .resolve_thread_goal_storage_path(session_id, workspace_path)
            .await?;
        // Dropping the goal drops the work it started: capture its turn before the
        // clear releases the goal-to-turn binding.
        let goal_turn = self.goal_driven_turn_id(session_id);
        self.thread_goal_store()
            .clear_thread_goal(session_id, storage_path.as_path())
            .await?;
        self.thread_goal_runtime(session_id).clear_active_goal(None);
        self.emit_thread_goal_updated(session_id, None).await;
        drop(goal_guard);
        if let Some(turn_id) = goal_turn {
            self.stop_goal_driven_turn(session_id, &turn_id).await;
        }
        Ok(())
    }

    pub async fn create_thread_goal(
        &self,
        session_id: &str,
        _workspace_path: &Path,
        objective: String,
        token_budget: Option<i64>,
    ) -> OpenBitFunResult<ThreadGoal> {
        let _goal_guard = self.lock_thread_goal_operation(session_id).await;
        let storage_path = self.require_main_session_storage_path(session_id).await?;
        let goal = self
            .thread_goal_store()
            .create_thread_goal(session_id, storage_path.as_path(), objective, token_budget)
            .await?;
        self.mark_session_goal_active(session_id, &goal);
        self.emit_thread_goal_updated(session_id, Some(goal.clone()))
            .await;
        Ok(goal)
    }

    pub async fn update_thread_goal_objective(
        &self,
        session_id: &str,
        _workspace_path: &Path,
        objective: String,
    ) -> OpenBitFunResult<ThreadGoal> {
        let goal_guard = self.lock_thread_goal_operation(session_id).await;
        let storage_path = self.require_main_session_storage_path(session_id).await?;
        let existing = self
            .thread_goal_store()
            .get_thread_goal(session_id, storage_path.as_path())
            .await?
            .ok_or_else(|| {
                OpenBitFunError::NotFound(format!(
                    "cannot edit goal for session {session_id}: no goal exists"
                ))
            })?;
        // Editing the objective is an explicit goal action, not a status edit: the
        // user is telling the goal what to work on next, so it runs again instead
        // of staying parked on the status the edit was made from. A goal that was
        // paused, blocked or over quota therefore comes back as active.
        let resuming = thread_goal_status_is_resumable(existing.status);
        let result = self
            .thread_goal_store()
            .set_thread_goal(
                session_id,
                storage_path.as_path(),
                Some(objective),
                Some(ThreadGoalStatus::Active),
                None,
                false,
            )
            .await?;
        let objective_changed = existing.objective != result.goal.objective;
        if result.goal.is_active() {
            self.mark_session_goal_active(session_id, &result.goal);
        }
        self.emit_thread_goal_updated(session_id, Some(result.goal.clone()))
            .await;
        drop(goal_guard);
        // Saving the same text through the edit dialog is still the user asking for
        // this goal to run, so a restarting edit delivers its steering either way.
        if result.goal.is_active() && (objective_changed || resuming) {
            if resuming {
                // The edit restarts the goal, so it has to retire what stopped it:
                // until the interrupted turn that paused the goal is abandoned, the
                // objective steering below is parked and the active goal never moves.
                self.release_superseded_interrupted_turn(session_id).await;
                clear_thread_goal_continuation_abort(session_id);
            }
            // The restart is handed over in the background like resume: an idle
            // session makes this steering admit the goal's next turn, and the user is
            // waiting on the edit dialog, not on that turn being admitted.
            self.schedule_thread_goal_steering(
                session_id,
                &result.goal,
                AgentThreadGoalDeliveryKind::ObjectiveUpdated,
            );
        }
        Ok(result.goal)
    }

    pub async fn set_thread_goal_objective(
        &self,
        session_id: &str,
        _workspace_path: &Path,
        objective: String,
        replace_existing: bool,
    ) -> OpenBitFunResult<ThreadGoal> {
        let goal_guard = self.lock_thread_goal_operation(session_id).await;
        let storage_path = self.require_main_session_storage_path(session_id).await?;
        let previous = self
            .thread_goal_store()
            .get_thread_goal(session_id, storage_path.as_path())
            .await?;
        let status = if previous.is_some() && !replace_existing {
            None
        } else {
            Some(ThreadGoalStatus::Active)
        };
        let result = self
            .thread_goal_store()
            .set_thread_goal(
                session_id,
                storage_path.as_path(),
                Some(objective),
                status,
                None,
                replace_existing,
            )
            .await?;
        let objective_changed = previous
            .as_ref()
            .map(|goal| goal.objective != result.goal.objective)
            .unwrap_or(true);
        if result.goal.is_active() {
            self.mark_session_goal_active(session_id, &result.goal);
        }
        self.emit_thread_goal_updated(session_id, Some(result.goal.clone()))
            .await;
        drop(goal_guard);
        if objective_changed && result.goal.is_active() {
            self.apply_objective_updated_steering(session_id, &result.goal)
                .await;
        }
        Ok(result.goal)
    }

    async fn apply_objective_updated_steering(&self, session_id: &str, goal: &ThreadGoal) {
        if !goal.is_active() {
            return;
        }
        let agent_type = match self.session_manager.get_session(session_id) {
            Some(session) => {
                let agent_type = session.agent_type.trim();
                if agent_type.is_empty() {
                    "Standard".to_string()
                } else {
                    agent_type.to_string()
                }
            }
            None => "Standard".to_string(),
        };
        let workspace_path = self
            .require_main_session_workspace(session_id)
            .ok()
            .map(|path| path.to_string_lossy().to_string());
        let (remote_connection_id, remote_ssh_host) = self
            .session_manager
            .get_session(session_id)
            .map(|session| {
                (
                    session.config.remote_connection_id.clone(),
                    session.config.remote_ssh_host.clone(),
                )
            })
            .unwrap_or((None, None));
        let runtime = match CoreServiceAgentRuntime::global_agent_runtime_with_lifecycle_delivery()
        {
            Ok(runtime) => runtime,
            Err(error) => {
                warn!(
                    "Agent runtime lifecycle delivery is not available; objective_updated steering skipped: session_id={}, error={}",
                    session_id, error
                );
                return;
            }
        };
        if let Err(error) = runtime
            .deliver_thread_goal(AgentThreadGoalDeliveryRequest {
                session_id: session_id.to_string(),
                agent_type,
                workspace_path,
                remote_connection_id,
                remote_ssh_host,
                kind: AgentThreadGoalDeliveryKind::ObjectiveUpdated,
                goal: goal.clone(),
            })
            .await
        {
            warn!(
                "Failed to deliver objective_updated steering: session_id={}, error={}",
                session_id,
                CoreServiceAgentRuntime::runtime_error_message(error)
            );
        }
    }

    pub async fn maybe_mark_thread_goal_usage_limited(
        &self,
        session_id: &str,
        error: &OpenBitFunError,
    ) {
        if !is_usage_limit_error(error) {
            return;
        }
        let storage_path = match self.require_main_session_storage_path(session_id).await {
            Ok(path) => path,
            Err(_) => return,
        };
        let Ok(Some(goal)) = self
            .thread_goal_store()
            .get_thread_goal(session_id, storage_path.as_path())
            .await
        else {
            return;
        };
        if !goal.is_active() {
            return;
        }
        if let Err(error) = self
            .set_thread_goal_status(
                session_id,
                storage_path.as_path(),
                ThreadGoalStatus::UsageLimited,
            )
            .await
        {
            warn!(
                "Failed to mark thread goal usage limited: session_id={}, error={}",
                session_id, error
            );
        }
    }

    pub async fn set_thread_goal_status(
        &self,
        session_id: &str,
        _workspace_path: &Path,
        status: ThreadGoalStatus,
    ) -> OpenBitFunResult<ThreadGoal> {
        let goal_guard = self.lock_thread_goal_operation(session_id).await;
        let storage_path = self.require_main_session_storage_path(session_id).await?;
        let previous = self
            .settle_thread_goal_usage(session_id, storage_path.as_path())
            .await?;
        let resuming = status == ThreadGoalStatus::Active
            && previous
                .as_ref()
                .is_some_and(|goal| thread_goal_status_is_resumable(goal.status));
        // Pausing has to stop the goal's turn. The status write below drops the
        // goal-to-turn binding, so capture the turn it currently owns first.
        let paused_goal_turn = if status == ThreadGoalStatus::Paused {
            self.goal_driven_turn_id(session_id)
        } else {
            None
        };
        let result = self
            .thread_goal_store()
            .set_thread_goal(
                session_id,
                storage_path.as_path(),
                None,
                Some(status),
                None,
                false,
            )
            .await?;
        if !result.goal.is_active() {
            self.thread_goal_runtime(session_id).clear_active_goal(None);
        } else if resuming {
            self.mark_session_goal_active(session_id, &result.goal);
        }
        self.emit_thread_goal_updated(session_id, Some(result.goal.clone()))
            .await;
        drop(goal_guard);
        if let Some(turn_id) = paused_goal_turn {
            self.stop_goal_driven_turn(session_id, &turn_id).await;
        }
        if resuming && result.goal.is_active() {
            // Resuming is explicit too: the interruption that paused the goal must
            // not keep parking the steering that starts its next turn.
            self.release_superseded_interrupted_turn(session_id).await;
            clear_thread_goal_continuation_abort(session_id);
            self.schedule_thread_goal_steering(
                session_id,
                &result.goal,
                AgentThreadGoalDeliveryKind::Resumed,
            );
        }
        Ok(result.goal)
    }

    /// Pause an active thread goal after the user manually stops a turn so the UI can offer resume.
    pub async fn pause_thread_goal_after_user_cancel(&self, session_id: &str) {
        let storage_path = match self.require_main_session_storage_path(session_id).await {
            Ok(path) => path,
            Err(error) => {
                debug!(
                    "Skipping thread goal pause after cancel (no workspace): session_id={}, error={}",
                    session_id, error
                );
                return;
            }
        };
        let Ok(Some(goal)) = self
            .thread_goal_store()
            .get_thread_goal(session_id, storage_path.as_path())
            .await
        else {
            return;
        };
        if !goal.is_active() {
            return;
        }
        if let Err(error) = self
            .set_thread_goal_status(session_id, storage_path.as_path(), ThreadGoalStatus::Paused)
            .await
        {
            warn!(
                "Failed to pause thread goal after user cancel: session_id={}, error={}",
                session_id, error
            );
        } else {
            info!(
                "Thread goal paused after user cancel: session_id={}, objective={}",
                session_id, goal.objective
            );
        }
    }

    /// The in-flight turn that is working toward the session's thread goal.
    ///
    /// The goal runtime only binds a goal to a turn while that goal is active, so
    /// a bound turn that is also the session's current turn is exactly the work
    /// the goal owns. Everything else in the session belongs to the user.
    fn goal_driven_turn_id(&self, session_id: &str) -> Option<String> {
        let (turn_id, _) = self.thread_goal_runtime(session_id).current_turn_usage()?;
        if turn_id.is_empty() {
            return None;
        }
        let session = self.session_manager.get_session(session_id)?;
        match session.state {
            SessionState::Processing {
                current_turn_id, ..
            } if current_turn_id == turn_id => Some(turn_id),
            _ => None,
        }
    }

    /// Stop the turn that is working toward a thread goal.
    ///
    /// Pausing or dropping a goal has to stop the work it started: the goal's own
    /// turn keeps issuing rounds on the model and calling tools long after the
    /// goal stopped being active, which reads as a paused or deleted goal that
    /// keeps running. Only the goal's turn is stopped; an unrelated user turn in
    /// the same session keeps running.
    async fn stop_goal_driven_turn(&self, session_id: &str, turn_id: &str) {
        info!(
            "Stopping thread goal turn: session_id={}, turn_id={}",
            session_id, turn_id
        );
        // `Cancelled` is the disposition for work the user stopped. It also ends
        // the recoverable-interruption fence a goal turn would otherwise leave
        // behind, which is what lets the next explicit goal activation start.
        //
        // Stopping a turn can pause the goal it belonged to, so this call reaches
        // back into the goal status write. That cycle is real but shallow, so the
        // future is boxed instead of letting the async state machine recurse.
        let cancellation = Box::pin(self.cancel_dialog_turn(session_id, turn_id)).await;
        if let Err(error) = cancellation {
            warn!(
                "Failed to stop thread goal turn: session_id={}, turn_id={}, error={}",
                session_id, turn_id, error
            );
        }
    }

    /// Drop a dispatch hold an interrupted turn left on the session.
    ///
    /// An interrupted turn parks every submission that is not a user submission
    /// until the user recovers or sends a new turn. A thread goal never submits a
    /// user turn, so an explicit goal activation has to retire that fence first;
    /// otherwise the goal is active with a kickoff that is parked forever.
    async fn release_superseded_interrupted_turn(&self, session_id: &str) {
        let holds_dispatch = match self
            .session_manager
            .latest_dialog_turn_holds_dispatch(session_id)
            .await
        {
            Ok(holds_dispatch) => holds_dispatch,
            Err(error) => {
                warn!(
                    "Failed to inspect the interrupted turn fence for a thread goal: session_id={}, error={}",
                    session_id, error
                );
                return;
            }
        };
        if !holds_dispatch {
            return;
        }
        let interrupted_turn_id = self
            .session_manager
            .get_session(session_id)
            .and_then(|session| session.dialog_turn_ids.last().cloned());
        match self
            .session_manager
            .abandon_interrupted_dialog_turn(session_id, interrupted_turn_id.as_deref())
            .await
        {
            Ok(Some(abandoned_turn_id)) => info!(
                "Retired interrupted turn for thread goal activation: session_id={}, turn_id={}",
                session_id, abandoned_turn_id
            ),
            Ok(None) => {}
            Err(error) => warn!(
                "Failed to retire interrupted turn for thread goal activation: session_id={}, error={}",
                session_id, error
            ),
        }
    }

    /// Hand goal steering to the runtime without waiting for the delivery to finish.
    ///
    /// The runtime injects steering into a running turn, but an idle session makes
    /// it admit the goal's next turn, which costs seconds on a large workspace. The
    /// caller is an interactive command that already persisted the goal state, so it
    /// must not block on turn admission; the delivery outcome is reported by log only.
    fn schedule_thread_goal_steering(
        &self,
        session_id: &str,
        goal: &ThreadGoal,
        kind: AgentThreadGoalDeliveryKind,
    ) {
        if !goal.is_active() {
            return;
        }
        let kind_label = match kind {
            AgentThreadGoalDeliveryKind::Resumed => "resumed",
            AgentThreadGoalDeliveryKind::ObjectiveUpdated => "objective_updated",
        };
        let agent_type = match self.session_manager.get_session(session_id) {
            Some(session) => {
                let agent_type = session.agent_type.trim();
                if agent_type.is_empty() {
                    "Standard".to_string()
                } else {
                    agent_type.to_string()
                }
            }
            None => "Standard".to_string(),
        };
        let workspace_path = self
            .require_main_session_workspace(session_id)
            .ok()
            .map(|path| path.to_string_lossy().to_string());
        let (remote_connection_id, remote_ssh_host) = self
            .session_manager
            .get_session(session_id)
            .map(|session| {
                (
                    session.config.remote_connection_id.clone(),
                    session.config.remote_ssh_host.clone(),
                )
            })
            .unwrap_or((None, None));
        let session_id = session_id.to_string();
        let goal = goal.clone();
        tokio::spawn(async move {
            let runtime =
                match CoreServiceAgentRuntime::global_agent_runtime_with_lifecycle_delivery() {
                    Ok(runtime) => runtime,
                    Err(error) => {
                        warn!(
                            "Agent runtime lifecycle delivery is not available; thread goal steering skipped: session_id={}, kind={}, error={}",
                            session_id, kind_label, error
                        );
                        return;
                    }
                };
            if let Err(error) = runtime
                .deliver_thread_goal(AgentThreadGoalDeliveryRequest {
                    session_id: session_id.clone(),
                    agent_type,
                    workspace_path,
                    remote_connection_id,
                    remote_ssh_host,
                    kind,
                    goal,
                })
                .await
            {
                warn!(
                    "Failed to deliver thread goal steering: session_id={}, kind={}, error={}",
                    session_id,
                    kind_label,
                    CoreServiceAgentRuntime::runtime_error_message(error)
                );
            }
        });
    }

    pub async fn update_thread_goal_status(
        &self,
        session_id: &str,
        workspace_path: &Path,
        status: ThreadGoalStatus,
        turn_id: Option<&str>,
    ) -> OpenBitFunResult<ThreadGoal> {
        if let Some(expected_turn_id) = turn_id {
            let matches = self.session_manager.get_session(session_id).is_some_and(|session| {
                matches!(session.state, SessionState::Processing { current_turn_id, .. } if current_turn_id == expected_turn_id)
            });
            if !matches {
                return Err(OpenBitFunError::Validation(
                    "Cannot update a thread goal from a stale turn".to_string(),
                ));
            }
        }
        let goal = self
            .set_thread_goal_status(session_id, workspace_path, status)
            .await?;
        self.thread_goal_runtime(session_id)
            .clear_active_goal(turn_id);
        Ok(goal)
    }

    pub async fn emit_thread_goal_updated(&self, session_id: &str, goal: Option<ThreadGoal>) {
        let goal = openbitfun_agent_runtime::thread_goal::thread_goal_event_payload(goal);
        self.emit_event(AgenticEvent::ThreadGoalUpdated {
            session_id: session_id.to_string(),
            goal,
        })
        .await;
    }

    pub(super) async fn load_active_thread_goal(
        &self,
        session_id: &str,
    ) -> OpenBitFunResult<Option<ThreadGoal>> {
        let storage_path = self.require_main_session_storage_path(session_id).await?;
        Ok(self
            .thread_goal_store()
            .get_thread_goal(session_id, storage_path.as_path())
            .await?
            .filter(ThreadGoal::is_active))
    }

    /// Activate a plain-prompt objective in the turn being admitted. Do not use
    /// the UI mutation API here: its steering delivery would submit another turn.
    pub(in crate::agentic::coordination) async fn prepare_prompt_thread_goal(
        &self,
        session_id: &str,
        prompt: &str,
    ) -> OpenBitFunResult<Option<ThreadGoal>> {
        let _goal_guard = self.lock_thread_goal_operation(session_id).await;
        use openbitfun_agent_runtime::thread_goal::goal_objective_from_prompt;
        let Some(objective) = goal_objective_from_prompt(prompt) else {
            return Ok(None);
        };
        openbitfun_runtime_ports::validate_thread_goal_objective(objective)
            .map_err(OpenBitFunError::Validation)?;
        if !self.session_manager.should_persist_session_id(session_id) {
            return Err(OpenBitFunError::Validation(
                "Thread goals require a persistent session".to_string(),
            ));
        }
        let storage_path = self.require_main_session_storage_path(session_id).await?;
        let existing = self
            .thread_goal_store()
            .get_thread_goal(session_id, storage_path.as_path())
            .await?;
        // A retried submission must not reset the same active goal's accounting.
        let goal = match existing {
            Some(goal) if goal.is_active() && goal.objective == objective => goal,
            _ => {
                self.thread_goal_store()
                    .set_thread_goal(
                        session_id,
                        storage_path.as_path(),
                        Some(objective.to_string()),
                        Some(ThreadGoalStatus::Active),
                        None,
                        true,
                    )
                    .await?
                    .goal
            }
        };
        self.emit_thread_goal_updated(session_id, Some(goal.clone()))
            .await;
        Ok(Some(goal))
    }

    /// Set a thread goal from `/goal <objective>` (Codex-style direct objective).
    pub async fn activate_session_goal(
        &self,
        session_id: String,
        user_hint: Option<String>,
    ) -> OpenBitFunResult<ThreadGoal> {
        let objective = user_hint.ok_or_else(|| {
            OpenBitFunError::Validation(
                "Goal objective is required. Use /goal <objective>.".to_string(),
            )
        })?;
        let storage_path = self.require_main_session_storage_path(&session_id).await?;
        let existing = self
            .thread_goal_store()
            .get_thread_goal(&session_id, storage_path.as_path())
            .await?;
        let replace_existing = existing.is_some();
        // An explicit goal supersedes a recoverable interruption: the objective
        // steering below is not a user turn, so as long as that interrupted turn
        // fences dispatch the goal would stay active with a parked kickoff.
        self.release_superseded_interrupted_turn(&session_id).await;
        let goal = self
            .set_thread_goal_objective(
                &session_id,
                storage_path.as_path(),
                objective,
                replace_existing,
            )
            .await
            .map_err(user_facing_thread_goal_error)?;
        info!(
            "Thread goal set from /goal: session_id={}, objective={}",
            session_id, goal.objective
        );
        Ok(goal)
    }

    pub(in crate::agentic::coordination) async fn thread_goal_continuation_is_current(
        &self,
        session_id: &str,
        metadata: &serde_json::Value,
    ) -> OpenBitFunResult<bool> {
        Ok(self
            .load_active_thread_goal(session_id)
            .await?
            .is_some_and(|goal| {
                openbitfun_agent_runtime::thread_goal::goal_continuation_matches(&goal, metadata)
            }))
    }

    pub(in crate::agentic::coordination) async fn block_failed_goal_continuation(
        &self,
        session_id: &str,
        metadata: &serde_json::Value,
    ) -> OpenBitFunResult<()> {
        let _goal_guard = self.lock_thread_goal_operation(session_id).await;
        if !self
            .thread_goal_continuation_is_current(session_id, metadata)
            .await?
        {
            return Ok(());
        }
        let storage_path = self.require_main_session_storage_path(session_id).await?;
        let result = self
            .thread_goal_store()
            .set_thread_goal(
                session_id,
                &storage_path,
                None,
                Some(ThreadGoalStatus::Blocked),
                None,
                false,
            )
            .await?;
        self.thread_goal_runtime(session_id).clear_active_goal(None);
        self.emit_thread_goal_updated(session_id, Some(result.goal))
            .await;
        Ok(())
    }

    /// Continue an active thread goal after a dialog turn completes (Codex-style).
    pub async fn prepare_goal_continuation_after_turn(
        &self,
        session_id: &str,
        source_turn_id: &str,
        user_input: &str,
        user_message_metadata: Option<&serde_json::Value>,
        turn_completed: bool,
    ) -> OpenBitFunResult<Option<ThreadGoalContinuationPlan>> {
        let _goal_guard = self.lock_thread_goal_operation(session_id).await;
        if should_skip_goal_continuation_after_turn(user_input, user_message_metadata) {
            return Ok(None);
        }

        let storage_path = match self.require_main_session_storage_path(session_id).await {
            Ok(path) => path,
            Err(_) => return Ok(None),
        };

        let turn_tokens = self
            .thread_goal_runtime(session_id)
            .turn_cumulative_billable_tokens(source_turn_id);

        let goal_before = self
            .thread_goal_store()
            .get_thread_goal(session_id, storage_path.as_path())
            .await?;

        let mut plan = maybe_build_continuation_after_turn(
            &self.thread_goal_store(),
            self.thread_goal_runtime(session_id).as_ref(),
            session_id,
            storage_path.as_path(),
            source_turn_id,
            turn_tokens,
            turn_completed,
        )
        .await?;
        // An automatic continuation still belongs to the originating control
        // surface, even after its controller disconnects.
        if let Some(plan) = plan.as_mut() {
            if let Some(peer) =
                metadata_bool(user_message_metadata, TOOL_CONTEXT_PEER_DEVICE_CONTROL_KEY)
            {
                plan.user_message_metadata[TOOL_CONTEXT_PEER_DEVICE_CONTROL_KEY] =
                    serde_json::json!(peer);
            }
        }

        let goal_after = self
            .thread_goal_store()
            .get_thread_goal(session_id, storage_path.as_path())
            .await?;
        if goal_before.as_ref().map(|goal| goal.status)
            != goal_after.as_ref().map(|goal| goal.status)
        {
            if let Some(goal) = goal_after {
                self.emit_thread_goal_updated(session_id, Some(goal)).await;
            }
        }

        Ok(plan)
    }
}

#[async_trait::async_trait]
impl openbitfun_runtime_ports::AgentThreadGoalManagementPort for ConversationCoordinator {
    async fn get_thread_goal(
        &self,
        request: openbitfun_runtime_ports::AgentThreadGoalGetRequest,
    ) -> openbitfun_runtime_ports::PortResult<Option<ThreadGoal>> {
        openbitfun_core_types::validate_session_id(&request.session_id).map_err(|message| {
            runtime_port_error_preserving_message(OpenBitFunError::Validation(message))
        })?;
        let uses_default_workspace = request.workspace_path == "."
            && request.remote_connection_id.is_none()
            && request.remote_ssh_host.is_none();
        let loaded_session = self.get_session_manager().get_session(&request.session_id);
        let session_is_loaded = loaded_session.is_some();
        let effective_storage_path = if uses_default_workspace && session_is_loaded {
            self.require_main_session_storage_path(&request.session_id)
                .await
                .map_err(runtime_port_error_preserving_message)?
        } else {
            let resolution = match loaded_session.as_ref() {
                Some(session) => {
                    self.resolve_loaded_session_restore_scope(
                        &session.config,
                        &request.workspace_path,
                        request.remote_connection_id.as_deref(),
                        request.remote_ssh_host.as_deref(),
                    )
                    .await
                }
                None => {
                    self.resolve_session_restore_scope(
                        &request.workspace_path,
                        request.remote_connection_id.as_deref(),
                        request.remote_ssh_host.as_deref(),
                    )
                    .await
                }
            };
            resolution
                .map(|resolution| resolution.effective_storage_path)
                .map_err(|error| {
                    let message = format!("Failed to resolve session storage path: {error}");
                    let mut port_error = runtime_port_error_preserving_message(error);
                    port_error.message = message;
                    port_error
                })?
        };
        if !uses_default_workspace || session_is_loaded {
            self.get_session_manager()
                .validate_session_storage_path_binding(
                    &request.session_id,
                    effective_storage_path.as_path(),
                )
                .map_err(runtime_port_error_preserving_message)?;
        }
        self.get_thread_goal(&request.session_id, effective_storage_path.as_path())
            .await
            .map_err(runtime_port_error_preserving_message)
    }

    async fn create_thread_goal(
        &self,
        request: openbitfun_runtime_ports::AgentThreadGoalCreateRequest,
    ) -> openbitfun_runtime_ports::PortResult<ThreadGoal> {
        self.ensure_session_runtime_ownership(
            &request.session_id,
            Some(Path::new(&request.workspace_path)),
        )
        .map_err(runtime_port_error_preserving_message)?;
        self.create_thread_goal(
            &request.session_id,
            std::path::Path::new(&request.workspace_path),
            request.objective,
            request.token_budget,
        )
        .await
        .map_err(runtime_port_error_from_openbitfun)
    }

    async fn update_thread_goal_status(
        &self,
        request: openbitfun_runtime_ports::AgentThreadGoalUpdateStatusRequest,
    ) -> openbitfun_runtime_ports::PortResult<ThreadGoal> {
        self.ensure_session_runtime_ownership(
            &request.session_id,
            Some(Path::new(&request.workspace_path)),
        )
        .map_err(runtime_port_error_preserving_message)?;
        self.update_thread_goal_status(
            &request.session_id,
            std::path::Path::new(&request.workspace_path),
            request.status,
            request.turn_id.as_deref(),
        )
        .await
        .map_err(runtime_port_error_from_openbitfun)
    }
}
