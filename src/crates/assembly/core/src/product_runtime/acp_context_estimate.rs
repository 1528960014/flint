use openbitfun_core_types::{
    token_estimate::TokenCounter, UsageContextBreakdown, UsageContextEstimate,
    UsageContextEstimateSource, SESSION_PROVIDER_ACP, SESSION_PROVIDER_METADATA_KEY,
};
use openbitfun_services_core::session::types::{DialogTurnData, SessionMetadata};
use serde_json::Value;

pub(super) fn is_acp_session(metadata: &SessionMetadata) -> bool {
    metadata.agent_type.starts_with("acp:")
        || metadata
            .custom_metadata
            .as_ref()
            .and_then(|fields| fields.get(SESSION_PROVIDER_METADATA_KEY))
            .and_then(Value::as_str)
            == Some(SESSION_PROVIDER_ACP)
}

pub(super) fn estimate(
    metadata: &SessionMetadata,
    turns: &[DialogTurnData],
) -> UsageContextEstimate {
    let usage = metadata
        .custom_metadata
        .as_ref()
        .and_then(|fields| fields.get("acpSessionOptions"))
        .and_then(|options| options.get("contextUsage"));
    let used = usage
        .and_then(|usage| usage.get("used"))
        .and_then(Value::as_u64);
    let capacity = usage
        .and_then(|usage| usage.get("size"))
        .and_then(Value::as_u64)
        .filter(|size| *size > 0);
    let mut history = 0u64;
    let mut last_request = None;
    for turn in turns.iter().filter(|turn| turn.kind.is_model_visible()) {
        if let Some(usage) = &turn.token_usage {
            // Cached tokens are a subset of input in the persisted turn contract.
            last_request = Some(
                usage
                    .input_tokens
                    .max(usage.cached_tokens.unwrap_or(0))
                    .saturating_add(usage.output_tokens.unwrap_or(0)),
            );
        }
        history = history.saturating_add(text_tokens(&turn.user_message.content) + 4);
        for round in &turn.model_rounds {
            for item in &round.text_items {
                history = history.saturating_add(text_tokens(&item.content) + 4);
            }
            for item in &round.tool_items {
                history = history.saturating_add(
                    10 + text_tokens(&item.tool_name) + value_tokens(&item.tool_call.input),
                );
                if let Some(result) = &item.tool_result {
                    history = history.saturating_add(
                        4 + result
                            .result_for_assistant
                            .as_deref()
                            .map_or_else(|| value_tokens(&result.result), text_tokens),
                    );
                }
            }
        }
    }
    UsageContextEstimate {
        captured_at: chrono::Utc::now().timestamp_millis().max(0) as u64,
        estimated: true,
        source: Some(UsageContextEstimateSource::AcpEstimated),
        composition: Some(breakdown(used.or(last_request), capacity, history)),
        contents: Default::default(),
        unavailable_reason: None,
    }
}

fn breakdown(used: Option<u64>, capacity: Option<u64>, history: u64) -> UsageContextBreakdown {
    // After external compaction the transcript still contains discarded history.
    // Never claim more conversation tokens than the agent's latest context size.
    let conversation = used.map_or(history, |used| history.min(used));
    UsageContextBreakdown {
        conversation,
        // This residual includes unobserved prompt overhead, not a system-prompt measurement.
        system_prompt: used.map_or(0, |used| used - conversation),
        context_window: capacity,
        ..Default::default()
    }
}

fn text_tokens(text: &str) -> u64 {
    TokenCounter::estimate_tokens(text) as u64
}

fn value_tokens(value: &Value) -> u64 {
    match value {
        Value::String(text) => text_tokens(text) + 1,
        Value::Array(values) => {
            1 + values
                .iter()
                .map(|value| 1 + value_tokens(value))
                .sum::<u64>()
        }
        Value::Object(fields) => {
            1 + fields
                .iter()
                .map(|(key, value)| 2 + text_tokens(key) + value_tokens(value))
                .sum::<u64>()
        }
        _ => 1,
    }
}

#[cfg(test)]
mod tests {
    use super::breakdown;

    #[test]
    fn acp_estimate_reserves_unattributed_usage_without_counting_pruned_history() {
        let estimate = breakdown(Some(1_200), Some(200_000), 900);
        assert_eq!(estimate.conversation, 900);
        assert_eq!(estimate.system_prompt, 300);
        assert_eq!(estimate.context_window, Some(200_000));
        let compacted = breakdown(Some(700), Some(200_000), 900);
        assert_eq!(compacted.conversation, 700);
        assert_eq!(compacted.system_prompt, 0);
        let unreported = breakdown(None, None, 900);
        assert_eq!(unreported.conversation, 900);
        assert_eq!(unreported.context_window, None);
    }
}
