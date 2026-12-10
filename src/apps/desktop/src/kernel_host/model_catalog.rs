//! Live `ModelCatalogPort` backed by Flint Desktop's `ConfigService`.
//!
//! Maps all 4 wire protocols natively—including `gemini`/`google` directly onto
//! `ProviderKind::GeminiNative` so native Google AI Studio / Vertex endpoints keep
//! `thoughtSignature` and caching intact.

use std::collections::HashMap;
use std::sync::Arc;

use async_trait::async_trait;
use flint_kernel::{ModelCatalogEntry, ModelCatalogPort, ProviderKind, ResolvedModelConfig};
use openbitfun_core::service::config::types::{AIModelConfig, GlobalConfig, ProxyConfig};
use openbitfun_core::service::config::ConfigService;

pub struct DesktopModelCatalog {
    config_service: Arc<ConfigService>,
}

impl DesktopModelCatalog {
    pub fn new(config_service: Arc<ConfigService>) -> Self {
        Self { config_service }
    }

    async fn load_global(&self) -> Option<GlobalConfig> {
        self.config_service
            .get_config::<GlobalConfig>(None)
            .await
            .ok()
    }
}

#[async_trait]
impl ModelCatalogPort for DesktopModelCatalog {
    async fn list_models(&self) -> Vec<ModelCatalogEntry> {
        let Some(global) = self.load_global().await else {
            return Vec::new();
        };
        let mut entries = Vec::new();
        for model in global
            .ai
            .models
            .iter()
            .filter(|m| m.enabled && !m.model_name.trim().is_empty())
        {
            if let Some(entry) = ai_model_to_entry(model).await {
                entries.push(entry);
            }
        }
        entries
    }

    async fn default_model_id(&self) -> Option<String> {
        let global = self.load_global().await?;
        if let Some(primary_id) = global.ai.resolve_model_selection("primary") {
            if let Some(primary) = global
                .ai
                .models
                .iter()
                .find(|m| m.id == primary_id && m.enabled && kernel_provider(m).is_some())
            {
                return Some(primary.id.clone());
            }
        }
        global
            .ai
            .models
            .iter()
            .find(|m| m.enabled && !m.model_name.trim().is_empty() && kernel_provider(m).is_some())
            .map(|m| m.id.clone())
    }

    async fn resolve_model(&self, model_id: &str) -> Option<ResolvedModelConfig> {
        let global = self.load_global().await?;
        let found = global
            .ai
            .models
            .iter()
            .find(|m| {
                m.enabled && (m.id == model_id || m.model_name == model_id || m.name == model_id)
            })
            .or_else(|| {
                let resolved_id = if model_id.eq_ignore_ascii_case("primary") {
                    global.ai.resolve_model_selection("primary")
                } else if model_id.eq_ignore_ascii_case("fast") {
                    global.ai.resolve_model_selection("fast")
                } else {
                    None
                }?;
                global
                    .ai
                    .models
                    .iter()
                    .find(|m| m.enabled && m.id == resolved_id)
            })?;
        ai_model_to_resolved(found, &global.ai.proxy).await
    }
}

fn kernel_provider(model: &AIModelConfig) -> Option<ProviderKind> {
    let endpoint = model
        .request_url
        .as_deref()
        .filter(|url| !url.trim().is_empty())
        .unwrap_or(&model.base_url);
    Some(ProviderKind::from_catalog_provider(&model.provider)?.for_endpoint(endpoint))
}

async fn ai_model_to_entry(model: &AIModelConfig) -> Option<ModelCatalogEntry> {
    let kind = kernel_provider(model)?;
    let display_name = if model.model_name.trim().is_empty() {
        model.name.trim().to_string()
    } else {
        model.model_name.trim().to_string()
    };
    let provider_label = model
        .metadata
        .as_ref()
        .and_then(|m| {
            m.get("providerName")
                .or_else(|| m.get("provider_name"))
                .and_then(|v| v.as_str())
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| kind.display_name().to_string());

    Some(ModelCatalogEntry {
        id: model.id.clone(),
        name: display_name.clone(),
        provider_label: Some(provider_label.clone()),
        description: Some(format!("{provider_label} / {display_name}")),
        context_window: model.context_window.filter(|&w| w > 0).map(u64::from),
        supported_reasoning_efforts: Some(
            openbitfun_core::project_local_model_reasoning(model)
                .await
                .presets
                .into_iter()
                .map(|p| p.id)
                .collect(),
        ),
    })
}

async fn ai_model_to_resolved(
    model: &AIModelConfig,
    proxy: &ProxyConfig,
) -> Option<ResolvedModelConfig> {
    let provider = kernel_provider(model)?;
    let api_key = (!model.api_key.trim().is_empty()).then(|| model.api_key.clone());
    let custom_headers: HashMap<String, String> = model.custom_headers.clone().unwrap_or_default();
    let projection = openbitfun_core::project_local_model_reasoning(model).await;
    let default_effort = projection.default_preset.clone();
    let options = openbitfun_core::catalog_request_options(model, projection);
    let (proxy_url, proxy_username, proxy_password) =
        if proxy.enabled && !proxy.url.trim().is_empty() {
            (
                Some(proxy.url.trim().to_string()),
                proxy
                    .username
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string),
                proxy.password.clone().filter(|s| !s.is_empty()),
            )
        } else {
            (None, None, None)
        };

    Some(ResolvedModelConfig {
        usage_labels: flint_kernel::config::ModelUsageLabels {
            provider_name: Some(model.provider.clone()),
            channel_name: Some(model.name.clone()),
            provider_instance_id: model.metadata.as_ref().and_then(|m| m["provider_instance_id"].as_str()).map(str::to_owned),
            ..Default::default()
        },
        id: model.id.clone(),
        model_name: model.model_name.clone(),
        provider,
        api_base: model.base_url.clone(),
        request_url: model.request_url.clone().filter(|s| !s.trim().is_empty()),
        api_key,
        custom_headers,
        skip_ssl_verify: model.skip_ssl_verify,
        proxy_url,
        proxy_username,
        proxy_password,
        context_window: model.context_window.filter(|&w| w > 0).map(u64::from),
        max_output_tokens: model.max_tokens.filter(|&t| t > 0),
        default_reasoning_effort: default_effort,
        catalog_request: Some(flint_kernel::config::CatalogRequestPolicy::new(
            move |body, id| options.apply(body, id).map_err(|e| e.to_string()),
        )),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_all_four_wire_protocols_including_gemini_native() {
        assert_eq!(
            ProviderKind::from_catalog_provider("responses"),
            Some(ProviderKind::OpenAiResponses)
        );
        assert_eq!(
            ProviderKind::from_catalog_provider("anthropic"),
            Some(ProviderKind::Anthropic)
        );
        assert_eq!(
            ProviderKind::from_catalog_provider("openai"),
            Some(ProviderKind::OpenAiChat)
        );
        assert_eq!(
            ProviderKind::from_catalog_provider("gemini"),
            Some(ProviderKind::GeminiNative)
        );
        assert_eq!(
            ProviderKind::from_catalog_provider("google"),
            Some(ProviderKind::GeminiNative)
        );
    }
}
