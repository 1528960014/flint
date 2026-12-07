//! Product-control orchestration for AI model configurations (`setting.ai.models`).
//!
//! All reads strictly redact credentials (`api_key` is never returned; callers only
//! receive `hasApiKey` and `authType`). Mutations preserve omitted fields and
//! existing credentials, validate references, and keep `default_models` consistent.

use serde_json::{json, Map, Value};
use uuid::Uuid;

use crate::infrastructure::ai::client_factory::{
    apply_model_default_reasoning, apply_subscription_request_profile,
};
#[cfg(feature = "subscription-auth")]
use crate::infrastructure::ai::client_factory::apply_subscription_auth_with_options;
use crate::infrastructure::ai::{build_stream_options_for_model, AIClient};
#[cfg(feature = "subscription-auth")]
use crate::infrastructure::subscription_auth::SubscriptionHttpOptions;
use crate::service::config::types::{
    AIModelConfig, AuthConfig, DefaultModelsConfig, GlobalConfig, ModelCapability, ModelCategory,
};
use crate::service::config::ConfigService;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModelControlOperation {
    List,
    Add,
    Update,
    Delete,
    SetDefaults,
    TestConnection,
}

pub fn operation(id: &str) -> Option<ModelControlOperation> {
    match id {
        "list" => Some(ModelControlOperation::List),
        "add" => Some(ModelControlOperation::Add),
        "update" => Some(ModelControlOperation::Update),
        "delete" => Some(ModelControlOperation::Delete),
        "set-defaults" => Some(ModelControlOperation::SetDefaults),
        "test-connection" => Some(ModelControlOperation::TestConnection),
        _ => None,
    }
}

fn redacted_model_summary(model: &AIModelConfig) -> Value {
    let auth_type = match &model.auth {
        AuthConfig::ApiKey => "api_key",
        AuthConfig::Subscription { .. } => "subscription",
        AuthConfig::SubscriptionPool { .. } => "subscription_pool",
    };
    json!({
        "id": model.id,
        "name": model.name,
        "provider": model.provider,
        "modelName": model.model_name,
        "baseUrl": model.base_url,
        "requestUrl": model.request_url,
        "enabled": model.enabled,
        "category": model.category,
        "capabilities": model.capabilities,
        "contextWindow": model.context_window,
        "maxTokens": model.max_tokens,
        "skipSslVerify": model.skip_ssl_verify,
        "authType": auth_type,
        "hasApiKey": !model.api_key.trim().is_empty(),
    })
}

fn default_models_value(defaults: &DefaultModelsConfig) -> Value {
    json!({
        "primary": defaults.primary,
        "fast": defaults.fast,
        "economy": defaults.economy,
        "search": defaults.search,
        "imageUnderstanding": defaults.image_understanding,
        "imageGeneration": defaults.image_generation,
        "speechRecognition": defaults.speech_recognition,
    })
}

fn validate_url(url: &str, field: &str) -> Result<String, String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err(format!("{field} cannot be empty"));
    }
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err(format!("{field} must start with http:// or https://"));
    }
    Ok(trimmed.to_string())
}

fn slugify_model_id(provider: &str, model_name: &str, existing: &[AIModelConfig]) -> String {
    let raw = format!("{provider}-{model_name}");
    let mut slug = String::new();
    let mut last_dash = false;
    for ch in raw.chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() {
            slug.push(lower);
            last_dash = false;
        } else if !last_dash && !slug.is_empty() {
            slug.push('-');
            last_dash = true;
        }
    }
    let base = slug.trim_matches('-');
    let base = if base.is_empty() {
        format!("model-{}", &Uuid::new_v4().simple().to_string()[..8])
    } else {
        base.chars().take(64).collect::<String>()
    };
    if !existing.iter().any(|model| model.id == base) {
        return base;
    }
    for index in 2..=1000 {
        let candidate = format!("{base}-{index}");
        if !existing.iter().any(|model| model.id == candidate) {
            return candidate;
        }
    }
    format!("model-{}", Uuid::new_v4().simple())
}

fn parse_category(value: &Value) -> Result<ModelCategory, String> {
    serde_json::from_value(value.clone()).map_err(|error| format!("Invalid category: {error}"))
}

fn parse_capabilities(value: &Value) -> Result<Vec<ModelCapability>, String> {
    serde_json::from_value(value.clone()).map_err(|error| format!("Invalid capabilities: {error}"))
}

fn required_non_empty_str<'a>(
    args: &'a Map<String, Value>,
    field: &str,
) -> Result<&'a str, String> {
    args.get(field)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("{field} is required"))
}

fn parse_optional_u32(value: &Value, field: &str) -> Result<Option<u32>, String> {
    if value.is_null() {
        return Ok(None);
    }
    let number = value
        .as_u64()
        .ok_or_else(|| format!("{field} must be a positive integer or null"))?;
    u32::try_from(number)
        .map(Some)
        .map_err(|_| format!("{field} exceeds supported integer range"))
}

pub async fn inspect_models(config_service: &ConfigService) -> Result<Value, String> {
    let config: GlobalConfig = config_service
        .get_config(None)
        .await
        .map_err(|error| error.to_string())?;
    let models: Vec<Value> = config
        .ai
        .models
        .iter()
        .map(redacted_model_summary)
        .collect();
    Ok(json!({
        "models": models,
        "count": config.ai.models.len(),
        "defaultModels": default_models_value(&config.ai.default_models),
        "readBack": true,
    }))
}

pub async fn execute_model_control(
    config_service: &ConfigService,
    operation: ModelControlOperation,
    arguments: Option<&Value>,
) -> Result<Value, String> {
    if operation == ModelControlOperation::List {
        return inspect_models(config_service).await;
    }

    let args = arguments
        .and_then(Value::as_object)
        .ok_or_else(|| "Model control requires an arguments object".to_string())?;

    match operation {
        ModelControlOperation::List => unreachable!(),
        ModelControlOperation::Add => add_model(config_service, args).await,
        ModelControlOperation::Update => update_model(config_service, args).await,
        ModelControlOperation::Delete => delete_model(config_service, args).await,
        ModelControlOperation::SetDefaults => set_default_models(config_service, args).await,
        ModelControlOperation::TestConnection => test_model_connection(config_service, args).await,
    }
}

async fn add_model(
    config_service: &ConfigService,
    args: &Map<String, Value>,
) -> Result<Value, String> {
    let name = required_non_empty_str(args, "name")?.to_string();
    let provider = required_non_empty_str(args, "provider")?.to_string();
    let model_name = required_non_empty_str(args, "modelName")?.to_string();
    let base_url = validate_url(required_non_empty_str(args, "baseUrl")?, "baseUrl")?;
    let request_url = match args.get("requestUrl").and_then(Value::as_str) {
        Some(raw) if !raw.trim().is_empty() => Some(validate_url(raw, "requestUrl")?),
        _ => Some(openbitfun_config_contracts::conversion::resolve_request_url(
            &base_url,
            &provider,
            &model_name,
        )),
    };
    let api_key = args
        .get("apiKey")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default()
        .to_string();
    let context_window = match args.get("contextWindow") {
        Some(value) => parse_optional_u32(value, "contextWindow")?,
        None => None,
    };
    let max_tokens = match args.get("maxTokens") {
        Some(value) => parse_optional_u32(value, "maxTokens")?,
        None => None,
    };
    let enabled = args
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let category = match args.get("category") {
        Some(value) => parse_category(value)?,
        None => ModelCategory::GeneralChat,
    };
    let capabilities = match args.get("capabilities") {
        Some(value) => parse_capabilities(value)?,
        None => vec![ModelCapability::TextChat, ModelCapability::FunctionCalling],
    };
    let skip_ssl_verify = args
        .get("skipSslVerify")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let set_as_primary = args
        .get("setAsPrimary")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let set_as_fast = args
        .get("setAsFast")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let set_as_economy = args
        .get("setAsEconomy")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let mut models: Vec<AIModelConfig> = config_service
        .get_config(Some("ai.models"))
        .await
        .map_err(|error| error.to_string())?;

    let id = match args.get("id").and_then(Value::as_str).map(str::trim) {
        Some(explicit) if !explicit.is_empty() => {
            if models.iter().any(|model| model.id == explicit) {
                return Err(format!(
                    "A model with id '{explicit}' already exists; use update-model or choose a different id"
                ));
            }
            explicit.to_string()
        }
        _ => slugify_model_id(&provider, &model_name, &models),
    };

    let new_model = AIModelConfig {
        id: id.clone(),
        name,
        provider,
        model_name,
        base_url,
        request_url,
        api_key,
        context_window,
        max_tokens,
        enabled,
        category,
        capabilities,
        skip_ssl_verify,
        ..Default::default()
    };
    models.push(new_model);
    config_service
        .set_config("ai.models", &models)
        .await
        .map_err(|error| error.to_string())?;

    let mut defaults_updated = false;
    if set_as_primary || set_as_fast || set_as_economy {
        let mut defaults: DefaultModelsConfig = config_service
            .get_config(Some("ai.default_models"))
            .await
            .map_err(|error| error.to_string())?;
        if set_as_primary {
            defaults.primary = Some(id.clone());
        }
        if set_as_fast {
            defaults.fast = Some(id.clone());
        }
        if set_as_economy {
            defaults.economy = Some(id.clone());
        }
        config_service
            .set_config("ai.default_models", &defaults)
            .await
            .map_err(|error| error.to_string())?;
        defaults_updated = true;
    }

    let mut snapshot = inspect_models(config_service).await?;
    let added = snapshot["models"]
        .as_array()
        .and_then(|list| list.iter().find(|entry| entry["id"] == id))
        .cloned()
        .unwrap_or(Value::Null);
    snapshot["addedModel"] = added;
    snapshot["modelId"] = json!(id);
    snapshot["defaultsUpdated"] = json!(defaults_updated);
    snapshot["configured"] = json!(true);
    Ok(snapshot)
}

async fn update_model(
    config_service: &ConfigService,
    args: &Map<String, Value>,
) -> Result<Value, String> {
    let model_id = required_non_empty_str(args, "modelId")?;
    let mut models: Vec<AIModelConfig> = config_service
        .get_config(Some("ai.models"))
        .await
        .map_err(|error| error.to_string())?;

    let Some(model) = models.iter_mut().find(|candidate| candidate.id == model_id) else {
        return Err(format!(
            "No model configuration found with id '{model_id}'; call list-models to inspect valid IDs"
        ));
    };

    let mut endpoint_or_format_changed = false;
    if let Some(name) = args.get("name").and_then(Value::as_str) {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err("name cannot be empty".to_string());
        }
        model.name = trimmed.to_string();
    }
    if let Some(provider) = args.get("provider").and_then(Value::as_str) {
        model.provider = provider.trim().to_string();
        endpoint_or_format_changed = true;
    }
    if let Some(model_name) = args.get("modelName").and_then(Value::as_str) {
        let trimmed = model_name.trim();
        if trimmed.is_empty() {
            return Err("modelName cannot be empty".to_string());
        }
        model.model_name = trimmed.to_string();
        endpoint_or_format_changed = true;
    }
    if let Some(base_url) = args.get("baseUrl").and_then(Value::as_str) {
        model.base_url = validate_url(base_url, "baseUrl")?;
        endpoint_or_format_changed = true;
    }
    if let Some(request_url_value) = args.get("requestUrl") {
        if request_url_value.is_null() {
            model.request_url = Some(openbitfun_config_contracts::conversion::resolve_request_url(
                &model.base_url,
                &model.provider,
                &model.model_name,
            ));
        } else if let Some(raw) = request_url_value.as_str() {
            model.request_url = Some(validate_url(raw, "requestUrl")?);
        }
    } else if endpoint_or_format_changed {
        model.request_url = Some(openbitfun_config_contracts::conversion::resolve_request_url(
            &model.base_url,
            &model.provider,
            &model.model_name,
        ));
    }
    if let Some(api_key) = args.get("apiKey").and_then(Value::as_str) {
        model.api_key = api_key.trim().to_string();
    }
    if let Some(context_window) = args.get("contextWindow") {
        model.context_window = parse_optional_u32(context_window, "contextWindow")?;
    }
    if let Some(max_tokens) = args.get("maxTokens") {
        model.max_tokens = parse_optional_u32(max_tokens, "maxTokens")?;
    }
    if let Some(enabled) = args.get("enabled").and_then(Value::as_bool) {
        model.enabled = enabled;
    }
    if let Some(category) = args.get("category") {
        model.category = parse_category(category)?;
    }
    if let Some(capabilities) = args.get("capabilities") {
        model.capabilities = parse_capabilities(capabilities)?;
    }
    if let Some(skip_ssl_verify) = args.get("skipSslVerify").and_then(Value::as_bool) {
        model.skip_ssl_verify = skip_ssl_verify;
    }

    config_service
        .set_config("ai.models", &models)
        .await
        .map_err(|error| error.to_string())?;

    let mut snapshot = inspect_models(config_service).await?;
    let updated = snapshot["models"]
        .as_array()
        .and_then(|list| list.iter().find(|entry| entry["id"] == model_id))
        .cloned()
        .unwrap_or(Value::Null);
    snapshot["updatedModel"] = updated;
    snapshot["modelId"] = json!(model_id);
    snapshot["configured"] = json!(true);
    Ok(snapshot)
}

async fn delete_model(
    config_service: &ConfigService,
    args: &Map<String, Value>,
) -> Result<Value, String> {
    let model_id = required_non_empty_str(args, "modelId")?;
    let mut models: Vec<AIModelConfig> = config_service
        .get_config(Some("ai.models"))
        .await
        .map_err(|error| error.to_string())?;
    let before = models.len();
    models.retain(|model| model.id != model_id);
    if models.len() == before {
        return Err(format!(
            "No model configuration found with id '{model_id}'; call list-models to inspect valid IDs"
        ));
    }

    config_service
        .set_config("ai.models", &models)
        .await
        .map_err(|error| error.to_string())?;

    let mut defaults: DefaultModelsConfig = config_service
        .get_config(Some("ai.default_models"))
        .await
        .map_err(|error| error.to_string())?;
    let mut cleared_slots = Vec::new();
    for (slot_name, slot) in [
        ("primary", &mut defaults.primary),
        ("fast", &mut defaults.fast),
        ("economy", &mut defaults.economy),
        ("search", &mut defaults.search),
        ("imageUnderstanding", &mut defaults.image_understanding),
        ("imageGeneration", &mut defaults.image_generation),
        ("speechRecognition", &mut defaults.speech_recognition),
    ] {
        if slot.as_deref() == Some(model_id) {
            *slot = None;
            cleared_slots.push(slot_name);
        }
    }
    if !cleared_slots.is_empty() {
        config_service
            .set_config("ai.default_models", &defaults)
            .await
            .map_err(|error| error.to_string())?;
    }

    let mut snapshot = inspect_models(config_service).await?;
    snapshot["deletedModelId"] = json!(model_id);
    snapshot["clearedDefaultSlots"] = json!(cleared_slots);
    snapshot["configured"] = json!(true);
    Ok(snapshot)
}

async fn set_default_models(
    config_service: &ConfigService,
    args: &Map<String, Value>,
) -> Result<Value, String> {
    let models: Vec<AIModelConfig> = config_service
        .get_config(Some("ai.models"))
        .await
        .map_err(|error| error.to_string())?;
    let mut defaults: DefaultModelsConfig = config_service
        .get_config(Some("ai.default_models"))
        .await
        .map_err(|error| error.to_string())?;

    let mut updated_slots = Vec::new();
    let slots: [(&str, &mut Option<String>); 7] = [
        ("primary", &mut defaults.primary),
        ("fast", &mut defaults.fast),
        ("economy", &mut defaults.economy),
        ("search", &mut defaults.search),
        ("imageUnderstanding", &mut defaults.image_understanding),
        ("imageGeneration", &mut defaults.image_generation),
        ("speechRecognition", &mut defaults.speech_recognition),
    ];

    for (key, slot) in slots {
        let Some(value) = args.get(key) else {
            continue;
        };
        if value.is_null() {
            *slot = None;
            updated_slots.push(key);
        } else if let Some(target_id) = value.as_str().map(str::trim) {
            let Some(model) = models.iter().find(|candidate| candidate.id == target_id) else {
                return Err(format!(
                    "Cannot assign unknown model id '{target_id}' to slot '{key}'; call list-models to inspect configured models"
                ));
            };
            if !model.enabled {
                return Err(format!(
                    "Model '{target_id}' is currently disabled; enable it before assigning it to slot '{key}'"
                ));
            }
            *slot = Some(target_id.to_string());
            updated_slots.push(key);
        } else {
            return Err(format!("Slot '{key}' must be a model ID string or null"));
        }
    }

    if updated_slots.is_empty() {
        return Err(
            "Provide at least one slot (primary, fast, economy, search, imageUnderstanding, imageGeneration, or speechRecognition)".to_string(),
        );
    }

    config_service
        .set_config("ai.default_models", &defaults)
        .await
        .map_err(|error| error.to_string())?;

    let mut snapshot = inspect_models(config_service).await?;
    snapshot["updatedSlots"] = json!(updated_slots);
    snapshot["configured"] = json!(true);
    Ok(snapshot)
}

async fn test_model_connection(
    config_service: &ConfigService,
    args: &Map<String, Value>,
) -> Result<Value, String> {
    let model_id = required_non_empty_str(args, "modelId")?;
    let global_config: GlobalConfig = config_service
        .get_config(None)
        .await
        .map_err(|error| error.to_string())?;

    let Some(model_config) = global_config
        .ai
        .models
        .iter()
        .find(|candidate| candidate.id == model_id)
        .cloned()
    else {
        return Err(format!(
            "No model configuration found with id '{model_id}'; call list-models to inspect valid IDs"
        ));
    };

    #[cfg(feature = "agent-runtime")]
    if let Some(result) =
        crate::agentic::execution::round_model_routing::configuration::test_configured_router_connection(
            &model_config,
        )
        .await
        .map_err(|error| error.to_string())?
    {
        return Ok(json!({
            "modelId": model_config.id,
            "name": model_config.name,
            "modelName": model_config.model_name,
            "success": result.success,
            "responseTimeMs": result.response_time_ms,
            "messageCode": result.message_code,
            "errorDetails": result.error_details,
        }));
    }

    let auth = model_config.auth.clone();
    let stream_options = build_stream_options_for_model(&global_config.ai, Some(&model_config));
    let mut ai_config: crate::util::types::AIConfig = model_config
        .clone()
        .try_into()
        .map_err(|error| format!("Failed to build model client configuration: {error}"))?;
    let proxy_config = if global_config.ai.proxy.enabled {
        Some(global_config.ai.proxy.clone())
    } else {
        None
    };
    #[cfg(feature = "subscription-auth")]
    {
        let skip_ssl_verify = ai_config.skip_ssl_verify;
        let subscription_options =
            SubscriptionHttpOptions::new(proxy_config.clone(), skip_ssl_verify);
        apply_subscription_auth_with_options(&auth, &mut ai_config, &subscription_options)
            .await
            .map_err(|error| format!("Failed to resolve subscription auth: {error}"))?;
    }
    #[cfg(not(feature = "subscription-auth"))]
    if !matches!(auth, AuthConfig::ApiKey) {
        return Err(
            "Subscription authentication is not enabled in this build; test an API-key model instead"
                .to_string(),
        );
    }

    let client = apply_subscription_request_profile(
        &auth,
        AIClient::new_with_runtime_options(ai_config, proxy_config, stream_options),
    );
    let client = apply_model_default_reasoning(client, &model_config).await;

    let result = client
        .test_connection()
        .await
        .map_err(|error| format!("Connection test failed: {error}"))?;

    Ok(json!({
        "modelId": model_config.id,
        "name": model_config.name,
        "modelName": model_config.model_name,
        "success": result.success,
        "responseTimeMs": result.response_time_ms,
        "messageCode": result.message_code,
        "errorDetails": result.error_details,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infrastructure::PathManager;
    use crate::service::config::ConfigManagerSettings;
    use std::sync::Arc;

    async fn test_config_service(name: &str) -> (ConfigService, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("tempdir");
        let path_manager = Arc::new(PathManager::with_user_root_for_tests(dir.path().join(name)));
        let service = ConfigService::with_settings(ConfigManagerSettings {
            path_manager: Some(path_manager),
            auto_save: true,
            backup_count: 0,
        })
        .await
        .expect("config service");
        (service, dir)
    }

    #[tokio::test]
    async fn model_crud_redacts_secrets_and_maintains_default_slots() {
        let (service, _dir) = test_config_service("model-control-crud").await;

        let added = execute_model_control(
            &service,
            ModelControlOperation::Add,
            Some(&json!({
                "name": "DeepSeek Chat",
                "provider": "openai",
                "modelName": "deepseek-chat",
                "baseUrl": "https://api.deepseek.com/v1",
                "apiKey": "sk-super-secret-value-12345",
                "contextWindow": 64000,
                "setAsPrimary": true,
                "setAsFast": true
            })),
        )
        .await
        .expect("add model");

        assert!(!added.to_string().contains("sk-super-secret-value-12345"));
        let model_id = added["modelId"].as_str().expect("model id").to_string();
        assert_eq!(added["addedModel"]["hasApiKey"], true);
        assert_eq!(added["defaultModels"]["primary"], model_id);
        assert_eq!(added["defaultModels"]["fast"], model_id);

        // Patching non-secret fields preserves the persisted api_key.
        let updated = execute_model_control(
            &service,
            ModelControlOperation::Update,
            Some(&json!({
                "modelId": model_id,
                "name": "DeepSeek V3",
                "contextWindow": 128000
            })),
        )
        .await
        .expect("update model");
        assert!(!updated.to_string().contains("sk-super-secret-value-12345"));
        assert_eq!(updated["updatedModel"]["name"], "DeepSeek V3");
        assert_eq!(updated["updatedModel"]["contextWindow"], 128000);
        assert_eq!(updated["updatedModel"]["hasApiKey"], true);

        let persisted: Vec<AIModelConfig> = service.get_config(Some("ai.models")).await.unwrap();
        assert_eq!(persisted[0].api_key, "sk-super-secret-value-12345");

        // Clearing a default slot works, and deleting cleans remaining slots.
        let defaults = execute_model_control(
            &service,
            ModelControlOperation::SetDefaults,
            Some(&json!({ "fast": null })),
        )
        .await
        .expect("clear fast slot");
        assert!(defaults["defaultModels"]["fast"].is_null());
        assert_eq!(defaults["defaultModels"]["primary"], model_id);

        let deleted = execute_model_control(
            &service,
            ModelControlOperation::Delete,
            Some(&json!({ "modelId": model_id })),
        )
        .await
        .expect("delete model");
        assert_eq!(deleted["count"], 0);
        assert!(deleted["defaultModels"]["primary"].is_null());
        assert_eq!(deleted["clearedDefaultSlots"], json!(["primary"]));
    }
}
