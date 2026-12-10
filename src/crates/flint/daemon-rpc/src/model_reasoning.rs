//! Normalize the daemon's legacy field aliases once for both the catalog RPC and Kernel.
//! Only non-secret request settings enter the projection; never pass the on-disk model to UI.
use openbitfun_core::service::config::types::AIModelConfig;
use serde_json::{json, Value};

fn field<'a>(v: &'a Value, names: &[&str]) -> Option<&'a Value> {
    names.iter().find_map(|name| v.get(name))
}

pub(crate) fn config(
    raw: &Value,
    provider: &str,
    model_name: &str,
    base_url: &str,
) -> AIModelConfig {
    let r = &raw["reasoning"];
    let efforts = field(
        raw,
        &["supported_reasoning_efforts", "supportedReasoningEfforts"],
    )
    .or_else(|| {
        field(
            r,
            &[
                "supported_reasoning_efforts",
                "supportedReasoningEfforts",
                "supported_efforts",
                "supportedEfforts",
                "supported_presets",
                "supportedPresets",
            ],
        )
    })
    .and_then(Value::as_array)
    .map(|list| {
        list.iter()
            .filter_map(|v| {
                v.as_str()
                    .or_else(|| field(v, &["id", "preset", "value"]).and_then(Value::as_str))
            })
            .map(str::to_owned)
            .collect()
    })
    // Legacy presets could be a string list. An empty modern presets array
    // means "no authored overrides", not "reasoning explicitly disabled".
    .or_else(|| {
        r.get("presets")
            .and_then(Value::as_array)
            .filter(|a| !a.is_empty() && a.iter().all(Value::is_string))
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
    });
    let disabled = field(raw, &["supports_reasoning", "supportsReasoning"])
        .and_then(Value::as_bool)
        == Some(false)
        || field(r, &["enabled", "supported"]).and_then(Value::as_bool) == Some(false);
    let default = field(r, &["default_preset", "defaultPreset"])
        .or_else(|| field(raw, &["default_reasoning_effort", "defaultReasoningEffort"]));
    let mut reasoning = json!({});
    if let Some(v) = r.get("catalog") {
        reasoning["catalog"] = v.clone();
    }
    if let Some(v) = default {
        reasoning["default_preset"] = v.clone();
    }
    if let Some(v) = r
        .get("presets")
        .filter(|v| v.as_array().is_some_and(|a| a.iter().all(Value::is_object)))
    {
        reasoning["presets"] = v.clone();
    }
    let number = |names: &[&str]| {
        field(raw, names)
            .and_then(Value::as_u64)
            .and_then(|n| u32::try_from(n).ok())
            .filter(|n| *n > 0)
    };
    AIModelConfig {
        provider: provider.into(),
        model_name: model_name.into(),
        base_url: base_url.into(),
        request_url: field(raw, &["request_url", "requestUrl"])
            .and_then(Value::as_str)
            .map(str::to_owned),
        context_window: number(&["context_window", "contextWindow"]),
        max_tokens: number(&[
            "max_tokens",
            "maxTokens",
            "max_output_tokens",
            "maxOutputTokens",
        ]),
        reasoning: if disabled {
            None
        } else {
            serde_json::from_value(reasoning).ok()
        },
        supported_reasoning_efforts: if disabled { Some(vec![]) } else { efforts },
        reasoning_off_strategy: field(raw, &["reasoning_off_strategy", "reasoningOffStrategy"])
            .and_then(Value::as_str)
            .map(str::to_owned),
        custom_request_body: field(raw, &["custom_request_body", "customRequestBody"])
            .and_then(Value::as_str)
            .map(str::to_owned),
        custom_request_body_mode: field(
            raw,
            &["custom_request_body_mode", "customRequestBodyMode"],
        )
        .and_then(Value::as_str)
        .map(str::to_owned),
        category: serde_json::from_value(raw["category"].clone()).unwrap_or_default(),
        capabilities: raw["capabilities"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| serde_json::from_value(v.clone()).ok())
            .collect(),
        ..Default::default()
    }
}
