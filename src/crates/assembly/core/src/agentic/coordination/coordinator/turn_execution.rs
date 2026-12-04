//! Dialog turn admission and execution orchestration.

use super::super::scheduler::DialogSubmissionPolicy;
use super::session_lifecycle::is_ai_session_title_generation_enabled;
use super::subagent_requests::delegation_policy_for_agent_turn;
use super::turn_cancellation::{interrupted_turn_intent_is_pending, turn_stop_key};
use super::turn_context::{
    copy_turn_control_context, default_permission_mode_from_global_config, is_review_agent_type,
    merge_prepended_messages_for_turn, metadata_bool, permission_mode_from_metadata,
    resolve_submission_permission_mode, runtime_tool_restrictions_for_session_lifetime,
    turn_review_manifest_for_agent, SkillAgentSnapshotPersistence,
};
use super::{
    ensure_session_accepts_conversation, session_storage_workspace_locator,
    ConversationCoordinator, DialogTriggerSource,
};
use crate::agentic::agents::get_agent_registry;
use crate::agentic::core::{
    InternalReminderKind, Message, ProcessingPhase, SessionKind, SessionState,
};
use crate::agentic::events::{AgenticEvent, EventPriority};
use crate::agentic::execution::{ExecutionContext, ExecutionEngine};
use crate::agentic::goal_mode::should_skip_goal_for_turn;
use crate::agentic::image_analysis::image_processing::ImageInputRequirement;
use crate::agentic::image_analysis::ImageContextData;
use crate::agentic::memories::{start_memory_startup_task, MemoryStartupRequest};
use crate::agentic::session::{
    SessionManager, TurnAdmissionSessionFacts,
    INTERRUPTED_TURN_MODEL_BINDING_FINGERPRINT_METADATA_KEY,
    INTERRUPTED_TURN_PERMISSION_MODE_METADATA_KEY,
    INTERRUPTED_TURN_REASONING_FINGERPRINT_METADATA_KEY,
    INTERRUPTED_TURN_REASONING_PRESET_METADATA_KEY,
    INTERRUPTED_TURN_REASONING_SELECTION_METADATA_KEY,
    INTERRUPTED_TURN_RESOLVED_MODEL_ID_METADATA_KEY,
};
use crate::agentic::tools::miniapp_agent_run_tool_restrictions;
use crate::native_hooks::{self, NativeHookSessionFacts};
use crate::service::workspace::WorkspaceActivityMode;
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use log::{debug, error, info, warn};
use openbitfun_agent_runtime::prompt_suggestion::{
    prompt_suggestion_source_eligible, PROMPT_SUGGESTION_ELIGIBLE_CONTEXT_KEY,
};
use openbitfun_agent_runtime::remote_file_delivery::{
    needs_computer_links_for_source, TOOL_CONTEXT_REMOTE_FILE_DELIVERY_KEY,
};
use openbitfun_agent_tools::{
    PTC_LANGUAGE_CONTEXT_KEY, PTC_TOOL_PRESENTATION_CONTEXT_KEY, PTC_TOOL_PRESENTATION_MODE,
};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::time::Duration;
use tokio_util::sync::CancellationToken;

/// Cancel token cleanup guard
///
/// Automatically cleans up cancel tokens in ExecutionEngine when dropped
pub(super) struct CancelTokenGuard {
    pub(super) execution_engine: Arc<ExecutionEngine>,
    pub(super) dialog_turn_id: String,
}

impl Drop for CancelTokenGuard {
    fn drop(&mut self) {
        let execution_engine = self.execution_engine.clone();
        let dialog_turn_id = self.dialog_turn_id.clone();

        tokio::spawn(async move {
            execution_engine.cleanup_cancel_token(&dialog_turn_id).await;
        });
    }
}

impl ConversationCoordinator {
    /// Start a new dialog turn
    /// Note: Events are sent to frontend via EventLoop, no Stream returned.
    /// Submission behavior is controlled by `submission_policy`, which provides
    /// default per-source behavior while still allowing selective overrides.
    #[allow(clippy::too_many_arguments)]
    pub async fn start_dialog_turn(
        &self,
        session_id: String,
        user_input: String,
        original_user_input: Option<String>,
        turn_id: Option<String>,
        agent_type: String,
        workspace_path: Option<String>,
        remote_connection_id: Option<String>,
        remote_ssh_host: Option<String>,
        submission_policy: DialogSubmissionPolicy,
        user_message_metadata: Option<serde_json::Value>,
    ) -> OpenBitFunResult<()> {
        self.start_dialog_turn_internal(
            session_id,
            user_input,
            original_user_input,
            None,
            turn_id,
            agent_type,
            workspace_path,
            remote_connection_id,
            remote_ssh_host,
            submission_policy,
            user_message_metadata,
            Vec::new(),
            false,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn start_dialog_turn_with_prepended_messages(
        &self,
        session_id: String,
        user_input: String,
        original_user_input: Option<String>,
        turn_id: Option<String>,
        agent_type: String,
        workspace_path: Option<String>,
        remote_connection_id: Option<String>,
        remote_ssh_host: Option<String>,
        submission_policy: DialogSubmissionPolicy,
        user_message_metadata: Option<serde_json::Value>,
        prepended_messages: Vec<Message>,
    ) -> OpenBitFunResult<()> {
        self.start_dialog_turn_internal(
            session_id,
            user_input,
            original_user_input,
            None,
            turn_id,
            agent_type,
            workspace_path,
            remote_connection_id,
            remote_ssh_host,
            submission_policy,
            user_message_metadata,
            prepended_messages,
            false,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn start_dialog_turn_with_image_contexts(
        &self,
        session_id: String,
        user_input: String,
        original_user_input: Option<String>,
        image_contexts: Vec<ImageContextData>,
        turn_id: Option<String>,
        agent_type: String,
        workspace_path: Option<String>,
        remote_connection_id: Option<String>,
        remote_ssh_host: Option<String>,
        submission_policy: DialogSubmissionPolicy,
        user_message_metadata: Option<serde_json::Value>,
    ) -> OpenBitFunResult<()> {
        self.start_dialog_turn_internal(
            session_id,
            user_input,
            original_user_input,
            Some(image_contexts),
            turn_id,
            agent_type,
            workspace_path,
            remote_connection_id,
            remote_ssh_host,
            submission_policy,
            user_message_metadata,
            Vec::new(),
            false,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn start_dialog_turn_with_image_contexts_and_prepended_messages(
        &self,
        session_id: String,
        user_input: String,
        original_user_input: Option<String>,
        image_contexts: Vec<ImageContextData>,
        turn_id: Option<String>,
        agent_type: String,
        workspace_path: Option<String>,
        remote_connection_id: Option<String>,
        remote_ssh_host: Option<String>,
        submission_policy: DialogSubmissionPolicy,
        user_message_metadata: Option<serde_json::Value>,
        prepended_messages: Vec<Message>,
    ) -> OpenBitFunResult<()> {
        self.start_dialog_turn_internal(
            session_id,
            user_input,
            original_user_input,
            Some(image_contexts),
            turn_id,
            agent_type,
            workspace_path,
            remote_connection_id,
            remote_ssh_host,
            submission_policy,
            user_message_metadata,
            prepended_messages,
            false,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn start_dialog_turn_internal(
        &self,
        session_id: String,
        user_input: String,
        original_user_input: Option<String>,
        image_contexts: Option<Vec<ImageContextData>>,
        turn_id: Option<String>,
        agent_type: String,
        workspace_path: Option<String>,
        remote_connection_id: Option<String>,
        remote_ssh_host: Option<String>,
        submission_policy: DialogSubmissionPolicy,
        extra_user_message_metadata: Option<serde_json::Value>,
        additional_prepended_messages: Vec<Message>,
        suppress_session_title_generation: bool,
    ) -> futures::future::BoxFuture<'_, OpenBitFunResult<()>> {
        // All admission surfaces share this allocation boundary. Keeping the
        // startup state inline multiplies debug poll temporaries in the public
        // wrappers and scheduler, exhausting the stack during cold skill initialization.
        Box::pin(self.start_dialog_turn_internal_impl(
            session_id,
            user_input,
            original_user_input,
            image_contexts,
            turn_id,
            agent_type,
            workspace_path,
            remote_connection_id,
            remote_ssh_host,
            submission_policy,
            extra_user_message_metadata,
            additional_prepended_messages,
            suppress_session_title_generation,
        ))
    }

    #[allow(clippy::too_many_arguments)]
    async fn start_dialog_turn_internal_impl(
        &self,
        session_id: String,
        user_input: String,
        original_user_input: Option<String>,
        mut image_contexts: Option<Vec<ImageContextData>>,
        turn_id: Option<String>,
        agent_type: String,
        workspace_path: Option<String>,
        remote_connection_id: Option<String>,
        remote_ssh_host: Option<String>,
        submission_policy: DialogSubmissionPolicy,
        extra_user_message_metadata: Option<serde_json::Value>,
        mut additional_prepended_messages: Vec<Message>,
        suppress_session_title_generation: bool,
    ) -> OpenBitFunResult<()> {
        let loaded_session = self.session_manager.get_session(&session_id);
        let storage_workspace_path = session_storage_workspace_locator(
            workspace_path.as_deref(),
            loaded_session
                .as_ref()
                .and_then(|session| session.config.workspace_path.as_deref()),
            loaded_session
                .as_ref()
                .and_then(|session| session.config.project_workspace_path.as_deref()),
        );
        let requested_restore = match (storage_workspace_path.as_deref(), loaded_session.as_ref()) {
            (Some(workspace_path), Some(session)) => Some(
                self.resolve_loaded_session_restore_scope(
                    &session.config,
                    workspace_path,
                    remote_connection_id.as_deref(),
                    remote_ssh_host.as_deref(),
                )
                .await?,
            ),
            (Some(workspace_path), None) => Some(
                self.resolve_session_restore_scope(
                    workspace_path,
                    remote_connection_id.as_deref(),
                    remote_ssh_host.as_deref(),
                )
                .await?,
            ),
            (None, _) => None,
        };

        #[cfg(feature = "external-sources")]
        if let Some(restore) = requested_restore.as_ref() {
            self.session_manager
                .persistence_manager()
                .assert_native_history_mutation(&restore.effective_storage_path, &session_id)
                .await?;
        }

        // Get latest session, restoring from persistence on demand so every entry
        // point can use the same start_dialog_turn flow. A loaded session must keep
        // the same storage identity as this invocation.
        let mut session = match loaded_session {
            Some(session) => {
                if let Some(restore) = requested_restore.as_ref() {
                    self.session_manager.ensure_session_storage_path(
                        &session_id,
                        &restore.effective_storage_path,
                    )?;
                }
                session
            }
            None => {
                debug!(
                    "Session not found in memory, attempting restore before starting dialog: session_id={}",
                    session_id
                );
                let restore = requested_restore.ok_or_else(|| {
                    OpenBitFunError::Validation(format!(
                        "workspace_path is required when restoring session: {}",
                        session_id
                    ))
                })?;
                if !restore.is_remote_storage() {
                    self.ensure_runtime_ownership(&restore.requested_workspace_path, None, None)?;
                }
                self.restore_session_from_storage_path(&restore.effective_storage_path, &session_id)
                    .await?
            }
        };
        ensure_session_accepts_conversation(&session)?;
        self.ensure_session_runtime_ownership(&session_id, None)?;
        let session_workspace = Self::build_workspace_binding(&session.config).await;

        let previous_agent_type = session.last_user_dialog_agent_type.clone();
        let requested_agent_type = agent_type.trim().to_string();
        let provisional_agent_type = if !requested_agent_type.is_empty() {
            requested_agent_type.clone()
        } else if !session.agent_type.is_empty() {
            session.agent_type.clone()
        } else {
            "Standard".to_string()
        };
        let effective_agent_type = Self::normalize_agent_type(&provisional_agent_type);
        let primary_agent_binding = Self::resolve_session_agent_for_turn(
            &session,
            &effective_agent_type,
            &session_workspace,
        )
        .await?;
        let runtime_agent_type = primary_agent_binding.runtime_agent_key.clone();
        let primary_route_key = primary_agent_binding.route_key.clone();
        let external_agent_generation_lease = primary_agent_binding.lease;

        // Restore every Swarm child by lineage, including custom types. A root
        // that switches back to an ordinary mode must use that mode's policy.
        let swarm_depth =
            if session.kind == SessionKind::Subagent || effective_agent_type == "Ultimate" {
                self.swarm_depth_for_session(&session_id).await?
            } else {
                None
            };
        let can_delegate = get_agent_registry()
            .can_delegate_in_swarm(&runtime_agent_type, session.config.workspace_id.as_deref())
            .await;
        let delegation_policy =
            delegation_policy_for_agent_turn(&effective_agent_type, swarm_depth, can_delegate)?;

        Self::track_session_workspace_activity_best_effort(
            &session.config,
            WorkspaceActivityMode::TouchOnly,
            "dialog_started",
        )
        .await;

        debug!(
            "Resolved dialog turn agent type: session_id={}, turn_id={}, requested_agent_type={}, session_agent_type={}, effective_agent_type={}, trigger_source={:?}, queue_priority={:?}",
            session_id,
            turn_id.as_deref().unwrap_or(""),
            if requested_agent_type.is_empty() {
                "<empty>"
            } else {
                requested_agent_type.as_str()
            },
            if session.agent_type.is_empty() {
                "<empty>"
            } else {
                session.agent_type.as_str()
            },
            effective_agent_type,
            submission_policy.trigger_source,
            submission_policy.queue_priority
        );

        if session.agent_type != effective_agent_type
            || session.config.agent_route_owner != primary_agent_binding.route_owner
            || session.config.agent_route_key != primary_route_key
        {
            self.session_manager
                .update_session_agent_binding(
                    &session_id,
                    &effective_agent_type,
                    primary_agent_binding.route_owner,
                    primary_route_key.clone(),
                )
                .await?;
            // The manager owns a different Session clone. Keep this turn's
            // admission snapshot aligned with the binding changed above.
            session.agent_type = effective_agent_type.clone();
            session.config.agent_route_owner = primary_agent_binding.route_owner;
            session.config.agent_route_key = primary_route_key;
        }

        debug!(
            "Checking session state: session_id={}, state={:?}",
            session_id, session.state
        );

        // P0-8: Even when SessionState is Idle, a previously cancelled turn's
        // spawn task may still be draining (writing tail messages into the
        // in-memory context cache). Wait briefly for it to finish so the new
        // turn does not race with it. This is a no-op when no turn is in flight.
        let pending = self
            .wait_session_drained(&session_id, Duration::from_millis(800))
            .await;
        if pending > 0 {
            warn!(
                "Starting new dialog while previous turn still draining: session_id={}, pending={}",
                session_id, pending
            );
        }

        // Check session state
        // Allow Idle or any error state (user can retry after error)
        // If Processing, cancel request hasn't arrived yet, reject new dialog
        match &session.state {
            SessionState::Idle => {
                debug!(
                    "Session state is Idle, allowing new dialog: session_id={}",
                    session_id
                );
            }
            SessionState::Error { .. } => {
                debug!(
                    "Session in error state, allowing new dialog (user retry): session_id={}",
                    session_id
                );
            }
            SessionState::Processing {
                current_turn_id,
                phase,
            } => {
                warn!(
                    "Session still processing, rejecting new dialog: session_id={}, current_turn_id={}, phase={:?}",
                    session_id, current_turn_id, phase
                );
                return Err(OpenBitFunError::Validation(format!(
                    "Session state does not allow starting new dialog: {:?}",
                    session.state
                )));
            }
        }

        // Resolve the workspace provider before UserPromptSubmit so a remote
        // project Hook can run on the target before the turn is admitted.
        let workspace_services = Self::build_workspace_services(&session_workspace).await?;

        // UserPromptSubmit hooks run before any turn state is created, so a
        // blocking hook rejects the prompt without leaving a partial turn.
        // Their context (plus buffered SessionStart context) is prepended to
        // the turn as internal reminders.
        let hook_prompt_decision = native_hooks::dispatch_user_prompt_submit(
            NativeHookSessionFacts {
                turn_id: turn_id.as_deref(),
                ..Self::session_hook_facts(
                    &session,
                    session.config.workspace_path.as_deref().map(Path::new),
                    Self::session_hooks_are_remote(&session).await,
                    workspace_services.as_ref(),
                )
            },
            &user_input,
        )
        .await;
        if let Some(reason) = hook_prompt_decision.block_reason {
            info!(
                "UserPromptSubmit hook blocked the prompt: session_id={}, reason={}",
                session_id, reason
            );
            return Err(OpenBitFunError::Validation(format!(
                "A UserPromptSubmit hook blocked this prompt: {reason}"
            )));
        }
        let mut hook_context_sections = native_hooks::take_pending_session_context(&session_id);
        hook_context_sections.extend(hook_prompt_decision.additional_context);
        for section in hook_context_sections {
            additional_prepended_messages.push(Message::internal_reminder(
                InternalReminderKind::HookContext,
                format!("<hook_context>\n{section}\n</hook_context>"),
            ));
        }

        // Ensure session history is loaded into memory
        // Critical fix: prevent unloaded history after app restart
        let context_messages = self
            .session_manager
            .get_context_messages(&session_id)
            .await?;

        // Check if restore is needed:
        // - Empty context needs restore
        // - Only 1 message (likely just system prompt) with existing turns needs restore
        // - Sessions with multiple turns should have > 1 messages (at least system + user + assistant)
        let needs_restore = if context_messages.is_empty() {
            debug!(
                "Session {} context is empty, restoring from persistence",
                session_id
            );
            true
        } else if context_messages.len() == 1 && !session.dialog_turn_ids.is_empty() {
            debug!(
                "Session {} has {} turns but only {} messages, restoring history",
                session_id,
                session.dialog_turn_ids.len(),
                context_messages.len()
            );
            true
        } else {
            debug!(
                "Session {} context exists ({} messages, {} turns), no restore needed",
                session_id,
                context_messages.len(),
                session.dialog_turn_ids.len()
            );
            false
        };

        if needs_restore {
            debug!(
                "Starting session history restore: session_id={}",
                session_id
            );
            let restore_path = self.restore_path_for_existing_session(&session_id).await?;
            match self
                .restore_session_from_storage_path(&restore_path, &session_id)
                .await
            {
                Ok(_) => {
                    let restored_messages = self
                        .session_manager
                        .get_context_messages(&session_id)
                        .await?;
                    info!(
                        "Session history restored from persistence: session_id={}, messages: {} -> {}",
                        session_id,
                        context_messages.len(),
                        restored_messages.len()
                    );
                }
                Err(e) => {
                    debug!(
                        "Failed to restore session history (may be new session): session_id={}, error={}",
                        session_id, e
                    );
                }
            }
        }

        let original_user_input = original_user_input.unwrap_or_else(|| user_input.clone());
        let has_images = image_contexts
            .as_ref()
            .is_some_and(|images| !images.is_empty());
        let has_user_input = !original_user_input.trim().is_empty() || has_images;

        let mut user_message_metadata = extra_user_message_metadata;

        if let Some(images) = image_contexts.as_mut() {
            self.prepare_input_images(&session_id, images).await?;
        }

        // Build image metadata for workspace turn persistence (before image_contexts is consumed)
        // Also stores original_text so the UI can display the user's actual input
        // instead of the vision-enhanced text.
        if let Some(imgs) = image_contexts.as_ref().filter(|imgs| !imgs.is_empty()) {
            let image_meta: Vec<serde_json::Value> = imgs
                .iter()
                .map(|img| {
                    let name = img
                        .metadata
                        .as_ref()
                        .and_then(|m| m.get("name"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("image.png");
                    let mut meta = serde_json::json!({
                        "id": &img.id,
                        "name": name,
                        "mime_type": &img.mime_type,
                    });
                    if let Some(url) = &img.data_url {
                        meta["data_url"] = serde_json::json!(url);
                    }
                    if let Some(path) = &img.image_path {
                        meta["image_path"] = serde_json::json!(path);
                    }
                    meta
                })
                .collect();

            let mut metadata =
                Self::ensure_user_message_metadata_object(user_message_metadata.take());
            if let Some(obj) = metadata.as_object_mut() {
                obj.insert("images".to_string(), serde_json::json!(image_meta));
                obj.insert(
                    "original_text".to_string(),
                    serde_json::json!(original_user_input.clone()),
                );
            }
            user_message_metadata = Some(metadata);
        }

        info!(
            "Dialog turn workspace context: session_id={}, workspace_path={:?}, is_remote={}, workspace_services={}",
            session_id,
            session.config.workspace_path,
            session_workspace
                .as_ref()
                .map(|ws| ws.is_remote())
                .unwrap_or(false),
            if workspace_services.is_some() {
                "available"
            } else {
                "NONE"
            }
        );

        let turn_index = self.session_manager.get_turn_count(&session_id);
        let mut skill_agent_context_vars = HashMap::new();
        if user_message_metadata
            .as_ref()
            .and_then(|metadata| metadata.get("acp_transport"))
            .and_then(|value| value.as_bool())
            .unwrap_or(false)
        {
            skill_agent_context_vars.insert("acp_transport".to_string(), "true".to_string());
        }
        // Marketplace MiniApps are third-party code, so their hidden agent turns
        // run on a read-only research allowlist rather than the wider built-in
        // MiniApp tool set.
        let runtime_tool_restrictions = miniapp_agent_run_tool_restrictions(
            user_message_metadata.as_ref(),
            session.created_by.as_deref(),
        );
        let runtime_tool_restrictions = runtime_tool_restrictions_for_session_lifetime(
            runtime_tool_restrictions,
            self.session_manager.is_transient_session(&session_id),
        );

        // Materialize references only when a queued turn is actually being
        // dispatched. The agent receives local artifact URIs, never a path to
        // another session's persisted storage.
        additional_prepended_messages.extend(
            self.materialize_session_references_for_turn(
                &session_id,
                user_message_metadata.as_ref(),
            )
            .await?,
        );
        additional_prepended_messages.extend(
            self.materialize_workspace_references_for_turn(
                &session_id,
                &original_user_input,
                user_message_metadata.as_ref(),
            )
            .await?,
        );

        let wrapped_user_input_payload = self
            .wrap_user_input(
                &session_id,
                turn_index,
                &runtime_agent_type,
                previous_agent_type
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty()),
                user_input,
                session_workspace.as_ref(),
                workspace_services.as_ref(),
                session.config.enable_tools,
                &skill_agent_context_vars,
                &runtime_tool_restrictions,
            )
            .await?;
        let effective_user_input = wrapped_user_input_payload.content.clone();

        if original_user_input != effective_user_input {
            let mut metadata =
                Self::ensure_user_message_metadata_object(user_message_metadata.take());
            if let Some(obj) = metadata.as_object_mut() {
                obj.insert(
                    "original_text".to_string(),
                    serde_json::json!(original_user_input.clone()),
                );
            }
            user_message_metadata = Some(metadata);
        }

        // Only new input can require a visual model. Admission can check it
        // without loading or cloning any images in the session's earlier turns.
        let mut image_input_messages = additional_prepended_messages.clone();
        image_input_messages.extend(
            wrapped_user_input_payload
                .prepended_messages
                .iter()
                .cloned(),
        );
        if let Some(images) = image_contexts.as_ref().filter(|images| !images.is_empty()) {
            image_input_messages.push(Message::user_multimodal(String::new(), images.clone()));
        }
        let image_tool_context =
            crate::agentic::tools::tool_context_runtime::build_tool_description_context(
                &runtime_agent_type,
                session_workspace.as_ref(),
                workspace_services.as_ref(),
                Some(&session_id),
                None,
                None,
                None,
                &skill_agent_context_vars,
                &runtime_tool_restrictions,
            );
        let image_requirement = ExecutionEngine::resolve_image_input_requirement(
            &image_input_messages,
            0,
            session.config.enable_tools,
            &image_tool_context,
        )
        .await;

        // Resolve and freeze the concrete model before the Turn becomes
        // visible. Default selectors may resolve differently after a config
        // change; a recovered generation must keep the model selected for the
        // first generation.
        let (resolved_model_id, resolved_model_binding_fingerprint) = self
            .execution_engine
            .resolve_model_id_for_turn(
                &session,
                &effective_agent_type,
                session_workspace.as_ref(),
                turn_index,
                None,
                None,
                image_requirement,
            )
            .await?;
        if image_requirement != ImageInputRequirement::None {
            let config_service = crate::service::config::get_global_config_service().await?;
            let ai_config: crate::service::config::types::AIConfig =
                config_service.get_config(Some("ai")).await?;
            image_requirement.validate(&ai_config, &resolved_model_id)?;
            Self::validate_input_image_count(
                &ai_config,
                Some(&resolved_model_id),
                Self::input_image_pool_id(&session.config),
                image_contexts.as_ref().map_or(0, Vec::len),
            )?;
        }
        let reasoning_preset = self
            .session_manager
            .reconcile_session_reasoning_preset_for_turn(&session_id, "turn_admission")
            .await?;
        let (resolved_reasoning_preset, resolved_reasoning_fingerprint) =
            SessionManager::resolve_effective_reasoning_preset_for_turn(
                &resolved_model_id,
                reasoning_preset.as_deref(),
            )
            .await?;
        let admission_facts = TurnAdmissionSessionFacts::from_session(&session)
            .with_reasoning_preset(reasoning_preset.clone());

        // Persist the first generation's effective permission as the maximum
        // authority a recovered generation may use. Ordinary rounds still read
        // current turn/session/global settings; recovery may tighten this
        // baseline per round, but can never widen it.
        let submission_permission_mode = resolve_submission_permission_mode(
            permission_mode_from_metadata(user_message_metadata.as_ref()),
            session.config.permission_mode,
            default_permission_mode_from_global_config().await,
        );
        let mut metadata = Self::ensure_user_message_metadata_object(user_message_metadata.take());
        if submission_policy.trigger_source
            != openbitfun_runtime_ports::DialogTriggerSource::ScheduledJob
        {
            if let Some(object) = metadata.as_object_mut() {
                object.remove(
                    openbitfun_core_types::background_delivery::BACKGROUND_DELIVERY_METADATA_KEY,
                );
            }
        }
        if let Some(object) = metadata.as_object_mut() {
            object.insert(
                INTERRUPTED_TURN_PERMISSION_MODE_METADATA_KEY.to_string(),
                serde_json::Value::String(submission_permission_mode.mode.as_str().to_string()),
            );
            object.remove(crate::agentic::execution::model_pool::POOL_CONTEXT_KEY);
            if let Some(pool_id) = session.config.model_pool_id.as_ref() {
                object.insert(
                    crate::agentic::execution::model_pool::POOL_REVISION_KEY.into(),
                    serde_json::Value::String(
                        session.config.model_pool_selection_revision.to_string(),
                    ),
                );
                object.insert(
                    crate::agentic::execution::model_pool::POOL_CONTEXT_KEY.into(),
                    serde_json::Value::String(pool_id.clone()),
                );
            }
            object.insert(
                INTERRUPTED_TURN_RESOLVED_MODEL_ID_METADATA_KEY.to_string(),
                serde_json::Value::String(resolved_model_id.clone()),
            );
            object.insert(
                INTERRUPTED_TURN_MODEL_BINDING_FINGERPRINT_METADATA_KEY.to_string(),
                serde_json::Value::String(resolved_model_binding_fingerprint.clone()),
            );
            object.insert(
                INTERRUPTED_TURN_REASONING_PRESET_METADATA_KEY.to_string(),
                resolved_reasoning_preset
                    .clone()
                    .map(serde_json::Value::String)
                    .unwrap_or(serde_json::Value::Null),
            );
            object.insert(
                INTERRUPTED_TURN_REASONING_SELECTION_METADATA_KEY.to_string(),
                reasoning_preset
                    .clone()
                    .map(serde_json::Value::String)
                    .unwrap_or(serde_json::Value::Null),
            );
            object.insert(
                INTERRUPTED_TURN_REASONING_FINGERPRINT_METADATA_KEY.to_string(),
                serde_json::Value::String(resolved_reasoning_fingerprint.clone()),
            );
        }
        user_message_metadata = Some(metadata);

        // All sending surfaces converge here after restore and prompt hooks,
        // including mobile/IM relay, peer hosts, CLI and detached dispatch.
        if let Some(metadata) = user_message_metadata.as_ref().filter(|metadata| {
            metadata
                .get("threadGoalContinuation")
                .and_then(serde_json::Value::as_bool)
                == Some(true)
        }) {
            if !self
                .thread_goal_continuation_is_current(&session_id, metadata)
                .await?
            {
                return Err(OpenBitFunError::Validation(
                    "Thread goal continuation is no longer current".to_string(),
                ));
            }
        }
        if !should_skip_goal_for_turn(&original_user_input, user_message_metadata.as_ref()) {
            if let Some(goal_context) = self
                .prepare_prompt_thread_goal(&session_id, &original_user_input)
                .await?
            {
                additional_prepended_messages.push(
                    crate::agentic::goal_mode::goal_objective_updated_message(
                        crate::agentic::goal_mode::objective_updated_prompt(&goal_context),
                    ),
                );
            }
        }
        let prepended_messages = merge_prepended_messages_for_turn(
            additional_prepended_messages,
            wrapped_user_input_payload.prepended_messages.clone(),
            needs_computer_links_for_source(submission_policy.trigger_source),
        );

        // Start new dialog turn (sets state to Processing internally)
        // Pass frontend turnId, generate if not provided
        let turn_id = self
            .session_manager
            .start_dialog_turn_with_prepended_messages_if_session_matches(
                &session_id,
                effective_agent_type.clone(),
                effective_user_input.clone(),
                turn_id,
                image_contexts,
                prepended_messages,
                user_message_metadata.clone(),
                &admission_facts,
            )
            .await?;
        if let Some(turn_mode) = permission_mode_from_metadata(user_message_metadata.as_ref()) {
            // A one-off selection is mutable runtime state for this exact turn,
            // not a frozen submission property. Each model round reads the
            // latest value and the turn guard removes it on every exit path.
            if !self.session_manager.set_active_turn_permission_mode(
                &session_id,
                &turn_id,
                turn_mode,
            ) {
                self.session_manager
                    .reset_session_state_if_processing(&session_id, &turn_id);
                return Err(OpenBitFunError::Session(format!(
                    "Failed to install active turn permission mode: session_id={session_id}, turn_id={turn_id}"
                )));
            }
        }
        start_memory_startup_task(MemoryStartupRequest {
            session_id: session_id.clone(),
            session_kind: session.kind,
            agent_type: effective_agent_type.clone(),
            workspace_path: session
                .config
                .workspace_path
                .clone()
                .or(workspace_path.clone()),
            is_remote_workspace: session_workspace
                .as_ref()
                .map(|workspace| workspace.is_remote())
                .unwrap_or(false),
            has_user_input,
        })
        .await;
        if let Ok(Some(goal)) = self.load_active_thread_goal(&session_id).await {
            if !should_skip_goal_for_turn(&original_user_input, user_message_metadata.as_ref()) {
                self.thread_goal_runtime(&session_id)
                    .mark_turn_started(&turn_id, Some(&goal));
            }
        }
        match wrapped_user_input_payload.snapshot_persistence {
            SkillAgentSnapshotPersistence::None => {}
            SkillAgentSnapshotPersistence::SaveCurrentTurn => {
                self.session_manager
                    .remember_turn_skill_agent_snapshot(
                        &session_id,
                        turn_index,
                        wrapped_user_input_payload.skill_agent_snapshot.clone(),
                    )
                    .await;
            }
            SkillAgentSnapshotPersistence::RecoverFirstTurnBaseline => {
                self.session_manager
                    .recover_first_turn_skill_agent_snapshot(
                        &session_id,
                        wrapped_user_input_payload.skill_agent_snapshot.clone(),
                    )
                    .await;
                self.session_manager
                    .remove_listing_diff_internal_reminders(&session_id)
                    .await;
            }
            SkillAgentSnapshotPersistence::RebuildListingBaseline => {
                self.session_manager
                    .remember_turn_skill_agent_snapshot(
                        &session_id,
                        turn_index,
                        wrapped_user_input_payload.skill_agent_snapshot.clone(),
                    )
                    .await;
                self.session_manager
                    .rebuild_skill_agent_listing_baseline_to_latest(&session_id)
                    .await;
            }
        }

        // Register this turn as in-flight immediately after it becomes visible
        // as Processing. Later await points must not leave a cancel/start
        // window where wait_session_drained observes zero active work.
        let active_counter = self
            .active_turns_per_session
            .entry(session_id.clone())
            .or_insert_with(|| Arc::new(AtomicUsize::new(0)))
            .clone();
        active_counter.fetch_add(1, Ordering::SeqCst);
        struct ActiveTurnRegistration {
            counter: Arc<AtomicUsize>,
            armed: bool,
        }
        impl ActiveTurnRegistration {
            fn disarm(&mut self) {
                self.armed = false;
            }
        }
        impl Drop for ActiveTurnRegistration {
            fn drop(&mut self) {
                if self.armed {
                    self.counter.fetch_sub(1, Ordering::SeqCst);
                }
            }
        }
        let mut active_registration = ActiveTurnRegistration {
            counter: active_counter.clone(),
            armed: true,
        };
        let turn_settlement_registration = self
            .turn_settlements
            .register_accepted(session_id.clone(), turn_id.clone());
        let cancellation_token = CancellationToken::new();
        self.execution_engine
            .register_cancel_token(&turn_id, cancellation_token);

        let revocation_authorized = !matches!(
            submission_policy.trigger_source,
            DialogTriggerSource::AgentSession | DialogTriggerSource::ScheduledJob
        );
        #[cfg(feature = "flint-checkpoint")]
        let checkpoint = if session.kind == SessionKind::Standard
            && has_user_input
            && revocation_authorized
            && metadata_bool(user_message_metadata.as_ref(), "threadGoalContinuation") != Some(true)
            && self.session_manager.should_persist_session_id(&session_id)
        {
            self.turn_checkpoints
                .get()
                .zip(session_workspace.as_ref())
                .and_then(|(service, workspace)| {
                    service.capture_for_turn(workspace, &session_id, &turn_id, turn_index)
                })
        } else {
            None
        };

        // Send dialog turn started event with original input and image metadata
        // so all frontends (desktop, mobile, bot) can display correctly.
        self.emit_event(AgenticEvent::DialogTurnStarted {
            session_id: session_id.clone(),
            turn_id: turn_id.clone(),
            turn_index,
            user_input: effective_user_input.clone(),
            original_user_input: if original_user_input != effective_user_input {
                Some(original_user_input.clone())
            } else {
                None
            },
            user_message_metadata: user_message_metadata.clone(),
            session_binding: self.session_manager.session_workspace_binding(&session_id),
        })
        .await;

        // Get context messages (re-fetch as history may have been restored)
        let messages = match self.session_manager.get_context_messages(&session_id).await {
            Ok(messages) => messages,
            Err(error) => {
                self.execution_engine.cleanup_cancel_token(&turn_id).await;
                return Err(error);
            }
        };

        // Create execution context (pass full config and resource IDs)
        let mut context_vars = std::collections::HashMap::new();
        context_vars.insert(
            "enable_tools".to_string(),
            session.config.enable_tools.to_string(),
        );
        context_vars.insert(
            "original_user_input".to_string(),
            original_user_input.clone(),
        );
        // Constraint revocation changes a user-authored safety boundary. Only
        // submissions from an external user surface can authorize that change;
        // agent-session follow-ups and scheduled/background work cannot speak
        // for the user even though they also flow through a dialog turn.
        context_vars.insert(
            "edit_constraint_revocation_authorized".to_string(),
            revocation_authorized.to_string(),
        );
        // The coordinator persists and emits exactly one terminal cancellation
        // kind after settlement: ordinary Cancelled or recoverable Interrupted.
        context_vars.insert(
            "cancel_lifecycle_owner".to_string(),
            "coordinator".to_string(),
        );

        // Pass model_id for token usage tracking
        if let Some(model_id) = &session.config.model_id {
            context_vars.insert("model_name".to_string(), model_id.clone());
        }
        context_vars.remove(crate::agentic::execution::model_pool::POOL_CONTEXT_KEY);
        if let Some(pool_id) = session.config.model_pool_id.as_ref() {
            context_vars.insert(
                crate::agentic::execution::model_pool::POOL_REVISION_KEY.into(),
                session.config.model_pool_selection_revision.to_string(),
            );
            context_vars.insert(
                crate::agentic::execution::model_pool::POOL_CONTEXT_KEY.into(),
                pool_id.clone(),
            );
        }
        context_vars.insert(
            INTERRUPTED_TURN_RESOLVED_MODEL_ID_METADATA_KEY.to_string(),
            resolved_model_id,
        );
        context_vars.insert(
            INTERRUPTED_TURN_MODEL_BINDING_FINGERPRINT_METADATA_KEY.to_string(),
            resolved_model_binding_fingerprint,
        );
        context_vars.insert(
            INTERRUPTED_TURN_REASONING_PRESET_METADATA_KEY.to_string(),
            serde_json::to_string(&resolved_reasoning_preset)
                .expect("Option<String> reasoning preset must serialize"),
        );
        context_vars.insert(
            INTERRUPTED_TURN_REASONING_SELECTION_METADATA_KEY.to_string(),
            serde_json::to_string(&reasoning_preset)
                .expect("Option<String> reasoning selection must serialize"),
        );
        context_vars.insert(
            INTERRUPTED_TURN_REASONING_FINGERPRINT_METADATA_KEY.to_string(),
            resolved_reasoning_fingerprint,
        );

        // Pass snapshot session ID
        if let Some(snapshot_id) = &session.snapshot_session_id {
            context_vars.insert("snapshot_session_id".to_string(), snapshot_id.clone());
        }

        // Pass turn_index (for operation history/rollback)
        context_vars.insert("turn_index".to_string(), turn_index.to_string());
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
        let review_agent = is_review_agent_type(&effective_agent_type);
        let turn_review_manifest =
            turn_review_manifest_for_agent(user_message_metadata.as_ref(), &effective_agent_type);
        let persisted_review_manifest = if turn_review_manifest.is_none() && review_agent {
            match session_workspace.as_ref() {
                Some(workspace) => self
                    .session_manager
                    .load_session_metadata(&workspace.session_storage_dir(), &session_id)
                    .await
                    .ok()
                    .flatten()
                    .and_then(|metadata| {
                        metadata.deep_review_run_manifest.or_else(|| {
                            metadata.review_target_evidence.map(
                                |evidence| serde_json::json!({ "reviewTargetEvidence": evidence }),
                            )
                        })
                    }),
                None => None,
            }
        } else {
            None
        };
        if let Some(run_manifest) = turn_review_manifest.or(persisted_review_manifest) {
            context_vars.insert(
                "deep_review_run_manifest".to_string(),
                run_manifest.to_string(),
            );
        }
        let acp_transport =
            metadata_bool(user_message_metadata.as_ref(), "acp_transport") == Some(true);
        if acp_transport {
            context_vars.insert("acp_transport".to_string(), "true".to_string());
        }
        if prompt_suggestion_source_eligible(
            submission_policy.trigger_source,
            session.kind,
            acp_transport,
        ) {
            context_vars.insert(
                PROMPT_SUGGESTION_ELIGIBLE_CONTEXT_KEY.to_string(),
                "true".to_string(),
            );
        }
        copy_turn_control_context(&mut context_vars, user_message_metadata.as_ref());
        Self::copy_output_schema_context(&mut context_vars, user_message_metadata.as_ref());
        if let Some(delivery) =
            openbitfun_core_types::background_delivery::BackgroundDelivery::from_metadata(
                user_message_metadata.as_ref(),
                &turn_id,
            )
        {
            if let Ok(serialized) = serde_json::to_string(&delivery) {
                context_vars.insert(
                    crate::agentic::execution::background_delivery::BACKGROUND_DELIVERY_CONTEXT_KEY
                        .to_owned(),
                    serialized,
                );
            }
        }
        if needs_computer_links_for_source(submission_policy.trigger_source) {
            context_vars.insert(
                TOOL_CONTEXT_REMOTE_FILE_DELIVERY_KEY.to_string(),
                "true".to_string(),
            );
        }
        let session_workspace_path = session_workspace
            .as_ref()
            .map(|workspace| workspace.root_path_string());
        // Pre-resolve the on-disk session storage path (mirror dir for remote workspaces)
        // so the safety-net writer never has to re-resolve without remote_connection_id /
        // remote_ssh_host (which would silently fall back to a slugified raw remote path).
        let session_storage_path = session_workspace
            .as_ref()
            .map(|workspace| workspace.session_storage_dir().to_path_buf());

        let persisted_subagent_context = self
            .load_persisted_subagent_continuation_context(&session)
            .await;

        let execution_context = ExecutionContext {
            session_id: session_id.clone(),
            dialog_turn_id: turn_id.clone(),
            turn_index,
            agent_type: effective_agent_type.clone(),
            workspace: session_workspace,
            context: context_vars,
            subagent_parent_info: persisted_subagent_context.subagent_parent_info,
            permission_delegation: persisted_subagent_context.permission_delegation,
            permission_runtime_ceiling: None,
            delegation_policy,
            runtime_tool_restrictions,
            execution_budget_limits: None,
            workspace_services,
            terminal_port: self.terminal_port(),
            remote_exec_port: self.remote_exec_port(),
            round_injection: self.round_injection_source.get().cloned(),
            emit_lifecycle_events: true,
            recover_partial_on_cancel: false,
        };

        // Auto-generate session title on first message
        if turn_index == 0 && !suppress_session_title_generation {
            let sm = self.session_manager.clone();
            let eq = self.event_queue.clone();
            let sid = session_id.clone();
            let image_only = has_images && original_user_input.trim().is_empty();
            let msg = if image_only {
                "[Image]".to_owned()
            } else {
                original_user_input
            };
            let expected_title = self
                .session_manager
                .get_session(&session_id)
                .map(|session| session.session_name)
                .unwrap_or_default();
            tokio::spawn(async move {
                let allow_ai = !image_only && is_ai_session_title_generation_enabled().await;
                let resolved = sm
                    .resolve_session_title(&sid, &msg, Some(24), allow_ai)
                    .await;

                match sm
                    .update_session_title_if_current(&sid, &expected_title, &resolved.title)
                    .await
                {
                    Ok(true) => {
                        let _ = eq
                            .enqueue(
                                AgenticEvent::SessionTitleGenerated {
                                    session_id: sid,
                                    title: resolved.title,
                                    method: resolved.method.as_str().to_string(),
                                },
                                Some(EventPriority::Normal),
                            )
                            .await;
                    }
                    Ok(false) => {
                        debug!("Skipped auto session title update because title changed");
                    }
                    Err(error) => {
                        debug!("Auto session title generation failed to apply: {error}");
                    }
                }
            });
        }

        // Start async execution task
        let session_manager = self.session_manager.clone();
        let execution_engine = self.execution_engine.clone();
        let event_queue = self.event_queue.clone();
        let session_id_clone = session_id.clone();
        let turn_id_clone = turn_id.clone();
        let user_input_for_workspace = effective_user_input.clone();
        let session_storage_path_for_finalize = session_storage_path.clone();
        let effective_agent_type_clone = effective_agent_type.clone();
        let runtime_agent_type_clone = runtime_agent_type;
        let user_message_metadata_clone = user_message_metadata;
        let scheduler_notify_tx = self.scheduler_notify_tx.get().cloned();
        let interrupted_turn_intents = Arc::clone(&self.interrupted_turn_intents);
        let interrupted_turn_key = turn_stop_key(&session_id, &turn_id);

        tokio::spawn(async move {
            // Keep the exact approved external prompt/tool/permission/model
            // generation alive for the whole turn. Source updates affect only
            // the next turn.
            let _external_agent_generation_lease = external_agent_generation_lease;
            // Keep exact turn settlement pending until every tail write in
            // this spawned task has completed.
            let _turn_settlement_registration = turn_settlement_registration;
            // RAII guard: on drop (ANY exit path, including panic), decrements
            // the in-flight counter and resets Processing → Idle only if this
            // task still owns the current turn.
            //
            // This is the single source of truth for "is this spawn active?".
            // Because `Drop` is synchronous we use an in-memory-only state
            // update here; the async persistence of the state change is done
            // explicitly in the spawn body below.
            struct SessionExecutionGuard {
                session_manager: Arc<SessionManager>,
                session_id: String,
                turn_id: String,
                active_counter: Arc<AtomicUsize>,
            }
            impl SessionExecutionGuard {
                fn new(
                    session_manager: Arc<SessionManager>,
                    session_id: String,
                    turn_id: String,
                    active_counter: Arc<AtomicUsize>,
                ) -> Self {
                    Self {
                        session_manager,
                        session_id,
                        turn_id,
                        active_counter,
                    }
                }
            }
            impl Drop for SessionExecutionGuard {
                fn drop(&mut self) {
                    self.active_counter.fetch_sub(1, Ordering::SeqCst);
                    // If the session is still in Processing (abnormal exit),
                    // synchronously reset to Idle so the user is never stuck.
                    self.session_manager
                        .reset_session_state_if_processing(&self.session_id, &self.turn_id);
                    // Clear after the state transition. This ordering prevents
                    // an overlapping API update from validating Processing
                    // immediately after cleanup and publishing a stale entry.
                    self.session_manager
                        .clear_active_turn_permission_mode(&self.session_id, &self.turn_id);
                }
            }

            let _guard = SessionExecutionGuard::new(
                session_manager.clone(),
                session_id_clone.clone(),
                turn_id_clone.clone(),
                active_counter,
            );

            // Note: Don't check cancellation here as cancel token hasn't been created yet
            // Cancel token is created in execute_dialog_turn -> execute_round
            // execute_dialog_turn has proper cancellation checks internally

            match session_manager
                .update_session_state_for_turn_if_processing(
                    &session_id_clone,
                    &turn_id_clone,
                    SessionState::Processing {
                        current_turn_id: turn_id_clone.clone(),
                        phase: ProcessingPhase::Thinking,
                    },
                )
                .await
            {
                Ok(true) => {}
                Ok(false) => {
                    debug!(
                        "Skipped refreshing Processing state for stale or cancelled turn: session_id={}, turn_id={}",
                        session_id_clone, turn_id_clone
                    );
                }
                Err(e) => {
                    error!(
                        "Failed to set session state to Processing: session_id={}, turn_id={}, error={}",
                        session_id_clone, turn_id_clone, e
                    );
                }
            }

            #[cfg(feature = "flint-checkpoint")]
            if let Some(capture) = &checkpoint {
                capture
                    .capture(crate::flint_checkpoint::TurnCheckpointBoundary::BeforeTurn)
                    .await;
            }
            let execution_result = execution_engine
                .execute_dialog_turn(runtime_agent_type_clone, messages, execution_context)
                .await;
            // Capture before terminal persistence sets Idle and releases the
            // scheduler to start the next turn in this workspace.
            #[cfg(feature = "flint-checkpoint")]
            if let Some(capture) = checkpoint {
                capture
                    .capture(crate::flint_checkpoint::TurnCheckpointBoundary::AfterTurn)
                    .await;
            }
            let workspace_turn_status = match execution_result {
                Ok(execution_result) => Some(
                    Self::persist_completed_dialog_turn(
                        event_queue.as_ref(),
                        session_manager.as_ref(),
                        scheduler_notify_tx.as_ref(),
                        &session_id_clone,
                        &turn_id_clone,
                        &execution_result,
                        None,
                    )
                    .await
                    .0,
                ),
                Err(e) => {
                    let generation_messages = execution_engine
                        .take_generation_messages(&session_id_clone, &turn_id_clone);
                    if matches!(&e, OpenBitFunError::Cancelled(_)) {
                        if interrupted_turn_intent_is_pending(
                            interrupted_turn_intents.as_ref(),
                            &interrupted_turn_key,
                        ) {
                            Some(
                                Self::persist_interrupted_dialog_turn(
                                    event_queue.as_ref(),
                                    session_manager.as_ref(),
                                    scheduler_notify_tx.as_ref(),
                                    &session_id_clone,
                                    &turn_id_clone,
                                    &generation_messages,
                                    Some(interrupted_turn_intents.as_ref()),
                                )
                                .await,
                            )
                        } else {
                            Some(
                                Self::persist_cancelled_dialog_turn_with_messages(
                                    event_queue.as_ref(),
                                    session_manager.as_ref(),
                                    scheduler_notify_tx.as_ref(),
                                    &session_id_clone,
                                    &turn_id_clone,
                                    true,
                                    &generation_messages,
                                )
                                .await,
                            )
                        }
                    } else {
                        Some(
                            Self::persist_failed_dialog_turn(
                                event_queue.as_ref(),
                                session_manager.as_ref(),
                                scheduler_notify_tx.as_ref(),
                                &session_id_clone,
                                &turn_id_clone,
                                &e,
                                true,
                            )
                            .await,
                        )
                    }
                }
            };

            Self::finalize_persisted_turn_in_workspace_if_needed(
                session_manager.as_ref(),
                &session_id_clone,
                &turn_id_clone,
                turn_index,
                &effective_agent_type_clone,
                &user_input_for_workspace,
                session_workspace_path.as_deref(),
                session_storage_path_for_finalize.as_deref(),
                workspace_turn_status,
                user_message_metadata_clone,
            )
            .await;
        });
        active_registration.disarm();

        Ok(())
    }
}
