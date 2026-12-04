//! Background subagent submission, outcomes, cancellation, and parent wakeups.

use super::super::coordination_store::BackgroundTaskRegistration;
use super::super::scheduler::{get_global_scheduler, HiddenSubagentQueueCancelHandle};
use super::super::{BackgroundSubagentWaitMode, BackgroundSubagentWaitResult};
use super::subagent_execution::SUBAGENT_TIMEOUT_GRACE_PERIOD;
use super::{get_global_coordinator, ConversationCoordinator, SubagentExecutionRequest};
use crate::agentic::agents::get_agent_registry;
use crate::agentic::tools::pipeline::SubagentParentInfo;
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use log::{debug, warn};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;

pub(super) const AGENT_SPAWN_TOOL_NAME: &str = "AgentSpawn";

#[derive(Debug, Clone)]
pub struct BackgroundSubagentStartResult {
    pub bg_task_id: String,
    pub agent_id: String,
}

#[derive(Clone)]
pub(super) enum BackgroundSubagentCancelTarget {
    Scheduler(HiddenSubagentQueueCancelHandle),
    Direct(CancellationToken),
}

#[derive(Clone)]
pub(super) struct BackgroundSubagentTaskControl {
    parent_session_id: String,
    subagent_session_id: String,
    suppress_delivery: Arc<AtomicBool>,
    cancel_target: BackgroundSubagentCancelTarget,
}

impl ConversationCoordinator {
    pub(super) fn register_background_subagent_task(
        &self,
        task_pk: i64,
        parent_session_id: String,
        subagent_session_id: String,
        cancel_target: BackgroundSubagentCancelTarget,
    ) -> Arc<AtomicBool> {
        let suppress_delivery = Arc::new(AtomicBool::new(false));
        self.background_subagent_tasks.insert(
            task_pk,
            BackgroundSubagentTaskControl {
                parent_session_id,
                subagent_session_id,
                suppress_delivery: suppress_delivery.clone(),
                cancel_target,
            },
        );
        suppress_delivery
    }

    #[cfg(test)]
    pub(crate) fn register_background_subagent_task_for_test(
        &self,
        task_pk: i64,
        parent_session_id: &str,
        subagent_session_id: &str,
    ) {
        self.register_background_subagent_task(
            task_pk,
            parent_session_id.to_string(),
            subagent_session_id.to_string(),
            BackgroundSubagentCancelTarget::Direct(CancellationToken::new()),
        );
    }

    pub(crate) async fn cancel_background_subagents_for_parent(
        &self,
        parent_session_id: &str,
        subagent_session_id: &str,
        cancel_descendants: bool,
    ) -> OpenBitFunResult<usize> {
        self.load_owned_subagent_session(subagent_session_id, parent_session_id)
            .await?;

        let descendant_session_ids = if cancel_descendants {
            let mut descendant_session_ids =
                self.active_background_descendant_session_ids(subagent_session_id);
            descendant_session_ids.extend(
                self.background_subagent_outcomes
                    .agent_subtree_session_ids_postorder(subagent_session_id)
                    .await?,
            );
            descendant_session_ids
        } else {
            std::collections::HashSet::new()
        };
        let controls = self.claim_background_subagent_controls(|control| {
            (control.parent_session_id == parent_session_id
                && control.subagent_session_id == subagent_session_id)
                || descendant_session_ids.contains(&control.subagent_session_id)
        });
        let task_pks = controls
            .iter()
            .map(|(task_pk, _)| *task_pk)
            .collect::<Vec<_>>();
        let cancelled = self
            .cancel_background_subagent_controls(controls, cancel_descendants)
            .await?;
        self.background_subagent_outcomes.cancel(&task_pks).await;
        // Direct user turns have no background task control. Cancel them through
        // the same scheduler boundary as other Session lifecycle operations.
        let mut session_ids = descendant_session_ids;
        session_ids.insert(subagent_session_id.to_string());
        let deadline = Instant::now() + Duration::from_secs(30);
        for session_id in session_ids {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if let Some(scheduler) = get_global_scheduler() {
                scheduler
                    .cancel_active_turn_for_session_with_descendant_policy(
                        &session_id,
                        remaining,
                        cancel_descendants,
                    )
                    .await?;
            } else {
                self.cancel_active_turn_for_session_with_descendant_policy(
                    &session_id,
                    remaining,
                    cancel_descendants,
                )
                .await?;
            }
        }
        Ok(cancelled)
    }

    pub(crate) async fn cancel_background_subagents_for_parent_session(
        &self,
        parent_session_id: &str,
    ) -> OpenBitFunResult<Vec<String>> {
        let controls = self.claim_background_subagent_controls(|control| {
            control.parent_session_id == parent_session_id
        });
        let subagent_session_ids = controls
            .iter()
            .map(|(_, control)| control.subagent_session_id.clone())
            .collect::<Vec<_>>();
        let task_pks = controls
            .iter()
            .map(|(task_pk, _)| *task_pk)
            .collect::<Vec<_>>();
        self.cancel_background_subagent_controls(controls, true)
            .await?;
        self.background_subagent_outcomes.cancel(&task_pks).await;
        Ok(subagent_session_ids)
    }

    #[cfg(test)]
    pub(crate) async fn wait_for_background_subagent_outcomes(
        &self,
        parent_session_id: &str,
        bg_task_ids: &[String],
        wait_mode: BackgroundSubagentWaitMode,
        timeout: Duration,
        delivered_parent_dialog_turn_id: &str,
        cancellation_token: Option<&CancellationToken>,
        round_injection_preemption_token: Option<&CancellationToken>,
    ) -> OpenBitFunResult<BackgroundSubagentWaitResult> {
        self.wait_for_background_subagent_outcomes_with_selection(
            parent_session_id,
            bg_task_ids,
            true,
            wait_mode,
            timeout,
            delivered_parent_dialog_turn_id,
            cancellation_token,
            round_injection_preemption_token,
        )
        .await
    }

    pub(crate) async fn wait_for_background_subagent_outcomes_with_selection(
        &self,
        parent_session_id: &str,
        bg_task_ids: &[String],
        select_all_when_empty: bool,
        wait_mode: BackgroundSubagentWaitMode,
        timeout: Duration,
        delivered_parent_dialog_turn_id: &str,
        cancellation_token: Option<&CancellationToken>,
        round_injection_preemption_token: Option<&CancellationToken>,
    ) -> OpenBitFunResult<BackgroundSubagentWaitResult> {
        self.background_subagent_outcomes
            .wait_for(
                parent_session_id,
                bg_task_ids,
                select_all_when_empty,
                wait_mode,
                timeout,
                delivered_parent_dialog_turn_id,
                cancellation_token,
                round_injection_preemption_token,
            )
            .await
    }

    fn claim_background_subagent_controls(
        &self,
        matches: impl Fn(&BackgroundSubagentTaskControl) -> bool,
    ) -> Vec<(i64, BackgroundSubagentTaskControl)> {
        let candidate_ids = self
            .background_subagent_tasks
            .iter()
            .filter(|entry| matches(entry.value()))
            .map(|entry| *entry.key())
            .collect::<Vec<_>>();
        candidate_ids
            .into_iter()
            .filter_map(|task_pk| {
                self.background_subagent_tasks
                    .remove_if(&task_pk, |_task_pk, control| {
                        if !matches(control) {
                            return false;
                        }
                        control.suppress_delivery.store(true, Ordering::SeqCst);
                        true
                    })
            })
            .collect()
    }

    fn active_background_descendant_session_ids(
        &self,
        root_session_id: &str,
    ) -> std::collections::HashSet<String> {
        let mut descendants = std::collections::HashSet::new();
        let mut frontier = vec![root_session_id.to_string()];
        while let Some(parent_session_id) = frontier.pop() {
            for entry in self.background_subagent_tasks.iter() {
                let control = entry.value();
                if control.parent_session_id == parent_session_id
                    && descendants.insert(control.subagent_session_id.clone())
                {
                    frontier.push(control.subagent_session_id.clone());
                }
            }
        }
        descendants
    }

    async fn cancel_background_subagent_controls(
        &self,
        controls: Vec<(i64, BackgroundSubagentTaskControl)>,
        cancel_descendants: bool,
    ) -> OpenBitFunResult<usize> {
        for (task_pk, control) in &controls {
            debug!(
                "Cancelling background subagent task: task_pk={}, parent_session_id={}, subagent_session_id={}",
                task_pk, control.parent_session_id, control.subagent_session_id
            );
            match &control.cancel_target {
                BackgroundSubagentCancelTarget::Scheduler(handle) => {
                    if let Some(scheduler) = get_global_scheduler() {
                        scheduler
                            .request_hidden_subagent_cancellation_with_descendant_policy(
                                handle,
                                cancel_descendants,
                            )
                            .await;
                    } else {
                        warn!(
                            "Cannot cancel scheduler-backed background subagent because scheduler is unavailable: task_pk={}, subagent_session_id={}",
                            task_pk, control.subagent_session_id
                        );
                    }
                }
                BackgroundSubagentCancelTarget::Direct(token) => {
                    token.cancel();
                }
            }
        }

        Ok(controls.len())
    }

    pub(crate) async fn start_background_subagent(
        &self,
        request: SubagentExecutionRequest,
        timeout_seconds: Option<u64>,
        // Tool cancellation is narrower than parent-turn cancellation: round
        // injection cancels the Tool while keeping the dialog turn alive.
        tool_cancellation_token: Option<CancellationToken>,
    ) -> OpenBitFunResult<BackgroundSubagentStartResult> {
        if tool_cancellation_token
            .as_ref()
            .is_some_and(CancellationToken::is_cancelled)
        {
            return Err(OpenBitFunError::Cancelled(
                "Background subagent start was cancelled".to_string(),
            ));
        }
        let request = self
            .resolve_hidden_subagent_execution_request(request)
            .await?;
        let mut request = self
            .prepare_hidden_subagent_execution_request(request)
            .await?;
        let is_swarm =
            request.delegation_policy.scope == openbitfun_runtime_ports::DelegationScope::Swarm;
        if tool_cancellation_token
            .as_ref()
            .is_some_and(CancellationToken::is_cancelled)
        {
            self.cleanup_prepared_hidden_subagent_session_if_unsubmitted(&request)
                .await;
            return Err(OpenBitFunError::Cancelled(
                "Background subagent start was cancelled".to_string(),
            ));
        }
        let subagent_dialog_turn_id = request.ensure_dialog_turn_id();
        let subagent_session_id = request
            .target_session_id()
            .ok_or_else(|| {
                OpenBitFunError::Validation(
                    "prepared hidden subagent request is missing target_session_id".to_string(),
                )
            })?
            .to_string();
        let subagent_parent_info = match request.subagent_parent_info.clone() {
            Some(info) => info,
            None => {
                self.cleanup_prepared_hidden_subagent_session_if_unsubmitted(&request)
                    .await;
                return Err(OpenBitFunError::Validation(
                    "subagent_parent_info is required when creating a background subagent session"
                        .to_string(),
                ));
            }
        };
        let parent_session = match self
            .session_manager
            .get_session(&subagent_parent_info.session_id)
        {
            Some(session) => session,
            None => {
                self.cleanup_prepared_hidden_subagent_session_if_unsubmitted(&request)
                    .await;
                return Err(OpenBitFunError::NotFound(format!(
                    "Parent session not found: {}",
                    subagent_parent_info.session_id
                )));
            }
        };
        let is_new_swarm_node = is_swarm && request.prepared_session_created;
        if is_new_swarm_node {
            let parent_can_delegate = get_agent_registry()
                .can_delegate_in_swarm(
                    &parent_session.agent_type,
                    parent_session.config.workspace_id.as_deref(),
                )
                .await;
            if let Err(error) = self
                .background_subagent_outcomes
                .reserve_swarm_child(
                    &subagent_parent_info.session_id,
                    &subagent_session_id,
                    &parent_session.agent_type,
                    &request.logical_agent_type,
                    request.delegation_policy.nesting_depth,
                    parent_can_delegate,
                )
                .await
            {
                self.cleanup_prepared_hidden_subagent_session_if_unsubmitted(&request)
                    .await;
                return Err(error);
            }
        }
        let coordinator = match get_global_coordinator() {
            Some(coordinator) => coordinator,
            None => {
                if is_new_swarm_node {
                    let _ = self
                        .background_subagent_outcomes
                        .rollback_swarm_child(&subagent_session_id)
                        .await;
                }
                self.cleanup_prepared_hidden_subagent_session_if_unsubmitted(&request)
                    .await;
                return Err(OpenBitFunError::service(
                    "Coordinator not initialized".to_string(),
                ));
            }
        };
        let registered_task = match self
            .background_subagent_outcomes
            .register(BackgroundTaskRegistration {
                parent_session_id: subagent_parent_info.session_id.clone(),
                requested_agent_id: request.requested_agent_id.clone(),
                child_session_id: subagent_session_id.clone(),
                parent_dialog_turn_id: subagent_parent_info.dialog_turn_id.clone(),
                parent_tool_call_id: subagent_parent_info.tool_call_id.clone(),
                child_dialog_turn_id: subagent_dialog_turn_id.clone(),
            })
            .await
        {
            Ok(registered_task) => registered_task,
            Err(error) => {
                if is_new_swarm_node {
                    let _ = self
                        .background_subagent_outcomes
                        .rollback_swarm_child(&subagent_session_id)
                        .await;
                }
                self.cleanup_prepared_hidden_subagent_session_if_unsubmitted(&request)
                    .await;
                return Err(error);
            }
        };
        let task_pk = registered_task.task_pk;
        let bg_task_id = registered_task.bg_task_id;
        let agent_id = registered_task.agent_id;
        if tool_cancellation_token
            .as_ref()
            .is_some_and(CancellationToken::is_cancelled)
        {
            let cleanup_is_safe = match self
                .background_subagent_outcomes
                .discard(task_pk, request.prepared_session_created)
                .await
            {
                Ok(released_agent_reservation) => {
                    !request.prepared_session_created || released_agent_reservation
                }
                Err(error) => {
                    warn!(
                        "Failed to discard cancelled background task start; preserving the prepared session: task_pk={}, error={}",
                        task_pk, error
                    );
                    false
                }
            };
            if cleanup_is_safe {
                self.cleanup_prepared_hidden_subagent_session_if_unsubmitted(&request)
                    .await;
                if is_new_swarm_node {
                    let _ = self
                        .background_subagent_outcomes
                        .rollback_swarm_child(&subagent_session_id)
                        .await;
                }
            }
            return Err(OpenBitFunError::Cancelled(
                "Background subagent start was cancelled".to_string(),
            ));
        }
        // Every background child remains cancellable through its owning parent
        // turn. This covers the interval before the child has entered
        // `active_subagent_executions`; the explicit descendant cascade handles
        // executions that have already been registered.
        let parent_cancel_token = self
            .execution_engine
            .cancel_token_for_dialog_turn(&subagent_parent_info.dialog_turn_id)
            .map(|token| token.child_token());

        if let Some(scheduler) = get_global_scheduler() {
            let submit_result = match scheduler
                .submit_hidden_subagent(request.clone(), timeout_seconds)
                .await
            {
                Ok(submit_result) => submit_result,
                Err(error) => {
                    let cleanup_is_safe = match self
                        .background_subagent_outcomes
                        .discard(task_pk, request.prepared_session_created)
                        .await
                    {
                        Ok(released_agent_reservation) => {
                            !request.prepared_session_created || released_agent_reservation
                        }
                        Err(discard_error) => {
                            warn!(
                                "Failed to discard unsubmitted background task; preserving the prepared session: task_pk={}, error={}",
                                task_pk, discard_error
                            );
                            false
                        }
                    };
                    if cleanup_is_safe {
                        self.cleanup_prepared_hidden_subagent_session_if_unsubmitted(&request)
                            .await;
                        if is_new_swarm_node {
                            let _ = self
                                .background_subagent_outcomes
                                .rollback_swarm_child(&subagent_session_id)
                                .await;
                        }
                    }
                    return Err(OpenBitFunError::tool(error));
                }
            };
            let receiver = submit_result.receiver;
            let cancel_handle = submit_result.cancel_handle.clone();
            let scheduler_for_cancel = scheduler.clone();
            let suppress_delivery = self.register_background_subagent_task(
                task_pk,
                subagent_parent_info.session_id.clone(),
                subagent_session_id.clone(),
                BackgroundSubagentCancelTarget::Scheduler(cancel_handle.clone()),
            );
            self.stamp_subagent_link_on_parent_tool_item(
                &subagent_parent_info,
                &subagent_session_id,
                &subagent_dialog_turn_id,
            )
            .await;
            let background_subagent_tasks = self.background_subagent_tasks.clone();
            let background_subagent_outcomes = self.background_subagent_outcomes.clone();

            tokio::spawn(async move {
                let result = match (parent_cancel_token, tool_cancellation_token) {
                    (Some(parent_token), Some(tool_token)) => {
                        let received = Self::await_hidden_subagent_receiver(receiver);
                        tokio::pin!(received);
                        tokio::select! {
                            _ = parent_token.cancelled() => {
                                scheduler_for_cancel
                                    .request_hidden_subagent_cancellation(&cancel_handle)
                                    .await;
                                Self::await_hidden_subagent_cancellation(
                                    &mut received,
                                    SUBAGENT_TIMEOUT_GRACE_PERIOD,
                                ).await
                            },
                            _ = tool_token.cancelled() => {
                                scheduler_for_cancel
                                    .request_hidden_subagent_cancellation(&cancel_handle)
                                    .await;
                                Self::await_hidden_subagent_cancellation(
                                    &mut received,
                                    SUBAGENT_TIMEOUT_GRACE_PERIOD,
                                ).await
                            },
                            result = &mut received => result,
                        }
                    }
                    (Some(token), None) | (None, Some(token)) => {
                        let received = Self::await_hidden_subagent_receiver(receiver);
                        tokio::pin!(received);
                        tokio::select! {
                            _ = token.cancelled() => {
                                scheduler_for_cancel
                                    .request_hidden_subagent_cancellation(&cancel_handle)
                                    .await;
                                Self::await_hidden_subagent_cancellation(
                                    &mut received,
                                    SUBAGENT_TIMEOUT_GRACE_PERIOD,
                                ).await
                            },
                            result = &mut received => result,
                        }
                    }
                    (None, None) => Self::await_hidden_subagent_receiver(receiver).await,
                };
                if suppress_delivery.load(Ordering::SeqCst) {
                    background_subagent_tasks.remove(&task_pk);
                    debug!(
                        "Suppressing cancelled background subagent result delivery: task_pk={}, parent_session_id={}",
                        task_pk, subagent_parent_info.session_id
                    );
                    return;
                }

                background_subagent_outcomes
                    .complete(task_pk, result.as_ref())
                    .await;
                background_subagent_tasks.remove(&task_pk);
            });

            return Ok(BackgroundSubagentStartResult {
                bg_task_id,
                agent_id,
            });
        }

        let background_cancel_token = CancellationToken::new();
        let execution_cancel_token = CancellationToken::new();
        let background_cancel_token_for_bridge = background_cancel_token.clone();
        let execution_cancel_token_for_bridge = execution_cancel_token.clone();
        let cancel_bridge_handle = match (parent_cancel_token, tool_cancellation_token) {
            (Some(parent_token), Some(tool_token)) => tokio::spawn(async move {
                tokio::select! {
                    _ = parent_token.cancelled() => {
                        execution_cancel_token_for_bridge.cancel();
                    }
                    _ = tool_token.cancelled() => {
                        execution_cancel_token_for_bridge.cancel();
                    }
                    _ = background_cancel_token_for_bridge.cancelled() => {
                        execution_cancel_token_for_bridge.cancel();
                    }
                }
            }),
            (Some(token), None) | (None, Some(token)) => tokio::spawn(async move {
                tokio::select! {
                    _ = token.cancelled() => {
                        execution_cancel_token_for_bridge.cancel();
                    }
                    _ = background_cancel_token_for_bridge.cancelled() => {
                        execution_cancel_token_for_bridge.cancel();
                    }
                }
            }),
            (None, None) => tokio::spawn(async move {
                background_cancel_token_for_bridge.cancelled().await;
                execution_cancel_token_for_bridge.cancel();
            }),
        };
        let suppress_delivery = self.register_background_subagent_task(
            task_pk,
            subagent_parent_info.session_id.clone(),
            subagent_session_id.clone(),
            BackgroundSubagentCancelTarget::Direct(background_cancel_token),
        );
        self.stamp_subagent_link_on_parent_tool_item(
            &subagent_parent_info,
            &subagent_session_id,
            &subagent_dialog_turn_id,
        )
        .await;
        let background_subagent_tasks = self.background_subagent_tasks.clone();
        let background_subagent_outcomes = self.background_subagent_outcomes.clone();

        tokio::spawn(async move {
            let result = coordinator
                .execute_hidden_subagent_internal(
                    request,
                    Some(&execution_cancel_token),
                    timeout_seconds,
                )
                .await;
            cancel_bridge_handle.abort();
            if suppress_delivery.load(Ordering::SeqCst) {
                background_subagent_tasks.remove(&task_pk);
                debug!(
                    "Suppressing cancelled background subagent result delivery: task_pk={}, parent_session_id={}",
                    task_pk, subagent_parent_info.session_id
                );
                return;
            }

            background_subagent_outcomes
                .complete(task_pk, result.as_ref())
                .await;
            background_subagent_tasks.remove(&task_pk);
        });

        Ok(BackgroundSubagentStartResult {
            bg_task_id,
            agent_id,
        })
    }

    /// Persist the child-Session link of a spawned subagent on the parent Turn's
    /// tool item.
    ///
    /// A synchronous delegated command is stamped in memory before its synthetic
    /// Turn is written. An asynchronous spawn instead returns a `started` result
    /// while the child Session runs on, so the parent Turn needs the link on its
    /// persisted tool item. It is written before this start returns, which is
    /// before the spawning tool completion republishes the parent Turn, so
    /// record-stream consumers see the link in the same resync they already get.
    ///
    /// The link is an annotation: a host that cannot resolve the parent Turn
    /// keeps the spawn result rather than failing the tool call.
    pub(super) async fn stamp_subagent_link_on_parent_tool_item(
        &self,
        parent_info: &SubagentParentInfo,
        subagent_session_id: &str,
        subagent_dialog_turn_id: &str,
    ) {
        let subagent_model_id = self
            .session_manager
            .get_session(subagent_session_id)
            .and_then(|session| session.config.model_id);
        if let Err(error) = self
            .session_manager
            .link_subagent_session_on_parent_tool_item(
                &parent_info.session_id,
                &parent_info.dialog_turn_id,
                &parent_info.tool_call_id,
                subagent_session_id,
                subagent_dialog_turn_id,
                subagent_model_id,
            )
            .await
        {
            warn!(
                "Failed to link spawned subagent Session on the parent tool item: parent_session_id={}, parent_dialog_turn_id={}, parent_tool_call_id={}, subagent_session_id={}, error={}",
                parent_info.session_id,
                parent_info.dialog_turn_id,
                parent_info.tool_call_id,
                subagent_session_id,
                error
            );
        }
    }
}
