//! Compatibility shim re-exporting [`crate::service::model_pool`] plus
//! `Message`-typed replay projection for the legacy round executor.

pub use crate::service::model_pool::{
    get_global_model_pool_runtime, now_ms, ModelPoolRuntime, PoolAttempt, POOL_CONTEXT_KEY,
    POOL_REVISION_KEY,
};
#[cfg(test)]
pub(super) use crate::service::model_pool::{test_attempt, test_attempt_excluding};

/// Project provider-private data for the destination without mutating stable history.
/// Unknown provenance is deliberately not replayed when entering a model pool.
pub(super) fn replay_safe_messages<'a>(
    messages: &'a [crate::agentic::core::Message],
    fingerprint: &str,
    pool_selected: bool,
) -> std::borrow::Cow<'a, [crate::agentic::core::Message]> {
    use crate::agentic::core::{MessageContent, MessageRole};
    let incompatible = |message: &crate::agentic::core::Message| {
        message.role == MessageRole::Assistant
            && match message.metadata.model_pool_replay_fingerprint.as_deref() {
                Some(source) => source != fingerprint,
                None => pool_selected,
            }
    };
    if !messages.iter().any(incompatible) {
        return std::borrow::Cow::Borrowed(messages);
    }
    let mut projected = messages.to_vec();
    for message in projected.iter_mut().filter(|message| incompatible(message)) {
        message.metadata.thinking_signature = None;
        message.metadata.model_response_replay = None;
        message.metadata.reasoning_content_kind = None;
        if let MessageContent::Mixed {
            reasoning_content, ..
        } = &mut message.content
        {
            *reasoning_content = None;
        }
    }
    std::borrow::Cow::Owned(projected)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agentic::core::{Message, MessageContent, ToolCall};

    #[test]
    fn model_pool_switch_preserves_tool_history_but_not_foreign_signatures() {
        let original = Message::assistant_with_reasoning(
            Some("private reasoning".into()),
            "answer".into(),
            vec![ToolCall {
                tool_id: "call-1".into(),
                tool_name: "Read".into(),
                ..Default::default()
            }],
        )
        .with_thinking_signature(Some("private-signature".into()))
        .with_model_pool_replay_fingerprint(Some("a".into()));
        let messages = vec![original];
        let same = replay_safe_messages(&messages, "a", true);
        assert_eq!(
            same[0].metadata.thinking_signature.as_deref(),
            Some("private-signature")
        );
        let other = replay_safe_messages(&messages, "b", true);
        assert!(other[0].metadata.thinking_signature.is_none());
        assert_eq!(other[0].id, messages[0].id);
        let MessageContent::Mixed {
            reasoning_content,
            text,
            tool_calls,
        } = &other[0].content
        else {
            panic!("tool history lost")
        };
        assert!(reasoning_content.is_none());
        assert_eq!(text, "answer");
        assert_eq!(tool_calls[0].tool_id, "call-1");
        assert!(messages[0].metadata.thinking_signature.is_some());
        let mut legacy = serde_json::to_value(&messages[0]).unwrap();
        legacy["metadata"]
            .as_object_mut()
            .unwrap()
            .remove("model_pool_replay_fingerprint");
        let legacy: Message = serde_json::from_value(legacy).unwrap();
        assert!(replay_safe_messages(&[legacy], "b", true)[0]
            .metadata
            .thinking_signature
            .is_none());
    }
}
