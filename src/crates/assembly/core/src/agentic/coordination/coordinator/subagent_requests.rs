//! Subagent relationship facts, context inheritance, and request preparation.

use super::model_routing::{
    apply_session_model_target, inherit_matching_parent_workspace_binding,
    resolve_subagent_model_target,
};
use super::turn_cancellation::SessionExecutionLease;
use super::turn_context::runtime_tool_restrictions_for_session_lifetime;
use super::ConversationCoordinator;
use crate::agentic::agents::is_swarm_delegate_agent_type;
use crate::agentic::execution::types::ExecutionBudgetLimits;
use crate::agentic::core::{
    InternalReminderKind, Message, MessageContent, Session, SessionConfig,
    SessionContinuationPolicy, SessionKind, SessionModelBindingPolicy, SessionState,
};
use crate::agentic::fork_agent::ForkAgentContextSnapshot;
use crate::agentic::tools::pipeline::SubagentParentInfo;
use crate::agentic::tools::ToolRuntimeRestrictions;
use crate::service::session::{SessionRelationship, SessionRelationshipKind};
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use log::{debug, warn};
use openbitfun_config_contracts::model_pool::AgentModelSelection;
use openbitfun_core_types::model_pool::ModelSelection;
use openbitfun_runtime_ports::{
    DelegationPolicy, PermissionDelegationContext, PermissionRuntimeCeiling, SubagentContextMode,
};
use std::collections::HashMap;
use std::sync::Arc;

/// Subagent execution result
///
/// Contains the text response after subagent execution
#[derive(Debug, Clone)]
pub struct SubagentResult {
    /// AI text response
    pub text: String,
    pub status: SubagentResultStatus,
    pub reason: Option<String>,
    pub ledger_event_id: Option<String>,
    pub session_id: Option<String>,
    pub budget_exhaustion: Option<openbitfun_events::agentic::TurnBudgetStop>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SubagentResultStatus {
    Completed,
    PartialTimeout,
    PartialBudgetExhausted,
}

#[derive(Debug, Clone)]
pub(crate) struct SubagentExecutionRequest {
    pub(crate) task_description: String,
    pub(crate) requested_agent_id: Option<String>,
    pub(crate) context_mode: SubagentContextMode,
    pub(crate) target_session_id: Option<String>,
    pub(crate) subagent_type: Option<String>,
    /// Stable user-facing id. External adapters may use a generation-specific
    /// `subagent_type` internally while keeping this logical id in events and
    /// persisted relationship metadata.
    pub(crate) logical_subagent_type: Option<String>,
    pub(crate) continuation_policy: SessionContinuationPolicy,
    pub(crate) model_binding_policy: SessionModelBindingPolicy,
    pub(crate) workspace_path: Option<String>,
    pub(crate) model_id: Option<String>,
    /// Explicitly select the current parent session's model instead of a
    /// configured subagent default.
    pub(crate) inherit_parent_model: bool,
    pub(crate) subagent_parent_info: SubagentParentInfo,
    pub(crate) context: HashMap<String, String>,
    pub(crate) permission_runtime_ceiling: PermissionRuntimeCeiling,
    /// Execution policy for the child subagent session being launched.
    pub(crate) delegation_policy: DelegationPolicy,
    /// Pins an immutable external generation from Task validation until the
    /// queued or running invocation reaches a terminal state.
    pub(crate) external_generation_lease:
        Option<crate::agentic::agents::ExternalSubagentGenerationLease>,
}

#[derive(Debug, Clone)]
pub(crate) struct InternalAgentExecutionRequest {
    pub(crate) task_description: String,
    pub(crate) agent_type: String,
    pub(crate) session_name: String,
    pub(crate) workspace_id: String,
    pub(crate) model_id: Option<String>,
    pub(crate) created_by: Option<String>,
    pub(crate) context: HashMap<String, String>,
    pub(crate) delegation_policy: DelegationPolicy,
    pub(crate) runtime_tool_restrictions: ToolRuntimeRestrictions,
    pub(crate) session_kind: SessionKind,
    pub(crate) emit_lifecycle_events: bool,
}

impl SubagentResult {
    pub(super) fn completed(text: String) -> Self {
        Self {
            text,
            status: SubagentResultStatus::Completed,
            reason: None,
            ledger_event_id: None,
            session_id: None,
            budget_exhaustion: None,
        }
    }

    pub(super) fn partial_timeout(text: String, reason: String) -> Self {
        Self {
            text,
            status: SubagentResultStatus::PartialTimeout,
            reason: Some(reason),
            ledger_event_id: None,
            session_id: None,
            budget_exhaustion: None,
        }
    }

    pub(super) fn partial_budget_exhausted(
        text: String,
        stop: openbitfun_events::agentic::TurnBudgetStop,
    ) -> Self {
        Self {
            text,
            status: SubagentResultStatus::PartialBudgetExhausted,
            reason: Some(stop.reason().to_string()),
            ledger_event_id: None,
            session_id: None,
            budget_exhaustion: Some(stop),
        }
    }

    pub(super) fn with_session_id(mut self, session_id: String) -> Self {
        self.session_id = Some(session_id);
        self
    }

    pub(super) fn with_ledger_event_id(mut self, event_id: String) -> Self {
        self.ledger_event_id = Some(event_id);
        self
    }

    pub fn is_partial_timeout(&self) -> bool {
        self.status == SubagentResultStatus::PartialTimeout
    }

    pub fn session_id(&self) -> Option<&str> {
        self.session_id.as_deref()
    }

    pub fn ledger_event_id(&self) -> Option<&str> {
        self.ledger_event_id.as_deref()
    }
}

pub(super) fn build_subagent_session_relationship(
    parent_info: Option<&SubagentParentInfo>,
    agent_type: &str,
    continuation_policy: SessionContinuationPolicy,
) -> SessionRelationship {
    SessionRelationship {
        kind: Some(SessionRelationshipKind::Subagent),
        parent_session_id: parent_info.map(|info| info.session_id.clone()),
        parent_request_id: None,
        parent_dialog_turn_id: parent_info.map(|info| info.dialog_turn_id.clone()),
        parent_turn_index: None,
        parent_tool_call_id: parent_info.map(|info| info.tool_call_id.clone()),
        subagent_type: Some(agent_type.to_string()),
        continuation_policy: Some(continuation_policy),
    }
}

pub(super) fn default_subagent_execution_budget(
    agent_type: &str,
    task: &str,
) -> ExecutionBudgetLimits {
    if agent_type.eq_ignore_ascii_case("Explore") {
        let lower = task.to_ascii_lowercase();
        if lower.contains("quick") {
            return ExecutionBudgetLimits {
                max_model_requests: 12,
                max_tool_calls: 25,
                max_total_tokens: 150_000,
            };
        }
        if lower.contains("medium") {
            return ExecutionBudgetLimits {
                max_model_requests: 24,
                max_tool_calls: 50,
                max_total_tokens: 350_000,
            };
        }
        return ExecutionBudgetLimits {
            max_model_requests: 36,
            max_tool_calls: 80,
            max_total_tokens: 600_000,
        };
    }
    ExecutionBudgetLimits {
        max_model_requests: 24,
        max_tool_calls: 50,
        max_total_tokens: 350_000,
    }
}

pub(super) fn logical_subagent_type_or_runtime(
    logical_subagent_type: Option<&str>,
    runtime_type: &str,
) -> String {
    logical_subagent_type.unwrap_or(runtime_type).to_string()
}

pub(super) fn external_delegation_agent_id(logical_id: &str, invocation_id: &uuid::Uuid) -> String {
    const AGENT_ID_MAX_LEN: usize = 32;
    const SUFFIX_LEN: usize = 8;
    const PREFIX_MAX_LEN: usize = AGENT_ID_MAX_LEN - SUFFIX_LEN - 1;

    let mut prefix = String::new();
    for character in logical_id.chars() {
        let character = if character.is_ascii_alphanumeric() {
            character.to_ascii_lowercase()
        } else if matches!(character, '_' | '-') {
            character
        } else {
            '-'
        };
        if matches!(character, '_' | '-')
            && prefix
                .chars()
                .last()
                .is_some_and(|last| matches!(last, '_' | '-'))
        {
            continue;
        }
        prefix.push(character);
    }
    let prefix = prefix.trim_matches(|character| matches!(character, '_' | '-'));
    let mut prefix = if prefix
        .as_bytes()
        .first()
        .is_some_and(u8::is_ascii_lowercase)
    {
        prefix.to_string()
    } else if prefix.is_empty() {
        "agent".to_string()
    } else {
        format!("agent-{prefix}")
    };
    prefix.truncate(PREFIX_MAX_LEN);
    while prefix.ends_with('_') || prefix.ends_with('-') {
        prefix.pop();
    }

    let suffix = invocation_id.simple().to_string();
    format!("{prefix}-{}", &suffix[..SUFFIX_LEN])
}

fn fork_subagent_system_reminder() -> String {
    "<system_reminder>You are now running as a forked subagent. Messages before this reminder were inherited from the parent agent as context. Messages after this reminder are the request for you. Do not launch another subagent. Use the tools available to complete the task directly.</system_reminder>".to_string()
}

fn session_created_by_parent(session: &Session, parent_session_id: &str) -> bool {
    let created_by_marker = format!("session-{}", parent_session_id);
    session.created_by.as_deref() == Some(created_by_marker.as_str())
}

pub(super) fn session_lineage_matches_parent(
    relationship: Option<&SessionRelationship>,
    parent_session_id: &str,
) -> bool {
    relationship.is_some_and(|relationship| {
        relationship.kind == Some(SessionRelationshipKind::Subagent)
            && relationship.parent_session_id.as_deref() == Some(parent_session_id)
    })
}

pub(super) fn subagent_parent_info_from_relationship(
    relationship: Option<&SessionRelationship>,
) -> Option<SubagentParentInfo> {
    let relationship = relationship?;
    if relationship.kind != Some(SessionRelationshipKind::Subagent) {
        return None;
    }

    let parent_session_id = relationship.parent_session_id.as_deref()?.trim();
    let parent_dialog_turn_id = relationship.parent_dialog_turn_id.as_deref()?.trim();
    let parent_tool_call_id = relationship.parent_tool_call_id.as_deref()?.trim();
    if parent_session_id.is_empty()
        || parent_dialog_turn_id.is_empty()
        || parent_tool_call_id.is_empty()
    {
        return None;
    }

    Some(SubagentParentInfo {
        session_id: parent_session_id.to_string(),
        dialog_turn_id: parent_dialog_turn_id.to_string(),
        tool_call_id: parent_tool_call_id.to_string(),
    })
}

pub(super) fn permission_delegation_from_relationship(
    relationship: Option<&SessionRelationship>,
    fallback_subagent_type: &str,
) -> Option<PermissionDelegationContext> {
    let relationship = relationship?;
    if relationship.kind != Some(SessionRelationshipKind::Subagent) {
        return None;
    }

    let parent_session_id = relationship.parent_session_id.as_deref()?.trim();
    let parent_tool_call_id = relationship.parent_tool_call_id.as_deref()?.trim();
    if parent_session_id.is_empty() || parent_tool_call_id.is_empty() {
        return None;
    }

    let parent_dialog_turn_id = relationship
        .parent_dialog_turn_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let subagent_type = relationship
        .subagent_type
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(fallback_subagent_type)
        .to_string();

    Some(PermissionDelegationContext {
        parent_session_id: parent_session_id.to_string(),
        parent_dialog_turn_id,
        parent_tool_call_id: parent_tool_call_id.to_string(),
        subagent_type,
    })
}

#[derive(Default)]
pub(super) struct PersistedSubagentContinuationContext {
    pub(super) subagent_parent_info: Option<SubagentParentInfo>,
    pub(super) permission_delegation: Option<PermissionDelegationContext>,
}

#[derive(Debug, Clone)]
pub(crate) struct HiddenSubagentExecutionRequest {
    pub(super) requested_agent_id: Option<String>,
    pub(super) target_session_id: Option<String>,
    pub(super) dialog_turn_id: Option<String>,
    pub(super) session_name: String,
    pub(super) agent_type: String,
    pub(super) logical_agent_type: String,
    pub(super) session_config: SessionConfig,
    pub(super) initial_messages: Vec<Message>,
    pub(super) user_input_text: String,
    pub(super) created_by: Option<String>,
    pub(super) subagent_parent_info: Option<SubagentParentInfo>,
    pub(super) context: HashMap<String, String>,
    pub(super) permission_runtime_ceiling: Option<PermissionRuntimeCeiling>,
    pub(super) delegation_policy: DelegationPolicy,
    pub(super) runtime_tool_restrictions: ToolRuntimeRestrictions,
    pub(super) execution_budget_limits: Option<ExecutionBudgetLimits>,
    pub(super) prompt_cache_source_session_id: Option<String>,
    pub(super) session_kind: SessionKind,
    pub(super) transient: bool,
    pub(super) emit_lifecycle_events: bool,
    pub(super) prepared_session_created: bool,
    /// Keeps scheduler maintenance fenced from the moment a hidden Session is
    /// prepared until the final execution/cleanup owner releases every clone.
    pub(super) execution_lease: Option<Arc<SessionExecutionLease>>,
    pub(super) external_generation_lease:
        Option<crate::agentic::agents::ExternalSubagentGenerationLease>,
}

pub(super) fn ensure_hidden_subagent_dialog_turn_id(dialog_turn_id: &mut Option<String>) -> String {
    dialog_turn_id
        .get_or_insert_with(|| uuid::Uuid::new_v4().to_string())
        .clone()
}

impl HiddenSubagentExecutionRequest {
    pub(in crate::agentic::coordination) fn target_session_id(&self) -> Option<&str> {
        self.target_session_id.as_deref()
    }

    pub(in crate::agentic::coordination) fn ensure_dialog_turn_id(&mut self) -> String {
        ensure_hidden_subagent_dialog_turn_id(&mut self.dialog_turn_id)
    }

    pub(in crate::agentic::coordination) fn logical_agent_type(&self) -> &str {
        &self.logical_agent_type
    }

    pub(in crate::agentic::coordination) fn user_input_text(&self) -> &str {
        &self.user_input_text
    }

    pub(in crate::agentic::coordination) fn parent_dialog_turn_id(&self) -> Option<&str> {
        self.subagent_parent_info
            .as_ref()
            .map(|info| info.dialog_turn_id.as_str())
    }

    pub(super) fn prepared_session_id_created_by_this_request(&self) -> Option<&str> {
        self.prepared_session_created
            .then_some(self.target_session_id.as_deref())
            .flatten()
    }
}

pub(super) fn delegation_policy_for_agent_turn(
    agent_type: &str,
    swarm_depth: Option<u8>,
    can_delegate: bool,
) -> OpenBitFunResult<DelegationPolicy> {
    if let Some(nesting_depth) = swarm_depth {
        return Ok(DelegationPolicy {
            allow_subagent_spawn: can_delegate
                && i64::from(nesting_depth) < super::super::coordination_store::SWARM_MAX_DEPTH,
            nesting_depth,
            scope: openbitfun_runtime_ports::DelegationScope::Swarm,
        });
    }
    match agent_type {
        "Ultimate" => Ok(DelegationPolicy::swarm_root()),
        agent_type if is_swarm_delegate_agent_type(agent_type) => Err(OpenBitFunError::tool(
            "Swarm agent session is missing its persisted tree node".to_string(),
        )),
        _ => Ok(DelegationPolicy::top_level()),
    }
}

impl ConversationCoordinator {
    pub async fn capture_fork_agent_context_snapshot(
        &self,
        parent_session_id: &str,
    ) -> OpenBitFunResult<ForkAgentContextSnapshot> {
        let parent_session = self
            .session_manager
            .get_session(parent_session_id)
            .ok_or_else(|| {
                OpenBitFunError::NotFound(format!(
                    "Parent session not found: {}",
                    parent_session_id
                ))
            })?;
        self.load_session_context_messages(&parent_session).await?;
        // The restore path above may acquire the same lock, so take the
        // snapshot lock only after restoration has completed.  This makes the
        // final context read atomic with round-level context publication.
        let _mutation_guard = self
            .session_manager
            .acquire_session_mutation(parent_session_id)
            .await?;
        let context_messages = self
            .session_manager
            .get_context_messages(parent_session_id)
            .await?;
        let context_messages =
            crate::agentic::context_normalization::normalize_fork_context_messages(
                context_messages,
            );
        ForkAgentContextSnapshot::from_parent_session(&parent_session, context_messages)
    }

    pub(crate) async fn ensure_subagent_session_loaded_for_reuse(
        &self,
        target_session_id: &str,
        parent_session_id: &str,
    ) -> OpenBitFunResult<Session> {
        let session = self
            .load_owned_subagent_session(target_session_id, parent_session_id)
            .await?;
        if session.config.continuation_policy == SessionContinuationPolicy::FreshOnly {
            return Err(OpenBitFunError::Validation(
                "subagent_follow_up_unsupported: this subagent session is fresh-only; start a new AgentSpawn invocation".to_string(),
            ));
        }
        if matches!(session.state, SessionState::Error { .. }) {
            return Err(OpenBitFunError::Validation(format!(
                "Subagent session is in error state and cannot be reused: {}",
                target_session_id
            )));
        }
        Ok(session)
    }

    pub(super) async fn load_owned_subagent_session(
        &self,
        target_session_id: &str,
        parent_session_id: &str,
    ) -> OpenBitFunResult<Session> {
        let session = match self.session_manager.get_session(target_session_id) {
            Some(session) => session,
            None => {
                let binding = self
                    .session_manager
                    .resolve_session_workspace_binding(parent_session_id)
                    .await
                    .ok_or_else(|| {
                        OpenBitFunError::NotFound(format!(
                            "Parent session workspace not found: {}",
                            parent_session_id
                        ))
                    })?;
                self.restore_internal_session_from_storage_path(
                    &binding.session_storage_dir(),
                    target_session_id,
                )
                .await?
            }
        };

        if session.kind != SessionKind::Subagent {
            return Err(OpenBitFunError::Validation(format!(
                "Subagent execution target must be a subagent session: {}",
                target_session_id
            )));
        }

        if !self
            .subagent_session_owned_by_parent(&session, parent_session_id)
            .await
        {
            return Err(OpenBitFunError::Validation(format!(
                "Subagent session '{}' was not created by parent session '{}'",
                target_session_id, parent_session_id
            )));
        }

        Ok(session)
    }

    async fn subagent_session_owned_by_parent(
        &self,
        session: &Session,
        parent_session_id: &str,
    ) -> bool {
        match self
            .restore_path_for_existing_session(&session.session_id)
            .await
        {
            Ok(storage_path) => {
                match self
                    .session_manager
                    .load_session_metadata(&storage_path, &session.session_id)
                    .await
                {
                    Ok(Some(metadata))
                        if session_lineage_matches_parent(
                            metadata.relationship.as_ref(),
                            parent_session_id,
                        ) =>
                    {
                        return true;
                    }
                    Ok(_) => {}
                    Err(error) => {
                        debug!(
                            "Failed to load subagent session metadata for lineage ownership check: session_id={}, parent_session_id={}, error={}",
                            session.session_id, parent_session_id, error
                        );
                    }
                }
            }
            Err(error) => {
                debug!(
                    "Failed to resolve subagent session storage for lineage ownership check: session_id={}, parent_session_id={}, error={}",
                    session.session_id, parent_session_id, error
                );
            }
        }

        session_created_by_parent(session, parent_session_id)
    }

    pub(super) async fn load_persisted_subagent_continuation_context(
        &self,
        session: &Session,
    ) -> PersistedSubagentContinuationContext {
        if session.kind != SessionKind::Subagent {
            return PersistedSubagentContinuationContext::default();
        }

        let storage_path = match self
            .restore_path_for_existing_session(&session.session_id)
            .await
        {
            Ok(storage_path) => storage_path,
            Err(error) => {
                debug!(
                    "Failed to resolve subagent session storage for permission delegation: session_id={}, error={}",
                    session.session_id, error
                );
                return PersistedSubagentContinuationContext::default();
            }
        };
        match self
            .session_manager
            .load_session_metadata(&storage_path, &session.session_id)
            .await
        {
            Ok(Some(metadata)) => PersistedSubagentContinuationContext {
                subagent_parent_info: subagent_parent_info_from_relationship(
                    metadata.relationship.as_ref(),
                ),
                permission_delegation: permission_delegation_from_relationship(
                    metadata.relationship.as_ref(),
                    &session.agent_type,
                ),
            },
            Ok(None) => PersistedSubagentContinuationContext::default(),
            Err(error) => {
                debug!(
                    "Failed to load subagent session lineage for permission delegation: session_id={}, error={}",
                    session.session_id, error
                );
                PersistedSubagentContinuationContext::default()
            }
        }
    }

    async fn load_reusable_subagent_context_messages(
        &self,
        session: &Session,
    ) -> OpenBitFunResult<Vec<Message>> {
        let session_id = &session.session_id;
        let mut context_messages = self
            .session_manager
            .get_context_messages(session_id)
            .await?;
        let needs_restore = if context_messages.is_empty() {
            !session.dialog_turn_ids.is_empty()
        } else {
            context_messages.len() == 1 && !session.dialog_turn_ids.is_empty()
        };

        if needs_restore {
            let restore_path = self.restore_path_for_existing_session(session_id).await?;
            self.restore_internal_session_from_storage_path(&restore_path, session_id)
                .await?;
            context_messages = self
                .session_manager
                .get_context_messages(session_id)
                .await?;
        }

        Ok(context_messages)
    }

    /// Follow structural session lineage, never assertions made inside a Task prompt.
    async fn computer_use_original_user_context(
        &self,
        parent: &Session,
    ) -> (Option<String>, Vec<Message>) {
        let mut source = parent.clone();
        let mut visited = std::collections::HashSet::new();
        while source.kind == SessionKind::Subagent {
            if !visited.insert(source.session_id.clone()) {
                return (None, Vec::new());
            }
            let lineage = self
                .load_persisted_subagent_continuation_context(&source)
                .await;
            let parent_id = lineage
                .subagent_parent_info
                .map(|info| info.session_id)
                .or_else(|| {
                    source
                        .created_by
                        .as_deref()
                        .and_then(|value| value.strip_prefix("session-"))
                        .map(str::to_owned)
                });
            let Some(parent) = parent_id.and_then(|id| self.session_manager.get_session(&id))
            else {
                return (None, Vec::new());
            };
            source = parent;
        }
        if self.load_session_context_messages(&source).await.is_err() {
            return (None, Vec::new());
        }
        match self
            .session_manager
            .get_context_messages(&source.session_id)
            .await
        {
            Ok(messages) => (Some(source.session_id), messages),
            Err(_) => (None, Vec::new()),
        }
    }

    pub(super) async fn resolve_hidden_subagent_execution_request(
        &self,
        request: SubagentExecutionRequest,
    ) -> OpenBitFunResult<HiddenSubagentExecutionRequest> {
        let task_description = request.task_description.trim().to_string();
        if task_description.is_empty() {
            return Err(OpenBitFunError::Validation(
                "task_description is required when creating a subagent session".to_string(),
            ));
        }

        let model_id = request
            .model_id
            .as_deref()
            .map(str::trim)
            .filter(|model_id| !model_id.is_empty())
            .map(str::to_string);
        let inherit_parent_model = request.inherit_parent_model;
        if inherit_parent_model && model_id.is_some() {
            return Err(OpenBitFunError::Validation(
                "A subagent model request cannot specify both a model ID and parent inheritance"
                    .to_string(),
            ));
        }
        let created_by = Some(format!(
            "session-{}",
            request.subagent_parent_info.session_id
        ));
        let parent_session = self
            .session_manager
            .get_session(&request.subagent_parent_info.session_id)
            .ok_or_else(|| {
                OpenBitFunError::NotFound(format!(
                    "Parent session not found: {}",
                    request.subagent_parent_info.session_id
                ))
            })?;
        let delegated_agent_type = request
            .subagent_type
            .clone()
            .or_else(|| {
                request
                    .target_session_id
                    .as_ref()
                    .and_then(|id| self.session_manager.get_session(id))
                    .map(|session| session.agent_type)
            })
            .unwrap_or_else(|| {
                if request.target_session_id.is_some() {
                    String::new()
                } else {
                    parent_session.agent_type.clone()
                }
            });
        let original_task_description = task_description.clone();
        let mut task_message = if delegated_agent_type == "ComputerUse" {
            let (source_id, source_messages) = self
                .computer_use_original_user_context(&parent_session)
                .await;
            super::super::delegation_context::computer_use_handoff(
                &task_description,
                source_id.as_deref(),
                &source_messages,
            )
        } else {
            Message::user(task_description.clone())
        };
        let mut task_description = match &task_message.content {
            MessageContent::Text(text) => text.clone(),
            _ => task_description,
        };
        let parent_transient = self
            .session_manager
            .is_transient_session(&request.subagent_parent_info.session_id);
        let approved_model_binding = request
            .external_generation_lease
            .as_ref()
            .map(|lease| lease.model_binding().clone());

        match request.context_mode {
            SubagentContextMode::Fresh => {
                if let Some(target_session_id) = request.target_session_id.as_deref() {
                    if request.subagent_type.is_some() {
                        return Err(OpenBitFunError::Validation(
                            "subagent_type is not allowed when target_session_id is provided"
                                .to_string(),
                        ));
                    }
                    if request.workspace_path.is_some() {
                        return Err(OpenBitFunError::Validation(
                            "workspace_path is not allowed when target_session_id is provided"
                                .to_string(),
                        ));
                    }

                    let parent_session_id = request.subagent_parent_info.session_id.clone();
                    let mut session = self
                        .ensure_subagent_session_loaded_for_reuse(
                            target_session_id,
                            &parent_session_id,
                        )
                        .await?;
                    // Reused children may have been unloaded before this call.
                    // Resolve provenance from the restored agent type, not the parent type.
                    if session.agent_type == "ComputerUse" && delegated_agent_type != "ComputerUse"
                    {
                        let (source_id, source_messages) = self
                            .computer_use_original_user_context(&parent_session)
                            .await;
                        task_message = super::super::delegation_context::computer_use_handoff(
                            &original_task_description,
                            source_id.as_deref(),
                            &source_messages,
                        );
                        if let MessageContent::Text(text) = &task_message.content {
                            task_description = text.clone();
                        }
                    }
                    let requested_target = if inherit_parent_model {
                        Some(
                            Self::normalize_model_target(self.parent_model_target(
                                &parent_session_id,
                                &Self::agent_model_defaults().await?,
                            )?)
                            .await?,
                        )
                    } else if let Some(model_ref) = model_id.as_deref() {
                        Some(
                            Self::normalize_model_target(ModelSelection::Model {
                                model_ref: model_ref.into(),
                            })
                            .await?,
                        )
                    } else {
                        None
                    };
                    if let Some(target) = requested_target {
                        let session_id = session.session_id.clone();
                        match &target {
                            ModelSelection::Model { model_ref }
                                if session.config.model_pool_id.is_none()
                                    && session.config.model_routing.as_deref() != Some("smart") =>
                            {
                                self.session_manager
                                    .update_session_model_id(&session_id, model_ref)
                                    .await?;
                            }
                            _ => {
                                // Old smart children keep their saved target on resume.
                                // An explicit replacement uses the typed transaction so
                                // the retired child strategy cannot block the update.
                                self.session_manager
                                    .update_session_model_target(&session_id, &target)
                                    .await?;
                            }
                        }
                        session =
                            self.session_manager
                                .get_session(&session_id)
                                .ok_or_else(|| {
                                    OpenBitFunError::NotFound(format!(
                                        "Subagent session not found after model update: {}",
                                        session_id
                                    ))
                                })?;
                    }
                    let mut initial_messages = self
                        .load_reusable_subagent_context_messages(&session)
                        .await?;
                    initial_messages.push(task_message.clone());

                    let transient = self
                        .session_manager
                        .is_transient_session(&session.session_id);
                    return Ok(HiddenSubagentExecutionRequest {
                        requested_agent_id: request.requested_agent_id,
                        target_session_id: Some(session.session_id.clone()),
                        dialog_turn_id: None,
                        session_name: session.session_name.clone(),
                        agent_type: session.agent_type.clone(),
                        logical_agent_type: session.agent_type.clone(),
                        session_config: session.config.clone(),
                        initial_messages,
                        user_input_text: task_description.clone(),
                        created_by: session.created_by.clone(),
                        subagent_parent_info: Some(request.subagent_parent_info),
                        context: request.context,
                        permission_runtime_ceiling: Some(request.permission_runtime_ceiling),
                        delegation_policy: request.delegation_policy,
                        // Launch tools enforce delegation policy without changing the catalog.
                        runtime_tool_restrictions: runtime_tool_restrictions_for_session_lifetime(
                            ToolRuntimeRestrictions::default(),
                            transient,
                        ),
                        execution_budget_limits: Some(default_subagent_execution_budget(
                            &session.agent_type,
                            &task_description,
                        )),
                        prompt_cache_source_session_id: None,
                        session_kind: SessionKind::Subagent,
                        transient,
                        emit_lifecycle_events: true,
                        prepared_session_created: false,
                        execution_lease: None,
                        external_generation_lease: request.external_generation_lease,
                    });
                }

                let agent_type = request.subagent_type.ok_or_else(|| {
                    OpenBitFunError::Validation(
                        "subagent_type is required when context_mode is 'fresh'".to_string(),
                    )
                })?;
                // A fresh subagent inherits its workspace from the parent session's
                // workspace ID; the request path is a legacy projection only.
                let (resolved_target, immutable_model_fingerprint) = if matches!(
                    request.model_binding_policy,
                    SessionModelBindingPolicy::ApprovedImmutable
                ) {
                    if model_id.is_some() || inherit_parent_model {
                        return Err(OpenBitFunError::Validation(
                            "An approved immutable subagent model cannot be overridden".to_string(),
                        ));
                    }
                    let binding = approved_model_binding.as_ref().ok_or_else(|| {
                        OpenBitFunError::Validation(
                            "Approved immutable subagent generation has no model binding"
                                .to_string(),
                        )
                    })?;
                    let resolved = self
                        .resolve_approved_external_model_binding(
                            binding,
                            &request.subagent_parent_info.session_id,
                        )
                        .await?;
                    (
                        ModelSelection::Model {
                            model_ref: resolved.0,
                        },
                        Some(resolved.1),
                    )
                } else {
                    (
                        self.resolve_fresh_subagent_model_target(
                            model_id.as_deref(),
                            inherit_parent_model,
                            &agent_type,
                            &request.subagent_parent_info.session_id,
                        )
                        .await?,
                        None,
                    )
                };
                let logical_agent_type = logical_subagent_type_or_runtime(
                    request.logical_subagent_type.as_deref(),
                    &agent_type,
                );
                let workspace_id = parent_session.config.workspace_id.clone().ok_or_else(|| {
                    OpenBitFunError::service("Parent session workspace ID is unavailable")
                })?;
                let mut session_config = Self::build_session_config_for_workspace(
                    workspace_id,
                    match &resolved_target {
                        ModelSelection::Model { model_ref } => Some(model_ref.clone()),
                        ModelSelection::Pool { .. } => None,
                    },
                )
                .await?;
                inherit_matching_parent_workspace_binding(
                    &parent_session.config,
                    &mut session_config,
                );
                session_config.continuation_policy = request.continuation_policy;
                session_config.model_binding_policy = request.model_binding_policy;
                session_config.model_binding_fingerprint = immutable_model_fingerprint;
                apply_session_model_target(&mut session_config, resolved_target);

                Ok(HiddenSubagentExecutionRequest {
                    requested_agent_id: request.requested_agent_id,
                    target_session_id: None,
                    dialog_turn_id: None,
                    session_name: format!("Subagent: {}", original_task_description),
                    agent_type: agent_type.clone(),
                    logical_agent_type: logical_agent_type.clone(),
                    session_config,
                    initial_messages: vec![task_message.clone()],
                    user_input_text: task_description.clone(),
                    created_by,
                    subagent_parent_info: Some(request.subagent_parent_info),
                    context: request.context,
                    permission_runtime_ceiling: Some(request.permission_runtime_ceiling),
                    delegation_policy: request.delegation_policy,
                    // Match forks: keep launch tools visible and enforce delegation at invocation.
                    runtime_tool_restrictions: runtime_tool_restrictions_for_session_lifetime(
                        ToolRuntimeRestrictions::default(),
                        parent_transient,
                    ),
                    execution_budget_limits: Some(default_subagent_execution_budget(
                        &agent_type,
                        &task_description,
                    )),
                    prompt_cache_source_session_id: None,
                    session_kind: SessionKind::Subagent,
                    transient: parent_transient,
                    emit_lifecycle_events: true,
                    prepared_session_created: false,
                    execution_lease: None,
                    external_generation_lease: request.external_generation_lease,
                })
            }
            SubagentContextMode::Fork => {
                if request.target_session_id.is_some() {
                    return Err(OpenBitFunError::Validation(
                        "target_session_id is not allowed when context_mode is 'fork'".to_string(),
                    ));
                }
                if request.subagent_type.is_some() {
                    return Err(OpenBitFunError::Validation(
                        "subagent_type is not allowed when context_mode is 'fork'".to_string(),
                    ));
                }
                if request.workspace_path.is_some() {
                    return Err(OpenBitFunError::Validation(
                        "workspace_path is not allowed when context_mode is 'fork'".to_string(),
                    ));
                }
                let snapshot = self
                    .capture_fork_agent_context_snapshot(&request.subagent_parent_info.session_id)
                    .await?;
                let defaults = Self::agent_model_defaults().await?;
                let configured = if inherit_parent_model {
                    AgentModelSelection::Inherit
                } else {
                    defaults.subagents.fork.clone()
                };
                let target = resolve_subagent_model_target(
                    if inherit_parent_model {
                        None
                    } else {
                        model_id.as_deref()
                    },
                    &configured,
                    Some(Self::model_target_from_config(
                        &snapshot.session_config,
                        &defaults,
                    )?),
                )?;
                let target = Self::normalize_model_target(target).await?;
                let mut session_config = snapshot.build_child_session_config(None);
                apply_session_model_target(&mut session_config, target);
                session_config.model_routing = None;
                let mut initial_messages = snapshot.messages.clone();
                initial_messages.push(Message::internal_reminder(
                    InternalReminderKind::ForkSubagent,
                    fork_subagent_system_reminder(),
                ));
                initial_messages.push(task_message.clone());

                Ok(HiddenSubagentExecutionRequest {
                    requested_agent_id: request.requested_agent_id,
                    target_session_id: None,
                    dialog_turn_id: None,
                    session_name: format!("Fork: {}", original_task_description),
                    agent_type: snapshot.parent_agent_type.clone(),
                    logical_agent_type: snapshot.parent_agent_type.clone(),
                    session_config,
                    initial_messages,
                    user_input_text: task_description.clone(),
                    created_by,
                    subagent_parent_info: Some(request.subagent_parent_info),
                    context: request.context,
                    permission_runtime_ceiling: Some(request.permission_runtime_ceiling),
                    delegation_policy: request.delegation_policy,
                    // Keep the inherited tool definitions cacheable. The launch tools
                    // enforce the child's delegation policy when invoked.
                    runtime_tool_restrictions: runtime_tool_restrictions_for_session_lifetime(
                        ToolRuntimeRestrictions::default(),
                        parent_transient,
                    ),
                    execution_budget_limits: Some(default_subagent_execution_budget(
                        &snapshot.parent_agent_type,
                        &task_description,
                    )),
                    prompt_cache_source_session_id: Some(snapshot.parent_session_id),
                    session_kind: SessionKind::Subagent,
                    transient: parent_transient,
                    emit_lifecycle_events: true,
                    prepared_session_created: false,
                    execution_lease: None,
                    external_generation_lease: request.external_generation_lease,
                })
            }
        }
    }

    pub(in crate::agentic::coordination) async fn prepare_hidden_subagent_execution_request(
        &self,
        mut request: HiddenSubagentExecutionRequest,
    ) -> OpenBitFunResult<HiddenSubagentExecutionRequest> {
        if let Some(target_session_id) = request.target_session_id.as_deref() {
            let session = self
                .session_manager
                .get_session(target_session_id)
                .ok_or_else(|| {
                    OpenBitFunError::NotFound(format!(
                        "Subagent session not found: {}",
                        target_session_id
                    ))
                })?;
            if session.kind != SessionKind::Subagent {
                return Err(OpenBitFunError::Validation(format!(
                    "Subagent execution target must be a subagent session: {}",
                    target_session_id
                )));
            }
            if request.execution_lease.is_none() {
                request.execution_lease = Some(self.register_session_execution(target_session_id));
            }
            return Ok(request);
        }

        let session = self
            .create_hidden_agent_session_with_durability(
                None,
                request.session_name.clone(),
                request.logical_agent_type.clone(),
                request.session_config.clone(),
                request.created_by.clone(),
                request.session_kind,
                request.transient,
            )
            .await?;
        let session_id = session.session_id.clone();

        if let Some(source_session_id) = request.prompt_cache_source_session_id.as_deref() {
            let copied = self
                .session_manager
                .clone_prompt_cache(source_session_id, &session_id)
                .await;
            debug!(
                "Forked prompt cache into subagent session: source_session_id={}, session_id={}, copied={}",
                source_session_id, session_id, copied
            );
            self.session_manager
                .seed_forked_skill_agent_listing_baselines(source_session_id, &session_id)
                .await;
        }
        self.session_manager
            .replace_context_messages(&session_id, request.initial_messages.clone())
            .await;

        request.target_session_id = Some(session_id);
        request.prepared_session_created = true;
        request.execution_lease = request
            .target_session_id
            .as_deref()
            .map(|session_id| self.register_session_execution(session_id));
        Ok(request)
    }

    pub(crate) async fn cleanup_prepared_hidden_subagent_session_if_unsubmitted(
        &self,
        request: &HiddenSubagentExecutionRequest,
    ) {
        self.cleanup_prepared_hidden_subagent_session_id_if_unsubmitted(
            request
                .prepared_session_id_created_by_this_request()
                .map(str::to_owned),
            request.prepared_session_created,
        )
        .await;
    }

    pub(super) async fn cleanup_prepared_hidden_subagent_session_id_if_unsubmitted(
        &self,
        session_id: Option<String>,
        prepared_session_created: bool,
    ) {
        if !prepared_session_created {
            return;
        }
        let Some(session_id) = session_id else {
            return;
        };
        if let Err(error) = self.session_manager.delete_session_by_id(&session_id).await {
            warn!(
                "Failed to clean up unsubmitted hidden subagent session: session_id={}, error={}",
                session_id, error
            );
        }
    }

    pub(crate) async fn prepare_subagent_execution_request(
        &self,
        request: SubagentExecutionRequest,
    ) -> OpenBitFunResult<HiddenSubagentExecutionRequest> {
        let request = self
            .resolve_hidden_subagent_execution_request(request)
            .await?;
        self.prepare_hidden_subagent_execution_request(request)
            .await
    }
}
