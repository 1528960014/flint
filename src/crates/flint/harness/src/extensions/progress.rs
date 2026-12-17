//! Opt-in progress update addendum & silence reminder extension.
//!
//! When `config.progress_updates` is enabled:
//! 1. `on_mount` appends the interactive progress communication guideline to the system prompt.
//! 2. `before_turn` resets the per-session [`ProgressReminder`] silence tracker so each new user
//!    turn starts clean.
//! 3. `transform_context` observes the latest assistant response on rounds > 1; when the model
//!    runs through `SILENT_RESPONSES` consecutive silent tool rounds (or exceeds `SILENT_SECONDS`
//!    without visible prose), appends a single ephemeral `PROGRESS_REMINDER` note at the tail of
//!    `wire_items` (never mutating historical prefix items or `SessionTree` JSONL, preserving
//!    prompt-cache prefix integrity).

use std::sync::{LazyLock, Mutex};

use async_trait::async_trait;
use dashmap::DashMap;
use serde_json::Value;

use flint_kernel::providers::Provider;
use flint_kernel::{
    BeforeTurnInput, ExtensionMountCtx, KernelExtension, ProviderKind, TransformContextInput,
};

pub use super::progress_core::{
    ProgressReminder, MAX_REMINDERS, PROGRESS_PROMPT_ADDENDUM, PROGRESS_REMINDER,
    SILENT_RESPONSES, SILENT_SECONDS,
};

/// Per-session runtime state for [`ProgressReminderExtension`].
///
/// Stored in a process-scoped `DashMap` keyed by `session_id` so `ProgressReminderExtension`
/// remains a zero-sized unit struct (`Arc::new(ProgressReminderExtension)`) with 100% API
/// compatibility across all presets and callers.
struct SessionProgressState {
    turn_id: String,
    last_observed_round: u64,
    reminder: ProgressReminder,
}

impl SessionProgressState {
    fn new(turn_id: String) -> Self {
        Self {
            turn_id,
            last_observed_round: 0,
            reminder: ProgressReminder::new(),
        }
    }
}

static PROGRESS_STATES: LazyLock<DashMap<String, Mutex<SessionProgressState>>> =
    LazyLock::new(DashMap::new);

/// Appends the opt-in interactive progress communication guideline and drives the
/// [`ProgressReminder`] silence state machine across multi-round tool loops.
pub struct ProgressReminderExtension;

/// Extract visible assistant text from the most recent assistant/model turn in `wire_items`
/// (excluding reasoning/thought blocks and tool calls). Returns `None` if no assistant item
/// exists yet.
fn latest_assistant_visible_text(items: &[Value], provider: ProviderKind) -> Option<String> {
    for item in items.iter().rev() {
        match provider {
            ProviderKind::OpenAiChat => {
                if item.get("role").and_then(Value::as_str) == Some("assistant") {
                    let text = match item.get("content") {
                        Some(Value::String(s)) => s.clone(),
                        Some(Value::Array(arr)) => arr
                            .iter()
                            .filter_map(|p| {
                                let obj = p.as_object()?;
                                matches!(
                                    obj.get("type").and_then(Value::as_str),
                                    Some("text" | "output_text")
                                )
                                .then(|| obj.get("text").and_then(Value::as_str))
                                .flatten()
                            })
                            .collect::<String>(),
                        _ => String::new(),
                    };
                    return Some(text);
                }
            }
            ProviderKind::Anthropic => {
                if item.get("role").and_then(Value::as_str) == Some("assistant") {
                    let text = item
                        .get("content")
                        .and_then(Value::as_array)
                        .map(|blocks| {
                            blocks
                                .iter()
                                .filter_map(|b| {
                                    let obj = b.as_object()?;
                                    (obj.get("type").and_then(Value::as_str) == Some("text"))
                                        .then(|| obj.get("text").and_then(Value::as_str))
                                        .flatten()
                                })
                                .collect::<String>()
                        })
                        .unwrap_or_default();
                    return Some(text);
                }
            }
            ProviderKind::GeminiNative => {
                if item.get("role").and_then(Value::as_str) == Some("model") {
                    let text = item
                        .get("parts")
                        .and_then(Value::as_array)
                        .map(|parts| {
                            parts
                                .iter()
                                .filter_map(|p| {
                                    let obj = p.as_object()?;
                                    if obj.get("thought").and_then(Value::as_bool) == Some(true) {
                                        return None;
                                    }
                                    obj.get("text").and_then(Value::as_str)
                                })
                                .collect::<String>()
                        })
                        .unwrap_or_default();
                    return Some(text);
                }
            }
            ProviderKind::OpenAiResponses => {
                let kind = item.get("type").and_then(Value::as_str).unwrap_or("");
                let is_assistant_msg = item.get("role").and_then(Value::as_str) == Some("assistant")
                    && (kind.is_empty() || kind == "message");
                if is_assistant_msg || kind == "function_call" {
                    // Responses emits assistant text message items and function_call items as
                    // sibling top-level entries; scan backwards across the contiguous assistant
                    // output group (stopping at the previous user/tool output).
                    let mut collected = Vec::new();
                    for candidate in items.iter().rev() {
                        let ck = candidate.get("type").and_then(Value::as_str).unwrap_or("");
                        let cr = candidate.get("role").and_then(Value::as_str).unwrap_or("");
                        if ck == "function_call_output" {
                            if collected.is_empty() {
                                continue;
                            }
                            break;
                        }
                        if cr == "assistant" && (ck.is_empty() || ck == "message") {
                            let txt = match candidate.get("content") {
                                Some(Value::String(s)) => s.clone(),
                                Some(Value::Array(arr)) => arr
                                    .iter()
                                    .filter_map(|p| {
                                        let obj = p.as_object()?;
                                        matches!(
                                            obj.get("type").and_then(Value::as_str),
                                            Some("text" | "output_text")
                                        )
                                        .then(|| obj.get("text").and_then(Value::as_str))
                                        .flatten()
                                    })
                                    .collect::<String>(),
                                _ => String::new(),
                            };
                            collected.push(txt);
                        } else if ck == "function_call" || ck == "reasoning" {
                            if collected.is_empty() {
                                collected.push(String::new());
                            }
                        } else {
                            break;
                        }
                    }
                    collected.reverse();
                    return Some(collected.join(""));
                }
            }
        }
    }
    None
}

#[async_trait]
impl KernelExtension for ProgressReminderExtension {
    fn id(&self) -> &str {
        "flint-progress-reminder"
    }

    async fn on_mount(&self, ctx: &ExtensionMountCtx<'_>) -> Result<(), String> {
        if ctx.config.progress_updates {
            ctx.append_system_prompt(PROGRESS_PROMPT_ADDENDUM.trim());
        }
        Ok(())
    }

    async fn before_turn(&self, input: &mut BeforeTurnInput) {
        PROGRESS_STATES.insert(
            input.session_id.clone(),
            Mutex::new(SessionProgressState::new(input.turn_id.clone())),
        );
    }

    async fn transform_context(&self, ctx: &mut TransformContextInput<'_>) {
        if !ctx.config.progress_updates || ctx.round_index <= 1 {
            return;
        }
        let entry = PROGRESS_STATES
            .entry(ctx.session_id.to_string())
            .or_insert_with(|| Mutex::new(SessionProgressState::new(ctx.turn_id.to_string())));
        let note = {
            let mut state = entry
                .value()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if state.turn_id != ctx.turn_id {
                *state = SessionProgressState::new(ctx.turn_id.to_string());
            }
            // Guard against retries re-invoking transform_context for the exact same round.
            if state.last_observed_round >= ctx.round_index {
                return;
            }
            state.last_observed_round = ctx.round_index;
            let Some(reply_text) = latest_assistant_visible_text(ctx.wire_items, ctx.provider)
            else {
                return;
            };
            state.reminder.observe(&reply_text);
            state.reminder.next_note()
        };
        if let Some(reminder_note) = note {
            Provider::new(ctx.provider).append_note(
                ctx.wire_items,
                &ctx.config.model,
                reminder_note,
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flint_kernel::KernelConfig;
    use serde_json::json;

    fn silent_chat_history() -> Vec<Value> {
        vec![
            json!({"role": "user", "content": "fix all tests"}),
            json!({
                "role": "assistant",
                "content": "",
                "tool_calls": [{
                    "id": "c1",
                    "type": "function",
                    "function": {"name": "Read", "arguments": "{}"}
                }]
            }),
            json!({"role": "tool", "tool_call_id": "c1", "content": "ok"}),
        ]
    }

    #[tokio::test]
    async fn disabled_by_default_never_modifies_wire_items() {
        let ext = ProgressReminderExtension;
        let cfg = KernelConfig::default();
        assert!(!cfg.progress_updates);

        let mut wire = silent_chat_history();
        let baseline = wire.clone();
        for round in 2..=10 {
            let mut ctx = TransformContextInput {
                session_id: "sess-disabled",
                turn_id: "turn-1",
                round_index: round,
                provider: ProviderKind::OpenAiChat,
                config: &cfg,
                wire_items: &mut wire,
            };
            ext.transform_context(&mut ctx).await;
        }
        assert_eq!(wire, baseline);
    }

    #[tokio::test]
    async fn injects_reminder_after_silent_threshold_and_respects_max_and_prose_reset() {
        let ext = ProgressReminderExtension;
        let mut cfg = KernelConfig::default();
        cfg.progress_updates = true;
        let sid = format!("sess-progress-{}", uuid::Uuid::new_v4().simple());

        let mut before = BeforeTurnInput {
            session_id: sid.clone(),
            turn_id: "turn-1".into(),
            turn_index: 1,
            user_text: "investigate".into(),
            prepended_notes: Vec::new(),
            abort_reason: None,
        };
        ext.before_turn(&mut before).await;

        // Rounds 2..=(1 + SILENT_RESPONSES - 1) stay quiet.
        for round in 2..(2 + SILENT_RESPONSES as u64 - 1) {
            let mut wire = silent_chat_history();
            let before_len = wire.len();
            let mut ctx = TransformContextInput {
                session_id: &sid,
                turn_id: "turn-1",
                round_index: round,
                provider: ProviderKind::OpenAiChat,
                config: &cfg,
                wire_items: &mut wire,
            };
            ext.transform_context(&mut ctx).await;
            assert_eq!(wire.len(), before_len, "round {round} should not remind yet");
        }

        // On the SILENT_RESPONSES-th silent observation, the ephemeral reminder is appended at the tail.
        let trigger_round = 1 + SILENT_RESPONSES as u64;
        let mut wire = silent_chat_history();
        let prefix_before = wire.clone();
        let mut ctx = TransformContextInput {
            session_id: &sid,
            turn_id: "turn-1",
            round_index: trigger_round,
            provider: ProviderKind::OpenAiChat,
            config: &cfg,
            wire_items: &mut wire,
        };
        ext.transform_context(&mut ctx).await;
        assert_eq!(wire.len(), prefix_before.len() + 1);
        assert_eq!(&wire[..prefix_before.len()], &prefix_before[..], "prefix must remain untouched");
        assert_eq!(wire.last().unwrap()["content"], PROGRESS_REMINDER);

        // Retrying the exact same round_index does not double-count or re-emit.
        let mut retry_wire = silent_chat_history();
        let mut retry_ctx = TransformContextInput {
            session_id: &sid,
            turn_id: "turn-1",
            round_index: trigger_round,
            provider: ProviderKind::OpenAiChat,
            config: &cfg,
            wire_items: &mut retry_wire,
        };
        ext.transform_context(&mut retry_ctx).await;
        assert_eq!(retry_wire.len(), prefix_before.len());

        // Visible assistant prose resets the silent counter and reminder count.
        let mut spoken_wire = vec![
            json!({"role": "user", "content": "fix all tests"}),
            json!({"role": "assistant", "content": "Found the failing fixture; patching now."}),
            json!({"role": "tool", "tool_call_id": "c2", "content": "ok"}),
        ];
        let mut spoken_ctx = TransformContextInput {
            session_id: &sid,
            turn_id: "turn-1",
            round_index: trigger_round + 1,
            provider: ProviderKind::OpenAiChat,
            config: &cfg,
            wire_items: &mut spoken_wire,
        };
        ext.transform_context(&mut spoken_ctx).await;
        assert_eq!(spoken_wire.len(), 3);

        // Clean up global map entry for test hygiene.
        PROGRESS_STATES.remove(&sid);
    }

    #[test]
    fn extracts_visible_text_across_all_providers_ignoring_reasoning() {
        let anthropic = vec![
            json!({"role": "user", "content": [{"type": "text", "text": "hi"}]}),
            json!({"role": "assistant", "content": [
                {"type": "thinking", "thinking": "secret chain"},
                {"type": "tool_use", "id": "t1", "name": "Read", "input": {}}
            ]}),
            json!({"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t1", "content": "ok"}]}),
        ];
        assert_eq!(
            latest_assistant_visible_text(&anthropic, ProviderKind::Anthropic).as_deref(),
            Some("")
        );

        let gemini = vec![
            json!({"role": "user", "parts": [{"text": "hi"}]}),
            json!({"role": "model", "parts": [
                {"text": "internal thought", "thought": true},
                {"text": "Checking config now."}
            ]}),
            json!({"role": "user", "parts": [{"functionResponse": {"name": "Read", "response": {"output": "ok"}}}]}),
        ];
        assert_eq!(
            latest_assistant_visible_text(&gemini, ProviderKind::GeminiNative).as_deref(),
            Some("Checking config now.")
        );

        let responses = vec![
            json!({"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hi"}]}),
            json!({"type": "reasoning", "summary": []}),
            json!({"type": "function_call", "call_id": "c1", "name": "Read", "arguments": "{}"}),
            json!({"type": "function_call_output", "call_id": "c1", "output": "ok"}),
        ];
        assert_eq!(
            latest_assistant_visible_text(&responses, ProviderKind::OpenAiResponses).as_deref(),
            Some("")
        );
    }
}
