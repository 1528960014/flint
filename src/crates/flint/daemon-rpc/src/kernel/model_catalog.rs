use super::*;

// ============================================================================
// 1. DaemonModelCatalog (ModelCatalogPort backed by ConfigStore + env fallback)
// ============================================================================

/// Live `flint_kernel::ModelCatalogPort` backed by `ConfigStore` (`ai.models`,
/// `ai.default_models`, `ai.providers`, `ai.proxy`) with environment variable key fallbacks.
pub struct DaemonModelCatalog {
    config_store: Arc<ConfigStore>,
}

#[derive(Debug, Clone, Default)]
struct ParsedProxy {
    url: Option<String>,
    username: Option<String>,
    password: Option<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct ParsedProviderDefaults {
    provider_kind: Option<ProviderKind>,
    api_base: Option<String>,
    api_key: Option<String>,
    api_key_env: Option<String>,
    custom_headers: HashMap<String, String>,
    skip_ssl_verify: bool,
}

#[derive(Debug, Clone)]
struct ParsedModel {
    id: String,
    name: String,
    model_name: String,
    provider_raw: String,
    provider: ProviderKind,
    base_url: String,
    request_url: Option<String>,
    api_key: Option<String>,
    api_key_env: Option<String>,
    custom_headers: HashMap<String, String>,
    skip_ssl_verify: bool,
    context_window: Option<u64>,
    max_output_tokens: Option<u32>,
    default_reasoning_effort: Option<String>,
    catalog_request: flint_kernel::config::CatalogRequestPolicy,
    supported_reasoning_efforts: Option<Vec<String>>,
    reasoning_explicitly_disabled: bool,
    provider_label: String,
    usage_labels: flint_kernel::config::ModelUsageLabels,
}

/// Reasoning preset capability metadata for one configured model.
#[derive(Debug, Clone, Default)]
pub struct ModelReasoningSupport {
    pub explicitly_disabled: bool,
    pub supported_presets: Option<Vec<String>>,
}

impl ModelReasoningSupport {
    /// Prefer the exact catalog ID; legacy callers may capitalize standard levels.
    pub(super) fn canonical(&self, preset: &str) -> Option<String> {
        let id = preset.trim();
        if id.is_empty() || self.explicitly_disabled {
            return None;
        }
        let Some(ids) = &self.supported_presets else {
            return Some(id.to_owned());
        };
        if ids.iter().any(|p| p == id) {
            return Some(id.to_owned());
        }
        let lower = id.to_ascii_lowercase();
        (matches!(
            lower.as_str(),
            "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
        ) && ids.contains(&lower))
            .then_some(lower)
    }

    pub fn supports(&self, preset: &str) -> bool {
        self.canonical(preset).is_some()
    }
}

impl DaemonModelCatalog {
    pub fn new(config_store: Arc<ConfigStore>) -> Self {
        Self { config_store }
    }

    async fn load_ai_section(&self) -> Value {
        let root = self.config_store.get_all().await;
        root.get("ai").cloned().unwrap_or(Value::Null)
    }

    fn parse_proxy(ai: &Value) -> ParsedProxy {
        let Some(proxy) = ai.get("proxy").filter(|v| v.is_object()) else {
            return ParsedProxy::default();
        };
        let enabled = value_bool(proxy, &["enabled"]).unwrap_or(false);
        if !enabled {
            return ParsedProxy::default();
        }
        let url = value_str(proxy, &["url", "proxyUrl", "proxy_url"]).map(ToString::to_string);
        if url.is_none() {
            return ParsedProxy::default();
        }
        ParsedProxy {
            url,
            username: value_str(proxy, &["username", "user"]).map(ToString::to_string),
            password: proxy
                .get("password")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string),
        }
    }

    fn parse_custom_headers(obj: &Value) -> HashMap<String, String> {
        let Some(headers_obj) = obj
            .get("custom_headers")
            .or_else(|| obj.get("customHeaders"))
            .and_then(Value::as_object)
        else {
            return HashMap::new();
        };
        headers_obj
            .iter()
            .filter_map(|(k, v)| v.as_str().map(|val| (k.clone(), val.to_string())))
            .collect()
    }

    pub(crate) fn parse_providers(ai: &Value) -> HashMap<String, ParsedProviderDefaults> {
        let mut map = HashMap::new();
        let Some(providers) = ai.get("providers") else {
            return map;
        };

        let mut insert_provider = |key: String, entry: &Value| {
            let norm_key = key.trim().to_ascii_lowercase();
            if norm_key.is_empty() || !entry.is_object() {
                return;
            }
            let wire = value_str(entry, &["provider", "protocol", "wire", "kind"]).unwrap_or(&key);
            let provider_kind = ProviderKind::from_catalog_provider(wire)
                .or_else(|| ProviderKind::from_catalog_provider(&norm_key));
            let defaults = ParsedProviderDefaults {
                provider_kind,
                api_base: value_str(entry, &["base_url", "baseUrl", "api_base", "apiBase"])
                    .map(ToString::to_string),
                api_key: value_str(entry, &["api_key", "apiKey"]).map(ToString::to_string),
                api_key_env: value_str(entry, &["api_key_env", "apiKeyEnv"])
                    .map(ToString::to_string),
                custom_headers: Self::parse_custom_headers(entry),
                skip_ssl_verify: value_bool(entry, &["skip_ssl_verify", "skipSslVerify"])
                    .unwrap_or(false),
            };
            map.insert(norm_key, defaults);
        };

        if let Some(obj) = providers.as_object() {
            for (k, v) in obj {
                insert_provider(k.clone(), v);
            }
        } else if let Some(arr) = providers.as_array() {
            for entry in arr {
                if let Some(id) = value_str(entry, &["id", "name", "provider"]) {
                    insert_provider(id.to_string(), entry);
                }
            }
        }

        map
    }

    pub(crate) fn model_route(
        item: &Value,
        providers: &HashMap<String, ParsedProviderDefaults>,
    ) -> Option<(ProviderKind, String)> {
        let raw = value_str(item, &["provider", "protocol", "wire"]).unwrap_or("openai");
        let defaults = providers.get(&raw.to_ascii_lowercase());
        let provider = value_str(item, &["protocol", "wire"])
            .and_then(ProviderKind::from_catalog_provider)
            .or_else(|| defaults.and_then(|p| p.provider_kind))
            .or_else(|| ProviderKind::from_catalog_provider(raw))?;
        let base = value_str(item, &["base_url", "baseUrl", "api_base", "apiBase"])
            .map(str::to_owned)
            .or_else(|| defaults.and_then(|p| p.api_base.clone()))
            .unwrap_or_else(|| provider.default_api_base().into());
        let endpoint = value_str(item, &["request_url", "requestUrl"]).unwrap_or(&base);
        Some((provider.for_endpoint(endpoint), base))
    }

    /// A provider/model selector inherits the same route, catalog and validation as
    /// a saved model. Only resolve explicitly configured provider keys here.
    async fn parse_explicit(
        requested: &str,
        providers: &HashMap<String, ParsedProviderDefaults>,
    ) -> Option<ParsedModel> {
        let (provider, name) = requested.split_once('/')?;
        let provider = provider.trim().to_ascii_lowercase();
        if name.trim().is_empty() || !providers.contains_key(&provider) {
            return None;
        }
        let model =
            json!({"models":[{"id":requested,"provider":provider,"model_name":name.trim()}]});
        Self::parse_models(&model, providers).await.pop()
    }

    async fn parse_models(
        ai: &Value,
        providers: &HashMap<String, ParsedProviderDefaults>,
    ) -> Vec<ParsedModel> {
        let Some(models_arr) = ai.get("models").and_then(Value::as_array) else {
            return Vec::new();
        };

        let mut out = Vec::new();
        for item in models_arr {
            if !item.is_object() {
                continue;
            }
            let enabled = value_bool(item, &["enabled"]).unwrap_or(true);
            if !enabled {
                continue;
            }

            let provider_raw = value_str(item, &["provider", "protocol", "wire"]).unwrap_or("");
            let provider_defaults = providers.get(&provider_raw.to_ascii_lowercase());
            let Some((provider, base_url)) = Self::model_route(item, providers) else {
                continue;
            };

            let model_name = value_str(item, &["model_name", "modelName", "model"])
                .or_else(|| value_str(item, &["name", "id"]))
                .unwrap_or("")
                .to_string();
            if model_name.is_empty() {
                continue;
            }
            let id = value_str(item, &["id"]).unwrap_or(&model_name).to_string();
            let name = value_str(item, &["name"])
                .unwrap_or(&model_name)
                .to_string();

            let request_url =
                value_str(item, &["request_url", "requestUrl"]).map(ToString::to_string);
            let api_key = value_str(item, &["api_key", "apiKey"])
                .map(ToString::to_string)
                .or_else(|| provider_defaults.and_then(|p| p.api_key.clone()));
            let api_key_env = value_str(item, &["api_key_env", "apiKeyEnv"])
                .map(ToString::to_string)
                .or_else(|| provider_defaults.and_then(|p| p.api_key_env.clone()));

            let mut custom_headers = provider_defaults
                .map(|p| p.custom_headers.clone())
                .unwrap_or_default();
            custom_headers.extend(Self::parse_custom_headers(item));

            let skip_ssl_verify = value_bool(item, &["skip_ssl_verify", "skipSslVerify"])
                .unwrap_or_else(|| provider_defaults.is_some_and(|p| p.skip_ssl_verify));

            let context_window = value_u64(item, &["context_window", "contextWindow"])
                .filter(|&w| w > 0);
            let max_output_tokens = value_u64(
                item,
                &[
                    "max_tokens",
                    "maxTokens",
                    "max_output_tokens",
                    "maxOutputTokens",
                ],
            )
            .filter(|&t| t > 0)
            .and_then(|t| u32::try_from(t).ok());

            let catalog_model =
                crate::model_reasoning::config(item, provider.as_str(), &model_name, &base_url);
            let projection = openbitfun_core::project_local_model_reasoning(&catalog_model).await;
            let default_reasoning_effort = projection.default_preset.clone();
            let supported_reasoning_efforts =
                Some(projection.presets.iter().map(|p| p.id.clone()).collect());
            let reasoning_explicitly_disabled =
                projection.status == openbitfun_core_types::ReasoningCapabilityStatus::Unsupported;
            let options = openbitfun_core::catalog_request_options(&catalog_model, projection);
            let catalog_request =
                flint_kernel::config::CatalogRequestPolicy::new(move |body, id| {
                    options.apply(body, id).map_err(|e| e.to_string())
                });

            let provider_label = item
                .get("metadata")
                .and_then(|m| value_str(m, &["providerName", "provider_name"]))
                .map(ToString::to_string)
                .unwrap_or_else(|| provider.display_name().to_string());

            let label = |keys: &[&str]| {
                value_str(&item["metadata"], keys).or_else(|| value_str(item, keys))
            };
            let usage_labels = flint_kernel::config::ModelUsageLabels {
                provider_name: Some(label(&["providerName", "provider_name"])
                    .or_else(|| provider_defaults.is_some().then_some(provider_raw))
                    .or_else(|| value_str(item, &["name"]))
                    .unwrap_or(provider_raw).into()),
                channel_name: Some(label(&["channelName", "channel_name"]).unwrap_or(&name).into()),
                group: label(&["group", "providerGroup", "provider_group"]).map(str::to_owned),
                provider_instance_id: label(&["provider_instance_id", "providerInstanceId"]).map(str::to_owned),
            };
            out.push(ParsedModel {
                usage_labels,
                id,
                name,
                model_name,
                provider_raw: provider_raw.to_string(),
                provider,
                base_url,
                request_url,
                api_key,
                api_key_env,
                custom_headers,
                skip_ssl_verify,
                context_window,
                max_output_tokens,
                default_reasoning_effort,
                catalog_request,
                supported_reasoning_efforts,
                reasoning_explicitly_disabled,
                provider_label,
            });
        }
        out
    }

    fn resolve_default_slot(ai: &Value, slot: &str) -> Option<String> {
        let defaults = ai
            .get("default_models")
            .or_else(|| ai.get("defaultModels"))?;
        value_str(defaults, &[slot]).map(ToString::to_string)
    }

    /// Unlike interactive selector resolution, exhaust configured lightweight
    /// slots before falling back to primary. Never send to a disabled model.
    pub(crate) async fn maintenance_model(&self) -> Option<ResolvedModelConfig> {
        let ai = self.load_ai_section().await;
        let models = Self::parse_models(&ai, &Self::parse_providers(&ai)).await;
        let mut assigned = false;
        for slot in ["fast", "economy", "primary"] {
            if let Some(id) = Self::resolve_default_slot(&ai, slot) {
                assigned = true;
                if let Some(model) = Self::find_model(&models, &id) {
                    return Some(Self::to_resolved(model, &Self::parse_proxy(&ai)));
                }
            }
        }
        // With no assigned slots the normal catalog default is its first
        // enabled model. Broken explicit assignments must not redirect transcripts.
        if assigned {
            None
        } else {
            models
                .first()
                .map(|m| Self::to_resolved(m, &Self::parse_proxy(&ai)))
        }
    }

    fn resolve_api_key_for_provider(
        configured: Option<&str>,
        env_override: Option<&str>,
        provider: ProviderKind,
    ) -> Option<String> {
        if let Some(key) = configured.map(str::trim).filter(|s| !s.is_empty()) {
            return Some(key.to_string());
        }
        if let Some(env_name) = env_override.map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(val) = env_var_non_empty(env_name) {
                return Some(val);
            }
        }
        if let Some(val) = env_var_non_empty(provider.default_api_key_env()) {
            return Some(val);
        }
        if provider == ProviderKind::GeminiNative {
            return env_var_non_empty("GOOGLE_API_KEY");
        }
        None
    }

    fn to_resolved(model: &ParsedModel, proxy: &ParsedProxy) -> ResolvedModelConfig {
        let api_key = Self::resolve_api_key_for_provider(
            model.api_key.as_deref(),
            model.api_key_env.as_deref(),
            model.provider,
        );
        ResolvedModelConfig {
            usage_labels: model.usage_labels.clone(),
            id: model.id.clone(),
            model_name: model.model_name.clone(),
            provider: model.provider,
            api_base: model.base_url.clone(),
            request_url: model.request_url.clone(),
            api_key,
            custom_headers: model.custom_headers.clone(),
            skip_ssl_verify: model.skip_ssl_verify,
            proxy_url: proxy.url.clone(),
            proxy_username: proxy.username.clone(),
            proxy_password: proxy.password.clone(),
            context_window: model.context_window,
            max_output_tokens: model.max_output_tokens,
            default_reasoning_effort: model.default_reasoning_effort.clone(),
            catalog_request: Some(model.catalog_request.clone()),
        }
    }

    fn find_model<'a>(models: &'a [ParsedModel], key: &str) -> Option<&'a ParsedModel> {
        models.iter().find(|m| m.id == key).or_else(|| {
            models.iter().find(|m| {
                m.model_name == key
                    || m.name == key
                    || (!m.provider_raw.is_empty()
                        && format!("{}/{}", m.provider_raw, m.model_name)
                            .eq_ignore_ascii_case(key))
            })
        })
    }

    /// Inspect reasoning-preset capability metadata for `model_id` (matching by id, model_name,
    /// name, `provider/model_name`, or named default slot).
    pub async fn reasoning_preset_support(&self, model_id: &str) -> ModelReasoningSupport {
        let requested = model_id.trim();
        if requested.is_empty() {
            return ModelReasoningSupport::default();
        }
        let ai = self.load_ai_section().await;
        let providers = Self::parse_providers(&ai);
        let models = Self::parse_models(&ai, &providers).await;

        let find_direct = |needle: &str| Self::find_model(&models, needle);

        let found = find_direct(requested).or_else(|| {
            let slot = match requested.to_ascii_lowercase().as_str() {
                "primary" | "default" | "auto" => Some("primary"),
                "fast" => Some("fast"),
                "economy" => Some("economy"),
                _ => None,
            }?;
            Self::resolve_default_slot(&ai, slot)
                .or_else(|| Self::resolve_default_slot(&ai, "primary"))
                .and_then(|target| find_direct(&target))
                .or_else(|| models.first())
        });

        let explicit;
        let found = if found.is_none() {
            explicit = Self::parse_explicit(requested, &providers).await;
            explicit.as_ref()
        } else {
            found
        };
        match found {
            Some(model) => ModelReasoningSupport {
                explicitly_disabled: model.reasoning_explicitly_disabled,
                supported_presets: model.supported_reasoning_efforts.clone(),
            },
            None => ModelReasoningSupport::default(),
        }
    }
}

#[async_trait]
impl ModelCatalogPort for DaemonModelCatalog {
    async fn list_models(&self) -> Vec<ModelCatalogEntry> {
        let ai = self.load_ai_section().await;
        let providers = Self::parse_providers(&ai);
        Self::parse_models(&ai, &providers)
            .await
            .into_iter()
            .map(|m| ModelCatalogEntry {
                id: m.id,
                name: m.model_name.clone(),
                provider_label: Some(m.provider_label.clone()),
                description: Some(format!("{} / {}", m.provider_label, m.model_name)),
                context_window: m.context_window,
                supported_reasoning_efforts: m.supported_reasoning_efforts,
            })
            .collect()
    }

    async fn default_model_id(&self) -> Option<String> {
        let ai = self.load_ai_section().await;
        let providers = Self::parse_providers(&ai);
        let models = Self::parse_models(&ai, &providers).await;

        if let Some(primary_id) = Self::resolve_default_slot(&ai, "primary") {
            if let Some(found) = Self::find_model(&models, &primary_id) {
                return Some(found.id.clone());
            }
        }
        models.first().map(|m| m.id.clone())
    }

    async fn resolve_model(&self, model_id: &str) -> Option<ResolvedModelConfig> {
        let requested = model_id.trim();
        if requested.is_empty() {
            return None;
        }
        let ai = self.load_ai_section().await;
        let providers = Self::parse_providers(&ai);
        let models = Self::parse_models(&ai, &providers).await;
        let proxy = Self::parse_proxy(&ai);

        // 1. Direct match by id, model_name, name, or `provider/model_name`.
        if let Some(found) = Self::find_model(&models, requested) {
            return Some(Self::to_resolved(found, &proxy));
        }

        // 2. Named default slots (`primary`, `fast`, `economy`, `default`).
        let slot = match requested.to_ascii_lowercase().as_str() {
            "primary" | "default" | "auto" => Some("primary"),
            "fast" => Some("fast"),
            "economy" => Some("economy"),
            _ => None,
        };
        if let Some(slot_name) = slot {
            if let Some(slot_target) = Self::resolve_default_slot(&ai, slot_name)
                .or_else(|| Self::resolve_default_slot(&ai, "primary"))
            {
                if let Some(found) = Self::find_model(&models, &slot_target) {
                    return Some(Self::to_resolved(found, &proxy));
                }
            }
            if let Some(first) = models.first() {
                return Some(Self::to_resolved(first, &proxy));
            }
        }

        // 3. Explicit `<provider>/<model>` selector backed by `ai.providers.<provider>`.
        Self::parse_explicit(requested, &providers)
            .await
            .map(|m| Self::to_resolved(&m, &proxy))
    }
}

