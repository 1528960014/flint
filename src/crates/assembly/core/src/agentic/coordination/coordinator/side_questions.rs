//! Side-question session setup and turn submission.

use super::super::scheduler::DialogSubmissionPolicy;
use super::ConversationCoordinator;
use crate::agentic::core::{Session, SessionKind};
use crate::agentic::image_analysis::ImageContextData;
use crate::agentic::side_question::build_btw_user_input;
use crate::service::config::get_global_config_service;
use crate::service::session::{SessionMemoryMode, SessionRelationship, SessionRelationshipKind};
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use log::debug;
use openbitfun_config_contracts::model_pool::AgentModelSelection;
use openbitfun_core_types::model_pool::ModelSelection;

#[cfg(test)]
tokio::task_local! {
    pub(super) static TEST_BTW_AI_CONFIG: crate::service::config::types::AIConfig;
}

impl ConversationCoordinator {
    pub(super) async fn ensure_btw_session(
        &self,
        parent_session_id: &str,
        child_session_id: &str,
        child_session_name: Option<&str>,
        request_id: &str,
        parent_dialog_turn_id: Option<&str>,
        parent_turn_index: Option<usize>,
    ) -> OpenBitFunResult<Session> {
        if let Some(session) = self.session_manager.get_session(child_session_id) {
            self.session_manager
                .merge_session_relationship(
                    child_session_id,
                    SessionRelationship {
                        kind: Some(SessionRelationshipKind::Btw),
                        parent_session_id: Some(parent_session_id.to_string()),
                        parent_request_id: Some(request_id.to_string()),
                        parent_dialog_turn_id: parent_dialog_turn_id.map(str::to_string),
                        parent_turn_index,
                        ..Default::default()
                    },
                )
                .await?;
            return Ok(session);
        }

        let snapshot = self
            .capture_fork_agent_context_snapshot(parent_session_id)
            .await?;
        let session_name = child_session_name
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .unwrap_or("Side thread")
            .to_string();
        let mut child_session = self
            .session_manager
            .create_session_with_id_and_details(
                Some(child_session_id.to_string()),
                session_name,
                snapshot.parent_agent_type.clone(),
                snapshot.build_child_session_config(None),
                Some(format!("session-{}", snapshot.parent_session_id)),
                SessionKind::EphemeralChild,
            )
            .await?;
        self.session_manager
            .merge_session_relationship(
                child_session_id,
                SessionRelationship {
                    kind: Some(SessionRelationshipKind::Btw),
                    parent_session_id: Some(parent_session_id.to_string()),
                    parent_request_id: Some(request_id.to_string()),
                    parent_dialog_turn_id: parent_dialog_turn_id.map(str::to_string),
                    parent_turn_index,
                    ..Default::default()
                },
            )
            .await?;
        self.session_manager
            .set_persisted_session_memory_mode(
                child_session_id,
                new_btw_session_memory_mode_from_global_config().await,
            )
            .await?;
        self.session_manager
            .inherit_session_agent_type_state(
                &child_session.session_id,
                snapshot.last_user_dialog_agent_type.clone(),
                snapshot.last_submitted_agent_type.clone(),
            )
            .await?;
        child_session.last_user_dialog_agent_type = snapshot.last_user_dialog_agent_type.clone();
        child_session.last_submitted_agent_type = snapshot.last_submitted_agent_type.clone();

        let copied = self
            .session_manager
            .clone_prompt_cache(parent_session_id, &child_session.session_id)
            .await;
        debug!(
            "Forked prompt cache into /btw child session: parent_session_id={}, child_session_id={}, copied={}",
            parent_session_id, child_session.session_id, copied
        );
        self.session_manager
            .seed_forked_skill_agent_listing_baselines(parent_session_id, &child_session.session_id)
            .await;
        self.session_manager
            .seed_forked_edit_constraints(parent_session_id, &child_session.session_id)
            .await;

        self.session_manager
            .replace_context_messages(&child_session.session_id, snapshot.messages)
            .await;

        Ok(child_session)
    }

    pub(super) async fn resolve_btw_initial_model_target(
        &self,
        child_session_id: &str,
        model_id: Option<&str>,
        legacy_selection: Option<&openbitfun_runtime_ports::AgentSessionModelSelection>,
        explicit_target: Option<openbitfun_runtime_ports::AgentSessionModelTargetSelection>,
    ) -> OpenBitFunResult<Option<openbitfun_runtime_ports::AgentSessionModelTargetSelection>> {
        if explicit_target.is_some()
            || legacy_selection.is_some()
            || model_id.is_some_and(|id| !id.trim().is_empty())
            || self
                .session_manager
                .get_session(child_session_id)
                .is_some_and(|session| !session.dialog_turn_ids.is_empty())
        {
            return Ok(explicit_target);
        }
        #[cfg(test)]
        if let Ok(ai) = TEST_BTW_AI_CONFIG.try_with(Clone::clone) {
            return Self::btw_default_model_target(&ai);
        }
        let service = get_global_config_service().await?;
        let ai = service.get_config(Some("ai")).await?;
        Self::btw_default_model_target(&ai)
    }

    pub(super) fn btw_default_model_target(
        ai: &crate::service::config::types::AIConfig,
    ) -> OpenBitFunResult<Option<openbitfun_runtime_ports::AgentSessionModelTargetSelection>> {
        let selection = openbitfun_config_contracts::btw::validate_model_selection(ai)
            .map_err(OpenBitFunError::validation)?;
        let selection = match selection {
            AgentModelSelection::Inherit => return Ok(None),
            AgentModelSelection::Model { model_ref } => ModelSelection::Model { model_ref },
            AgentModelSelection::Pool { pool_id } => ModelSelection::Pool { pool_id },
        };
        Ok(Some(
            openbitfun_runtime_ports::AgentSessionModelTargetSelection {
                selection,
                reasoning_preset: None,
            },
        ))
    }

    pub async fn start_btw_turn(
        &self,
        request_id: &str,
        parent_session_id: &str,
        child_session_id: &str,
        child_session_name: Option<&str>,
        question: &str,
        submission_policy: DialogSubmissionPolicy,
        model_id: Option<&str>,
        image_contexts: Option<Vec<ImageContextData>>,
        parent_dialog_turn_id: Option<&str>,
        parent_turn_index: Option<usize>,
        user_message_metadata: Option<serde_json::Value>,
        initial_model_selection: Option<openbitfun_runtime_ports::AgentSessionModelSelection>,
        initial_model_target: Option<openbitfun_runtime_ports::AgentSessionModelTargetSelection>,
    ) -> OpenBitFunResult<String> {
        if request_id.trim().is_empty() {
            return Err(OpenBitFunError::Validation(
                "request_id is required".to_string(),
            ));
        }
        if parent_session_id.trim().is_empty() {
            return Err(OpenBitFunError::Validation(
                "parent_session_id is required".to_string(),
            ));
        }
        if child_session_id.trim().is_empty() {
            return Err(OpenBitFunError::Validation(
                "child_session_id is required".to_string(),
            ));
        }
        if question.trim().is_empty() {
            return Err(OpenBitFunError::Validation(
                "question is required".to_string(),
            ));
        }

        // Resolve the host's future-session default only for an unsubmitted
        // child. Explicit controller choices and existing children keep ownership.
        let initial_model_target = self
            .resolve_btw_initial_model_target(
                child_session_id,
                model_id,
                initial_model_selection.as_ref(),
                initial_model_target,
            )
            .await?;

        let child_session = self
            .ensure_btw_session(
                parent_session_id,
                child_session_id,
                child_session_name,
                request_id,
                parent_dialog_turn_id,
                parent_turn_index,
            )
            .await?;

        if let Some(target) = initial_model_target {
            self.ensure_session_runtime_ownership(child_session_id, None)?;
            self.session_manager
                .update_session_model_target_with_reasoning(
                    child_session_id,
                    &target.selection,
                    target.reasoning_preset.as_deref(),
                )
                .await?;
        } else if let Some(selection) = initial_model_selection {
            self.update_session_model_selection(
                child_session_id,
                &selection.model_id,
                selection.reasoning_preset.as_deref(),
            )
            .await?;
        } else if let Some(model_id) = model_id
            .map(str::trim)
            .filter(|model_id| !model_id.is_empty())
        {
            self.session_manager
                .update_session_model_id(child_session_id, model_id)
                .await?;
        }

        let turn_id = btw_turn_id(request_id);
        let mut user_message_metadata = user_message_metadata
            .filter(serde_json::Value::is_object)
            .unwrap_or_else(|| serde_json::json!({}));
        user_message_metadata["kind"] = serde_json::json!("btw");
        user_message_metadata["parentSessionId"] = serde_json::json!(parent_session_id);
        if let Some(images) = image_contexts.as_ref().filter(|images| !images.is_empty()) {
            user_message_metadata["images"] = serde_json::Value::Array(
                images
                    .iter()
                    .map(|image| {
                        let name = image
                            .metadata
                            .as_ref()
                            .and_then(|metadata| metadata.get("name"))
                            .and_then(|value| value.as_str())
                            .filter(|name| !name.trim().is_empty())
                            .unwrap_or("image");
                        serde_json::json!({
                            "id": image.id,
                            "name": name,
                            "data_url": image.data_url,
                            "image_path": image.image_path,
                            "mime_type": image.mime_type,
                        })
                    })
                    .collect(),
            );
        }

        let (user_input, prepended_messages) = build_btw_user_input(question);

        self.start_dialog_turn_internal(
            child_session_id.to_string(),
            user_input,
            Some(question.trim().to_string()),
            image_contexts,
            Some(turn_id.clone()),
            child_session.agent_type.clone(),
            child_session.config.workspace_path.clone(),
            child_session.config.remote_connection_id.clone(),
            child_session.config.remote_ssh_host.clone(),
            submission_policy,
            Some(user_message_metadata),
            prepended_messages,
            true,
        )
        .await?;

        Ok(turn_id)
    }
}

pub(super) fn btw_session_memory_mode(
    generate_memories: bool,
    generate_for_btw_sessions: bool,
) -> SessionMemoryMode {
    if generate_memories && generate_for_btw_sessions {
        SessionMemoryMode::Enabled
    } else {
        SessionMemoryMode::Disabled
    }
}

async fn new_btw_session_memory_mode_from_global_config() -> SessionMemoryMode {
    match crate::service::config::get_global_config_service().await {
        Ok(service) => {
            let config: crate::service::config::types::GlobalConfig =
                service.get_config(None).await.unwrap_or_default();
            btw_session_memory_mode(
                config.memories.generate_memories,
                config.memories.generate_for_btw_sessions,
            )
        }
        Err(_) => SessionMemoryMode::Disabled,
    }
}

/// The dialog turn id `start_btw_turn` assigns to a side question. Hosts that
/// track turn ownership register this id before submitting the turn.
pub fn btw_turn_id(request_id: &str) -> String {
    format!("btw-turn-{}", request_id.trim())
}
