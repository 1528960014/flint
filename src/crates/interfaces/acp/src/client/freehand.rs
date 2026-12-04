//! In-process Flint-Freehand ACP engine integration.
//!
//! Runs `flint_freehand::FreehandAcpServer` directly inside Flint Desktop over an in-memory
//! `tokio::io::duplex` stream (zero subprocess overhead, zero external CLI install) while
//! reading all enabled AI models, endpoints, API keys, custom headers, and context windows
//! directly from Flint's `ConfigService`.

use std::collections::HashMap;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;

use agent_client_protocol::ByteStreams;
use async_trait::async_trait;
use flint_freehand::{
    FreehandAcpServer, ModelCatalogEntry, ModelCatalogProvider, ProviderKind, ResolvedModelConfig,
    FREEHAND_VERSION,
};
use futures::io::{AsyncRead as FuturesAsyncRead, AsyncWrite as FuturesAsyncWrite};
use openbitfun_core::service::config::types::{AIModelConfig, GlobalConfig, ProxyConfig};
use openbitfun_core::service::config::ConfigService;
use openbitfun_core::util::errors::{OpenBitFunError, OpenBitFunResult};
use tokio_util::compat::{TokioAsyncReadCompatExt, TokioAsyncWriteCompatExt};

use super::config::{AcpClientRequirementProbe, AcpRequirementProbeItem};
use super::session_options::AcpSessionModelOption;

pub(crate) const ID: &str = "freehand";
pub(crate) const DISPLAY_NAME: &str = "Flint Freehand";

pub(super) type OutgoingStream = Pin<Box<dyn FuturesAsyncWrite + Send>>;
pub(super) type IncomingStream = Pin<Box<dyn FuturesAsyncRead + Send>>;

const DUPLEX_BUFFER_BYTES: usize = 256 * 1024;

/// Built-in Flint Freehand is compiled into Flint Desktop and is always runnable locally.
pub(super) fn requirement_probe() -> AcpClientRequirementProbe {
    AcpClientRequirementProbe {
        id: ID.to_string(),
        tool: AcpRequirementProbeItem {
            name: "flint-freehand".to_string(),
            installed: true,
            version: Some(FREEHAND_VERSION.to_string()),
            path: Some("built-in (Rust in-process)".to_string()),
            error: None,
        },
        adapter: None,
        runnable: true,
        notes: vec![],
        antigravity_capabilities: None,
    }
}

/// Live model catalog backed by Flint Desktop's `ConfigService`.
pub(super) struct FlintModelCatalog {
    config_service: Arc<ConfigService>,
}

impl FlintModelCatalog {
    pub(super) fn new(config_service: Arc<ConfigService>) -> Self {
        Self { config_service }
    }

    async fn load_enabled_models(&self) -> Vec<AIModelConfig> {
        let Ok(global) = self.config_service.get_config::<GlobalConfig>(None).await else {
            return Vec::new();
        };
        global
            .ai
            .models
            .into_iter()
            .filter(|m| m.enabled && !m.model_name.trim().is_empty())
            .collect()
    }
}

#[async_trait]
impl ModelCatalogProvider for FlintModelCatalog {
    async fn list_models(&self) -> Vec<ModelCatalogEntry> {
        self.load_enabled_models()
            .await
            .into_iter()
            .filter_map(|m| ai_model_to_catalog_entry(&m))
            .collect()
    }

    async fn default_model_id(&self) -> Option<String> {
        let global = self
            .config_service
            .get_config::<GlobalConfig>(None)
            .await
            .ok()?;
        if let Some(primary_id) = global.ai.resolve_model_selection("primary") {
            if let Some(primary) = global
                .ai
                .models
                .iter()
                .find(|m| m.id == primary_id && m.enabled && map_provider_kind(&m.provider).is_some())
            {
                return Some(primary.id.clone());
            }
        }
        global
            .ai
            .models
            .iter()
            .find(|m| m.enabled && !m.model_name.trim().is_empty() && map_provider_kind(&m.provider).is_some())
            .map(|m| m.id.clone())
    }

    async fn resolve_model(&self, model_id: &str) -> Option<ResolvedModelConfig> {
        let global = self
            .config_service
            .get_config::<GlobalConfig>(None)
            .await
            .ok()?;
        let found = global
            .ai
            .models
            .iter()
            .find(|m| m.enabled && (m.id == model_id || m.model_name == model_id || m.name == model_id))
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
        ai_model_to_resolved(found, &global.ai.proxy)
    }
}

/// Expose Flint's configured models directly in `AcpClientService::list_client_models("freehand")`.
pub(super) async fn list_freehand_models(
    config_service: &Arc<ConfigService>,
) -> OpenBitFunResult<Vec<AcpSessionModelOption>> {
    let global = config_service
        .get_config::<GlobalConfig>(None)
        .await
        .map_err(|e| OpenBitFunError::service(format!("Failed to load Flint AI models: {e}")))?;

    Ok(global
        .ai
        .models
        .iter()
        .filter(|m| m.enabled && !m.model_name.trim().is_empty())
        .filter_map(|m| {
            let entry = ai_model_to_catalog_entry(m)?;
            Some(AcpSessionModelOption {
                id: entry.id,
                name: entry.name,
                provider_name: entry.provider_label,
                description: entry.description,
                supported_reasoning_efforts: entry.supported_reasoning_efforts,
                context_window: entry.context_window,
            })
        })
        .collect())
}

/// Spawn an in-process `FreehandAcpServer` connected over `tokio::io::duplex`.
pub(super) fn open_in_process_transport(
    config_service: Arc<ConfigService>,
    sessions_root: PathBuf,
) -> ByteStreams<OutgoingStream, IncomingStream> {
    let (client_io, server_io) = tokio::io::duplex(DUPLEX_BUFFER_BYTES);
    let (client_read, client_write) = tokio::io::split(client_io);
    let (server_read, server_write) = tokio::io::split(server_io);

    let catalog = Arc::new(FlintModelCatalog::new(config_service));
    let server = Arc::new(FreehandAcpServer::new(sessions_root, catalog));

    tokio::spawn(async move {
        let server_transport = ByteStreams::new(server_write.compat_write(), server_read.compat());
        if let Err(err) = server.serve(server_transport).await {
            log::debug!("In-process Flint-Freehand ACP server ended: {:?}", err);
        }
    });

    ByteStreams::new(
        Box::pin(client_write.compat_write()),
        Box::pin(client_read.compat()),
    )
}

fn map_provider_kind(provider: &str) -> Option<ProviderKind> {
    let norm = provider.trim().to_ascii_lowercase();
    match norm.as_str() {
        "response" | "responses" | "openai-responses" => Some(ProviderKind::OpenAiResponses),
        "anthropic" | "claude" => Some(ProviderKind::Anthropic),
        "openai" | "openai-chat" | "chat" | "gemini" | "google" => Some(ProviderKind::OpenAiChat),
        _ => ProviderKind::parse_flexible(&norm),
    }
}

fn extract_provider_display_name(model: &AIModelConfig, kind: ProviderKind) -> String {
    if let Some(explicit) = model
        .metadata
        .as_ref()
        .and_then(|m| {
            m.get("providerName")
                .or_else(|| m.get("provider_name"))
                .and_then(|v| v.as_str())
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return explicit.to_string();
    }

    let raw_name = model.name.trim();
    let raw_model_name = model.model_name.trim();
    if !raw_name.is_empty() && !raw_model_name.is_empty() {
        let dashed_suffix = format!(" - {raw_model_name}");
        if let Some(stripped) = raw_name.strip_suffix(&dashed_suffix) {
            let trimmed = stripped.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
        let slash_suffix = format!("/{raw_model_name}");
        if let Some(stripped) = raw_name.strip_suffix(&slash_suffix) {
            let trimmed = stripped.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }

    if !raw_name.is_empty() && raw_name != raw_model_name {
        return raw_name.to_string();
    }

    kind.display_name().to_string()
}

fn ai_model_to_catalog_entry(model: &AIModelConfig) -> Option<ModelCatalogEntry> {
    let kind = map_provider_kind(&model.provider)?;
    let display_name = if model.model_name.trim().is_empty() {
        model.name.trim().to_string()
    } else {
        model.model_name.trim().to_string()
    };
    let provider_label = extract_provider_display_name(model, kind);

    let supported_efforts = model.supported_reasoning_efforts.clone().or_else(|| {
        Some(vec![
            "off".to_string(),
            "low".to_string(),
            "medium".to_string(),
            "high".to_string(),
            "xhigh".to_string(),
        ])
    });

    Some(ModelCatalogEntry {
        id: model.id.clone(),
        name: display_name.clone(),
        provider_label: Some(provider_label.clone()),
        description: Some(format!("{provider_label} / {display_name}")),
        context_window: model.context_window.filter(|&w| w > 0).map(u64::from),
        supported_reasoning_efforts: supported_efforts,
    })
}

fn ai_model_to_resolved(
    model: &AIModelConfig,
    proxy: &ProxyConfig,
) -> Option<ResolvedModelConfig> {
    let provider = map_provider_kind(&model.provider)?;
    let api_key = (!model.api_key.trim().is_empty()).then(|| model.api_key.clone());
    let custom_headers: HashMap<String, String> = model.custom_headers.clone().unwrap_or_default();
    let default_effort = model
        .reasoning
        .as_ref()
        .and_then(|r| serde_json::to_value(r).ok())
        .and_then(|v| {
            v.get("default_preset")
                .or_else(|| v.get("defaultPreset"))
                .and_then(|s| s.as_str())
                .map(|s| s.to_ascii_lowercase())
        });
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
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requirement_probe_reports_builtin_runnable_engine() {
        let probe = requirement_probe();
        assert_eq!(probe.id, ID);
        assert!(probe.runnable);
        assert!(probe.tool.installed);
        assert_eq!(probe.tool.name, "flint-freehand");
        assert!(probe.adapter.is_none());
    }

    #[test]
    fn maps_flint_provider_names_to_freehand_wire_protocols() {
        assert_eq!(
            map_provider_kind("response"),
            Some(ProviderKind::OpenAiResponses)
        );
        assert_eq!(
            map_provider_kind("openai-responses"),
            Some(ProviderKind::OpenAiResponses)
        );
        assert_eq!(map_provider_kind("anthropic"), Some(ProviderKind::Anthropic));
        assert_eq!(map_provider_kind("claude"), Some(ProviderKind::Anthropic));
        assert_eq!(map_provider_kind("openai"), Some(ProviderKind::OpenAiChat));
        assert_eq!(map_provider_kind("gemini"), Some(ProviderKind::OpenAiChat));
    }

    #[test]
    fn converts_flint_ai_model_config_to_catalog_and_resolved_config() {
        let mut headers = HashMap::new();
        headers.insert("X-Channel".to_string(), "acme".to_string());
        let mut model: AIModelConfig = serde_json::from_value(serde_json::json!({
            "id": "mdl_astra",
            "name": "GPT-6.2 Astra",
            "provider": "response",
            "model_name": "gpt-6.2-astra",
            "base_url": "https://api.example.com/v1",
            "request_url": "https://api.example.com/v1/responses",
            "api_key": "sk-live-secret",
            "context_window": 400000,
            "max_tokens": 32768,
            "enabled": true,
            "category": "general_chat",
            "capabilities": [],
            "metadata": { "providerName": "Acme" },
            "skip_ssl_verify": true
        }))
        .expect("deserialize AIModelConfig");
        model.custom_headers = Some(headers);

        let entry = ai_model_to_catalog_entry(&model).expect("catalog entry");
        assert_eq!(entry.id, "mdl_astra");
        assert_eq!(entry.name, "gpt-6.2-astra");
        assert_eq!(entry.provider_label.as_deref(), Some("Acme"));
        assert_eq!(entry.description.as_deref(), Some("Acme / gpt-6.2-astra"));
        assert_eq!(entry.context_window, Some(400_000));

        // Channel-named Flint config without metadata.providerName should separate channel vs model name.
        let channel_model: AIModelConfig = serde_json::from_value(serde_json::json!({
            "id": "mdl_provider_a_glm5",
            "name": "ProviderA",
            "provider": "openai",
            "model_name": "glm-5",
            "base_url": "https://provider-a.example.com/v1",
            "api_key": "",
            "enabled": true,
            "category": "general_chat",
            "capabilities": []
        }))
        .expect("deserialize channel model");
        let channel_entry = ai_model_to_catalog_entry(&channel_model).expect("channel catalog entry");
        assert_eq!(channel_entry.name, "glm-5");
        assert_eq!(channel_entry.provider_label.as_deref(), Some("ProviderA"));
        assert_eq!(channel_entry.description.as_deref(), Some("ProviderA / glm-5"));

        let proxy = ProxyConfig {
            enabled: true,
            url: "http://127.0.0.1:7890".to_string(),
            username: Some("alice".to_string()),
            password: Some("secret".to_string()),
        };
        let resolved = ai_model_to_resolved(&model, &proxy).expect("resolved config");
        assert_eq!(resolved.provider, ProviderKind::OpenAiResponses);
        assert_eq!(resolved.model_name, "gpt-6.2-astra");
        assert_eq!(
            resolved.request_url.as_deref(),
            Some("https://api.example.com/v1/responses")
        );
        assert_eq!(resolved.api_key.as_deref(), Some("sk-live-secret"));
        assert_eq!(
            resolved.custom_headers.get("X-Channel").map(String::as_str),
            Some("acme")
        );
        assert!(resolved.skip_ssl_verify);
        assert_eq!(resolved.proxy_url.as_deref(), Some("http://127.0.0.1:7890"));
        assert_eq!(resolved.proxy_username.as_deref(), Some("alice"));
        assert_eq!(resolved.proxy_password.as_deref(), Some("secret"));
        assert_eq!(resolved.max_output_tokens, Some(32768));
    }
}
