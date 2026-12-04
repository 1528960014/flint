//! Authoritative transcript and loaded lineage inspection adapters.

use super::runtime_ports::{runtime_port_error_preserving_message, runtime_session_time_ms};
use super::ConversationCoordinator;
use crate::agentic::core::{Message, MessageContent, SessionState};
use crate::agentic::session::revert::SessionRevertPhase;
use crate::service::session::{DialogTurnData, ToolItemIdentityExt, TurnStatus};
use std::path::Path;
use std::sync::atomic::Ordering;

pub(super) fn lineage_active_turn_after_transcript(
    candidate_active_turn_id: Option<String>,
    current_active_turn_id: Option<String>,
    persisted_turn_status: Option<&TurnStatus>,
) -> Option<String> {
    (candidate_active_turn_id == current_active_turn_id)
        .then_some(current_active_turn_id)
        .flatten()
        .filter(|_| persisted_turn_status.is_none_or(|status| *status == TurnStatus::InProgress))
}

pub(super) fn lineage_session_is_settling_without_active_state(
    active_turn_id: Option<&str>,
    in_flight_execution_count: usize,
) -> bool {
    active_turn_id.is_none() && in_flight_execution_count > 0
}

pub(crate) fn validate_required_lineage_turns_settled(
    turns: &[DialogTurnData],
    required_settled_turn_ids: &[String],
) -> openbitfun_runtime_ports::PortResult<()> {
    for required_turn_id in required_settled_turn_ids {
        let settled = turns
            .iter()
            .any(|turn| turn.turn_id == *required_turn_id && turn.status != TurnStatus::InProgress);
        if !settled {
            return Err(openbitfun_runtime_ports::PortError::new(
                openbitfun_runtime_ports::PortErrorKind::OutcomeUnknown,
                format!(
                    "Required terminal Turn is not yet durable in the authoritative transcript: turn_id={required_turn_id}"
                ),
            ));
        }
    }
    Ok(())
}

fn runtime_transcript_message_from_message(
    message: Message,
) -> openbitfun_runtime_ports::TranscriptMessage {
    let role = match message.role {
        crate::agentic::core::MessageRole::User => "user",
        crate::agentic::core::MessageRole::Assistant => "assistant",
        crate::agentic::core::MessageRole::Tool => "tool",
        crate::agentic::core::MessageRole::System => "system",
    }
    .to_string();

    let content = match message.content {
        MessageContent::Text(text) => openbitfun_runtime_ports::TranscriptContent::Text(text),
        MessageContent::Multimodal { text, images } => {
            openbitfun_runtime_ports::TranscriptContent::Multimodal {
                text,
                image_count: images.len(),
            }
        }
        MessageContent::ToolResult {
            tool_id,
            tool_name,
            effective_tool_name,
            result,
            is_error,
            ..
        } => openbitfun_runtime_ports::TranscriptContent::ToolResult {
            tool_id,
            tool_name,
            effective_tool_name,
            result,
            is_error,
        },
        MessageContent::Mixed {
            reasoning_content,
            text,
            tool_calls,
        } => openbitfun_runtime_ports::TranscriptContent::Mixed {
            reasoning_content,
            text,
            tool_calls: tool_calls
                .into_iter()
                .map(|tool_call| openbitfun_runtime_ports::TranscriptToolCall {
                    tool_id: tool_call.tool_id,
                    tool_name: tool_call.tool_name,
                    arguments: tool_call.arguments,
                })
                .collect(),
        },
    };

    openbitfun_runtime_ports::TranscriptMessage {
        id: Some(message.id),
        role,
        turn_id: message.metadata.turn_id,
        timestamp_ms: Some(runtime_session_time_ms(message.timestamp)),
        content,
    }
}

pub(crate) fn runtime_transcript_messages_from_turns(
    turns: &[DialogTurnData],
    requested_turn_id: Option<&str>,
) -> Vec<openbitfun_runtime_ports::TranscriptMessage> {
    let mut messages = Vec::new();
    for turn in turns.iter().filter(|turn| {
        turn.kind.is_transcript_visible()
            && requested_turn_id.is_none_or(|turn_id| turn.turn_id == turn_id)
    }) {
        let image_count = turn
            .user_message
            .metadata
            .as_ref()
            .and_then(|metadata| metadata.get("images"))
            .and_then(serde_json::Value::as_array)
            .map_or(0, Vec::len);
        messages.push(openbitfun_runtime_ports::TranscriptMessage {
            id: Some(turn.user_message.id.clone()),
            role: "user".to_string(),
            turn_id: Some(turn.turn_id.clone()),
            timestamp_ms: Some(turn.user_message.timestamp),
            content: if image_count == 0 {
                openbitfun_runtime_ports::TranscriptContent::Text(turn.user_message.content.clone())
            } else {
                openbitfun_runtime_ports::TranscriptContent::Multimodal {
                    text: turn.user_message.content.clone(),
                    image_count,
                }
            },
        });

        for (round_index, round) in turn.model_rounds.iter().enumerate() {
            let mut text = round
                .text_items
                .iter()
                .map(|item| item.content.clone())
                .filter(|text| !text.trim().is_empty())
                .collect::<Vec<_>>()
                .join("\n\n");
            if turn.status == crate::service::session::TurnStatus::Error
                && round_index + 1 == turn.model_rounds.len()
            {
                if let Some(error) = turn.error.as_deref() {
                    if !text.is_empty() {
                        text.push_str("\n\n");
                    }
                    text.push_str(&format!("[Error: {error}]"));
                }
            }
            let reasoning_content = round
                .thinking_items
                .iter()
                .map(|item| item.content.clone())
                .filter(|text| !text.trim().is_empty())
                .collect::<Vec<_>>()
                .join("\n\n");
            let tool_calls = round
                .tool_items
                .iter()
                .map(|item| openbitfun_runtime_ports::TranscriptToolCall {
                    tool_id: item.tool_call.id.clone(),
                    tool_name: item.effective_name().to_string(),
                    arguments: item.effective_input().clone(),
                })
                .collect::<Vec<_>>();
            if !text.is_empty() || !reasoning_content.is_empty() || !tool_calls.is_empty() {
                messages.push(openbitfun_runtime_ports::TranscriptMessage {
                    id: Some(round.id.clone()),
                    role: "assistant".to_string(),
                    turn_id: Some(turn.turn_id.clone()),
                    timestamp_ms: Some(round.timestamp),
                    content: openbitfun_runtime_ports::TranscriptContent::Mixed {
                        reasoning_content: (!reasoning_content.is_empty())
                            .then_some(reasoning_content),
                        text,
                        tool_calls,
                    },
                });
            }

            for item in &round.tool_items {
                let Some(tool_result) = item.tool_result.as_ref() else {
                    continue;
                };
                let effective_name = item.effective_name();
                let result = if tool_result.success || !tool_result.result.is_null() {
                    tool_result.result.clone()
                } else {
                    serde_json::json!({
                        "error": tool_result.error.as_deref().unwrap_or("Tool execution failed")
                    })
                };
                messages.push(openbitfun_runtime_ports::TranscriptMessage {
                    id: Some(format!("{}-result", item.id)),
                    role: "tool".to_string(),
                    turn_id: Some(turn.turn_id.clone()),
                    timestamp_ms: item.end_time.or(Some(item.start_time)),
                    content: openbitfun_runtime_ports::TranscriptContent::ToolResult {
                        tool_id: item.tool_call.id.clone(),
                        tool_name: item.tool_name.clone(),
                        effective_tool_name: (effective_name != item.tool_name)
                            .then(|| effective_name.to_string()),
                        result,
                        is_error: !tool_result.success,
                    },
                });
            }
        }
    }
    messages
}

impl ConversationCoordinator {
    async fn read_session_transcript_with_turn_status_locked(
        &self,
        request: openbitfun_runtime_ports::SessionTranscriptRequest,
        status_turn_id: Option<&str>,
        required_settled_turn_ids: &[String],
    ) -> openbitfun_runtime_ports::PortResult<(
        openbitfun_runtime_ports::SessionTranscript,
        Option<TurnStatus>,
    )> {
        let (messages, turn_status) = match self
            .session_manager
            .load_persisted_transcript_turns_locked(&request.session_id)
            .await
            .map_err(runtime_port_error_preserving_message)?
        {
            Some(turns) => {
                validate_required_lineage_turns_settled(&turns, required_settled_turn_ids)?;
                (
                    runtime_transcript_messages_from_turns(&turns, request.turn_id.as_deref()),
                    status_turn_id.and_then(|turn_id| {
                        turns
                            .iter()
                            .find(|turn| turn.turn_id == turn_id)
                            .map(|turn| turn.status.clone())
                    }),
                )
            }
            None => {
                if !required_settled_turn_ids.is_empty() {
                    return Err(openbitfun_runtime_ports::PortError::new(
                        openbitfun_runtime_ports::PortErrorKind::OutcomeUnknown,
                        "Required terminal Turns are not yet durable in the authoritative transcript",
                    ));
                }
                (
                    self.session_manager
                        .get_context_messages(&request.session_id)
                        .await
                        .map_err(runtime_port_error_preserving_message)?
                        .into_iter()
                        .filter(|message| match request.turn_id.as_ref() {
                            Some(turn_id) => message.metadata.turn_id.as_ref() == Some(turn_id),
                            None => true,
                        })
                        .map(runtime_transcript_message_from_message)
                        .collect(),
                    None,
                )
            }
        };

        Ok((
            openbitfun_runtime_ports::SessionTranscript {
                session_id: request.session_id,
                messages,
            },
            turn_status,
        ))
    }

    pub(crate) async fn read_session_transcript_locked(
        &self,
        request: openbitfun_runtime_ports::SessionTranscriptRequest,
    ) -> openbitfun_runtime_ports::PortResult<openbitfun_runtime_ports::SessionTranscript> {
        self.read_session_transcript_with_turn_status_locked(request, None, &[])
            .await
            .map(|(transcript, _)| transcript)
    }

    pub(crate) async fn inspect_loaded_lineage_session_in_storage(
        &self,
        storage_path: &Path,
        request: openbitfun_runtime_ports::SessionTranscriptRequest,
        required_settled_turn_ids: &[String],
    ) -> openbitfun_runtime_ports::PortResult<
        Option<openbitfun_runtime_ports::AgentSessionLineageInspection>,
    > {
        let _mutation_guard = self
            .session_manager
            .acquire_session_mutation(&request.session_id)
            .await
            .map_err(runtime_port_error_preserving_message)?;
        if !self
            .session_manager
            .is_session_loaded_from_storage_path(storage_path, &request.session_id)
            .map_err(runtime_port_error_preserving_message)?
        {
            return Ok(None);
        }
        if let Some(state) = self
            .session_manager
            .persistence_manager()
            .load_session_revert_state(storage_path, &request.session_id)
            .await
            .map_err(runtime_port_error_preserving_message)?
        {
            if state.phase != SessionRevertPhase::Staged {
                self.reconcile_session_revert_locked(storage_path, &request.session_id)
                    .await
                    .map_err(runtime_port_error_preserving_message)?;
            }
        }

        let candidate_active_turn_id = self
            .session_manager
            .get_session(&request.session_id)
            .and_then(|session| match session.state {
                SessionState::Processing {
                    current_turn_id, ..
                } => Some(current_turn_id),
                _ => None,
            });
        let in_flight_execution_count = self
            .active_turns_per_session
            .get(&request.session_id)
            .map(|counter| counter.load(Ordering::SeqCst))
            .unwrap_or(0);
        if candidate_active_turn_id.as_deref().is_some_and(|turn_id| {
            required_settled_turn_ids
                .iter()
                .any(|observed| observed == turn_id)
        }) {
            return Err(openbitfun_runtime_ports::PortError::new(
                openbitfun_runtime_ports::PortErrorKind::OutcomeUnknown,
                "Session still reports an observed terminal turn as active; retry the inspection",
            ));
        }
        if lineage_session_is_settling_without_active_state(
            candidate_active_turn_id.as_deref(),
            in_flight_execution_count,
        ) {
            return Err(openbitfun_runtime_ports::PortError::new(
                openbitfun_runtime_ports::PortErrorKind::OutcomeUnknown,
                "Session turn is still settling after its active state changed; retry the inspection",
            ));
        }
        let (transcript, persisted_turn_status) = self
            .read_session_transcript_with_turn_status_locked(
                request.clone(),
                candidate_active_turn_id.as_deref(),
                required_settled_turn_ids,
            )
            .await?;
        let current_active_turn_id = self
            .session_manager
            .get_session(&request.session_id)
            .and_then(|session| match session.state {
                SessionState::Processing {
                    current_turn_id, ..
                } => Some(current_turn_id),
                _ => None,
            });
        if candidate_active_turn_id != current_active_turn_id {
            let (settled_transcript, settled_turn_status) = self
                .read_session_transcript_with_turn_status_locked(
                    request,
                    candidate_active_turn_id.as_deref(),
                    required_settled_turn_ids,
                )
                .await?;
            if settled_turn_status
                .as_ref()
                .is_none_or(|status| *status == TurnStatus::InProgress)
            {
                return Err(openbitfun_runtime_ports::PortError::new(
                    openbitfun_runtime_ports::PortErrorKind::OutcomeUnknown,
                    "Session turn settlement changed while its transcript was being inspected; retry the inspection",
                ));
            }
            return Ok(Some(
                openbitfun_runtime_ports::AgentSessionLineageInspection {
                    transcript: settled_transcript,
                    active_turn_id: None,
                },
            ));
        }
        let active_turn_id = lineage_active_turn_after_transcript(
            candidate_active_turn_id,
            current_active_turn_id,
            persisted_turn_status.as_ref(),
        );

        Ok(Some(
            openbitfun_runtime_ports::AgentSessionLineageInspection {
                transcript,
                active_turn_id,
            },
        ))
    }
}

#[async_trait::async_trait]
impl openbitfun_runtime_ports::SessionTranscriptReader for ConversationCoordinator {
    async fn read_session_transcript(
        &self,
        request: openbitfun_runtime_ports::SessionTranscriptRequest,
    ) -> openbitfun_runtime_ports::PortResult<openbitfun_runtime_ports::SessionTranscript> {
        let _mutation = self
            .session_manager
            .acquire_session_mutation(&request.session_id)
            .await
            .map_err(runtime_port_error_preserving_message)?;
        if let Some(storage_path) = self
            .session_manager
            .effective_session_storage_path(&request.session_id)
            .await
        {
            self.session_manager
                .validate_session_storage_path_binding(&request.session_id, &storage_path)
                .map_err(runtime_port_error_preserving_message)?;
            if let Some(state) = self
                .session_manager
                .persistence_manager()
                .load_session_revert_state(&storage_path, &request.session_id)
                .await
                .map_err(runtime_port_error_preserving_message)?
            {
                if state.phase != SessionRevertPhase::Staged {
                    if self
                        .session_manager
                        .get_session(&request.session_id)
                        .is_none()
                    {
                        return Err(openbitfun_runtime_ports::PortError::new(
                            openbitfun_runtime_ports::PortErrorKind::OutcomeUnknown,
                            "Session transcript is unavailable until the unfinished undo transition is restored",
                        ));
                    }
                    self.reconcile_session_revert_locked(&storage_path, &request.session_id)
                        .await
                        .map_err(runtime_port_error_preserving_message)?;
                }
            }
        }
        self.read_session_transcript_locked(request).await
    }
}
