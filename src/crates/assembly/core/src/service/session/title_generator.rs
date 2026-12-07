//! Standalone session title generation (AI + deterministic fallback).
//!
//! Zero `agent-runtime` dependency: uses only `AIClientFactory`, `ConfigService`,
//! and plain-text sanitization so Desktop / `flint-kernel` / ACP sessions share
//! one unified title generator without touching legacy `ConversationCoordinator`.

use crate::infrastructure::ai::{get_global_ai_client_factory, AIClient};
use crate::service::config::app_language::{
    get_app_language_code, short_model_user_language_instruction,
};
use crate::service::config::get_global_config_service;
use crate::service::config::types::{AIConfig, TaskModelSelection};
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use crate::util::plain_output::sanitize_plain_model_output;
use crate::util::types::Message;
use log::warn;
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionTitleMethod {
    Ai,
    Fallback,
}

impl SessionTitleMethod {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ai => "ai",
            Self::Fallback => "fallback",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedSessionTitle {
    pub title: String,
    pub method: SessionTitleMethod,
}

pub async fn is_ai_session_title_generation_enabled() -> bool {
    match get_global_config_service().await {
        Ok(service) => service
            .get_config::<bool>(Some("app.ai_experience.enable_session_title_generation"))
            .await
            .unwrap_or(true),
        Err(_) => true,
    }
}

fn normalize_whitespace(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    text.chars().take(max_chars).collect()
}

pub fn fallback_session_title(user_message: &str, max_length: usize) -> String {
    let max_length = max_length.max(1);
    let normalized = normalize_whitespace(user_message);

    if normalized.is_empty() {
        return truncate_chars("New Session", max_length);
    }

    let truncated_chars: Vec<char> = normalized.chars().take(max_length).collect();
    if normalized.chars().count() <= max_length {
        return truncated_chars.iter().collect();
    }

    let sentence_break_chars = ['。', '！', '？', '；', '.', '!', '?'];
    let break_chars = ['。', '！', '？', '；', '.', '!', '?', '，', ',', ' '];
    let min_break_index = max_length / 2;
    let mut best_break_index: Option<usize> = None;

    for (idx, ch) in truncated_chars.iter().enumerate() {
        if break_chars.contains(ch) && idx > min_break_index {
            best_break_index = Some(idx);
        }
    }

    if let Some(idx) = best_break_index {
        let candidate: String = truncated_chars[..=idx].iter().collect();
        if candidate
            .chars()
            .last()
            .map(|ch| sentence_break_chars.contains(&ch))
            .unwrap_or(false)
        {
            return candidate;
        }

        return format!("{}...", candidate.trim_end());
    }

    let truncated: String = truncated_chars.iter().collect();
    format!("{truncated}...")
}

pub fn sanitize_generated_session_title(raw: &str, max_length: usize) -> Option<String> {
    let mut title = sanitize_plain_model_output(raw);
    loop {
        let trimmed = title
            .trim()
            .trim_matches(|ch: char| {
                matches!(
                    ch,
                    '"' | '\'' | '`' | '“' | '”' | '‘' | '’' | '「' | '」' | '《' | '》' | '【' | '】'
                )
            })
            .trim();
        if trimmed.len() == title.len() {
            break;
        }
        title = trimmed.to_string();
    }
    let title = title
        .trim_end_matches(|ch: char| {
            matches!(
                ch,
                '。' | '.' | '？' | '?' | '！' | '!' | '，' | ',' | '；' | ';' | '：' | ':' | '…'
            )
        })
        .trim()
        .to_string();
    if title.is_empty() {
        return None;
    }
    if title.chars().count() > max_length {
        Some(title.chars().take(max_length).collect::<String>())
    } else {
        Some(title)
    }
}

async fn resolve_title_ai_client(
    workspace_id: Option<&str>,
    preferred_model_id: Option<&str>,
) -> OpenBitFunResult<Arc<AIClient>> {
    let ai_client_factory = get_global_ai_client_factory().await.map_err(|e| {
        OpenBitFunError::AIClient(format!("Failed to get AI client factory: {}", e))
    })?;
    let service = get_global_config_service().await.map_err(|e| {
        OpenBitFunError::AIClient(format!("Failed to get config service: {}", e))
    })?;
    let ai_config: AIConfig = service.get_project_ai_config(workspace_id).await?;

    let resolve_fallback_model_id = |cfg: &AIConfig| -> Option<String> {
        cfg.resolve_model_selection("fast")
            .or_else(|| cfg.resolve_model_selection("primary"))
            .or_else(|| {
                cfg.models
                    .iter()
                    .find(|m| m.enabled)
                    .map(|m| m.id.clone())
            })
    };

    match &ai_config.task_models.session_title {
        TaskModelSelection::Fixed { model_id } => {
            ai_client_factory.get_client_resolved(model_id).await
        }
        TaskModelSelection::Inherit => {
            let configured_model_id = preferred_model_id
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .unwrap_or("fast");
            let resolved_model_id = ai_config
                .resolve_model_selection(configured_model_id)
                .or_else(|| resolve_fallback_model_id(&ai_config))
                .ok_or_else(|| {
                    OpenBitFunError::AIClient(
                        "No enabled AI model available for session title generation".to_string(),
                    )
                })?;
            ai_client_factory.get_client_by_id(&resolved_model_id).await
        }
    }
    .map_err(|e| OpenBitFunError::AIClient(format!("Failed to get AI client: {}", e)))
}

async fn try_generate_session_title_with_ai(
    user_message: &str,
    assistant_reply: Option<&str>,
    max_length: usize,
    workspace_id: Option<&str>,
    preferred_model_id: Option<&str>,
) -> OpenBitFunResult<Option<String>> {
    let lang_code = get_app_language_code().await;
    let language_instruction = short_model_user_language_instruction(lang_code.as_str());

    let system_prompt = format!(
        "You are a session title generator for a developer/assistant workspace sidebar. Generate a clear, scannable, topic-first title so the user can easily find this conversation later.\n\nRequirements:\n- Length: ideally 6-16 Chinese characters (or 3-7 English words), never exceeding {} characters\n- {}\n- Extract the concrete subject + action/intent (e.g. 'Spark 首页重做方案', 'Prism 主题断层排查', 'Antigravity 额度查询')\n- Ignore greetings/filler ('你好', '在吗', '请问', '帮我看看', '我发现', 'hi'), leading numbering ('1.'), raw URL schemes ('https://'), and raw local file paths unless a filename is the actual topic\n- When an assistant reply excerpt is provided, synthesize the real task discussed across user and assistant rather than echoing a vague opening\n- Output ONLY the plain title text: no quotes, no brackets, no markdown, no trailing punctuation",
        max_length, language_instruction
    );

    let truncated_message = if user_message.chars().count() > 400 {
        format!("{}...", user_message.chars().take(400).collect::<String>())
    } else {
        user_message.to_string()
    };

    let assistant_excerpt = assistant_reply
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|reply| {
            if reply.chars().count() > 400 {
                format!("{}...", reply.chars().take(400).collect::<String>())
            } else {
                reply.to_string()
            }
        });

    let user_prompt = match assistant_excerpt {
        Some(reply) => format!(
            "User message:\n{}\n\nAssistant reply excerpt:\n{}\n\nSession title:",
            truncated_message, reply
        ),
        None => format!(
            "User message:\n{}\n\nSession title:",
            truncated_message
        ),
    };

    let messages = vec![
        Message {
            role: "system".to_string(),
            content: Some(system_prompt),
            reasoning_content: None,
            thinking_signature: None,
            tool_calls: None,
            tool_call_id: None,
            name: None,
            is_error: None,
            tool_image_attachments: None,
            model_response_replay: None,
        },
        Message {
            role: "user".to_string(),
            content: Some(user_prompt),
            reasoning_content: None,
            thinking_signature: None,
            tool_calls: None,
            tool_call_id: None,
            name: None,
            is_error: None,
            tool_image_attachments: None,
            model_response_replay: None,
        },
    ];

    let ai_client = resolve_title_ai_client(workspace_id, preferred_model_id).await?;
    let response = ai_client
        .send_message(messages, None)
        .await
        .map_err(|e| OpenBitFunError::ai(format!("AI call failed: {}", e)))?;

    Ok(sanitize_generated_session_title(&response.text, max_length))
}

/// Generate a concise session title using configured AI (when enabled) with a deterministic local fallback.
pub async fn resolve_session_title_text(
    user_message: &str,
    assistant_reply: Option<&str>,
    max_length: Option<usize>,
    allow_ai: bool,
    workspace_id: Option<&str>,
    preferred_model_id: Option<&str>,
) -> ResolvedSessionTitle {
    let max_length = max_length.unwrap_or(24).max(1);

    if allow_ai {
        match try_generate_session_title_with_ai(
            user_message,
            assistant_reply,
            max_length,
            workspace_id,
            preferred_model_id,
        )
        .await
        {
            Ok(Some(title)) => {
                return ResolvedSessionTitle {
                    title,
                    method: SessionTitleMethod::Ai,
                };
            }
            Ok(None) => {
                warn!("AI session title generation returned empty output; using fallback");
            }
            Err(error) => {
                warn!("AI session title generation failed; using fallback: {error}");
            }
        }
    }

    ResolvedSessionTitle {
        title: fallback_session_title(user_message, max_length),
        method: SessionTitleMethod::Fallback,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fallback_session_title_truncates_cleanly_and_handles_blank() {
        assert_eq!(fallback_session_title("   ", 20), "New Session");
        assert_eq!(
            fallback_session_title("Implement session title generation fallback", 12),
            "Implement..."
        );
        assert_eq!(
            fallback_session_title("短标题", 20),
            "短标题"
        );
    }

    #[test]
    fn sanitize_generated_session_title_strips_think_quotes_and_punctuation() {
        assert_eq!(
            sanitize_generated_session_title("<think>hmm</think> 「Spark 首页重做方案。」", 24),
            Some("Spark 首页重做方案".to_string())
        );
        assert_eq!(
            sanitize_generated_session_title("  \"\"  ", 24),
            None
        );
    }
}
