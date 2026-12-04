//! Turn prompt inputs, permission policy, and runtime context.

use super::ConversationCoordinator;
use crate::agentic::agents::get_agent_registry;
use crate::agentic::core::{
    InternalReminderKind, Message, Session, SessionConfig, SessionModelBindingPolicy,
};
use crate::agentic::image_analysis::ImageContextData;
use crate::agentic::session::SessionManager;
use crate::agentic::skill_agent_snapshot::{
    diff_skill_agent_snapshot, resolve_skill_agent_snapshot, TurnSkillAgentSnapshot,
};
use crate::agentic::tools::{miniapp_agent_run_tool_restrictions, ToolRuntimeRestrictions};
use crate::agentic::workspace::WorkspaceServices;
use crate::agentic::WorkspaceBinding;
use crate::service::config::types::AIConfig;
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use log::{debug, warn};
use openbitfun_agent_runtime::permission::{
    AUTO_APPROVE_ASK_CONTEXT_KEY, PERMISSION_MODE_CONTEXT_KEY,
};
use openbitfun_agent_runtime::remote_file_delivery::{
    remote_file_delivery_reminder, TOOL_CONTEXT_PEER_DEVICE_CONTROL_KEY,
};
use openbitfun_agent_runtime::user_questions::USER_INPUT_AVAILABLE_CONTEXT_KEY;
use openbitfun_runtime_ports::{
    resolve_permission_mode, PermissionMode, PermissionModeLayers, ResolvedPermissionMode,
    OUTPUT_SCHEMA_CONTEXT_KEY,
};
use std::collections::HashMap;

/// Whether a turn belongs to the review phase of a review child session.
///
/// Only `CodeReview`/`DeepReview` receive the `deep_review_run_manifest`
/// context injection (from turn metadata or persisted session metadata).
/// `ReviewFixer` is intentionally excluded: remediation runs outside the
/// DeepReview execution policy gates (launching it during a review pass is
/// rejected until explicit user approval), and its scope comes from the
/// product-surface remediation prompt rather than the review-phase manifest.
/// Keep this list in sync with the review session primary agents resolved by
/// the agent registry (`is_builtin_session_primary_agent`), i.e. add a new
/// review-phase agent type here, but keep the remediation agent out.
pub(super) fn is_review_agent_type(agent_type: &str) -> bool {
    matches!(
        agent_type.to_ascii_lowercase().as_str(),
        "codereview" | "deepreview"
    )
}

pub(super) fn turn_review_manifest_for_agent(
    metadata: Option<&serde_json::Value>,
    agent_type: &str,
) -> Option<serde_json::Value> {
    if !is_review_agent_type(agent_type) {
        return None;
    }
    metadata
        .and_then(|metadata| {
            metadata
                .get("deepReviewRunManifest")
                .or_else(|| metadata.get("deep_review_run_manifest"))
        })
        .cloned()
}

pub(super) fn metadata_bool(metadata: Option<&serde_json::Value>, key: &str) -> Option<bool> {
    metadata
        .and_then(|metadata| metadata.get(key))
        .and_then(serde_json::Value::as_bool)
}

/// Rebuild control facts from this turn's metadata, including on recovery.
/// Session history and host-wide controller attachments are not its origin.
pub(super) fn copy_turn_control_context(
    context: &mut HashMap<String, String>,
    metadata: Option<&serde_json::Value>,
) {
    for key in [
        USER_INPUT_AVAILABLE_CONTEXT_KEY,
        AUTO_APPROVE_ASK_CONTEXT_KEY,
        TOOL_CONTEXT_PEER_DEVICE_CONTROL_KEY,
    ] {
        if let Some(value) = metadata_bool(metadata, key) {
            context.insert(key.to_string(), value.to_string());
        }
    }
}

pub(super) fn runtime_tool_restrictions_for_session_lifetime(
    mut restrictions: ToolRuntimeRestrictions,
    transient: bool,
) -> ToolRuntimeRestrictions {
    if !transient {
        return restrictions;
    }

    for (tool_name, message) in [
        (
            "SessionControl",
            "SessionControl is unavailable in connection-scoped transient Sessions.",
        ),
        (
            "SessionMessage",
            "SessionMessage is unavailable in connection-scoped transient Sessions.",
        ),
        (
            "SessionHistory",
            "SessionHistory is unavailable in connection-scoped transient Sessions.",
        ),
        (
            "Cron",
            "Cron is unavailable in connection-scoped transient Sessions.",
        ),
        (
            "ControlHub",
            "ControlHub is unavailable in connection-scoped transient Sessions.",
        ),
    ] {
        restrictions.denied_tool_names.insert(tool_name.to_string());
        restrictions
            .denied_tool_messages
            .insert(tool_name.to_string(), message.to_string());
    }
    restrictions
}

pub(super) struct WrappedUserInputPayload {
    pub(super) content: String,
    pub(super) prepended_messages: Vec<Message>,
    pub(super) skill_agent_snapshot: TurnSkillAgentSnapshot,
    pub(super) snapshot_persistence: SkillAgentSnapshotPersistence,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SkillAgentSnapshotPersistence {
    None,
    SaveCurrentTurn,
    RecoverFirstTurnBaseline,
    /// Save the current snapshot and make it the listing baseline, because
    /// the earlier listing diffs cannot be reconciled with it.
    RebuildListingBaseline,
}

impl ConversationCoordinator {
    pub(super) fn ensure_user_message_metadata_object(
        metadata: Option<serde_json::Value>,
    ) -> serde_json::Value {
        match metadata {
            Some(value) if value.is_object() => value,
            Some(value) => serde_json::json!({ "raw_metadata": value }),
            None => serde_json::json!({}),
        }
    }

    pub(super) fn copy_output_schema_context(
        context: &mut HashMap<String, String>,
        metadata: Option<&serde_json::Value>,
    ) {
        if let Some(run_id) = metadata
            .and_then(|metadata| {
                metadata.get(
                    openbitfun_core_types::background_delivery::BACKGROUND_DELIVERY_METADATA_KEY,
                )
            })
            .and_then(|delivery| delivery.get("runId"))
            .and_then(serde_json::Value::as_str)
        {
            if let Some(delivery) =
                openbitfun_core_types::background_delivery::BackgroundDelivery::from_metadata(
                    metadata, run_id,
                )
            {
                if let Ok(serialized) = serde_json::to_string(&delivery) {
                    context.insert(crate::agentic::execution::background_delivery::BACKGROUND_DELIVERY_CONTEXT_KEY.to_owned(), serialized);
                }
            }
        }
        if let Some(schema) = metadata
            .and_then(serde_json::Value::as_object)
            .and_then(|metadata| metadata.get(OUTPUT_SCHEMA_CONTEXT_KEY))
            .filter(|schema| schema.is_object())
        {
            context.insert(OUTPUT_SCHEMA_CONTEXT_KEY.to_string(), schema.to_string());
        }
    }

    /// Resolve prompt sources after the caller has released the session read permit.
    pub(crate) async fn estimate_session_context(
        &self,
        inputs: crate::agentic::session::session_manager::ContextEstimateInputs,
        options: &openbitfun_core_types::UsageContextEstimateRequest,
    ) -> OpenBitFunResult<openbitfun_core_types::UsageContextEstimate> {
        let workspace = Self::build_workspace_binding(&inputs.session.config)
            .await
            .ok_or_else(|| {
                OpenBitFunError::validation(
                    "Session workspace is unavailable for context inspection",
                )
            })?;
        let services = Self::build_workspace_services(&Some(workspace.clone())).await?;
        let restrictions = runtime_tool_restrictions_for_session_lifetime(
            miniapp_agent_run_tool_restrictions(
                inputs.turn_metadata.as_ref(),
                inputs.session.created_by.as_deref(),
            ),
            self.session_manager
                .is_transient_session(&inputs.session.session_id),
        );
        let mut context_vars = HashMap::new();
        copy_turn_control_context(&mut context_vars, inputs.turn_metadata.as_ref());
        Self::copy_output_schema_context(&mut context_vars, inputs.turn_metadata.as_ref());
        if metadata_bool(inputs.turn_metadata.as_ref(), "acp_transport") == Some(true) {
            context_vars.insert("acp_transport".into(), "true".into());
        }
        self.execution_engine
            .estimate_current_context(
                inputs,
                workspace,
                services,
                self.terminal_port.get(),
                self.remote_exec_port.get(),
                restrictions,
                context_vars,
                options,
            )
            .await
    }

    pub(super) async fn load_session_context_messages(
        &self,
        session: &Session,
    ) -> OpenBitFunResult<Vec<Message>> {
        let session_id = &session.session_id;
        let mut context_messages = self
            .session_manager
            .get_context_messages(session_id)
            .await?;

        if context_messages.is_empty() && !session.dialog_turn_ids.is_empty() {
            match self.restore_path_for_existing_session(session_id).await {
                Ok(restore_path) => {
                    match self
                        .restore_session_from_storage_path(&restore_path, session_id)
                        .await
                    {
                        Ok(_) => {
                            context_messages = self
                                .session_manager
                                .get_context_messages(session_id)
                                .await?;
                        }
                        Err(e) => {
                            debug!(
                                "Failed to restore parent session context for fork capture: session_id={}, error={}",
                                session_id, e
                            );
                        }
                    }
                }
                Err(e) => {
                    debug!(
                        "Failed to resolve parent session restore path for fork capture: session_id={}, error={}",
                        session_id, e
                    );
                }
            }
        }

        Ok(context_messages)
    }

    pub(super) async fn wrap_user_input(
        &self,
        session_id: &str,
        turn_index: usize,
        agent_type: &str,
        previous_agent_type: Option<&str>,
        user_input: String,
        workspace: Option<&WorkspaceBinding>,
        workspace_services: Option<&WorkspaceServices>,
        enable_tools: bool,
        skill_agent_context_vars: &HashMap<String, String>,
        runtime_tool_restrictions: &ToolRuntimeRestrictions,
    ) -> OpenBitFunResult<WrappedUserInputPayload> {
        let agent_registry = get_agent_registry();
        agent_registry
            .load_custom_agents(
                workspace
                    .filter(|binding| !binding.is_remote())
                    .and_then(|binding| binding.workspace_id.as_deref()),
            )
            .await;
        let current_agent = agent_registry
            .get_agent(
                agent_type,
                workspace.and_then(|binding| binding.workspace_id.as_deref()),
            )
            .ok_or_else(|| {
                OpenBitFunError::Validation(format!("Unknown agent type: {}", agent_type))
            })?;
        let current_agent_reminder = current_agent
            .get_system_reminder(previous_agent_type, workspace)
            .await?;
        let surface_resolution = resolve_skill_agent_snapshot(
            agent_type,
            workspace,
            workspace_services,
            enable_tools,
            skill_agent_context_vars,
            runtime_tool_restrictions,
        )
        .await;

        let mut prepended_messages = Vec::new();

        let snapshot_persistence = if turn_index == 0 {
            SkillAgentSnapshotPersistence::SaveCurrentTurn
        } else if self
            .session_manager
            .turn_skill_agent_snapshot(session_id, 0)
            .await
            .is_none()
        {
            warn!(
                "First-turn skill-agent snapshot missing; recovering baseline from current skill-agent snapshot: session_id={}, turn_index={}",
                session_id, turn_index
            );
            SkillAgentSnapshotPersistence::RecoverFirstTurnBaseline
        } else if let Some((baseline_turn_index, previous_snapshot)) = self
            .session_manager
            .latest_turn_skill_agent_snapshot_at_or_before(session_id, turn_index - 1)
            .await
        {
            let head_lists_deferred_tools = self
                .session_manager
                .skill_agent_listing_baseline_snapshot(session_id)
                .await
                .is_some_and(|baseline| baseline.lists_deferred_tools());
            plan_skill_agent_listing_update(
                &mut prepended_messages,
                session_id,
                turn_index,
                baseline_turn_index,
                &previous_snapshot,
                &surface_resolution.snapshot,
                head_lists_deferred_tools,
            )
        } else {
            warn!(
                "No prior skill-agent snapshot available for diff; skipping skill-agent diff: session_id={}, turn_index={}",
                session_id, turn_index
            );
            SkillAgentSnapshotPersistence::None
        };

        if !current_agent_reminder.is_empty() {
            prepended_messages.push(Message::internal_reminder(
                InternalReminderKind::AgentMode,
                current_agent_reminder,
            ));
        }

        Ok(WrappedUserInputPayload {
            content: user_input,
            prepended_messages,
            skill_agent_snapshot: surface_resolution.snapshot,
            snapshot_persistence,
        })
    }

    pub(crate) async fn prepare_input_images(
        &self,
        session_id: &str,
        images: &mut [ImageContextData],
    ) -> OpenBitFunResult<()> {
        if images.is_empty() {
            return Ok(());
        }
        let session = self
            .session_manager
            .get_session(session_id)
            .ok_or_else(|| OpenBitFunError::NotFound(format!("Session not found: {session_id}")))?;
        // Queueing and live steering must reject an oversized user attachment
        // batch while the sender still owns it. Do not guess unresolved defaults;
        // a selected pool has a common limit independent of its current member.
        if let Some(ai_config) = SessionManager::load_ai_config_for_session(&session.config).await?
        {
            Self::validate_input_image_count(
                &ai_config,
                session.config.model_id.as_deref(),
                Self::input_image_pool_id(&session.config),
                images.len(),
            )?;
        }
        let workspace = Self::build_workspace_binding(&session.config).await;
        let services = if images.iter().any(|image| {
            image.data_url.is_none()
                && image.image_path.as_deref().is_some_and(|path| {
                    !crate::agentic::tools::workspace_paths::is_openbitfun_tool_uri(path)
                })
        }) {
            Self::build_workspace_services(&workspace).await?
        } else {
            None
        };
        let context =
            crate::agentic::tools::framework::ToolUseContext::for_tool_listing(workspace, services);
        crate::agentic::image_analysis::attachments::prepare_input_attachments(images, &context)
            .await
    }

    pub(super) fn input_image_pool_id(config: &SessionConfig) -> Option<&str> {
        if config.model_binding_policy != SessionModelBindingPolicy::Pool {
            return None;
        }
        config.model_pool_id.as_deref().or_else(|| {
            config
                .model_pool_binding
                .as_ref()
                .map(|binding| binding.pool_id.as_str())
        })
    }

    pub(super) fn validate_input_image_count(
        ai_config: &AIConfig,
        resolved_model_id: Option<&str>,
        pool_id: Option<&str>,
        image_count: usize,
    ) -> OpenBitFunResult<()> {
        let roots: Vec<_> = if let Some(pool_id) = pool_id {
            let pool = ai_config
                .model_pools
                .get(pool_id)
                .map_err(OpenBitFunError::validation)?;
            ai_config
                .models
                .iter()
                .filter(|model| pool.member_model_ids.contains(&model.id))
                .collect()
        } else {
            ai_config
                .models
                .iter()
                .filter(|model| Some(model.id.as_str()) == resolved_model_id)
                .collect()
        };
        // The complete new user batch must fit every native-image destination
        // that the turn may use. Health and cooldown never widen this budget.
        let mut limiting_model = None;
        for root in roots
            .into_iter()
            .filter(|model| model.enabled && model.supports_text_generation())
        {
            let route = root.channel_routing.as_ref();
            for candidate in ai_config.models.iter().filter(|candidate| {
                candidate.enabled
                    && candidate.supports_text_generation()
                    && candidate.supports_image_understanding()
            }) {
                let selected = match route.and_then(|route| route.manual_channel.as_deref()) {
                    Some(manual) => candidate.id == manual,
                    None => {
                        candidate.id == root.id
                            || route.is_some_and(|route| {
                                route.fallback_model_ids.contains(&candidate.id)
                            })
                    }
                };
                if selected {
                    if let Some(limit) = candidate.max_images_per_request {
                        if limiting_model.is_none_or(|(_, current)| limit < current) {
                            limiting_model = Some((candidate, limit));
                        }
                    }
                }
            }
        }
        if let Some((model, limit)) = limiting_model {
            if image_count > limit {
                return Err(OpenBitFunError::validation(format!(
                    "Too many images attached for model '{}': {} > {}. Send no more than {} images at a time.",
                    model.name, image_count, limit, limit
                )));
            }
        }
        Ok(())
    }
}

/// Reads the user-level default permission mode.
///
/// Falling back to `Ask` on a config failure keeps an unreadable configuration
/// from silently widening permissions.
pub(super) async fn default_permission_mode_from_global_config() -> PermissionMode {
    match crate::service::config::get_global_config_service().await {
        Ok(service) => service
            .get_config(None)
            .await
            .map(|config: crate::service::config::types::GlobalConfig| {
                PermissionMode::from_config(&config.tool_permissions)
            })
            .unwrap_or(PermissionMode::Ask),
        Err(_) => PermissionMode::Ask,
    }
}

/// Resolves the mode one submission runs with: `turn -> session -> global`.
///
/// The result is written into the execution context once so every round, tool
/// call, and delegated subagent of this turn reads the same decision.
pub(super) fn resolve_submission_permission_mode(
    turn_override: Option<PermissionMode>,
    session_mode: Option<PermissionMode>,
    global_default: PermissionMode,
) -> ResolvedPermissionMode {
    resolve_permission_mode(
        PermissionModeLayers::new(global_default)
            .with_session(session_mode)
            .with_turn(turn_override),
    )
}

/// Reads a one-off mode selection carried by a single submission.
pub(super) fn permission_mode_from_metadata(
    metadata: Option<&serde_json::Value>,
) -> Option<PermissionMode> {
    metadata
        .and_then(|value| value.get(PERMISSION_MODE_CONTEXT_KEY))
        .and_then(serde_json::Value::as_str)
        .and_then(PermissionMode::parse)
}

pub(super) fn plan_skill_agent_listing_update(
    prepended_messages: &mut Vec<Message>,
    session_id: &str,
    turn_index: usize,
    baseline_turn_index: usize,
    previous_snapshot: &TurnSkillAgentSnapshot,
    current_snapshot: &TurnSkillAgentSnapshot,
    head_lists_deferred_tools: bool,
) -> SkillAgentSnapshotPersistence {
    if head_lists_deferred_tools
        && previous_snapshot.deferred_tools.is_none()
        && current_snapshot.deferred_tools.is_some()
    {
        // A build without deferred-tool tracking wrote the previous snapshot
        // after the baseline, so deferred changes since the baseline are unknown.
        warn!(
            "Previous skill-agent snapshot lacks deferred tools; rebuilding listing baseline: session_id={}, turn_index={}, previous_turn_index={}",
            session_id, turn_index, baseline_turn_index
        );
        return SkillAgentSnapshotPersistence::RebuildListingBaseline;
    }

    let diff = diff_skill_agent_snapshot(previous_snapshot, current_snapshot);
    append_skill_agent_listing_diff_reminders(
        prepended_messages,
        diff.render_skill_listing_update(),
        diff.render_agent_listing_update(),
        diff.render_deferred_tool_listing_update()
            .filter(|_| head_lists_deferred_tools),
    );
    // Starting deferred-tool tracking is persisted too, so a later baseline
    // rebuild (for example after compression) begins with a tracked catalog.
    let tracking_started =
        previous_snapshot.deferred_tools.is_none() && current_snapshot.deferred_tools.is_some();
    if diff.is_empty() && !tracking_started {
        SkillAgentSnapshotPersistence::None
    } else {
        debug!(
            "Skill-agent snapshot changed; persisting sparse snapshot: session_id={}, turn_index={}, baseline_turn_index={}",
            session_id, turn_index, baseline_turn_index
        );
        SkillAgentSnapshotPersistence::SaveCurrentTurn
    }
}

pub(super) fn append_skill_agent_listing_diff_reminders(
    prepended_messages: &mut Vec<Message>,
    skill_update: Option<String>,
    agent_update: Option<String>,
    deferred_tool_update: Option<String>,
) {
    if let Some(skill_update) = skill_update {
        prepended_messages.push(Message::internal_reminder(
            InternalReminderKind::SkillListingDiff,
            skill_update,
        ));
    }
    if let Some(agent_update) = agent_update {
        prepended_messages.push(Message::internal_reminder(
            InternalReminderKind::AgentListingDiff,
            agent_update,
        ));
    }
    // Reminder kinds are persisted and older builds reject unknown variants,
    // so deferred-tool updates reuse a listing-diff kind with the same
    // compaction and baseline-rebuild handling.
    if let Some(deferred_tool_update) = deferred_tool_update {
        prepended_messages.push(Message::internal_reminder(
            InternalReminderKind::SkillListingDiff,
            deferred_tool_update,
        ));
    }
}

pub(super) fn merge_prepended_messages_for_turn(
    additional_prepended_messages: Vec<Message>,
    wrapped_prepended_messages: Vec<Message>,
    include_remote_file_delivery: bool,
) -> Vec<Message> {
    let mut prepended_messages = Vec::new();
    let mut scheduled_job_messages = Vec::new();
    let mut remote_file_delivery_messages = Vec::new();

    for message in additional_prepended_messages {
        if matches!(
            message.internal_reminder_kind(),
            Some(InternalReminderKind::ScheduledJob)
        ) {
            scheduled_job_messages.push(message);
        } else {
            prepended_messages.push(message);
        }
    }

    if include_remote_file_delivery {
        remote_file_delivery_messages.push(Message::internal_reminder(
            InternalReminderKind::RemoteFileDelivery,
            remote_file_delivery_reminder(),
        ));
    }

    prepended_messages.extend(wrapped_prepended_messages);
    prepended_messages.extend(remote_file_delivery_messages);
    prepended_messages.extend(scheduled_job_messages);
    prepended_messages
}
