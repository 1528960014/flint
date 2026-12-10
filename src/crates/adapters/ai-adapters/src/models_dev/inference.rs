//! Best-effort controls for a chat route, not proof about its endpoint, credentials or billing.
use super::*;
use reasoning::ReasoningApiFormat as Format;

pub(super) fn slug(id: &str) -> String {
    let lower = id
        .trim()
        .rsplit('/')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    let mut id = lower.split(['@', ':']).next().unwrap_or("");
    loop {
        let Some((head, tag)) = id.rsplit_once('-') else {
            break;
        };
        if matches!(tag, "cf" | "latest")
            || (tag.len() == 8 && tag.bytes().all(|b| b.is_ascii_digit()))
            || (head.ends_with("-astra") && tag.bytes().all(|b| b.is_ascii_digit()))
        {
            id = head;
        } else {
            break;
        }
    }
    // Remove a dated deployment suffix without eating version components (kimi-k3-1).
    let parts: Vec<_> = id.rsplitn(4, '-').collect();
    if let [d, m, y, head] = parts.as_slice() {
        if d.len() == 2
            && m.len() == 2
            && y.len() == 4
            && [d, m, y]
                .iter()
                .all(|p| p.bytes().all(|b| b.is_ascii_digit()))
        {
            id = head;
        }
    }
    id.to_owned()
}

pub(super) fn non_chat(id: &str) -> bool {
    id.is_empty()
        || id.split(|c: char| !c.is_ascii_alphanumeric()).any(|p| {
            matches!(
                p,
                "embedding"
                    | "embeddings"
                    | "embed"
                    | "embedder"
                    | "rerank"
                    | "reranker"
                    | "moderation"
                    | "whisper"
                    | "transcribe"
                    | "transcription"
                    | "tts"
                    | "dalle"
                    | "imagen"
                    | "imagegen"
                    | "image"
                    | "veo"
                    | "sora"
            )
        })
        || id.contains("dall-e")
}

fn version(id: &str, prefix: &str) -> bool {
    id.strip_prefix(prefix)
        .is_some_and(|tail| tail.is_empty() || tail.starts_with(['-', '.']))
}

pub(super) fn family_provider(id: &str) -> Option<&'static str> {
    if ["gpt-5", "gpt-6", "o1", "o3", "o4", "astra", "codex"]
        .iter()
        .any(|p| version(id, p))
    {
        Some("openai")
    } else if id.starts_with("claude-") {
        Some("anthropic")
    } else if version(id, "gemini-2.5") || version(id, "gemini-3") {
        Some("google")
    } else if version(id, "kimi-k2") || version(id, "kimi-k3") {
        Some("moonshotai")
    } else if version(id, "qwen3") {
        Some("alibaba")
    } else if version(id, "glm-5") || version(id, "glm-4.5") {
        Some("zhipuai")
    } else if reasoning::is_deepseek_reasoning_effort_model(id)
        || version(id, "deepseek-r1")
        || version(id, "deepseek-v3.2")
        || id == "deepseek-reasoner"
    {
        Some("deepseek")
    } else {
        None
    }
}

pub(super) fn chat_protocol(provider: &str) -> bool {
    matches!(
        provider.trim().to_ascii_lowercase().as_str(),
        "openai"
            | "response"
            | "responses"
            | "openai-responses"
            | "openai_responses"
            | "openai-chat"
            | "openai_chat"
            | "chat"
            | "chat-completions"
            | "claude"
            | "anthropic"
            | "gemini-native"
            | "gemini_native"
            | "gemini"
            | "google"
            | "openrouter"
            | "nvidia"
            | "minimax"
            | "zhipu"
            | "deepseek"
            | "kimi"
            | "moonshot"
            | "zhipuai"
            | "glm"
            | "qwen"
            | "siliconflow"
            | "silicon_flow"
            | "dashscope"
            | "alibaba"
            | "aliyun"
    )
}

/// Catalog identity is a model fact, not an authorization or subscription identity.
/// Do not import another protocol's native-only actions onto an incompatible route.
pub(super) fn source_provider(provider: &str, url: &str, id: &str) -> Option<&'static str> {
    if !chat_protocol(provider) || non_chat(id) {
        return None;
    }
    let family = family_provider(id)?;
    if matches!(api_format_for_provider(provider, url), Format::Anthropic)
        && (reasoning::is_deepseek_reasoning_effort_model(id)
            || reasoning::is_glm_52_reasoning_effort_model(id)
            || reasoning::is_glm_53_reasoning_effort_model(id))
    {
        return Some(family);
    }
    match (api_format_for_provider(provider, url), family) {
        (Format::Anthropic, "anthropic")
        | (Format::Gemini, "google")
        | (Format::OpenAiChat | Format::OpenAiResponses, "openai")
        | (Format::OpenAiChat, "deepseek" | "zhipuai" | "moonshotai" | "alibaba") => Some(family),
        _ => None,
    }
}

pub(super) fn manual_claude(id: &str) -> bool {
    id.starts_with("claude-")
        && (id.contains("-3-7")
            || id.contains("-3.7")
            || ["claude-sonnet-4", "claude-opus-4", "claude-haiku-4"]
                .iter()
                .any(|p| version(id, p)))
        && matches!(
            reasoning::anthropic_thinking_capability(id),
            AnthropicThinkingCapability::ManualOnly | AnthropicThinkingCapability::ManualEffort
        )
}

pub(super) fn descriptors(
    provider: &str,
    id: &str,
    url: &str,
    limit: u32,
) -> Vec<ReasoningPresetDescriptor> {
    if !chat_protocol(provider) || non_chat(id) {
        return vec![];
    }
    let format = api_format_for_provider(provider, url);
    let family = family_provider(id);
    let generic = crate::providers::shared::GENERIC_REASONING_PROVIDER_ID;
    let source = ReasoningPresetSource::AdapterFallback;
    let (levels, off): (&[&str], bool) = match (format, family) {
        (Format::OpenAiChat | Format::OpenAiResponses, Some("openai")) => {
            (&["low", "medium", "high", "xhigh", "max"], false)
        }
        (Format::OpenAiChat, Some("zhipuai"))
            if reasoning::is_glm_53_reasoning_effort_model(id) =>
        {
            (&["low", "high", "max"], false)
        }
        (Format::OpenAiChat, Some("moonshotai" | "alibaba" | "zhipuai" | "deepseek")) => {
            (&["low", "medium", "high", "max"], true)
        }
        (Format::Gemini, Some("google")) if id.starts_with("gemini-3-pro") => {
            (&["low", "high"], false)
        }
        (Format::Gemini, Some("google")) if id.starts_with("gemini-3") => {
            (&["low", "medium", "high"], false)
        }
        (Format::Anthropic, Some("anthropic"))
            if !manual_claude(id) && id.starts_with("claude-sonnet-4") =>
        {
            (&["low", "medium", "high"], false)
        }
        _ => (&["low", "medium", "high", "max"], false),
    };
    let mut out = if off {
        toggle_descriptors(source, generic, id)
            .into_iter()
            .take(1)
            .collect()
    } else {
        vec![]
    };
    let budget = match (format, family) {
        (Format::Anthropic, Some("anthropic")) if manual_claude(id) => {
            Some((1024, limit.saturating_sub(1)))
        }
        (Format::Gemini, Some("google")) if id.starts_with("gemini-2.5-") => Some((
            if id.contains("-pro") { 128 } else { 512 },
            limit.min(if id.contains("-pro") { 32768 } else { 24576 }),
        )),
        (Format::Gemini, None) => Some((1, limit)),
        _ => None,
    };
    for (i, &level) in levels.iter().enumerate() {
        let action = if let Some((min, max)) = budget {
            if min > max
                || (i > 0
                    && u64::from(max - min) * i as u64 / (levels.len() - 1) as u64
                        == u64::from(max - min) * (i - 1) as u64 / (levels.len() - 1) as u64)
            {
                continue;
            }
            let value =
                min + ((u64::from(max - min) * i as u64) / (levels.len() - 1) as u64) as u32;
            ReasoningPresetAction::BudgetTokens { value }
        } else {
            ReasoningPresetAction::Effort {
                value: level.to_string(),
            }
        };
        out.push(ReasoningPresetDescriptor {
            id: level.into(),
            label: display_label(level),
            order: 10 + i as i32,
            source,
            actions: vec![action],
            effective_effort: None,
            execution_provider: Some(if budget.is_some() { provider } else { generic }.into()),
            execution_model: Some(id.into()),
        });
    }
    out
}
