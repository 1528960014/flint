//! Conversation coordinator and shared state.

mod assistant_bootstrap;
mod background_subagents;
mod external_delegation;
mod local_commands;
mod manual_compaction;
mod model_routing;
mod relay_history;
mod runtime_ports;
mod session_lifecycle;
mod session_revert;
mod side_questions;
mod storage_identity;
mod subagent_execution;
mod subagent_identity;
mod subagent_limits;
mod subagent_requests;
mod thread_goals;
mod transcript;
mod turn_cancellation;
mod turn_context;
mod turn_execution;
mod turn_persistence;
mod turn_recovery;
mod workspace_ownership;
mod workspace_references;

use super::coordination_store::CoordinationStore;
use super::turn_outcome::TurnOutcome;
use super::turn_settlement::TurnSettlementTracker;
use super::BackgroundSubagentOutcomeStore;
use crate::agentic::events::{
    AgenticEvent, DeepReviewQueueState, EventPriority, EventQueue, EventRouter,
};
use crate::agentic::execution::{ExecutionEngine, ManualCompactionCommitGate};
use crate::agentic::goal_mode::ThreadGoalRuntime;
use crate::agentic::round_preempt::DialogRoundInjectionSource;
use crate::agentic::session::SessionManager;
use crate::agentic::tools::pipeline::ToolPipeline;
use crate::runtime_ownership::CoreRuntimeOwnership;
use background_subagents::BackgroundSubagentTaskControl;
use dashmap::DashMap;
use log::debug;
use openbitfun_runtime_ports::{RemoteExecPort, TerminalPort};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::AtomicUsize;
use std::sync::{Arc, OnceLock};
use subagent_execution::ActiveSubagentExecution;
use subagent_limits::{SubagentConcurrencyLimiter, SubagentTimeoutHandle};
use tokio::sync::{mpsc, RwLock};
use tokio_util::sync::CancellationToken;
use turn_cancellation::InterruptedTurnIntentState;

pub use assistant_bootstrap::{
    AssistantBootstrapBlockReason, AssistantBootstrapEnsureOutcome, AssistantBootstrapSkipReason,
};
pub use background_subagents::BackgroundSubagentStartResult;
pub use openbitfun_runtime_ports::DialogTriggerSource;
pub(super) use session_lifecycle::ensure_session_accepts_conversation;
pub use side_questions::btw_turn_id;
pub(super) use storage_identity::{
    resolve_loaded_session_storage_by_id, session_storage_workspace_locator,
};
pub use subagent_limits::SubagentTimeoutAction;
pub(crate) use subagent_requests::{
    HiddenSubagentExecutionRequest, InternalAgentExecutionRequest, SubagentExecutionRequest,
};
pub use subagent_requests::{SubagentResult, SubagentResultStatus};
pub(crate) use transcript::{
    runtime_transcript_messages_from_turns, validate_required_lineage_turns_settled,
};
pub(crate) use turn_cancellation::DialogTurnStopDisposition;

/// Conversation coordinator
pub struct ConversationCoordinator {
    session_manager: Arc<SessionManager>,
    runtime_ownership: Arc<CoreRuntimeOwnership>,
    execution_engine: Arc<ExecutionEngine>,
    tool_pipeline: Arc<ToolPipeline>,
    event_queue: Arc<EventQueue>,
    event_router: Arc<EventRouter>,
    subagent_concurrency_limiter: Arc<RwLock<Option<SubagentConcurrencyLimiter>>>,
    swarm_concurrency_limiter: Arc<RwLock<Option<SubagentConcurrencyLimiter>>>,
    /// Registry for dynamically adjusting subagent timeouts.
    subagent_timeout_registry: Arc<RwLock<HashMap<String, Arc<SubagentTimeoutHandle>>>>,
    /// Active subagent executions keyed by subagent session id.
    active_subagent_executions: Arc<DashMap<String, ActiveSubagentExecution>>,
    /// Background Task runs keyed by the coordination database task primary key.
    background_subagent_tasks: Arc<DashMap<i64, BackgroundSubagentTaskControl>>,
    /// Parent-owned terminal outcomes consumed only through AgentWait.
    background_subagent_outcomes: Arc<BackgroundSubagentOutcomeStore>,
    /// Notifies DialogScheduler of turn outcomes; injected after construction
    scheduler_notify_tx: OnceLock<mpsc::UnboundedSender<(String, TurnOutcome)>>,
    #[cfg(feature = "flint-checkpoint")]
    turn_checkpoints: OnceLock<Arc<crate::flint_checkpoint::TurnCheckpointService>>,
    /// Round-boundary user steering source (mid-turn user message injection); injected after construction
    round_injection_source: OnceLock<Arc<dyn DialogRoundInjectionSource>>,
    /// In-flight dialog turn tracker per session, used to serialize cancel→start
    /// transitions so a new turn never starts touching the in-memory message
    /// list while the previous (cancelled) turn's spawn task is still draining.
    /// Map value is a counter shared between the coordinator and the spawn
    /// task; spawn task increments on entry and decrements on exit.
    active_turns_per_session: Arc<DashMap<String, Arc<AtomicUsize>>>,
    /// Exact `(session_id, turn_id)` completion signals. A registration stays
    /// active through persistence finalization, not merely until session state
    /// changes to Idle.
    turn_settlements: Arc<TurnSettlementTracker>,
    /// Manual-compaction turns need an atomic planning/cancel/commit decision
    /// before the normal cancellation path may expose the Session as idle.
    manual_compaction_controls: Arc<DashMap<String, Arc<ManualCompactionCommitGate>>>,
    /// Recoverable stop intent observed by the spawned execution owner when
    /// cancellation reaches its terminal persistence boundary.
    interrupted_turn_intents: Arc<DashMap<String, InterruptedTurnIntentState>>,
    thread_goal_runtimes: dashmap::DashMap<String, Arc<ThreadGoalRuntime>>,
    thread_goal_operations: crate::agentic::keyed_lock::KeyedAsyncLock,
    /// Serializes cold blank-session reuse claims per effective storage path so
    /// concurrent callers never claim or collide on the same blank session ID.
    blank_session_claim_locks: crate::agentic::keyed_lock::KeyedAsyncLock,
    terminal_port: OnceLock<Arc<dyn TerminalPort>>,
    remote_exec_port: OnceLock<Arc<dyn RemoteExecPort>>,
    hook_registry: openbitfun_agent_runtime::native_hooks::RuntimeHookRegistry,
}

impl ConversationCoordinator {
    pub fn new(
        session_manager: Arc<SessionManager>,
        execution_engine: Arc<ExecutionEngine>,
        tool_pipeline: Arc<ToolPipeline>,
        event_queue: Arc<EventQueue>,
        event_router: Arc<EventRouter>,
        runtime_ownership: Arc<CoreRuntimeOwnership>,
    ) -> Self {
        let coordination_database_file = session_manager
            .path_manager()
            .agent_coordination_database_file();
        Self::new_with_coordination_database_file(
            session_manager,
            execution_engine,
            tool_pipeline,
            event_queue,
            event_router,
            coordination_database_file,
            runtime_ownership,
        )
    }

    fn new_with_coordination_database_file(
        session_manager: Arc<SessionManager>,
        execution_engine: Arc<ExecutionEngine>,
        tool_pipeline: Arc<ToolPipeline>,
        event_queue: Arc<EventQueue>,
        event_router: Arc<EventRouter>,
        coordination_database_file: PathBuf,
        runtime_ownership: Arc<CoreRuntimeOwnership>,
    ) -> Self {
        let coordination_store = Arc::new(CoordinationStore::new(coordination_database_file));
        let background_subagent_outcomes = Arc::new(BackgroundSubagentOutcomeStore::new(
            Arc::clone(&session_manager),
            coordination_store,
            Arc::clone(&event_queue),
        ));
        Self {
            session_manager,
            runtime_ownership,
            execution_engine,
            tool_pipeline,
            event_queue,
            event_router,
            subagent_concurrency_limiter: Arc::new(RwLock::new(None)),
            swarm_concurrency_limiter: Arc::new(RwLock::new(None)),
            subagent_timeout_registry: Arc::new(RwLock::new(HashMap::new())),
            active_subagent_executions: Arc::new(DashMap::new()),
            background_subagent_tasks: Arc::new(DashMap::new()),
            background_subagent_outcomes,
            scheduler_notify_tx: OnceLock::new(),
            #[cfg(feature = "flint-checkpoint")]
            turn_checkpoints: OnceLock::new(),
            round_injection_source: OnceLock::new(),
            active_turns_per_session: Arc::new(DashMap::new()),
            turn_settlements: Arc::new(TurnSettlementTracker::default()),
            manual_compaction_controls: Arc::new(DashMap::new()),
            interrupted_turn_intents: Arc::new(DashMap::new()),
            thread_goal_runtimes: dashmap::DashMap::new(),
            thread_goal_operations: crate::agentic::keyed_lock::KeyedAsyncLock::default(),
            blank_session_claim_locks: crate::agentic::keyed_lock::KeyedAsyncLock::default(),
            terminal_port: OnceLock::new(),
            remote_exec_port: OnceLock::new(),
            hook_registry: crate::native_hooks::new_runtime_hook_registry(),
        }
    }

    pub(crate) fn hook_registry(
        &self,
    ) -> &openbitfun_agent_runtime::native_hooks::RuntimeHookRegistry {
        &self.hook_registry
    }

    pub fn set_terminal_port(&self, terminal_port: Arc<dyn TerminalPort>) {
        if self.terminal_port.set(terminal_port).is_err() {
            log::warn!("Terminal port is already configured; ignoring duplicate injection");
        }
    }

    pub fn terminal_port(&self) -> Option<Arc<dyn TerminalPort>> {
        self.terminal_port.get().map(Arc::clone)
    }

    pub fn set_remote_exec_port(&self, remote_exec_port: Arc<dyn RemoteExecPort>) {
        if self.remote_exec_port.set(remote_exec_port).is_err() {
            log::warn!("Remote exec port is already configured; ignoring duplicate injection");
        }
    }

    pub fn remote_exec_port(&self) -> Option<Arc<dyn RemoteExecPort>> {
        self.remote_exec_port.get().map(Arc::clone)
    }

    pub(super) fn execution_cancel_token_for_dialog_turn(
        &self,
        dialog_turn_id: &str,
    ) -> Option<CancellationToken> {
        self.execution_engine
            .cancel_token_for_dialog_turn(dialog_turn_id)
    }

    /// Inject the DialogScheduler notification channel after construction.
    /// Called once during app initialization after the scheduler is created.
    pub fn set_scheduler_notifier(&self, tx: mpsc::UnboundedSender<(String, TurnOutcome)>) {
        let _ = self.scheduler_notify_tx.set(tx);
    }

    #[cfg(feature = "flint-checkpoint")]
    pub fn set_turn_checkpoint_service(
        &self,
        service: Arc<crate::flint_checkpoint::TurnCheckpointService>,
    ) {
        assert!(
            self.turn_checkpoints.set(service).is_ok(),
            "Turn checkpoint service already installed"
        );
    }

    /// Wire round-boundary injection source (typically the scheduler's
    /// [`SessionRoundInjectionBuffer`](crate::agentic::round_preempt::SessionRoundInjectionBuffer)).
    pub fn set_round_injection_source(&self, source: Arc<dyn DialogRoundInjectionSource>) {
        let _ = self.round_injection_source.set(source);
    }

    /// Emit event
    pub(crate) async fn emit_event(&self, event: AgenticEvent) {
        let _ = self
            .event_queue
            .enqueue(event, Some(EventPriority::Normal))
            .await;
    }

    /// Emit a `SessionModelFallbackApplied` event with `High` priority so the
    /// frontend can refresh its model selector and surface a notice promptly.
    ///
    /// Callers (e.g. `SessionManager`) reach this method via
    /// [`get_global_coordinator`] so they don't need to thread an
    /// `Arc<EventQueue>` through every constructor.
    pub async fn emit_session_model_fallback_applied(
        &self,
        session_id: &str,
        previous_model_id: &str,
        new_model_id: &str,
        reason: &str,
    ) {
        let event = AgenticEvent::SessionModelFallbackApplied {
            session_id: session_id.to_string(),
            previous_model_id: previous_model_id.to_string(),
            new_model_id: new_model_id.to_string(),
            reason: reason.to_string(),
        };
        let _ = self
            .event_queue
            .enqueue(event, Some(EventPriority::High))
            .await;
    }

    pub async fn emit_session_reasoning_preset_auto_cleared(
        &self,
        session_id: &str,
        previous_preset_id: &str,
        reason: &str,
    ) {
        let event = AgenticEvent::SessionReasoningPresetAutoCleared {
            session_id: session_id.to_string(),
            previous_preset_id: previous_preset_id.to_string(),
            reason: reason.to_string(),
        };
        let _ = self
            .event_queue
            .enqueue(event, Some(EventPriority::High))
            .await;
    }

    pub async fn emit_deep_review_queue_state_changed(
        &self,
        session_id: &str,
        turn_id: &str,
        queue_state: DeepReviewQueueState,
    ) {
        let event = AgenticEvent::DeepReviewQueueStateChanged {
            session_id: session_id.to_string(),
            turn_id: turn_id.to_string(),
            queue_state,
        };
        let _ = self
            .event_queue
            .enqueue(event, Some(EventPriority::High))
            .await;
    }

    /// Get SessionManager reference (for advanced features like mode management)
    pub fn get_session_manager(&self) -> &Arc<SessionManager> {
        &self.session_manager
    }

    /// Set global coordinator (called during initialization)
    ///
    /// Skips if global coordinator already exists
    pub fn set_global(coordinator: Arc<ConversationCoordinator>) {
        match GLOBAL_COORDINATOR.set(coordinator) {
            Ok(_) => {
                debug!("Global coordinator set");
            }
            Err(_) => {
                debug!("Global coordinator already exists, skipping set");
            }
        }
    }
}

// Global coordinator singleton
static GLOBAL_COORDINATOR: OnceLock<Arc<ConversationCoordinator>> = OnceLock::new();

/// Get global coordinator
///
/// Returns `None` if coordinator hasn't been initialized
pub fn get_global_coordinator() -> Option<Arc<ConversationCoordinator>> {
    GLOBAL_COORDINATOR.get().cloned()
}

#[cfg(test)]
pub(crate) mod test_support;

#[cfg(test)]
mod tests;
