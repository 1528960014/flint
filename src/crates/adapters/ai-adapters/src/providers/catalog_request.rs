//! Apply the same catalog actions to a host-built request as to an adapter-built one.
//! This is a per-send transformation. No session setting is written into model config.
use crate::client::utils::merge_json_value;
use crate::providers::{anthropic, gemini, openai, reasoning, shared};
use anyhow::{anyhow, Result};
use openbitfun_core_types::{ReasoningCatalogProjection, ReasoningPresetDescriptor};
use serde_json::Value;

pub struct CatalogRequestOptions {
    pub provider: String,
    pub model: String,
    pub url: String,
    pub projection: ReasoningCatalogProjection,
    pub off_strategy: Option<String>,
    pub custom_body: Option<Value>,
    pub trim: bool,
}

impl CatalogRequestOptions {
    pub fn apply(&self, body: &mut Value, selected: Option<&str>) -> Result<()> {
        use reasoning::ReasoningApiFormat::*;
        let format = reasoning::api_format_for_provider(&self.provider, &self.url);
        // Protect runtime data (including tool schemas and context-budgeted images).
        let protected: &[&str] = &[
            "model",
            "messages",
            "input",
            "instructions",
            "system",
            "contents",
            "systemInstruction",
            "tools",
            "tool_choice",
            "toolConfig",
            "parallel_tool_calls",
            "store",
            "include",
            "prompt_cache_key",
            "stream",
            "max_tokens",
            "max_completion_tokens",
            "max_output_tokens",
        ];
        let nested = &[("generationConfig", "maxOutputTokens")];
        let find = |id: &str| {
            self.projection
                .presets
                .iter()
                .find(|p| p.id.eq_ignore_ascii_case(id))
        };
        let limit = body["max_tokens"]
            .as_u64()
            .or_else(|| {
                body.pointer("/generationConfig/maxOutputTokens")
                    .and_then(Value::as_u64)
            })
            .and_then(|n| u32::try_from(n).ok());
        let apply = |preset: &ReasoningPresetDescriptor, body: &mut Value| {
            shared::apply_reasoning_actions(preset, body, protected, nested, |action, body| {
                match format {
                    OpenAiChat => openai::common::compile_chat_reasoning_action(
                        preset,
                        action,
                        body,
                        &self.url,
                        &self.model,
                        self.off_strategy.as_deref(),
                    ),
                    OpenAiResponses => {
                        openai::responses::compile_reasoning_action(preset, action, body)
                    }
                    Anthropic => anthropic::request::compile_reasoning_action(
                        preset,
                        action,
                        body,
                        &self.url,
                        &self.model,
                        limit.unwrap_or(8192),
                    ),
                    Gemini => gemini::request::compile_reasoning_action(
                        preset,
                        action,
                        body,
                        &self.model,
                        limit,
                    ),
                }
            })
        };

        if let Some(default) = self.projection.default_preset.as_deref().and_then(find) {
            apply(default, body)?;
        }
        if let Some(extra) = self.custom_body.as_ref().and_then(Value::as_object) {
            let mut extra = extra.clone();
            for &key in protected {
                extra.remove(key);
            }
            if let Some(generation) = extra.get_mut("generationConfig") {
                if let Some(obj) = generation.as_object_mut() {
                    obj.remove("maxOutputTokens");
                } else {
                    extra.remove("generationConfig");
                }
            }
            if self.trim {
                let object = body
                    .as_object_mut()
                    .ok_or_else(|| anyhow!("Expected request object"))?;
                object.retain(|k, _| protected.contains(&k.as_str()) || k == "generationConfig");
                if let Some(obj) = body
                    .get_mut("generationConfig")
                    .and_then(Value::as_object_mut)
                {
                    obj.retain(|key, _| key == "maxOutputTokens");
                }
            }
            merge_json_value(body, Value::Object(extra));
        }
        if let Some(id) = selected {
            let preset = find(id).ok_or_else(|| anyhow!("Unsupported reasoning preset: {id}"))?;
            // Clear conflicting controls, not siblings such as sampling or output format.
            let (top, children): (&[&str], &[(&str, &str)]) = match format {
                OpenAiChat => (
                    &[
                        "thinking",
                        "enable_thinking",
                        "reasoning_effort",
                        "thinking_budget",
                    ],
                    &[("chat_template_kwargs", "enable_thinking")],
                ),
                OpenAiResponses => (&[], &[("reasoning", "effort")]),
                Anthropic => (&["thinking"], &[("output_config", "effort")]),
                Gemini => (&[], &[("generationConfig", "thinkingConfig")]),
            };
            shared::reset_reasoning_fields(body, None, top, children);
            let siblings = match format {
                Anthropic => body
                    .get("output_config")
                    .cloned()
                    .map(|v| ("output_config", v)),
                _ => None,
            };
            apply(preset, body)?;
            if let Some((key, Value::Object(siblings))) = siblings {
                for (field, value) in siblings {
                    if body[key].is_null() {
                        body[key] = serde_json::json!({});
                    }
                    if let Some(obj) = body[key].as_object_mut() {
                        obj.entry(field).or_insert(value);
                    }
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models_dev::project_reasoning_catalog_with_supported_efforts;
    use serde_json::json;

    #[test]
    fn inferred_chat_families_compile_distinct_actions_without_rewriting_model_ids() {
        for (provider, model) in [
            ("openai", "GPT-6.2-Astra-2"),
            ("responses", "gpt-6-astra-cf"),
            ("openai", "gpt-5-codex"),
            ("responses", "astra"),
            ("openai", "o1-preview"),
            ("openai", "o3"),
            ("openai", "o4-mini"),
            ("openai", "workbuddy/kimi-k3.1-pro"),
            ("openai", "workbuddy/kimi-k3-1"),
            ("openai", "kimi-k2.5"),
            ("openai", "Qwen3.8-Flash-Next-Uncensored"),
            ("openai", "glm-5.3-flash"),
            ("openai", "glm-4.5"),
            ("openai", "deepseek-r1"),
            ("openai", "deepseek-v3.2"),
            ("openai", "deepseek-reasoner"),
            ("openai", "unknown-chat-route"),
            ("anthropic", "claude-3-7-sonnet"),
            ("anthropic", "claude-opus-4.6"),
            ("gemini", "gemini-2.5-flash"),
            ("gemini", "gemini-3.1-pro"),
        ] {
            let url = "https://gateway.example/v1";
            let projection = project_reasoning_catalog_with_supported_efforts(
                provider, model, url, 8192, None, None, None, None,
            );
            let options = CatalogRequestOptions {
                provider: provider.into(),
                model: model.into(),
                url: url.into(),
                projection,
                off_strategy: None,
                custom_body: None,
                trim: false,
            };
            let mut sent = std::collections::BTreeSet::new();
            for preset in &options.projection.presets {
                let mut body = json!({"model": model,"max_tokens":8192});
                options.apply(&mut body, Some(&preset.id)).unwrap();
                assert_eq!(body["model"], model);
                assert!(
                    sent.insert(body.to_string()),
                    "{model} has duplicate wire setting {}",
                    preset.id
                );
            }
            assert!(sent.len() >= 2, "{model}");
        }
        for model in [
            "text-embedding-3-large",
            "whisper-1",
            "qwen3-reranker",
            "tts-1",
            "dall-e-3",
            "omni-moderation-latest",
            "gemini-3-pro-image",
        ] {
            let p = project_reasoning_catalog_with_supported_efforts(
                "openai",
                model,
                "",
                8192,
                None,
                None,
                None,
                Some(&["max".into()]),
            );
            assert!(p.presets.is_empty(), "{model}");
        }
    }

    #[test]
    fn configured_body_is_default_not_a_session_override() {
        for (provider, model, path, static_value, levels) in [
            (
                "openai",
                "vendor/route",
                "/reasoning_effort",
                json!("high"),
                vec![json!("low"), json!("medium")],
            ),
            (
                "responses",
                "gpt-6-astra-cf",
                "/reasoning/effort",
                json!("high"),
                vec![json!("low"), json!("medium")],
            ),
            (
                "anthropic",
                "claude-sonnet-4-5",
                "/thinking/budget_tokens",
                json!(1200),
                vec![json!(1024), json!(3413)],
            ),
            (
                "gemini",
                "gemini-3.1-flash",
                "/generationConfig/thinkingConfig/thinkingLevel",
                json!("HIGH"),
                vec![json!("LOW"), json!("MEDIUM")],
            ),
        ] {
            let url = "https://gateway.example/v1";
            let projection = project_reasoning_catalog_with_supported_efforts(
                provider, model, url, 8193, None, None, None, None,
            );
            let custom = match provider {
                "openai" => json!({"reasoning_effort":"high","thinking":{"type":"disabled"}}),
                "responses" => json!({"reasoning":{"effort":"high","summary":"concise"}}),
                "anthropic" => {
                    json!({"thinking":{"type":"enabled","budget_tokens":1200},"output_config":{"format":{"type":"json_schema"}}})
                }
                _ => {
                    json!({"generationConfig":{"topP":0.75,"thinkingConfig":{"thinkingLevel":"HIGH"}}})
                }
            };
            let original = custom.clone();
            let policy = CatalogRequestOptions {
                provider: provider.into(),
                model: model.into(),
                url: url.into(),
                projection,
                off_strategy: None,
                custom_body: Some(custom),
                trim: false,
            };
            for (id, expected) in [
                (None, &static_value),
                (Some("low"), &levels[0]),
                (Some("medium"), &levels[1]),
                (None, &static_value),
            ] {
                let mut body = json!({"model":model,"max_tokens":8193});
                policy.apply(&mut body, id).unwrap();
                assert_eq!(body.pointer(path), Some(expected), "{provider}: {id:?}");
                assert_eq!(body["model"], model);
                if provider == "responses" {
                    assert_eq!(body.pointer("/reasoning/summary"), Some(&json!("concise")));
                }
                if provider == "gemini" {
                    assert_eq!(body["generationConfig"]["topP"], 0.75);
                }
                if provider == "anthropic" {
                    assert_eq!(body["output_config"]["format"]["type"], "json_schema");
                }
                if provider == "openai" && id.is_some() {
                    assert!(body.get("thinking").is_none());
                }
            }
            assert_eq!(policy.custom_body.as_ref(), Some(&original));
        }
    }
}
